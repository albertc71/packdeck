import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readPlain, sameEntry, sameSavedFile } from "./paths.ts";
import { assertOwnedTemp, ChangedOutside, cleanupOwnedFile, createPrivateOwnedFile, sameParentDirectory, settingsCopyOwners, settingsOwnersForFingerprint, type SettingsAccess } from "./settings-access.ts";

const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
// A drive may get a different device number when it reconnects. Only the checks within one run compare it.
const identity = (stat: fs.BigIntStats) => stat.ino === 0n ? null : `${stat.ino}:${stat.birthtimeNs}`;
const recordName = (text: string) => `.settings-write-${digest(text)}.json`;

function retire(record: string, saved: fs.BigIntStats): void {
  if (!sameEntry(saved, fs.lstatSync(record, { bigint: true }))) throw new Error("the recovery record changed");
  fs.unlinkSync(record);
}

// A disconnected drive can hide the file even when its folder still looks like the same folder.
export function recoverSettingsCopy(home: string, entry: fs.Dirent, pluginOnly = false): string | undefined {
  const pattern = pluginOnly ? /^\.settings-write-plugin-[0-9a-f]{64}\.json$/ : /^\.settings-write-[0-9a-f]{64}\.json$/;
  if (!pattern.test(entry.name)) return;
  const record = path.join(home, entry.name);
  let place = record;
  let activeStage: SettingsStage | undefined;
  try {
    const saved = fs.lstatSync(record, { bigint: true });
    if (!saved.isFile() || saved.nlink !== 1n) throw new Error("the recovery record is not a plain file");
    const text = readPlain(record, record, saved, (fd) => fs.readFileSync(fd, "utf8"));
    const value = JSON.parse(text);
    if (value.stage) {
      const stage = value.stage as SettingsStage;
      if (pluginOnly !== Boolean(stage.plugin)) return;
      if (stageRecordName(stage) !== entry.name) throw new Error("the recovery record changed");
      activeStage = stage;
      const stored = settingsStageRecord(home, stage, saved);
      if (cleanSettingsStage(stage, stored.save)) stored.forget();
      return;
    }
    if (pluginOnly) return;
    if (recordName(text) !== entry.name) throw new Error("the recovery record changed");
    const { copy, real, folder, file: stagedId, size, digest: expected, owners } = value;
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
    const fallback = activeStage ? settingsStagePath(activeStage) || place : place;
    return `Packdeck kept ${settingsConflictPath(error, fallback)}, which it could not verify or remove${code ? ` (${code})` : ""}. It will check again on the next write.`;
  }
}

// The witness is a second link on the agent's volume, not a copy in the library. Its link count
// distinguishes a name someone removed from a name that can still come back with the original inode.
export type SettingsStage = {
  copy: string; anchor: string; real: string; folder: string; cell: string; file: string;
  expected: string; size: number; owners: number[]; publishTo: string; plugin?: true; privateOnly?: true; complete?: true; edited?: true | "copy" | "anchor"; retiring?: true;
};

function stageRecordName({ edited: _edited, retiring: _retiring, complete: _complete, privateOnly: _privateOnly, ...stage }: SettingsStage): string {
  const name = recordName(JSON.stringify(stage));
  return stage.plugin ? name.replace(".settings-write-", ".settings-write-plugin-") : name;
}

export function settingsStageRecord(home: string, stage: SettingsStage, saved?: fs.BigIntStats): { save: () => void; forget: () => void; transfer: () => void; unrecorded: () => boolean } {
  const name = stageRecordName(stage);
  const record = path.join(home, name);
  return {
    save() {
      const lock = path.join(home, ".write-lock");
      // A writer stops with either a complete claim or a draft that is retired with its lock.
      const pending = path.join(stageStat(lock)?.isDirectory() ? lock : home, `${name}.${randomUUID()}.next`);
      try {
        fs.writeFileSync(pending, JSON.stringify({ stage }), { flag: "wx", mode: 0o600, flush: true });
        const current = stageStat(record);
        if (saved ? !sameEntry(saved, current ?? null) : current !== undefined) throw new Error("the recovery record changed");
        fs.renameSync(pending, record);
      } finally { fs.rmSync(pending, { force: true }); }
      saved = stageStat(record);
    },
    unrecorded: () => stageStat(record) === undefined,
    transfer() {
      if (!saved) throw new Error("Packdeck could not transfer the settings record");
      retire(record, saved);
    },
    forget() {
      if (!saved) return;
      try { retire(record, saved); } catch { /* The next locked write checks the retired stage again. */ }
    },
  };
}

