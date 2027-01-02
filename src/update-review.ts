// What a pack update would change, worked out from the saved copy and the fetched one before anything is replaced.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { flagLines, LIMITS, REACH_KINDS, scanTree, type EmbeddedDeclaration, type Finding, type LineFlag, type ReachKind, type ScanResult } from "./checks.ts";
import { embeddedDeclaration, findManifests } from "./import-draft.ts";
import { comparisonFlags, lineDiff, type DiffRow } from "./line-diff.ts";
import { MOD_WARNING } from "./mod-words.ts";
import { modWords, treeMods, type PackMod } from "./mods.ts";
import { folderSpelling } from "./paths.ts";
import { MANIFESTS, PackReader, packParts, type ExecPart } from "./plugin-parts.ts";
import type { PackRecord } from "./types.ts";

export interface ReviewFile {
  path: string;
  change: "added" | "removed" | "changed";
  // The changed lines with a few unchanged ones around each; line numbers show where lines were left out.
  rows?: DiffRow[];
  // What the checks mark on the shown lines of the new file, read from the whole file; line is the row's own number.
  flags?: LineFlag[];
  // Changed lines beyond what one review carries.
  hidden?: number;
  note?: string;
}

export interface ReviewPart {
  kind: "hook" | "server";
  change: "added" | "changed" | "removed";
  label: string;
  command: string;
  // The command it replaces, when the declaration's own command changed.
  was?: string;
  refused: string | null;
  // The review's files this part is declared in or runs.
  files: string[];
}

export interface ReviewAccess {
  kind: ReachKind;
  // The saved copy had no access of this kind at all.
  first: boolean;
  whats: string[];
}

export interface ReviewWarning {
  severity: Finding["severity"];
  message: string;
  file: string | null;
  line: number | null;
  skill: string | null;
}

export interface UpdateReview {
  // Names the saved copy and the fetched files this review shows; applying takes it back.
  stamp: string;
  // The plugin's own version numbers when both name one and they differ, otherwise null.
  version: { from: string; to: string } | null;
  commit: { from: string; to: string } | null;
  files: ReviewFile[];
  parts: ReviewPart[];
  access: ReviewAccess[];
  warnings: ReviewWarning[];
  // What a mod can do, said once for every mod the warnings name.
  modWarning?: string;
  // A check reached its limit on findings, so the warnings listed here may not be all of the new ones.
  warningsCut: boolean;
}

export interface TreeFile {
  absolute: string;
  digest: string;
  link: boolean;
  executable: boolean;
}

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Every file and link of a saved or fetched copy. Git's own folder is history, not the pack's files, and differs between
// two clones of one commit.
export function treeFiles(root: string): Map<string, TreeFile> {
  const found = new Map<string, TreeFile>();
  const visit = (folder: string, prefix: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const absolute = path.join(folder, entry.name);
      const relative = prefix + entry.name;
      if (entry.isDirectory()) visit(absolute, `${relative}/`);
      else if (entry.isSymbolicLink()) found.set(relative, { absolute, digest: sha256(fs.readlinkSync(absolute)), link: true, executable: false });
      else if (entry.isFile()) {
        found.set(relative, { absolute, digest: sha256(fs.readFileSync(absolute)), link: false, executable: (fs.lstatSync(absolute).mode & 0o111) !== 0 });
      }
    }
  };
  visit(root, "");
  return found;
}

export function contentDigest(files: Map<string, TreeFile>): string {
  return sha256(JSON.stringify([...files.keys()].sort(byName).map((name) => {
    const file = files.get(name)!;
    return [name, file.link, file.executable, file.digest];
  })));
}

const TEXT_BYTES = 256 * 1024;
const CONTEXT = 3;
const FILE_ROWS = 1500;
const REVIEW_ROWS = 4000;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function textOf(file: TreeFile | undefined): string | { note: string } {
  if (!file) return "";
  if (file.link) return { note: "A link, which is not followed." };
  if (fs.lstatSync(file.absolute).size > TEXT_BYTES) return { note: "Too large to show line by line." };
  const bytes = fs.readFileSync(file.absolute);
  if (bytes.includes(0)) return { note: "Not a text file." };
  try {
    return UTF8.decode(bytes);
  } catch {
    return { note: "Not a text file." };
  }
}

