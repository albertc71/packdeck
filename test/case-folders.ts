import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// True when folder tells names apart by case: natively on Linux, and on Windows through the per-folder case
// flag (which needs the Windows Subsystem for Linux feature); folders made inside it later inherit the flag.
// The answer comes from what the folder does, so a volume that refuses the flag is reported, not failed.
export function caseSensitive(folder: string): boolean {
  if (process.platform === "win32") spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "fsutil.exe"), ["file", "setCaseSensitiveInfo", folder, "enable"], { stdio: "ignore", windowsHide: true });
  fs.mkdirSync(path.join(folder, "Probe"));
  fs.mkdirSync(path.join(folder, "probe"), { recursive: true });
  const distinct = fs.readdirSync(folder).filter((name) => name.toLowerCase() === "probe").length === 2;
  for (const name of ["Probe", "probe"]) fs.rmSync(path.join(folder, name), { recursive: true, force: true });
  return distinct;
}