// A stop after the plugin journal was saved can leave both claims. That journal wins before
// its recovery is allowed to touch the file; otherwise the preparation claim takes it away.
export function transferSettingsStage(home: string, stage: SettingsStage): void {
  const file = path.join(home, stageRecordName(stage));
  const found = stageStat(file);
  if (!found) return;
  if (found.nlink !== 1n || !found.isFile()) throw stageChanged(stage);
  const record = readPlain(file, file, found, (fd) => JSON.parse(fs.readFileSync(fd, "utf8")));
  if (!record.stage || JSON.stringify(record.stage) !== JSON.stringify(stage)) throw stageChanged(stage);
  retire(file, found);
}

type StageEntry = { stage: SettingsStage; identity: fs.BigIntStats };

const stageStat = (file: string) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const safeStageStat = (file: string) => {
  try { return stageStat(file); } catch { return undefined; }
};

export function settingsStagePath(stage: SettingsStage): string {
  const cell = typeof stage.anchor === "string" ? path.dirname(stage.anchor) : undefined;
  if (!stage.privateOnly && typeof stage.copy === "string" && safeStageStat(stage.copy)) return stage.copy;
  if (typeof stage.anchor === "string" && safeStageStat(stage.anchor)) return stage.anchor;
  if (cell && safeStageStat(cell)) return cell;
  if (stage.retiring && cell) return cell;
  return stage.privateOnly && typeof stage.anchor === "string" ? stage.anchor : typeof stage.copy === "string" ? stage.copy : "";
}

class SettingsStageChanged extends ChangedOutside {
  readonly place: string;

  constructor(place: string, message = `Packdeck cannot show that ${place} is the settings copy it prepared`) {
    super(message);
    this.place = place;
  }
}

const stageChanged = (stage: SettingsStage, place = settingsStagePath(stage)) => new SettingsStageChanged(place);
export const settingsConflictPath = (error: unknown, fallback: string): string => error instanceof SettingsStageChanged ? error.place : fallback;

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const stagingName = new RegExp(`^\\.(.+)\\.${uuid}\\.tmp$`, "s");
const backupName = new RegExp(`^\\.plugin-backup-${uuid}$`);

export function assertSettingsStagePaths(stage: SettingsStage, copy = stage.copy, target = stage.publishTo): void {
  const temporary = typeof stage.copy === "string" ? stagingName.exec(path.basename(stage.copy)) : null;
  const backup = Boolean(stage.plugin && typeof stage.copy === "string" && backupName.test(path.basename(stage.copy)));
  const relative = typeof stage.copy === "string" && typeof stage.publishTo === "string" ? path.relative(path.dirname(stage.copy), stage.publishTo) : "";
  const besideTarget = Boolean(temporary && typeof stage.publishTo === "string" && temporary[1] === path.basename(stage.publishTo) && relative === path.basename(stage.publishTo));
  const backupInside = backup && relative !== "" && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
  const cell = typeof stage.anchor === "string" ? path.dirname(stage.anchor) : "";
  const badCopy = typeof stage.copy !== "string" || stage.copy !== path.resolve(copy) || (!besideTarget && !backupInside);
  const badAnchor = typeof stage.anchor !== "string" || stage.anchor !== path.resolve(stage.anchor) || path.dirname(cell) !== stage.real ||
    !/^\.packdeck-settings-[a-zA-Z0-9]{6}$/.test(path.basename(cell)) || path.basename(stage.anchor) !== "owned";
  if (badCopy || typeof stage.publishTo !== "string" || stage.publishTo !== path.resolve(target) || badAnchor ||
    !stage.file || !stage.folder || !stage.cell) {
    const conflict = badCopy && typeof stage.copy === "string" ? stage.copy
      : badAnchor && typeof stage.anchor === "string" ? stage.anchor
      : settingsStagePath(stage);
    throw stageChanged(stage, conflict);
  }
}

