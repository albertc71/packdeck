import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import tls from "node:tls";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stageImport, type StageOptions } from "../src/import-draft.ts";
import { PackdeckError } from "../src/store.ts";
import type { NetworkOptions, ResolvedAddress, TransportResponse } from "../src/net-guard.ts";

const root = path.dirname(fileURLToPath(import.meta.url));
export const fixture = path.join(root, "fixtures", "matt");

// github.com's published address; the stand-in lookup keeps tests off the network while the
// public-address check still runs on a real public address.
export const githubAddress: ResolvedAddress = { address: "140.82.112.3", family: 4 };

// Fixture Git reads no configuration of this computer's, so filters, signing or credential
// settings there cannot shape the fixture before Packdeck's own Git is tested.
export const fixtureGitEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: os.tmpdir(), USERPROFILE: os.tmpdir(), GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };

// Automatic gc and maintenance are off: past several thousand loose objects, a commit would leave a background Git
// packing the fixture's repository while the test removes it.
export function runGit(repo: string, args: string[], input?: string): string {
  const result = spawnSync("git", ["-C", repo, "-c", "core.hooksPath=" + path.join(repo, "..", "no-hooks"), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { encoding: "utf8", input, env: fixtureGitEnv });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// A copy of the matt fixture as a Git repository holding two repository links, one of them
// inside the tdd skill.
// links are stored in the commit as links, name to target, as a repository holding them would store them.
export function localGithubFixture(dir: string, prepare?: (repo: string) => void, source = fixture, links: [string, string][] = [["CLAUDE.md", "AGENTS.md"], ["skills/tdd/reference.md", "SKILL.md"]], { keepCompression = false } = {}) {
  const repo = path.join(dir, "repository");
  fs.cpSync(source, repo, { recursive: true });
  prepare?.(repo);
  for (const [name] of links) fs.rmSync(path.join(repo, name), { force: true });
  runGit(repo, ["init", "--quiet"]);
  // Compressing 55 to 150 MB of random bytes costs time without shrinking the fixture.
  if (!keepCompression) {
    runGit(repo, ["config", "core.compression", "0"]);
    runGit(repo, ["config", "pack.compression", "0"]);
  }
  runGit(repo, ["add", "."]);
  for (const [name, target] of links) {
    const blob = runGit(repo, ["hash-object", "-w", "--stdin"], target);
    runGit(repo, ["update-index", "--add", "--cacheinfo", `120000,${blob},${name}`]);
  }
  runGit(repo, ["commit", "--quiet", "-m", "Fixture"]);
  return repo;
}

// read runs once the body has been read whole, before the reader goes on.
export function answer(status: number, body: Buffer | string = "", headers: Record<string, string> = {}, read?: () => void): TransportResponse {
  const bytes = Buffer.from(body);
  return { status, headers: { "content-length": String(bytes.length), ...headers }, body: (async function* () { yield bytes; read?.(); })(), close() {} };
}

// The ref-list request Packdeck makes through its guarded download before Git connects.
export const refList = "https://github.com/example/skills.git/info/refs?service=git-upload-pack";

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const length = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

// A certificate for github.com made for this run alone, which only the fixture's connection trusts,
// so Packdeck's https for Git reaches the fixture as it would the real host.
let certificate: { key: string; cert: string } | undefined;
export function githubCertificate() {
  if (certificate) return certificate;
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const ecdsaSha256 = der(0x30, Buffer.from("06082a8648ce3d040302", "hex"));
  const name = der(0x30, der(0x31, der(0x30, Buffer.from("0603550403", "hex"), der(0x0c, Buffer.from("github.com")))));
  const time = (at: number) => der(0x17, Buffer.from(new Date(at).toISOString().replace(/[-:T]/g, "").slice(2, 14) + "Z"));
  const extensions = der(0xa3, der(0x30,
    der(0x30, Buffer.from("0603551d11", "hex"), der(0x04, der(0x30, der(0x82, Buffer.from("github.com"))))),
    der(0x30, Buffer.from("0603551d13", "hex"), Buffer.from("0101ff", "hex"), der(0x04, der(0x30, Buffer.from("0101ff", "hex")))),
  ));
  const tbs = der(0x30, der(0xa0, Buffer.from("020102", "hex")), der(0x02, Buffer.from([1]), randomBytes(8)), ecdsaSha256, name, der(0x30, time(Date.now() - 86400000), time(Date.now() + 86400000)), name, publicKey.export({ type: "spki", format: "der" }), extensions);
  const body = der(0x30, tbs, ecdsaSha256, der(0x03, Buffer.from([0]), sign("sha256", tbs, privateKey)));
  certificate = { key: String(privateKey.export({ type: "pkcs8", format: "pem" })), cert: `-----BEGIN CERTIFICATE-----\n${body.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n` };
  return certificate;
}

// Serves `repo` as https://github.com/example/skills.git on this computer through Git's own
// http-backend. Git's file transport starts upload-pack through sh.exe on Windows, which fails
// now and then before it runs; http-backend starts upload-pack as Git itself, with no shell, on
// every platform.
export type FixtureServer = { sent: number; connections?: net.Socket[]; oldProtocol?: boolean; atStart?: (draft: string) => void; hold?: () => boolean; held?: number; heldExpired?: number; beforeTeardown?: () => Promise<void>; beforeTeardownError?: string; openAtTeardown?: number; dials?: { address: ResolvedAddress; port: number; servername: string | undefined }[] };

// http-backend starts upload-pack and pack-objects, which keep the repository open, so a
// backend is stopped with every program it started.
export function stopBackend(
  backend: Pick<ReturnType<typeof spawn>, "pid" | "exitCode" | "signalCode">,
  platform: NodeJS.Platform = process.platform,
  kill: (pid: number, signal?: NodeJS.Signals | number) => unknown = (pid, signal) => process.kill(pid, signal),
): void {
  if (backend.exitCode !== null || backend.signalCode !== null || !backend.pid || backend.pid <= 1) return;
  if (platform === "win32") {
    spawnSync("taskkill", ["/PID", String(backend.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    kill(-backend.pid, "SIGKILL");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return;
    // On macOS, signaling a process group whose only remaining process is an unreaped zombie
    // returns EPERM instead of ESRCH. Signaling the leader directly succeeds for an owned
    // zombie (or live child) and still raises EPERM for a process this user cannot signal.
    if (platform === "darwin" && code === "EPERM") {
      try {
        kill(backend.pid, "SIGKILL");
      } catch (direct) {
        if ((direct as NodeJS.ErrnoException).code !== "ESRCH") throw direct;
      }
      return;
    }
    throw error;
  }
}

export function serveRepository(repo: string, seen: FixtureServer): Promise<{ port: number; errors: string[]; close: () => Promise<void> }> {
  const errors: string[] = [];
  const running = new Set<Promise<unknown>>();
  const backends = new Set<ReturnType<typeof spawn>>();
  const heldOpen = new Set<unknown>();
  const server = https.createServer(githubCertificate(), (request, response) => {
    if (seen.hold?.()) {
      seen.held = (seen.held ?? 0) + 1;
      heldOpen.add(response);
      // A client that never stops would otherwise wait on this request for ever; the fixture ends
      // it after twenty seconds and counts that, so such a client fails an assertion instead.
      const bound = setTimeout(() => {
        seen.heldExpired = (seen.heldExpired ?? 0) + 1;
        response.destroy();
      }, 20000);
      response.on("close", () => {
        clearTimeout(bound);
        heldOpen.delete(response);
      });
      request.resume();
      return;
    }
    const url = new URL(request.url ?? "/", "https://github.com");
    const backend = spawn("git", ["http-backend"], {
      env: {
        ...fixtureGitEnv,
        GIT_PROJECT_ROOT: path.dirname(repo),
        GIT_HTTP_EXPORT_ALL: "1",
        REQUEST_METHOD: request.method ?? "GET",
        PATH_INFO: `/${path.basename(repo)}${url.pathname.replace(/^\/example\/skills\.git/, "")}`,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        ...(request.headers["content-length"] ? { CONTENT_LENGTH: request.headers["content-length"] } : {}),
        HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: seen.oldProtocol ? "" : String(request.headers["git-protocol"] ?? ""),
      },
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    backends.add(backend);
    const exited = new Promise((resolve) => backend.on("close", resolve));
    running.add(exited);
    void exited.then(() => {
      backends.delete(backend);
      running.delete(exited);
    });
    // A client that goes away, as Git does when a stage is stopped, ends the backend serving it.
    // The backend may exit before it has read the whole request, which closes its input under the
    // copy still writing to it; that is reported on the input stream.
    // Its output, paused while the client was not reading, is drained so the backend's close is
    // reported.
    response.on("close", () => {
      stopBackend(backend);
      backend.stdout.resume();
    });
    backend.stdin.on("error", (error) => errors.push(`backend input: ${error.message}`));
    request.pipe(backend.stdin);
    backend.stderr.on("data", (chunk) => errors.push(String(chunk)));
    backend.on("error", (error) => {
      errors.push(error.message);
      response.destroy();
    });
    // http-backend answers as a CGI program: headers, a blank line, then the body.
    // Each write waits for the last to drain, so what the server has sent stays close to what
    // its client read.
    // Output after the client has gone is dropped without pausing, so the backend's close is still
    // reported.
    const send = (chunk: Buffer) => {
      if (response.destroyed) return;
      seen.sent += chunk.length;
      if (!response.write(chunk)) {
        backend.stdout.pause();
        response.once("drain", () => backend.stdout.resume());
      }
    };
    let head: Buffer | null = Buffer.alloc(0);
    backend.stdout.on("data", (chunk: Buffer) => {
      if (head === null) return send(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      let status = 200;
      for (const line of head.subarray(0, end).toString("latin1").split("\r\n")) {
        const colon = line.indexOf(":");
        const name = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === "status") status = parseInt(value, 10);
        else response.setHeader(name, value);
      }
      response.writeHead(status);
      const body = head.subarray(end + 4);
      head = null;
      send(body);
    });
    backend.stdout.on("end", () => response.end());
  });
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as AddressInfo;
    resolve({
      port,
      errors,
      close: async () => {
        // A failing check is recorded rather than thrown, so the server is still stopped and the
        // stage's own outcome is not replaced by the check's error.
        try {
          await seen.beforeTeardown?.();
        } catch (error) {
          seen.beforeTeardownError = String(error);
        }
        // A held request is left to its client for up to ten seconds, so a client that stops
        // without closing its connection is seen here rather than hidden by the teardown.
        const deadline = Date.now() + 10000;
        while (heldOpen.size > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
        seen.openAtTeardown = heldOpen.size;
        for (const socket of sockets) socket.destroy();
        for (const backend of backends) stopBackend(backend);
        await Promise.all(running);
        await new Promise<void>((done) => server.close(() => done()));
      },
    });
  }));
}

// What Git's trace, in its brief text form, shows of the fixture's last stagings in `dir`: each
// command Git ran and each program it started. The text form is read because Packdeck takes Git's
// event trace for its fetch.
export function gitTrace(dir: string): { commands: string[]; started: string[] } {
  const lines = fs.readFileSync(path.join(dir, "git-trace.txt"), "utf8").split(/\r?\n/);
  return {
    commands: lines.filter((line) => line.startsWith("cmd_name ")).map((line) => line.split(" ")[1]),
    started: lines.filter((line) => /^child_start\[\d+\] /.test(line)).map((line) => line.slice(line.indexOf(" ") + 1)),
  };
}

// Stages `source`, which must name https://github.com/example/skills, with Git reading the
// local fixture instead: Packdeck's forwarder, which Git reaches as it would for the real host,
// connects to the fixture's server rather than github.com's address, trusting the fixture's
// certificate on that connection alone; Packdeck's own settings stay as they are. `config` adds
// settings to the draft's own Git home, which nothing else writes, standing in for a person's Git
// configuration. `seen.sent` counts the bytes the fixture's server has sent.
// `seen.connections` keeps the forwarder's sockets so tests can measure what it read.
// `seen.oldProtocol` makes it answer as a host that speaks only version 0 of Git's protocol.
// `seen.atStart` is given the draft's folder before Git runs. Each request for which `seen.hold`
// answers true is left unanswered for twenty seconds and then ended: `seen.held` counts them,
// `seen.heldExpired` how many reached those twenty seconds, and `seen.openAtTeardown` how many
// were still open when the fixture's server was stopped. `seen.beforeTeardown` runs once the
// stage has settled, before the fixture's server is stopped; an error it throws is kept in
// `seen.beforeTeardownError`. `seen.dials` gets what Packdeck's
// forwarder asked to connect to, which the fixture's server stands in for. A
// failure other than Packdeck's own refusal reports what the fixture saw, so a fixture fault is
// told apart from a product one.
export async function stageLocalGithub(env: NodeJS.ProcessEnv, repo: string, source = "https://github.com/example/skills", options: StageOptions = {}, config: [string, string][] = [], seen: FixtureServer = { sent: 0 }) {
  const trace = path.join(path.dirname(repo), "git-trace.txt");
  const served = await serveRepository(repo, seen);
  // Nothing reaches the internet: the ref-list request gets github.com's success answer and any
  // other request goes to the caller's transport, or gets 404.
  const network: NetworkOptions = {
    lookup: async () => [githubAddress],
    connect: (address, port, servername) => {
      seen.dials?.push({ address, port, servername });
      const socket = tls.connect({ host: "127.0.0.1", port: served.port, servername, ca: githubCertificate().cert });
      seen.connections?.push(socket);
      return socket;
    },
    ...options.network,
    transport: async (url, address, signal) => url.href === refList ? answer(200) : options.network?.transport ? options.network.transport(url, address, signal) : answer(404),
  };
  const settings: [string, string][] = [["trace2.normalTarget", trace], ["trace2.normalBrief", "true"], ...config];
  try {
    return await stageImport(env.PACKDECK_HOME!, source, (id) => {
      const file = path.join(env.PACKDECK_HOME!, "drafts", id, ".gitconfig");
      for (const [key, value] of settings) {
        const result = spawnSync("git", ["config", "--file", file, "--add", key, value], { encoding: "utf8", env: fixtureGitEnv });
        assert.equal(result.status, 0, result.stderr);
      }
      seen.atStart?.(path.join(env.PACKDECK_HOME!, "drafts", id));
    }, { ...options, network });
  } catch (error) {
    if (error instanceof PackdeckError) throw error;
    const failure = error as { message?: string; stderr?: string; code?: number; signal?: string };
    const events = fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").slice(-131072) : "";
    throw new Error(`local Git fixture failed: ${JSON.stringify({ failure: { message: failure.message, stderr: failure.stderr, code: failure.code, signal: failure.signal }, backend: served.errors.join("").slice(-8192), events })}`, { cause: error });
  } finally {
    await served.close();
  }
}

export type Served = { status?: number; headers?: Record<string, string>; body?: Buffer | string };

// Serves fixed answers by URL in place of the internet. Each host resolves to the address given,
// so the public-address check runs on real addresses: 10.0.0.5 is a private network address.
export function stubNetwork(pages: Record<string, Served>, addresses: Record<string, string> = {}) {
  const requests: { url: string; address: string }[] = [];
  const network: NetworkOptions = {
    lookup: async (host) => [{ address: addresses[host] ?? "140.82.112.3", family: (addresses[host] ?? "").includes(":") ? 6 : 4 } as ResolvedAddress],
    transport: async (url, address): Promise<TransportResponse> => {
      requests.push({ url: url.href, address: address.address });
      const page = pages[url.href] ?? { status: 404 };
      const body = Buffer.from(page.body ?? "");
      return { status: page.status ?? 200, headers: { "content-length": String(body.length), ...page.headers }, body: (async function* () { yield body; })(), close() {} };
    },
  };
  return { network, requests };
}

export function gitArchive(repo: string, format: "zip" | "tar.gz"): Buffer {
  const result = spawnSync("git", ["-C", repo, "archive", `--format=${format}`, "--prefix=skills-main/", "HEAD"], { maxBuffer: 64 * 1024 * 1024, env: fixtureGitEnv });
  assert.equal(result.status, 0, String(result.stderr));
  return result.stdout as Buffer;
}

export function plainRepository(dir: string): string {
  const repo = path.join(dir, "plain");
  fs.cpSync(fixture, repo, { recursive: true });
  runGit(repo, ["init", "--quiet"]);
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "--quiet", "-m", "Fixture"]);
  return repo;
}
