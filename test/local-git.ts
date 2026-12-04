import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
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

export function runGit(repo: string, args: string[], input?: string): string {
  const result = spawnSync("git", ["-C", repo, "-c", "core.hooksPath=" + path.join(repo, "..", "no-hooks"), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args], { encoding: "utf8", input, env: fixtureGitEnv });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// A copy of the matt fixture as a Git repository holding two repository links, one of them
// inside the tdd skill.
export function localGithubFixture(dir: string, prepare?: (repo: string) => void) {
  const repo = path.join(dir, "repository");
  fs.cpSync(fixture, repo, { recursive: true });
  prepare?.(repo);
  runGit(repo, ["init", "--quiet"]);
  runGit(repo, ["add", "."]);
  for (const [name, target] of [["CLAUDE.md", "AGENTS.md"], ["skills/tdd/reference.md", "SKILL.md"]]) {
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

// Serves `repo` over smart HTTP on this computer through Git's own http-backend. Git's file
// transport starts upload-pack through sh.exe on Windows, which fails now and then before it
// runs; http-backend starts upload-pack as Git itself, with no shell, on every platform.
function serveRepository(repo: string): Promise<{ url: string; errors: string[]; close: () => Promise<void> }> {
  const errors: string[] = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fixture");
    const backend = spawn("git", ["http-backend"], {
      env: {
        ...fixtureGitEnv,
        GIT_PROJECT_ROOT: path.dirname(repo),
        GIT_HTTP_EXPORT_ALL: "1",
        REQUEST_METHOD: request.method ?? "GET",
        PATH_INFO: `/${path.basename(repo)}${url.pathname.replace(/^\/skills\.git/, "")}`,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        ...(request.headers["content-length"] ? { CONTENT_LENGTH: request.headers["content-length"] } : {}),
        HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
      },
      windowsHide: true,
    });
    request.pipe(backend.stdin);
    backend.stderr.on("data", (chunk) => errors.push(String(chunk)));
    backend.on("error", (error) => {
      errors.push(error.message);
      response.destroy();
    });
    // http-backend answers as a CGI program: headers, a blank line, then the body.
    let head: Buffer | null = Buffer.alloc(0);
    backend.stdout.on("data", (chunk: Buffer) => {
      if (head === null) return void response.write(chunk);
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
      response.write(head.subarray(end + 4));
      head = null;
    });
    backend.stdout.on("end", () => response.end());
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as AddressInfo;
    resolve({ url: `http://127.0.0.1:${port}/skills.git`, errors, close: () => new Promise((done) => server.close(() => done())) });
  }));
}

// Stages `source`, which must name https://github.com/example/skills, with Git reading the
// local fixture instead. Only the draft's own Git home, which nothing else writes, carries the
// redirect to the fixture's server, the allowance for its plain HTTP and the setting that keeps
// it off Packdeck's tunnel; Packdeck's own settings stay as they are. `config` adds more of that
// home's settings, standing in for a person's Git configuration. A failure other than Packdeck's
// own refusal reports what the fixture saw, so a fixture fault is told apart from a product one.
export async function stageLocalGithub(env: NodeJS.ProcessEnv, repo: string, source = "https://github.com/example/skills", options: StageOptions = {}, config: [string, string][] = []) {
  const remote = "https://github.com/example/skills.git";
  const trace = path.join(path.dirname(repo), "git-trace.json");
  const capture = (args: string[], gitEnv: NodeJS.ProcessEnv = fixtureGitEnv) => new Promise<Record<string, unknown>>((resolve) => {
    execFile("git", args, { encoding: "utf8", env: gitEnv, timeout: 10000, windowsHide: true }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, signal: error?.signal, stdout, stderr }));
  });
  // Nothing reaches the internet: the ref-list request gets github.com's success answer and any
  // other request goes to the caller's transport, or gets 404.
  const network: NetworkOptions = {
    lookup: async () => [githubAddress],
    ...options.network,
    transport: async (url, address, signal) => url.href === refList ? answer(200) : options.network?.transport ? options.network.transport(url, address, signal) : answer(404),
  };
  const served = await serveRepository(repo);
  let home = "";
  try {
    return await stageImport(env.PACKDECK_HOME!, source, (id) => {
      home = path.join(env.PACKDECK_HOME!, "drafts", id);
      const file = path.join(home, ".gitconfig");
      for (const [key, value] of [[`url.${served.url}.insteadOf`, remote], ["protocol.http.allow", "always"], [`http.${served.url}.proxy`, ""], ["trace2.eventTarget", trace], ...config]) {
        const result = spawnSync("git", ["config", "--file", file, "--add", key, value], { encoding: "utf8", env: fixtureGitEnv });
        assert.equal(result.status, 0, result.stderr);
      }
    }, { ...options, network });
  } catch (error) {
    if (error instanceof PackdeckError) throw error;
    const failure = error as { message?: string; stderr?: string; code?: number; signal?: string };
    const direct = await capture(["ls-remote", "--symref", served.url, "HEAD"]);
    const resolved = home ? await capture(["ls-remote", "--get-url", remote], { ...fixtureGitEnv, GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig") }) : null;
    const events = fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").slice(-131072) : "";
    throw new Error(`local Git fixture failed: ${JSON.stringify({ failure: { message: failure.message, stderr: failure.stderr, code: failure.code, signal: failure.signal }, direct, resolved, backend: served.errors.join("").slice(-8192), events })}`, { cause: error });
  } finally {
    await served.close();
  }
}
