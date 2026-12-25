import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PackdeckError } from "./errors.ts";
import { frontMatterText, readFrontMatter, SKILL_MD_BYTES, type FrontMatter } from "./front-matter.ts";
import { parkedNames } from "./plugin-writes.ts";
import { resolveLinks, spellOut, stepsBack } from "./resolve-links.ts";
import { DISK, type FolderView } from "./returned-skills.ts";
import type { HarnessId, QuarantineEntry, SkillRecord, UnopenedFolder } from "./types.ts";

const SKIP = new Set([".git", "node_modules", ".trash", ".staging", ".packdeck-move"]);

// Front matter as parsed from each SKILL.md, by file, with the text it came from.
export type ParsedMatter = Map<string, { text: string; matter: FrontMatter }>;

export interface DiscoverOptions {
  rootId?: string;
  systemRoot?: boolean;
  observeDirectory?: (directory: string) => void;
  harnesses?: HarnessId[];
  // What last holds is reused only for identical text. Each file read is put in next, so a caller that keeps next
  // alone holds nothing for a file that is gone.
  parsed?: { last: ParsedMatter; next: ParsedMatter };
  // A SKILL.md that cannot be read stays in the list, marked, instead of failing the scan. It is never dropped: a switch
  // refuses to move a folder that holds or is linked by another skill, and it knows only the skills listed.
  keepUnreadable?: boolean;
  // The name last read from a SKILL.md, by relativePath, for one that cannot be read now.
  knownName?: (relativePath: string) => string | undefined;
  // The folders as they will be, when that is not how the disk has them now.
  view?: FolderView;
  // Told of each folder the scan met but could not look inside, the root included. A skill in one is not listed, so
  // whoever shows the list names the folder.
  unopened?: (directory: string, error: NodeJS.ErrnoException) => void;
}

// check runs before each folder entry and each file is looked at; staging passes its time limit.
export function discoverSkills(
  root: string,
  packId: string,
  author: string,
  followLinks = false,
  check?: () => void,
  options?: DiscoverOptions,
): SkillRecord[] {
  const skills: SkillRecord[] = [];
  const view = options?.view ?? DISK;
  try {
    view.stat(root);
  } catch (error) {
    if (!isGone(error)) options?.unopened?.(root, error as NodeJS.ErrnoException);
    return skills;
  }
  let metClosed = false;
  const folders = new Map<string, MetFolder>();
  const files = walk(root, followLinks, check, {
    ...options,
    unopened: (directory, error) => {
      metClosed = true;
      options?.unopened?.(directory, error);
    },
    folders,
  }).filter((file) => path.basename(file) === "SKILL.md");
  const skillFolders = files.map((file) => folders.get(path.dirname(file))!);
  noteSkillsInside(skillFolders, "holds");
  noteSkillsInside(skillFolders, "reaches");
  const above = options?.rootId ? linkAbove(root, view) : undefined;
  for (const file of files) {
    check?.();
    const directory = path.dirname(file);
    const folderName = path.basename(directory);
    const relativePath = path.relative(root, directory).split(path.sep).join("/") || ".";
    let name: string;
    let skillAuthor = author;
    let unreadable: string | undefined;
    try {
      const text = readHead(view.textAt(file), SKILL_MD_BYTES);
      const known = options?.parsed?.last.get(file);
      const matter = known?.text === text ? known.matter : readFrontMatter(text);
      options?.parsed?.next.set(file, { text, matter });
      name = frontMatterText(matter, "name") ?? folderName;
      skillAuthor = frontMatterText(matter, "author") ?? author;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!options?.keepUnreadable || !code) throw error;
      // Removed after its folder was listed.
      if (isGone(error)) continue;
      unreadable = code;
      name = options.knownName?.(relativePath) ?? folderName;
    }
    const link = linkInfo(root, directory, view);
    const system = Boolean(options?.systemRoot) || relativePath === ".system" || relativePath.startsWith(".system/");
    // Only a skill installed in a root is ever moved, and switching a linked one off takes away its link alone.
    // Its folder is walked by itself, because the walk above reports a folder that two skills reach under only one of them.
    const unopenedInside: UnopenedFolder[] = [];
    if (metClosed && options?.rootId && !link.isSymlink) {
      walk(directory, followLinks, check, { view, unopened: (folder, error) => unopenedInside.push({ path: folder, code: error.code ?? "error" }) });
    }
    const met = options?.rootId && !link.isSymlink ? folders.get(directory)! : undefined;
    const holdsSkill = met?.holds.some((other) => other !== met);
    const linked = holdsSkill ? undefined : met?.reaches.find((other) => other !== met);
    // A skill that is the skills folder itself is never moved, whatever that folder is.
    const linkedParent = options?.rootId && relativePath !== "." ? link.linkedParent ?? above : undefined;
    skills.push({
      packId,
      name,
      author: skillAuthor,
      directory,
      ...(options?.rootId ? { rootId: options.rootId } : {}),
      relativePath,
      folderName,
      isSymlink: link.isSymlink,
      ...(link.symlinkTarget ? { symlinkTarget: link.symlinkTarget } : {}),
      ...(system ? { system: true } : {}),
      ...(options?.harnesses ? { harnesses: options.harnesses } : {}),
      ...(unreadable ? { unreadable } : {}),
      ...(unopenedInside.length ? { unopenedInside } : {}),
      ...(holdsSkill ? { holdsSkill } : {}),
      ...(linked ? { linksToSkill: path.relative(root, linked.path).split(path.sep).join("/") || "." } : {}),
      ...(linkedParent ? { linkedParent } : {}),
    });
  }
  skills.sort((left, right) => left.name.localeCompare(right.name) || (left.relativePath ?? left.directory).localeCompare(right.relativePath ?? right.directory));
  return skills;
}

