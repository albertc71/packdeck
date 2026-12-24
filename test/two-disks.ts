import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";

// Puts a folder on a disk of its own as far as moves are concerned: a rename into or out of it is refused the way the
// system refuses one between disks, since a second disk cannot be had on every computer. Everything after that is real.
export function onAnotherDisk(t: TestContext, folder: string): void {
  const inside = (file: string) => file.startsWith(folder + path.sep);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (inside(from) !== inside(to)) throw Object.assign(new Error("Cross-device rename"), { code: "EXDEV" });
    rename(from, to);
  });
}

// Has a folder on a disk that ignores case, as disks on Windows and macOS do, as far as looking for a name goes: what is
// there under the same name in another case is found.
export function ignoresCase(t: TestContext, folder: string): void {
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const beside = path.dirname(file);
    const found = !file.startsWith(folder + path.sep) || lstat(file, { throwIfNoEntry: false }) || !fs.existsSync(beside)
      ? undefined : fs.readdirSync(beside).find((name) => name.toLowerCase() === path.basename(file).toLowerCase());
    return lstat(found ? path.join(beside, found) : file, options);
  });
}
