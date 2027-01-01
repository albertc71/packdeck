// Bounded check of the profile files Packdeck writes into the Codex folder. Intent: Packdeck records such a file as its
// own, never overwrites one it did not write, and Restore removes it. Codex writes its own choices into the selected
// profile's file during a session.
//   Rule 1: Packdeck never changes or removes a Codex profile file it did not write.
//   Rule 2: in a file Packdeck wrote, opening the profile again and Restore never change or drop a line someone else added.
// Every sequence of up to four of the steps below is run on the real functions over real files.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { removeProfileFiles, writeProfileFile } from "../src/codex-profile-file.ts";
import { scratchFolder } from "./scratch-folder.ts";

const HEADING = "# Written by Packdeck for the profile writing. Restore removes it.";
// What a profile holds before and after it gains a skill and another plugin.
const BEFORE = `${HEADING}\n\n[plugins."pd-writing@packdeck"]\nenabled = true\n\n[plugins."other@market"]\nenabled = false\n`;
const AFTER = `${BEFORE}\n[[skills.config]]\npath = '/home/person/.codex/skills/mine/SKILL.md'\nenabled = false\n`;
const HAND_WRITTEN = 'model = "mine"\n\n[plugins."mine@market"]\nenabled = true\n';

const lines = (text: string) => text.split("\n").filter((line) => line.trim() !== "" && line !== HEADING);

interface World {
  home: string;
  file: string;
  // The file is there, Packdeck wrote it, and nobody has since changed or replaced what Packdeck wrote.
  ours: boolean;
  // Lines someone else put in the file, which must stay in it, in order.
  theirs: string[];
}

const read = (world: World) => (fs.existsSync(world.file) ? fs.readFileSync(world.file, "utf8") : null);

function assertKept(world: World, before: string | null, step: string) {
  const after = read(world);
  if (world.theirs.length === 0) return;
  assert.notEqual(after, null, `${step}: a file holding someone's lines was removed\n${before}`);
  let at = 0;
  const present = lines(after!);
  for (const line of world.theirs) {
    at = present.indexOf(line, at) + 1;
    assert.ok(at > 0, `${step}: lost ${line}\nbefore:\n${before}\nafter:\n${after}`);
  }
}

let added = 0;
const steps: Record<string, (world: World) => void> = {
  open: (world) => open(world, BEFORE),
  "open after the profile changed": (world) => open(world, AFTER),
  "Codex saves a top-level choice": (world) => {
    const current = read(world);
    if (current === null) return;
    const line = `choice_${++added} = "kept"`;
    fs.writeFileSync(world.file, `${line}\n${current}`);
    world.theirs.unshift(line);
  },
  "Codex saves a table": (world) => {
    const current = read(world);
    if (current === null) return;
    const [header, value] = [`[notice_${++added}]`, `seen_${added} = true`];
    fs.writeFileSync(world.file, `${current}\n${header}\n${value}\n`);
    world.theirs.push(header, value);
  },
  "the person adds a comment": (world) => {
    const current = read(world);
    if (current === null) return;
    const line = `# note ${++added}`;
    fs.writeFileSync(world.file, `${current}${line}\n`);
    world.theirs.push(line);
  },
  "the person edits one of Packdeck's lines": (world) => {
    const current = read(world);
    if (!world.ours || current === null) return;
    const line = `enabled = false # edited ${++added}`;
    const edited = current.replace('[plugins."pd-writing@packdeck"]\nenabled = true', `[plugins."pd-writing@packdeck"]\n${line}`);
    assert.notEqual(edited, current);
    fs.writeFileSync(world.file, edited);
    world.ours = false;
    // The edited line sits where Packdeck's did, between the lines already counted.
    world.theirs = lines(edited).filter((item) => item === line || world.theirs.includes(item));
  },
  "the person deletes the file": (world) => {
    fs.rmSync(world.file, { force: true });
    world.ours = false;
    world.theirs = [];
  },
  "the person writes their own file there": (world) => {
    fs.writeFileSync(world.file, HAND_WRITTEN);
    world.ours = false;
    world.theirs = lines(HAND_WRITTEN);
  },
  restore: (world) => {
    const before = read(world);
    const notices = removeProfileFiles(world.home, [world.home]);
    assertKept(world, before, "restore");
    if (world.ours && world.theirs.length === 0) assert.equal(read(world), null, "restore left a file that held only Packdeck's lines");
    // A file left with a line of Packdeck's changed is named, never passed over.
    if (!world.ours && before !== null && read(world) === before && before.includes("pd-writing")) assert.ok(notices.some((line) => line.includes(world.file)), `restore did not name ${before}`);
    if (world.ours) {
      assert.ok(!read(world)?.includes("pd-writing"), "restore left Packdeck's own lines");
      world.ours = false;
    }
  },
};

