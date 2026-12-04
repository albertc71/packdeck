import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test("approved pack removal is available from the command line", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-cli-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, PACKDECK_HOME: path.join(home, "packdeck"), PACKDECK_CLAUDE_HOME: path.join(home, "claude"), PACKDECK_CODEX_HOME: path.join(home, "codex"), PACKDECK_GEMINI_HOME: path.join(home, "gemini"), PACKDECK_GROK_HOME: path.join(home, "grok"), PACKDECK_AGENTS_SKILLS: path.join(home, "agents"), PACKDECK_GEMINI_SKILLS: path.join(home, "gemini-skills"), PACKDECK_REGISTER_CLI: "0" };
  const run = (...args: string[]) => execFileSync(process.execPath, [path.join(root, "src", "cli.ts"), ...args, "--json"], { env, encoding: "utf8" });
  run("add", path.join(root, "test", "fixtures", "matt"));
  run("profile", "create", "Daily mix");
  run("profile", "add", "Daily mix", "--pack", "matt", "--skill", "tdd");
  run("profile", "remove", "Daily mix", "--pack", "matt", "--skill", "tdd");
  assert.deepEqual(JSON.parse(run("remove", "matt")), { removed: "matt" });
  assert.deepEqual(JSON.parse(run("list")), []);
});
