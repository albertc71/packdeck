import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { linearSpec, linearUrl, translationSettings } from "./mcp-translate-fixture.ts";
import { scratchFolder } from "./scratch-folder.ts";

const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const translate = ["mcp", "translate"];

function terminal(args: string[], env: NodeJS.ProcessEnv, answer: string): Promise<{ status: number | null; text: string }> {
  const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
  const command = [process.execPath, bin, ...args].map(quote).join(" ");
  const driver = process.platform === "darwin" ? ["-q", "/dev/null", process.execPath, bin, ...args] : ["-qefc", command, "/dev/null"];
  const child = spawn("script", driver, { env, timeout: 25_000 });
  return new Promise((resolve, reject) => {
    let text = "";
    let replied = false;
    child.stdout.on("data", (chunk: Buffer) => {
      text += chunk.toString();
      if (!replied && text.includes("Type yes to write these exact entries")) {
        replied = true;
        child.stdin.end(`${answer}\n`);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => { text += chunk.toString(); });
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", (status) => resolve({ status, text }));
  });
}

function setup(t: test.TestContext) {
  const root = scratchFolder(t, "packdeck-cli-mcp-translation-");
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
  return { files, current, env, spec, run };
}

// PACK-393 and VISION.md: no standalone apply script can supply a person's exact-byte yes.
test("CLI previews without changing settings and rejects a noninteractive apply", (t) => {
  const { files, current, spec, run } = setup(t);
  const shown = run(...translate, spec, "--json");
  assert.equal(shown.status, 0, shown.stderr);
  const { sha256 } = JSON.parse(shown.stdout);
  const refused = run(...translate, spec, "--apply", "--hash", sha256);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /needs an interactive terminal/);
  assert.deepEqual(Object.values(files).map((file) => fs.readFileSync(file, "utf8")), Object.values(current));
});

// PACK-393: one real CLI confirmation writes all six configured formats, and Restore takes them back.
test("terminal preview, decline, exact-byte yes, installed inventory and Restore", { skip: process.platform === "win32" && "Windows does not supply the script pseudo-terminal launcher" }, async (t) => {
  const { files, current, env, spec, run } = setup(t);
  const shown = run(...translate, spec, "--json");
  assert.equal(shown.status, 0, shown.stderr);
  const { sha256 } = JSON.parse(shown.stdout);
  const settings = () => Object.values(files).map((file) => fs.readFileSync(file, "utf8"));
  const no = await terminal([...translate, spec, "--apply", "--hash", sha256], env, "no");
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
