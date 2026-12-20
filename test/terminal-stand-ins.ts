import fs from "node:fs";
import path from "node:path";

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

// Packdeck opens only Windows Terminal or PowerShell on Windows and reads PACKDECK_TERMINAL only on Linux. On Windows
// the tests find the computer's own Windows PowerShell and leave out the launch, which no stand-in could record.
export const noStandInTerminal = "Windows opens only Windows Terminal or PowerShell, so no stand-in terminal records the launch";