function stageEntries(stage: SettingsStage) {
  assertSettingsStagePaths(stage);
  const parent = path.dirname(stage.copy);
  const cell = path.dirname(stage.anchor);
  const folderStat = fs.statSync(parent, { bigint: true, throwIfNoEntry: false });
  if (!folderStat || identity(folderStat) !== stage.folder || !sameParentDirectory(parent, folderStat, stage.real)) {
    if (stageStat(stage.copy)) throw stageChanged(stage, stage.copy);
    const relocatedCell = path.join(parent, path.basename(cell));
    const foundCell = stageStat(relocatedCell);
    if (foundCell) {
      const relocatedAnchor = path.join(relocatedCell, path.basename(stage.anchor));
      throw stageChanged(stage, foundCell.isDirectory() && stageStat(relocatedAnchor) ? relocatedAnchor : relocatedCell);
    }
    return;
  }
  const cellStat = stageStat(cell);
  if (cellStat && (!cellStat.isDirectory() || identity(cellStat) !== stage.cell)) throw stageChanged(stage, cell);
  const copy = stageStat(stage.copy);
  const witness = cellStat && stageStat(stage.anchor);
  const anchor = witness?.isFile() && sameSavedFile(stage.file, identity(witness)) ? witness : undefined;
  if (witness && !anchor) throw stageChanged(stage, stage.anchor);
  const owned = copy?.isFile() && sameSavedFile(stage.file, identity(copy)) ? copy : undefined;
  const published = !copy && stageStat(stage.publishTo);
  return { copy, owned, anchor, cell: cellStat, published: Boolean(published && published.isFile() && sameSavedFile(stage.file, identity(published)) && published.nlink === 1n) };
}

export function settingsStageAway(stage: SettingsStage): boolean {
  const entries = stageEntries(stage);
  return !entries || (!entries.copy && !entries.published && !stage.retiring && (!entries.anchor || entries.anchor.nlink !== 1n) && !stage.edited);
}

// A removed exposed link can be restored directly from its sole, still-verified private link.
export function settingsBackupSource(stage: SettingsStage): string | undefined {
  const at = stageEntries(stage);
  if (!at) return;
  if (at.copy) {
    if (stage.privateOnly || !at.owned || !at.anchor || at.owned.nlink !== 2n) throw stageChanged(stage, stage.copy);
    return stage.copy;
  }
  if (at.anchor?.nlink === 1n) return stage.anchor;
}

export const settingsStagingPath = (stage: SettingsStage): string => stage.privateOnly ? stage.anchor : stage.copy;

export function assertStagedSettings({ stage, identity }: StageEntry, message: string, before?: fs.BigIntStats): fs.BigIntStats {
  const entries = stageEntries(stage);
  const links = stage.privateOnly ? 1n : 2n;
  if (!entries?.anchor || entries.anchor.nlink !== links || (stage.privateOnly && entries.copy)) throw new ChangedOutside(message);
  return assertOwnedTemp(settingsStagingPath(stage), before ?? identity, message, { links, checkMetadata: before !== undefined });
}

const SETTLE_ATTEMPTS = 20;

const onlyChangeTimeMoved = (before: fs.BigIntStats, now: fs.BigIntStats | undefined) =>
  now?.dev === before.dev && now.ino === before.ino && now.birthtimeNs === before.birthtimeNs && now.mode === before.mode &&
  now.nlink === before.nlink && now.mtimeNs === before.mtimeNs && now.size === before.size;

// Windows takes a removed link off its file only when the last program reading it lets go, and that moves the change time of the
// file, under whatever name it has by then. So a virus scanner can move it at any point after Packdeck unlinks a staged copy.
// The whole check then runs again from the new times: it passes only when nothing moved from its first look to its last, so check
// must also compare the access and contents it depends on. files[i] had seen[i], or undefined when nothing is compared with it.
export function whileLinksSettle<T>(files: string[], seen: (fs.BigIntStats | undefined)[], check: (seen: (fs.BigIntStats | undefined)[]) => T): T {
  for (let attempt = 0; ; attempt++) {
    try { return check(seen); } catch (error) {
      const now = files.map((file, i) => seen[i] && safeStageStat(file));
      const settling = seen.every((stat, i) => !stat || onlyChangeTimeMoved(stat, now[i])) && seen.some((stat, i) => stat?.ctimeNs !== now[i]?.ctimeNs);
      if (process.platform !== "win32" || attempt >= SETTLE_ATTEMPTS || !settling) throw error;
      seen = now;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt + 1);
  }
}

function checkStageBytes(stage: SettingsStage, file: string, info: fs.BigIntStats, creatorOnly: boolean, finished = stage.complete): void {
  if (info.size !== 0n && Number(info.size) !== stage.size) throw stageChanged(stage, file);
  const bytes = readPlain(file, file, info, (fd) => fs.readFileSync(fd));
  const exact = digest(bytes) === stage.expected;
  const owners = finished && !exact ? undefined : settingsOwnersForFingerprint(stage.owners, exact, bytes.length);
  if (!owners || (process.getuid && !(creatorOnly ? owners.slice(0, 1) : owners).includes(Number(info.uid)))) throw stageChanged(stage, file);
}

