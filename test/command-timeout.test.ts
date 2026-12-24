// A stuck git or agent command must fail at its time limit without leaving anything behind
// that could still change an agent's settings, and the limit's setting must be checked.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { pathToFileURL } from "node:url";
import { assertCommandsStopped, newCommandRecord, removeCommandRecord } from "../src/command-records.ts";
import { commandRunner, openEngine } from "../src/engine.ts";
import { candidateNode } from "../src/windows-job.ts";
import { defaultHomes } from "../src/paths.ts";
import { commandLimit, PackdeckError } from "../src/store.ts";
import type { Homes } from "../src/types.ts";
import { standInPath, watcherTools } from "./agent-env.ts";
import { alive, timedCommand } from "./timed-command.ts";

const windows = process.platform === "win32";

// The command time limit slowCodex sets, in milliseconds. Starting codex's settings writer counts against it, and on a
// Windows PC at moderate load one start in sixty took 3 s, longer on a busy one. The tests that run into this limit give
// the writer a late write far past it, so starting the writer is the only step a slow computer can make miss the limit.
const timeLimit = 15_000;

// Like the npm launchers for Codex, this codex starts a second program, which marks that it started and would
// write Codex's settings a few seconds later. The codex waits for that program, or with "leaves" exits at once
// and leaves it running, as a command that hands work to a background program does. With "ignores" the program
// it leaves also ignores the interrupt, as a noninteractive shell's background programs do, and writes later.
// Node resets an inherited ignored interrupt, so that program ignores it itself. The writer waits for a delay in
// milliseconds or, when the watcher must have finished first, a release file beside the settings.
// PATH and CODEX_HOME point only into the scratch folder, so no installed Codex or real Codex home is used.
function slowCodex(
  root: string,
  mode: "waits" | "leaves" | "ignores" = "waits",
  late: number | "release" = mode === "ignores" ? 8000 : 4000,
): { env: NodeJS.ProcessEnv; homes: Homes; settings: string } {
  const tools = path.join(root, "tools");
  fs.mkdirSync(tools);
  const homes = defaultHomes(root);
  const settings = path.join(homes.codex, "config.toml");
  fs.mkdirSync(homes.codex, { recursive: true });
  const ignores = mode === "ignores" ? "process.on('SIGINT', function () {}); " : "";
  const when = late === "release"
    ? `const end = Date.now() + 60000; function wait() { if (fs.existsSync(file + '.release')) write(); else if (fs.existsSync(file + '.started') && Date.now() < end) setTimeout(wait, 20); } wait();`
    : `setTimeout(write, ${late});`;
  const writer = `${ignores}const fs = require('fs'), file = process.argv[1]; function write() { fs.writeFileSync(file, 'late write'); } fs.writeFileSync(file + '.started', String(process.pid)); ${when}`;
  const program = `"${process.execPath}" -e "${writer}" "${settings}"`;
  // A program left behind keeps none of the command's output open, so the command's own run ends at once.
  if (windows) {
    // No codex.exe here, so the runner takes the codex.cmd route the npm launcher uses on Windows.
    fs.writeFileSync(path.join(tools, "codex.cmd"), mode === "waits" ? `@${program}\r\n` : `@start "" /b ${program} <nul >nul 2>&1\r\n`);
  } else {
    fs.writeFileSync(path.join(tools, "codex"), `#!/bin/sh\n${program}${mode === "waits" ? "" : " </dev/null >/dev/null 2>&1 &"}\n`, { mode: 0o755 });
  }
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"));
  if (windows) {
    // Windows environments usually spell it Path, ahead of a PATH a caller adds. Node gives a child PATH, which
    // sorts first, so a codex.exe on Path, standing in for an installed Codex, must not be the one that runs.
    const installed = path.join(root, "installed");
    fs.mkdirSync(installed);
    fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), path.join(installed, "codex.exe"));
    env.Path = installed;
  }
  const search = standInPath(tools, ...watcherTools);
  Object.assign(env, { PATH: search, NoDefaultCurrentDirectoryInExePath: "1", CODEX_HOME: homes.codex, PACKDECK_COMMAND_TIMEOUT_MS: String(timeLimit) });
  return { env, homes, settings };
}

// A program the test owns that no agent command started; stopping a command must leave it running.
function bystander(t: import("node:test").TestContext): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  t.after(() => child.kill());
  return child;
}

