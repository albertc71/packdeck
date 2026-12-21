import fs from "node:fs";
import path from "node:path";

// Fixed Windows suffix paired with test-scoped PATHEXT below so bare-name resolution always matches
// the stand-in regardless of what PATHEXT the host environment inherited.
export const WINDOWS_STAND_IN_EXT = ".EXE";

// Write a non-executed PATH stand-in: a copied System32\whoami.exe PE binary on Windows (where Packdeck checks
// .exe/.com and PE headers) and an executable shell script on POSIX.
export function writeExecutableStandIn(dir: string, name: string): string {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    const file = path.join(dir, `${name}${WINDOWS_STAND_IN_EXT}`);
    fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), file);
    return file;
  }
  const file = path.join(dir, name);
  fs.writeFileSync(file, "#!/bin/sh\necho stand-in\n", { mode: 0o755 });
  return file;
}

// Scope PATH (and on Windows pin PATHEXT to .EXE) so bare-name lookup finds the fixture without falling through
// to host programs, then restore both variables. Deleting first normalises mixed-case Windows keys for { ...process.env }.
export function scopeExecutableSearch(pathValue: string): () => void {
  const previousPath = process.env.PATH;
  const previousPathExt = process.env.PATHEXT;
  delete process.env.PATH;
  process.env.PATH = pathValue;
  if (process.platform === "win32") {
    delete process.env.PATHEXT;
    process.env.PATHEXT = WINDOWS_STAND_IN_EXT;
  }
  return () => {
    delete process.env.PATH;
    if (previousPath !== undefined) process.env.PATH = previousPath;
    if (process.platform === "win32") {
      delete process.env.PATHEXT;
      if (previousPathExt !== undefined) process.env.PATHEXT = previousPathExt;
    }
  };
}
