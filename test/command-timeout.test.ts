// A stuck git or agent command must fail at its time limit without leaving anything behind
// that could still change an agent's settings, and the limit's setting must be checked.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { newCommandRecord } from "../src/command-records.ts";
import { commandRunner, openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { commandLimit, PackdeckError } from "../src/store.ts";
import type { Homes } from "../src/types.ts";

const windows = process.platform === "win32";

// Like the npm launchers for Codex, this codex starts a second program, which marks that it started and would
// write Codex's settings a few seconds later. The codex waits for that program, or with "leaves" exits at once
// and leaves it running, as a command that hands work to a background program does. With "ignores" the program
// it leaves also ignores the interrupt, as a noninteractive shell's background programs do, and writes later.
// Node resets an inherited ignored interrupt, so that program ignores it itself.
// PATH and CODEX_HOME point only into the scratch folder, so no installed Codex or real Codex home is used.
function slowCodex(root: string, mode: "waits" | "leaves" | "ignores" = "waits"): { env: NodeJS.ProcessEnv; homes: Homes; settings: string } {
  const tools = path.join(root, "tools");
  fs.mkdirSync(tools);
  const homes = defaultHomes(root);
  const settings = path.join(homes.codex, "config.toml");
  fs.mkdirSync(homes.codex, { recursive: true });
  const ignores = mode === "ignores" ? "process.on('SIGINT', function () {}); " : "";
  const writer = `${ignores}require('fs').writeFileSync(process.argv[1] + '.started', String(process.pid)); setTimeout(function () { require('fs').writeFileSync(process.argv[1], 'late write') }, ${ignores ? 8000 : 4000})`;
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
  const held = path.join(root, "held");
  fs.writeFileSync(held, "mark");
  const result = commandRunner(env, homes).run("codex", ["plugin", "add", "pd-daily@packdeck"], held);
  assert.ok(fs.existsSync(`${settings}.started`), "codex's settings writer started");
  assert.match(result.stderr, /ETIMEDOUT/, "the program it left was stopped at the time limit");
  assert.equal(fs.existsSync(held), false, "the file the command held went once it stopped");
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.equal(fs.existsSync(settings), false, "nothing wrote Codex's settings after the command returned");
});

// A terminal's Ctrl+C reaches Packdeck's process group, not the agent command's own group.
// Stopping Packdeck must still stop the command before it writes settings, as it did before commands had their own group,
// both while the codex runs and while Packdeck waits for the program a codex that already exited left behind,
// including a program that ignores the interrupt.
const stoppingCases = { waits: "runs", leaves: "has left a program running", ignores: "has left a program running that ignores the interrupt" };
for (const mode of ["waits", "leaves", "ignores"] as const) test(`stopping Packdeck while a codex command ${stoppingCases[mode]} stops that program too`, { skip: windows && "a Windows console sends Ctrl+C to every program attached to it" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-cancel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { env, homes, settings } = slowCodex(root, mode);
  const packdeck = runCodexAdd(root, { ...env, PACKDECK_COMMAND_TIMEOUT_MS: "60000" });
  const exited = once(packdeck, "exit");
  await started(settings);
  packdeck.kill("SIGINT");
  await exited;
  await new Promise((resolve) => setTimeout(resolve, mode === "ignores" ? 9000 : 5000));
  assert.equal(fs.existsSync(settings), false, "nothing wrote Codex's settings after Packdeck stopped");
  assert.deepEqual(fs.readdirSync(path.join(homes.packdeck, "commands")), [], "the command's record went once it stopped");
});

// A Packdeck stopped outright, with no chance to stop its command, leaves the command's record. Until that command
// and what it started have stopped, a later Packdeck must not read or change settings they may still write.
// On macOS and Linux the program that ignores the interrupt outlives Packdeck by the watcher's grace period.
test("a later Packdeck reads settings only once a command an earlier one left running has stopped", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-later-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { env, homes, settings } = slowCodex(root, "ignores");
  const claude = libraryWithProfileOn(root, homes);
  const before = claude();
  const held = path.join(root, "held");
  fs.writeFileSync(held, "mark");
  const packdeck = runCodexAdd(root, { ...env, PACKDECK_COMMAND_TIMEOUT_MS: "60000" }, false, held);
  const exited = once(packdeck, "exit");
  const writer = Number(await started(settings));
  assert.ok(fs.existsSync(held), "the command holds the file while it runs");
  packdeck.kill("SIGKILL");
  await exited;
  const later = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }).restore();
  for (const deadline = Date.now() + 30_000; ; ) {
    try {
      later();
      break;
    } catch (error) {
      assert.match((error as Error).message, /may still be running/);
      assert.equal(claude(), before, "a refused restore changed no settings");
      assert.ok(Date.now() < deadline, "the earlier command stopped");
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  assert.throws(() => process.kill(writer, 0), { code: "ESRCH" }, "the earlier command's program had stopped when the later Packdeck went on");
  assert.notEqual(claude(), before, "the restore went ahead");
  assert.notEqual(fs.existsSync(settings) && fs.readFileSync(settings, "utf8"), "late write", "the earlier command was stopped before it wrote Codex's settings");
  assert.deepEqual(fs.readdirSync(path.join(homes.packdeck, "commands")), [], "the stopped command's record was removed");
  // On macOS and Linux the watcher removes the file once the group is empty; on Windows it goes with the launcher.
  for (const deadline = Date.now() + 10_000; fs.existsSync(held); await new Promise((resolve) => setTimeout(resolve, 100))) {
    assert.ok(Date.now() < deadline, "the file the stopped command held was removed");
  }
});

