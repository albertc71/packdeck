import fs from "node:fs";
import path from "node:path";

// Linux follows no more links than this for one path, so a link pointed elsewhere while it is followed ends too.
const MOST_LINKS = 40;

// Where a path leads once every link on the way is followed, in the letter case the path and its links are written in.
// Use this, not fs.realpathSync: before Node 26.15 that drops a name and the .. after it from a link's target unread, while
// the system steps back from the folder that name leads to. It then names another folder, or never returns where dropping
// them leads back to the same link.
export function resolveLinks(place: string): string {
  // Windows drops them too before it opens a path.
  if (process.platform === "win32") return fs.realpathSync(place);
  // A path the system cannot open fails here, with the system's own code.
  fs.statSync(place);
  const steps = (path.isAbsolute(place) ? place : `${process.cwd()}/${place}`).split("/").reverse();
  let real = "/";
  let links = 0;
  while (steps.length) {
    const step = steps.pop()!;
    if (step === "" || step === ".") continue;
    const next = step === ".." ? path.dirname(real) : path.join(real, step);
    if (step === ".." || !fs.lstatSync(next).isSymbolicLink()) {
      real = next;
      continue;
    }
    if (++links > MOST_LINKS) throw Object.assign(new Error(`ELOOP: too many symbolic links encountered, '${place}'`), { code: "ELOOP" });
    const target = fs.readlinkSync(next);
    if (path.isAbsolute(target)) real = "/";
    steps.push(...target.split("/").reverse());
  }
  return real;
}

export const stepsBack = (place: string): boolean => place.split(path.sep).includes("..");

// The folder a .. steps back from: place, or where the link there leads. Nothing when there is no such folder.
function folderBehind(place: string): string | undefined {
  try {
    if (!fs.statSync(place).isDirectory()) return undefined;
    return fs.lstatSync(place).isSymbolicLink() ? resolveLinks(place) : place;
  } catch {
    return undefined;
  }
}

// The full path a link's text names from the folder that holds the link, for a caller that joins names to it or compares
// it. Use this, not path.resolve or path.join: they drop a name and the .. after it unread, as resolveLinks says. Where
// the system cannot step back, the rest stays as written, and that path does not open either.
export function spellOut(folder: string, text: string, behind = folderBehind): string {
  // Windows drops them too before it opens a path.
  if (process.platform === "win32") return path.resolve(folder, text);
  const steps = text.split("/");
  let at = path.isAbsolute(text) ? "/" : folder;
  for (const [index, step] of steps.entries()) {
    const from = step === ".." ? behind(at) : at;
    if (from === undefined) return [at, ...steps.slice(index)].join("/");
    at = path.join(from, step);
  }
  return at;
}
