import fs from "node:fs";
import path from "node:path";
import { insideSource, sameFolderSpelledPlainly } from "./paths.ts";
import { resolveLinks } from "./resolve-links.ts";
import type { QuarantineEntry } from "./types.ts";

type Item = Pick<fs.Dirent, "name" | "isDirectory" | "isFile" | "isSymbolicLink">;

// What a scan asks of the folders it walks. Each answer fails with the code the same look at the disk fails with.
export interface FolderView {
  real(place: string): string;
  list(place: string): Item[];
  stat(place: string): Pick<fs.Stats, "isDirectory" | "isFile">;
  isLink(place: string): boolean;
  // The file to open for the text at that place.
  textAt(place: string): string;
}

export const DISK: FolderView = {
  real: resolveLinks,
  list: (place) => fs.readdirSync(place, { withFileTypes: true }),
  stat: (place) => fs.statSync(place),
  isLink: (place) => fs.lstatSync(place).isSymbolicLink(),
  textAt: (place) => place,
};

// Windows drops a name and the .. after it before it opens a path. Before Node 26.15 realpathSync does so on every system,
// so there it finds a folder inside /dev/null, which is none, where a newer one fails.
const SYSTEM_BY_SPELLING = process.platform === "win32";
const NODE_BY_SPELLING = SYSTEM_BY_SPELLING || (() => {
  try { fs.realpathSync("/dev/null/in/.."); return true; } catch { return false; }
})();

const failed = (code: string, words: string, place: string) => Object.assign(new Error(`${code}: ${words}, '${place}'`), { code });

// Where a moved skill returns to, as someone who reads its folder at root names that place. The folder can be spelled in
// other capitals than when the skill was moved.
export function returnPlace(entry: QuarantineEntry, root: string): string {
  const folder = path.resolve(root);
  const start = entry.originalPath.slice(0, folder.length);
  const rest = entry.originalPath.slice(folder.length);
  return rest.startsWith(path.sep) && start !== folder && sameFolderSpelledPlainly(start, folder) ? folder + rest : path.resolve(entry.originalPath);
}

// The disk as it will be once the skills in back are in place again, read without moving any. A folder can be in parts
// until then: a skill switched on again stands where the folder it lies in is still missing.
export function withSkillsBack(back: readonly QuarantineEntry[], root: string): FolderView & { opened(place: string): string } {
  // A link leads by the spelling it was made with, so each place counts under both.
  const returning = back.flatMap((entry) => [...new Set([returnPlace(entry, root), path.resolve(entry.originalPath)])]
    .map((place) => ({ place, link: entry.isSymlink ? entry.symlinkTarget! : undefined, from: path.resolve(entry.quarantinePath) })));
  const moved = returning.filter(({ link }) => link === undefined);
  // Every folder that holds a part of what will be at that place, whose parents are no links.
  const parts = (place: string): string[] => [
    // The place a skill was moved to is empty by then.
    ...(moved.some(({ from }) => insideSource(place, from)) ? [] : [place]),
    ...moved.filter((skill) => insideSource(place, skill.place)).map((skill) => path.join(skill.from, path.relative(skill.place, place))),
  ];
  const at = (place: string): { now?: string; link?: string } => {
    const linked = returning.find((skill) => skill.link !== undefined && path.relative(skill.place, place) === "");
    if (linked) return { link: linked.link };
    for (const now of parts(place)) {
      const info = fs.lstatSync(now, { throwIfNoEntry: false });
      if (info) return info.isSymbolicLink() ? { now, link: fs.readlinkSync(now) } : { now };
    }
    // Putting a skill back also makes the folders it lies in.
    if (returning.some((skill) => insideSource(skill.place, place))) return {};
    throw failed("ENOENT", "no such file or directory", place);
  };
  // Kept for the one scan this view serves: every look inside a folder asks for its parents again.
  const stepped = new Map<string, string>();
  const spelled = new Map<string, string>();
  // Where a place leads. A link's target can step back (..) through another link: from the folder that one leads to, or
  // bySpelling, where the two names cancel out unread.
  const lead = (place: string, bySpelling: boolean, links = 0): string => {
    const known = bySpelling ? spelled : stepped;
    const before = known.get(place);
    if (before !== undefined) return before;
    let leads = place;
    if (path.dirname(place) !== place) {
      const holds = lead(path.dirname(place), bySpelling, links);
      leads = path.join(holds, path.basename(place));
      const { link } = at(leads);
      // Links can lead in a circle, so no more are followed than Linux itself follows.
      if (link !== undefined && links === 40) throw failed("ELOOP", "too many symbolic links encountered", place);
      if (link !== undefined && bySpelling) {
        // realpathSync first makes sure that the link can be opened.
        if (!SYSTEM_BY_SPELLING) lead(leads, false);
        leads = lead(path.resolve(holds, link), bySpelling, links + 1);
      } else if (link !== undefined) {
        leads = path.isAbsolute(link) ? path.parse(link).root : holds;
        // A separator at the end leaves an empty last step, which like any other needs a folder to start from.
        for (const step of link.split(path.sep)) {
          if (!stat(leads).isDirectory()) throw failed("ENOTDIR", "not a directory", place);
          leads = step === ".." ? path.dirname(leads) : lead(path.join(leads, step), bySpelling, links + 1);
        }
      }
    }
    known.set(place, leads);
    return leads;
  };
  const opened = (place: string): string => lead(path.resolve(place), SYSTEM_BY_SPELLING);
  const stat = (real: string): Pick<fs.Stats, "isDirectory" | "isFile"> => {
    const { now } = at(real);
    return now === undefined ? { isDirectory: () => true, isFile: () => false } : fs.statSync(now);
  };
  return {
    opened,
    real: (place) => lead(path.resolve(place), NODE_BY_SPELLING),
    list(place) {
      const folder = opened(place);
      const lists = parts(folder).flatMap((part): Item[][] => {
        try { return [fs.readdirSync(part, { withFileTypes: true })]; } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          return [];
        }
      });
      const made = returning.filter((skill) => insideSource(skill.place, folder) && path.relative(folder, skill.place) !== "").map((skill): Item => {
        const [name, ...inside] = path.relative(folder, skill.place).split(path.sep);
        const link = skill.link !== undefined && !inside.length;
        return { name, isDirectory: () => !link, isFile: () => false, isSymbolicLink: () => link };
      });
      const listed = new Map<string, Item>();
      for (const item of [...lists.flat(), ...made]) if (!listed.has(item.name)) listed.set(item.name, item);
      return [...listed.values()];
    },
    stat: (place) => stat(opened(place)),
    isLink: (place) => at(path.join(opened(path.dirname(path.resolve(place))), path.basename(place))).link !== undefined,
    textAt: (place) => at(opened(place)).now ?? place,
  };
}