export function cleanSettingsStage(stage: SettingsStage, save: () => void, creatorOnly = false): boolean {
  const retireStage = () => {
    if (stage.retiring) return;
    stage.retiring = true;
    try { save(); } catch (error) { delete stage.retiring; throw error; }
  };
  const checkOwnedBytes = (file: string, info: fs.BigIntStats, kind: "copy" | "anchor") => {
    try { checkStageBytes(stage, file, info, creatorOnly); }
    catch (error) {
      if (!creatorOnly && error instanceof SettingsStageChanged && stage.edited !== kind) {
        stage.edited = kind;
        save();
      }
      throw error;
    }
  };
  let at = stageEntries(stage);
  if (!at) return false;
  if (at.copy && (stage.privateOnly || !at.owned)) throw stageChanged(stage, stage.copy);
  if (at.owned) {
    if (at.owned.nlink !== (at.anchor ? 2n : 1n)) throw stageChanged(stage, stage.copy);
    checkOwnedBytes(stage.copy, at.owned, "copy");
    if (!at.anchor) retireStage();
    if (!sameEntry(at.owned, stageEntries(stage)?.owned ?? null)) throw stageChanged(stage, stage.copy);
    fs.unlinkSync(stage.copy);
    stage.privateOnly = true;
    at = stageEntries(stage);
    if (!at) return false;
  }
  if (at.anchor) {
    // Once the exposed copy Packdeck named was edited and then removed or moved off-volume,
    // retire the hidden witness inode too; an edited private-only anchor stays until moved aside itself.
    const retireEditedWitness = !creatorOnly && (stage.edited === "copy" || (stage.edited === true && at.anchor.nlink !== 1n));
    const removed = whileLinksSettle([stage.anchor], [at.anchor], ([seen]) => {
      const anchor = seen!;
      if (!retireEditedWitness) checkOwnedBytes(stage.anchor, anchor, "anchor");
      if (anchor.nlink !== 1n && !retireEditedWitness) return false;
      retireStage();
      if (!sameEntry(anchor, stageEntries(stage)?.anchor ?? null)) throw stageChanged(stage, stage.anchor);
      fs.unlinkSync(stage.anchor);
      return true;
    });
    if (!removed) return false;
  } else {
    if (!at.published && !stage.retiring && !stage.edited) return false;
    retireStage();
  }
  if (at.cell) removeSettingsCell(stage.anchor, stage.cell);
  return true;
}

function removeSettingsCell(anchor: string, cell: string): void {
  const folder = path.dirname(anchor);
  const current = stageStat(folder);
  if (!current) return;
  if (!current.isDirectory() || identity(current) !== cell) {
    throw new SettingsStageChanged(folder, `Packdeck kept ${folder}, which is no longer its staging folder`);
  }
  try {
    fs.rmdirSync(folder);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOTEMPTY" || code === "EEXIST") {
      throw new SettingsStageChanged(folder, `Packdeck kept ${folder}, which holds another file`);
    }
    throw error;
  }
}

// Preserve access inheritance at the exposed name, but publish from the private name so a live
// settings file never has two links, even if the process stops during rename.
export function prepareSettingsPublication(stage: SettingsStage, target: string): { source: string; stat: fs.BigIntStats; publish: () => void } {
  const at = stageEntries(stage);
  if (path.resolve(target) !== stage.publishTo || !at?.anchor || (at.copy && (stage.privateOnly || !at.owned || at.anchor.nlink !== 2n)) || (!at.copy && at.anchor.nlink !== 1n)) {
    throw stageChanged(stage, at?.copy ? stage.copy : settingsStagePath(stage));
  }
  if (at.copy) {
    fs.unlinkSync(stage.copy);
    stage.privateOnly = true;
  }
  const single = stageEntries(stage);
  if (!single?.anchor || single.anchor.nlink !== 1n || single.copy ||
    single.anchor.mode !== at.anchor.mode || single.anchor.uid !== at.anchor.uid || single.anchor.gid !== at.anchor.gid) {
    throw stageChanged(stage, single?.copy ? stage.copy : stage.anchor);
  }
  const checked = whileLinksSettle([stage.anchor], [single.anchor], ([anchor]) => {
    checkStageBytes(stage, stage.anchor, anchor!, false, true);
    return anchor!;
  });
  return {
    source: stage.anchor,
    stat: checked,
    publish: () => {
      fs.renameSync(stage.anchor, target);
      // A later write may replace the published inode before this empty staging folder can be removed.
      stage.retiring = true;
    },
  };
}

