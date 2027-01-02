import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { linearSpec, linearUrl, translationSettings } from "./mcp-translate-fixture.ts";
import { closed, passesThrough } from "./agent-folders.ts";
import { denyEntry, denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { runInTerminal, terminalSkipReason } from "./terminal-pty.ts";

const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const translate = ["mcp", "translate"];

function terminal(args: string[], env: NodeJS.ProcessEnv, answer: string): Promise<{ status: number | null; text: string }> {
  return runInTerminal([process.execPath, bin, ...args], {
    env,
    prompt: "Type yes to write these exact entries",
    answer,
  });
}

function setup(t: test.TestContext) {
  const root = fs.realpathSync.native(scratchFolder(t, "packdeck-cli-mcp-translation-"));
  const { homes, files, current } = translationSettings(root);
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: root, USERPROFILE: root, PACKDECK_HOME: homes.packdeck, PACKDECK_REGISTER_CLI: "0",
    PACKDECK_GROK_SYSTEM_DIR: "", TERM: "dumb",
  };
  const spec = path.join(root, "linear.json");
  fs.writeFileSync(spec, linearSpec);
  const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { env, encoding: "utf8", timeout: 25_000 });
  return { root, files, current, env, spec, run };
}

// VISION.md: no standalone apply script can supply a person's exact-byte yes.
test("CLI previews without changing settings and rejects a noninteractive apply", (t) => {
  const { files, current, spec, run } = setup(t);
  const shown = run(...translate, spec, "--json");
  assert.equal(shown.status, 0, shown.stderr);
  const { sha256 } = JSON.parse(shown.stdout);
  const refused = run(...translate, spec, "--apply", "--hash", sha256);
  assert.equal(refused.status, 4, refused.stderr);
  assert.match(refused.stderr, /needs an interactive terminal/);
  assert.deepEqual(Object.values(files).map((file) => fs.readFileSync(file, "utf8")), Object.values(current));
});

// Intent: one confirmation at a real terminal writes all six configured formats, and Restore takes them back.
test("terminal preview, decline, exact-byte yes, installed inventory and Restore", { skip: terminalSkipReason }, async (t) => {
  const { files, current, env, spec, run } = setup(t);
  const shown = run(...translate, spec, "--json");
  assert.equal(shown.status, 0, shown.stderr);
  const { sha256 } = JSON.parse(shown.stdout);
  const settings = () => Object.values(files).map((file) => fs.readFileSync(file, "utf8"));
  const no = await terminal([...translate, spec, "--apply", "--hash", sha256], env, "no");
  assert.equal(no.status, 4, no.text);
  assert.match(no.text, /nothing was written/);
  assert.deepEqual(settings(), Object.values(current));
  const yes = await terminal([...translate, spec, "--apply", "--hash", sha256], env, "yes");
  assert.equal(yes.status, 0, yes.text);
  assert.match(yes.text, /Wrote 6 MCP entries/);
  for (const text of settings()) assert.ok(text.includes(linearUrl));
  const list = run("mcp", "list", "--json");
  assert.equal(list.status, 0, list.stderr);
  const projected = (JSON.parse(list.stdout) as { name: string; url: string; harnesses: string[] }[])
    .filter((server) => server.name === "linear").map((server) => [server.harnesses[0], server.url]).sort();
  assert.deepEqual(projected, ["antigravity", "claude", "codex", "gemini-cli", "grok", "opencode"].map((name) => [name, linearUrl]));
  const restored = run("restore");
  assert.equal(restored.status, 0, restored.stderr);
  assert.deepEqual(settings(), Object.values(current));
});

