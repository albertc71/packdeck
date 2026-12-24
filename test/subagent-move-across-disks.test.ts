// Intent: when Packdeck switches a subagent's folder off by moving it to ~/.packdeck on another disk and the copy cannot
// be made, the switch names the subagent and what was in the way, leaves no partial copy behind, and a later try works.
// The same holds for putting the folder back. Before, a copy that stopped part way stayed and every later try was refused.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { loadEntityQuarantine } from "../src/store.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { ignoresCase, onAnotherDisk } from "./two-disks.ts";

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

const setModes = (folder: string, mode: number) => {
  if (!windows) for (const file of fs.readdirSync(folder, { recursive: true }) as string[]) if (path.basename(file) === "archive") fs.chmodSync(path.join(folder, file), mode);
};

// The folder has another name than the subagent, so a message that only shows a path does not name the subagent.
function setup(t: TestContext, antigravity = ".gemini") {
  // Registered ahead of the removal of the scratch folder, which a read-only folder would stop.
  t.after(() => setModes(root, 0o755));
  const root = scratchFolder(t, "packdeck-disks-");
  const homes = { ...defaultHomes(root), gemini: path.join(root, antigravity, "config") };
  const live = path.join(homes.gemini, "agents", "release-notes");
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(live, file)), { recursive: true });
    fs.writeFileSync(path.join(live, file), text);
  }
  for (const [file, target] of Object.entries(links)) fs.symlinkSync(target, path.join(live, file));
  // A copy keeps a folder read-only, and nothing can be removed from one.
  setModes(live, 0o555);
  if (!windows) fs.chmodSync(live, 0o750);
  fs.mkdirSync(homes.packdeck);
  onAnotherDisk(t, homes.packdeck);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const { id } = engine.agents().find((agent) => agent.name === "planner")!;
  const parked = path.join(homes.packdeck, "disabled", "agents", "gemini", "agents", "release-notes");
  return { homes, live, parked, recorded: () => loadEntityQuarantine(homes.packdeck).map((entry) => entry.name), turn: (on: boolean) => engine.toggleAgent(id, on) };
}

const under = (folder: string) => fs.existsSync(folder) ? (fs.readdirSync(folder, { recursive: true }) as string[]).filter((file) => !fs.lstatSync(path.join(folder, file)).isDirectory()).map((file) => file.replaceAll("\\", "/")).sort() : [];

// All that stands at a place, with its modes and as much of its text as can be read.
const stand = (file: string): unknown => {
  try {
    const info = fs.lstatSync(file);
    const holds = info.isDirectory() ? fs.readdirSync(file).sort().map((name) => [name, stand(path.join(file, name))])
      : info.isSymbolicLink() ? fs.readlinkSync(file) : info.isFile() ? fs.readFileSync(file, "utf8") : "not a file";
    return [info.mode, holds];
  } catch (error) {
    return (error as NodeJS.ErrnoException).code;
  }
};

const beside = (place: string) => fs.existsSync(path.dirname(place)) ? fs.readdirSync(path.dirname(place)) : [];

// What keeps the folder at `from` from being copied to `to`: puts it there, and returns what the message must name and how
// to take it away.
type Obstacle = (from: string, to: string) => { named: string; clear: () => void };
const deny = (file: string): Obstacle => (from) => {
  const named = path.join(from, file);
  return { named, clear: denyRead(named) };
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
]) test(`whatever keeps a subagent from moving to another disk when it is switched ${way}, it is named, nothing of a copy stays and a later try works`, { skip: readsEverything }, (t) => {
  const { live, parked, recorded, turn } = setup(t, antigravity);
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
    for (const [step, place, other, names] of [[on, to, from, after], [!on, from, to, before]] as const) {
      turn(step);
      assert.deepEqual([under(place), under(other), recorded()], [whole, [], names], `switched ${step ? "on" : "off"} after ${first} and ${second}`);
      for (const [file, text] of Object.entries(files)) assert.equal(fs.readFileSync(path.join(place, file), "utf8"), text);
      for (const [file, target] of Object.entries(links)) assert.equal(fs.readlinkSync(path.join(place, file)), target);
      if (!windows) assert.deepEqual(["", "archive"].map((folder) => fs.statSync(path.join(place, folder)).mode & 0o777), [0o750, 0o555]);
    }
    tried += 1;
  }
  assert.equal(tried, Object.keys(obstacles).length ** 2);
});