const unchanged = (row: DiffRow) => row.kind === "same" && row.left?.end === row.right?.end;

function nearChanges(rows: DiffRow[]): DiffRow[] {
  const keep = new Set<number>();
  rows.forEach((row, index) => {
    if (unchanged(row)) return;
    for (let at = Math.max(0, index - CONTEXT); at <= Math.min(rows.length - 1, index + CONTEXT); at++) keep.add(at);
  });
  return rows.filter((_, index) => keep.has(index));
}

export function diffFiles(before: Map<string, TreeFile>, after: Map<string, TreeFile>): ReviewFile[] {
  let room = REVIEW_ROWS;
  return [...new Set([...before.keys(), ...after.keys()])].sort(byName).flatMap((name): ReviewFile[] => {
    const old = before.get(name);
    const next = after.get(name);
    if (old && next && old.digest === next.digest && old.link === next.link && old.executable === next.executable) return [];
    const file: ReviewFile = { path: name, change: !old ? "added" : !next ? "removed" : "changed" };
    const notes: string[] = [];
    if (next?.executable && !old?.executable) notes.push(old ? "It can now be run as a program." : "It can be run as a program.");
    if (old?.executable && next && !next.executable) notes.push("It can no longer be run as a program.");
    if (!old || !next || old.digest !== next.digest || old.link !== next.link) {
      const left = textOf(old);
      const right = textOf(next);
      const rows = typeof left === "string" && typeof right === "string" ? lineDiff(left, right) : null;
      if (rows) {
        const near = nearChanges(rows);
        const shown = near.slice(0, Math.min(FILE_ROWS, room));
        room -= shown.length;
        file.rows = shown;
        const hidden = near.slice(shown.length).filter((row) => !unchanged(row)).length;
        if (hidden > 0) file.hidden = hidden;
        if (typeof right === "string" && shown.length > 0) {
          const numbers = new Set(shown.map((row) => row.right?.n));
          const flags = comparisonFlags(right, flagLines(name, right)).filter((flag) => numbers.has(flag.line));
          if (flags.length > 0) file.flags = flags;
        }
      } else {
        notes.push(typeof left !== "string" ? left.note : typeof right !== "string" ? right.note : "Too many lines to compare.");
      }
    }
    if (notes.length > 0) file.note = notes.join(" ");
    return [file];
  });
}

export interface Examined {
  files: Map<string, TreeFile>;
  scan: ScanResult;
  parts: Array<{ part: ExecPart; files: string[] }>;
  skills: Map<string, string>;
  mods: PackMod[];
  version: string | null;
}

const posix = (value: string) => value.split(path.sep).join("/");

// Read as plugin manifests are elsewhere: never through a link, and never past the file size limit.
function manifestVersion(root: string, under: string): string | null {
  const reader = new PackReader(root);
  for (const manifest of MANIFESTS) {
    const bytes = reader.read(path.join(root, under, manifest));
    if (!bytes) continue;
    try {
      const version: unknown = JSON.parse(bytes.toString("utf8"))?.version;
      if (typeof version === "string" && /^[\w.+-]{1,40}$/.test(version)) return version;
    } catch {
      // A manifest that is not JSON names no version; the checks report it.
    }
  }
  return null;
}

// A pack's skill folders and its link's folder as the disk spells them. On a case-insensitive volume either can be
// chosen in other letter case, and the readers match names as they are listed. A link, or a folder that is gone, keeps
// the recorded spelling.
export function spelledOnDisk(root: string, pack: PackRecord): PackRecord {
  const base = fs.realpathSync.native(root);
  const spell = (folder: string) => {
    const asked = path.join(base, folder);
    if (!fs.existsSync(asked)) return folder;
    const real = fs.realpathSync.native(asked);
    return folderSpelling(asked, real) === "same" ? path.relative(base, real) : folder;
  };
  const skills = pack.skills.map((skill) => ({ ...skill, directory: path.join(root, spell(path.relative(root, skill.directory))) }));
  return { ...pack, skills, ...(pack.sourceSubpath ? { sourceSubpath: posix(spell(pack.sourceSubpath)) } : {}) };
}

