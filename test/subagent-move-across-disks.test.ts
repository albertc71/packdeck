// Intent: when Packdeck switches a subagent's folder off by moving it to ~/.packdeck on another disk and the copy cannot
// be made, the switch names the subagent and what was in the way, leaves no partial copy behind, and a later try works.
// The same holds for putting the folder back.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { loadEntityQuarantine } from "../src/store.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { asOn, asOnWindows, changeTimes, forPowerShell, ignoresCase, lookAlikes, makesFile, onAnotherDisk, withChangeTime } from "./two-disks.ts";

const windows = process.platform === "win32";
const agentMd = "---\nname: planner\ndescription: Plans the next release from the merged pull requests\n---\n\nStart from templates/minor.md.\n";
const files = {
  "agent.md": agentMd,
  "references/style.md": "One line for each change.\n",
  "templates/minor.md": "## Added\n\n## Fixed\n",
  // A subagent cloned from a repository keeps this folder, which Packdeck's own scan passes over.
  ".git/config": "[core]\n\tbare = false\n",
  ".git/hooks/pre-commit": "#!/bin/sh\n",
  "archive/2026.md": "## Fixed\n",
};
// Making a link to a file needs a right on Windows that its accounts do not have.
const links: Record<string, string> = windows ? {} : { "latest.md": "templates/minor.md", "shared.md": "../gone.md" };
const whole = [...Object.keys(files), ...Object.keys(links)].sort();

// Unlike the time of a copy, and another one for each entry.
const setTimes = (folder: string) => {
  const entries = ["", ...(fs.readdirSync(folder, { recursive: true }) as string[]).filter((file) => !fs.lstatSync(path.join(folder, file)).isSymbolicLink())].sort().reverse();
  entries.forEach((file, day) => fs.utimesSync(path.join(folder, file), new Date(2026, 2, 1 + day), new Date(2026, 2, 1 + day)));
};
// macOS joins its reports about one name, so Packdeck moves no folder between disks there. Refusing is tested below, and
// tests of a folder that moves are only there where one does.
const folderTest = (process.platform === "darwin" ? () => {} : test) as typeof test;

// Node undoes stand-ins in the order they were made, so of two for one call the first would stay for the next test.
const calls = Object.fromEntries(Object.entries(fs).filter(([name]) => name.endsWith("Sync")));
const restore = (t: TestContext) => { t.mock.reset(); Object.assign(fs, calls); };

// Packdeck names what it writes in a copy from the folder that is the current one by then, so a stand-in that waits for one entry
// looks at the whole path.
const isHidden = (file: string) => path.basename(path.resolve(file)).startsWith(".packdeck-move-");

const setModes = (folder: string, mode: number) => {
  if (!windows) for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) if (entry.name.startsWith("archive") && entry.isDirectory()) fs.chmodSync(path.join(entry.parentPath, entry.name), mode);
};

// The folder has another name than the subagent, so a message that only shows a path does not name the subagent.
function setup(t: TestContext, { antigravity = ".gemini", packdeck = (home: string) => home } = {}) {
  // Registered ahead of the removal of the scratch folder, which a read-only folder would stop.
  t.after(() => { restore(t); setModes(root, 0o755); });
  const root = scratchFolder(t, "packdeck-disks-");
  const ours = defaultHomes(root), homes = { ...ours, packdeck: packdeck(ours.packdeck), gemini: path.join(root, antigravity, "config") };
  const live = path.join(homes.gemini, "agents", "release-notes");
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(live, file)), { recursive: true });
    fs.writeFileSync(path.join(live, file), text);
  }
  for (const [file, target] of Object.entries(links)) fs.symlinkSync(target, path.join(live, file));
  // A copy keeps a folder read-only, and nothing can be removed from one.
  setModes(live, 0o555);
  if (!windows) fs.chmodSync(live, 0o750);
  setTimes(live);
  fs.mkdirSync(homes.packdeck);
  onAnotherDisk(t, homes.packdeck);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const { id } = engine.agents().find((agent) => agent.name === "planner")!;
  const parked = path.join(homes.packdeck, "disabled", "agents", "gemini", "agents", "release-notes");
  return { homes, live, parked, id, recorded: () => loadEntityQuarantine(homes.packdeck).map((entry) => entry.name), agents: () => engine.agents().map((agent) => agent.name), turn: (on: boolean) => engine.toggleAgent(id, on) };
}

// Packdeck hears of changes on Windows in another way than on Linux, so what goes by them is tried in both.
const systems = windows ? [""] : ["", " on Windows"];
function setupOn(t: TestContext, system: string) {
  const all = setup(t);
  if (system) {
    setModes(all.live, 0o755);
    asOnWindows(t);
  }
  return all;
}

const under = (folder: string) => fs.existsSync(folder) ? (fs.readdirSync(folder, { recursive: true }) as string[]).filter((file) => !fs.lstatSync(path.join(folder, file)).isDirectory()).map((file) => file.replaceAll("\\", "/")).sort() : [];

// All that stands at a place, with its modes and times and as much of its text as can be read.
const stand = (file: string): unknown => {
  try {
    const info = fs.lstatSync(file);
    const holds = info.isDirectory() ? fs.readdirSync(file).sort().map((name) => [name, stand(path.join(file, name))])
      : info.isSymbolicLink() ? fs.readlinkSync(file) : info.isFile() ? fs.readFileSync(file, "utf8") : "not a file";
    return [info.mode, info.isSymbolicLink() ? "" : info.mtimeMs, holds];
  } catch (error) {
    return (error as NodeJS.ErrnoException).code;
  }
};

const beside = (place: string) => fs.existsSync(path.dirname(place)) ? fs.readdirSync(path.dirname(place)) : [];

// What keeps the folder at `from` from being copied to `to`: puts it there, and returns what the message must name and how
// to take it away.
type Obstacle = (from: string, to: string) => { named: string; clear: () => void };
const deny = (file: string): Obstacle => (from) => {
  const denied = path.join(from, file);
  return { named: `could not read ${denied}`, clear: denyRead(denied) };
};
const obstacles: Record<string, Obstacle> = {
  "an unreadable file": deny("templates/minor.md"),
  "an unreadable file where the scan does not look": deny(".git/config"),
  "a folder that cannot be opened": deny("references"),
  "a folder that cannot be opened where the scan does not look": deny(".git/hooks"),
  "something already there": (_, to) => {
    fs.mkdirSync(to, { recursive: true });
    fs.writeFileSync(path.join(to, "notes.md"), "Kept by hand");
    return { named: to, clear: () => fs.rmSync(to, { recursive: true }) };
  },
  ...(windows ? {} : {
    "a pipe": (from: string) => {
      const named = path.join(from, "events");
      execFileSync("mkfifo", [named]);
      return { named, clear: () => fs.rmSync(named) };
    },
    "a folder that can be listed but not entered": (from: string) => {
      const named = path.join(from, ".git", "refs");
      fs.mkdirSync(named);
      fs.writeFileSync(path.join(named, "main"), "ref\n");
      fs.chmodSync(named, 0o600);
      return { named, clear: () => { fs.chmodSync(named, 0o700); fs.rmSync(named, { recursive: true }); } };
    },
    // A copy that really stops part way, as on a full disk: the deepest folder is as long as a path may be, and its copy's
    // path is longer. On Node 22.18 a copy Node makes in C++ ends the whole process there.
    "a folder too deep to copy": (from: string) => {
      const longest = process.platform === "darwin" ? 1023 : 4095;
      const top = path.join(from, "examples");
      let deepest = top;
      while (longest - deepest.length > 250) deepest = path.join(deepest, "n".repeat(200));
      fs.mkdirSync(path.join(deepest, "n".repeat(longest - deepest.length - 1)), { recursive: true });
      return { named: "ENAMETOOLONG", clear: () => fs.rmSync(top, { recursive: true }) };
    },
  }),
  // Two such names cannot be made where the disk they start from ignores case as well.
  ...(process.platform === "linux" ? {
    "two names the other disk takes for one": (from: string) => {
      const branches = path.join(from, ".git", "branches");
      for (const [name, file] of [["Fix", "notes"], ["fix", "tests"]]) {
        fs.mkdirSync(path.join(branches, name), { recursive: true });
        fs.writeFileSync(path.join(branches, name, file), `Kept in ${name}\n`);
      }
      // Whichever of the two the copy meets last is named.
      return { named: `${path.join(branches, "fix")} and something beside it have the same name on the other disk`, clear: () => fs.rmSync(branches, { recursive: true }) };
    },
  } : {}),
};

// Bounded check of one rule on the real engine: whatever keeps a subagent's folder from being copied to another disk, off
// or back on, the switch is refused with an error that names the subagent and something in the way, the folder stays whole
// where it was, nothing of it is at the other place and the record stays as it was. Once nothing is in the way the switch
// works. Every pair of obstacles is tried both ways and taken away one at a time.
for (const { way, on, antigravity } of [
  { way: "off", on: false, antigravity: ".gemini" },
  // Longer than Packdeck's own folder, so that the way back is the one that is too long.
  { way: "back on", on: true, antigravity: `${"a".repeat(120)}/.gemini` },
]) folderTest(`whatever keeps a subagent from moving to another disk when it is switched ${way}, it is named, nothing of a copy stays and a later try works`, { skip: readsEverything }, (t) => {
  const { live, parked, recorded, turn } = setup(t, { antigravity });
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  ignoresCase(t, path.dirname(to));
  const before = on ? ["planner"] : [], after = on ? [] : ["planner"];
  let tried = 0;
  for (const first of Object.keys(obstacles)) for (const second of Object.keys(obstacles)) {
    const met = [...new Set([first, second])].map((what) => ({ what, ...obstacles[what](from, to) }));
    try {
      while (met.length) {
        const label = met.map(({ what }) => what).join(" and ");
        const original = stand(from);
        let message = "";
        assert.throws(() => turn(on), (error: Error) => { message = error.message; return true; }, label);
        assert.deepEqual(stand(from), original, label);
        assert.match(message, /\bplanner\b/, label);
        assert.ok(met.some(({ named }) => message.toLowerCase().includes(named.toLowerCase())), `${label}: ${message}`);
        const taken = met.some(({ what }) => what === "something already there");
        assert.deepEqual([beside(to), under(to)], taken ? [[path.basename(to)], ["notes.md"]] : [[], []], label);
        assert.deepEqual(recorded(), before, label);
        met[0].clear();
        met.shift();
      }
    } finally {
      for (const { clear } of met) clear();
    }
    assert.deepEqual(under(from), whole, `${first}, then ${second}`);
    // What was in the way left other times behind, and Node keeps a time to the millisecond.
    setTimes(from);
    const original = stand(from);
    for (const [step, place, other, names] of [[on, to, from, after], [!on, from, to, before]] as const) {
      turn(step);
      assert.deepEqual([under(place), under(other), recorded()], [whole, [], names], `switched ${step ? "on" : "off"} after ${first} and ${second}`);
      assert.deepEqual(stand(place), original);
    }
    tried += 1;
  }
  assert.equal(tried, Object.keys(obstacles).length ** 2);
});

const addByHand = (folder: string) => {
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "notes.md"), "Kept by hand");
};
const failWith = (code: string) => { throw Object.assign(new Error(`${code}: refused by the disk`), { code }); };

// Runs something right before and right after the record of what is switched off is saved or, when nothing is, removed.
function aroundRecord(t: TestContext, home: string, before: () => void, after: () => void): void {
  const record = path.join(home, "disabled", "entities.json");
  const { renameSync, rmSync } = fs;
  const step = (file: string, run: () => void) => {
    if (file !== record) return run();
    before();
    run();
    after();
  };
  t.mock.method(fs, "renameSync", (from: string, to: string) => step(to, () => renameSync(from, to)));
  t.mock.method(fs, "rmSync", (file: string, options: fs.RmOptions) => step(file, () => rmSync(file, options)));
}

// Runs something once the hidden copy is finished: the mode of its folder is set last.
function afterCopy(t: TestContext, run: (hidden: string) => void): void {
  const { chmodSync } = fs;
  t.mock.method(fs, "chmodSync", (file: string, mode: fs.Mode) => {
    chmodSync(file, mode);
    if (isHidden(file)) run(path.resolve(file));
  });
}

// Runs something once Packdeck has seen for the last time that the place of a finished folder is free.
function afterLastLook(t: TestContext, to: string, run: () => void): void {
  const { lstatSync } = fs;
  let copied = false;
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const info = lstatSync(file, options);
    if (file === to && !info && copied) run();
    copied = isHidden(file) || (copied && file !== to);
    return info;
  });
}

// Runs something as a finished folder takes its place. On Windows PowerShell does that, out of reach of a stand-in.
function whilePlacing(t: TestContext, to: string, run: () => void): void {
  if (windows) return afterLastLook(t, to, run);
  const { renameSync } = fs;
  t.mock.method(fs, "renameSync", (from: string, at: string) => {
    if (path.resolve(at) === to && isHidden(from)) run();
    renameSync(from, at);
  });
}

