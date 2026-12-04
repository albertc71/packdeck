// A stuck git or agent command must fail at its time limit without leaving anything behind
// that could still change an agent's settings, and the limit's setting must be checked.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { commandRunner } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { commandLimit, PackdeckError } from "../src/store.ts";
import type { Homes } from "../src/types.ts";

const windows = process.platform === "win32";

// Like the npm launchers for Codex, this codex starts a second program, which marks that it started and would
// write Codex's settings a few seconds later. The codex waits for that program, or with "leaves" exits at once
// and leaves it running, as a command that hands work to a background program does.
// PATH and CODEX_HOME point only into the scratch folder, so no installed Codex or real Codex home is used.
function slowCodex(root: string, mode: "waits" | "leaves" = "waits"): { env: NodeJS.ProcessEnv; homes: Homes; settings: string } {
  const tools = path.join(root, "tools");
  fs.mkdirSync(tools);
  const homes = defaultHomes(root);
  const settings = path.join(homes.codex, "config.toml");
  fs.mkdirSync(homes.codex, { recursive: true });
  const writer = "require('fs').writeFileSync(process.argv[1] + '.started', ''); setTimeout(function () { require('fs').writeFileSync(process.argv[1], 'late write') }, 4000)";
  const program = `"${process.execPath}" -e "${writer}" "${settings}"`;
  // A program left behind keeps none of the command's output open, so the command's own run ends at once.
  if (windows) {
    // No codex.exe here, so the runner takes the codex.cmd route the npm launcher uses on Windows.
    fs.writeFileSync(path.join(tools, "codex.cmd"), mode === "waits" ? `@${program}\r\n` : `@start "" /b ${program} <nul >nul 2>&1\r\n`);
  } else {
    fs.writeFileSync(path.join(tools, "codex"), `#!/bin/sh\n${program}${mode === "waits" ? "" : " </dev/null >/dev/null 2>&1 &"}\n`, { mode: 0o755 });
  }
  const system = windows ? [path.join(process.env.SystemRoot ?? "C:\\Windows", "System32")] : ["/usr/bin", "/bin"];
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"));
  if (windows) {
    // Windows environments usually spell it Path, ahead of a PATH a caller adds. Node gives a child PATH, which
    // sorts first, so a codex.exe on Path, standing in for an installed Codex, must not be the one that runs.
    const installed = path.join(root, "installed");
    fs.mkdirSync(installed);
    fs.copyFileSync(path.join(system[0], "whoami.exe"), path.join(installed, "codex.exe"));
    env.Path = installed;
  }
  Object.assign(env, { PATH: [tools, ...system].join(path.delimiter), CODEX_HOME: homes.codex, PACKDECK_COMMAND_TIMEOUT_MS: "1500" });
  return { env, homes, settings };
}

// A program the test owns that no agent command started; stopping a command must leave it running.
function bystander(t: import("node:test").TestContext): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  t.after(() => child.kill());
  return child;
}

test("a timed-out codex command leaves no program behind that writes settings later", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-timeout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { env, homes, settings } = slowCodex(root);
  const other = bystander(t);
  const result = commandRunner(env, homes).run("codex", ["plugin", "add", "pd-daily@packdeck"]);
  assert.ok(fs.existsSync(`${settings}.started`), "codex's settings writer started");
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /ETIMEDOUT/);
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.equal(fs.existsSync(settings), false, "nothing wrote Codex's settings after the command timed out");
  assert.equal(other.exitCode ?? other.signalCode, null, "a program the command did not start kept running");
});

test("a codex command that exits early is not finished until the program it left behind stops", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-timeout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { env, homes, settings } = slowCodex(root, "leaves");
  const result = commandRunner(env, homes).run("codex", ["plugin", "add", "pd-daily@packdeck"]);
  assert.ok(fs.existsSync(`${settings}.started`), "codex's settings writer started");
  assert.match(result.stderr, /ETIMEDOUT/, "the program it left was stopped at the time limit");
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.equal(fs.existsSync(settings), false, "nothing wrote Codex's settings after the command returned");
});

// A terminal's Ctrl+C reaches Packdeck's process group, not the agent command's own group.
// Stopping Packdeck must still stop the command before it writes settings, as it did before commands had their own group,
// both while the codex runs and while Packdeck waits for the program a codex that already exited left behind.
for (const mode of ["waits", "leaves"] as const) test(`stopping Packdeck while a codex command ${mode === "waits" ? "runs" : "has left a program running"} stops that program too`, { skip: windows && "a Windows console sends Ctrl+C to every program attached to it" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-cancel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { env, settings } = slowCodex(root, mode);
  const script = path.join(root, "run.mts");
  const imports = (file: string) => JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "..", file)).href);
  fs.writeFileSync(script, [
    `import { commandRunner } from ${imports("src/engine.ts")};`,
    `import { defaultHomes } from ${imports("src/paths.ts")};`,
    `commandRunner(process.env, defaultHomes(${JSON.stringify(root)})).run("codex", ["plugin", "add", "pd-daily@packdeck"]);`,
  ].join("\n"));
  const packdeck = spawn(process.execPath, [script], { env: { ...env, PACKDECK_COMMAND_TIMEOUT_MS: "60000" }, stdio: "ignore" });
  const exited = once(packdeck, "exit");
  for (const deadline = Date.now() + 10_000; !fs.existsSync(`${settings}.started`); ) {
    assert.ok(Date.now() < deadline, "codex started");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  packdeck.kill("SIGINT");
  await exited;
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.equal(fs.existsSync(settings), false, "nothing wrote Codex's settings after Packdeck stopped");
});

test("the command time limit accepts only a whole number of milliseconds above zero", () => {
  assert.equal(commandLimit({}).timeout, 300_000);
  assert.equal(commandLimit({ PACKDECK_COMMAND_TIMEOUT_MS: "" }).timeout, 300_000);
  assert.equal(commandLimit({ PACKDECK_COMMAND_TIMEOUT_MS: "2500" }).timeout, 2500);
  for (const value of ["0", "-5", "1.5", "abc", "10s", " 100", "1e3", "99999999999999999999"]) {
    assert.throws(() => commandLimit({ PACKDECK_COMMAND_TIMEOUT_MS: value }), (error) => error instanceof PackdeckError && /PACKDECK_COMMAND_TIMEOUT_MS/.test(error.message), value);
  }
});
