import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readPlain, sameEntry } from "./paths.ts";
import { cleanupOwnedFile, sameParentDirectory, type OwnedFileHandle } from "./settings-access.ts";

const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
// A drive may get a different device number when it reconnects. Only the checks within one run compare it.
const identity = (stat: fs.BigIntStats) => stat.ino === 0n ? null : `${stat.ino}:${stat.birthtimeNs}`;
const recordName = (text: string) => `.settings-write-${digest(text)}.json`;

// A switch may leave several copies, including one from rollback. Each gets its own record, outside the
// lock that a successor retires. Only the fingerprint, never another copy of the settings, goes there.
export function rememberSettingsCopy(home: string, temporary: string, contents: string | Buffer, owned: OwnedFileHandle): () => void {
  const text = JSON.stringify({
    copy: path.resolve(temporary), real: owned.parentReal, folder: identity(owned.parentStat), file: identity(owned.identity),
    size: Buffer.byteLength(contents), digest: digest(contents),
  });
  const name = recordName(text);
  const pending = path.join(home, ".write-lock", name);
  const record = path.join(home, name);
  // The lock takes an incomplete record with it if this write stops before any settings bytes land.
  fs.writeFileSync(pending, text, { flag: "wx", mode: 0o600, flush: true });
  fs.renameSync(pending, record);
  const saved = fs.lstatSync(record, { bigint: true });
  return () => {
    // The copy has already been published or removed. A leftover record must not turn that success into a refusal.
    try { retire(record, saved); } catch { /* the next locked write checks it again */ }
  };
}

function retire(record: string, saved: fs.BigIntStats): void {
  if (!sameEntry(saved, fs.lstatSync(record, { bigint: true }))) throw new Error("the recovery record changed");
  fs.unlinkSync(record);
}

// A missing folder can be a disconnected drive. Only absence inside the original folder retires the record.
export function recoverSettingsCopy(home: string, entry: fs.Dirent): string | undefined {
  if (!/^\.settings-write-[0-9a-f]{64}\.json$/.test(entry.name)) return;
  const record = path.join(home, entry.name);
  let place = record;
  try {
    const saved = fs.lstatSync(record, { bigint: true });
    if (!saved.isFile() || saved.nlink !== 1n) throw new Error("the recovery record is not a plain file");
    const text = readPlain(record, record, saved, (fd) => fs.readFileSync(fd, "utf8"));
    if (recordName(text) !== entry.name) throw new Error("the recovery record changed");
    const { copy, real, folder, file, size, digest: expected } = JSON.parse(text);
    if (typeof copy !== "string" || typeof real !== "string" || path.resolve(copy) !== copy || !/^\..+\.[0-9a-f-]{36}\.tmp$/s.test(path.basename(copy))) {
      throw new Error("the recovery record does not name a staged settings file");
    }
    place = copy;
    const parent = path.dirname(copy);
    const directory = fs.statSync(parent, { bigint: true });
    const found = fs.lstatSync(copy, { bigint: true, throwIfNoEntry: false });
    if (!folder || identity(directory) !== folder || !sameParentDirectory(parent, directory, real)) {
      if (!found) return;
      throw new Error("the folder changed");
    }
    if (found) {
      const changed = "the staged settings file changed";
      if (!file || identity(found) !== file || !found.isFile() || found.nlink !== 1n) throw new Error(changed);
      // A stop during the private access check leaves the recorded file empty.
      if (found.size !== 0n && Number(found.size) !== size) throw new Error(changed);
      const bytes = readPlain(copy, copy, found, (fd) => fs.readFileSync(fd));
      if (bytes.length !== 0 && digest(bytes) !== expected) throw new Error(changed);
      cleanupOwnedFile(parent, copy, directory, real, found);
    }
    place = record;
    retire(record, saved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    return `Packdeck kept ${place}, which it could not verify or remove${code ? ` (${code})` : ""}. It will check again on the next write.`;
  }
}