// Intent: "leaves no partial copy behind", VISION.md: "A switch that fails part way is undone, or its error names each copy
// that still holds the change" and "A file or folder that someone edited by hand is left as it is and named", and the
// rulings on them: a finished folder takes its place in one step, and Packdeck leaves and names a copy that is there.
type Meanwhile = (at: { from: string; to: string; hidden: string }) => void;
type Mishap = {
  what: string;
  // When it happens: once the hidden folder is made, the copy in it is finished, its last file has just been read or just been
  // looked at, it is about to take its place, the switch is about to be recorded or just was, or Packdeck has just read the
  // last file it compares.
  made?: Meanwhile; copied?: Meanwhile; checked?: Meanwhile; looked?: Meanwhile; placing?: Meanwhile; recording?: Meanwhile; recorded?: Meanwhile; compared?: Meanwhile;
  // What is found at the end: the original's files, everything beside the place, and of that what a person put there.
  left?: string[]; place?: Record<string, string[]>; byHand?: string[]; says: RegExp;
};
// The original is compared last, and Node lists a folder by name.
const lastRead = (from: string) => path.join(from, "templates", "minor.md");
const moveAway = (file: string) => fs.renameSync(file, `${file}-moved`);
const stays = "Packdeck left its copy of planner at \\S+release-notes\\. Check it and move it away before you try again$";
const gone = "Packdeck no longer finds its copy of planner at \\S+release-notes, and left what is there as it is$";
const refused = "Cannot switch planner: ENOSPC: refused by the disk\\. ";
const leftIn = (inside = "") => `Packdeck could not clean up its copy of (planner|reviewer)\\. Check \\S+packdeck-move-[0-9a-f-]+${inside.replaceAll("/", "[\\\\/]").replaceAll(".", "\\.")}\\.$`;
const leftHidden = new RegExp(`^Cannot switch (planner|reviewer): \\S+packdeck-move-\\S+ was moved, changed or replaced, or could not be checked\\. ${leftIn()}`);
const mismatch = "Cannot switch planner: its copy does not match \\S+release-notes, which is left as it was";
const mishaps: Mishap[] = [
  { what: "loses a file on the way", copied: ({ hidden }) => fs.rmSync(path.join(hidden, "templates", "minor.md")), place: { hidden: whole.filter((file) => file !== "templates/minor.md") }, byHand: ["hidden/templates"], says: new RegExp(`^${mismatch}\\. ${leftIn("/templates")}`) },
  { what: "has a file put in its hidden folder", copied: ({ hidden }) => fs.writeFileSync(path.join(hidden, "notes.md"), "Kept by hand"), place: { hidden: [...whole, "notes.md"].sort() }, byHand: ["hidden/notes.md"], says: new RegExp(`^${mismatch}\\. ${leftIn("/notes.md")}`) },
  // agent.md would be among the last to go, so a removal that starts before Packdeck notices the change shows.
  { what: "has a file in its hidden folder rewritten with its length and time", copied: ({ hidden }) => { const file = path.join(hidden, "agent.md"), { atime, mtime, size } = fs.lstatSync(file); fs.writeFileSync(file, "x".repeat(size)); fs.utimesSync(file, atime, mtime); }, place: { hidden: whole }, byHand: ["hidden/agent.md"], says: new RegExp(`^${mismatch}\\. ${leftIn("/agent.md")}`) },
  { what: "has a file in its hidden folder moved within it", copied: ({ hidden }) => fs.renameSync(path.join(hidden, "agent.md"), path.join(hidden, "references", "agent.md")), place: { hidden: whole.map((file) => file === "agent.md" ? "references/agent.md" : file).sort() }, byHand: ["hidden/references/agent.md"], says: new RegExp(`^${mismatch}\\. ${leftIn("/references(/agent.md)?")}`) },
  { what: "has a file in its hidden folder edited", copied: ({ hidden }) => fs.appendFileSync(path.join(hidden, "templates", "minor.md"), "\nKept by hand\n"), place: { hidden: whole }, byHand: ["hidden/templates/minor.md"], says: new RegExp(`^${mismatch}\\. ${leftIn("/templates/minor.md")}`) },
  { what: "has a file in its hidden folder edited where the scan does not look", copied: ({ hidden }) => fs.appendFileSync(path.join(hidden, ".git", "config"), "\nKept by hand\n"), place: { hidden: whole }, byHand: ["hidden/.git/config"], says: new RegExp(`^Cannot switch planner: \\S+config was moved, changed or replaced, or could not be checked\\. ${leftIn("/.git/config")}`) },
  ...(["copied", "checked", "looked"] as const).map((when) => ({
    what: `has its hidden folder replaced once it is ${when}${when === "looked" ? " at" : ""}`, [when]: ({ hidden }: Parameters<Meanwhile>[0]) => { moveAway(hidden); fs.cpSync(`${hidden}-moved`, hidden, { recursive: true, verbatimSymlinks: true }); },
    place: { hidden: whole, "hidden-moved": whole }, byHand: ["hidden"], says: leftHidden,
  })),
  {
    what: "has its hidden folder replaced by a link as soon as it is made", made: ({ to, hidden }) => { moveAway(hidden); addByHand(`${to}-notes`); fs.symlinkSync(`${to}-notes`, hidden, "junction"); },
    place: { hidden: ["notes.md"], "hidden-moved": [], "release-notes-notes": ["notes.md"] }, byHand: ["hidden", "release-notes-notes"], says: leftHidden,
  },
  { what: "has its hidden folder replaced by another as soon as it is made", made: ({ hidden }) => { moveAway(hidden); addByHand(hidden); }, place: { hidden: ["notes.md"], "hidden-moved": [] }, byHand: ["hidden"], says: leftHidden },
  { what: "finds a folder someone made in its place", copied: ({ to }) => addByHand(to), place: { "release-notes": ["notes.md"] }, byHand: ["release-notes"], says: /^Cannot switch planner: .*release-notes already exists$/ },
  { what: "finds an empty folder someone made in its place while it was copied", copied: ({ to }) => fs.mkdirSync(to), place: { "release-notes": [] }, byHand: ["release-notes"], says: /^Cannot switch planner: .*release-notes already exists$/ },
  ...["EIO", "ENOSPC"].map((code) => ({ what: `cannot take its place (${code})`, placing: () => failWith(code), says: new RegExp(`^Cannot switch planner: ${code}: refused by the disk$`) })),
  { what: "cannot be recorded", recording: () => failWith("ENOSPC"), place: { "release-notes": whole }, says: new RegExp(`^${refused}${stays}`) },
  { what: "cannot be recorded after someone put a file in its copy", recording: ({ to }) => { fs.writeFileSync(path.join(to, "notes.md"), "Kept by hand"); failWith("ENOSPC"); }, place: { "release-notes": [...whole, "notes.md"].sort() }, byHand: ["release-notes/notes.md"], says: new RegExp(`^${refused}${stays}`) },
  { what: "cannot be recorded after someone replaced its copy", recording: ({ to }) => { moveAway(to); addByHand(to); failWith("ENOSPC"); }, place: { "release-notes": ["notes.md"], "release-notes-moved": whole }, byHand: ["release-notes"], says: new RegExp(`^${refused}${gone}`) },
  { what: "is recorded after someone replaced the folder", recorded: ({ from }) => { moveAway(from); addByHand(from); }, left: ["notes.md"], place: { "release-notes": whole }, says: new RegExp(`^Cannot switch planner: \\S+release-notes changed while Packdeck moved it\\. ${stays}`) },
  { what: "is recorded after someone replaced its copy", recorded: ({ to }) => { moveAway(to); addByHand(to); }, place: { "release-notes": ["notes.md"], "release-notes-moved": whole }, byHand: ["release-notes"], says: new RegExp(`^Cannot switch planner: \\S+release-notes changed while Packdeck moved it\\. ${gone}`) },
  { what: "is compared while someone replaces the folder", compared: ({ from }) => { moveAway(from); addByHand(from); }, left: ["notes.md"], place: { "release-notes": whole }, says: new RegExp(`^Cannot switch planner: \\S+release-notes changed while Packdeck moved it\\. ${stays}`) },
  { what: "is compared while someone replaces its copy", compared: ({ to }) => { moveAway(to); addByHand(to); }, place: { "release-notes": ["notes.md"], "release-notes-moved": whole }, byHand: ["release-notes"], says: new RegExp(`^Cannot switch planner: \\S+release-notes changed while Packdeck moved it\\. ${gone}`) },
];
for (const on of [false, true]) for (const { what, made, copied, checked, looked, placing, recording, recorded: afterwards, compared, left = whole, place = {}, byHand = [], says } of mishaps) {
  folderTest(`a subagent whose move ${on ? "back on" : "off"} ${what} stays where it was, nothing at the place is replaced or removed, and a later try works`, (t) => {
    const { homes, live, parked, recorded, turn } = setup(t);
    if (on) turn(false);
    const [from, to] = on ? [parked, live] : [live, parked];
    const original = stand(from), before = recorded();
    const { readFileSync } = fs;
    let hidden = "", handled = false, saved = false, over = false, read = false;
    const standing = () => byHand.map((name) => stand(path.join(path.dirname(name.startsWith("hidden") ? hidden : to), name.replace("hidden", path.basename(hidden)))));
    let put: unknown;
    const meanwhile = (hook?: Meanwhile) => {
      if (!hook || handled || over) return;
      handled = true;
      try { hook({ from, to, hidden }); } finally { put = standing(); }
    };
    const { mkdirSync } = fs;
    t.mock.method(fs, "mkdirSync", (file: string, options?: fs.MakeDirectoryOptions) => {
      const first = mkdirSync(file, options);
      if (handled || over || !isHidden(file)) return first;
      hidden = path.resolve(file);
      meanwhile(made);
      return first;
    });
    afterCopy(t, () => meanwhile(copied));
    whilePlacing(t, to, () => meanwhile(placing));
    aroundRecord(t, homes.packdeck, () => meanwhile(recording), () => { saved = true; meanwhile(afterwards); });
    t.mock.method(fs, "readFileSync", (file: string, options?: BufferEncoding) => {
      const text = readFileSync(file, options);
      if (saved && file === lastRead(from)) meanwhile(compared);
      if (hidden && file === lastRead(hidden)) { read = true; meanwhile(checked); }
      return text;
    });
    const { lstatSync } = fs;
    t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
      const info = lstatSync(file, options);
      if (read && options?.bigint && file === lastRead(hidden)) meanwhile(looked);
      return info;
    });
    assert.throws(() => turn(on), (error: Error) => { assert.match(error.message, says); return true; });
    assert.ok(handled);
    const there = Object.fromEntries(beside(to).map((name) => [name.replace(path.basename(hidden), "hidden"), under(path.join(path.dirname(to), name))]));
    assert.deepEqual([under(from), there, recorded(), standing()], [left, place, before, put ?? []]);

    over = true;
    if (left !== whole) return;
    assert.deepEqual(stand(from), original);
    if (beside(to).length) setModes(path.dirname(to), 0o755);
    fs.rmSync(path.dirname(to), { recursive: true, force: true });
    turn(on);
    assert.deepEqual([stand(to), beside(to), under(from), recorded()], [original, [path.basename(to)], [], on ? [] : ["planner"]]);
  });
}

// Intent: VISION.md, "A file or folder that someone edited by hand is left as it is and named, never overwritten or
// removed", also when someone makes it in the last instant, and the ruling that only a new empty folder may be replaced.
const inTheWay: Record<string, (file: string) => void> = {
  "a file": (file) => fs.writeFileSync(file, "Kept by hand"),
  "a folder with a file": addByHand,
  ...(windows ? {} : { "a link to a file": (file: string) => fs.symlinkSync("elsewhere.md", file), "a link to a folder": (file: string) => fs.symlinkSync(".", file) }),
};
for (const on of [false, true]) folderTest(`nothing someone puts in the way of a subagent switched ${on ? "back on" : "off"} at the last instant is replaced, and an empty folder there costs nothing`, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded();
  let put: (() => void) | undefined;
  afterLastLook(t, to, () => { const hand = put; put = undefined; hand?.(); });
  for (const [what, make] of Object.entries(inTheWay)) {
    let found: unknown;
    put = () => { make(to); found = stand(to); };
    assert.throws(() => turn(on), (error: Error) => { assert.ok(error.message.startsWith("Cannot switch planner: ") && error.message.includes(to), `${what}: ${error.message}`); return true; }, what);
    assert.ok(found, what);
    assert.deepEqual([stand(to), stand(from), beside(to), recorded()], [found, original, [path.basename(to)], before], what);
    fs.rmSync(to, { recursive: true });
  }
  const theirs = () => [fs.lstatSync(to, { bigint: true }).ino, stand(to)];
  let empty: unknown;
  put = () => { fs.mkdirSync(to); empty = theirs(); };
  // Only Windows keeps an empty folder, so there the subagent stays where it was until that folder is gone.
  if (windows) {
    assert.throws(() => turn(on), /^PackdeckError: Cannot switch planner: \S+release-notes already exists$/);
    assert.deepEqual([theirs(), stand(from), beside(to), recorded()], [empty, original, [path.basename(to)], before]);
    fs.rmdirSync(to);
  }
  turn(on);
  assert.ok(empty);
  assert.deepEqual([stand(to), beside(to), under(from), recorded()], [original, [path.basename(to)], [], on ? [] : ["planner"]]);
});

// Which entry of the hidden copy a path is, "" for the copy itself, and undefined for anything else.
function copyOf(t: TestContext, to: string) {
  const { mkdirSync } = fs;
  let copy = "";
  t.mock.method(fs, "mkdirSync", (file: string, options?: fs.MakeDirectoryOptions) => {
    if (isHidden(file)) copy = path.resolve(file);
    return mkdirSync(file, options);
  });
  const entryIn = (file: string) => copy && `${path.resolve(file)}${path.sep}`.startsWith(copy + path.sep) ? path.relative(copy, file).split(path.sep).join("/") : undefined;
  return Object.assign(entryIn, { copy: () => { assert.ok(copy.startsWith(path.dirname(to) + path.sep)); return copy; } });
}