// Intent: the spec is only read, so a folder reached through a link may hold it; a spec that is a link is refused so
// the SHA-256 the preview shows is of the file named.
test("the spec is read from a folder reached through a link, and refused when it is a link itself", (t) => {
  const { root, spec, run } = setup(t);
  const specs = path.join(root, "specs");
  fs.mkdirSync(specs);
  fs.renameSync(spec, path.join(specs, "linear.json"));
  try { fs.symlinkSync(specs, path.join(root, "shared"), "dir"); }
  catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") { t.skip("this account cannot make file links"); return; }
    throw error;
  }
  const shown = run(...translate, path.join(root, "shared", "linear.json"), "--json");
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).specSha256, createHash("sha256").update(linearSpec).digest("hex"));
  fs.symlinkSync(path.join(specs, "linear.json"), spec, "file");
  const refused = run(...translate, spec, "--json");
  assert.equal(refused.status, 4, refused.stdout);
  assert.match(refused.stderr, /must be a plain file, not a link/);
});

// VISION.md: settings start only what the person approved. bun acts as bunx only when started by that name, and a link
// called uvx that leads to env is not uvx.
test("a package runner is written by its own name, and only when its link leads to that runner", { skip: process.platform === "win32" && "needs macOS or Linux file links for runner names" }, (t) => {
  const { root, env, run } = setup(t);
  const tools = path.join(root, "bin");
  const bun = path.join(root, "Cellar", "bun", "1.2.0", "bin", "bun");
  fs.mkdirSync(path.dirname(bun), { recursive: true });
  fs.mkdirSync(tools);
  fs.copyFileSync("/usr/bin/true", bun);
  fs.chmodSync(bun, 0o755);
  fs.symlinkSync(path.relative(tools, bun), path.join(tools, "bunx"));
  fs.symlinkSync("/usr/bin/env", path.join(tools, "uvx"));
  env.PATH = `${tools}${path.delimiter}${env.PATH}`;
  assert.equal(run("setting", "package-runners", "on").status, 0);
  const preview = (name: string, command: string, args: string[]) => {
    const spec = path.join(root, `${name}.json`);
    fs.writeFileSync(spec, JSON.stringify({ name, transport: "stdio", command, args }));
    return run(...translate, spec, "--json");
  };
  const filesystem = preview("filesystem", "bunx", ["@modelcontextprotocol/server-filesystem@2025.8.21", "/workspace"]);
  assert.equal(filesystem.status, 0, filesystem.stderr);
  const shown = JSON.parse(filesystem.stdout) as { program: { path: string; file: string }; writes: { harness: string; added: string }[] };
  assert.deepEqual([shown.program.path, shown.program.file], [path.join(tools, "bunx"), bun]);
  const opencode = shown.writes.find((write) => write.harness === "opencode")!.added;
  assert.ok(opencode.includes(JSON.stringify([path.join(tools, "bunx"), "@modelcontextprotocol/server-filesystem@2025.8.21", "/workspace"])), opencode);
  const fetch = preview("fetch", "uvx", ["mcp-server-fetch==2025.4.7"]);
  assert.equal(fetch.status, 4, fetch.stdout);
  assert.ok(fetch.stderr.includes(`which is ${fs.realpathSync.native("/usr/bin/env")}, not the package runner uvx`), fetch.stderr);
});

