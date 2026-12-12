import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";

// A watcher inherits the calling process's PATH when it takes charge of a command after Packdeck exits.
export const watcherTools = ["cat", "ls", "mv", "ps", "rm", "rmdir", "sleep", "tr"];

// An absent PATH lets a shell search its defaults. Appending system folders lets it skip a missing or
// non-executable stand-in and start an installed agent. Only link the utilities a POSIX fixture needs.
export function standInPath(bin: string, ...utilities: string[]): string {
  if (!path.isAbsolute(bin) || bin.includes(path.delimiter)) throw new Error(`Not a single absolute search folder: ${bin}`);
  if (process.platform !== "win32") {
    for (const name of utilities) {
      const file = execFileSync("/bin/sh", ["-c", 'command -v "$1"', "sh", name], { encoding: "utf8" }).trimEnd();
      if (!path.isAbsolute(file)) throw new Error(`No executable path for ${name}`);
      fs.symlinkSync(file, path.join(bin, name));
    }
  }
  return bin;
}

// Guard the process path too where the test must catch a command using process.env instead of its supplied env.
export function useStandInPath(t: TestContext, bin: string, ...utilities: string[]): void {
  const previous = process.env.PATH;
  process.env.PATH = standInPath(bin, ...utilities);
  t.after(() => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  });
}

// Settings-only switches still apply a whole profile, including marketplace registration by default.
export function fileOnlyEnv(home: string): NodeJS.ProcessEnv {
  return {
    HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
    PATH: standInPath(path.join(home, "bin")), PACKDECK_REGISTER_CLI: "0",
  };
}