// Intent: VISION.md, "A file or folder that someone edited by hand is left as it is and named, never overwritten or
// removed", for a link somebody puts in the hidden copy and for what it leads to. The link takes the place of an entry in the
// copy right after the named call on the named entry, in the first three cases before Packdeck has looked at what it made.
const linkMoments = [
  { when: "as soon as a folder is made", inside: "templates", after: "mkdirSync", entry: "templates" },
  // Windows moves no file that Packdeck has opened for itself alone, nor a folder with an open file in it.
  ...(windows ? [] : [
    { when: "as soon as a file is made", inside: "templates/minor.md", after: "openSync", entry: "templates/minor.md" },
    { when: "as soon as a link is made", inside: "latest.md", after: "symlinkSync", entry: "latest.md" },
  ] as const),
  { when: "before that folder gets its next entry", inside: ".git", after: "closeSync", entry: ".git/config" },
  { when: "before the copy gets its next entry", inside: "", after: "chmodSync", entry: "archive" },
  { when: "before that folder gets its time", inside: "templates", after: "closeSync", entry: "templates/minor.md" },
  { when: "before that folder gets its mode", inside: "templates", after: "lutimesSync", entry: "templates" },
  { when: "once the copy is finished", inside: "templates", after: "chmodSync", entry: "" },
] as const;
for (const on of [false, true]) for (const { when, inside, after, entry } of linkMoments) folderTest(`a link put in the copy of a subagent switched ${on ? "back on" : "off"} ${when} stays and is named, nothing changes where it leads, and a later try works`, (t) => {
  const { homes, live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded(), theirs = path.join(path.dirname(homes.packdeck), "Notes");
  addByHand(theirs);
  // The same names as in the copy, which are no reason to say that the other disk ignores case.
  for (const name of new Set(whole.map((file) => file.split("/")[0]))) fs.mkdirSync(path.join(theirs, name));
  if (!windows) fs.chmodSync(theirs, 0o700);
  fs.utimesSync(theirs, new Date(2025, 5, 1), new Date(2025, 5, 1));
  const kept = stand(theirs), entryIn = copyOf(t, to), { openSync } = fs, opened = new Map<unknown, string>();
  t.mock.method(fs, "openSync", (file: string, flags: string, mode?: number) => { const handle = openSync(file, flags, mode); opened.set(handle, path.resolve(file)); return handle; });
  const call = fs[after] as (...args: unknown[]) => unknown;
  let place = "", put: unknown;
  t.mock.method(fs, after, (...args: unknown[]) => {
    const result = call(...args);
    if (place || entryIn(opened.get(args[0]) ?? String(args[after === "symlinkSync" ? 1 : 0])) !== entry) return result;
    place = path.join(entryIn.copy(), inside);
    moveAway(place);
    if (!inside.endsWith(".md")) fs.symlinkSync(theirs, place, "junction");
    // A hard link leads to the same file, and Windows lets every account make one.
    else if (windows) fs.linkSync(path.join(theirs, "notes.md"), place);
    else fs.symlinkSync(path.join(theirs, "notes.md"), place);
    put = stand(place);
    return result;
  });
  // Packdeck goes on in its own folder for the mode, wherever that is by then, and finds the link when it looks at the whole copy.
  const cause = entry && after !== "lutimesSync" ? "Cannot switch planner: \\S+(\\.git|templates|minor\\.md|latest\\.md|packdeck-move-[0-9a-f-]+) was moved, changed or replaced, or could not be checked" : mismatch;
  assert.throws(() => turn(on), (error: Error) => { assert.match(error.message, new RegExp(`^${cause}\\. ${leftIn(inside && `/${inside}`)}`)); return true; });
  const [hidden] = path.relative(path.dirname(to), place).split(path.sep);
  assert.deepEqual([stand(place), stand(theirs), stand(from), beside(to).filter((name) => !name.endsWith("-moved")), recorded()], [put, kept, original, [hidden], before]);
  turn(on);
  assert.deepEqual([stand(to), stand(place), stand(theirs), under(from), recorded()], [original, put, kept, [], on ? [] : ["planner"]]);
});

// Intent: VISION.md, "A file or folder that someone edited by hand is left as it is and named, never overwritten or
// removed", while Packdeck is taking its own unfinished copy away. Bounded check of it on the real engine: before every step
// of that, somebody adds a file to each folder that is still there, or rewrites each file that is, with its length and time, or
// puts an empty folder with the same mode in place of one. The entry that step is about is among them.
for (const on of [false, true]) for (const { disk, changed } of [{ disk: "" }, ...changeTimes]) folderTest(`what somebody adds or changes while Packdeck removes the copy of a subagent switched ${on ? "back on" : "off"}${disk} stays and is named`, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  if (changed) withChangeTime(t, path.dirname(to), changed);
  const original = stand(from), before = recorded(), entryIn = copyOf(t, to);
  let step = -1, awaited = -1, hand = (_next: string) => {}, failing = true;
  const count = (next: string) => { if (step >= 0 && step++ === awaited) hand(next); };
  afterCopy(t, () => { if (!failing || step >= 0) return; step = 0; failWith("ENOSPC"); });
  // A name that Packdeck gave an entry to remove it is one that nobody else knows.
  for (const call of ["chmodSync", "renameSync", "rmdirSync", "unlinkSync"] as const) {
    const run = fs[call] as (...args: unknown[]) => void;
    t.mock.method(fs, call, (...args: unknown[]) => {
      const next = path.resolve(String(args[0]));
      if (entryIn(next) === "" || (entryIn(next) && !isHidden(next))) count(next);
      run(...args);
    });
  }
  const failed = (says: RegExp) => { step = -1; assert.throws(() => turn(on), (error: Error) => { assert.match(error.message, says); return true; }); };
  failed(/^Cannot switch planner: ENOSPC: refused by the disk$/);
  const steps = step, folders = ["", ".git", ".git/hooks", "archive", "references", "templates"];
  assert.ok(steps >= whole.length + folders.length);
  let tried = 0;
  for (awaited = 0; awaited < steps; awaited += 1) for (const entry of changed ? Object.keys(files) : [...folders.map((folder) => `${folder}/notes.md`), ...Object.keys(files), ...folders.slice(1)]) {
    let theirs = "", removing = "", put: unknown;
    hand = (next) => {
      const file = path.join(entryIn.copy(), entry), rewrite = entry in files, swap = folders.includes(entry);
      if (!fs.existsSync(rewrite || swap ? file : path.dirname(file))) return;
      const folder = path.dirname(file), { mode } = fs.lstatSync(folder);
      fs.chmodSync(folder, 0o755);
      if (rewrite) { const { atime, mtime, size } = fs.lstatSync(file); fs.writeFileSync(file, "x".repeat(size)); fs.utimesSync(file, atime, mtime); }
      else if (swap) { const like = fs.lstatSync(file).mode; fs.chmodSync(file, 0o755); fs.rmSync(file, { recursive: true }); fs.mkdirSync(file); fs.chmodSync(file, like); } else fs.writeFileSync(file, "Kept by hand");
      if (mode & 0o200) fs.chmodSync(folder, mode);
      [theirs, removing, put] = [file, next, stand(file)];
    };
    const label = `${entry} before step ${awaited}`;
    step = -1;
    let message = "";
    assert.throws(() => turn(on), (error: Error) => { message = error.message; return true; }, label);
    assert.deepEqual([stand(from), recorded()], [original, before], label);
    if (theirs) {
      const [, named = ""] = /^Cannot switch planner: ENOSPC: refused by the disk\. Packdeck could not clean up its copy of planner\. Check (.+)\.$/.exec(message) ?? [];
      // A folder that is another one, or no longer empty, as Packdeck gives it a new name to remove it stays under that name.
      const now = entry in files || fs.existsSync(theirs) ? theirs : path.join(named, path.relative(removing, theirs));
      // What Packdeck was about to remove is named when the folder it was in is another one by then.
      assert.ok(named && (`${now}${path.sep}`.startsWith(`${named}${path.sep}`) || (named === removing && named.startsWith(theirs + path.sep))), `${label}: ${message}`);
      assert.deepEqual(stand(now), put, label);
      tried += 1;
    }
    step = -1;
    if (beside(to).length) setModes(path.dirname(to), 0o755);
    fs.rmSync(path.dirname(to), { recursive: true, force: true });
    fs.mkdirSync(path.dirname(to), { recursive: true });
  }
  assert.ok(tried > steps);
  failing = false;
  turn(on);
  assert.deepEqual([stand(to), beside(to), under(from), recorded()], [original, [path.basename(to)], [], on ? [] : ["planner"]]);
});

// Intent: the ruling that Packdeck protects replacements in its hidden copy and refuses a move it cannot verify. Bounded check
// of it on the real engine: whichever entry of the copy somebody replaces right after Packdeck made it, by one that looks just
// like it, what they put there is neither filled, changed nor removed, it is named, and the subagent stays where it was.
for (const on of [false, true]) for (const system of systems) folderTest(`no entry somebody puts in the copy of a subagent switched ${on ? "back on" : "off"}${system} is taken for the one Packdeck just made, even one that looks like it`, (t) => {
  const { live, parked, recorded, turn } = setupOn(t, system);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded(), entryIn = copyOf(t, to), { mkdirSync, openSync, symlinkSync } = fs;
  let awaited: string | undefined, theirs = "", put: unknown;
  const theirsAt = (file: string) => [fs.lstatSync(file, { bigint: true }).ino, fs.lstatSync(file, { bigint: true }).ctimeNs, stand(file)];
  const made = (at: string, like: (file: string) => void) => {
    if (awaited === undefined || entryIn(at) !== awaited) return;
    const file = path.resolve(at);
    awaited = undefined;
    fs.rmSync(file, { recursive: true });
    like(file);
    [theirs, put] = [file, theirsAt(file)];
  };
  t.mock.method(fs, "mkdirSync", (folder: string, options?: fs.MakeDirectoryOptions) => { const first = mkdirSync(folder, options); made(folder, (file) => mkdirSync(file, options)); return first; });
  t.mock.method(fs, "openSync", (file: string, flags: string, mode?: number) => { const handle = openSync(file, flags, mode); made(file, (at) => fs.writeFileSync(at, "Kept by hand", { mode })); return handle; });
  t.mock.method(fs, "symlinkSync", (target: string, link: string, type?: fs.symlink.Type) => { symlinkSync(target, link, type); made(link, (file) => symlinkSync(target, file, type)); });
  const entries = ["", ...(fs.readdirSync(from, { recursive: true }) as string[]).map((file) => file.replaceAll("\\", "/"))];
  assert.equal(entries.length, 1 + whole.length + 5);
  for (const entry of entries) {
    awaited = entry;
    assert.throws(() => turn(on), (error: Error) => {
      assert.equal(error.message, `Cannot switch planner: ${theirs} was moved, changed or replaced, or could not be checked. Packdeck could not clean up its copy of planner. Check ${theirs}.`, entry);
      return true;
    });
    assert.deepEqual([theirsAt(theirs), stand(from), beside(to).length, recorded()], [put, original, 1, before], entry);
    setModes(path.dirname(to), 0o755);
    fs.rmSync(path.join(path.dirname(to), beside(to)[0]), { recursive: true });
  }
  turn(on);
  assert.deepEqual([stand(to), beside(to), under(from), recorded()], [original, [path.basename(to)], [], on ? [] : ["planner"]]);
});

// Intent: the same ruling, for the folder that Packdeck is about to write in. Bounded check of it on the real engine: right before
// every step that makes, changes or removes something in the copy or beside its place, or goes into a folder for that, somebody
// puts a folder that looks just like it in its place. What they put there stays exactly as it is, also while Packdeck takes away a
// copy that a full disk stopped, and the subagent stays where it was.
for (const on of [false, true]) for (const { name, system, hardLinks = true, empty = false } of [
  ...(process.platform === "darwin" ? [] : [...systems.map((system) => ({ name: "planner", system })), { name: "planner", system: "", empty: true }]),
  ...[false, true].flatMap((empty) => [
    ...[...systems, ...(windows ? [] : [" on macOS"])].map((system) => ({ name: "reviewer", system, empty })),
    ...(windows ? [] : [{ name: "reviewer", system: "", hardLinks: false, empty }]),
  ]),
]) test(`${empty ? "an empty" : "a"} folder somebody puts where Packdeck is about to write the copy of a subagent${name === "planner" ? "" : " in a single file"} switched ${on ? "back on" : "off"}${system}${hardLinks ? "" : " on a disk without hard links"} stays as it is, and a later try works`, (t) => {
  const { live, file, planner, turn, entries } = single(t), folder = name === "planner", switchTo = folder ? planner : turn, at = folder ? live : file;
  if (system === " on Windows") { setModes(live, 0o755); asOnWindows(t); }
  if (system === " on macOS") asOn(t, "darwin");
  if (!hardLinks) t.mock.method(fs, "linkSync", () => failWith("EPERM"));
  // On Windows the single file is from the web. Elsewhere its mark is answered for, and the one of a copy is another file.
  const web = process.platform === "win32" && !folder, isNoMark = (name: string) => windows || !name.includes(":"), { fchmodSync, readFileSync } = fs;
  if (web && windows) addStream(file, "Zone.Identifier");
  const original = stand(at);
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (web && !windows) t.mock.method(fs, "readFileSync", (file: fs.PathOrFileDescriptor, options?: BufferEncoding) => [at, parked].some((place) => file === `${place}:Zone.Identifier`) ? Buffer.from("Kept by hand") : readFileSync(file, options));
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked], before = entries();
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const look = (folder: string) => [fs.lstatSync(folder).ino, stand(folder)], somebody = lookAlikes(t, path.dirname(to), look);
  let left = 0;
  t.mock.method(fs, "fchmodSync", (handle: number, mode: fs.Mode) => { fchmodSync(handle, mode); if (--left === 0) failWith("ENOSPC"); });
  for (const full of [true, false]) {
    let round = 0;
    for (let last = false; !last; round += 1) {
      // The disk is full by the end of the last file.
      left = full ? folder ? Object.keys(files).length : 1 : 0;
      let message = "";
      const { reached, theirs, put } = somebody.during(round, () => { try { switchTo(on); } catch (error) { ({ message } = error as Error); } }, empty);
      const label = `step ${round} on ${full ? "a full" : "another"} disk: ${message}`;
      last = !reached;
      if (theirs) {
        // By the last step nothing of Packdeck's own is left to be named.
        if (!message.includes(theirs)) assert.deepEqual([message, fs.readdirSync(`${theirs}-moved`).filter(isNoMark)], [`Cannot switch ${name}: ENOSPC: refused by the disk`, []], label);
        assert.ok(message.startsWith(`Cannot switch ${name}: `), label);
        assert.deepEqual([look(theirs), stand(from), entries()], [put, original, before], label);
        for (const at of [path.dirname(to), `${path.dirname(to)}-moved`]) if (fs.existsSync(at)) { setModes(at, 0o755); fs.rmSync(at, { recursive: true }); }
        fs.mkdirSync(path.dirname(to), { recursive: true });
      } else if (full) assert.deepEqual([message, stand(from), entries(), beside(to).filter(isNoMark)], [`Cannot switch ${name}: ENOSPC: refused by the disk`, original, before, []], label);
      else {
        assert.deepEqual([message, stand(to), fs.existsSync(from), beside(to).filter(isNoMark)], ["", original, false, [path.basename(to)]], label);
        if (!last) switchTo(!on);
      }
    }
    // Making and removing each entry are steps of their own.
    assert.ok(round > (folder ? whole.length + 5 : 1) * (full ? 2 : 1), `${round} steps`);
  }
});

