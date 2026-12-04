// A stuck git or agent command must fail at its time limit without leaving anything behind
// that could still change an agent's settings, and the limit's setting must be checked.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { commandRunner } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { commandLimit, PackdeckError } from "../src/store.ts";

const windows = process.platform === "win32";

// Like the npm launchers for Codex, this codex starts a second program and waits for it.
// That program would write Codex's settings a few seconds later.
function slowCodex(root: string): { env: NodeJS.ProcessEnv; settings: string } {
  const tools = path.join(root, "tools");
  fs.mkdirSync(tools);
  const settings = path.join(root, "config.toml");
  const writer = "setTimeout(function () { require('fs').writeFileSync(process.argv[1], 'late write') }, 4000)";
  if (windows) {
    // No codex.exe here, so the runner takes the codex.cmd route the npm launcher uses on Windows.
    fs.writeFileSync(path.join(tools, "codex.cmd"), `@"${process.execPath}" -e "${writer}" "${settings}"\r\n`);
  } else {
    fs.writeFileSync(path.join(tools, "codex"), `#!/bin/sh\n"${process.execPath}" -e "${writer}" "${settings}"\n`, { mode: 0o755 });
  }
  const system = windows ? [path.join(process.env.SystemRoot ?? "C:\\Windows", "System32")] : ["/usr/bin", "/bin"];
  return { env: { ...process.env, PATH: [tools, ...system].join(path.delimiter), PACKDECK_COMMAND_TIMEOUT_MS: "1500" }, settings };
}

test("a timed-out codex command leaves no program behind that writes settings later", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-timeout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { env, settings } = slowCodex(root);
  const result = commandRunner(env, defaultHomes(root)).run("codex", ["plugin", "add", "pd-daily@packdeck"]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /ETIMEDOUT/);
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.equal(fs.existsSync(settings), false, "nothing wrote Codex's settings after the command timed out");
});

test("the command time limit accepts only a whole number of milliseconds above zero", () => {
  assert.equal(commandLimit({}).timeout, 300_000);
  assert.equal(commandLimit({ PACKDECK_COMMAND_TIMEOUT_MS: "" }).timeout, 300_000);
  assert.equal(commandLimit({ PACKDECK_COMMAND_TIMEOUT_MS: "2500" }).timeout, 2500);
  for (const value of ["0", "-5", "1.5", "abc", "10s", " 100", "1e3", "99999999999999999999"]) {
    assert.throws(() => commandLimit({ PACKDECK_COMMAND_TIMEOUT_MS: value }), (error) => error instanceof PackdeckError && /PACKDECK_COMMAND_TIMEOUT_MS/.test(error.message), value);
  }
});