// Each command and watcher has a private home and process group. Keep Windows job launches
// serial: on a busy PC starting the writer can itself take much of the time limit.
describe("Command deadlines and interrupts", { concurrency: windows ? 1 : 3 }, () => {
  // In these two tests the writer is still running when the limit stops the command, and the runner returns only once
  // everything the command started has stopped. A writer that is gone then can no longer write, so they wait no longer.
  test("a timed-out codex command leaves no program behind that writes settings later", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-timeout-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const { env, homes, settings } = slowCodex(root, "waits", 4 * timeLimit);
    const other = bystander(t);
    const result = await timedCommand(env, homes, settings);
    assert.ok(fs.existsSync(`${settings}.started`), "codex's settings writer started");
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /ETIMEDOUT/);
    assert.equal(result.writerAlive, false, "codex's settings writer was stopped with the command");
    assert.equal(result.settingsWritten, false, "nothing wrote Codex's settings");
    // Node records a child's exit only when its event loop polls. Two turns poll at least once, in whichever phase this began.
    for (let turn = 0; turn < 2; turn++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(other.exitCode ?? other.signalCode, null, "a program the command did not start kept running");
  });

  test("a codex command that exits early is not finished until the program it left behind stops", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-timeout-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const { env, homes, settings } = slowCodex(root, "leaves", 4 * timeLimit);
    const result = await timedCommand(env, homes, settings);
    assert.ok(fs.existsSync(`${settings}.started`), "codex's settings writer started");
    assert.match(result.stderr, /ETIMEDOUT/, "the program it left was stopped at the time limit");
    assert.equal(result.writerAlive, false, "the program it left was stopped before the command returned");
    assert.equal(result.settingsWritten, false, "nothing wrote Codex's settings");
  });

  // The job launcher also runs Claude Code for a Send, with controls that end the job early. Settings commands must
  // keep waiting for what they left running, whatever Packdeck itself inherited, in any spelling.
  test("a Windows agent command waits for the program it left running even when Packdeck inherited the launcher's controls", { skip: !windows && "the job launcher runs only on Windows" }, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-timeout-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const { env, homes, settings } = slowCodex(root, "leaves", 1000);
    const cancel = path.join(root, "cancel");
    fs.writeFileSync(cancel, "");
    const result = commandRunner({ ...env, PACKDECK_COMMAND_TIMEOUT_MS: "20000", PACKDECK_JOB_END_WITH_COMMAND: "1", packdeck_job_cancel: cancel }, homes).run("codex", ["plugin", "add", "pd-daily@packdeck"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(fs.readFileSync(settings, "utf8"), "late write", "the command finished only after the program it left wrote");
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
    const writer = Number(await started(settings));
    packdeck.kill("SIGINT");
    await exited;
    await until(() => !alive(writer), "the settings writer stopped");
    assert.equal(fs.existsSync(settings), false, "nothing wrote Codex's settings after Packdeck stopped");
    const records = path.join(homes.packdeck, "commands");
    await until(() => fs.readdirSync(records).length === 0, "the watcher removed the command record");
    assert.deepEqual(fs.readdirSync(records), [], "the command's record went once it stopped");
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
    const packdeck = runCodexAdd(root, { ...env, PACKDECK_COMMAND_TIMEOUT_MS: "60000" });
    const exited = once(packdeck, "exit");
    const writer = Number(await started(settings));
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
  });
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
    // On Windows, and for a record with no group yet, a later Packdeck moves the record before it checks it.
    const kept = fs.existsSync(record) ? record : `${record}-claimed`;
    assert.ok(fs.existsSync(path.join(kept, name)), `${why}: the record stayed`);
    fs.rmSync(kept, { recursive: true });
  };

  const empty = record();
  fs.writeFileSync(path.join(empty, name), "");
  refused(empty, "a record that names no command", /may still be running/);

  // Above the largest process group; checking it sends no signal. On Windows it is no job's name.
  const outside = record();
  fs.writeFileSync(path.join(outside, name), "2147483648");
  refused(outside, "a record naming no group or job a command can have", /may still be running/);

  const foreign = record();
  fs.writeFileSync(path.join(foreign, name), stopped);
  fs.writeFileSync(path.join(foreign, "notes.txt"), "keep");
  assert.throws(later, /notes\.txt, which it did not write/);
  assert.equal(fs.readFileSync(path.join(foreign, "notes.txt"), "utf8"), "keep", "the file Packdeck did not write stayed");
  refused(foreign, "a record holding a file Packdeck did not write", /did not write/);

  let unreadable = record();
  const file = path.join(unreadable, name);
  fs.writeFileSync(file, stopped);
  if (windows) execFileSync("icacls", [file, "/deny", "*S-1-1-0:(RD)"], { stdio: "ignore" });
  else fs.chmodSync(file, 0);
  assert.throws(() => fs.readFileSync(file), "the record is unreadable");
  try {
    assert.throws(later, /may still be running/);
    assert.equal(claude(), before, "an unreadable record: settings stayed as they were");
    if (!fs.existsSync(unreadable)) unreadable = `${unreadable}-claimed`;
    assert.ok(fs.existsSync(unreadable), "the record it could not read stays");
  } finally {
    if (windows) execFileSync("icacls", [path.join(unreadable, name), "/remove:d", "*S-1-1-0"], { stdio: "ignore" });
  }
  fs.rmSync(unreadable, { recursive: true });

  // A link where a record was, even to a folder holding a copy of it, cannot show its command stopped, and neither
  // a later Packdeck nor the Packdeck that ran the command changes what it leads to.
  const linked = record();
  fs.writeFileSync(path.join(linked, name), stopped);
  const copy = path.join(root, "copy");
  fs.cpSync(linked, copy, { recursive: true });
  fs.rmSync(linked, { recursive: true });
  fs.symlinkSync(copy, linked, "junction");
  assert.throws(later, /may still be running/);
  assert.equal(claude(), before, "a record that has become a link: settings stayed as they were");
  assert.throws(() => removeCommandRecord(linked), /not an agent command record Packdeck wrote/);
  assert.ok(fs.lstatSync(linked).isSymbolicLink(), "the link stayed");
  assert.deepEqual(fs.readdirSync(copy).sort(), [name, "origin"].sort(), "the folder it leads to stayed as it was");
  fs.unlinkSync(linked);

  // A record that names a command, but whose origin is gone, changed or a link, may be Packdeck's with its command
  // still running, as the watcher leaves it.
  for (const [damage, why] of [
    [(origin: string) => fs.rmSync(origin), "a record that names a command but has lost its origin"],
    [(origin: string) => fs.writeFileSync(origin, "someone else's"), "a record that names a command but whose origin was changed"],
    [(origin: string) => {
      fs.writeFileSync(path.join(root, "origin-copy"), fs.readFileSync(origin));
      fs.rmSync(origin);
      // Windows lets only an administrator link a file, so there the link leads to a folder.
      if (windows) fs.symlinkSync(root, origin, "junction");
      else fs.symlinkSync(path.join(root, "origin-copy"), origin);
    }, "a record that names a command but whose origin is a link"],
  ] as const) {
    const damaged = record();
    fs.writeFileSync(path.join(damaged, name), stopped);
    damage(path.join(damaged, "origin"));
    refused(damaged, why, /may still be running/);
  }

  // Named like a record and holding only a file a record can hold, but not written by Packdeck.
  const lookalike = fs.mkdtempSync(path.join(records, "command-"));
  fs.writeFileSync(path.join(lookalike, "result"), "keep");

  // The launcher writes its Windows session in "started"; a job started in another session cannot be looked up here.
  const session = windows ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Diagnostics.Process]::GetCurrentProcess().SessionId"], { encoding: "utf8" }).trim() : "";
  if (windows) {
    const elsewhere = record();
    fs.writeFileSync(path.join(elsewhere, name), stopped);
    fs.writeFileSync(path.join(elsewhere, "started"), String(Number(session) + 1));
    refused(elsewhere, "a record whose command started in another Windows session", /may still be running/);
    // The launcher lets the command run only after its job exists, so a record that shows it started but no longer
    // names its job cannot show the command stopped.
    const jobless = record();
    fs.writeFileSync(path.join(jobless, "started"), session);
    assert.throws(later, /may still be running/);
    assert.equal(claude(), before, "a record that shows its command started but names no job: settings stayed as they were");
    const kept = fs.existsSync(jobless) ? jobless : `${jobless}-claimed`;
    assert.equal(fs.readFileSync(path.join(kept, "started"), "utf8"), session, "the record stayed");
    fs.rmSync(kept, { recursive: true });
  }

  // A command that started and stopped; its record is all that is left.
  const finished = record();
  fs.writeFileSync(path.join(finished, name), stopped);
  if (windows) fs.writeFileSync(path.join(finished, "started"), session);
  // A Packdeck home given as a relative path, as PACKDECK_HOME may be, holds the same records.
  openEngine({ home: path.relative(process.cwd(), homes.packdeck), homes, allowRoots: [root], registerWithCli: false }).restore();
  assert.notEqual(claude(), before, "with only a stopped command's record left, the restore went ahead");
  assert.deepEqual(fs.readdirSync(records).sort(), ["command-list.txt", path.basename(lookalike), "notes"].sort());
  assert.equal(fs.readFileSync(path.join(lookalike, "result"), "utf8"), "keep");
  assert.equal(fs.readFileSync(path.join(records, "notes", "todo.txt"), "utf8"), "keep");
});