// Intent: the same ruling, when an entry is swapped by way of the folder it is in: that one makes room for another, which
// holds one that looks like the entry Packdeck just made, until Packdeck has looked at it. Only Linux reports such a move.
if (process.platform === "linux") for (const on of [false, true]) test(`an entry of the copy of a subagent switched ${on ? "back on" : "off"} that Packdeck saw in another folder is not taken for the one it made`, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded(), entryIn = copyOf(t, to), { lstatSync, mkdirSync, readSync } = fs;
  let step = "make", place = "", theirs = "";
  t.mock.method(fs, "mkdirSync", (file: string, options?: fs.MakeDirectoryOptions) => {
    const first = mkdirSync(file, options);
    if (step === "make" && entryIn(file) === "templates") {
      [step, place, theirs] = ["look", path.resolve(file), `${entryIn.copy()}-theirs`];
      moveAway(entryIn.copy());
      for (const folder of [entryIn.copy(), place]) mkdirSync(folder, options);
    }
    return first;
  });
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const info = lstatSync(file, options);
    if (step === "look" && path.basename(file) === "templates") {
      step = "watch";
      fs.renameSync(entryIn.copy(), theirs);
      fs.renameSync(`${entryIn.copy()}-moved`, entryIn.copy());
    }
    return info;
  });
  // Packdeck takes the reports until there is no more.
  t.mock.method(fs, "readSync", (...args: Parameters<typeof readSync>) => {
    try {
      return readSync(...args);
    } catch (error) {
      if (step === "watch") { step = "done"; fs.renameSync(path.join(theirs, "templates"), place); }
      throw error;
    }
  });
  assert.throws(() => turn(on), (error: Error) => {
    assert.equal(error.message, `Cannot switch planner: ${place} was moved, changed or replaced, or could not be checked. Packdeck could not clean up its copy of planner. Check ${place}.`);
    return true;
  });
  assert.deepEqual([step, fs.readdirSync(place), stand(from), recorded()], ["done", [], original, before]);
});

// Intent: the same ruling, when somebody puts another folder in place of the one that Packdeck watches, just before it makes its
// copy there, with a look-alike of that copy. The system reports the making of the copy all the same.
if (process.platform === "linux") for (const on of [false, true]) test(`a copy of a subagent switched ${on ? "back on" : "off"} that somebody put in another folder at the same place is not taken for the one Packdeck made`, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const from = on ? parked : live, original = stand(from), before = recorded(), { mkdirSync } = fs;
  let theirs = "";
  t.mock.method(fs, "mkdirSync", (file: string, options?: fs.MakeDirectoryOptions) => {
    if (theirs || !isHidden(file)) return mkdirSync(file, options);
    theirs = path.resolve(file);
    moveAway(path.dirname(theirs));
    mkdirSync(path.dirname(theirs));
    const first = mkdirSync(file, options);
    if (!fs.existsSync(theirs)) mkdirSync(theirs, options);
    return first;
  });
  assert.throws(() => turn(on), (error: Error) => {
    assert.equal(error.message, `Cannot switch planner: ${theirs} was moved, changed or replaced, or could not be checked. Packdeck could not clean up its copy of planner. Check ${theirs}.`);
    return true;
  });
  assert.deepEqual([fs.readdirSync(theirs), stand(from), recorded()], [[], original, before]);
});

// Has somebody change something in a folder each time Packdeck is about to read what changed there, but for the first few times,
// until the returned step. A Packdeck that waits for a quiet moment gets one after 10,000 times.
function neverQuiet(t: TestContext, folder: string, quiet = 0): () => void {
  const { readSync } = fs, draft = path.join(folder, "draft");
  let left = 10_000;
  t.mock.method(fs, "readSync", (...args: Parameters<typeof readSync>) => {
    if (left > 0 && fs.readlinkSync(`/proc/self/fd/${args[0]}`) === "anon_inode:inotify" && quiet-- <= 0) {
      left -= 1;
      fs.mkdirSync(draft);
      fs.rmdirSync(draft);
    }
    return readSync(...args);
  });
  return () => { assert.ok(left); left = 0; };
}

// Intent: the same ruling, when Linux had to drop reports, since too many waited to be read or there was no memory for one:
// what Packdeck made can no longer be told from somebody's own, so nothing is moved. It then queues one report without a name.
const droppedReports: { when: string; drop: (t: TestContext, file: string) => void | (() => void) }[] = [
  { when: "changes beside a folder of its copy come in as fast as Packdeck reads of them", drop: (t, file) => neverQuiet(t, path.dirname(file)) },
  { when: "too much happens in its copy for the system to report", drop: (_, file) => {
    const most = Number(fs.readFileSync("/proc/sys/fs/inotify/max_queued_events", "utf8"));
    // Each round is two reports.
    for (let round = 0; round * 2 < most; round += 1) { fs.mkdirSync(`${file}-drafts`); fs.rmdirSync(`${file}-drafts`); }
  } },
  { when: "the system has no memory to report what happens in its copy", drop: (t, file) => {
    const { mode } = fs.lstatSync(file), { readSync } = fs;
    fs.rmdirSync(file);
    fs.mkdirSync(file, mode);
    let dropped = false;
    t.mock.method(fs, "readSync", (...args: Parameters<typeof readSync>) => {
      const size = readSync(...args), reports = args[1] as Buffer;
      if (dropped) return size;
      dropped = true;
      // The first report is that of the folder Packdeck made. The two after it make room for the one without a name, whose
      // watch is -1 and which says 0x4000.
      const first = 16 + reports.readUInt32LE(12);
      assert.ok(size > first);
      [-1, 0x4000, 0, 0].forEach((number, index) => reports.writeInt32LE(number, first + index * 4));
      return first + 16;
    });
  } },
];
if (process.platform === "linux") for (const on of [false, true]) for (const { when, drop } of droppedReports) test(`a subagent switched ${on ? "back on" : "off"} stays where it was when ${when}, and a later try works`, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded(), entryIn = copyOf(t, to), { mkdirSync } = fs;
  let place = "", stop: void | (() => void);
  t.mock.method(fs, "mkdirSync", (file: string, options?: fs.MakeDirectoryOptions) => {
    const first = mkdirSync(file, options);
    if (!place && entryIn(file) === "templates") { place = path.resolve(file); stop = drop(t, place); }
    return first;
  });
  assert.throws(() => turn(on), (error: Error) => {
    assert.equal(error.message, `Cannot switch planner: ${place} was moved, changed or replaced, or could not be checked. Packdeck could not clean up its copy of planner. Check ${place}.`);
    return true;
  });
  assert.deepEqual([stand(from), beside(to), recorded()], [original, [path.basename(entryIn.copy())], before]);
  stop?.();
  turn(on);
  assert.deepEqual([stand(to), under(from), recorded()], [original, [], on ? [] : ["planner"]]);
});

// Intent: README.md, "with nothing lost", for the reports others wait for: the app watches these folders by itself, in
// desktop/src/file-watcher.ts, and a switch that read its reports would leave the app with an old list.
if (process.platform === "linux") test("a program that watches the folder of a subagent hears of its move to another disk and back", async (t) => {
  const { live, parked, turn } = setup(t), heard: string[] = [];
  const watchers = [live, parked].map((file) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return fs.watch(path.dirname(file), (kind, name) => { if (kind === "rename" && !isHidden(name!)) heard.push(`${file === live ? "live" : "parked"} ${name}`); });
  });
  t.after(() => watchers.forEach((watcher) => watcher.close()));
  turn(false);
  await setImmediate();
  assert.deepEqual([...heard].sort(), ["live release-notes", "parked release-notes"]);
  heard.length = 0;
  turn(true);
  await setImmediate();
  assert.deepEqual(["live release-notes", "parked release-notes"].filter((report) => heard.includes(report)), ["live release-notes", "parked release-notes"]);
});

// Intent: the same ruling, "refuse only moves Packdeck cannot verify": to a disk whose changes the system does not report in
// full, or off one, from which there would be no way back, a folder stays where it is, nothing is made and the message says
// why. A single file moves all the same.
const unreported = (t: TestContext, folder: string) => {
  // UDF is on some discs that Windows writes to, and the number is that of a disk a program provides.
  if (windows) return forPowerShell(t, (asked) => asked.PACKDECK_MOVE_FOLDER === folder ? "UDF\r\n" : undefined);
  const { statfsSync } = fs;
  t.mock.method(fs, "statfsSync", (at: string) => Object.assign(statfsSync(at), at === folder ? { type: 0x65735546 } : {}));
};
const unlisted = (folder: string) => { fs.chmodSync(folder, 0o300); return () => fs.chmodSync(folder, 0o755); };
const copyIn = "make sure that nobody else changes its copy in", putBack = "put it back in";
if (process.platform !== "darwin") for (const { way, on, refused, why, refuse } of [
  { way: "off to a disk that does not report every change", on: false, refused: copyIn, why: "not every change there is reported", refuse: (t: TestContext, _: string, there: string) => unreported(t, there) },
  { way: "back on to a disk that does not report every change", on: true, refused: copyIn, why: "not every change there is reported", refuse: (t: TestContext, _: string, there: string) => unreported(t, there) },
  { way: "off a disk that does not report every change", on: false, refused: putBack, why: "not every change there is reported", refuse: (t: TestContext, here: string) => unreported(t, here) },
  // Listing a folder is what a watch on it needs, and moving what is in it does not.
  ...(windows || readsEverything ? [] : [
    ...[false, true].map((on) => ({ way: `${on ? "back on" : "off"} where the system refuses a watch`, on, refused: copyIn, why: "EACCES: .+", refuse: (_: TestContext, __: string, there: string) => unlisted(there) })),
    { way: "off from a folder on which the system refuses a watch", on: false, refused: putBack, why: "EACCES: .+", refuse: (t: TestContext, here: string) => {
      const { renameSync } = fs;
      let open = () => {};
      // Packdeck lists the folder to find the subagent, so it is closed right after that.
      t.mock.method(fs, "renameSync", (from: string, to: string) => { if (path.dirname(from) === here) open = unlisted(here); renameSync(from, to); });
      return () => open();
    } },
  ]),
  ...(process.platform === "linux" ? [false, true].map((on) => ({ way: `${on ? "back on" : "off"} to a folder where somebody changes something all the time`, on, refused: copyIn, why: "more changes there than it can follow", refuse: (t: TestContext, _: string, there: string) => neverQuiet(t, there) })) : []),
  // The watch starts, for which Packdeck reads once, and loses reports only then.
  ...(process.platform === "linux" ? [{ way: "off from a folder where somebody starts to change something all the time", on: false, refused: putBack, why: "more changes there than it can follow", refuse: (t: TestContext, here: string) => neverQuiet(t, here, 1) }] : []),
]) test(`a subagent switched ${way} stays where it was, the message says why, one in a single file moves and a later try works`, (t) => {
  const { homes, live, file, planner, turn, entries } = single(t);
  planner(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) planner(true);
  const [from, to] = on ? [parked, live] : [live, parked], original = stand(from), recorded = entries();
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const again = refuse(t, path.dirname(from), path.dirname(to));
  assert.throws(() => planner(on), (error: Error) => {
    assert.match(error.message, new RegExp(`^Cannot switch planner: Packdeck could not ${refused} \\S+agents ${refused === putBack ? "later " : ""}\\(${why}\\), so it moved nothing$`));
    assert.ok(error.message.includes(` ${path.dirname(refused === putBack ? from : to)} `));
    return true;
  });
  if (again) again();
  assert.deepEqual([stand(from), beside(to), entries()], [original, [], recorded]);
  const one = stand(file);
  turn(false);
  assert.deepEqual([stand(entries().find((entry) => entry.name === "reviewer")!.quarantinePath), fs.existsSync(file)], [one, false]);
  restore(t);
  onAnotherDisk(t, homes.packdeck);
  planner(on);
  assert.deepEqual([stand(to), fs.existsSync(from)], [original, false]);
});

