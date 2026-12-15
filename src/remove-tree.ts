import fs from "node:fs";
import path from "node:path";

export function removeTree(target: string, force = false, beforeRetry?: (error: unknown) => void): void {
  try {
    fs.rmSync(target, { recursive: true, force });
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    // Windows Git clones contain read-only object files that some Node versions cannot remove recursively.
    const makeWritable = (entry: string): void => {
      const stat = fs.lstatSync(entry);
      if (stat.isSymbolicLink()) return;
      if (!(stat.mode & 0o200)) {
        beforeRetry?.(error);
        fs.chmodSync(entry, stat.mode | 0o200);
      }
      if (stat.isDirectory()) for (const child of fs.readdirSync(entry)) makeWritable(path.join(entry, child));
    };
    beforeRetry?.(error);
    makeWritable(target);
    beforeRetry?.(error);
    fs.rmSync(target, { recursive: true, force });
  }
}