// A later Packdeck reads settings only where a command record shows its command stopped. It leaves alone what is
// not a record Packdeck wrote, even one named like a record, and a record it cannot read or confirm, or that holds a
// file it did not write, keeps settings and the record untouched.
test("command records Packdeck cannot read or confirm stop it, and other files beside them are left alone", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-records-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const claude = libraryWithProfileOn(root, homes);
  const before = claude();
  const records = path.join(homes.packdeck, "commands");
  fs.mkdirSync(path.join(records, "notes"), { recursive: true });
  fs.writeFileSync(path.join(records, "notes", "todo.txt"), "keep");
  fs.writeFileSync(path.join(records, "command-list.txt"), "keep");
  const later = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }).restore();
  const name = windows ? "job" : "group";
  // On Windows no job has this name; on Linux and macOS no process group has this number.
  const stopped = windows ? `Local\\packdeck-${crypto.randomUUID()}` : "4194301";
  const record = () => newCommandRecord(homes.packdeck);
  const refused = (record: string, why: string, message: RegExp) => {
    assert.throws(later, message, why);
    assert.equal(claude(), before, `${why}: settings stayed as they were`);
    assert.ok(fs.existsSync(path.join(record, name)), `${why}: the record stayed`);
    fs.rmSync(record, { recursive: true });
  };

  const empty = record();
  fs.writeFileSync(path.join(empty, name), "");
  refused(empty, "a record that names no command", /may still be running/);

  // Group 1 would reach every process Packdeck may signal.
  const everyone = record();
  fs.writeFileSync(path.join(everyone, name), "1");
  refused(everyone, "a record naming a group or job no command of Packdeck's can have", /may still be running/);

  const foreign = record();
  fs.writeFileSync(path.join(foreign, name), stopped);
  fs.writeFileSync(path.join(foreign, "notes.txt"), "keep");
  assert.throws(later, /notes\.txt, which it did not write/);
  assert.equal(fs.readFileSync(path.join(foreign, "notes.txt"), "utf8"), "keep", "the file Packdeck did not write stayed");
  refused(foreign, "a record holding a file Packdeck did not write", /did not write/);

  const unreadable = record();
  const file = path.join(unreadable, name);
  fs.writeFileSync(file, stopped);
  if (windows) execFileSync("icacls", [file, "/deny", "*S-1-1-0:(RD)"], { stdio: "ignore" });
  else fs.chmodSync(file, 0);
  assert.throws(() => fs.readFileSync(file), "the record is unreadable");
  try {
    assert.throws(later, /may still be running/);
    assert.equal(claude(), before, "an unreadable record: settings stayed as they were");
    assert.ok(fs.existsSync(unreadable), "the record it could not read stays");
  } finally {
    if (windows) execFileSync("icacls", [file, "/remove:d", "*S-1-1-0"], { stdio: "ignore" });
  }
  fs.rmSync(unreadable, { recursive: true });

  // Named like a record and holding only a file a record can hold, but not written by Packdeck.
  const lookalike = fs.mkdtempSync(path.join(records, "command-"));
  fs.writeFileSync(path.join(lookalike, "result"), "keep");

  const finished = record();
  fs.writeFileSync(path.join(finished, name), stopped);
  later();
  assert.notEqual(claude(), before, "with only a stopped command's record left, the restore went ahead");
  assert.deepEqual(fs.readdirSync(records).sort(), ["command-list.txt", path.basename(lookalike), "notes"].sort());
  assert.equal(fs.readFileSync(path.join(lookalike, "result"), "utf8"), "keep");
  assert.equal(fs.readFileSync(path.join(records, "notes", "todo.txt"), "utf8"), "keep");
});

