import fs from "node:fs";
import path from "node:path";
import { insideSource, sameFolderSpelledPlainly } from "./paths.ts";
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
  real: (place) => fs.realpathSync(place),
  list: (place) => fs.readdirSync(place, { withFileTypes: true }),
  stat: (place) => fs.statSync(place),
  isLink: (place) => fs.lstatSync(place).isSymbolicLink(),
  textAt: (place) => place,
};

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
    throw Object.assign(new Error(`ENOENT: no such file or directory, '${place}'`), { code: "ENOENT" });
  };
  // Kept for the one scan this view serves: every look inside a folder asks for its parents again.
  const known = new Map<string, string>();
  const real = (place: string, links = 0): string => {
    const before = known.get(place);
    if (before !== undefined) return before;
    let leads = place;
    if (path.dirname(place) !== place) {
      const holds = real(path.dirname(place), links);
      const next = path.join(holds, path.basename(place));
      const { link } = at(next);
      // Links can lead in a circle, so no more are followed than Linux itself follows.
      if (link !== undefined && links === 40) throw Object.assign(new Error(`ELOOP: too many symbolic links encountered, '${place}'`), { code: "ELOOP" });
      leads = link === undefined ? next : real(path.resolve(holds, link), links + 1);
    }
    known.set(place, leads);
    return leads;
  };
  return {
    real: (place) => real(path.resolve(place)),
    list(place) {
      const folder = real(path.resolve(place));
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
      if (made.length) lists.push(made);
      const listed = new Map<string, Item>();
      for (const item of lists.flat()) if (!listed.has(item.name)) listed.set(item.name, item);
      const items = [...listed.values()];
      // A scan lists a folder under the first name it meets, and the disk gives names in order once the parts are one folder.
      return lists.length < 2 ? items : items.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    },
    stat(place) {
      const { now } = at(real(path.resolve(place)));
      return now === undefined ? { isDirectory: () => true, isFile: () => false } : fs.statSync(now);
    },
    isLink: (place) => at(path.join(real(path.dirname(path.resolve(place))), path.basename(place))).link !== undefined,
    textAt: (place) => at(real(path.resolve(place))).now ?? place,
  };
}