function open(world: World, text: string) {
  const before = read(world);
  const refused = writeProfileFile(world.home, [world.home], world.file, "writing", text, true);
  assert.equal(refused === null, before === null || world.ours, `open ${refused === null ? "wrote over" : "refused"}:\n${before}\n${refused}`);
  if (refused !== null) return assert.equal(read(world), before, "a refused open changed the file");
  assertKept(world, before, "open");
  const present = lines(read(world)!);
  for (const line of lines(text)) assert.ok(present.includes(line), `open left out ${line}`);
  if (text === BEFORE) assert.ok(!present.includes("[[skills.config]]"), "open kept a table the profile no longer asks for");
  world.ours = true;
}

const BOUND = 4;

test(`Codex profile files: every sequence of up to ${BOUND} steps keeps files and lines Packdeck did not write`, (t) => {
  const root = scratchFolder(t, "packdeck-codex-file-");
  const names = Object.keys(steps);
  let ran = 0;
  const run = (sequence: string[]) => {
    const home = path.join(fs.realpathSync.native(root), String(ran++));
    fs.mkdirSync(home);
    const world: World = { home, file: path.join(home, "pd-writing.config.toml"), ours: false, theirs: [] };
    try {
      for (const name of sequence) steps[name](world);
    } catch (error) {
      throw new Error(`after ${sequence.join(" -> ")}: ${(error as Error).message}`);
    }
    fs.rmSync(home, { recursive: true });
  };
  const walk = (sequence: string[]) => {
    if (sequence.length > 0) run(sequence);
    if (sequence.length < BOUND) for (const name of names) walk([...sequence, name]);
  };
  walk([]);
  assert.equal(ran, names.length + names.length ** 2 + names.length ** 3 + names.length ** 4);
});

test("Codex profile files: a record Packdeck cannot read stops it from writing", (t) => {
  const home = scratchFolder(t, "packdeck-codex-record-");
  const file = path.join(home, "pd-writing.config.toml");
  fs.writeFileSync(path.join(home, "codex-profile-files.json"), "{ cut off");
  assert.throws(() => writeProfileFile(home, [home], file, "writing", BEFORE, true), /could not read its record/);
  assert.equal(fs.existsSync(file), false);
  assert.match(removeProfileFiles(home, [home]).join("\n"), /could not read its record/);
});

// Codex refuses a file that defines a table twice or adds to an inline one, so a later open must not write one.
for (const [spelled, added] of [
  ["an inline plugins table", 'plugins = { "new@market" = { enabled = true } }\n'],
  ["a dotted plugin key", 'plugins."pd-writing@packdeck".enabled = true\n'],
  ["a key under [plugins]", '[plugins]\n"other@market" = { enabled = true }\n'],
  ["a dotted skills list", "skills.config = []\n"],
  ["the same skill path in double quotes", '[[skills.config]]\npath = "/home/person/.codex/skills/mine/SKILL.md"\nenabled = true\n'],
] as const) {
  test(`Codex profile files: reopening is refused when someone added ${spelled}`, (t) => {
    const home = fs.realpathSync.native(scratchFolder(t, "packdeck-codex-twice-"));
    const file = path.join(home, "pd-writing.config.toml");
    assert.equal(writeProfileFile(home, [home], file, "writing", BEFORE, true), null);
    const now = added.startsWith("[") ? `${BEFORE}\n${added}` : `${added}${BEFORE}`;
    fs.writeFileSync(file, now);
    assert.match(writeProfileFile(home, [home], file, "writing", AFTER, true) ?? "", /now sets something this profile has to set/);
    assert.equal(fs.readFileSync(file, "utf8"), now);
  });
}

test("Codex profile files: a link, a second name or a folder outside the homes is refused with nothing written", { skip: process.platform === "win32" }, (t) => {
  const root = fs.realpathSync.native(scratchFolder(t, "packdeck-codex-place-"));
  const [home, outside] = [path.join(root, "home"), path.join(root, "outside")];
  for (const folder of [home, outside]) fs.mkdirSync(folder);
  const theirs = path.join(outside, "theirs.toml");
  fs.writeFileSync(theirs, HAND_WRITTEN);
  fs.symlinkSync(theirs, path.join(home, "linked.config.toml"));
  fs.linkSync(theirs, path.join(home, "second.config.toml"));
  fs.symlinkSync(outside, path.join(home, "away"));
  for (const file of ["linked.config.toml", "second.config.toml", path.join("away", "new.config.toml")]) {
    assert.notEqual(writeProfileFile(home, [home], path.join(home, file), "writing", BEFORE, true), null, file);
  }
  assert.equal(fs.readFileSync(theirs, "utf8"), HAND_WRITTEN);
  assert.deepEqual(fs.readdirSync(outside), ["theirs.toml"]);
  assert.equal(fs.existsSync(path.join(home, "codex-profile-files.json")), false);
});