// When Packdeck is stopped outright, its watcher stops the command and removes the record only if the record holds
// nothing but the group it published.
test("a command record holding a file Packdeck did not write outlasts its command", { skip: windows && "the watcher runs only on macOS and Linux" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-watcher-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { env, homes, settings } = slowCodex(root);
  const packdeck = runCodexAdd(root, { ...env, PACKDECK_COMMAND_TIMEOUT_MS: "60000" });
  const exited = once(packdeck, "exit");
  const writer = Number(await started(settings));
  const records = path.join(homes.packdeck, "commands");
  const record = path.join(records, fs.readdirSync(records)[0]);
  fs.writeFileSync(path.join(record, "notes.txt"), "keep");
  packdeck.kill("SIGKILL");
  await exited;
  for (const deadline = Date.now() + 10_000; ; await new Promise((resolve) => setTimeout(resolve, 100))) {
    try {
      process.kill(writer, 0);
    } catch {
      break;
    }
    assert.ok(Date.now() < deadline, "the watcher stopped the command");
  }
  // The watcher checks every 0.2 seconds; it would have removed the record well within this time.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.deepEqual(fs.readdirSync(record).sort(), ["group", "notes.txt", "origin"]);
  assert.throws(() => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }).restore(), /did not write/);
});

// A Packdeck library with a profile on, so a restore that goes ahead changes Claude Code's settings. Gives a reader
// of those settings, null once restore has removed the file Packdeck created.
function libraryWithProfileOn(root: string, homes: Homes): () => string | null {
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(path.join(import.meta.dirname, "fixtures", "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  engine.on("Daily mix");
  const settings = path.join(homes.claude, "settings.json");
  return () => (fs.existsSync(settings) ? fs.readFileSync(settings, "utf8") : null);
}

// The job ends with its launcher, but only the launcher can confirm the job emptied; its exit status alone does not.
test("a Windows launcher that ends before it confirms its command stopped leaves the command unconfirmed", { skip: !windows && "the job launcher runs only on Windows" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-launcher-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { env, settings } = slowCodex(root);
  const packdeck = runCodexAdd(root, { ...env, PACKDECK_COMMAND_TIMEOUT_MS: "60000" }, true);
  let output = "";
  packdeck.stdout!.on("data", (chunk) => (output += chunk));
  const exited = once(packdeck, "exit");
  await started(settings);
  // The launcher is found by its parent, the Packdeck process this test owns and keeps running. A process handle is
  // opened before the match is checked again, so the number cannot pass to another process before it is stopped.
  const stop = [
    `$found = Get-CimInstance Win32_Process -Filter "ParentProcessId=${packdeck.pid} AND Name='powershell.exe'"`,
    "if (@($found).Count -ne 1) { exit 3 }",
    "$launcher = Get-Process -Id $found.ProcessId",
    "$null = $launcher.Handle",
    `$again = Get-CimInstance Win32_Process -Filter "ProcessId=$($launcher.Id)"`,
    `if ($again.ParentProcessId -ne ${packdeck.pid} -or $again.CreationDate -ne $found.CreationDate) { exit 4 }`,
    "$launcher.Kill()",
    "$launcher.WaitForExit()",
  ].join("\n");
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", stop]);
  await exited;
  assert.equal(output.trim(), "CommandStillRunning");
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.equal(fs.existsSync(settings), false, "the job ended with its launcher");
});

// Runs codex's plugin add in a Packdeck process of its own; with report, it prints the error the add ended with.
function runCodexAdd(root: string, env: NodeJS.ProcessEnv, report = false, held?: string): ChildProcess {
  const script = path.join(root, "run.mts");
  const imports = (file: string) => JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "..", file)).href);
  const add = `commandRunner(process.env, defaultHomes(${JSON.stringify(root)})).run("codex", ["plugin", "add", "pd-daily@packdeck"], ${JSON.stringify(held ?? null)} ?? undefined);`;
  fs.writeFileSync(script, [
    `import { commandRunner } from ${imports("src/engine.ts")};`,
    `import { defaultHomes } from ${imports("src/paths.ts")};`,
    report ? `try { ${add} console.log("returned"); } catch (error) { console.log(error.constructor.name); }` : add,
  ].join("\n"));
  return spawn(process.execPath, [script], { env, stdio: ["ignore", report ? "pipe" : "ignore", "ignore"] });
}

// Waits for codex's settings writer to start and gives its process id.
async function started(settings: string): Promise<string> {
  for (const deadline = Date.now() + 10_000; ; ) {
    const pid = fs.existsSync(`${settings}.started`) ? fs.readFileSync(`${settings}.started`, "utf8") : "";
    if (pid) return pid;
    assert.ok(Date.now() < deadline, "codex started");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("the command time limit accepts only a whole number of milliseconds above zero", () => {
  assert.equal(commandLimit({}).timeout, 300_000);
  assert.equal(commandLimit({ PACKDECK_COMMAND_TIMEOUT_MS: "" }).timeout, 300_000);
  assert.equal(commandLimit({ PACKDECK_COMMAND_TIMEOUT_MS: "2500" }).timeout, 2500);
  for (const value of ["0", "-5", "1.5", "abc", "10s", " 100", "1e3", "99999999999999999999"]) {
    assert.throws(() => commandLimit({ PACKDECK_COMMAND_TIMEOUT_MS: value }), (error) => error instanceof PackdeckError && /PACKDECK_COMMAND_TIMEOUT_MS/.test(error.message), value);
  }
});
