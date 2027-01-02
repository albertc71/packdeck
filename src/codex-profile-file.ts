// The <name>.config.toml files Codex reads for --profile. Codex writes its own choices into the selected one during a
// session, so Packdeck owns only the tables it wrote there, and only while each still reads as it wrote it.
import fs from "node:fs";
import path from "node:path";
import { settingsPlace } from "./apply.ts";
import { isLeftOut } from "./closed-folders.ts";
import type { RestoreRun } from "./restore-plan.ts";
import { PackdeckError } from "./store.ts";
import { codexPluginIds, readTomlTopLevel, tableBlocks, tomlPaths } from "./toml-edit.ts";
import { atomicRemoveSettings, atomicWrite, atomicWriteSettings } from "./transaction.ts";

// texts holds every content Packdeck may have left there: two while a write is under way, one after it.
type ProfileFiles = Record<string, { profile: string; texts: string[] }>;

const record = (home: string) => path.join(home, "codex-profile-files.json");

function load(home: string): ProfileFiles {
  let text: string;
  try {
    text = fs.readFileSync(record(home), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new PackdeckError(`Packdeck could not read its record of Codex profile files at ${record(home)}`);
  }
  try {
    const value = JSON.parse(text) as ProfileFiles;
    if (value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((entry) => Array.isArray(entry?.texts) && entry.texts.every((item) => typeof item === "string"))) return value;
  } catch {
    // Reported below: an unreadable record must not pass for an empty one.
  }
  throw new PackdeckError(`Packdeck could not read its record of Codex profile files at ${record(home)}`);
}

const save = (home: string, files: ProfileFiles) => atomicWrite(record(home), JSON.stringify(files, null, 2) + "\n");

const insignificant = /^[ \t]*(?:#.*)?$/;

// Each table from its header through its last line that is neither blank nor a comment, so what follows it stays.
function tables(text: string): Array<{ header: string; lines: string; start: number; end: number }> {
  return [...tableBlocks(text)].map(({ header, start, end }) => {
    const all = text.slice(start, end).split("\n");
    let count = all.length;
    while (count > 1 && insignificant.test(all[count - 1].replace(/\r$/, ""))) count -= 1;
    return {
      header,
      lines: all.slice(0, count).map((line) => line.replace(/\r$/, "")).join("\n"),
      start,
      end: Math.min(end, start + all.slice(0, count).join("\n").length + 1),
    };
  });
}

// current without the tables and the heading comment written holds, or null when one of those tables is gone or changed.
export function withoutOwnTables(current: string, written: string): string | null {
  const found = tables(current);
  const own = new Set<(typeof found)[number]>();
  for (const table of tables(written)) {
    const match = found.find((item) => !own.has(item) && item.lines === table.lines);
    if (!match) return null;
    own.add(match);
  }
  let rest = current;
  for (const table of [...own].sort((left, right) => right.start - left.start)) rest = rest.slice(0, table.start) + rest.slice(table.end);
  const [heading] = written.split("\n");
  return rest.split("\n").filter((line) => line.replace(/\r$/, "") !== heading).join("\n");
}

const holdsNothing = (text: string) => text.split("\n").every((line) => line.trim() === "");

const skillPaths = (text: string): string[] => tables(text).filter((table) => table.header === "[[skills.config]]").flatMap((table) => {
  const { path: file } = readTomlTopLevel(table.lines.slice(table.lines.indexOf("\n") + 1));
  return typeof file === "string" ? [file] : [];
});

// A second definition of something Packdeck's tables define would make Codex refuse the file, or read one of the two.
function redefines(rest: string, mine: string): boolean {
  const plugins = new Set(codexPluginIds(mine));
  const skills = new Set(skillPaths(mine));
  for (const { path: [top, second, ...deeper], under, header } of tomlPaths(rest)) {
    if (top === "plugins") {
      // Under [plugins] or above any header, a key defines the table; a header does when it opens the table itself.
      if (header === null ? under <= 1 && (second === undefined || plugins.has(second)) : second === undefined ? header === "array" : deeper.length === 0 && plugins.has(second)) return true;
    } else if (top === "skills" && skills.size > 0) {
      if (header === null ? under <= 1 && (second === undefined || second === "config") : second === undefined ? header === "array" : second === "config" && deeper.length === 0 && header === "table") return true;
    }
  }
  return skillPaths(rest).some((file) => skills.has(file));
}

// The bytes of a file that is the one plain file of its name, never what a link or a pipe put there leads to.
function read(file: string): string | null {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  const refused = () => new PackdeckError(`${file} is not a plain file with one name`, "REFUSED");
  if (!stat.isFile() || stat.nlink !== 1) throw refused();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1) throw refused();
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function holds(file: string, text: string): boolean {
  try {
    return read(file) === text;
  } catch {
    // What read refuses is not what Packdeck wrote.
    return false;
  }
}

const unchanged = (place: string, roots: string[], text: string | null) => () => {
  if (settingsPlace(place, roots) !== place || read(place) !== text) throw new PackdeckError(`${place} changed as Packdeck was writing it; nothing was written there`, "CONFLICT");
};

// Writes text's tables to Codex's profile file, keeping whatever else a file Packdeck made now holds. Returns why it
// cannot, having written nothing. With write false it only looks.
export function writeProfileFile(home: string, roots: string[], file: string, profile: string, text: string, write: boolean): string | null {
  const files = load(home);
  let place: string;
  let current: string | null;
  try {
    place = settingsPlace(file, roots);
    current = read(place);
  } catch (error) {
    return (error as Error).message;
  }
  const known = Object.hasOwn(files, place) ? files[place] : undefined;
  let next = text;
  if (current !== null) {
    if (!known) return `Packdeck did not write ${file}, so it left it as it is. Rename or delete that file, then try again.`;
    if (!known.texts.includes(current)) {
      const rest = known.texts.map((written) => withoutOwnTables(current, written)).find((value) => value !== null);
      if (rest === undefined) return `A line Packdeck wrote in ${file} was changed, so Packdeck left the file as it is. Delete that file, then try again.`;
      if (redefines(rest, text)) return `${file} now sets something this profile has to set, so Packdeck left the file as it is. Delete that file, then try again.`;
      const [heading, ...body] = text.split("\n");
      const theirs = rest.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, "");
      if (theirs !== "") next = `${heading}\n${theirs}\n${body.join("\n")}`;
    }
  }
  if (!write) return null;
  // Only Packdeck's own text is ever recorded, never the merged file, so nobody else's lines can pass for Packdeck's.
  // The earlier texts stay until the write is done, so one that fails part way is still recognized.
  files[place] = { profile, texts: [...new Set([...(known?.texts ?? []), text])] };
  save(home, files);
  if (current !== next) {
    try {
      atomicWriteSettings(place, next, { createMode: 0o600, confirm: unchanged(place, roots, current) });
    } catch (error) {
      // A write that did not land leaves no claim on whatever is there.
      if (!holds(place, next)) {
        if (known) files[place] = known;
        else delete files[place];
        save(home, files);
      }
      throw error;
    }
  }
  files[place] = { profile, texts: [text] };
  save(home, files);
  return null;
}

export const hasProfileFiles = (home: string): boolean => Object.keys(load(home)).length > 0;

// Removes each profile file Packdeck wrote. Lines added to one since stay in it, and one whose own lines were changed is
// left whole; both are named. With run.dry this changes nothing and only tells run what it would do.
export function removeProfileFiles(home: string, roots: string[], run?: RestoreRun): string[] {
  const notices: string[] = [];
  let files: ProfileFiles;
  try {
    files = load(home);
  } catch (error) {
    run?.note("kept", "Codex profile files", record(home), (error as Error).message);
    return [`${(error as Error).message}, so it left the Codex profile files it wrote`];
  }
  if (Object.keys(files).length === 0) return notices;
  for (const [file, { profile, texts }] of Object.entries(files)) {
    const listed = `Codex profile file for ${profile}`;
    // A file in a folder left out reads as gone, and its record is what removes it once the folder is back.
    if (isLeftOut(file)) continue;
    try {
      if (settingsPlace(file, roots) !== file) throw new PackdeckError(`${file} is no longer where Packdeck wrote it`, "CONFLICT");
      const current = read(file);
      if (current !== null) {
        const rest = texts.includes(current) ? "" : texts.map((written) => withoutOwnTables(current, written)).find((value) => value !== null);
        if (rest === undefined) {
          notices.push(`Packdeck left ${file}: a line it wrote there was changed`);
          run?.note("kept", listed, file, "a line Packdeck wrote there was changed");
          continue;
        }
        const confirm = unchanged(file, roots, current);
        const whole = holdsNothing(rest);
        if (!run?.dry) {
          if (whole) atomicRemoveSettings(file, { confirm, expected: current });
          else atomicWriteSettings(file, rest, { confirm });
        }
        if (!whole) notices.push(`Packdeck took its own lines out of ${file} and kept the lines added since`);
        run?.note("removed", whole ? listed : `Packdeck's lines in the ${listed}`, file);
      }
      delete files[file];
    } catch (error) {
      notices.push(`Packdeck could not remove its lines from ${file}: ${(error as Error).message}`);
      run?.note("kept", listed, file, (error as Error).message);
    }
  }
  if (!run?.dry) save(home, files);
  return notices;
}
