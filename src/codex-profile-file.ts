// The <name>.config.toml files Codex reads for --profile. Codex writes its own choices into the selected one during a
// session, so Packdeck owns only the tables it wrote there, and only while each still reads as it wrote it.
import fs from "node:fs";
import path from "node:path";
import { PackdeckError } from "./store.ts";
import { tableBlocks, tomlStatements } from "./toml-edit.ts";
import { atomicWrite, atomicWriteSettings } from "./transaction.ts";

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

// A second definition of one of Packdeck's tables would make Codex refuse the file, or read one of the two.
function redefines(rest: string, mine: string): boolean {
  const key = (table: { header: string; lines: string }) => (table.header.startsWith("[[") ? `${table.header} ${/^[ \t]*(?:path|name)[ \t]*=.*$/m.exec(table.lines)?.[0].trim()}` : table.header);
  const taken = new Set(tables(rest).map(key));
  if (tables(mine).some((table) => taken.has(key(table)))) return true;
  // The same tables spelled as dotted keys or inline tables above the first header.
  for (const statement of tomlStatements(rest)) {
    if ("header" in statement) return false;
    if (statement.keys?.[0] === "plugins" || statement.keys?.[0] === "skills") return true;
  }
  return false;
}

function read(file: string): string | null {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new PackdeckError(`${file} is not a plain file`);
  return fs.readFileSync(file, "utf8");
}

const unchanged = (file: string, text: string) => () => {
  if (read(file) !== text) throw new PackdeckError(`${file} changed as Packdeck was writing it; nothing was written there`);
};

// Writes text's tables to Codex's profile file, keeping whatever else a file Packdeck made now holds. Returns why it
// cannot, having written nothing. With write false it only looks.
export function writeProfileFile(home: string, file: string, profile: string, text: string, write: boolean): string | null {
  const files = load(home);
  const known = Object.hasOwn(files, file) ? files[file] : undefined;
  const current = read(file);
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
  files[file] = { profile, texts: [...new Set([...(known?.texts ?? []), text])] };
  save(home, files);
  if (current === null) fs.writeFileSync(file, next, { flag: "wx", mode: 0o600 });
  else if (current !== next) atomicWriteSettings(file, next, { confirm: unchanged(file, current) });
  files[file] = { profile, texts: [text] };
  save(home, files);
  return null;
}

// Removes each profile file Packdeck wrote. Lines added to one since stay in it, and one whose own lines were changed is
// left whole; both are named.
export function removeProfileFiles(home: string): string[] {
  const notices: string[] = [];
  let files: ProfileFiles;
  try {
    files = load(home);
  } catch (error) {
    return [`${(error as Error).message}, so it left the Codex profile files it wrote`];
  }
  if (Object.keys(files).length === 0) return notices;
  for (const [file, { texts }] of Object.entries(files)) {
    try {
      const current = read(file);
      if (current !== null) {
        const rest = texts.includes(current) ? "" : texts.map((written) => withoutOwnTables(current, written)).find((value) => value !== null);
        if (rest === undefined) {
          notices.push(`Packdeck left ${file}: a line it wrote there was changed`);
          continue;
        }
        unchanged(file, current)();
        if (holdsNothing(rest)) fs.unlinkSync(file);
        else {
          atomicWriteSettings(file, rest, { confirm: unchanged(file, current) });
          notices.push(`Packdeck took its own lines out of ${file} and kept the lines added since`);
        }
      }
      delete files[file];
    } catch (error) {
      notices.push(`Packdeck could not remove its lines from ${file}: ${(error as Error).message}`);
    }
  }
  save(home, files);
  return notices;
}
