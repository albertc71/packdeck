import fs from "node:fs";
import path from "node:path";

export const DRAFT_LIFETIME_MS = 24 * 60 * 60 * 1000;

export function runningAlive(directory: string): boolean {
  const marker = path.join(directory, "running");
  let pid: number;
  let started: number;
  try {
    const record = JSON.parse(fs.readFileSync(marker, "utf8"));
    pid = record.pid;
    started = record.started;
    if (typeof started !== "number") started = fs.statSync(marker).mtimeMs;
  } catch {
    try { return Date.now() - fs.statSync(marker).mtimeMs <= DRAFT_LIFETIME_MS; } catch { return true; }
  }
  if (Date.now() - started > DRAFT_LIFETIME_MS) return false;
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function cleanExpiredDrafts(home: string): void {
  const root = path.join(home, "drafts");
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if ((!entry.isDirectory() && !entry.isFile()) || !/^[0-9a-f-]{36}(?:\.json)?$/.test(entry.name)) continue;
    const target = path.join(root, entry.name);
    const running = entry.isDirectory() && fs.existsSync(path.join(target, "running"));
    if (running) {
      if (!runningAlive(target)) fs.rmSync(target, { recursive: true, force: true });
      continue;
    }
    const file = entry.isDirectory() ? path.join(target, "draft.json") : target;
    let expires: number;
    try {
      expires = JSON.parse(fs.readFileSync(file, "utf8")).expires;
    } catch {
      if (entry.isDirectory() && Date.now() - fs.statSync(target).mtimeMs > DRAFT_LIFETIME_MS) fs.rmSync(target, { recursive: true, force: true });
      continue;
    }
    if (typeof expires === "number" && Date.now() > expires) fs.rmSync(target, { recursive: true, force: true });
  }
}