// A folder the scan walked, with each folder that holds or links to it. Those are kept for every path that leads to it,
// though the scan lists it only under the first.
interface MetFolder {
  path: string;
  outer: Array<{ folder: MetFolder; byLink: boolean }>;
  // Skill folders that lie in this one, and those its links lead to as well, itself included. Two in a list are enough
  // to say that a skill's folder leads to another skill.
  holds: MetFolder[];
  reaches: MetFolder[];
}

function noteSkillsInside(skillFolders: MetFolder[], list: "holds" | "reaches"): void {
  const reached = skillFolders.map((folder) => ({ folder, skill: folder }));
  // Grows while it runs. A folder passes on at most two skills, so links that lead back to where they are end too.
  for (const { folder, skill } of reached) {
    if (folder[list].length > 1 || folder[list].includes(skill)) continue;
    folder[list].push(skill);
    for (const outer of folder.outer) if (list === "reaches" || !outer.byLink) reached.push({ folder: outer.folder, skill });
  }
}

export function isGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

// Why Packdeck lists an unreadable skill but does nothing with it.
export function unreadableDetail(skill: { directory: string; unreadable?: string }): string {
  return `Packdeck could not read ${path.join(skill.directory, "SKILL.md")} (${skill.unreadable}), so it leaves this skill alone`;
}

// Why Packdeck leaves a skill's folder where it is while one inside it is closed, or undefined when none is.
export function unopenedInsideDetail(skill: { unopenedInside?: UnopenedFolder[] }): string | undefined {
  const folders = skill.unopenedInside;
  if (!folders?.length) return undefined;
  return `Packdeck could not open ${folders.map((folder) => `${folder.path} (${folder.code})`).join(" or ")}, so it does not move the folder that holds ${folders.length === 1 ? "it" : "them"}`;
}

// Why Packdeck leaves a skill's folder where it is while the folder only links to another skill, or undefined when it does
// not. A person may still switch such a skill off.
export function linkedInsideDetail(skill: { name: string; linksToSkill?: string }): string | undefined {
  return skill.linksToSkill === undefined ? undefined : `${skill.name} links to another skill (${skill.linksToSkill}), so Packdeck leaves its folder in place`;
}

// Why Packdeck leaves a skill where it is while a folder it lies in is a link, or undefined when none is.
export function linkedParentDetail(skill: { name: string; linkedParent?: string }): string | undefined {
  return skill.linkedParent && `${skill.name} is inside a linked folder (${skill.linkedParent}), so Packdeck leaves it in place`;
}

// The nearest link among a skills folder and the folders above it. The top folder of a disk is never one, and a refresh
// must not read it.
function linkAbove(root: string, view: FolderView): string | undefined {
  for (let folder = path.resolve(root); folder !== path.dirname(folder); folder = path.dirname(folder)) {
    try { if (view.isLink(folder)) return folder; }
    catch { continue; }
  }
  return undefined;
}

