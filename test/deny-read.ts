import { execFileSync } from "node:child_process";
import fs from "node:fs";

// Root reads every file whatever its permissions, so nothing can be denied to it.
export const readsEverything = process.getuid?.() === 0 && "root reads files whatever their permissions";

// Makes a file or folder unreadable to whoever runs the test, and returns how to make it readable again. Windows ignores
// the read bits chmod sets, so there Everyone is denied Read Data, which leaves the right to remove that entry. On a folder
// Windows then refuses only its listing, while elsewhere nothing in it can be opened either.
export const denyRead = (file: string) => deny(file, 0);

// Makes a folder refuse its listing while the files in it can still be opened by name and the folder can still be moved.
export const denyList = (folder: string) => deny(folder, 0o300);

// Makes a folder list its names but refuse to look at any of them.
export const denyEntry = (folder: string) => deny(folder, 0o400);

function deny(file: string, bits: number): () => void {
  const icacls = (...args: string[]) => execFileSync("icacls", [file, ...args], { stdio: "ignore", windowsHide: true });
  if (process.platform === "win32") {
    icacls("/deny", "*S-1-1-0:(RD)");
    return () => { icacls("/remove:d", "*S-1-1-0"); };
  }
  const { mode } = fs.statSync(file);
  fs.chmodSync(file, bits);
  return () => fs.chmodSync(file, mode);
}
