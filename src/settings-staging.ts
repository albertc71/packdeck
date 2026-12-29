import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readPlain, sameEntry } from "./paths.ts";
import { cleanupOwnedFile, sameParentDirectory, settingsCopyOwners, settingsOwnersForFingerprint, type OwnedFileHandle } from "./settings-access.ts";

const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
// A drive may get a different device number when it reconnects. Only the checks within one run compare it.
const identity = (stat: fs.BigIntStats) => stat.ino === 0n ? null : `${stat.ino}:${stat.birthtimeNs}`;
const recordName = (text: string) => `.settings-write-${digest(text)}.json`;

// A switch may leave several copies, including one from rollback. Each gets its own record, outside the
// lock that a successor retires. Only the fingerprint, never another copy of the settings, goes there.
export function rememberSettingsCopy(home: string, temporary: string, contents: string | Buffer, owned: OwnedFileHandle, preservedOwner?: number): () => void {
  const text = JSON.stringify({
    copy: path.resolve(temporary), real: owned.parentReal, folder: identity(owned.parentStat), file: identity(owned.identity),
    size: Buffer.byteLength(contents), digest: digest(contents), owners: settingsCopyOwners(Number(owned.identity.uid), preservedOwner),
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

// A disconnected drive can hide the file even when its folder still looks like the same folder.
export function recoverSettingsCopy(home: string, entry: fs.Dirent): string | undefined {
  if (!/^\.settings-write-[0-9a-f]{64}\.json$/.test(entry.name)) return;
  const record = path.join(home, entry.name);
  let place = record;
  try {
    const saved = fs.lstatSync(record, { bigint: true });
    if (!saved.isFile() || saved.nlink !== 1n) throw new Error("the recovery record is not a plain file");
    const text = readPlain(record, record, saved, (fd) => fs.readFileSync(fd, "utf8"));
    if (recordName(text) !== entry.name) throw new Error("the recovery record changed");
    const { copy, real, folder, file: stagedId, size, digest: expected, owners } = JSON.parse(text);
    const name = typeof copy === "string" && /^\.(.+)\.[0-9a-f-]{36}\.tmp$/s.exec(path.basename(copy));
    if (!name || typeof real !== "string" || path.resolve(copy) !== copy) throw new Error("the recovery record does not name a staged settings file");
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
      if (!stagedId || identity(found) !== stagedId || !found.isFile() || found.nlink !== 1n) throw new Error(changed);
      // A stop during the private access check leaves the recorded file empty.
      if (found.size !== 0n && Number(found.size) !== size) throw new Error(changed);
      const bytes = readPlain(copy, copy, found, (fd) => fs.readFileSync(fd));
      const allowed = settingsOwnersForFingerprint(owners ?? settingsCopyOwners(), digest(bytes) === expected, bytes.length);
      if (!allowed) throw new Error(changed);
      if (!cleanupOwnedFile(parent, copy, directory, real, found, undefined, allowed)) return;
    } else {
      // A crash after rename leaves a record but no copy beside the settings. Retire it only if the staged inode was published.
      const published = fs.lstatSync(path.join(parent, name[1]), { bigint: true, throwIfNoEntry: false });
      if (!stagedId || !published?.isFile() || published.nlink !== 1n || identity(published) !== stagedId) return;
    }
    place = record;
    retire(record, saved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    return `Packdeck kept ${place}, which it could not verify or remove${code ? ` (${code})` : ""}. It will check again on the next write.`;
  }
}