// A Windows launcher creates its job before it starts the command, so a job with nothing in it yet may still start
// one. A later Packdeck refuses while the job exists, and moves the record, which stops that launcher starting it.
test("a Windows record whose job exists before its command starts keeps settings untouched", { skip: !windows && "jobs exist only on Windows" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-job-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const claude = libraryWithProfileOn(root, homes);
  const before = claude();
  const job = `Local\\packdeck-${crypto.randomUUID()}`;
  const create = [
    `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class EmptyJob { [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern IntPtr CreateJobObject(IntPtr attributes, string name); }'`,
    "if ([EmptyJob]::CreateJobObject([IntPtr]::Zero, $env:PACKDECK_TEST_JOB) -eq [IntPtr]::Zero) { exit 2 }",
    "[Console]::Out.WriteLine('ready')",
    "$null = [Console]::In.ReadLine()",
  ].join("\n");
  const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", create], { env: { ...process.env, PACKDECK_TEST_JOB: job }, stdio: ["pipe", "pipe", "ignore"] });
  const ended = once(holder, "exit");
  t.after(() => holder.kill());
  await Promise.race([
    once(holder.stdout!, "data"),
    ended.then(() => assert.fail("the holder ended before it created the job")),
    new Promise((_, reject) => setTimeout(() => reject(new Error("the holder did not create the job within 30 seconds")), 30_000).unref()),
  ]);
  const record = newCommandRecord(homes.packdeck);
  fs.writeFileSync(path.join(record, "job"), job);
  const later = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }).restore();
  assert.throws(later, /may still be running/);
  assert.equal(claude(), before, "settings stayed as they were");
  assert.deepEqual([fs.existsSync(record), fs.existsSync(`${record}-claimed`)], [false, true], "the record was moved from where its launcher looks");
  holder.stdin!.end();
  await ended;
  later();
  assert.notEqual(claude(), before, "once the job was gone, the restore went ahead");
  assert.deepEqual(fs.readdirSync(path.join(homes.packdeck, "commands")), []);
});