// Intent: the same ruling on a real network disk: Windows shares its own drives with administrators.
const shared = (folder: string) => folder.replace(/^([a-z]):/i, "\\\\localhost\\$1$$");
if (windows && fs.existsSync(shared(process.cwd()))) test("a subagent stays where it was when ~/.packdeck is on a network disk, and the message says why", (t) => {
  const { homes, live, recorded, turn } = setup(t, { packdeck: shared }), original = stand(live);
  assert.throws(() => turn(false), (error: Error) => {
    assert.equal(error.message, `Cannot switch planner: Packdeck could not ${copyIn} ${path.join(homes.packdeck, "disabled", "agents", "gemini", "agents")} (not every change there is reported), so it moved nothing`);
    return true;
  });
  assert.ok(homes.packdeck.startsWith("\\\\localhost\\"));
  assert.deepEqual([stand(live), under(path.join(homes.packdeck, "disabled")), recorded()], [original, [], []]);
});

// Intent: README.md, "The same holds when you switch it back on", for a subagent an earlier version left where not every change
// is reported: its way back is to a disk where it is.
folderTest("a subagent comes back whole from a disk that does not report every change", (t) => {
  const { live, parked, recorded, turn } = setup(t);
  const original = stand(live);
  turn(false);
  unreported(t, path.dirname(parked));
  turn(true);
  assert.deepEqual([stand(live), beside(live), fs.existsSync(parked), recorded()], [original, [path.basename(live)], false, []]);
});

// Intent: README.md, "with nothing lost", for a folder its owner made read-only as a whole.
if (!windows) folderTest("a subagent whose own folder is read-only moves to another disk and back with its mode", (t) => {
  const { live, parked, recorded, turn } = setup(t);
  t.after(() => { for (const folder of [live, parked]) if (fs.existsSync(folder)) fs.chmodSync(folder, 0o755); });
  fs.chmodSync(live, 0o555);
  const original = stand(live);
  turn(false);
  assert.deepEqual([stand(parked), beside(parked), fs.existsSync(live), recorded()], [original, [path.basename(parked)], false, ["planner"]]);
  turn(true);
  assert.deepEqual([stand(live), beside(live), fs.existsSync(parked), recorded()], [original, [path.basename(live)], false, []]);
});

// Intent: "leaves no partial copy behind", "names the subagent and what was in the way" and "a later try works" when a disk
// fills part way through a file, which then takes a part of it before it refuses the rest.
for (const on of [false, true]) for (const { disk, changed } of [{ disk: "a disk" }, ...changeTimes.map((each) => ({ ...each, disk: each.disk.slice(4) }))]) for (const name of ["planner", "reviewer"]) (name === "planner" ? folderTest : test)(`nothing stays of ${name === "planner" ? "a subagent" : "a subagent in a single file"} switched ${on ? "back on" : "off"} to ${disk} that fills part way through a file, and a later try works`, (t) => {
  const { homes, live, file, planner, turn } = single(t);
  const switchTo = name === "planner" ? (enabled: boolean) => planner(enabled) : turn;
  const parkedAt = () => loadEntityQuarantine(homes.packdeck).map((entry) => entry.quarantinePath);
  switchTo(false);
  const [parked] = parkedAt();
  if (!on) switchTo(true);
  const at = name === "planner" ? live : file, [from, to] = on ? [parked, at] : [at, parked];
  const original = stand(from), before = parkedAt(), { writeSync } = fs;
  if (changed) { fs.mkdirSync(path.dirname(to), { recursive: true }); withChangeTime(t, path.dirname(to), changed); }
  let parts = 0, full = true;
  t.mock.method(fs, "writeSync", (handle: number, part: Buffer, done: number) => {
    if (!full) return writeSync(handle, part, done);
    if (parts++) failWith("ENOSPC");
    return writeSync(handle, part, done, 5);
  });
  assert.throws(() => switchTo(on), (error: Error) => { assert.equal(error.message, `Cannot switch ${name}: ENOSPC: refused by the disk`); return true; });
  assert.deepEqual([parts, stand(from), beside(to), parkedAt()], [2, original, [], before]);
  full = false;
  switchTo(on);
  assert.deepEqual([stand(to), fs.existsSync(from), beside(to), parkedAt()], [original, false, [path.basename(to)], on ? [] : [parked]]);
});

// Intent: VISION.md, "A file or folder that someone edited by hand is left as it is and named, never overwritten or removed",
// when a disk fills part way through a file on Windows. The times of the file are only final once Packdeck has closed it, so an
// edit right after that, with the length and time it had, shows in nothing but its content, and another stream only in the list of
// them.
const addStream = (file: string, name: string) => { const { atime, mtime } = fs.lstatSync(file); fs.writeFileSync(`${file}:${name}`, "Kept by hand"); fs.utimesSync(file, atime, mtime); };
const afterClosing: { then: string; edit?: (file: string) => void; kept?: string }[] = [
  { then: "is removed" },
  // PowerShell is answered for elsewhere, where the stream of a file is another file.
  { then: "stays and is named when somebody adds a stream to it as it is closed", edit: (file) => { if (windows) addStream(file, "notes"); }, kept: "the stream notes" },
  { then: "stays and is named when somebody marks it as from the web as it is closed", edit: (file) => addStream(file, "Zone.Identifier") },
  { then: "stays and is named when somebody edits it as it is closed", edit: (file) => {
    const { atime, mtime, size } = fs.lstatSync(file);
    fs.writeFileSync(file, "x".repeat(size));
    fs.utimesSync(file, atime, mtime);
  } },
  { then: "stays and is named when somebody makes it read-only as it is closed", edit: (file) => fs.chmodSync(file, 0o444) },
];
for (const on of [false, true]) for (const { then, edit, kept } of afterClosing) for (const name of windows ? ["planner", "reviewer"] : ["reviewer"]) test(`the unfinished copy of ${name === "planner" ? "a subagent" : "a subagent in a single file"} switched ${on ? "back on" : "off"} on Windows ${then}, and a later try works`, (t) => {
  const { live, file, planner, turn, entries } = single(t), switchTo = name === "planner" ? planner : turn, at = name === "planner" ? live : file;
  let full = true, unfinished = { handle: -1, copy: "" }, theirs: unknown;
  asOnWindows(t, (asked) => asked === unfinished.copy ? kept : undefined);
  const original = stand(at);
  full = false;
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked], before = entries(), { closeSync, openSync, writeSync } = fs;
  const opened = new Map<number, string>(), copies = () => beside(to).filter((name) => windows || !name.includes(":"));
  full = true;
  t.mock.method(fs, "openSync", (copy: string, flags?: fs.OpenMode, mode?: fs.Mode) => {
    const handle = openSync(copy, flags ?? "r", mode);
    opened.set(handle, path.resolve(copy));
    return handle;
  });
  t.mock.method(fs, "writeSync", (handle: number, part: Buffer, done: number) => {
    if (!full) return writeSync(handle, part, done);
    if (done) failWith("ENOSPC");
    unfinished = { handle, copy: opened.get(handle)! };
    return writeSync(handle, part, done, 5);
  });
  t.mock.method(fs, "closeSync", (handle: number) => {
    closeSync(handle);
    if (!full || handle !== unfinished.handle) return;
    full = false;
    edit?.(unfinished.copy);
    theirs = stand(unfinished.copy);
  });
  assert.throws(() => switchTo(on), (error: Error) => { assert.equal(error.message, `Cannot switch ${name}: ENOSPC: refused by the disk${edit ? `. Packdeck could not clean up its copy of ${name}. Check ${unfinished.copy}.` : ""}`); return true; });
  assert.deepEqual([full, stand(from), entries(), copies().length], [false, original, before, edit ? 1 : 0]);
  if (edit) {
    assert.deepEqual(stand(unfinished.copy), theirs);
    fs.chmodSync(unfinished.copy, 0o644);
    for (const name of beside(to)) fs.rmSync(path.join(path.dirname(to), name), { recursive: true });
  }
  switchTo(on);
  assert.deepEqual([stand(to), beside(to), fs.existsSync(from), entries().length], [original, [path.basename(to)], false, on ? 0 : 1]);
});

// Intent: the ruling "refuse only moves Packdeck cannot verify" on macOS, which joins its reports about one name: a folder stays
// where it is and the message says why, and a single file moves. Setting a time before the birth of a file moves its birth back
// to that time there, as Apple's HFS Plus source does. The computer that runs this test may keep the birth, so the stand-in
// moves it.
if (!windows) for (const on of [false, true]) for (const hardLinks of [true, false]) test(`a subagent switched ${on ? "back on" : "off"} on macOS${hardLinks ? "" : " on a disk without hard links"} stays where it was and the message says why, and one in a single file moves whole though its copy gets the birth time of the original`, (t) => {
  const { homes, live, file, planner, turn, entries } = single(t);
  const originals = [stand(live), stand(file)];
  // They were switched off while ~/.packdeck was on the same disk, which works everywhere.
  if (on) { restore(t); planner(false); turn(false); onAnotherDisk(t, homes.packdeck); }
  const [from, one] = on ? ["planner", "reviewer"].map((name) => entries().find((entry) => entry.name === name)!.quarantinePath) : [live, file];
  asOn(t, "darwin");
  if (!hardLinks) t.mock.method(fs, "linkSync", () => failWith("EPERM"));
  const born = <T extends fs.Stats | fs.BigIntStats | undefined>(info: T): T => {
    if (info && typeof info.mtimeMs === "bigint") { const { birthtimeNs, mtimeNs } = info as fs.BigIntStats; Object.assign(info, { birthtimeNs: mtimeNs < birthtimeNs ? mtimeNs : birthtimeNs }); }
    return info;
  };
  const { lstatSync, fstatSync } = fs;
  t.mock.method(fs, "lstatSync", (at: string, options?: fs.StatSyncOptions) => born(lstatSync(at, options)));
  t.mock.method(fs, "fstatSync", (handle: number, options?: fs.StatSyncOptions) => born(fstatSync(handle, options) as fs.Stats | fs.BigIntStats));
  assert.throws(() => planner(on), /^PackdeckError: Cannot switch planner: Packdeck could not make sure that nobody else changes its copy in \S+agents \(not every change there is reported\), so it moved nothing$/);
  turn(on);
  const place = on ? file : entries().find((entry) => entry.name === "reviewer")!.quarantinePath;
  assert.deepEqual([stand(from), stand(place), fs.existsSync(one)], [...originals, false]);
  assert.deepEqual([beside(place), entries().map((entry) => entry.name)], [["reviewer.md"], on ? ["planner"] : ["reviewer"]]);
});

// Intent: README.md, "with nothing lost", for times from before 1970, which Node takes for the current one when they are
// numbers. Node does not promise to keep them on Windows.
if (!windows) folderTest("a subagent and one in a single file from before 1970 move to another disk and back with their times, the file also where a stand-in refuses hard links", (t) => {
  const { live, file, planner, turn, entries } = single(t);
  const landing = new Date(Date.UTC(1969, 6, 20, 20, 17, 40));
  for (const at of [path.join(live, "references", "style.md"), path.join(live, "references"), file]) fs.utimesSync(at, landing, landing);
  const originals = [stand(live), stand(file)];
  assert.deepEqual([path.join(live, "references"), file].map((at) => fs.lstatSync(at).mtimeMs), [landing.getTime(), landing.getTime()]);
  planner(false);
  turn(false);
  assert.deepEqual(["planner", "reviewer"].map((name) => stand(entries().find((entry) => entry.name === name)!.quarantinePath)), originals);
  planner(true);
  turn(true);
  assert.deepEqual([[live, file].map(stand), entries()], [originals, []]);
  t.mock.method(fs, "linkSync", () => failWith("EPERM"));
  turn(false);
  assert.deepEqual(stand(entries()[0].quarantinePath), originals[1]);
  turn(true);
  assert.deepEqual([stand(file), entries()], [originals[1], []]);
});