// Looked at afresh for every skill: a switch moves the folder by what this says, and a parent can become a link
// between two reads.
function linkInfo(root: string, directory: string, view: FolderView): { isSymlink: boolean; symlinkTarget?: string; linkedParent?: string } {
  const base = path.resolve(root);
  const full = path.resolve(directory);
  const rel = path.relative(base, full);
  const steps = rel ? rel.split(path.sep).filter(Boolean) : [];
  let current = base;
  let linked = false;
  for (const step of steps) {
    current = path.join(current, step);
    try {
      if (view.isLink(current)) {
        linked = true;
        break;
      }
    } catch {
      break;
    }
  }
  if (!linked) return { isSymlink: false };
  const parent = current === full ? {} : { linkedParent: current };
  try {
    return { isSymlink: true, symlinkTarget: view.real(full), ...parent };
  } catch {
    return { isSymlink: true, ...parent };
  }
}

export function packAuthor(root: string, fallback: string): { author: string; pluginNames: string[] } {
  const names: string[] = [];
  let author = fallback;
  for (const file of walk(root)) {
    if (path.basename(file) !== "plugin.json") continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { name?: string; author?: { name?: string } };
      if (parsed.name) names.push(parsed.name);
      if (parsed.author?.name && author === fallback) author = parsed.author.name;
    } catch {
      continue;
    }
  }
  return { author, pluginNames: [...new Set(names)] };
}

// The list passes over links, since one can lead to a file outside the skill's folder. links, when given, receives each
// one passed over, so that a caller who copies the skill can say what it left out. A name in SKIP is in neither, linked
// or not. An excluded skill may have been listed by a link in the scan, so compare real folders during the walk.
export function listSkillFiles(directory: string, links?: string[], unopened?: DiscoverOptions["unopened"], excluded?: ReadonlySet<string>): string[] {
  const inSkill = (file: string) => path.relative(directory, file).replaceAll("\\", "/");
  return walk(directory, false, undefined, { unopened, excluded, passedOver: links && ((link) => links.push(inSkill(link))) }).map(inSkill).sort();
}

// The file that holds an installed or library skill's text.
export function skillTextFile(skill: Pick<SkillRecord, "directory" | "textFile">): string {
  return skill.textFile ?? path.join(skill.directory, "SKILL.md");
}

// Reads a skill's text only from a regular file. The file can change after a scan, and no scan follows a switched-off
// skill's link again, so the link can come to lead to a pipe, where a read waits until something writes to it.
export function readSkillText(skill: Pick<SkillRecord, "directory" | "textFile">): Buffer {
  const file = skillTextFile(skill);
  if (!fs.statSync(file).isFile()) throw new Error("not a regular file");
  return fs.readFileSync(file);
}

// A look that fails, as it does below a plain file in a folder's place, answers "closed" instead of stopping its caller.
function lookAt(place: string, read: typeof fs.statSync | typeof fs.lstatSync): fs.Stats | "missing" | "closed" {
  try {
    return read(place, { throwIfNoEntry: false }) ?? "missing";
  } catch {
    return "closed";
  }
}

export function isLink(place: string): boolean {
  const info = lookAt(place, fs.lstatSync);
  return typeof info === "object" && info.isSymbolicLink();
}

// Whether that file failed to open because the skill was deleted. A link that leads nowhere is one that cannot be read.
export function isDeletedSkill(skill: SkillRecord, error: unknown): boolean {
  return isGone(error) && !isLink(path.join(skill.directory, "SKILL.md"));
}