export function createSettingsStage(source: string, copy: string, bytes: string | Buffer, writeVia: "path" | "fd", target: string, access: SettingsAccess | undefined,
  remember: (stage: SettingsStage, created: fs.BigIntStats) => { save: () => void; forget: () => void; unrecorded?: () => boolean }, checkFolder?: () => void,
): StageEntry & { parentStat: fs.BigIntStats; parentReal: string; cleanup: (checkFolder?: () => void) => void; finish: () => void } {
  copy = path.resolve(copy);
  const parent = path.dirname(copy);
  const real = fs.realpathSync.native(parent);
  const before = fs.statSync(parent, { bigint: true });
  const folder = identity(before);
  if (!folder) throw new ChangedOutside(`Packdeck cannot identify the folder for ${source}`);
  const cell = fs.mkdtempSync(path.join(real, ".packdeck-settings-"));
  const cellId = identity(fs.lstatSync(cell, { bigint: true }));
  const anchor = path.join(cell, "owned");
  let stage: SettingsStage | undefined;
  let created: fs.BigIntStats | undefined;
  let record: ReturnType<typeof remember> | undefined;
  let armed = false;
  const clean = (check?: () => void) => {
    check?.();
    if (!armed || !stage || !record) return;
    if (!cleanSettingsStage(stage, record.save, true)) throw stageChanged(stage);
    record.forget();
  };
  try {
    if (!cellId) throw new ChangedOutside(`Packdeck cannot identify its private staging folder for ${source}`);
    createPrivateOwnedFile(source, copy, bytes, writeVia, checkFolder, {
      anchor,
      cleanup: clean,
      conflictPath: (cleanupError) => settingsConflictPath(cleanupError, stage ? settingsStagePath(stage) : anchor),
      expose(owned) {
        created = owned.identity;
        const file = identity(created);
        if (!file || !sameParentDirectory(parent, before, real) || owned.identity.dev !== before.dev) throw new ChangedOutside(`Packdeck cannot identify its staging file for ${source}`);
        stage = { copy, anchor, real, folder, cell: cellId, file, expected: digest(bytes), size: Buffer.byteLength(bytes), owners: settingsCopyOwners(Number(created.uid), access?.uid), publishTo: path.resolve(target) };
        record = remember(stage, created);
        record.save();
        armed = true;
        const exposed = stageEntries(stage);
        if (!exposed?.anchor || exposed.copy) throw stageChanged(stage, exposed?.copy ? stage.copy : stage.anchor);
        assertOwnedTemp(anchor, owned.identity, `Packdeck's private staging file for ${source} changed before exposure`, { expectZero: true });
        try {
          fs.linkSync(anchor, copy);
          return true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if ((code !== "ENOTSUP" && code !== "EOPNOTSUPP" && code !== "ENOSYS" && code !== "EPERM") || stageStat(copy)) {
            if (!safeStageStat(copy)) stage.privateOnly = true;
            throw error;
          }
          // Keep the single verified inode in its private folder when the volume cannot link it.
          stage.privateOnly = true;
          return false;
        }
      },
    }, access);
    if (!stage || !record || !created) throw new Error(`Packdeck could not record its staged settings for ${source}`);
    const ready = stage;
    const saved = record;
    ready.complete = true;
    try { saved.save(); }
    catch (error) {
      try { clean(checkFolder); } catch (cleanup) {
        if (error instanceof Error) error.message += `; Packdeck kept ${settingsConflictPath(cleanup, settingsStagePath(ready))}: ${String(cleanup)}`;
      }
      throw error;
    }
    return {
      stage: ready, identity: created, parentStat: before, parentReal: real, cleanup: clean,
      finish() {
        // The rename already succeeded. A failed retirement save must not strand an empty cell
        // that can still be removed before another write replaces the published inode.
        if (ready.retiring) {
          try { saved.save(); } catch { /* Try the verified retirement even if the save failed. */ }
        }
        try {
          if (cleanSettingsStage(ready, saved.save)) saved.forget();
        } catch { /* Recovery still has the stage. */ }
      },
    };
  } catch (error) {
    if (cellId && !armed) {
      try {
        if ((!record || record.unrecorded?.()) && sameParentDirectory(parent, before, real)) {
          const info = stageStat(cell);
          if (created && info?.isDirectory() && identity(info) === cellId) {
            cleanupOwnedFile(cell, anchor, info, cell, created, undefined, settingsCopyOwners(Number(created.uid)), { expectEmpty: true });
          }
          removeSettingsCell(anchor, cellId);
        }
      } catch (cleanup) {
        const kept = settingsConflictPath(cleanup, created && safeStageStat(anchor) ? anchor : cell);
        if (error instanceof Error) error.message += `; Packdeck could not remove its private preparation at ${kept}: ${String(cleanup)}`;
      }
    }
    throw error;
  }
}