// Intent: "leaves no partial copy behind, and a later try works" when the program that gives the folder its place on Windows
// is not there.
if (windows) for (const on of [false, true]) test(`a subagent switched ${on ? "back on" : "off"} on Windows without PowerShell stays where it was, and a later try works`, (t) => {
  const { homes, live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded(), { SystemRoot } = process.env;
  process.env.SystemRoot = homes.packdeck;
  try {
    assert.throws(() => turn(on), /^PackdeckError: Cannot switch planner: Packdeck could not find out what else Windows keeps with \S+release-notes \(spawnSync .*powershell\.exe ENOENT\), so it moved nothing$/);
  } finally {
    process.env.SystemRoot = SystemRoot;
  }
  assert.deepEqual([stand(from), beside(to), recorded()], [original, [], before]);
  turn(on);
  assert.deepEqual([stand(to), under(from), recorded()], [original, [], on ? [] : ["planner"]]);
});

// Intent: README.md, "with nothing lost", for what Windows notes on a file from the web, by which it warns before it runs one.
if (windows) test("a subagent and one in a single file move to another disk and back with the mark Windows gives files from the web", (t) => {
  const { live, file, planner, turn, entries } = single(t);
  const mark = "[ZoneTransfer]\r\nZoneId=3\r\n", hook = path.join(".git", "hooks", "pre-commit");
  for (const at of [path.join(live, hook), file]) fs.writeFileSync(`${at}:Zone.Identifier`, mark);
  setTimes(live);
  const originals = [stand(live), stand(file)], marks = (folder: string, one: string) => [path.join(folder, hook), one].map((at) => fs.readFileSync(`${at}:Zone.Identifier`, "utf8"));
  planner(false);
  turn(false);
  const [folder, one] = ["planner", "reviewer"].map((name) => entries().find((entry) => entry.name === name)!.quarantinePath);
  assert.deepEqual([stand(folder), stand(one), marks(folder, one)], [...originals, [mark, mark]]);
  planner(true);
  turn(true);
  assert.deepEqual([stand(live), stand(file), marks(live, file), entries()], [...originals, [mark, mark], []]);
});

// Intent: README.md, "with nothing lost", for a file with that mark and a disk that cannot keep it, on which Windows finds no
// such stream, or that is full by then. Elsewhere the mark is answered for, and the one of a copy is another file.
for (const on of [false, true]) for (const full of [false, true]) test(`a subagent in a single file from the web switched ${on ? "back on" : "off"} on Windows stays where it was when the other disk ${full ? "is full by" : "cannot keep"} its mark, and moves once it has none`, (t) => {
  const { homes, file, turn, entries } = single(t), mark = "[ZoneTransfer]\r\nZoneId=3\r\n", { readFileSync, writeFileSync } = fs, isMark = (at: unknown) => String(at).endsWith(":Zone.Identifier");
  asOnWindows(t);
  const original = stand(file);
  if (on) turn(false);
  const from = on ? entries()[0].quarantinePath : file, before = entries();
  let marked = !windows;
  if (windows) { const { atime, mtime } = fs.lstatSync(from); writeFileSync(`${from}:Zone.Identifier`, mark); fs.utimesSync(from, atime, mtime); }
  t.mock.method(fs, "readFileSync", (at: fs.PathOrFileDescriptor, options?: BufferEncoding) => marked && at === `${from}:Zone.Identifier` ? Buffer.from(mark) : readFileSync(at, options));
  t.mock.method(fs, "writeFileSync", (at: fs.PathOrFileDescriptor, text: string | Buffer, options?: fs.WriteFileOptions) => {
    if (isMark(at) && full) writeFileSync(at, text.slice(0, 5), options);
    if (isMark(at)) failWith(full ? "ENOSPC" : "ENOENT");
    writeFileSync(at, text, options);
  });
  assert.throws(() => turn(on), (error: Error) => { assert.equal(error.message, `Cannot switch reviewer: ${full ? "ENOSPC: refused by the disk" : `Packdeck cannot copy ${from} to another disk with all that Windows keeps with it (the mark that it came from the web), so it moved nothing`}`); return true; });
  assert.deepEqual([stand(from), entries(), under(on ? path.dirname(file) : path.join(homes.packdeck, "disabled")).filter((name) => windows || !name.includes(":"))], [original, before, []]);
  marked = false;
  if (windows) fs.unlinkSync(`${from}:Zone.Identifier`);
  turn(on);
  assert.deepEqual([stand(on ? file : entries()[0].quarantinePath), fs.existsSync(from), entries().length], [original, false, on ? 0 : 1]);
});

// Intent: README.md, "with nothing lost", for what else Windows keeps with a file: more text or data in a stream of its own, and
// that it is hidden or a part of the system. Elsewhere PowerShell is answered for, as it answers there.
const extras: { what: string; put: (file: string) => void; take: (file: string) => void }[] = [
  { what: "the stream notes für später", put: (file) => fs.writeFileSync(`${file}:notes für später`, "Kept by hand"), take: (file) => fs.unlinkSync(`${file}:notes für später`) },
  ...[["Hidden", "h"], ["System", "s"]].map(([what, letter]) => ({ what, put: (file: string) => void execFileSync("attrib", [`+${letter}`, file]), take: (file: string) => void execFileSync("attrib", [`-${letter}`, file]) })),
];
for (const on of [false, true]) for (const { what, put, take } of extras) for (const name of windows ? ["planner", "reviewer"] : ["reviewer"]) test(`${name === "planner" ? "a subagent" : "a subagent in a single file"} switched ${on ? "back on" : "off"} on Windows stays where it was when a copy would lose what Windows keeps with a file (${what}), and moves once it has none`, (t) => {
  const { homes, live, file, planner, turn, entries } = single(t), kept = new Map<string, string>(), folder = name === "planner";
  const switchTo = folder ? planner : turn, at = folder ? live : file, inside = folder ? path.join("references", "stil für 日本.md") : "";
  if (inside) fs.writeFileSync(path.join(live, inside), "Eine Zeile je Änderung.\n");
  setTimes(live);
  asOnWindows(t, (holds) => kept.get(holds));
  const original = stand(at);
  if (on) switchTo(false);
  const from = on ? entries()[0].quarantinePath : at, holds = path.join(from, inside), before = entries(), { atime, mtime } = fs.lstatSync(holds);
  if (windows) put(holds); else kept.set(holds, what);
  assert.throws(() => switchTo(on), (error: Error) => { assert.equal(error.message, `Cannot switch ${name}: Packdeck cannot copy ${holds} to another disk with all that Windows keeps with it (${what}), so it moved nothing`); return true; });
  if (windows) take(holds); else kept.delete(holds);
  fs.utimesSync(holds, atime, mtime);
  assert.deepEqual([stand(from), entries(), on ? beside(at) : under(path.join(homes.packdeck, "disabled"))], [original, before, []]);
  switchTo(on);
  assert.deepEqual([stand(on ? at : entries()[0].quarantinePath), fs.existsSync(from), entries().length], [original, false, on ? 0 : 1]);
});

// Intent: the ruling "refuse only moves Packdeck cannot verify", when PowerShell gives no answer, as where it may not run.
for (const on of [false, true]) test(`a subagent in a single file switched ${on ? "back on" : "off"} on Windows stays where it was when PowerShell does not tell what Windows keeps with it, and a later try works`, (t) => {
  const { file, turn, entries } = single(t), original = stand(file);
  asOnWindows(t);
  if (on) turn(false);
  const from = on ? entries()[0].quarantinePath : file, before = entries();
  let silent = true;
  forPowerShell(t, (asked) => silent && !asked.PACKDECK_MOVE_NAME ? "" : undefined);
  assert.throws(() => turn(on), (error: Error) => { assert.equal(error.message, `Cannot switch reviewer: Packdeck could not find out what else Windows keeps with ${from} (PowerShell did not tell), so it moved nothing`); return true; });
  assert.deepEqual([stand(from), entries()], [original, before]);
  silent = false;
  turn(on);
  assert.deepEqual([stand(on ? file : entries()[0].quarantinePath), fs.existsSync(from), entries().length], [original, false, on ? 0 : 1]);
});

// Intent: "leaves no partial copy behind, and a later try works" when Packdeck is stopped before the copy is finished: the
// place is free, and only a hidden folder that no list of subagents shows is left beside it.
for (const on of [false, true]) folderTest(`a subagent stays whole when Packdeck is stopped part way through its move ${on ? "back on" : "off"}, and the next try works`, (t) => {
  const { homes, live, parked, recorded, turn, id, agents } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded(), listed = agents();
  const file = (name: string) => JSON.stringify(new URL(name, import.meta.url).href);
  const script = `
    import fs from "node:fs";
    import { openEngine } from ${file("../src/engine.ts")};
    import { onAnotherDisk } from ${file("./two-disks.ts")};
    const [homes, root, id, on] = JSON.parse(process.argv[1]);
    onAnotherDisk({ mock: { method: (object, name, step) => { object[name] = step; } } }, homes.packdeck);
    const { fchmodSync } = fs;
    let files = 0;
    fs.fchmodSync = (handle, mode) => {
      fchmodSync(handle, mode);
      if (++files === 2) process.kill(process.pid, "SIGKILL");
    };
    openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }).toggleAgent(id, on);
    console.log("not stopped");`;
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify([homes, path.dirname(homes.packdeck), id, on])], { encoding: "utf8" });
  assert.deepEqual([status === 0, stdout, stderr.replaceAll(/\(node:\d+\) ExperimentalWarning.*\n.*\n/g, "")], [false, "", ""]);
  const [hidden, ...others] = beside(to).map((name) => path.join(path.dirname(to), name));
  assert.deepEqual([stand(from), recorded(), others, agents()], [original, before, [], listed]);
  assert.equal(under(hidden).filter((name) => Object.keys(files).some((file) => name.endsWith(file))).length, 2);
  turn(on);
  assert.deepEqual([stand(to), under(from), recorded()], [original, [], on ? [] : ["planner"]]);
});

// Intent: "leaves no partial copy behind, and a later try works" on a disk that fills. Bounded check of it on the real
// engine. Entries: the switch is refused, with nothing at the place, for every number from none to one less than the copy
// takes. Folders: the same, since a full disk can still have an entry for an empty file but no block for a folder. Bytes are
// sampled: it is refused for every multiple of the smallest file's size below what the files take, and for one byte less than
// they take. With room for exactly the entries, the folders or the bytes, it works.
for (const on of [false, true]) folderTest(`a subagent switched ${on ? "back on" : "off"} leaves nothing on a disk with room for too few entries or folders, or for sampled numbers of too few bytes, and works with just enough`, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded();
  const disk = path.dirname(to) + path.sep;
  const room = { entries: Infinity, folders: Infinity, bytes: Infinity };
  const used = () => (fs.readdirSync(disk, { recursive: true }) as string[]).map((file) => fs.lstatSync(path.join(disk, file)));
  const isOn = (file: string) => path.resolve(file).startsWith(disk);
  const take = (at: string, folder = false) => {
    if (!isOn(at)) return;
    const there = used();
    if (there.length + 1 > room.entries || (folder && there.filter((info) => info.isDirectory()).length + 1 > room.folders)) failWith("ENOSPC");
  };
  const { mkdirSync, openSync, symlinkSync, writeSync } = fs, onDisk = new Set<number>();
  t.mock.method(fs, "writeSync", (handle: number, part: Buffer, done: number) => {
    if (!onDisk.has(handle)) return writeSync(handle, part, done);
    const left = room.bytes - used().reduce((sum, info) => info.isFile() ? sum + info.size : sum, 0);
    return left > 0 ? writeSync(handle, part, done, Math.min(left, part.length - done)) : failWith("ENOSPC");
  });
  t.mock.method(fs, "symlinkSync", (target: string, link: string, type?: fs.symlink.Type) => { take(link); symlinkSync(target, link, type); });
  t.mock.method(fs, "mkdirSync", (folder: string, options?: fs.MakeDirectoryOptions) => { take(folder, true); return mkdirSync(folder, options); });
  t.mock.method(fs, "openSync", (file: string, flags: string, mode?: number) => {
    if (makesFile(flags)) take(file);
    const handle = openSync(file, flags, mode);
    onDisk[isOn(file) ? "add" : "delete"](handle);
    return handle;
  });
  const texts = Object.values(files).map((text) => text.length);
  const enough = { entries: 1 + (fs.readdirSync(from, { recursive: true })).length, folders: 1 + 5, bytes: texts.reduce((sum, each) => sum + each) };
  for (const [what, step] of [["entries", 1], ["folders", 1], ["bytes", Math.min(...texts)]] as const) {
    const tooLittle = Array.from({ length: Math.ceil(enough[what] / step) }, (_, i) => i * step);
    for (const amount of new Set([...tooLittle, enough[what] - 1])) {
      room[what] = amount;
      const label = `room for ${amount} of ${enough[what]} ${what}`;
      assert.throws(() => turn(on), (error: Error) => { assert.match(error.message, /^Cannot switch planner: ENOSPC: refused by the disk$/, label); return true; }, label);
      assert.deepEqual([stand(from), beside(to), recorded()], [original, [], before], label);
    }
    room[what] = enough[what];
    turn(on);
    assert.deepEqual([stand(to), beside(to), under(from), recorded()], [original, [path.basename(to)], [], on ? [] : ["planner"]]);
    room[what] = Infinity;
    turn(!on);
  }
});

