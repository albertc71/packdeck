import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";

export function contents(folder: string): string[] {
  return fs.readdirSync(folder, { recursive: true, withFileTypes: true }).map((entry) => {
    const full = path.join(entry.parentPath, entry.name);
    const name = path.relative(folder, full);
    if (entry.isSymbolicLink()) return `${name} -> ${fs.readlinkSync(full)}`;
    return entry.isDirectory() ? `${name}/` : `${name} ${fs.readFileSync(full).toString("base64")}`;
  }).sort();
}

// Moves the folder at link to moved and puts a link in its place, once the nth call of a file system function matches.
// A place that is already empty has nothing to move, and the link is put there to moved as it is. The swap's own
// rename must not count as a matching call, so the swap is marked started before it runs.
// The swap runs in finally because the matching read can fail: profiles and approvals do not exist yet in a new home.
export function redirector(t: TestContext, link: string, moved: string, place = () => fs.symlinkSync(moved, link, "junction")) {
  let started = false;
  let held: string[] | undefined;
  const redirect = () => {
    started = true;
    if (fs.lstatSync(link, { throwIfNoEntry: false })) fs.renameSync(link, moved);
    held = contents(moved);
    place();
  };
  const after = (name: "readFileSync" | "writeFileSync" | "mkdirSync" | "renameSync", matches: (file: string) => boolean, nth = 1) => {
    const original = fs[name] as (...args: unknown[]) => unknown;
    let seen = 0;
    t.mock.method(fs, name, (...args: unknown[]) => {
      try {
        return original(...args);
      } finally {
        if (!started && matches(String(args[0])) && ++seen === nth) redirect();
      }
    });
  };
  return { redirect, after, held: () => held };
}

// A standard Windows account cannot make file links; there only the case that needs one is left out.
export function canLinkFiles(t: TestContext, folder: string): boolean {
  const probe = path.join(folder, "link-probe");
  try {
    fs.symlinkSync(path.join(folder, "missing"), probe, "file");
    fs.unlinkSync(probe);
    return true;
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    t.diagnostic("this account cannot make file links, so the link-to-a-file case does not run");
    return false;
  }
}
