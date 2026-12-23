import { execFileSync } from "node:child_process";
import fs from "node:fs";

// Root reads every file whatever its permissions, so nothing can be denied to it.
export const readsEverything = process.getuid?.() === 0 && "root reads files whatever their permissions";

// Makes a file unreadable to whoever runs the test, and returns how to make it readable again. Windows ignores the read
// bits chmod sets, so there Everyone is denied Read Data, which leaves the right to remove that entry.
export function denyRead(file: string): () => void {
  const icacls = (...args: string[]) => execFileSync("icacls", [file, ...args], { stdio: "ignore", windowsHide: true });
  if (process.platform === "win32") {
    icacls("/deny", "*S-1-1-0:(RD)");
    return () => { icacls("/remove:d", "*S-1-1-0"); };
  }
  const { mode } = fs.statSync(file);
  fs.chmodSync(file, 0);
  return () => fs.chmodSync(file, mode);
}