// Intent: VISION.md, "nothing lost" on a switch: the original is the only whole one until all of it is at the place. Bounded
// check of it on the real engine: when any one entry is missing or another by the time the original would be removed, in the
// copy or in the original itself, the original stays as it is, the switch is refused and the copy is named. It happens once
// the switch is recorded, and again while Packdeck reads the last file it compares, when it has read all others. What goes
// from the copy once Packdeck has looked at all of the original for the last time is noticed too, and also what goes once
// it has then looked at every file of the copy.
const byThen: Record<string, (original: string, copy: string) => void> = {
  "gone from the copy": (_, copy) => fs.rmSync(copy, { recursive: true }),
  "another one in the copy": (_, copy) => { fs.rmSync(copy, { recursive: true }); fs.writeFileSync(copy, "Kept by hand"); },
  "another one in the original": (original) => { fs.renameSync(original, `${original}-before`); fs.writeFileSync(original, "Kept by hand"); },
};
for (const on of [false, true]) folderTest(`a subagent switched ${on ? "back on" : "off"} keeps its original unless all of it is at the other place`, (t) => {
  const { homes, live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const before = recorded(), entries = fs.readdirSync(from, { recursive: true }) as string[];
  let change: (() => void) | undefined;
  let saved = false, moment = "";
  let looks = 0;
  const step = (now: string) => { if (now !== moment) return; const hand = change; change = undefined; hand?.(); };
  aroundRecord(t, homes.packdeck, () => {}, () => { saved = true; step("recorded"); });
  const { readFileSync } = fs;
  t.mock.method(fs, "readFileSync", (file: string, options?: BufferEncoding) => {
    const text = readFileSync(file, options);
    if (saved && file === lastRead(from)) step("read");
    return text;
  });
  const { lstatSync } = fs;
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const info = lstatSync(file, options);
    if (saved && options?.bigint && file === lastRead(from)) step("looked at");
    // Its first look at the copy is ahead of the reading.
    if (saved && options?.bigint && file === lastRead(to) && ++looks === 2) step("looked at in the copy");
    return info;
  });
  // Nothing can be taken out of a read-only folder by hand either.
  setModes(from, 0o755);
  for (const when of ["recorded", "read", "looked at", "looked at in the copy"]) for (const entry of entries) for (const [what, make] of Object.entries(byThen)) {
    if (when.startsWith("looked at") && what.endsWith("original")) continue;
    const label = `${entry} is ${what} once the ${when === "recorded" ? "switch is recorded" : `last file is ${when}`}`;
    [moment, saved, looks] = [when, false, 0];
    let original: unknown, copy: unknown;
    change = () => { make(path.join(from, entry), path.join(to, entry)); original = stand(from); copy = stand(to); };
    assert.throws(() => turn(on), (error: Error) => {
      // What goes between two looks at the copy is named itself.
      const changed = `(\\S+release-notes changed while Packdeck moved it${when === "looked at in the copy" ? "|EN\\w+: .+" : ""})`;
      assert.match(error.message, new RegExp(`^Cannot switch planner: ${changed}\\. ${stays}`), label);
      return true;
    });
    assert.ok(original, label);
    assert.deepEqual([stand(from), stand(to), beside(to), recorded()], [original, copy, [path.basename(to)], before], label);
    fs.rmSync(to, { recursive: true });
    if (!what.endsWith("original")) continue;
    fs.rmSync(path.join(from, entry));
    fs.renameSync(path.join(from, `${entry}-before`), path.join(from, entry));
  }
  setModes(from, 0o555);
  setTimes(from);
  const original = stand(from);
  turn(on);
  assert.deepEqual([stand(to), under(from), recorded()], [original, [], on ? [] : ["planner"]]);
});

// Intent: VISION.md, "its error names each copy that still holds the change".
for (const on of [false, true]) folderTest(`a subagent switched ${on ? "back on" : "off"} whose original cannot be removed is switched and both places are named`, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from);
  const { rmSync } = fs;
  t.mock.method(fs, "rmSync", (file: string, options: fs.RmOptions) => file === from ? failWith("EIO") : rmSync(file, options));
  assert.throws(() => turn(on), (error: Error) => {
    assert.equal(error.message, `planner is ${on ? "switched back on" : "recorded as switched off"} at ${to}, but removal of ${from} did not finish: EIO: refused by the disk`);
    return true;
  });
  assert.deepEqual([stand(to), beside(to), stand(from), recorded()], [original, [path.basename(to)], original, on ? [] : ["planner"]]);
});

// Intent: "nothing lost" for a subagent cloned from a repository, whose .git may hold a file Node refuses to read in one
// piece, as it does above 2 GB. Here it refuses from 2 MB on.
for (const on of [false, true]) folderTest(`a subagent with a file too large to read in one piece is switched ${on ? "back on" : "off"}, unless the end of that file changed meanwhile`, (t) => {
  const { homes, live, parked, recorded, turn } = setup(t);
  fs.writeFileSync(path.join(live, ".git", "objects.pack"), Buffer.alloc(2_500_000, "pack"));
  setTimes(live);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded();
  const { readFileSync } = fs;
  let limited = true, change: (() => void) | undefined = () => {
    const handle = fs.openSync(path.join(to, ".git", "objects.pack"), "r+");
    fs.writeSync(handle, "!", 2_499_999);
    fs.closeSync(handle);
  };
  t.mock.method(fs, "readFileSync", (file: string, options?: BufferEncoding) => {
    if (limited && fs.statSync(file).size > 2 << 20) throw Object.assign(new RangeError("File size is greater than 2 GiB"), { code: "ERR_FS_FILE_TOO_LARGE" });
    return readFileSync(file, options);
  });
  aroundRecord(t, homes.packdeck, () => {}, () => { const hand = change; change = undefined; hand?.(); });
  assert.throws(() => turn(on), new RegExp(`Cannot switch planner: \\S+release-notes changed while Packdeck moved it\\. ${stays}`));
  limited = false;
  assert.deepEqual([change, stand(from), recorded()], [undefined, original, before]);
  setModes(path.dirname(to), 0o755);
  fs.rmSync(to, { recursive: true });
  limited = true;
  turn(on);
  limited = false;
  assert.deepEqual([stand(to), under(from), recorded()], [original, [], on ? [] : ["planner"]]);
});

// Intent: Packdeck reaches what it keeps through plain folders only. Here only the folder above the switched-off one becomes
// a link, while that one and its copy stay as they were.
folderTest("a subagent switched back on keeps the switched-off folder when the folder above it became a link meanwhile", (t) => {
  const { homes, live, parked, recorded, turn } = setup(t);
  turn(false);
  const original = stand(parked), above = path.dirname(parked);
  let change: (() => void) | undefined = () => { moveAway(above); fs.symlinkSync(`${above}-moved`, above, "junction"); };
  aroundRecord(t, homes.packdeck, () => {}, () => { const hand = change; change = undefined; hand?.(); });
  assert.throws(() => turn(true), new RegExp(`\\bplanner\\b.*not reached through a plain directory\\. ${stays}`));
  assert.deepEqual([change, stand(parked), stand(live), recorded()], [undefined, original, original, ["planner"]]);
});

// Intent: "names the subagent and what was in the way". Packdeck names what it writes from the folder it is in, and the system then
// names it so in its error.
for (const on of [false, true]) for (const name of process.platform === "darwin" ? ["reviewer"] : ["planner", "reviewer"]) test(`${name === "planner" ? "a subagent" : "a subagent in a single file"} switched ${on ? "back on" : "off"} to a folder nobody may write in names that folder, and a later try works`, { skip: windows ? "POSIX access bits to close a folder for writing" : readsEverything }, (t) => {
  const { live, file, planner, turn, entries } = single(t), switchTo = name === "planner" ? planner : turn, at = name === "planner" ? live : file, original = stand(at);
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked], before = entries(), folder = path.dirname(to);
  fs.mkdirSync(folder, { recursive: true });
  fs.chmodSync(folder, 0o555);
  const look = () => { const { ino, mode } = fs.lstatSync(folder); return [ino, mode & 0o777]; }, there = look();
  let message = "";
  try {
    assert.throws(() => switchTo(on), (error: Error) => { ({ message } = error); return true; });
    assert.deepEqual(look(), there);
  } finally {
    fs.chmodSync(folder, 0o755);
  }
  assert.equal(message.replace(/-[0-9a-f-]{36}/, ""), `Cannot switch ${name}: EACCES: permission denied, ${name === "planner" ? "mkdir" : "open"} '${folder}/.packdeck-move'`);
  assert.deepEqual([stand(from), beside(to), entries()], [original, [], before]);
  switchTo(on);
  assert.deepEqual([stand(to), fs.existsSync(from)], [original, false]);
});

folderTest("a hidden copy of a subagent that cannot be removed again is named", { skip: windows ? "POSIX access bits to keep a folder from being emptied" : readsEverything }, (t) => {
  const { live, parked, turn } = setup(t);
  t.mock.method(fs, "writeSync", () => {
    fs.chmodSync(path.dirname(parked), 0o555);
    failWith("ENOSPC");
  });
  let message = "";
  try {
    assert.throws(() => turn(false), (error: Error) => { message = error.message; return true; });
  } finally {
    fs.chmodSync(path.dirname(parked), 0o755);
  }
  const [hidden, ...others] = beside(parked);
  assert.equal(message, `Cannot switch planner: ENOSPC: refused by the disk. Packdeck could not clean up its copy of planner. Check ${path.join(path.dirname(parked), hidden)}.`);
  assert.deepEqual([others, under(live)], [[], whole]);
});

// Intent: the ruling "refuse only moves Packdeck cannot verify", for a disk that does not tell files apart, on which Packdeck
// could never say which copy is its own.
for (const system of systems) folderTest(`a subagent${system} stays where it was when the other disk does not tell files apart, and nothing is made there`, (t) => {
  const { homes, live, parked, recorded, turn } = setupOn(t, system), original = stand(live);
  const { lstatSync } = fs;
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const info = lstatSync(file, options);
    if (options?.bigint && path.resolve(file).startsWith(homes.packdeck + path.sep)) (info as fs.BigIntStats).ino = 0n;
    return info;
  });
  assert.throws(() => turn(false), (error: Error) => { assert.equal(error.message, `Cannot switch planner: ${path.dirname(parked)} was moved, changed or replaced, or could not be checked`); return true; });
  assert.deepEqual([stand(live), under(path.join(homes.packdeck, "disabled")), recorded()], [original, [], []]);
});

// Intent: README.md, "with nothing lost", for a subagent cloned with Git, which makes its objects read-only, and for an empty
// folder that can be listed and not entered. Windows can refuse to change or remove such a file.
folderTest("a subagent with a read-only Git object and an empty folder that nobody may enter moves to another disk and back with nothing lost", (t) => {
  const { live, parked, recorded, turn } = setup(t);
  const object = path.join(live, ".git", "objects", "2f", "8b1c");
  fs.mkdirSync(path.dirname(object), { recursive: true });
  fs.writeFileSync(object, "blob 27");
  fs.mkdirSync(path.join(live, "drafts"));
  setTimes(live);
  fs.chmodSync(object, 0o444);
  fs.chmodSync(path.join(live, "drafts"), 0o400);
  const original = stand(live);
  turn(false);
  assert.deepEqual([stand(parked), fs.existsSync(live), recorded()], [original, false, ["planner"]]);
  turn(true);
  assert.deepEqual([stand(live), fs.existsSync(parked), recorded()], [original, false, []]);
});

// Intent: a folder that can be removed as it is, such as one another account shares, is not refused for its mode.
folderTest("a subagent moves to another disk when the mode of a folder in it cannot be changed and need not be", { skip: windows && "POSIX access bits to make a folder read-only" }, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  setModes(live, 0o755);
  fs.mkdirSync(path.join(live, "drafts"), { mode: 0o555 });
  const { chmodSync } = fs;
  t.mock.method(fs, "chmodSync", (file: string, mode: fs.Mode) => {
    if (file.startsWith(live)) throw Object.assign(new Error(`EPERM: operation not permitted, chmod '${file}'`), { code: "EPERM" });
    chmodSync(file, mode);
  });
  turn(false);
  assert.deepEqual([fs.existsSync(live), under(parked), recorded()], [false, whole, ["planner"]]);
});

// A subagent kept in one file, with a time unlike that of a copy.
function single(t: TestContext) {
  const { homes, live, turn: planner } = setup(t);
  const file = path.join(homes.claude, "agents", "reviewer.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, agentMd.replace("planner", "reviewer"));
  if (!windows) fs.chmodSync(file, 0o640);
  fs.utimesSync(file, new Date(2026, 2, 1), new Date(2026, 2, 1));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.claude)], registerWithCli: false });
  const { id } = engine.agents().find((agent) => agent.name === "reviewer")!;
  return { homes, live, file, planner, turn: (on: boolean) => engine.toggleAgent(id, on), entries: () => loadEntityQuarantine(homes.packdeck) };
}

// Intent: README.md, "Standalone files ... move to quarantine in ~/.packdeck/disabled with nothing lost": they share the copy.
// Some disks have no second names for a file. Where they do, a disk that has room for the file once has enough.
for (const hardLinks of windows ? [false] : [true, false]) test(`a subagent in a single file moves to another disk with${hardLinks ? "" : "out"} hard links and back with nothing lost, and never onto a file made there meanwhile`, (t) => {
  const { homes, file, turn, entries } = single(t);
  const original = stand(file);
  const { openSync, renameSync } = fs;
  let recordable = true, copies = 0;
  if (!hardLinks) t.mock.method(fs, "linkSync", () => failWith("EPERM"));
  t.mock.method(fs, "openSync", (at: string, flags: string, mode?: number) => {
    if (makesFile(flags) && isHidden(at)) copies += 1;
    return openSync(at, flags, mode);
  });
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!recordable && path.basename(to) === "entities.json") failWith("ENOSPC");
    renameSync(from, to);
  });
  turn(false);
  const [{ name, quarantinePath: place }] = entries();
  assert.deepEqual([fs.existsSync(file), name, stand(place), beside(place)], [false, "reviewer", original, [path.basename(place)]]);
  turn(true);
  assert.deepEqual([stand(file), beside(file), entries(), under(path.join(homes.packdeck, "disabled"))], [original, [path.basename(file)], [], []]);
  if (hardLinks) assert.equal(copies, 2);

  recordable = false;
  assert.throws(() => turn(false), (error: Error) => { assert.equal(error.message, `Cannot switch reviewer: ENOSPC: refused by the disk. Packdeck left its copy of reviewer at ${place}. Check it and move it away before you try again`); return true; });
  assert.deepEqual([stand(file), stand(place), beside(place)], [original, original, [path.basename(place)]]);
  fs.rmSync(place);

  recordable = true;
  afterLastLook(t, place, () => fs.writeFileSync(place, "Kept by hand"));
  assert.throws(() => turn(false), /Cannot switch reviewer: (EEXIST: .*reviewer\.md'|\S+reviewer\.md already exists)$/);
  assert.deepEqual([beside(place), fs.readFileSync(place, "utf8"), stand(file), entries()], [[path.basename(place)], "Kept by hand", original, []]);
});

