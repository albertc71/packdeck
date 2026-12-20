import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const windows = process.platform === "win32";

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
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + "\\n");
`;
  if (!windows) return { PACKDECK_TERMINAL: makeExecutable(bin, "fake-terminal", `#!${process.execPath}\n${recorder}`) };
  const script = path.join(bin, "record-launch.mjs");
  fs.writeFileSync(script, recorder);
  const terminal = path.join(bin, "wt.exe");
  fs.copyFileSync(standInProgram(), terminal);
  fs.writeFileSync(`${terminal}.target`, [process.execPath, script].join("\n"));
  return { SystemRoot: process.env.SystemRoot };
}

type Launch = { argv: string[]; cwd: string };

// Every start the stand-in terminal has recorded so far; a line still being written is not yet one.
export function launchesIn(log: string): Launch[] {
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line) as Launch);
}

// The starts recorded once the first one is.
export async function recordedLaunches(log: string): Promise<Launch[]> {
  for (const deadline = Date.now() + 20_000; launchesIn(log).length === 0; ) {
    if (Date.now() > deadline) throw new Error("the stand-in terminal recorded no launch");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return launchesIn(log);
}

// Checks the stand-in terminal was started once, in cwd, to run command. On Windows, Windows Terminal is told to open
// cwd and run Windows PowerShell with a script, given as base64 of its UTF-16 text, that moves to cwd and runs command.
// On Linux the configured terminal runs a shell given "_", cwd and command as its arguments.
export function assertLaunch(launches: Launch[], cwd: string, command: string): void {
  assert.equal(launches.length, 1, "the terminal was not started exactly once");
  const [{ argv, cwd: startedIn }] = launches;
  assert.equal(startedIn, cwd);
  if (windows) {
    const powershell = path.win32.join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    assert.deepEqual(argv.slice(0, -1), ["-d", cwd, powershell, "-NoExit", "-EncodedCommand"]);
    assert.equal(Buffer.from(argv.at(-1)!, "base64").toString("utf16le"), `Set-Location -LiteralPath '${cwd.replaceAll("'", "''")}'\n${command}`);
  } else {
    assert.equal(argv.length, 8);
    assert.deepEqual([argv[0], argv[2], ...argv.slice(4, 7)], ["-e", "-c", "_", cwd, command]);
  }
}