// The program Packdeck runs its job launcher in here.
const launcherProgram = candidateNode(process.versions, process.execPath, undefined) ? path.basename(process.execPath) : "powershell.exe";

// Finds the job launcher a Packdeck process starts and holds it by its process handle, so the test sees that very
// launcher alive and then waits for its exit. Once the launcher's job exists it suspends the launcher at once, before
// the launcher can write "started" and let the command run; the class is compiled before Packdeck starts, since the
// launcher needs a second at most. On Node.js 26.1 or newer Packdeck first starts a Node.js that ends at once, to see
// whether it can call Windows, so a child that ended is no launcher. It reads Packdeck's process id, then one word per line: check or
// wait.
const launcherHold = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
public static class LauncherHold {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Entry {
    public int size; public int usage; public int id; public IntPtr heap; public int module; public int threads; public int parent; public int priority; public int flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string file;
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(int flags, int id);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr OpenJobObject(int access, bool inherit, string name);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("ntdll.dll")] static extern int NtSuspendProcess(IntPtr process);
  [DllImport("ntdll.dll")] static extern int NtResumeProcess(IntPtr process);
  public static Process Launcher;
  // The process id of the launcher program that the given process started, or 0.
  static int Child(int parent) {
    IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
    Entry entry = new Entry();
    entry.size = Marshal.SizeOf(typeof(Entry));
    int found = 0;
    for (bool more = Process32FirstW(snapshot, ref entry); more; more = Process32NextW(snapshot, ref entry)) {
      if (entry.parent == parent && string.Equals(entry.file, Environment.GetEnvironmentVariable("PACKDECK_TEST_LAUNCHER"), StringComparison.OrdinalIgnoreCase)) found = entry.id;
    }
    CloseHandle(snapshot);
    return found;
  }
  static void Find(int packdeck) {
    int id = Child(packdeck);
    if (id == 0) return;
    try {
      Process found = Process.GetProcessById(id);
      IntPtr held = found.Handle;
      // The id named this child while its handle was opened only if Packdeck is still its parent.
      if (Child(packdeck) == id) Launcher = found;
    } catch (ArgumentException) {
      // The child ended before its handle was opened.
    } catch (InvalidOperationException) {
    } catch (System.ComponentModel.Win32Exception) {
    }
  }
  public static string Hold(int packdeck, string records) {
    Stopwatch clock = Stopwatch.StartNew();
    string record = null;
    while (record == null) {
      if (clock.ElapsedMilliseconds > 20000) return "no record";
      if (!Directory.Exists(records)) continue;
      foreach (string folder in Directory.GetDirectories(records)) {
        FileInfo named = new FileInfo(Path.Combine(folder, "job"));
        if (named.Exists && named.Length > 0) record = folder;
      }
    }
    string job = File.ReadAllText(Path.Combine(record, "job"));
    while (true) {
      if (clock.ElapsedMilliseconds > 20000) return "no job";
      if (Launcher == null || Launcher.HasExited) {
        Find(packdeck);
        continue;
      }
      if (File.Exists(Path.Combine(record, "started"))) return "missed";
      // JOB_OBJECT_QUERY. The handle is closed at once, so the job still ends with the launcher.
      IntPtr probe = OpenJobObject(4, false, job);
      if (probe == IntPtr.Zero) continue;
      CloseHandle(probe);
      if (NtSuspendProcess(Launcher.Handle) != 0) return "not suspended";
      return File.Exists(Path.Combine(record, "started")) ? "missed" : "held";
    }
  }
  public static void Resume() { NtResumeProcess(Launcher.Handle); }
}
'@
[Console]::Out.WriteLine('ready')
$packdeck = [int][Console]::In.ReadLine()
[Console]::Out.WriteLine([LauncherHold]::Hold($packdeck, $env:PACKDECK_TEST_RECORDS))
$launcher = [LauncherHold]::Launcher
while ($null -ne ($word = [Console]::In.ReadLine())) {
  if ($word -eq 'check') { [Console]::Out.WriteLine($(if ($launcher.HasExited) { 'ended' } else { 'alive' })) }
  if ($word -eq 'wait') { [Console]::Out.WriteLine($(if ($launcher.WaitForExit(30000)) { 'ended' } else { 'alive' })) }
}
# The test ended: a launcher still there is resumed and stopped, so nothing it holds outlives the test.
if ($launcher -and -not $launcher.HasExited) { [LauncherHold]::Resume(); $launcher.Kill(); $null = $launcher.WaitForExit(10000) }
`;

// The real launcher names its job in the record and creates the job before it lets the command run. A Packdeck
// stopped outright in that moment leaves its write lock and the record. Node keeps the programs it starts on Windows
// in a job that ends them when Node stops, so the launcher ends with it, and its own job ends the command it had not
// yet let run. A later Packdeck takes over the lock and goes ahead once no job runs; the command never runs.
test("a Windows command whose Packdeck was stopped before its launcher let it run never runs", { skip: !windows && "the job launcher runs only on Windows" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-prelaunch-"));
  let launched: { hold: ChildProcess; holdEnded: Promise<unknown> } | undefined;
  let packdeck: ChildProcess | undefined;
  let exited: Promise<unknown> = Promise.resolve();
  // On every way out of the test, setup that fails before the hold or Packdeck starts included: Packdeck is stopped,
  // and the hold, once its input closes, gives up its search within 20 seconds and stops a launcher left behind. Both
  // must have ended before their scratch folder is removed.
  t.after(async () => {
    const ended = (child: ChildProcess, exit: Promise<unknown>, seconds: number) =>
      Promise.race([exit.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(child.exitCode !== null || child.signalCode !== null), seconds * 1000).unref())]);
    packdeck?.kill();
    const packdeckEnded = !packdeck || (await ended(packdeck, exited, 10));
    let holdEnded = true;
    if (launched) {
      launched.hold.stdin!.end();
      if (!(await ended(launched.hold, launched.holdEnded, 40))) {
        launched.hold.kill();
        await ended(launched.hold, launched.holdEnded, 10);
      }
      holdEnded = launched.hold.exitCode !== null || launched.hold.signalCode !== null;
    }
    assert.ok(packdeckEnded && holdEnded, "Packdeck and the launcher hold ended before the scratch folder was removed");
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { env, homes, settings } = slowCodex(root);
  const claude = libraryWithProfileOn(root, homes);
  const before = claude();
  const records = path.join(homes.packdeck, "commands");
  const hold = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", launcherHold], { env: { ...process.env, PACKDECK_TEST_RECORDS: records, PACKDECK_TEST_LAUNCHER: launcherProgram }, stdio: ["pipe", "pipe", "inherit"] });
  launched = { hold, holdEnded: once(hold, "exit") };
  const lines: string[] = [];
  let buffered = "";
  hold.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    buffered += chunk;
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      lines.push(buffered.slice(0, end).trim());
      buffered = buffered.slice(end + 1);
    }
  });
  const answer = async (word?: string) => {
    if (word) hold.stdin!.write(`${word}\n`);
    await until(() => lines.length > 0, `the launcher hold answered ${word ?? "at start"}`);
    return lines.shift();
  };
  assert.equal(await answer(), "ready");
  packdeck = runCodexAdd(root, { ...env, PACKDECK_COMMAND_TIMEOUT_MS: "60000" }, false, true);
  exited = once(packdeck, "exit");
  hold.stdin!.write(`${packdeck.pid}\n`);
  assert.equal(await answer(), "held", "the launcher was held once its job existed, before it let the command run");
  assert.equal(await answer("check"), "alive", "the launcher was running");
  const record = fs.readdirSync(records).map((name) => path.join(records, name));
  assert.equal(record.length, 1);
  assert.equal(fs.existsSync(path.join(record[0], "started")), false, "the launcher had not let the command run");
  packdeck.kill();
  await exited;
  assert.equal(await answer("wait"), "ended", "the launcher ended with the stopped Packdeck");
  assert.ok(fs.existsSync(path.join(homes.packdeck, ".write-lock")), "the stopped Packdeck left its write lock");
  assert.equal(fs.existsSync(path.join(record[0], "started")), false, "the launcher never let the command run");
  assert.equal(fs.existsSync(`${settings}.started`), false, "the command never ran");

  openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }).restore();
  assert.notEqual(claude(), before, "with the launcher and its job gone, the later Packdeck went ahead");
  assert.equal(fs.existsSync(`${settings}.started`), false, "the command never ran");
  assert.deepEqual(fs.readdirSync(records), []);
});

// The command and its watcher are Packdeck's two children. Only the watcher can still touch the record after
// the writer exits, so a check that the record survived must wait for the watcher too.
function watcherPid(packdeck: ChildProcess, record: string): number {
  const leader = Number(fs.readFileSync(path.join(record, "group"), "utf8"));
  const children = execFileSync("ps", ["-A", "-o", "pid=", "-o", "ppid="], { encoding: "utf8" })
    .trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, parent]) => parent === packdeck.pid && pid !== leader);
  assert.equal(children.length, 1, "the command has a watcher");
  return children[0][0];
}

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
  const watcher = watcherPid(packdeck, record);
  fs.writeFileSync(path.join(record, "notes.txt"), "keep");
  packdeck.kill("SIGKILL");
  await exited;
  await until(() => !alive(writer), "the watcher stopped the command");
  assert.equal(fs.existsSync(settings), false, "the writer stopped before its late write");
  await until(() => !alive(watcher), "the watcher finished checking the record");
  assert.deepEqual(fs.readdirSync(record).sort(), ["group", "notes.txt", "origin"]);
  assert.throws(() => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }).restore(), /did not write/);
});

// A codex that installs as Codex 0.173 does: plugin add copies the plugin Packdeck offers into Codex's cache, and
// plugin remove deletes that copy. An add then hangs, as a slow install does. Each add or remove goes in codex.log.
function installingCodex(root: string): { env: NodeJS.ProcessEnv; homes: Homes; log: () => string } {
  const { env, homes } = slowCodex(root);
  const tools = path.join(root, "tools");
  const script = path.join(root, "codex.cjs");
  fs.writeFileSync(script, `const fs = require("fs"), path = require("path");
