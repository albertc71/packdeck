import fs from "node:fs";
import path from "node:path";

export function removeTree(target: string, force = false, beforeRetry?: (error: unknown) => void): void {
  try {
    fs.rmSync(target, { recursive: true, force });
  } catch (error) {
    // Windows refuses with EPERM to remove a read-only file, such as a Git object, on some Node versions. Elsewhere a
    // folder without its owner's write bit refuses with EACCES to give up its entries, and a copy keeps that mode.
    const windows = process.platform === "win32";
    if ((error as NodeJS.ErrnoException).code !== (windows ? "EPERM" : "EACCES")) throw error;
    const makeWritable = (entry: string): void => {
      const stat = fs.lstatSync(entry);
      if (stat.isSymbolicLink()) return;
      // Outside Windows only folders change: a file's mode is shared with its hard links, which may lie outside this
      // tree, as a clone of a local Git repository leaves them.
      const needed = windows ? 0o200 : stat.isDirectory() ? 0o700 : 0;
      if ((stat.mode & needed) !== needed) {
        beforeRetry?.(error);
        fs.chmodSync(entry, stat.mode | needed);
      }
      if (stat.isDirectory()) for (const child of fs.readdirSync(entry)) makeWritable(path.join(entry, child));
    };
    beforeRetry?.(error);
    makeWritable(target);
    beforeRetry?.(error);
    fs.rmSync(target, { recursive: true, force });
  }
}

// Where Windows refuses to unlink a link to a folder, the link is removed as a folder, which leaves what it leads to.
export function removeLink(target: string, confirm: () => void = () => {}): void {
  confirm();
  try {
    fs.unlinkSync(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EISDIR") {
      confirm();
      fs.rmdirSync(target);
      return;
    }
    throw error;
  }
}