// Intent: when OpenCode's settings folder (or ~/.config) cannot be opened, packdeck mcp translate names that folder in
// plain words, skips OpenCode once, still offers and writes the other five agents, and Restore puts them back.
test("CLI preview, JSON output, terminal apply, stale-hash refusal, and Restore beside a closed OpenCode folder", {
  skip: readsEverything || passesThrough,
}, async (t) => {
  const { files, current, env, spec, run } = setup(t);
  const opencodeDir = path.dirname(files.opencode);
  const configDir = path.dirname(opencodeDir);
  const openHarnesses = ["antigravity", "claude", "codex", "gemini-cli", "grok"];

  for (const [folder, deny] of [[opencodeDir, denyRead], [opencodeDir, denyEntry], [configDir, denyRead]] as const) {
    closed([folder], () => {
      const text = run(...translate, spec);
      assert.equal(text.status, 0, text.stderr);
      assert.equal(text.stderr, "");
      const skippedLine = `opencode: not written (Packdeck could not open ${folder} (EACCES))`;
      assert.equal(text.stdout.split("\n").filter((line) => line === skippedLine).length, 1, text.stdout);
      assert.doesNotMatch(text.stdout, /\bl?stat\b/);
      for (const harness of openHarnesses) assert.ok(text.stdout.includes(`${harness}: `), `${harness} missing in:\n${text.stdout}`);

      const json = run(...translate, spec, "--json");
      assert.equal(json.status, 0, json.stderr);
      const parsed = JSON.parse(json.stdout) as { writes: { harness: string }[]; skipped: { harness: string; reason: string }[]; sha256: string };
      assert.deepEqual(parsed.writes.map((w) => w.harness).sort(), openHarnesses);
      assert.deepEqual(parsed.skipped, [{ harness: "opencode", reason: `Packdeck could not open ${folder} (EACCES)` }]);
      assert.match(parsed.sha256, /^[0-9a-f]{64}$/);
    }, deny);
  }

  if (terminalSkipReason) return;

  let closedSha = "";
  const reopen = denyRead(opencodeDir);
  try {
    const shown = run(...translate, spec, "--json");
    assert.equal(shown.status, 0, shown.stderr);
    closedSha = JSON.parse(shown.stdout).sha256;
    const yes = await terminal([...translate, spec, "--apply", "--hash", closedSha], env, "yes");
    assert.equal(yes.status, 0, yes.text);
    assert.ok(yes.text.includes(`opencode: not written (Packdeck could not open ${opencodeDir} (EACCES))`), yes.text);
    assert.match(yes.text, /Wrote 5 MCP entries/);
    for (const harness of openHarnesses as Array<keyof typeof files>) {
      assert.ok(fs.readFileSync(files[harness], "utf8").includes(linearUrl), harness);
    }
  } finally {
    reopen();
  }

  assert.equal(fs.readFileSync(files.opencode, "utf8"), current.opencode);
  const restored = run("restore");
  assert.equal(restored.status, 0, restored.stderr);
  assert.deepEqual(Object.values(files).map((file) => fs.readFileSync(file, "utf8")), Object.values(current));

  // Changing OpenCode's availability after preview must invalidate the preview hash before any write happens.
  const stale = await terminal([...translate, spec, "--apply", "--hash", closedSha], env, "yes");
  assert.equal(stale.status, 5, stale.text);
  assert.match(stale.text, /changed; preview it again/);
  assert.deepEqual(Object.values(files).map((file) => fs.readFileSync(file, "utf8")), Object.values(current));
});

// Intent: moving the non-plain-file and non-portable-path refusals into helpers must keep exit code 4 (REFUSED).
test("CLI returns exit 4 (REFUSED) for a hard-linked settings file or a non-portable program path", (t) => {
  const { root, files, env, spec, run } = setup(t);
  const hardLink = path.join(root, "codex-hardlink.toml");
  fs.linkSync(files.codex, hardLink);
  const linkedRes = run(...translate, spec, "--json");
  assert.equal(linkedRes.status, 4, linkedRes.stderr);
  assert.equal(JSON.parse(linkedRes.stderr).error?.code, "REFUSED");
  assert.match(linkedRes.stderr, /not a plain unlinked file within the size limit/);
  fs.unlinkSync(hardLink);

  if (process.platform === "win32") return;
  const tools = path.join(root, "dir$name");
  fs.mkdirSync(tools);
  const binary = path.join(tools, "my-mcp-tool");
  fs.copyFileSync("/usr/bin/true", binary);
  fs.chmodSync(binary, 0o755);
  env.PATH = `${tools}${path.delimiter}${env.PATH}`;
  const stdioSpec = path.join(root, "dollar-path.json");
  fs.writeFileSync(stdioSpec, JSON.stringify({ name: "dollar_tool", transport: "stdio", command: "my-mcp-tool", args: [] }));
  const pathRes = run(...translate, stdioSpec, "--json");
  assert.equal(pathRes.status, 4, pathRes.stderr);
  assert.equal(JSON.parse(pathRes.stderr).error?.code, "REFUSED");
  assert.match(pathRes.stderr, /not portable without interpolation/);
});
