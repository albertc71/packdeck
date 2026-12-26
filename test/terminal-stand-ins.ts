import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { nodeLaunchLines } from "./hook-stand-ins.ts";
import { plainFolder } from "./scratch-folder.ts";

export const windows = process.platform === "win32";
export const macos = process.platform === "darwin";

// A folder for what a stand-in terminal launch touches: the programs on its PATH, the folder it starts in and its log.
// On Windows the program a launch ran and the folder it started in can stay in use for a moment after the launch ends,
// even when no process of the test holds them, and nothing tells the test when that ends. fs.promises.rm retries with a
// longer wait each time, about 5.5 s in all, where fs.rmSync's retries barely wait.
export function launchFolder(t: TestContext, prefix: string): string {
  const folder = plainFolder(prefix);
  t.after(() => fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 10 }));
  return folder;
}

export function makeExecutable(dir: string, name: string, body = "#!/bin/sh\nexit 0\n"): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

// Windows finds a program by its extensions, as it finds the .cmd files npm installs for these CLIs.
export function makeCli(dir: string, name: string): string {
  return windows ? makeExecutable(dir, `${name}.cmd`, "@exit /b 0\r\n") : makeExecutable(dir, name);
}

let compiled: string | undefined;
// The desktop tests' stand-in program, built once for the test process: Windows starts a terminal only as a program.
function standInProgram(): string {
  if (compiled) return compiled;
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-terminal-"));
  process.on("exit", () => fs.rmSync(folder, { recursive: true, force: true }));
  const built = path.join(folder, "stand-in-program.exe");
  const source = fileURLToPath(new URL("../desktop/test/stand-in-program.cs", import.meta.url));
  execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"), ["-nologo", `-out:${built}`, source], { stdio: "ignore" });
  compiled = built;
  return built;
}

// A terminal that adds a line of JSON to log with the words it is started with and the folder it starts in, and the
// variables that make Packdeck open it. Packdeck reads PACKDECK_TERMINAL only on Linux and on Windows opens Windows
// Terminal first, so there the stand-in program is put in bin, which must be on PATH, as wt.exe; it starts Node with the
// recorder. Packdeck tells Windows Terminal to run the Windows PowerShell under SystemRoot, so that is passed on.
export function standInTerminal(bin: string, log: string): NodeJS.ProcessEnv {
  // One appended write per start, so a second start adds a line instead of replacing the first.
  const recorder = `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), pid: process.pid, parent: process.ppid }) + "\\n");
`;
  if (!windows) return { PACKDECK_TERMINAL: makeExecutable(bin, "fake-terminal", `${nodeLaunchLines}${recorder}`) };
  const script = path.join(bin, "record-launch.mjs");
  fs.writeFileSync(script, recorder);
  const terminal = path.join(bin, "wt.exe");
  fs.copyFileSync(standInProgram(), terminal);
  fs.writeFileSync(`${terminal}.target`, [process.execPath, script].join("\n"));
  return { SystemRoot: process.env.SystemRoot };
}

export function standInTerminalWithShell(bin: string, log: string): string {
  return makeExecutable(bin, "fake-terminal", `${nodeLaunchLines}import { spawnSync } from "node:child_process";
import fs from "node:fs";
const [flag, shell, ...args] = process.argv.slice(2);
if (flag !== "-e" || args[0] !== "-c") throw new Error("expected a terminal command");
// Use Packdeck's entire wrapper; only replace the interactive shell it execs at the end.
args[args.length - 1] = "/bin/true";
const { status, stdout, stderr } = spawnSync(shell, args, { encoding: "utf8" });
const log = ${JSON.stringify(log)};
fs.writeFileSync(log + ".tmp", JSON.stringify({ status, stdout, stderr, cwd: process.cwd(), args, path: process.env.PATH }));
fs.renameSync(log + ".tmp", log);
`);
}

export async function assertTerminalWrapper(log: string): Promise<void> {
  for (const deadline = Date.now() + 10_000; !fs.existsSync(log); ) {
    if (Date.now() > deadline) throw new Error("the stand-in terminal did not record a launch");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const { status, stdout, stderr } = JSON.parse(fs.readFileSync(log, "utf8"));
  assert.equal(status, 0, `the terminal shell failed: ${stderr}`);
  assert.match(stdout, /\[Packdeck\] Command exited with status 0\./, stderr);
}

type Launch = { argv: string[]; cwd: string; pid: number; parent: number };

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

// Waits for the terminal Packdeck reported starting, process pid, to exit, then checks that it is the one start the
// stand-in recorded, in cwd, to run command. On Linux that process is the recorder; on Windows the stand-in wt.exe waits
// for the recorder it starts. So its start is recorded by then. That a launch spawns one terminal is the
// executeTerminalLaunch test's; this sees a second start only if it recorded first.
// On Windows, Windows Terminal is told to open cwd and run Windows PowerShell with a script that moves to cwd and runs
// command. On Linux the configured terminal runs a shell given "_", cwd and command as its arguments.
export async function assertLaunch(log: string, pid: number | null | undefined, cwd: string, command: string): Promise<void> {
  assert.equal(typeof pid, "number", "Packdeck reported no terminal process");
  for (const deadline = Date.now() + 20_000; running(pid!); ) {
    if (Date.now() > deadline) throw new Error(`the stand-in terminal ${pid} is still running`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const launches = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line) as Launch) : [];
  assert.equal(launches.length, 1, "the terminal was not started exactly once");
  const [{ argv, cwd: startedIn, pid: recorder, parent }] = launches;
  assert.equal(windows ? parent : recorder, pid, "the recorded start is not the terminal Packdeck reported");
  assert.equal(startedIn, cwd);
  if (windows) {
    const powershell = path.win32.join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    assert.deepEqual(argv.slice(0, -1), ["-d", cwd, powershell, "-NoExit", "-EncodedCommand"]);
    assert.deepEqual(windowsLaunchScript(argv.at(-1)!), { cwd, command });
  } else {
    assert.equal(argv.length, 8);
    assert.deepEqual([argv[0], argv[2], ...argv.slice(4, 7)], ["-e", "-c", "_", cwd, command]);
  }
}

// The folder and command of a Windows launch's PowerShell script, given as base64 of its UTF-16 text. PowerShell reads a
// folder word as written when it holds only these characters, and otherwise inside single quotes, where '' is one '.
export function windowsLaunchScript(encoded: string): { cwd: string | undefined; command: string } {
  const [location, ...command] = Buffer.from(encoded, "base64").toString("utf16le").split("\n");
  const word = location.match(/^Set-Location -LiteralPath (?:'((?:[^']|'')*)'|([A-Za-z0-9_./:\\-]+))$/);
  return { cwd: word ? (word[1]?.replaceAll("''", "'") ?? word[2]) : undefined, command: command.join("\n") };
}
