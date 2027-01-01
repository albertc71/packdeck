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
  // A planned file may not yet have a path that can be opened.
  textAt(place: string): string | Buffer;
}

export const DISK: FolderView = {
  real: resolveLinks,
  list: (place) => fs.readdirSync(place, { withFileTypes: true }),
  stat: (place) => fs.statSync(place),
  isLink: (place) => fs.lstatSync(place).isSymbolicLink(),
  textAt: (place) => place,
};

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
export function withSkillsBack(back: readonly QuarantineEntry[], root: string): FolderView {
  // A link leads by the spelling it was made with, so each place counts under both.
  const returning = back.flatMap((entry) => [...new Set([returnPlace(entry, root), path.resolve(entry.originalPath)])]
    .map((place) => ({ place, link: entry.isSymlink ? entry.relativeTarget ?? entry.symlinkTarget! : undefined, from: path.resolve(entry.quarantinePath) })));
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
  const stat = (led: string): Pick<fs.Stats, "isDirectory" | "isFile"> => {
    const { now } = at(led);
    return now === undefined ? { isDirectory: () => true, isFile: () => false } : fs.statSync(now);
  };
  const routes = folderRoutes(at, stat);
  return {
    ...routes,
    list(place) {
      const folder = routes.real(place);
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
    textAt: (place) => at(routes.real(place)).now ?? place,
  };
}

// Resolve each link against the view, not its old disk target. A name along the route can change before the scan.
export function folderRoutes(at: (place: string) => { link?: string; spelling?: string }, stat: FolderView["stat"]) {
  // Kept for the one scan this view serves: every look inside a folder asks for its parents again.
  const known = new Map<string, string>();
  // Where a place leads, as resolveLinks will find it. A link's target can step back (..) through another link: from the
  // folder that one leads to, except on Windows, which drops both names unread before it opens a path.
  const lead = (place: string, links = 0): string => {
    const before = known.get(place);
    if (before !== undefined) return before;
    let leads = place;
    if (path.dirname(place) !== place) {
      const holds = lead(path.dirname(place), links);
      leads = path.join(holds, path.basename(place));
      const { link, spelling } = at(leads);
      if (spelling) leads = spelling;
      // Links can lead in a circle, so no more are followed than Linux itself follows.
      if (link !== undefined && links === 40) throw failed("ELOOP", "too many symbolic links encountered", place);
      if (link !== undefined && process.platform === "win32") {
        leads = lead(path.resolve(holds, link), links + 1);
      } else if (link !== undefined) {
        leads = path.isAbsolute(link) ? path.parse(link).root : holds;
        // A separator at the end leaves an empty last step, which like any other needs a folder to start from.
        for (const step of link.split(path.sep)) {
          if (path.dirname(leads) !== leads && !stat(leads).isDirectory()) throw failed("ENOTDIR", "not a directory", place);
          leads = step === ".." ? path.dirname(leads) : lead(path.join(leads, step), links + 1);
        }
      }
    }
    known.set(place, leads);
    return leads;
  };
  const real = (place: string): string => lead(path.resolve(place));
  return {
    real,
    stat: (place: string) => stat(real(place)),
    isLink: (place: string) => at(path.join(real(path.dirname(path.resolve(place))), path.basename(place))).link !== undefined,
  };
}