// A relative link in a moved folder starts from the old place, even if it still resolves in quarantine. A link can lead
// to another moved folder itself or to a file inside it. The answer can still be a link, or missing or closed.
export function linksBefore(switchedOff: readonly QuarantineEntry[]): (file: string) => string {
  // Longest original path first so a link targeting a nested skill maps to that skill rather than its outer folder.
  const folders = switchedOff
    .map((entry) => ({ before: path.resolve(entry.originalPath), now: entry.isSymlink && entry.symlinkTarget ? entry.symlinkTarget : path.resolve(entry.quarantinePath), linked: entry.isSymlink }))
    .sort((a, b) => b.before.length - a.before.length);
  const inside = (place: string, folder: string) => place.startsWith(folder + path.sep);
  const movedWith = (place: string) => folders.find((folder) => !folder.linked && (place === folder.now || inside(place, folder.now)));
  return (file) => {
    // Links can lead in a circle, so no more are followed than Linux itself follows.
    let left = 40;
    const follow = (place: string): string => {
      let target = place;
      // Only a path the system cannot step back on keeps its .. here, and it leads no further.
      while (left > 0 && !stepsBack(target)) {
        const within = movedWith(target);
        const parts = within ? path.relative(within.now, target).split(path.sep) : [];
        let link = parts.map((_, index) => path.join(within!.now, ...parts.slice(0, index + 1))).find(isLink);
        const from = within && link ? within.before + link.slice(within.now.length) : undefined;
        if (!link) {
          if (lookAt(target, fs.statSync) !== "missing") break;
          // The deepest part that is there: a link that leads nowhere, or else the folder that lacks the file.
          let there = target;
          while (lookAt(there, fs.lstatSync) === "missing" && there !== path.dirname(there)) there = path.dirname(there);
          // A skill switched on again can stand inside a folder that is still away. A link there is followed from where it
          // is, since only what is missing there went with the folder.
          const into = folders.find((folder) => target === folder.before || inside(target, folder.before));
          if (into && !(inside(there, into.before) && isLink(there))) {
            left--;
            target = spellOut(path.dirname(into.before), into.now + target.slice(into.before.length), behind);
            continue;
          }
          if (!isLink(there)) break;
          link = there;
        }
        left--;
        // A relative link starts from the folder that really holds it, which can be reached through a linked folder.
        const start = from ? path.dirname(from) : resolveLinks(path.dirname(link));
        target = spellOut(start, [fs.readlinkSync(link), path.relative(link, target)].join(path.sep), behind);
      }
      return target;
    };
    // The folder a .. stepped back from, by its old place: what is above a folder in quarantine was never above the skill.
    const behind = (place: string): string | undefined => {
      const led = follow(place);
      const info = lookAt(led, fs.statSync);
      if (typeof info === "string" || !info.isDirectory()) return undefined;
      const within = movedWith(led);
      if (within) return within.before + led.slice(within.now.length);
      return isLink(led) ? resolveLinks(led) : led;
    };
    return follow(spellOut(path.sep, file, behind));
  };
}

// ledTo answers where a link led before switches moved skill folders, as linksBefore does.
export function readSkillFile(directory: string, relative: string, ledTo = (file: string) => file): string {
  const target = path.resolve(directory, relative);
  const root = path.resolve(directory);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new PackdeckError("that file is outside the skill", "REFUSED");
  }
  const file = ledTo(target);
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new PackdeckError(`no file ${relative}`, "NOT_FOUND");
  const bytes = fs.readFileSync(file);
  if (bytes.includes(0)) throw new PackdeckError(`${relative} is not text`, "REFUSED");
  return bytes.toString("utf8");
}

export function fingerprint(roots: (string | { path: string; manifest?: boolean })[]): { hash: string; files: number } {
  const lines: string[] = [];
  for (const source of roots) {
    const root = typeof source === "string" ? source : source.path;
    if (!fs.existsSync(root)) continue;
    for (const file of walk(root, typeof source === "string" || !source.manifest)) {
      const hash = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      lines.push(`${hash}  ${path.relative(root, file).replaceAll("\\", "/")}`);
    }
  }
  lines.sort();
  return {
    hash: createHash("sha256").update(lines.join("\n")).digest("hex"),
    files: lines.length,
  };
}

// The text between a SKILL.md's opening and closing --- lines, or null when either is missing.
// The closing line holds three dashes and nothing else but trailing spaces.
export function frontmatterBlock(text: string): string | null {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return null;
  const close = /\n---[ \t]*(?:\r?\n|\r?$)/.exec(text.slice(3));
  return close ? text.slice(0, close.index + 3) : null;
}

export function frontmatter(text: string, key: string): string | null {
  return frontMatterText(text, key);
}

// Shared by every read, which is synchronous and copies its bytes into a string before returning.
let head = Buffer.alloc(0);

// Reads at most maxBytes from the start of a file, so a huge SKILL.md costs no more than the front matter limit.
export function readHead(file: string | Buffer, maxBytes: number): string {
  if (Buffer.isBuffer(file)) return file.subarray(0, maxBytes).toString("utf8");
  const handle = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(handle);
    if (!stat.isFile()) throw Object.assign(new Error(`${file} is not a regular file`), { code: stat.isDirectory() ? "EISDIR" : "EINVAL" });
    if (head.length < maxBytes) head = Buffer.allocUnsafe(maxBytes);
    const buffer = head;
    let length = 0;
    for (let read = -1; read !== 0 && length < maxBytes; length += read) read = fs.readSync(handle, buffer, length, maxBytes - length, null);
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    fs.closeSync(handle);
  }
}