const [verb, id] = process.argv.slice(3);
const root = ${JSON.stringify(root)};
const slug = id.split("@")[0];
const cache = path.join(process.env.CODEX_HOME, "plugins", "cache", "packdeck", slug);
fs.appendFileSync(path.join(root, "codex.log"), verb + " " + id + "\\n");
if (verb === "remove") { fs.rmSync(cache, { recursive: true, force: true }); process.exit(0); }
fs.cpSync(path.join(${JSON.stringify(homes.packdeck)}, "generated", "marketplace", "plugins", slug), path.join(cache, "0.0.0"), { recursive: true });
fs.writeFileSync(path.join(root, "codex.ready"), "");
setTimeout(() => {}, 60000);
`);
  if (windows) fs.writeFileSync(path.join(tools, "codex.cmd"), `@"${process.execPath}" "${script}" %*\r\n`);
  else fs.writeFileSync(path.join(tools, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(path.join(import.meta.dirname, "fixtures", "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", pack.id, "tdd");
  return {
    env: { ...env, PACKDECK_COMMAND_TIMEOUT_MS: "60000" },
    homes,
    log: () => (fs.existsSync(path.join(root, "codex.log")) ? fs.readFileSync(path.join(root, "codex.log"), "utf8") : ""),
  };
}

// An engine whose codex commands run through the real command runner and whose other agent commands do nothing.
// A Packdeck process of its own runs this same function's source.
function agentEngine(root: string, env: NodeJS.ProcessEnv) {
  const homes = defaultHomes(root);
  const real = commandRunner(env, homes);
  const runner = { run: (command: string, args: string[]) => (command === "codex" ? real.run(command, args) : { code: 0, stdout: "", stderr: "" }) };
  return openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
}

// Switches Daily mix on in a Packdeck process of its own.
function switchOnInPackdeck(root: string, env: NodeJS.ProcessEnv): ChildProcess {
  const script = path.join(root, "on.mts");
  const imports = (file: string) => JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "..", file)).href);
  fs.writeFileSync(script, [
    `import { commandRunner, openEngine } from ${imports("src/engine.ts")};`,
    `import { defaultHomes } from ${imports("src/paths.ts")};`,
    `${agentEngine.toString()}`,
    `agentEngine(${JSON.stringify(root)}, process.env).on("Daily mix");`,
  ].join("\n"));
  return spawn(process.execPath, [script], { env, stdio: "ignore" });
}

async function until(done: () => boolean, what: string): Promise<void> {
  for (const deadline = Date.now() + 30_000; !done(); await new Promise((resolve) => setTimeout(resolve, 20))) {
    assert.ok(Date.now() < deadline, what);
  }
}

// Restores as soon as the command an earlier Packdeck left has stopped, checking often.
async function restoreAtOnce(root: string, env: NodeJS.ProcessEnv): Promise<void> {
  const engine = agentEngine(root, env);
  for (const deadline = Date.now() + 30_000; ; await new Promise((resolve) => setTimeout(resolve, 20))) {
    try {
      return engine.restore();
    } catch (error) {
      assert.match((error as Error).message, /may still be running/);
      assert.ok(Date.now() < deadline, "the earlier command stopped");
    }
  }
}

// A Packdeck stopped outright while its Codex install runs never sees that install's outcome. The plugin Codex
// copied cannot be told from one installed by hand from the same marketplace, so the very next restore, run as soon
// as the install has stopped, leaves it installed, and switching the profile on refuses it as a copy Packdeck cannot verify.
test("the first restore after a Packdeck stopped during its Codex install leaves that plugin installed", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-install-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { env, homes, log } = installingCodex(root);
  const copy = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily-mix", "0.0.0");
  const packdeck = switchOnInPackdeck(root, env);
  const exited = once(packdeck, "exit");
  await until(() => fs.existsSync(path.join(root, "codex.ready")), "codex copied the plugin");
  packdeck.kill("SIGKILL");
  await exited;
  await restoreAtOnce(root, env);
  assert.equal(log(), "add pd-daily-mix@packdeck\n", "the restore removed nothing");
  assert.ok(fs.existsSync(path.join(copy, "plugin.json")), "the plugin stays installed");
  assert.throws(() => agentEngine(root, env).on("Daily mix"), /this Packdeck library cannot verify it installed that copy/);
});

// The watcher acts only on the record Packdeck gave it. Once that record no longer shows it is Packdeck's, or the
// record's place leads through a link to another folder, even one holding a copy of it, the watcher neither moves it
// nor signals the group it names.
const watcherCases = { origin: "no longer shows it is Packdeck's", linked: "has become a link to another folder" };
for (const change of ["origin", "linked"] as const) test(`the watcher leaves alone a record that ${watcherCases[change]}`, { skip: windows && "the watcher runs only on macOS and Linux" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-watcher-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { env, homes, settings } = slowCodex(root, "waits", "release");
  const packdeck = runCodexAdd(root, { ...env, PACKDECK_COMMAND_TIMEOUT_MS: "60000" });
  const exited = once(packdeck, "exit");
  const writer = Number(await started(settings));
  const records = path.join(homes.packdeck, "commands");
  const record = path.join(records, fs.readdirSync(records)[0]);
  const watcher = watcherPid(packdeck, record);
  const elsewhere = path.join(root, "elsewhere");
  if (change === "origin") fs.writeFileSync(path.join(record, "origin"), "someone else's");
  else {
    fs.cpSync(record, elsewhere, { recursive: true });
    fs.rmSync(record, { recursive: true });
    fs.symlinkSync(elsewhere, record);
  }
  packdeck.kill("SIGKILL");
  await exited;
  // A later Packdeck cannot tell from such a record that the command stopped, before or after it has.
  const later = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }).restore();
  assert.throws(later, /may still be running/, "the later Packdeck refused while the command ran");
  // The watcher must have decided to leave this live command alone before its writer can finish.
  await until(() => !alive(watcher), "the watcher finished checking the changed record");
  assert.ok(alive(writer), "the watcher did not stop the writer");
  fs.writeFileSync(`${settings}.release`, "");
  await until(() => !alive(writer), "the command ran to its end");
  assert.throws(later, /may still be running/, "the later Packdeck refused once the command ended");
  assert.equal(fs.readFileSync(settings, "utf8"), "late write", "the watcher did not stop the command");
  assert.deepEqual(fs.readdirSync(records), [path.basename(record)], "the record was not moved");
  if (change === "origin") assert.equal(fs.readFileSync(path.join(record, "origin"), "utf8"), "someone else's");
  else assert.deepEqual(fs.readdirSync(elsewhere).sort(), ["group", "origin"], "the folder the link leads to was left as it was");
});

// A Packdeck library with a profile on, so a restore that goes ahead changes Claude Code's settings. Gives a reader
// of those settings, null once restore has removed the file Packdeck created.
function libraryWithProfileOn(root: string, homes: Homes): () => string | null {
  fs.mkdirSync(homes.claude, { recursive: true });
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
  const stopAndRemove = stopBeforeRemoving(t, root);
  // The program runs far longer than finding and stopping the launcher can take on a busy computer, so the launcher
  // cannot end by itself first. Packdeck's run returns only once the program has stopped, so had the job outlived its
  // launcher, the program would have written by then.
  const { env, settings } = slowCodex(root, "waits", 60_000);
  const packdeck = runCodexAdd(root, { ...env, PACKDECK_COMMAND_TIMEOUT_MS: "120000" }, true);
  stopAndRemove(packdeck, settings);
  let output = "";
  packdeck.stdout!.on("data", (chunk) => (output += chunk));
  const exited = once(packdeck, "exit");
  await started(settings);
  // The launcher is found by its parent, the Packdeck process this test owns and keeps running. A process handle is
  // opened before the match is checked again, so the number cannot pass to another process before it is stopped.
  const stop = [
    `$found = Get-CimInstance Win32_Process -Filter "ParentProcessId=${packdeck.pid} AND Name='${launcherProgram}'"`,
    "if (@($found).Count -ne 1) { exit 3 }",
    "$launcher = Get-Process -Id $found.ProcessId",
    "$null = $launcher.Handle",
    `$again = Get-CimInstance Win32_Process -Filter "ProcessId=$($launcher.Id)"`,
    `if ($again.ParentProcessId -ne ${packdeck.pid} -or $again.CreationDate -ne $found.CreationDate) { exit 4 }`,
    "$launcher.Kill()",
    "$launcher.WaitForExit()",
  ].join("\n");
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", stop], { timeout: 60_000 });
  await exited;
  assert.equal(output.trim(), "CommandStillRunning");
  assert.equal(fs.existsSync(settings), false, "the job ended with its launcher, before the program's late write");
});

// On every way out of a test whose Packdeck runs a long command: that Packdeck is stopped, which on Windows ends its
// launcher and with it the command's job, and on macOS and Linux leaves the command to Packdeck's own cancellation or to
// its watcher, which needs the command's record. The scratch folder holding that record is removed only once Packdeck's
// own record check has retired every record, which a command that has not started yet can then no longer do, and the
// command's program named in settings.started has stopped; otherwise the test fails and its folder stays.
// It is called as soon as the folder is made, so setup that fails before Packdeck starts still removes the folder; the
// function it returns hands it that Packdeck once started. Only that Packdeck runs commands, so without one there is
// nothing to stop.
function stopBeforeRemoving(t: import("node:test").TestContext, root: string): (packdeck: ChildProcess, settings: string) => void {
  let watched: { packdeck: ChildProcess; exited: Promise<unknown>; settings: string } | undefined;
  const within = (wait: Promise<unknown>, ms: number) => Promise.race([wait.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms).unref())]);
  t.after(async () => {
    if (watched) {
      const { packdeck, exited, settings } = watched;
      if (packdeck.exitCode === null && packdeck.signalCode === null) packdeck.kill("SIGINT");
      if (!(await within(exited, 30_000))) {
        packdeck.kill("SIGKILL");
        assert.ok(await within(exited, 10_000), "Packdeck ended");
      }
      await until(() => {
        try {
          assertCommandsStopped(defaultHomes(root).packdeck);
          return true;
        } catch {
          return false;
        }
      }, "Packdeck's records showed the command stopped or unable to start before its scratch folder was removed");
      const writer = Number(fs.existsSync(`${settings}.started`) ? fs.readFileSync(`${settings}.started`, "utf8") : 0);
      if (writer > 0) await until(() => !alive(writer), "the command's program stopped before its scratch folder was removed");
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return (packdeck, settings) => {
    watched = { packdeck, exited: once(packdeck, "exit"), settings };
  };
}

// A command-line restore run while an agent command another Packdeck started is still running refuses and changes no
// settings; once that command has stopped, a restore goes ahead. The running Packdeck holds no write lock, as the
// command runner alone takes none, so the restore reaches its check of the command records.
test("a command-line restore refuses while an agent command runs, and goes ahead once it has stopped", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-cli-live-"));
  const stopAndRemove = stopBeforeRemoving(t, root);
  const { env, homes, settings } = slowCodex(root, "waits", 60_000);
  const claude = libraryWithProfileOn(root, homes);
  const before = claude();
  const packdeck = runCodexAdd(root, { ...env, PACKDECK_COMMAND_TIMEOUT_MS: "120000" });
  stopAndRemove(packdeck, settings);
  const exited = once(packdeck, "exit");
  const writer = Number(await started(settings));
  const cli: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("PACKDECK_") && key !== "CLAUDE_CONFIG_DIR" && key !== "GROK_HOME"));
  Object.assign(cli, { HOME: root, USERPROFILE: root, PACKDECK_REGISTER_CLI: "0", PACKDECK_HOME: homes.packdeck, PACKDECK_CLAUDE_HOME: homes.claude, PACKDECK_CODEX_HOME: homes.codex, PACKDECK_GEMINI_HOME: homes.gemini, PACKDECK_GROK_HOME: homes.grok });
  const restore = () => spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "src", "cli.ts"), "restore", "--json"], { env: cli, encoding: "utf8", timeout: 60_000 });

  assert.ok(alive(writer), "the command's program ran when the restore started");
  const refused = restore();
  assert.ok(alive(writer), "the command's program still ran when the restore ended");
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /may still be running/);
  assert.equal(claude(), before, "the refused restore changed no settings");

  packdeck.kill("SIGINT");
  await exited;
  for (const deadline = Date.now() + 30_000; ; await new Promise((resolve) => setTimeout(resolve, 200))) {
    const result = restore();
    if (result.status === 0) break;
    assert.match(result.stderr, /may still be running/);
    assert.equal(claude(), before, "a refused restore changed no settings");
    assert.ok(Date.now() < deadline, "the command stopped");
  }
  assert.equal(alive(writer), false, "the command's program had stopped when the restore went ahead");
  assert.notEqual(claude(), before, "once the command had stopped, the restore went ahead");
  assert.equal(fs.existsSync(settings), false, "the command was stopped before its late write");
  assert.deepEqual(fs.readdirSync(path.join(homes.packdeck, "commands")), []);
});

// Runs codex's plugin add in a Packdeck process of its own; with report, it prints the error the add ended with.
// locked runs the command holding the library's write lock, as packdeck on does.
function runCodexAdd(root: string, env: NodeJS.ProcessEnv, report = false, locked = false): ChildProcess {
  const script = path.join(root, "run.mts");
  const imports = (file: string) => JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "..", file)).href);
  const run = `commandRunner(process.env, defaultHomes(${JSON.stringify(root)})).run("codex", ["plugin", "add", "pd-daily@packdeck"])`;
  const add = locked ? `withWriteLock(defaultHomes(${JSON.stringify(root)}).packdeck, () => ${run});` : `${run};`;
  fs.writeFileSync(script, [
    `import { commandRunner } from ${imports("src/engine.ts")};`,
    `import { defaultHomes } from ${imports("src/paths.ts")};`,
    `import { withWriteLock } from ${imports("src/transaction.ts")};`,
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
