import fs from "node:fs";
import path from "node:path";

// A Windows write can retain its original handle across a deny-write ACL. Match that handle to the
// actual directory entry so the same failure injections and publication checks still observe the write.
export function writtenPath(target: fs.PathOrFileDescriptor, dirs: string[]): string | undefined {
  if (typeof target === "string") return path.resolve(target);
  if (typeof target !== "number") return undefined;
  const open = fs.fstatSync(target, { bigint: true });
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const file = path.resolve(dir, name);
      const entry = fs.lstatSync(file, { bigint: true });
      if (entry.dev === open.dev && entry.ino === open.ino) return file;
    }
  }
}