// Walks only folders under root with discoverSkills' skip, parked-name, cycle, link and ordering rules.
export function walkSkillFolders(
  root: string,
  followLinks: boolean,
  unopened: (directory: string, error: NodeJS.ErrnoException) => void,
  options: { stop?: () => boolean; observeDirectory?: (directory: string) => void } = {},
): void {
  walk(root, followLinks, undefined, {
    directoriesOnly: true,
    stop: options.stop,
    observeDirectory: options.observeDirectory,
    unopened: (directory, error) => {
      if (!isGone(error)) unopened(directory, error);
    },
  });
}

function walk(
  root: string,
  followLinks = false,
  check?: () => void,
  { observeDirectory, keepUnreadable, unopened, view = DISK, passedOver, folders, excluded, directoriesOnly, stop }: Pick<DiscoverOptions, "observeDirectory" | "keepUnreadable" | "unopened" | "view"> & {
    excluded?: ReadonlySet<string>;
    passedOver?: (link: string) => void;
    // Filled with every folder walked, by path.dirname of the files listed in it: the root may be given another way.
    folders?: Map<string, MetFolder>;
    directoriesOnly?: boolean;
    stop?: () => boolean;
  } = {},
): string[] {
  const files: string[] = [];
  const visited = new Map<string, MetFolder>();
  const parked = parkedNames();
  const visit = (directory: string, outer?: MetFolder["outer"][number], knownReal?: string) => {
    if (stop?.()) return;
    let real: string;
    try {
      real = knownReal ?? view.real(directory);
    } catch (error) {
      if (!isGone(error)) unopened?.(directory, error as NodeJS.ErrnoException);
      return;
    }
    if (outer && excluded?.has(real)) return;
    const known = visited.get(real);
    if (known) {
      if (outer) known.outer.push(outer);
      return;
    }
    const met: MetFolder = { path: directory, outer: outer ? [outer] : [], holds: [], reaches: [] };
    visited.set(real, met);
    observeDirectory?.(directory);
    if (stop?.()) return;
    let entries: ReturnType<FolderView["list"]>;
    try {
      // A folder that several names lead to is listed under the first one met, and each system gives names in its own order.
      entries = view.list(directory).sort((left, right) => (left.name < right.name ? -1 : 1));
    } catch (error) {
      // Only ENOENT, a folder removed since it was listed, is passed over: ENOTDIR here is a file in a skills folder's place.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unopened?.(directory, error as NodeJS.ErrnoException);
      return;
    }
    // Joined once per folder: an entry's name needs no normalizing of its own.
    const prefix = path.join(directory, "_").slice(0, -1);
    folders?.set(path.dirname(`${prefix}_`), met);
    for (const entry of entries) {
      if (stop?.()) return;
      check?.();
      if (SKIP.has(entry.name) || parked.has(entry.name)) continue;
      const full = prefix + entry.name;
      if (entry.isDirectory()) visit(full, { folder: met, byLink: false }, path.join(real, entry.name));
      else if (!directoriesOnly && entry.isFile()) files.push(full);
      else if (followLinks && entry.isSymbolicLink()) {
        let stat: ReturnType<FolderView["stat"]>;
        try {
          stat = view.stat(full);
        } catch (error) {
          if (isGone(error)) continue;
          // A SKILL.md link into a folder that cannot be entered is still that skill's file. Any other link there may lead
          // to a skill's folder, so it is named as one; a link that only leads back to itself holds nothing.
          if (entry.name === "SKILL.md") {
            if (keepUnreadable) files.push(full);
          } else if ((error as NodeJS.ErrnoException).code !== "ELOOP") {
            unopened?.(full, error as NodeJS.ErrnoException);
          }
          continue;
        }
        if (stat.isDirectory()) visit(full, { folder: met, byLink: true });
        else if (!directoriesOnly && stat.isFile()) files.push(full);
      } else if (entry.isSymbolicLink()) passedOver?.(full);
    }
  };
  visit(root);
  return files;
}
