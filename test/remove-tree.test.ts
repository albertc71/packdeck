import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { removeTree } from "../src/remove-tree.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Formal verification (property test) of two rules for removing a folder Packdeck deletes, on Linux and macOS:
// 1. A tree whose folders the person owns is removed whole, whatever the modes of those folders.
// 2. Removal changes nothing outside the tree: it follows no link, and a file outside keeps its mode even when a file
//    inside the tree is a hard link to it. Source: VISION.md, "Packdeck changes only what it can match to its own record".
// The expected answer needs no code under test: the tree is gone and a reading of everything outside it is unchanged.

const SCALE = Math.max(1, Number(process.env.PACKDECK_PROPERTY_SCALE ?? 1));
const SEED = 842;
const CASES = 150 * SCALE;
// Every combination of the owner's read, write and search bits, so removal meets each way a folder can be closed.
const FOLDER_MODES = [0o755, 0o700, 0o600, 0o555, 0o500, 0o444, 0o300, 0o200, 0o100, 0o000];
const FILE_MODES = [0o644, 0o755, 0o444, 0o400, 0o000];

function seeded(seed: number) {
  let state = seed >>> 0;
  const int = (limit: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return (((value ^ (value >>> 14)) >>> 0) % limit);
  };
  return { int, pick: <T>(values: readonly T[]) => values[int(values.length)]! };
}

function reading(folder: string): string[] {
  return fs.readdirSync(folder).sort().flatMap((name) => {
    const entry = path.join(folder, name);
    const stat = fs.lstatSync(entry);
    const mode = (stat.mode & 0o7777).toString(8);
    if (stat.isDirectory()) return [`${entry} folder ${mode}`, ...reading(entry)];
    // A closed file's bytes cannot be read; its mode and size still show a change.
    return [`${entry} file ${mode} ${stat.size} ${stat.mode & 0o400 ? fs.readFileSync(entry, "utf8") : ""}`];
  });
}

test("removing a tree takes all of it, whatever its folders' modes, and changes nothing outside it", {
  skip: process.platform === "win32" && "Windows has no folder write bit",
}, (t) => {
  const root = scratchFolder(t, "packdeck-remove-tree-");
  const random = seeded(SEED);
  for (let index = 0; index < CASES; index++) {
    const tree = path.join(root, `tree-${index}`);
    const outside = path.join(root, `outside-${index}`);
    const kept = path.join(outside, "kept");
    fs.mkdirSync(kept, { recursive: true });
    fs.writeFileSync(path.join(kept, "note.txt"), "outside");
    fs.chmodSync(kept, random.pick([0o555, 0o500, 0o755]));
    const modes: [string, number][] = [];
    let files = 0;
    const fill = (folder: string, depth: number): void => {
      fs.mkdirSync(folder);
      modes.push([folder, random.pick(FOLDER_MODES)]);
      for (let child = random.int(4); child > 0; child--) {
        const entry = path.join(folder, `entry-${child}`);
        const kind = random.int(depth < 3 ? 6 : 4);
        if (kind === 0) {
          fs.writeFileSync(entry, "inside");
          fs.chmodSync(entry, random.pick(FILE_MODES));
        } else if (kind === 1) {
          fs.symlinkSync(random.pick([kept, path.join(kept, "note.txt"), path.join(outside, "gone")]), entry);
        } else if (kind === 2) {
          const shared = path.join(outside, `shared-${files++}`);
          fs.writeFileSync(shared, "shared");
          fs.linkSync(shared, entry);
          fs.chmodSync(shared, random.pick(FILE_MODES));
        } else if (kind === 3) {
          fs.writeFileSync(entry, "object", { mode: 0o444 });
        } else fill(entry, depth + 1);
      }
    };
    fill(tree, 0);
    // Deepest first, since a closed folder refuses changes to what it holds.
    for (const [folder, mode] of modes.reverse()) fs.chmodSync(folder, mode);
    const before = reading(outside);
    const made = modes.map(([folder, mode]) => `${path.relative(tree, folder) || "."}=${mode.toString(8)}`).join(" ");
    const note = `seed ${SEED}, case ${index}: ${made}`;
    assert.doesNotThrow(() => removeTree(tree), note);
    assert.equal(fs.existsSync(tree), false, note);
    assert.deepEqual(reading(outside), before, note);
    fs.chmodSync(kept, 0o755);
  }
});
