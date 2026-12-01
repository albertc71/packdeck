import fs from "node:fs";
import path from "node:path";

export function runningAlive(directory: string): boolean {
  let pid: number;
  try {
    pid = JSON.parse(fs.readFileSync(path.join(directory, "running"), "utf8")).pid;
  } catch {
    return true;
  }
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
    if (!/^[0-9a-f-]{36}(?:\.json)?$/.test(entry.name)) continue;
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
      continue;
    }
    if (typeof expires === "number" && Date.now() > expires) fs.rmSync(target, { recursive: true, force: true });
  }
}