// Intent: "leaves no partial copy behind", and VISION.md: "A switch that fails part way is undone, or its error names each
// copy that still holds the change" and "A file or folder that someone edited by hand is left as it is and named".
const addByHand = (folder: string) => {
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "notes.md"), "Kept by hand");
};
const fillDisk = () => { throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); };
type Meanwhile = (at: { live: string; parked: string; copy: string }) => void;
type Mishap = { what: string; copied?: Meanwhile; checked?: Meanwhile; placing?: Meanwhile; recording?: Meanwhile; recorded?: Meanwhile; left?: string[]; place?: Record<string, string[]>; says: RegExp };
const refuse = (code: string) => { throw Object.assign(new Error(`${code}: rename`), { code }); };
// Each of these but the first is passed over by the digest Packdeck saves.
const editsByHand: Record<string, (copy: string) => void> = {
  "put a file in its copy": (copy) => fs.writeFileSync(path.join(copy, "notes.md"), "Kept by hand"),
  "edited a file in the .git folder of its copy": (copy) => fs.appendFileSync(path.join(copy, ".git", "config"), "[user]\n\tname = Kept by hand\n"),
  "made an empty folder in its copy": (copy) => fs.mkdirSync(path.join(copy, "drafts")),
  ...(windows ? {} : { "pointed a link in its copy elsewhere": (copy: string) => { fs.rmSync(path.join(copy, "latest.md")); fs.symlinkSync("templates/major.md", path.join(copy, "latest.md")); } }),
};
const mishaps: Mishap[] = [
  { what: "loses a file on the way", copied: ({ copy }) => fs.rmSync(path.join(copy, "templates", "minor.md")), says: /^Cannot switch planner: its copy does not match .*release-notes, which is left as it was$/ },
  {
    what: "has its copy replaced by another with the same files",
    copied: ({ copy }) => { fs.renameSync(copy, `${copy}-moved`); fs.cpSync(`${copy}-moved`, copy, { recursive: true, verbatimSymlinks: true }); if (!windows) fs.chmodSync(copy, 0o711); },
    place: { copy: whole, "copy-moved": whole }, says: /packdeck-move-\S+ was moved or replaced.*could not clean up its copy of planner\. Check .*packdeck-move-[0-9a-f-]+\.$/,
  },
  { what: "finds a folder someone made in its place", copied: ({ parked }) => addByHand(parked), place: { "release-notes": ["notes.md"] }, says: /^Cannot switch planner: .*release-notes already exists$/ },
  { what: "finds an empty folder someone made in its place at the last moment", checked: ({ parked }) => fs.mkdirSync(parked), place: { "release-notes": [] }, says: /^Cannot switch planner: EEXIST: .*release-notes'$/ },
  { what: "cannot put its copy in place", placing: () => refuse("EIO"), says: /^Cannot switch planner: EIO: rename$/ },
  {
    what: "finds an empty folder someone made in place of the one it made, on a disk that renames nothing onto a folder",
    placing: ({ parked }) => { fs.renameSync(parked, `${parked}-moved`); fs.mkdirSync(parked); refuse("EPERM"); },
    place: { "release-notes": [], "release-notes-moved": [] }, says: /^Cannot switch planner: EPERM: rename$/,
  },
  { what: "cannot be recorded", recording: ({ parked }) => { assert.deepEqual(under(parked), whole); fillDisk(); }, says: /^Cannot switch planner: ENOSPC: no space left on device, write$/ },
  ...Object.entries(editsByHand).map(([what, edit]): Mishap => ({
    what: `cannot be recorded after someone ${what}`,
    recording: ({ parked }) => { edit(parked); fillDisk(); },
    place: { "release-notes": what.startsWith("put a file") ? [...whole, "notes.md"].sort() : whole }, says: /^Cannot switch planner: ENOSPC.*could not clean up its copy of planner\. Check .*release-notes\.$/,
  })),
  { what: "is recorded after someone replaced the folder", recorded: ({ live }) => { fs.renameSync(live, `${live}-moved`); addByHand(live); }, left: ["notes.md"], says: /^Cannot switch planner: .* changed while being quarantined/ },
];
for (let { what, copied, checked, placing, recording, recorded: afterwards, left = whole, place = {}, says } of mishaps) test(`a subagent whose move ${what} is not switched off, and only Packdeck's own copy is removed`, (t) => {
  const { homes, live, parked, recorded, turn } = setup(t);
  const { cpSync, lstatSync, renameSync } = fs;
  let copy = "";
  // What stays there by hand, as it was when it was put there.
  const held = () => Object.keys(place).map((name) => stand(path.join(path.dirname(parked), name.replace("copy", path.basename(copy)))));
  let byHand: unknown = [];
  const meanwhile = (hook?: Meanwhile) => {
    if (!hook) return;
    try { hook({ live, parked, copy }); } finally { byHand = held(); }
  };
  t.mock.method(fs, "cpSync", (from: string, to: string, options: fs.CopySyncOptions) => {
    cpSync(from, to, options);
    if (copy) return;
    copy = to;
    meanwhile(copied);
  });
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const found = lstatSync(file, options);
    if (copy && !found && file === parked) meanwhile(checked);
    return found;
  });
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    const record = to === path.join(homes.packdeck, "disabled", "entities.json");
    if (record) meanwhile(recording);
    if (from === copy && to === parked && placing) {
      const hook = placing;
      placing = undefined;
      meanwhile(hook);
    }
    renameSync(from, to);
    if (record) meanwhile(afterwards);
  });
  assert.throws(() => turn(false), (error: Error) => { assert.match(error.message, says); return true; });
  const there = Object.fromEntries(beside(parked).map((name) => [name.replace(path.basename(copy), "copy"), under(path.join(path.dirname(parked), name))]));
  assert.deepEqual([under(live), there, recorded(), held()], [left, place, [], byHand]);
});