// Intent: the ruling that a subagent in a single file keeps its time, and "leaves no partial copy behind, and a later try
// works": a file whose time cannot be set at its place is not a finished copy. Windows never writes a file at its place.
type Slip = (at: { place: string; set: () => void }) => void;
const slips: Record<string, { slip: Slip; theirs?: true; says: RegExp }> = {
  "is not kept": { slip: () => {}, says: /^Cannot switch reviewer: \S+reviewer\.md did not keep its time$/ },
  "cannot be set": { slip: () => failWith("EIO"), says: /^Cannot switch reviewer: EIO: refused by the disk$/ },
  "is set once someone put another file there": {
    slip: ({ place, set }) => { moveAway(place); fs.writeFileSync(place, "Kept by hand"); fs.utimesSync(place, 1, 1); set(); }, theirs: true,
    says: /^Cannot switch reviewer: \S+reviewer\.md did not keep its time\. Packdeck could not clean up its unfinished copy\. Check \S+reviewer\.md\.$/,
  },
};
if (!windows) for (const on of [false, true]) for (const [what, { slip, theirs, says }] of Object.entries(slips)) test(`a subagent in a single file switched ${on ? "back on" : "off"} on a disk without hard links stays where it was when its time ${what}, and a later try works`, (t) => {
  const { homes, file, turn, entries } = single(t);
  const original = stand(file);
  t.mock.method(fs, "linkSync", () => failWith("EPERM"));
  turn(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) turn(true);
  const [from, to] = on ? [parked, file] : [file, parked], before = entries();
  const { futimesSync } = fs;
  let over = false, hidden = true;
  t.mock.method(fs, "futimesSync", (handle: number, atime: fs.TimeLike, mtime: fs.TimeLike) => {
    const set = () => futimesSync(handle, atime, mtime);
    // The hidden copy is written first.
    if (over || hidden) { hidden = false; return set(); }
    over = true;
    slip({ place: to, set });
  });
  assert.throws(() => turn(on), (error: Error) => { assert.match(error.message, says); return true; });
  assert.deepEqual([over, stand(from), beside(to), entries()], [true, original, theirs ? ["reviewer.md", "reviewer.md-moved"] : [], before]);
  if (theirs) {
    assert.deepEqual([fs.readFileSync(to, "utf8"), fs.lstatSync(to).mtimeMs], ["Kept by hand", 1000]);
    for (const name of beside(to)) fs.rmSync(path.join(path.dirname(to), name));
  }
  turn(on);
  assert.deepEqual([stand(to), beside(to), fs.existsSync(from), entries().length], [original, ["reviewer.md"], false, on ? 0 : 1]);
});

// Intent: VISION.md, "A file or folder that someone edited by hand is left as it is and named, never overwritten or
// removed", also when it takes the place of the copy of a single file right after Packdeck made that copy or gave it its
// place, which it does out of reach of a stand-in on Windows, or just before the switch is recorded.
const replaced = /^Cannot switch reviewer: \S+reviewer\.md changed while Packdeck moved it\. Packdeck no longer finds its copy of reviewer at \S+reviewer\.md, and left what is there as it is$/;
const swaps = [
  // Windows moves no file that Packdeck has opened for itself alone.
  ...(windows ? [] : [{ when: "as soon as it is made", call: "openSync", says: leftHidden }, { when: "as soon as it is at its place", call: "linkSync", says: replaced }] as const),
  { when: "before the switch is recorded", call: undefined, says: replaced },
] as const;
for (const on of [false, true]) for (const { when, call, says } of swaps) test(`a file someone puts in place of the copy of a subagent in a single file switched ${on ? "back on" : "off"} ${when} is left as it is and named, and a later try works`, (t) => {
  const { homes, file, turn, entries } = single(t);
  const original = stand(file);
  turn(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) turn(true);
  const [from, to] = on ? [parked, file] : [file, parked], before = entries();
  let swapped = "", theirs: unknown;
  const swap = (place: string) => {
    if (swapped) return;
    swapped = place;
    moveAway(place);
    fs.writeFileSync(place, "Kept by hand");
    theirs = stand(place);
  };
  if (call) {
    const make = fs[call] as (...args: unknown[]) => unknown;
    t.mock.method(fs, call, (...args: unknown[]) => {
      const handle = make(...args);
      if (call !== "openSync") swap(path.resolve(String(args[1])));
      else if (makesFile(args[1])) swap(path.resolve(String(args[0])));
      return handle;
    });
  } else aroundRecord(t, homes.packdeck, () => swap(to), () => {});
  assert.throws(() => turn(on), (error: Error) => { assert.match(error.message, says); return true; });
  assert.equal(isHidden(swapped), says === leftHidden);
  assert.deepEqual([stand(swapped), beside(to), stand(from), entries()], [theirs, [swapped, `${swapped}-moved`].map((name) => path.basename(name)), original, before]);
  for (const name of beside(to)) fs.rmSync(path.join(path.dirname(to), name));
  turn(on);
  assert.deepEqual([stand(to), beside(to), fs.existsSync(from), entries().length], [original, ["reviewer.md"], false, on ? 0 : 1]);
});

// Intent: the same ruling, when somebody replaces the unfinished copy of a single file in the instant in which Packdeck takes it
// away, and that file cannot have its name back, since somebody has made another one there or the disk has no second names. So it
// is when they only change its mode, and then it gets its name back.
for (const on of [false, true]) for (const then of ["is replaced and its name taken again", "is replaced on a disk without hard links", "is made read-only"]) test(`the unfinished copy of a subagent in a single file switched ${on ? "back on" : "off"} stays and is named when it ${then} as Packdeck removes it, and a later try works`, (t) => {
  const { file, turn, entries } = single(t), original = stand(file);
  turn(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) turn(true);
  const [from, to] = on ? [parked, file] : [file, parked], before = entries(), { linkSync, renameSync, writeSync } = fs;
  // Outside Windows a disk without hard links gets the file a second time, at its place.
  const taken = then.endsWith("again"), second = then.endsWith("links") && !windows, kept = then.endsWith("only");
  let files = 0, name = "", aside = "", put: unknown;
  t.mock.method(fs, "writeSync", (...args: Parameters<typeof writeSync>) => ++files === (second ? 2 : 1) ? failWith("ENOSPC") : writeSync(...args));
  t.mock.method(fs, "renameSync", (at: string, place: string) => {
    if (files === (second ? 2 : 1) && !name && isHidden(place)) {
      [name, aside] = [at, place].map((file) => path.resolve(file));
      if (kept) fs.chmodSync(name, 0o444);
      else {
        renameSync(name, `${name}-moved`);
        fs.writeFileSync(name, "Kept by hand");
      }
      put = stand(name);
    }
    renameSync(at, place);
  });
  t.mock.method(fs, "linkSync", (at: string, place: string) => {
    if (then.endsWith("links")) failWith("EPERM");
    if (taken && path.resolve(place) === name) fs.writeFileSync(name, "Written later");
    linkSync(at, place);
  });
  assert.throws(() => turn(on), (error: Error) => { assert.equal(error.message, `Cannot switch reviewer: ENOSPC: refused by the disk. Packdeck could not clean up its ${second ? "unfinished copy" : "copy of reviewer"}. Check ${kept ? name : aside}.`); return true; });
  assert.deepEqual([stand(kept ? name : aside), stand(kept ? aside : name), stand(from), entries()], [put, taken ? [fs.lstatSync(name).mode, fs.lstatSync(name).mtimeMs, "Written later"] : "ENOENT", original, before]);
  for (const left of beside(to)) fs.rmSync(path.join(path.dirname(to), left));
  turn(on);
  assert.deepEqual([stand(to), beside(to), fs.existsSync(from), entries().length], [original, ["reviewer.md"], false, on ? 0 : 1]);
});

// Intent: the ruling that Packdeck protects replacements, for the mark that a file came from the web, which Windows takes only by
// the name of the file. Somebody tries to put another file there right before that. Windows gives no new name to a file that is
// open and shared with nobody, which Node asks for with this flag. Elsewhere a stand-in refuses it.
for (const on of [false, true]) test(`nobody can put a file in place of the copy of a subagent in a single file switched ${on ? "back on" : "off"} on Windows as it gets the mark that it came from the web`, (t) => {
  const { file, turn, entries } = single(t), mark = "[ZoneTransfer]\r\nZoneId=3\r\n", alone = new Map<number, string>(), refused: string[] = [];
  asOnWindows(t);
  if (windows) addStream(file, "Zone.Identifier");
  const original = stand(file);
  turn(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) turn(true);
  const [from, to] = on ? [parked, file] : [file, parked], { closeSync, openSync, readFileSync, renameSync, writeFileSync } = fs;
  if (!windows) {
    t.mock.method(fs, "openSync", (at: string, flags?: fs.OpenMode, mode?: fs.Mode) => {
      const handle = openSync(at, flags ?? "r", mode);
      if (Number(flags) & 0x10000000) alone.set(handle, path.resolve(at));
      return handle;
    });
    t.mock.method(fs, "closeSync", (handle: number) => { closeSync(handle); alone.delete(handle); });
    t.mock.method(fs, "renameSync", (at: string, place: string) => { if ([...alone.values()].includes(path.resolve(at))) failWith("EBUSY"); renameSync(at, place); });
    t.mock.method(fs, "readFileSync", (at: fs.PathOrFileDescriptor, options?: BufferEncoding) => at === `${from}:Zone.Identifier` ? Buffer.from(mark) : readFileSync(at, options));
  }
  t.mock.method(fs, "writeFileSync", (at: string, text: string | Buffer, options?: fs.WriteFileOptions) => {
    const [copy, stream] = path.basename(at).split(":");
    if (stream && !refused.length) {
      const place = path.resolve(path.dirname(at), copy);
      try {
        moveAway(place);
        writeFileSync(place, "Kept by hand");
      } catch (error) {
        refused.push((error as NodeJS.ErrnoException).code!);
      }
    }
    writeFileSync(at, text, options);
  });
  turn(on);
  assert.match(refused.join(), /^(EBUSY|EPERM|EACCES)$/);
  assert.deepEqual([stand(to), beside(to).filter((name) => !name.includes(":")), fs.existsSync(from), entries().length], [original, ["reviewer.md"], false, on ? 0 : 1]);
  if (windows) assert.equal(readFileSync(`${to}:Zone.Identifier`, "utf8"), "Kept by hand");
});

// Intent: the same ruling, on a disk without hard links that keeps a time in steps of 10 ms and rounds it down, as exFAT
// does. Node hands 0.120 s over as a little less, which is the step before, and hands a time it reads back over as another
// one: Node 22 does so with 0.123005 s, later ones with 0.123078 s. So touch sets the exact time first. On Windows a
// single file always takes its place by a rename.
if (!windows) for (const { fraction, step, kept } of [{ fraction: "123", step: 10, kept: 120 }, { fraction: "120", step: 10, kept: 120 }, { fraction: "123005", step: 0, kept: 123 }, { fraction: "123078", step: 0, kept: 123 }]) test(`a subagent in a single file written at 09:30:00.${fraction} moves to a disk ${step ? `that keeps times in steps of ${step} ms` : "without hard links"} and back with its time`, (t) => {
  const { homes, file, turn, entries } = single(t);
  const second = Date.UTC(2026, 2, 1, 9, 30), steps = BigInt(step) * 1_000_000n;
  execFileSync("touch", ["-d", `2026-03-01T09:30:00.${fraction}Z`, file]);
  const text = fs.readFileSync(file, "utf8");
  t.mock.method(fs, "linkSync", () => failWith("EPERM"));
  const { fstatSync, lstatSync, openSync } = fs, there = new Set<number>();
  const rounded = <Info extends fs.Stats | fs.BigIntStats | undefined>(info: Info, exact: () => fs.BigIntStats, options?: fs.StatSyncOptions) => {
    if (!info) return info;
    const time = exact().mtimeNs, mtimeNs = time - time % steps;
    return Object.assign(info, options?.bigint ? { mtimeNs } : { mtimeMs: Number(mtimeNs / 1_000_000n) });
  };
  if (step) {
    t.mock.method(fs, "openSync", (at: string, flags?: fs.OpenMode, mode?: fs.Mode) => {
      const handle = openSync(at, flags ?? "r", mode);
      there[path.resolve(at).startsWith(homes.packdeck) ? "add" : "delete"](handle);
      return handle;
    });
    t.mock.method(fs, "fstatSync", (handle: number, options?: fs.StatSyncOptions) => there.has(handle) ? rounded(fstatSync(handle, options), () => fstatSync(handle, { bigint: true }), options) : fstatSync(handle, options));
    t.mock.method(fs, "lstatSync", (at: string, options?: fs.StatSyncOptions) => path.resolve(at).startsWith(homes.packdeck) ? rounded(lstatSync(at, options), () => lstatSync(at, { bigint: true }), options) : lstatSync(at, options));
  }
  const found = (place: string) => [Math.round(fs.lstatSync(place).mtimeMs) - second, fs.readFileSync(place, "utf8")];
  turn(false);
  const [{ quarantinePath: parked }] = entries();
  assert.deepEqual([found(parked), fs.existsSync(file)], [[kept, text], false]);
  turn(true);
  assert.deepEqual([found(file), fs.existsSync(parked), entries()], [[kept, text], false, []]);
});
