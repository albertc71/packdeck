import fs from "node:fs";
import path from "node:path";

export function removeTree(target: string, force = false, beforeRetry?: () => void): void {
  try {
    fs.rmSync(target, { recursive: true, force });
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    // Windows Git clones contain read-only object files that some Node versions cannot remove recursively.
    const makeWritable = (entry: string): void => {
      const stat = fs.lstatSync(entry);
      if (stat.isSymbolicLink()) return;
      if (!(stat.mode & 0o200)) {
        beforeRetry?.();
        fs.chmodSync(entry, stat.mode | 0o200);
      }
      if (stat.isDirectory()) for (const child of fs.readdirSync(entry)) makeWritable(path.join(entry, child));
    };
    beforeRetry?.();
    makeWritable(target);
    beforeRetry?.();
    fs.rmSync(target, { recursive: true, force });
  }
}

