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

// A terminal that records the words it is started with and the folder it starts in, as JSON in log, and returns the
// variables that make Packdeck open it. Packdeck reads PACKDECK_TERMINAL only on Linux and on Windows opens Windows
// Terminal first, so there the stand-in program is put in bin, which must be on PATH, as wt.exe; it starts Node with
// the recorder.
export function standInTerminal(bin: string, log: string): NodeJS.ProcessEnv {
  // Written whole before the log appears, so a reader never meets half of it.
  const recorder = `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(`${log}.part`)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }, null, 2));
fs.renameSync(${JSON.stringify(`${log}.part`)}, ${JSON.stringify(log)});
`;
  if (!windows) return { PACKDECK_TERMINAL: makeExecutable(bin, "fake-terminal", `#!${process.execPath}\n${recorder}`) };
  const script = path.join(bin, "record-launch.mjs");
  fs.writeFileSync(script, recorder);
  const terminal = path.join(bin, "wt.exe");
  fs.copyFileSync(standInProgram(), terminal);
  fs.writeFileSync(`${terminal}.target`, [process.execPath, script].join("\n"));
  return {};
}

// What a stand-in terminal recorded once it has started. Windows Terminal is given the PowerShell script it runs
// encoded, so there the script's lines follow its words.
export async function recordedLaunch(log: string): Promise<{ argv: string[]; cwd: string }> {
  for (const deadline = Date.now() + 20_000; !fs.existsSync(log); ) {
    if (Date.now() > deadline) throw new Error("the stand-in terminal recorded no launch");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const recorded = JSON.parse(fs.readFileSync(log, "utf8")) as { argv: string[]; cwd: string };
  const encoded = recorded.argv.indexOf("-EncodedCommand");
  if (encoded >= 0) recorded.argv.push(...Buffer.from(recorded.argv[encoded + 1], "base64").toString("utf16le").split("\n"));
  return recorded;
}