// The same checks and the same reading of hooks and tool servers for a saved copy and a fetched one, however the pack was
// added. pack's skill folders lie under root.
export function examine(root: string, saved: PackRecord, allowPackageRunners: boolean): Examined {
  const pack = spelledOnDisk(root, saved);
  const skills = pack.skills.map((skill) => {
    const folder = posix(path.relative(root, skill.directory));
    // scanTree counts a skill's size only under a key that is not empty.
    return { key: folder || ".", folder, folderName: folder ? path.posix.basename(folder) : null, name: skill.name };
  });
  const under = pack.sourceSubpath ?? "";
  const selected = path.join(root, under);
  const also = fs.lstatSync(selected, { throwIfNoEntry: false })?.isDirectory() ? findManifests(root, selected).map(posix) : [];
  const embedded: EmbeddedDeclaration[] = [];
  const parts = packParts(root, pack, undefined, { allowPackageRunners }).flatMap((group) =>
    [...group.hooks, ...group.servers].map((part) => {
      const relative = (file: string) => posix(path.relative(root, path.join(group.root, file)));
      if (part.inText) embedded.push(embeddedDeclaration(part, relative(part.config)));
      return { part, files: [part.config, ...part.support.keys()].map(relative) };
    }));
  const scan = scanTree(root, skills, { parts: { under, also, embedded }, allowPackageRunners });
  return { files: treeFiles(root), scan, parts, skills: new Map(skills.map((skill) => [skill.key, skill.name])), mods: treeMods(root, pack.id), version: manifestVersion(root, under) ?? pack.version ?? null };
}

export function diffParts(before: Examined["parts"], after: Examined["parts"], changed: Set<string>): ReviewPart[] {
  const describe = ({ part, files }: Examined["parts"][number], change: ReviewPart["change"]): ReviewPart => ({
    kind: part.kind,
    change,
    label: part.label,
    command: part.command,
    refused: part.refused,
    files: files.filter((file) => changed.has(file)),
  });
  const old = new Map(before.map((item) => [item.part.id, item]));
  const present = new Set(after.map((item) => item.part.id));
  // A hook is known by its whole declaration, so an edited command reads as one hook gone and another come. Those
  // declared in one file under one name are paired in order and shown as one change.
  const gone = before.filter((item) => !present.has(item.part.id));
  const place = ({ part }: Examined["parts"][number]) => JSON.stringify([part.kind, part.root, part.config, part.label]);
  const out: ReviewPart[] = [];
  const replaced = (was: Examined["parts"][number], item: Examined["parts"][number]) =>
    ({ ...describe(item, "changed"), ...(was.part.command !== item.part.command ? { was: was.part.command } : {}) });
  for (const item of after) {
    const same = old.get(item.part.id);
    if (same) {
      if (same.part.hash !== item.part.hash) out.push(replaced(same, item));
      continue;
    }
    const at = gone.findIndex((candidate) => place(candidate) === place(item));
    if (at < 0) out.push(describe(item, "added"));
    else out.push(replaced(gone.splice(at, 1)[0], item));
  }
  out.push(...gone.map((item) => describe(item, "removed")));
  return out;
}

export function diffAccess(before: ScanResult["reachWhats"], after: ScanResult["reachWhats"]): ReviewAccess[] {
  return REACH_KINDS.flatMap((kind) => {
    const old = new Set(before[kind]);
    const whats = after[kind].filter((what) => !old.has(what));
    return whats.length > 0 ? [{ kind, first: old.size === 0, whats }] : [];
  });
}

