import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { removeTree } from "./remove-tree.ts";

function busy(lock: string): never {
  throw new Error(`Packdeck is writing this library; try again. If no Packdeck process is running, inspect ${lock}`);
}

function recoverDeadWriter(home: string, lock: string): void {
  const claim = path.join(lock, "recovery");
  let fd: number;
  try {
    fd = fs.openSync(claim, "wx");
  } catch {
    return busy(lock);
  }
  let moved = false;
  let closed = false;
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8")) as { pid: number };
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return busy(lock);
    try {
      process.kill(owner.pid, 0);
      return busy(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return busy(lock);
    }
    const retired = path.join(home, `.retired-lock-${randomUUID()}`);
    fs.closeSync(fd);
    closed = true;
    fs.renameSync(lock, retired);
    moved = true;
    fs.rmSync(retired, { recursive: true, force: true });
  } finally {
    if (!moved) {
      if (!closed) fs.closeSync(fd);
      fs.rmSync(claim, { force: true });
    }
  }
}

export function withWriteLock<T>(home: string, operation: () => T): T {
  const lock = path.join(home, ".write-lock");
  const candidate = fs.mkdtempSync(path.join(home, ".lock-"));
  try {
    fs.writeFileSync(path.join(candidate, "owner.json"), JSON.stringify({ pid: process.pid }));
    try {
      fs.renameSync(candidate, lock);
    } catch (error) {
      if (!fs.existsSync(lock)) throw error;
      recoverDeadWriter(home, lock);
      try {
        fs.renameSync(candidate, lock);
      } catch (next) {
        if (fs.existsSync(lock)) return busy(lock);
        throw next;
      }
    }
    try {
      for (const entry of fs.readdirSync(home, { withFileTypes: true })) {
        if (entry.isDirectory() && /^\.(?:import|publish)-[A-Za-z0-9]{6}$/.test(entry.name)) removeTree(path.join(home, entry.name), true);
      }
      return operation();
    } finally {
      const retired = path.join(home, `.retired-lock-${randomUUID()}`);
      fs.renameSync(lock, retired);
      fs.rmSync(retired, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(candidate, { recursive: true, force: true });
  }
}

export function atomicWrite(file: string, contents: string): void {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  let renamed = false;
  try {
    fs.writeFileSync(temporary, contents, { flag: "wx" });
    fs.renameSync(temporary, file);
    renamed = true;
  } finally {
    // Once renamed, the file is written: a later step must not report the write as failed, since a caller would
    // then undo what the new file already names.
    if (!renamed) fs.rmSync(temporary, { force: true });
  }
}