test("a copy of a subagent that cannot be removed again is named", { skip: windows ? "POSIX access bits to keep a folder from being emptied" : readsEverything }, (t) => {
  const { homes, live, parked, turn } = setup(t);
  const { renameSync } = fs;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (to !== path.join(homes.packdeck, "disabled", "entities.json")) return renameSync(from, to);
    fs.chmodSync(path.dirname(parked), 0o555);
    fillDisk();
  });
  let message = "";
  try {
    assert.throws(() => turn(false), (error: Error) => { message = error.message; return true; });
  } finally {
    fs.chmodSync(path.dirname(parked), 0o755);
  }
  assert.match(message, /^Cannot switch planner: ENOSPC/);
  assert.ok(message.endsWith(`Packdeck could not clean up its copy of planner. Check ${parked}.`), message);
  assert.deepEqual([beside(parked), under(live)], [["release-notes"], whole]);
});

// Intent: a copy is removed only while it is surely the one Packdeck made.
test("a copy of a subagent on a disk that does not tell files apart is left and named", (t) => {
  const { live, parked, recorded, turn } = setup(t);
  const { lstatSync } = fs;
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const info = lstatSync(file, options);
    if (options?.bigint && file.startsWith(path.dirname(parked) + path.sep)) (info as fs.BigIntStats).ino = 0n;
    return info;
  });
  let message = "";
  assert.throws(() => turn(false), (error: Error) => { message = error.message; return true; });
  const [copy, ...others] = beside(parked);
  assert.ok(message.endsWith(`Packdeck could not clean up its copy of planner. Check ${path.join(path.dirname(parked), copy)}.`), message);
  assert.deepEqual([others, under(live), recorded()], [[], whole, []]);
});

// Intent: the switch works on Windows and on disks that, like it, rename nothing onto a folder.
test("a subagent moves to a disk that renames nothing onto a folder, and back", (t) => {
  const { live, parked, recorded, turn } = setup(t);
  const { renameSync } = fs;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (fs.lstatSync(to, { throwIfNoEntry: false })?.isDirectory()) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: "EPERM" });
    renameSync(from, to);
  });
  turn(false);
  assert.deepEqual([under(live), under(parked), recorded()], [[], whole, ["planner"]]);
  turn(true);
  assert.deepEqual([under(live), under(parked), recorded()], [whole, [], []]);
});

// Intent: a folder that can be removed as it is, such as one another account shares, is not refused for its mode.
test("a subagent moves to another disk when the mode of a folder in it cannot be changed and need not be", { skip: windows && "POSIX access bits to make a folder read-only" }, (t) => {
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

// Intent: README.md, "Standalone files ... move to quarantine in ~/.packdeck/disabled with nothing lost": they share the copy.
test("a subagent in a single file moves to another disk and back with nothing lost, and never onto a file made there meanwhile", (t) => {
  const { homes } = setup(t);
  const file = path.join(homes.claude, "agents", "reviewer.md");
  const text = agentMd.replace("planner", "reviewer");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.claude)], registerWithCli: false });
  const { id } = engine.agents().find((agent) => agent.name === "reviewer")!;
  // Both disks have room for one copy of it.
  const { copyFileSync, renameSync } = fs;
  let late = false, recordable = true;
  t.mock.method(fs, "copyFileSync", (from: string, to: string, mode?: number) => {
    if (beside(to).length) fillDisk();
    if (late) fs.writeFileSync(to, "Kept by hand");
    copyFileSync(from, to, mode);
  });
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!recordable && path.basename(to) === "entities.json") fillDisk();
    renameSync(from, to);
  });
  engine.toggleAgent(id, false);
  const [{ name, quarantinePath: place }] = loadEntityQuarantine(homes.packdeck);
  assert.deepEqual([fs.existsSync(file), name, fs.readFileSync(place, "utf8"), beside(place)], [false, "reviewer", text, [path.basename(place)]]);
  engine.toggleAgent(id, true);
  assert.deepEqual([fs.readFileSync(file, "utf8"), loadEntityQuarantine(homes.packdeck), under(path.join(homes.packdeck, "disabled"))], [text, [], []]);

  recordable = false;
  assert.throws(() => engine.toggleAgent(id, false), /Cannot switch reviewer: ENOSPC: no space left on device, write$/);
  assert.deepEqual([fs.readFileSync(file, "utf8"), beside(place)], [text, []]);

  // Someone makes the file as soon as Packdeck has seen the place free.
  recordable = late = true;
  assert.throws(() => engine.toggleAgent(id, false), /Cannot switch reviewer: EEXIST: .*reviewer\.md'$/);
  assert.deepEqual([beside(place), fs.readFileSync(place, "utf8"), fs.readFileSync(file, "utf8"), loadEntityQuarantine(homes.packdeck)], [[path.basename(place)], "Kept by hand", text, []]);
});