// A warning that only moved to another line is the same warning. Two alike in one file are counted, so a second one is new.
export function diffWarnings(before: Examined, after: Examined): ReviewWarning[] {
  // Line rules start their message with the line's number, which moves with any line added above.
  const key = (finding: Finding) => JSON.stringify([finding.rule, finding.severity, finding.file, finding.skill, finding.message.replace(/^Line \d+ /, "")]);
  const had = new Map<string, number>();
  for (const finding of before.scan.findings) had.set(key(finding), (had.get(key(finding)) ?? 0) + 1);
  return after.scan.findings.flatMap((finding) => {
    const left = had.get(key(finding)) ?? 0;
    if (left > 0) {
      had.set(key(finding), left - 1);
      return [];
    }
    return [{ severity: finding.severity, message: finding.message, file: finding.file, line: finding.line, skill: finding.skill === null ? null : after.skills.get(finding.skill) ?? null }];
  });
}

// Claude Code loads a plugin's first module and refuses a second one. The same module listed twice keeps its first place.
function modPlaces(mods: PackMod[]): Map<string, { mod: PackMod; second: boolean }> {
  const places = new Map<string, { mod: PackMod; second: boolean }>();
  const plugins = new Set<string>();
  for (const mod of mods) {
    const key = JSON.stringify([mod.root, mod.declaredIn, mod.file ?? mod.declared ?? mod.problem]);
    if (!places.has(key)) places.set(key, { mod, second: !mod.unknown && plugins.has(mod.root) });
    if (!mod.unknown) plugins.add(mod.root);
  }
  return places;
}

// A mod is code Claude Code runs unsandboxed, and no check or part names it. It is new to the review when its
// declaration is, changed when its module's own file differs, and may now load once it is no longer a second one. The
// warnings share the checks' limits, counted for each declaring file.
export function diffMods(before: Examined, after: Examined): { warnings: ReviewWarning[]; cut: boolean } {
  const had = modPlaces(before.mods);
  const warnings: ReviewWarning[] = [];
  const counts = new Map<string, number>();
  let cut = false;
  for (const [key, { mod, second }] of modPlaces(after.mods)) {
    // A folder that could not be searched is its own declaring place.
    const file = mod.declaredIn === mod.root ? mod.root : path.posix.join(mod.root, mod.file ?? mod.declaredIn);
    const old = had.get(key);
    const change = !old ? "New"
      // A module Packdeck cannot read is not said to load.
      : old.second && !second ? (mod.problem ? "Changed" : "May now load")
      : mod.file && before.files.get(file)?.digest !== after.files.get(file)?.digest ? "Changed" : null;
    if (!change) continue;
    const place = JSON.stringify([mod.root, mod.declaredIn]);
    const count = (counts.get(place) ?? 0) + 1;
    counts.set(place, count);
    if (count > LIMITS.perRuleAndFile || warnings.length >= LIMITS.findings) cut = true;
    else warnings.push({ severity: "warning", message: `${change}: ${modWords(mod)}.`, file, line: null, skill: null });
  }
  return { warnings, cut };
}

export function reviewUpdate(before: Examined, after: Examined, stamp: string, commits: { from?: string | null; to?: string | null }): UpdateReview {
  const files = diffFiles(before.files, after.files);
  const mods = diffMods(before, after);
  return {
    stamp,
    version: before.version && after.version && before.version !== after.version ? { from: before.version, to: after.version } : null,
    commit: commits.from && commits.to && commits.from !== commits.to ? { from: commits.from.slice(0, 12), to: commits.to.slice(0, 12) } : null,
    files,
    parts: diffParts(before.parts, after.parts, new Set(files.map((file) => file.path))),
    access: diffAccess(before.scan.reachWhats, after.scan.reachWhats),
    warnings: [...mods.warnings, ...diffWarnings(before, after)],
    ...(mods.warnings.length > 0 ? { modWarning: MOD_WARNING } : {}),
    warningsCut: mods.cut || before.scan.truncated > 0 || after.scan.truncated > 0,
  };
}
