import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stageImport, type StageOptions } from "../src/import-draft.ts";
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

// Stages `source`, which must name https://github.com/example/skills, with Git reading the
// local fixture instead. Only the draft's own Git home, which nothing else writes, carries the
// redirect and the file-protocol allowance the fixture needs. `config` adds more of that home's
// settings, standing in for a person's Git configuration.
export async function stageLocalGithub(env: NodeJS.ProcessEnv, repo: string, source = "https://github.com/example/skills", options: StageOptions = {}, config: [string, string][] = []) {
  const remote = "https://github.com/example/skills.git";
  const local = pathToFileURL(repo).href;
  const trace = path.join(path.dirname(repo), "git-trace.json");
  const capture = (args: string[], gitEnv?: NodeJS.ProcessEnv) => {
    const result = spawnSync("git", args, { encoding: "utf8", env: gitEnv ?? fixtureGitEnv, timeout: 10000 });
    return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr, error: result.error?.message };
  };
  // Nothing reaches the internet: the ref-list request gets github.com's success answer and any
  // other request goes to the caller's transport, or gets 404.
  const network: NetworkOptions = {
    lookup: async () => [githubAddress],
    ...options.network,
    transport: async (url, address, signal) => url.href === refList ? answer(200) : options.network?.transport ? options.network.transport(url, address, signal) : answer(404),
  };
  return stageImport(env.PACKDECK_HOME!, source, (id) => {
    const home = path.join(env.PACKDECK_HOME!, "drafts", id);
    const file = path.join(home, ".gitconfig");
    for (const [key, value] of [[`url.${local}.insteadOf`, remote], ["protocol.file.allow", "always"], ["trace2.eventTarget", trace], ...config]) {
      const result = capture(["config", "--file", file, "--add", key, value]);
      assert.equal(result.status, 0, result.stderr);
    }
  }, { ...options, network });
}
