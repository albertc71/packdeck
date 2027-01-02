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
import { cliCodeOf, loadEntityQuarantine, type CliErrorCode } from "../src/store.ts";
import { diskKind, giveName, makeFolders, removeEntries, WindowsEntryError } from "../src/windows-entries.ts";
import { denyRead } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { afterPowerShell, type Asked, asOn, asOnWindows, beside, clearBeside, CLOSED, dropHidden, exactly, failsAsItGoes, filesInCopy, forPowerShell, HIDDEN, ignoresCase, isAtRest, isCopy, isHidden, isInCopy, LAST_LOOKS, lookAlikes, makeHidden, makesFile, moveTest, onAnotherDisk, openAll, protectWindowsAccess, putAlike, reason, showsAnotherDisk, STAMP, stand, under, whenHidden, windowsAccess, withoutChangeTime } from "./two-disks.ts";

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

// Node undoes stand-ins in the order they were made, so of two for one call the first would stay for the next test.
const calls = Object.fromEntries(Object.entries(fs).filter(([name]) => name.endsWith("Sync")));
const restore = (t: TestContext) => { t.mock.reset(); Object.assign(fs, calls); };

const setModes = (folder: string, mode: number) => {
  if (!windows) for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) if (entry.name.startsWith("archive") && entry.isDirectory()) fs.chmodSync(path.join(entry.parentPath, entry.name), mode);
};

// The folder has another name than the subagent, so a message that only shows a path does not name the subagent.
function setup(t: TestContext, { antigravity = ".gemini", packdeck = (home: string) => home } = {}) {
  // Registered ahead of the removal of the scratch folder, which a read-only folder would stop.
  t.after(() => { restore(t); openAll(root); });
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

// Packdeck protects its copy on Windows in another way than on Linux, so what goes by that is tried in both.
const systems = windows ? [""] : ["", " on Windows"];
// Packdeck copies no folder with a link in it on Windows.
function onSystem(t: TestContext, system: string, live: string, kept?: (file: string) => string | undefined, going?: (file: string) => void): string[] {
  if (system !== " on Windows") return whole;
  setModes(live, 0o755);
  for (const link of Object.keys(links)) fs.unlinkSync(path.join(live, link));
  setTimes(live);
  asOnWindows(t, kept, going);
  return Object.keys(files).sort();
}
function setupOn(t: TestContext, system: string) {
  const all = setup(t);
  return { ...all, whole: onSystem(t, system, all.live) };
}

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
]) moveTest(`whatever keeps a subagent from moving to another disk when it is switched ${way}, it is named, nothing of a copy stays and a later try works`, (t) => {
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
const rewriteAlike = (file: string) => {
  const { atime, mtime, size } = fs.lstatSync(file);
  fs.writeFileSync(file, "x".repeat(size));
  fs.utimesSync(file, atime, mtime);
};
// Nobody gets into the closed folder without opening it, which the kernel reports. A test that does, by a path it knows, leaves
// Packdeck only the change time to tell of its edit, and where file times step, that can be the same as that of the last write.
const afterAStep = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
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

// Windows keeps the current folder and its parents in place. The first look after leaving it is the first chance to swap it.
function whenMovable(t: TestContext, run: () => void): void {
  if (!windows) return run();
  const held = process.cwd(), { lstatSync } = fs;
  let waiting = true;
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    if (waiting && process.cwd() !== held) {
      waiting = false;
      run();
    }
    return lstatSync(file, options);
  });
}

// Runs something once the hidden copy is finished: the mode of its folder is set last.
function afterCopy(t: TestContext, run: (hidden: string) => void): void {
  const { chmodSync } = fs;
  t.mock.method(fs, "chmodSync", (file: string, mode: fs.Mode) => {
    chmodSync(file, mode);
    const at = path.resolve(file);
    if (isCopy(at)) whenMovable(t, () => run(at));
  });
}

// Runs something once Packdeck has seen for the last time that the place of a finished folder is free.
function afterLastLook(t: TestContext, to: string, run: () => void): void {
  const { lstatSync } = fs;
  let copied = false;
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const info = lstatSync(file, options);
    if (file === to && !info && copied) run();
    copied = isCopy(file) || (copied && file !== to);
    return info;
  });
}

// Runs something as a finished folder takes its place. On Windows PowerShell does that, out of reach of a stand-in.
function whilePlacing(t: TestContext, to: string, run: () => void): void {
  if (windows) return afterLastLook(t, to, run);
  const { renameSync } = fs;
  t.mock.method(fs, "renameSync", (from: string, at: string) => {
    if (path.resolve(at) === to && isCopy(from)) run();
    renameSync(from, at);
  });
}

// What Packdeck says where its closed folder is not as it left that. It makes no other one there.
const refusesChanged = (run: () => void, name: string, closed: string) => assert.throws(run, (error: Error) => {
  assert.equal(reason(error.message), `Cannot switch ${name}: ${closed} is not as Packdeck left it. Check it and move it away before you try again`);
  return true;
});

// Intent: "leaves no partial copy behind", VISION.md: "A switch that fails part way is undone, or its error names each copy
// that still holds the change" and "A file or folder that someone edited by hand is left as it is and named", and the
// rulings on them: a finished folder takes its place in one step, and Packdeck leaves and names a copy that is there.
// hidden is Packdeck's unfinished copy, and shown what of it somebody finds beside its place who does not know its path.
type Meanwhile = (at: { from: string; to: string; hidden: string; shown: string }) => void;
type Mishap = {
  what: string;
  // When it happens: once what is hidden is made, the copy in it is finished, its last file has just been read or just been
  // looked at, it is about to take its place, the switch is about to be recorded or just was, or Packdeck has just read the
  // last file it compares.
  made?: Meanwhile; copied?: Meanwhile; checked?: Meanwhile; looked?: Meanwhile; placing?: Meanwhile; recording?: Meanwhile; recorded?: Meanwhile; compared?: Meanwhile;
  // What is found at the end: the original's files, everything beside the place, and of that what a person put there.
  left?: string[]; place?: Record<string, string[] | undefined>; byHand?: string[]; says: RegExp;
};
// The original is compared last, and Node lists a folder by name.
const lastRead = (from: string) => path.join(from, "templates", "minor.md");
const moveAway = (file: string) => fs.renameSync(file, `${file}-moved`);
const stays = "Packdeck left its copy of planner at \\S+release-notes\\. Check it and move it away before you try again$";
const gone = "Packdeck no longer finds its copy of planner at \\S+release-notes, and left what is there as it is$";
const refused = "Cannot switch planner: ENOSPC: refused by the disk\\. ";
const hiddenAt = "\\S+packdeck-move([-/\\\\][0-9a-f-]{36})?";
const leftIn = (inside = "") => `Packdeck could not clean up its copy of (planner|reviewer)\\. Check ${hiddenAt}${inside.replaceAll("/", "[\\\\/]").replaceAll(".", "\\.")}\\.$`;
const leftHidden = new RegExp(`^Cannot switch (planner|reviewer): ${hiddenAt} was moved, changed or replaced, or could not be checked\\. ${leftIn()}`);
const mismatch = "Cannot switch planner: its copy does not match \\S+release-notes, which is left as it was";
const mishaps: Mishap[] = [
  { what: "loses a file on the way", copied: ({ hidden }) => fs.rmSync(path.join(hidden, "templates", "minor.md")), place: { hidden: whole.filter((file) => file !== "templates/minor.md") }, byHand: ["hidden/templates"], says: new RegExp(`^${mismatch}\\. ${leftIn("/templates")}`) },
  { what: "has a file put in its hidden folder", copied: ({ hidden }) => fs.writeFileSync(path.join(hidden, "notes.md"), "Kept by hand"), place: { hidden: [...whole, "notes.md"].sort() }, byHand: ["hidden/notes.md"], says: new RegExp(`^${mismatch}\\. ${leftIn("/notes.md")}`) },
  // agent.md would be among the last to go, so a removal that starts before Packdeck notices the change shows.
  { what: "has a file in its hidden folder rewritten with its length and time", copied: ({ hidden }) => { afterAStep(); rewriteAlike(path.join(hidden, "agent.md")); }, place: { hidden: whole }, byHand: ["hidden/agent.md"], says: new RegExp(`^${mismatch}\\. ${leftIn("/agent.md")}`) },
  { what: "has a file in its hidden folder moved within it", copied: ({ hidden }) => fs.renameSync(path.join(hidden, "agent.md"), path.join(hidden, "references", "agent.md")), place: { hidden: whole.map((file) => file === "agent.md" ? "references/agent.md" : file).sort() }, byHand: ["hidden/references/agent.md"], says: new RegExp(`^${mismatch}\\. ${leftIn("/references(/agent.md)?")}`) },
  { what: "has a file in its hidden folder edited", copied: ({ hidden }) => fs.appendFileSync(path.join(hidden, "templates", "minor.md"), "\nKept by hand\n"), place: { hidden: whole }, byHand: ["hidden/templates/minor.md"], says: new RegExp(`^${mismatch}\\. ${leftIn("/templates/minor.md")}`) },
  { what: "has a file in its hidden folder edited where the scan does not look", copied: ({ hidden }) => fs.appendFileSync(path.join(hidden, ".git", "config"), "\nKept by hand\n"), place: { hidden: whole }, byHand: ["hidden/.git/config"], says: new RegExp(`^Cannot switch planner: \\S+config was moved, changed or replaced, or could not be checked\\. ${leftIn("/.git/config")}`) },
  ...(["made", "copied", "checked", "looked"] as const).flatMap((when) => Object.entries({
    "one that looks like it": (shown: string) => putAlike(`${shown}-moved`, shown),
    "another with a file": addByHand,
    "a link": (shown: string) => fs.symlinkSync(`${shown}-moved`, shown, "junction"),
  }).map(([what, put]) => ({
    what: `has what is hidden replaced by ${what} once it is ${when}${when === "looked" ? " at" : ""}`, [when]: ({ shown }: Parameters<Meanwhile>[0]) => { moveAway(shown); put(shown); },
    place: { shown: undefined, "shown-moved": undefined }, byHand: ["shown"],
    // Windows exposes the copy itself. A replacement with different files fails the digest, or the reread of the last file.
    says: windows && when === "copied" && what !== "a link" ? new RegExp(`^${mismatch}\\. ${leftIn()}`)
      : windows && when === "looked" && what === "another with a file" ? new RegExp(`^Cannot switch planner: ENOENT: .*${hiddenAt}[/\\\\]templates[/\\\\]minor\\.md'\\. ${leftIn()}`)
      : leftHidden,
  }))),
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
  moveTest(`a subagent whose move ${on ? "back on" : "off"} ${what} stays where it was, nothing at the place is replaced or removed, and a later try works`, (t) => {
    const { homes, live, parked, recorded, turn } = setup(t);
    if (on) turn(false);
    const [from, to] = on ? [parked, live] : [live, parked];
    const original = stand(from), before = recorded();
    const { readFileSync } = fs;
    let shown = "", hidden = "", handled = false, saved = false, over = false, read = false;
    const at = (name: string) => name.startsWith("shown") ? name.replace("shown", shown) : name.startsWith("hidden") ? name.replace("hidden", hidden) : path.join(path.dirname(to), name);
    const standing = () => byHand.map((name) => stand(at(name)));
    let put: unknown;
    const meanwhile = (hook?: Meanwhile) => {
      if (!hook || handled || over) return;
      handled = true;
      try { hook({ from, to, hidden, shown }); } finally { put = standing(); }
    };
    whenHidden(t, to, (file) => { if (handled || over) return; shown = file; if (made) meanwhile(made); });
    afterCopy(t, (file) => { if (handled || over) return; hidden = file; meanwhile(copied); });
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
    assert.throws(() => turn(on), (error: Error) => { assert.match(reason(error.message), says); return true; });
    assert.ok(handled);
    const names = Object.keys(place).map((name) => path.relative(path.dirname(to), name.startsWith("hidden") ? shown : at(name)));
    assert.deepEqual([under(from), beside(to), Object.entries(place).map(([name, files]) => files && under(at(name))), recorded(), standing()], [left, names, Object.values(place), before, put ?? []]);

    over = true;
    if (left !== whole) return;
    assert.deepEqual(stand(from), original);
    // Tampering inside Linux's closed folder spoils its stamp so later tries refuse it until moved away.
    if (process.platform === "linux" && place.hidden) {
      assert.equal(isAtRest(shown), false);
      refusesChanged(() => turn(on), "planner", shown);
      assert.deepEqual([stand(from), beside(to), recorded(), standing()], [original, names, before, put ?? []]);
    }
    clearBeside(to);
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
for (const on of [false, true]) for (const system of systems) moveTest(`nothing someone puts in the way of a subagent switched ${on ? "back on" : "off"}${system} at the last instant is replaced, and an empty folder there costs nothing`, (t) => {
  const { live, parked, recorded, turn } = setupOn(t, system);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded();
  let put: (() => void) | undefined;
  afterLastLook(t, to, () => { const hand = put; put = undefined; hand?.(); });
  const refused = (what: string, make: () => void, look: () => unknown) => {
    let theirs: unknown;
    put = () => { make(); theirs = look(); };
    assert.throws(() => turn(on), (error: Error) => { assert.equal(reason(error.message), `Cannot switch planner: ${to} already exists`, what); return true; });
    assert.ok(theirs, what);
    assert.deepEqual([look(), stand(from), beside(to), recorded()], [theirs, original, [path.basename(to)], before], what);
    fs.rmSync(to, { recursive: true });
  };
  for (const [what, make] of Object.entries(inTheWay)) refused(what, () => make(to), () => stand(to));
  const theirs = () => [fs.lstatSync(to, { bigint: true }).ino, stand(to)];
  let empty: unknown;
  // Only Windows keeps an empty folder, so there the subagent stays where it was until that folder is gone.
  if (process.platform === "win32") refused("an empty folder", () => fs.mkdirSync(to), theirs);
  else put = () => { fs.mkdirSync(to); empty = theirs(); };
  turn(on);
  assert.equal(Boolean(empty), process.platform !== "win32");
  assert.deepEqual([stand(to), beside(to), under(from), recorded()], [original, [path.basename(to)], [], on ? [] : ["planner"]]);
});

// Intent: VISION.md, "A file or folder that someone edited by hand is left as it is and named, never overwritten or
// removed", for a link somebody puts in the hidden copy and for what it leads to. Only Windows shows anybody what is in that
// copy. The link takes the place of a folder in it as soon as the folders are made, or right after the named call on the named
// entry.
const linkMoments = [
  { when: "as soon as its folders are made", inside: "templates", after: undefined, entry: "" },
  { when: "before that folder gets its next entry", inside: ".git", after: "closeSync", entry: ".git/config" },
  { when: "before the copy gets its next entry", inside: "", after: "chmodSync", entry: "archive" },
  { when: "before that folder gets its time", inside: "templates", after: "closeSync", entry: "templates/minor.md" },
  { when: windows ? "after Windows blocks a swap before that folder gets its mode" : "before that folder gets its mode", inside: "templates", after: "lutimesSync", entry: "templates" },
  { when: "once the copy is finished", inside: "templates", after: "chmodSync", entry: "" },
] as const;
for (const on of [false, true]) for (const { when, inside, after, entry } of linkMoments) moveTest(`a link put in the copy of a subagent switched ${on ? "back on" : "off"} on Windows ${when} stays and is named, nothing changes where it leads, and a later try works`, (t) => {
  const { homes, live, parked, recorded, turn, whole } = setupOn(t, " on Windows");
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded(), theirs = path.join(path.dirname(homes.packdeck), "Notes");
  addByHand(theirs);
  // The same names as in the copy, which are no reason to say that the other disk ignores case.
  for (const name of new Set(whole.map((file) => file.split("/")[0]))) fs.mkdirSync(path.join(theirs, name));
  if (!windows) fs.chmodSync(theirs, 0o700);
  fs.utimesSync(theirs, new Date(2025, 5, 1), new Date(2025, 5, 1));
  const kept = stand(theirs), { openSync } = fs, opened = new Map<unknown, string>();
  let copy = "", place = "", put: unknown;
  const link = () => {
    place = path.join(copy, inside);
    moveAway(place);
    fs.symlinkSync(theirs, place, "junction");
    put = stand(place);
  };
  whenHidden(t, to, (made) => { if (place) return; copy = made; if (!after) link(); });
  t.mock.method(fs, "openSync", (file: string, flags: string, mode?: number) => { const handle = openSync(file, flags, mode); opened.set(handle, path.resolve(file)); return handle; });
  if (after) {
    const call = fs[after] as (...args: unknown[]) => unknown;
    t.mock.method(fs, after, (...args: unknown[]) => {
      const result = call(...args), at = path.resolve(opened.get(args[0]) ?? String(args[0]));
      if (copy && !place && at === path.join(copy, entry)) {
        if (entry && after !== "closeSync") {
          if (windows) assert.throws(() => moveAway(path.join(copy, inside)), /^Error: (EBUSY|EPERM|EACCES)/);
          whenMovable(t, link);
        } else link();
      }
      return result;
    });
  }
  // After the last file, the digest is the first check that can notice the link.
  const cause = after && entry && after !== "lutimesSync" || !after ? "Cannot switch planner: \\S+(\\.git|templates|minor\\.md|packdeck-move-[0-9a-f-]+) was moved, changed or replaced, or could not be checked" : mismatch;
  assert.throws(() => turn(on), (error: Error) => { assert.match(reason(error.message), new RegExp(`^${cause}\\. ${leftIn(inside && `/${inside}`)}`)); return true; });
  assert.deepEqual([stand(place), stand(theirs), stand(from), beside(to).filter((name) => !name.endsWith("-moved")), recorded()], [put, kept, original, [path.basename(copy)], before]);
  turn(on);
  assert.deepEqual([stand(to), stand(place), stand(theirs), under(from), recorded()], [original, put, kept, [], on ? [] : ["planner"]]);
});

// Intent: VISION.md, "A file or folder that someone edited by hand is left as it is and named, never overwritten or
// removed", while Packdeck is taking its own unfinished copy away. Bounded check of it on the real engine: before every step
// of that on Linux, and before Packdeck looks at the closed folder for the last time, somebody puts something in place of the closed
// folder, which is all they can find, or in it, or gives it another mode, for an instant or to put something in the folder it holds.
const moveAside = (place: string, put: () => void) => { moveAway(place); put(); return place; };
const inClosed: Record<string, (closed: string, next: string) => string> = {
  "a folder that looks like it": (closed) => moveAside(closed, () => putAlike(`${closed}-moved`, closed)),
  "an empty folder": (closed) => moveAside(closed, () => fs.mkdirSync(closed)),
  "a file": (closed) => moveAside(closed, () => fs.writeFileSync(closed, "Kept by hand")),
  "a file in it": (closed) => { const file = path.join(closed, "notes.md"); fs.writeFileSync(file, "Kept by hand"); return file; },
  // Once nothing of the copy is left, these two only open the folder.
  "a file in the copy in it": (closed) => {
    fs.chmodSync(closed, 0o700);
    const [name] = fs.readdirSync(closed).filter((name) => name !== STAMP), copy = path.join(closed, name ?? "");
    if (!name) return closed;
    fs.chmodSync(copy, 0o700);
    fs.writeFileSync(path.join(copy, "notes.md"), "Kept by hand");
    return path.join(copy, "notes.md");
  },
  "another mode on it": (closed) => { fs.chmodSync(closed, 0o750); return closed; },
  "a look into it": (closed) => { fs.chmodSync(closed, 0o700); fs.chmodSync(closed, CLOSED); return closed; },
  "another text in a file that goes later": (closed, next) => {
    fs.chmodSync(closed, 0o700);
    const file = (fs.readdirSync(closed, { recursive: true }) as string[]).map((name) => path.join(closed, name)).find((name) => ![STAMP, path.basename(next)].includes(path.basename(name)) && fs.lstatSync(name).isFile());
    if (!file) return closed;
    rewriteAlike(file);
    return file;
  },
};
if (process.platform === "linux") for (const on of [false, true]) for (const name of ["planner", "reviewer"]) moveTest(`what somebody adds or changes while Packdeck removes the copy of ${name === "planner" ? "a subagent" : "a subagent in a single file"} switched ${on ? "back on" : "off"} stays and is named`, (t) => {
  const { live, file, planner, turn, entries } = single(t), folder = name === "planner", switchTo = folder ? planner : turn, at = folder ? live : file;
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked], original = stand(from), before = entries();
  let step = -1, awaited = -1, closed = "", hand = (_next: string) => {}, failing = true;
  const count = (next: string) => { if (step >= 0 && step++ === awaited) hand(next); };
  whenHidden(t, to, (made) => { closed = made; });
  const { fchmodSync } = fs, all = folder ? Object.keys(files).length : 1;
  let left = 0;
  t.mock.method(fs, "fchmodSync", (handle: number, mode: fs.Mode) => { fchmodSync(handle, mode); if (failing && ++left === all) { step = 0; failWith("ENOSPC"); } });
  for (const call of ["chmodSync", "rmdirSync", "unlinkSync"] as const) {
    const run = fs[call] as (...args: unknown[]) => void;
    t.mock.method(fs, call, (...args: unknown[]) => {
      const at = path.resolve(String(args[0]));
      if (at.startsWith(closed + path.sep)) count(at);
      run(...args);
      // The copy itself goes last, and only a look at the closed folder follows.
      if (call !== "chmodSync" && path.dirname(at) === closed) count(at);
    });
  }
  const failed = (label: string) => {
    let message = "";
    [step, left] = [-1, 0];
    assert.throws(() => switchTo(on), (error: Error) => { message = error.message; return true; }, label);
    return message;
  };
  const named = `Cannot switch ${name}: ENOSPC: refused by the disk`, emptied = `${named}. Packdeck left its hidden folder at ${path.join(path.dirname(to), HIDDEN)}`;
  assert.equal(failed("again"), named);
  clearBeside(to);
  assert.equal(failed("alone"), emptied);
  clearBeside(to);
  const steps = step;
  // The entries of the copy that were made by then, the mode of the one read-only folder and the last look at the closed folder.
  assert.ok(steps >= (folder ? Object.keys(files).length + 5 : 1) + 1, `${steps} steps`);
  for (awaited = 0; awaited < steps; awaited += 1) for (const [what, put] of Object.entries(inClosed)) {
    if (!folder && what === "a file in the copy in it") continue;
    let theirs = "", put_: unknown;
    hand = (next) => { theirs = put(closed, next); put_ = theirs === closed && !fs.existsSync(`${closed}-moved`) ? fs.lstatSync(closed).mode : exactly(theirs); };
    const label = `${what} before step ${awaited} of ${steps}`, message = failed(label);
    // Packdeck knows what it put in the folder by names that nobody else can find out, so a file that somebody adds there is in
    // nobody's way.
    if (what === "a file in it") assert.equal(message, emptied, label);
    else assert.ok(theirs && message.startsWith(`${named}. Packdeck could not clean up its copy of ${name}. Check ${closed}`), `${label}: ${message}`);
    if (typeof put_ === "number") assert.equal(fs.lstatSync(closed).mode, put_, label);
    else assert.deepEqual(exactly(theirs), put_, label);
    assert.deepEqual([stand(from), entries()], [original, before], label);
    clearBeside(to);
  }
  [failing, awaited] = [false, -1];
  switchTo(on);
  assert.deepEqual([stand(to), beside(to), fs.existsSync(from), entries().length], [original, [path.basename(to)], false, on ? 0 : 1]);
});

// Intent: the same, when somebody opens the closed folder while Packdeck writes in it: from then on they could put something in
// the copy that Packdeck would take for its own. That goes for an instant too, between two looks of Packdeck, and the folder keeps
// the mode they gave it.
if (process.platform === "linux") for (const on of [false, true]) for (const { how, modes } of [{ how: "opens", modes: [0o700] }, { how: "opens for an instant", modes: [0o700, CLOSED] }, { how: "gives another mode", modes: [0o750] }]) for (const name of ["planner", "reviewer"]) moveTest(`a closed folder that somebody ${how} as Packdeck makes the copy of ${name === "planner" ? "a subagent" : "a subagent in a single file"} switched ${on ? "back on" : "off"} stays and is named, and a later try works once it is out of the way`, (t) => {
  const { live, file, planner, turn, entries } = single(t), folder = name === "planner", switchTo = folder ? planner : turn, at = folder ? live : file;
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked], original = stand(from), before = entries();
  let opened = "", within: string[] = [];
  const make = folder ? "mkdirSync" : "openSync", run = fs[make] as (...args: unknown[]) => unknown;
  t.mock.method(fs, make, (...args: unknown[]) => {
    if (opened || !isCopy(String(args[0]))) return run(...args);
    opened = path.dirname(path.resolve(String(args[0])));
    const made = run(...args);
    for (const mode of modes) {
      fs.chmodSync(opened, mode);
      if (mode & 0o400) within = fs.readdirSync(opened);
    }
    return made;
  });
  assert.throws(() => switchTo(on), (error: Error) => {
    assert.equal(reason(error.message), `Cannot switch ${name}: ${opened} was moved, changed or replaced, or could not be checked. Packdeck could not clean up its copy of ${name}. Check ${opened}.`);
    return true;
  });
  assert.deepEqual([fs.lstatSync(opened).mode & 0o7777, within.length], [modes.at(-1), 2]);
  const theirs = exactly(opened);
  refusesChanged(() => switchTo(on), name, opened);
  assert.deepEqual([exactly(opened), beside(to), stand(from), entries()], [theirs, [HIDDEN], original, before]);
  moveAway(opened);
  switchTo(on);
  fs.chmodSync(`${opened}-moved`, 0o700);
  assert.deepEqual([stand(to), fs.existsSync(from), fs.readdirSync(`${opened}-moved`)], [original, false, within]);
});

// Intent: the same, on Windows, where Packdeck looks at each entry of the copy and then has PowerShell look again and remove them.
// Bounded check of it on the real engine: right before that, somebody adds a file to a folder, puts an empty one in its place,
// rewrites a file with its length and time, or adds a stream or the mark of a file from the web to it. An undo of a file that has
// that mark by itself is among them.
const inShown: Record<string, { folders?: true; put: (entry: string) => string | void }> = {
  "a file in": { folders: true, put: (folder) => { const file = path.join(folder, "notes.md"); fs.writeFileSync(file, "Kept by hand"); return file; } },
  "an empty folder in place of": { folders: true, put: (folder) => { moveAway(folder); fs.mkdirSync(folder); } },
  "another text with its length and time in": { put: (file) => rewriteAlike(file) },
  "a stream of": { put: (file) => { addStream(file, "notes"); return `${file}:notes`; } },
  "the mark of a file from the web on": { put: (file) => { addStream(file, "Zone.Identifier"); return `${file}:Zone.Identifier`; } },
};
for (const on of [false, true]) for (const back of windows ? [""] : ["", " and sets the time of its last change back"]) for (const name of ["planner", "reviewer"]) moveTest(`what somebody adds or changes right before Packdeck removes the copy of ${name === "planner" ? "a subagent" : "a subagent in a single file"} switched ${on ? "back on" : "off"} on Windows${back} stays and is named`, (t) => {
  const { homes, live, file, planner, turn, entries } = single(t), folder = name === "planner", switchTo = folder ? planner : turn, at = folder ? live : file;
  if (back) withoutChangeTime(t, on ? path.dirname(at) : homes.packdeck);
  onSystem(t, " on Windows", live);
  if (!folder) addStream(file, "Zone.Identifier");
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked], original = stand(from), before = entries();
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const { fchmodSync } = fs, all = folder ? Object.keys(files).length : 1;
  let left = 0, failing = true, hand: ((copy: string) => void) | undefined;
  t.mock.method(fs, "fchmodSync", (handle: number, mode: fs.Mode) => { fchmodSync(handle, mode); if (failing && ++left === all) failWith("ENOSPC"); });
  forPowerShell(t, ({ what, rows }) => { if (what === "remove") hand?.(rows[0][0]); return undefined; });
  assert.throws(() => switchTo(on), (error: Error) => { assert.equal(reason(error.message), `Cannot switch ${name}: ENOSPC: refused by the disk`); return true; });
  assert.deepEqual(beside(to), []);
  const folders = folder ? ["", ".git", ".git/hooks", "archive", "references", "templates"] : [], each = folder ? Object.keys(files) : [""];
  let tried = 0;
  for (const [what, { folders: ofFolders, put }] of Object.entries(inShown)) for (const entry of ofFolders ? folders : each) {
    // The file has its own mark by then.
    if (!folder && what.startsWith("the mark")) continue;
    const label = `${what} ${entry || "the copy"}`;
    let theirs = "", put_: unknown, message = "", copy = "";
    hand = (hidden) => { copy = hidden; const place = path.join(hidden, entry); theirs = put(place) || place; put_ = stand(theirs); };
    left = 0;
    assert.throws(() => switchTo(on), (error: Error) => { message = reason(error.message); return true; }, label);
    // Another folder in place of one shows first in the folder it is in.
    const named = what.startsWith("an empty") && entry.includes("/") ? path.dirname(entry) : entry;
    assert.equal(message, `Cannot switch ${name}: ENOSPC: refused by the disk. Packdeck could not clean up its copy of ${name}. Check ${path.join(copy, named)}.`, label);
    assert.deepEqual([stand(theirs), stand(from), entries()], [put_, original, before], label);
    tried += 1;
    fs.rmSync(path.dirname(to), { recursive: true });
    fs.mkdirSync(path.dirname(to));
  }
  assert.equal(tried, folder ? 2 * 6 + 3 * 6 : 2);
  [failing, hand] = [false, undefined];
  switchTo(on);
  assert.deepEqual([stand(to), beside(to), fs.existsSync(from), entries().length], [original, [path.basename(to)], false, on ? 0 : 1]);
});

// Intent: the same, for a stream somebody gives an entry as it is about to go, once Packdeck has looked at all of them: then, and when
// Windows does not tell the streams again or let the entry go, the entry stays with those it has. It is the first or the last to
// go, or a file from the web by itself.
for (const on of [false, true]) for (const how of Object.keys(LAST_LOOKS) as (keyof typeof LAST_LOOKS)[]) for (const { name, which } of [{ name: "planner", which: "first" }, { name: "planner", which: "last" }, { name: "reviewer", which: "only" }]) moveTest(`the ${which} entry of the copy of ${name} switched ${on ? "back on" : "off"} on Windows stays and is named when ${LAST_LOOKS[how]} as Packdeck removes it`, (t) => {
  const { live, file, planner, turn, entries } = single(t), folder = name === "planner", switchTo = folder ? planner : turn, at = folder ? live : file;
  let going: ((file: string) => void) | undefined;
  onSystem(t, " on Windows", live, undefined, (entry) => going?.(entry));
  if (!folder) addStream(file, "Zone.Identifier");
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked], original = stand(from), before = entries(), { fchmodSync } = fs;
  let left = folder ? Object.keys(files).length : 1, awaited = "", put: unknown, accessBefore = "";
  t.mock.method(fs, "fchmodSync", (handle: number, mode: fs.Mode) => { fchmodSync(handle, mode); if (--left === 0) failWith("ENOSPC"); });
  const row = (rows: string[][]) => which === "first" ? rows.length - 1 : 0;
  // Removing the owned children changes the last folder's time and contents, not its identity or mode.
  const kept = () => {
    if (which !== "last") return stand(awaited);
    const { dev, ino, birthtimeNs, mode } = fs.lstatSync(awaited, { bigint: true });
    return [dev, ino, birthtimeNs, mode];
  };
  forPowerShell(t, ({ what, rows }) => {
    if (what === "remove") awaited = rows[row(rows)][0];
    if (what === "remove" && windows) { put = kept(); accessBefore = windowsAccess(awaited); }
    return undefined;
  });
  if (windows) failsAsItGoes(t, row, how);
  else going = (entry) => {
    if (entry !== awaited) return;
    if (how === "others") addStream(entry, "notes");
    put = kept();
    if (how !== "others") failWith("refused by Windows");
  };
  assert.throws(() => switchTo(on), (error: Error) => {
    assert.equal(error.message, `Cannot switch ${name}: ENOSPC: refused by the disk. Packdeck could not clean up its copy of ${name}. Check ${awaited}.`);
    return true;
  });
  assert.ok(put);
  assert.deepEqual([kept(), stand(from), entries()], [put, original, before]);
  if (which === "last") assert.deepEqual(fs.readdirSync(awaited), []);
  if (windows) assert.equal(windowsAccess(awaited), accessBefore);
  if (!folder) assert.equal(fs.readFileSync(`${awaited}:Zone.Identifier`, "utf8"), "Kept by hand");
  if (!windows && how === "others") assert.equal(fs.readFileSync(`${awaited}:notes`, "utf8"), "Kept by hand");
});

// Intent: the same, for end-to-end refusal when a second hard link appears on a copy file on Windows before removal:
// Packdeck leaves both names with their access list intact and names the file; the direct removeEntries test below
// exercises Discard's byte-40 link-count check.
for (const on of [false, true]) for (const name of ["planner", "reviewer"]) moveTest(`a file of the copy of ${name} switched ${on ? "back on" : "off"} on Windows stays and is named when it gets a second hard link as Packdeck removes it`, (t) => {
  const { live, file, planner, turn, entries } = single(t), folder = name === "planner", switchTo = folder ? planner : turn, at = folder ? live : file;
  let going: ((entry: string) => void) | undefined;
  onSystem(t, " on Windows", live, undefined, (entry) => going?.(entry));
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked], original = stand(from), before = entries(), { fchmodSync } = fs;
  const second = path.join(path.dirname(to), "second-link.md");
  let left = folder ? Object.keys(files).length : 1, awaited = "", put: unknown, accessBefore = "";
  t.mock.method(fs, "fchmodSync", (handle: number, mode: fs.Mode) => { fchmodSync(handle, mode); if (--left === 0) failWith("ENOSPC"); });
  forPowerShell(t, ({ what, rows }) => {
    if (what === "remove") {
      awaited = rows[rows.length - 1][0];
      if (windows) {
        fs.linkSync(awaited, second);
        put = stand(awaited);
        accessBefore = windowsAccess(awaited);
      }
    }
    return undefined;
  });
  if (!windows) going = (entry) => {
    if (entry !== awaited) return;
    fs.linkSync(entry, second);
    put = stand(entry);
  };
  assert.throws(() => switchTo(on), (error: Error) => {
    assert.equal(error.message, `Cannot switch ${name}: ENOSPC: refused by the disk. Packdeck could not clean up its copy of ${name}. Check ${awaited}.`);
    return true;
  });
  assert.ok(put);
  assert.deepEqual([stand(awaited), stand(second), stand(from), entries()], [put, put, original, before]);
  if (windows) assert.deepEqual([windowsAccess(awaited), windowsAccess(second)], [accessBefore, accessBefore]);
});

// Intent: the ruling that Packdeck does nothing to an entry of somebody else, and "The identifier ... and the volume serial number
// uniquely identify a file on a single computer" in Microsoft's description of BY_HANDLE_FILE_INFORMATION: whatever Packdeck has
// PowerShell look at, make, name or remove on Windows goes by both numbers of the entry.
for (const name of ["planner", "reviewer"]) moveTest(`Packdeck tells the entries of the copy of ${name === "planner" ? "a subagent" : "a subagent in a single file"} from those of another volume on Windows`, (t) => {
  const { live, file, planner, turn, entries } = single(t), folder = name === "planner", switchTo = folder ? planner : turn;
  onSystem(t, " on Windows", live);
  const original = stand(folder ? live : file), asked: string[] = [], wrong: unknown[] = [], { fchmodSync } = fs;
  forPowerShell(t, ({ what, rows }) => {
    if (what === "extras") return undefined;
    if (what !== "disk") asked.push(what);
    for (const [entry, which] of what === "make" ? rows.slice(0, 1) : rows) {
      const { dev, ino } = fs.lstatSync(entry, { bigint: true });
      if (which !== `${dev}:${ino}`) wrong.push([what, entry, which]);
    }
    return undefined;
  });
  let left = folder ? Object.keys(files).length : 1;
  t.mock.method(fs, "fchmodSync", (handle: number, mode: fs.Mode) => { fchmodSync(handle, mode); if (--left === 0) failWith("ENOSPC"); });
  assert.throws(() => switchTo(false));
  switchTo(false);
  assert.deepEqual([wrong, asked, entries().length], [[], [...(folder ? ["make"] : []), "remove", ...(folder ? ["make"] : []), "name"], 1]);
  switchTo(true);
  assert.deepEqual(stand(folder ? live : file), original);
});
if (windows) for (const step of ["ask about", "make", "name", "remove"] as const) test(`Windows does not ${step} anything by the number of an entry on another volume`, (t) => {
  const root = scratchFolder(t, "packdeck-volumes-"), file = path.join(root, "reviewer.md"), named = path.join(root, "planner.md");
  fs.writeFileSync(file, "Kept by hand");
  const which = (at: string, other: bigint) => { const { dev, ino } = fs.lstatSync(at, { bigint: true }); return `${dev ^ other}:${ino}`; }, kept = stand(root);
  const run = (other: bigint) => step === "ask about" ? void diskKind(root, which(root, other)) : step === "make" ? void makeFolders(root, which(root, other), [{ into: 0, name: "drafts" }]) : step === "name" ? giveName(file, which(file, other), named) : removeEntries([{ file, which: which(file, other) }]);
  assert.throws(() => run(1n), (error: Error) => { assert.equal((error as WindowsEntryError).at, 0); assert.equal(error.message, "it was changed or replaced"); return true; });
  assert.deepEqual(stand(root), kept);
  run(0n);
  assert.deepEqual(fs.readdirSync(root).sort(), { "ask about": ["reviewer.md"], make: ["drafts", "reviewer.md"], name: ["planner.md"], remove: [] }[step]);
});

// Intent: the ruling that a removal Packdeck cannot finish leaves the entry as it was, for the folders of a copy it takes away again
// since not all could be made: the last one stays with its exact Windows access list, and can still be written to, when it has a
// stream by then, or Windows does not tell or refuses removal.
if (windows) for (const [how, why] of Object.entries(LAST_LOOKS) as [keyof typeof LAST_LOOKS, string][]) test(`a folder that Packdeck made on Windows stays open to its owner when ${why} as Packdeck takes it away again`, (t) => {
  const root = scratchFolder(t, "packdeck-undo-"), { dev, ino } = fs.lstatSync(root, { bigint: true });
  const reference = path.join(root, "reference");
  fs.mkdirSync(reference);
  const expectedAccess = windowsAccess(reference);
  assert.match(expectedAccess, /^D:AI/);
  failsAsItGoes(t, () => 0, how);
  assert.throws(() => makeFolders(root, `${dev}:${ino}`, [{ into: 0, name: "drafts" }, { into: 0, name: "notes" }, { into: 0, name: "Drafts" }]));
  assert.deepEqual(fs.readdirSync(root).sort(), ["drafts", "notes", "reference"]);
  assert.equal(windowsAccess(path.join(root, "notes")), expectedAccess);
  fs.writeFileSync(path.join(root, "notes", "minor.md"), "Kept by hand");
  assert.equal(fs.readFileSync(path.join(root, "notes", "minor.md"), "utf8"), "Kept by hand");
});

// Intent: scenario windows-nothing-at-the-place-replaced — restored Windows access rights (SDDL including inheritance flags) for
// both inherited and explicit DACLs, ReadOnly restoration when Mark fails at SetFileInformationByHandle, and Discard's byte-40
// link-count check on a second hard link.
if (windows) for (const acl of ["inherited", "explicit"] as const) for (const kind of ["file", "folder"] as const) for (const how of [...(Object.keys(LAST_LOOKS) as (keyof typeof LAST_LOOKS)[]), ...(kind === "file" ? ["second-link" as const] : [])]) test(`a Windows ${acl} ${kind} keeps its exact security descriptor and read-only attribute when removal stops (${how})`, (t) => {
  const root = scratchFolder(t, "packdeck-acl-"), entry = path.join(root, kind === "file" ? "object.bin" : "sub"), second = path.join(root, "second.bin");
  if (kind === "file") fs.writeFileSync(entry, "blob 27");
  else fs.mkdirSync(entry);
  if (acl === "explicit") protectWindowsAccess(entry);
  else assert.match(windowsAccess(entry), /^D:AI/);
  if (kind === "file") fs.chmodSync(entry, 0o444);
  if (how === "second-link") fs.linkSync(entry, second);
  t.after(() => { for (const at of [entry, second]) if (fs.existsSync(at) && kind === "file") fs.chmodSync(at, 0o666); });
  const accessBefore = windowsAccess(entry), kept = stand(entry), { dev, ino } = fs.lstatSync(entry, { bigint: true });
  if (how !== "second-link") failsAsItGoes(t, () => 0, how);
  assert.throws(() => removeEntries([{ file: entry, which: `${dev}:${ino}` }]), (error: Error) => {
    assert.equal((error as WindowsEntryError).at, 0);
    return true;
  });
  assert.deepEqual([stand(entry), windowsAccess(entry)], [kept, accessBefore]);
  if (kind === "file") assert.equal(fs.lstatSync(entry).mode & 0o200, 0);
  if (how === "second-link") {
    assert.deepEqual([stand(second), windowsAccess(second)], [kept, accessBefore]);
    // Windows refuses to unlink a read-only hard link; clear ReadOnly to drop the extra link, then restore it for removeEntries.
    fs.chmodSync(second, 0o666);
    fs.unlinkSync(second);
    fs.chmodSync(entry, 0o444);
    removeEntries([{ file: entry, which: `${dev}:${ino}` }]);
    assert.equal(fs.existsSync(entry), false);
  }
});

// Intent: the ruling that Packdeck protects replacements in its hidden copy and refuses a move it cannot verify. Bounded check
// of it on the real engine: whichever entry somebody can find and replaces right after Packdeck made it, by one that looks just
// like it, what they put there is neither filled, changed nor removed, it is named, and the subagent stays where it was. On Linux
// they can find the closed folder, and on Windows each folder of the copy, but move no file while Packdeck writes it.
for (const on of [false, true]) for (const system of systems) moveTest(`no entry somebody puts in the copy of a subagent switched ${on ? "back on" : "off"}${system} is taken for the one Packdeck just made, even one that looks like it`, (t) => {
  const { live, parked, recorded, turn } = setupOn(t, system);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded();
  if (on) dropHidden(to);
  let awaited: string | undefined, theirs = "", put: unknown;
  const theirsAt = (file: string) => [fs.lstatSync(file, { bigint: true }).ino, fs.lstatSync(file, { bigint: true }).ctimeNs, stand(file)];
  whenHidden(t, to, (made) => {
    if (awaited === undefined) return;
    [theirs, awaited] = [path.join(made, awaited), undefined];
    const { mode } = fs.lstatSync(theirs);
    // Made ahead of the removal, since unlike NTFS, ext4 gives the number of an entry that is gone to the next one made.
    fs.mkdirSync(`${theirs}-new`, mode);
    if (process.platform === "win32") fs.rmSync(theirs, { recursive: true });
    else fs.rmdirSync(theirs);
    fs.renameSync(`${theirs}-new`, theirs);
    put = theirsAt(theirs);
  });
  const folders = ["", ...(process.platform === "win32" ? (fs.readdirSync(from, { recursive: true, withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => path.relative(from, path.join(entry.parentPath, entry.name))) : [])];
  assert.equal(folders.length, process.platform === "win32" ? 6 : 1);
  for (const entry of folders) {
    awaited = entry;
    assert.throws(() => turn(on), (error: Error) => {
      assert.equal(reason(error.message), `Cannot switch planner: ${theirs} was moved, changed or replaced, or could not be checked. Packdeck could not clean up its copy of planner. Check ${theirs}.`, entry);
      return true;
    });
    assert.deepEqual([theirsAt(theirs), stand(from), fs.readdirSync(path.dirname(to)).length, recorded()], [put, original, 1, before], entry);
    clearBeside(to);
  }
  turn(on);
  assert.deepEqual([stand(to), beside(to), under(from), recorded()], [original, [path.basename(to)], [], on ? [] : ["planner"]]);
});

// Intent: the same ruling, for the folder that Packdeck is about to write in. Bounded check of it on the real engine: right before
// every step that makes, changes or removes something in the copy or beside its place, or goes into a folder for that, somebody
// puts a folder that looks just like it in its place, or of the last one they can find on the way to it. What they put there
// stays exactly as it is, also while Packdeck takes away a copy that a full disk stopped, and the subagent stays where it was.
for (const on of [false, true]) for (const system of systems) for (const name of ["planner", "reviewer"]) for (const empty of [false, true]) moveTest(`${empty ? "an empty" : "a"} folder somebody puts where Packdeck is about to write the copy of a subagent${name === "planner" ? "" : " in a single file"} switched ${on ? "back on" : "off"}${system} stays as it is, and a later try works`, (t) => {
  const { live, file, planner, turn, entries } = single(t), folder = name === "planner", switchTo = folder ? planner : turn, at = folder ? live : file;
  onSystem(t, system, live);
  if (process.platform === "win32" && !folder) addStream(file, "Zone.Identifier");
  const original = stand(at);
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked], before = entries();
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const somebody = lookAlikes(t, path.dirname(to), exactly), { fchmodSync } = fs;
  let left = 0;
  t.mock.method(fs, "fchmodSync", (handle: number, mode: fs.Mode) => { fchmodSync(handle, mode); if (--left === 0) failWith("ENOSPC"); });
  for (const full of [true, false]) {
    let round = 0;
    for (let last = false; !last; round += 1) {
      // The disk is full by the end of the last file.
      left = full ? folder ? Object.keys(files).length : 1 : 0;
      let message = "";
      const { reached, theirs, put } = somebody.during(round, () => { try { switchTo(on); } catch (error) { message = reason((error as Error).message); } }, empty);
      const label = `step ${round} on ${full ? "a full" : "another"} disk: ${message}`;
      last = !reached;
      if (theirs) {
        assert.deepEqual(exactly(theirs), put, label);
        assert.ok(message.startsWith(`Cannot switch ${name}: `) && message.includes(theirs), label);
        assert.deepEqual([stand(from), entries()], [original, before], label);
        for (const at of [to, path.join(`${path.dirname(to)}-moved`, "any")]) if (fs.existsSync(path.dirname(at))) { clearBeside(at); fs.rmdirSync(path.dirname(at)); }
        fs.mkdirSync(path.dirname(to), { recursive: true });
      } else if (full) assert.deepEqual([message, stand(from), entries(), beside(to)], [`Cannot switch ${name}: ENOSPC: refused by the disk`, original, before, []], label);
      else {
        assert.deepEqual([message, stand(to), fs.existsSync(from), beside(to)], ["", original, false, [path.basename(to)]], label);
        if (!last) switchTo(!on);
      }
    }
    // Making each entry is a step, and so is removing it, which PowerShell does on Windows.
    assert.ok(round > (folder ? whole.length + 5 : 1) * (full && process.platform !== "win32" ? 2 : 1), `${round} steps`);
  }
});

// Intent: the same ruling, for the looks with which Packdeck finds its closed folder, or makes it, and takes it for its own from then
// on, and for a mode that somebody gives it at any time. Bounded check of it on the real engine: before every call that looks at the
// folder, goes into it or changes something in it, and before every look at what was reported beside it, somebody puts an empty folder in
// its place or in place of the folder it is in, on this same disk, or gives it another mode. The tests above have one that looks like it.
// That goes for a folder that is new and for one from an earlier move, until the copy is made in it, and for the mode of the latter until
// the switch is over. What they did stays, the switch names it unless it needed that folder no more, and the next one that needs it is
// refused. The same goes for a mode that is there for an instant only, with times as Linux gave them before version 6.13, which are the
// same for changes up to 10 ms apart: whoever opened the folder could go on listing it.
const atClosed: Record<string, (closed: string) => string> = {
  "an empty folder in its place": (closed) => { if (fs.existsSync(closed)) moveAway(closed); fs.mkdirSync(closed); return closed; },
  "another mode on it": (closed) => { if (!fs.existsSync(closed)) return ""; fs.chmodSync(closed, 0o750); return closed; },
  "another mode for an instant on it": (closed) => { fs.chmodSync(closed, 0o700); fs.chmodSync(closed, CLOSED); return closed; },
  "an empty folder in place of the one it is in": (closed) => { moveAway(path.dirname(closed)); fs.mkdirSync(path.dirname(closed)); return path.dirname(closed); },
};
if (process.platform === "linux") for (const { on, off } of [{ on: false, off: false }, { on: false, off: true }, { on: true, off: false }]) for (const isNew of [true, false]) for (const [what, put] of Object.entries(atClosed).filter(([what]) => what !== (isNew ? "another mode for an instant on it" : "an empty folder in place of the one it is in"))) moveTest(`${what}, for the ${isNew ? "new " : ""}closed folder beside ${off ? "a subagent in a single file" : `the new place of a subagent in a single file switched ${on ? "back on" : "off"}`}, stays as it is whenever somebody puts it there`, (t) => {
  const mode = what.startsWith("another mode"), instant = mode && what.includes("instant"), toEnd = !isNew && mode;
  const { chdir } = process, { closeSync, lstatSync, readSync, readlinkSync, renameSync, rmSync } = fs;
  if (instant) t.mock.method(fs, "lstatSync", (at: string, options?: fs.StatSyncOptions) => {
    const info = lstatSync(at, options);
    if (isHidden(at) && typeof info?.mtimeMs === "bigint") for (const time of ["birthtimeNs", "mtimeNs", "ctimeNs"] as const) (info as fs.BigIntStats)[time] -= (info as fs.BigIntStats)[time] % 10_000_000n;
    return info;
  });
  const { file, turn, entries } = single(t);
  turn(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) turn(true);
  const [from, to] = on ? [parked, file] : [file, parked], place = off ? from : to, closed = path.join(path.dirname(place), HIDDEN);
  const original = stand(from), before = entries();
  let step = 0, awaited = -1, begun = false, hand = () => {};
  const count = () => { if (awaited >= 0 && step++ === awaited) hand(); };
  const isThere = (at: unknown) => { const name = path.resolve(String(at)); return name === closed || path.dirname(name) === closed; };
  t.mock.method(process, "chdir", (at: string) => { if (isThere(at)) count(); chdir(at); });
  for (const call of ["lstatSync", "mkdirSync", "openSync", "unlinkSync", "linkSync", "readdirSync", "futimesSync"] as const) {
    const run = fs[call] as (...args: unknown[]) => unknown;
    t.mock.method(fs, call, (...args: unknown[]) => {
      if (!toEnd && call === "openSync" && isCopy(String(args[0]))) awaited = -1;
      // The time goes to the file in either closed folder.
      if (call === "futimesSync" ? begun : isThere(args[0])) { begun = true; count(); }
      return run(...args);
    });
  }
  t.mock.method(fs, "readSync", (...args: Parameters<typeof readSync>) => { if (begun && readlinkSync(`/proc/self/fd/${args[0]}`) === "anon_inode:inotify") count(); return readSync(...args); });
  t.mock.method(fs, "closeSync", (handle: number) => { if (begun) count(); closeSync(handle); });
  // Packdeck can still put its own file in the folder that somebody just gave another mode.
  const look = (theirs: string) => mode ? [fs.lstatSync(theirs).ino, fs.lstatSync(theirs).mode] : exactly(theirs);
  let rounds = 0;
  for (let reached = true; reached; rounds += 1) {
    dropHidden(place);
    if (!isNew) makeHidden(place);
    // Packdeck waits as long at the end of a move.
    if (instant) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    let theirs = "", put_: unknown, message = "";
    [step, awaited, begun, reached] = [0, rounds, false, false];
    hand = () => { [awaited, reached, theirs] = [-1, true, put(closed)]; if (theirs) put_ = look(theirs); };
    try { turn(on); } catch (error) { message = reason((error as Error).message); }
    awaited = -1;
    const over = message === "", stayed = message.includes(`. Packdeck left its copy of reviewer at ${to}. `), label = `before call ${rounds}: ${message}`;
    if (theirs) {
      assert.deepEqual(look(theirs), put_, label);
      assert.ok(over ? off || toEnd : message.startsWith("Cannot switch reviewer: ") && message.includes(theirs), label);
      if (theirs !== closed) { rmSync(theirs, { recursive: true }); renameSync(`${theirs}-moved`, theirs); }
    }
    assert.deepEqual([stand(over ? to : from), fs.existsSync(over ? from : to), over || entries()], [original, stayed, over || before], label);
    if (stayed) rmSync(to);
    // Switched back on, the subagent needs no folder where it was.
    const back = over && (on || off);
    if (over && !back) turn(!on);
    if (theirs === closed) {
      if (over) refusesChanged(() => turn(back ? !on : on), "reviewer", closed);
      assert.deepEqual(look(theirs), put_, label);
      dropHidden(place);
      if (fs.existsSync(`${closed}-moved`)) { openAll(`${closed}-moved`); rmSync(`${closed}-moved`, { recursive: true }); }
    }
    if (back) turn(!on);
  }
  assert.ok(rounds > 20, `${rounds} rounds`);
});

// Intent: the same ruling, for the folder that Packdeck tries out where the subagent is, to know that it can come back. Bounded check
// of it on the real engine: right before every step of that, somebody puts a folder that looks just like it, or an empty one, in its
// place or of the last one they can find on the way there.
if (process.platform === "linux") for (const name of ["planner", "reviewer"]) for (const empty of [false, true]) moveTest(`${empty ? "an empty" : "a"} folder somebody puts where Packdeck tries out the way back of a subagent${name === "planner" ? "" : " in a single file"} stays as it is, and a later try works`, (t) => {
  const { live, file, planner, turn, entries } = single(t), folder = name === "planner", switchTo = folder ? planner : turn, at = folder ? live : file, original = stand(at);
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  switchTo(true);
  const tried = path.join(path.dirname(at), HIDDEN), somebody = lookAlikes(t, tried, exactly);
  let round = 0;
  for (let last = false; !last; round += 1) {
    let message = "";
    const { reached, theirs, put } = somebody.during(round, () => { try { switchTo(false); } catch (error) { message = reason((error as Error).message); } }, empty), label = `step ${round}: ${message}`;
    last = !reached;
    if (last) {
      assert.deepEqual([message, stand(parked), fs.existsSync(at)], ["", original, false], label);
      continue;
    }
    assert.ok(theirs && message.startsWith(`Cannot switch ${name}: `) && message.includes(theirs), label);
    assert.deepEqual([exactly(theirs), stand(at), entries(), beside(parked)], [put, original, [], []], label);
    // Each round finds the folder there and at rest, as nearly every move does.
    dropHidden(at);
    openAll(`${tried}-moved`);
    fs.rmSync(`${tried}-moved`, { recursive: true });
    switchTo(false);
    switchTo(true);
  }
  // Packdeck enters the folder to open its file and to look into it, and for a single file to give that a second name and to take
  // it away again.
  assert.ok(round > (folder ? 2 : 5), `${round} steps`);
});

// Intent: the same, when somebody opens the closed folder once the copy is finished and puts something of their own in its place,
// right before Packdeck would give it its own. By then only the reports tell, and Linux moves whatever has the name of the copy.
if (process.platform === "linux") for (const on of [false, true]) for (const name of ["planner", "reviewer"]) moveTest(`what somebody puts in place of the finished copy of ${name === "planner" ? "a subagent" : "a subagent in a single file"} switched ${on ? "back on" : "off"} stays there when they open the closed folder for it, and a later try works`, (t) => {
  const { live, file, planner, turn, entries } = single(t), folder = name === "planner", switchTo = folder ? planner : turn, at = folder ? live : file;
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked], original = stand(from), before = entries(), closed = path.join(path.dirname(to), HIDDEN);
  let theirs = "", put: unknown;
  afterLastLook(t, to, () => {
    if (theirs) return;
    fs.chmodSync(closed, 0o700);
    theirs = path.join(closed, fs.readdirSync(closed).find((entry) => entry !== STAMP)!);
    moveAway(theirs);
    if (folder) fs.mkdirSync(theirs); else fs.writeFileSync(theirs, "Kept by hand");
    put = exactly(theirs);
  });
  assert.throws(() => switchTo(on), (error: Error) => {
    assert.equal(reason(error.message), `Cannot switch ${name}: ${closed} was moved, changed or replaced, or could not be checked. Packdeck could not clean up its copy of ${name}. Check ${closed}.`);
    return true;
  });
  assert.deepEqual([exactly(theirs), fs.existsSync(to), stand(from), entries()], [put, false, original, before]);
  refusesChanged(() => switchTo(on), name, closed);
  clearBeside(to);
  switchTo(on);
  assert.deepEqual([stand(to), fs.existsSync(from)], [original, false]);
});

// Intent: the same ruling, when somebody puts another folder in place of the one that Packdeck watches, just before it makes its
// closed folder there, with a look-alike of that one. The system reports the making of the closed folder all the same.
if (process.platform === "linux") for (const on of [false, true]) moveTest(`a copy of a subagent switched ${on ? "back on" : "off"} that somebody put in another folder at the same place is not taken for the one Packdeck made`, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked], original = stand(from), before = recorded(), { mkdirSync } = fs;
  if (on) dropHidden(to);
  let theirs = "";
  t.mock.method(fs, "mkdirSync", (file: string, options?: fs.MakeDirectoryOptions) => {
    if (theirs || !isHidden(file) || path.dirname(path.resolve(file)) !== path.dirname(to)) return mkdirSync(file, options);
    theirs = path.resolve(file);
    moveAway(path.dirname(theirs));
    mkdirSync(path.dirname(theirs));
    mkdirSync(theirs, options);
    return mkdirSync(file, options);
  });
  assert.throws(() => turn(on), (error: Error) => {
    assert.equal(reason(error.message), `Cannot switch planner: ${theirs} was moved, changed or replaced, or could not be checked. Packdeck could not clean up its copy of planner. Check ${theirs}.`);
    return true;
  });
  assert.deepEqual([fs.lstatSync(theirs).mode & 0o7777, stand(from), recorded()], [CLOSED, original, before]);
  fs.chmodSync(theirs, 0o700);
  assert.deepEqual(fs.readdirSync(theirs), []);
});

// Has somebody change something in a folder each time Packdeck is about to read what changed there, until the returned step. A Packdeck that waits for a quiet moment gets one after 10,000 times.
function neverQuiet(t: TestContext, folder: string): () => void {
  const { readSync } = fs, draft = path.join(folder, "draft");
  let left = 10_000;
  t.mock.method(fs, "readSync", (...args: Parameters<typeof readSync>) => {
    if (left > 0 && fs.readlinkSync(`/proc/self/fd/${args[0]}`) === "anon_inode:inotify") {
      left -= 1;
      fs.mkdirSync(draft);
      fs.rmdirSync(draft);
    }
    return readSync(...args);
  });
  return () => { assert.ok(left); left = 0; };
}

// Intent: the same ruling, when Linux had to drop reports, since too many waited to be read or there was no memory for one:
// whether its closed folder is still its own can no longer be told, so nothing is moved. It then queues one report without a name.
const droppedReports: { when: string; isNew?: true; drop: (t: TestContext, closed: string) => void | (() => void) }[] = [
  { when: "changes beside its closed folder come in as fast as Packdeck reads of them", drop: (t, closed) => neverQuiet(t, path.dirname(closed)) },
  { when: "too much happens beside its closed folder for the system to report", drop: (_, closed) => {
    const most = Number(fs.readFileSync("/proc/sys/fs/inotify/max_queued_events", "utf8"));
    // Each round is two reports.
    for (let round = 0; round * 2 <= most; round += 1) { fs.mkdirSync(`${closed}-drafts`); fs.rmdirSync(`${closed}-drafts`); }
  } },
  { when: "the system has no memory to report what happens to its closed folder", isNew: true, drop: (t, closed) => {
    const { mode } = fs.lstatSync(closed), { readSync } = fs;
    fs.rmdirSync(closed);
    fs.mkdirSync(closed, mode);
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
if (process.platform === "linux") for (const on of [false, true]) for (const { when, isNew: only, drop } of droppedReports) for (const isNew of only ? [true] : [true, false]) moveTest(`a subagent switched ${on ? "back on" : "off"} stays where it was when ${when}${isNew ? ", which is new" : ""}, and a later try works${isNew ? "" : " once that is out of the way"}`, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  turn(false);
  if (!on) turn(true);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded();
  if (isNew) dropHidden(to);
  let closed = "", stop: void | (() => void) = undefined;
  whenHidden(t, to, (made) => { if (!closed) { closed = made; stop = drop(t, made); } });
  assert.throws(() => turn(on), (error: Error) => {
    assert.equal(reason(error.message), `Cannot switch planner: ${closed} was moved, changed or replaced, or could not be checked. Packdeck could not clean up its copy of planner. Check ${closed}.`);
    return true;
  });
  // Nothing was ever put in one that is new. In another one there is the copy, and somebody could have opened it meanwhile.
  assert.deepEqual([stand(from), beside(to), recorded()], [original, isNew ? [] : [HIDDEN], before]);
  (stop as (() => void) | undefined)?.();
  if (!isNew) {
    refusesChanged(() => turn(on), "planner", closed);
    moveAway(closed);
  }
  turn(on);
  assert.deepEqual([stand(to), under(from), recorded()], [original, [], on ? [] : ["planner"]]);
});

// Runs something as the copy gets its first file.
const asItCopies = (t: TestContext, run: () => void) => {
  const { openSync } = fs;
  let ran = false;
  t.mock.method(fs, "openSync", (file: string, flags?: fs.OpenMode, mode?: fs.Mode) => {
    if (!ran && makesFile(flags) && isInCopy(file)) { ran = true; run(); }
    return openSync(file, flags ?? "r", mode);
  });
};

// Intent: "with nothing lost", for a folder somebody adds to the subagent once its folders are copied: it would be missing from the
// copy.
for (const on of [false, true]) for (const system of systems) moveTest(`a subagent switched ${on ? "back on" : "off"}${system} stays where it was when somebody adds a folder to it meanwhile, and a later try works`, (t) => {
  const { live, parked, recorded, turn } = setupOn(t, system);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked], before = recorded(), folder = path.join(from, "templates");
  asItCopies(t, () => addByHand(path.join(folder, "drafts")));
  assert.throws(() => turn(on), (error: Error) => { assert.equal(reason(error.message), `Cannot switch planner: ${folder} changed while Packdeck moved it`); return true; });
  assert.deepEqual([fs.readdirSync(path.join(folder, "drafts")), beside(to), recorded()], [["notes.md"], [], before]);
  if (on) fs.rmSync(path.join(folder, "drafts"), { recursive: true });
  const left = under(from);
  turn(on);
  assert.deepEqual([under(to), under(from)], [left, []]);
});

// Intent: docs/commands.md, "Exit codes": a conflict is a "concurrent change, or already-exists conflict", a refusal comes from a "safety check",
// and anything else that stops a switch is a "Runtime, I/O, ... failure", also where a copy between disks stops.
const ends: { what: string; code: CliErrorCode; says: RegExp; stop: (t: TestContext, from: string, to: string) => unknown }[] = [
  { what: "a file it cannot read", code: "RUNTIME_ERROR", says: /could not read/, stop: (_, from) => denyRead(path.join(from, "templates", "minor.md")) },
  { what: "an unfinished copy it cannot clean up", code: "RUNTIME_ERROR", says: /could not clean up/, stop: (t) => afterCopy(t, (hidden) => { moveAway(hidden); addByHand(hidden); }) },
  { what: "a change that leaves its copy at the place", code: "RUNTIME_ERROR", says: /changed while Packdeck moved it\. Packdeck left its copy of planner at/, stop: (t, from) => afterCopy(t, () => addByHand(path.join(from, "templates", "drafts"))) },
  { what: "something at the place by then", code: "CONFLICT", says: /already exists/, stop: (t, _, to) => afterCopy(t, () => fs.mkdirSync(to)) },
  { what: "a change to the folder as it is copied", code: "CONFLICT", says: /changed while Packdeck moved it(?!.*left its copy)/, stop: (t, from) => asItCopies(t, () => addByHand(path.join(from, "templates", "drafts"))) },
  { what: "a disk of an unknown kind", code: "REFUSED", says: /could not make sure/, stop: (t, _, to) => unknownDisk(t, path.dirname(to)) },
  ...(windows ? [] : [{ what: "a closed folder that somebody opened", code: "CONFLICT" as const, says: /is not as Packdeck left it/, stop: (_: TestContext, __: string, to: string) => { dropHidden(to); makeHidden(to); fs.chmodSync(path.join(path.dirname(to), HIDDEN), 0o755); } }]),
];
for (const on of [false, true]) for (const { what, code, says, stop } of ends) moveTest(`switching a subagent ${on ? "back on" : "off"} across disks ends with ${code} for ${what}`, (t) => {
  const { live, parked, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const clear = stop(t, from, to);
  assert.throws(() => turn(on), (error: Error) => { assert.match(error.message, says); assert.equal(cliCodeOf(error) ?? "RUNTIME_ERROR", code); return true; });
  if (typeof clear === "function") clear();
});

// Intent: docs/hooks.md, "with nothing lost", for the reports others wait for: the app watches these folders by itself, in
// desktop/src/file-watcher.ts, and a switch that read its reports would leave the app with an old list.
if (process.platform === "linux") moveTest("a program that watches the folder of a subagent hears of its move to another disk and back", async (t) => {
  const { live, parked, turn } = setup(t), heard: string[] = [];
  const watchers = [live, parked].map((file) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return fs.watch(path.dirname(file), (kind, name) => { if (kind === "rename" && !name!.startsWith(HIDDEN)) heard.push(`${file === live ? "live" : "parked"} ${name}`); });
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

// Intent: the same ruling, "refuse only moves Packdeck cannot verify", and the choice that Packdeck stops before it copies where it
// cannot protect what others put there: to a disk of a kind on which Packdeck cannot tell its own entries from others, or off one,
// from which there would be no way back, a subagent stays where it is, nothing is made and the message says why.
const unknownDisk = (t: TestContext, folder: string) => {
  // UDF is on some discs that Windows writes to, and the number is that of a disk a program provides.
  if (windows) {
    // The PowerShell override lives until teardown, but a retry must ask the actual disk.
    let unknown = true;
    forPowerShell(t, ({ what, rows }) => unknown && what === "disk" && rows[0][0] === folder ? "UDF\r\ndone\r\n" : undefined);
    return () => { unknown = false; };
  }
  const { statfsSync } = fs;
  t.mock.method(fs, "statfsSync", (at: string) => Object.assign(statfsSync(at), path.resolve(at) === folder ? { type: 0x65735546 } : {}));
};
// Exact rights are only there for a disk that keeps them: others give every folder the same.
const withoutRights = (t: TestContext, folder: string) => {
  const { mkdirSync } = fs;
  t.mock.method(fs, "mkdirSync", (file: string, options?: fs.MakeDirectoryOptions) => mkdirSync(file, path.resolve(file).startsWith(folder + path.sep) ? { ...options, mode: 0o755 } : options));
};
// Linux can give a program a right to look into every folder, whatever its mode.
const mayLook = (t: TestContext, folder: string) => {
  const { readdirSync } = fs;
  t.mock.method(fs, "readdirSync", (at: string, options?: { withFileTypes: true }) => path.resolve(at) === path.join(folder, HIDDEN) ? [STAMP] : readdirSync(at, options!));
};
// Listing a folder is what a watch on it needs, and moving what is in it does not. Packdeck asks whether it may write there right
// before, and by then it has found the subagent there.
const unlisted = (t: TestContext, folder: string) => {
  const { accessSync } = fs;
  t.mock.method(fs, "accessSync", (at: string, mode?: number) => { accessSync(at, mode); if (path.resolve(at) === folder) fs.chmodSync(folder, 0o300); });
  return () => fs.chmodSync(folder, 0o755);
};
const inSeconds = (t: TestContext, folder: string) => {
  const { lstatSync } = fs;
  t.mock.method(fs, "lstatSync", (at: string, options?: fs.StatSyncOptions) => {
    const info = lstatSync(at, options);
    if (typeof info?.mtimeMs === "bigint" && path.resolve(at) === folder) (info as fs.BigIntStats).ctimeNs -= (info as fs.BigIntStats).ctimeNs % 1_000_000_000n;
    return info;
  });
};
const copyIn = "make sure that nobody else changes its copy in", putBack = "put it back in";
const unknownWhy = "it cannot tell for sure there which entries are its own", busyWhy = "more changes there than it can follow", openWhy = "others could look into a closed folder there";
type Refusal = { way: string; on: boolean; refused: string; why: string; refuse: (t: TestContext, here: string, there: string) => void | (() => void) };
const toBoth = (way: string, why: string, refuse: Refusal["refuse"]): Refusal[] => [false, true].map((on) => ({ way: `${on ? "back on" : "off"} ${way}`, on, refused: copyIn, why, refuse }));
const refusals: Refusal[] = [
  ...toBoth("to a disk of an unknown kind", unknownWhy, (t, _, there) => unknownDisk(t, there)),
  { way: "off a disk of an unknown kind", on: false, refused: putBack, why: unknownWhy, refuse: (t, here) => unknownDisk(t, here) },
  ...(windows ? [] : [
    ...toBoth("to a disk that keeps no access rights", openWhy, (t, _, there) => withoutRights(t, there)),
    { way: "off a disk that keeps no access rights", on: false, refused: putBack, why: openWhy, refuse: (t: TestContext, here: string) => withoutRights(t, here) },
    ...toBoth("by a program that may look into every folder", openWhy, (t, _, there) => mayLook(t, there)),
    { way: "off from a folder by a program that may look into every folder", on: false, refused: putBack, why: openWhy, refuse: (t: TestContext, here: string) => mayLook(t, here) },
    ...toBoth("where the system refuses a watch", "EACCES: .+", (t, _, there) => unlisted(t, there)),
    { way: "off from a folder on which the system refuses a watch", on: false, refused: putBack, why: "EACCES: .+", refuse: (t: TestContext, here: string) => unlisted(t, here) },
    ...toBoth("to a disk that keeps times in whole seconds", unknownWhy, (t, _, there) => inSeconds(t, there)),
    { way: "off a disk that keeps times in whole seconds", on: false, refused: putBack, why: unknownWhy, refuse: (t: TestContext, here: string) => inSeconds(t, here) },
  ]),
  ...(process.platform === "linux" ? [
    ...toBoth("to a folder where somebody changes something all the time", busyWhy, (t, _, there) => neverQuiet(t, there)),
    { way: "off from a folder where somebody changes something all the time", on: false, refused: putBack, why: busyWhy, refuse: (t: TestContext, here: string) => neverQuiet(t, here) },
  ] : []),
];
for (const name of ["planner", "reviewer"]) for (const { way, on, refused, why, refuse } of refusals) moveTest(`${name === "planner" ? "a subagent" : "a subagent in a single file"} switched ${way} stays where it was, the message says why and a later try works`, (t) => {
  const { homes, live, file, planner, turn, entries } = single(t), switchTo = name === "planner" ? planner : turn, at = name === "planner" ? live : file;
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked], original = stand(from), recorded = entries(), here = beside(from);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  // That a disk keeps no rights shows in the folder that Packdeck makes there, which is not closed then. It stays and is named.
  const place = refused === putBack ? from : to, open = way.includes("keeps no access rights"), hidden = path.join(path.dirname(place), HIDDEN);
  if (open) dropHidden(place);
  const again = refuse(t, path.dirname(from), path.dirname(to)) as (() => void) | undefined;
  assert.throws(() => switchTo(on), (error: Error) => {
    const said = open ? error.message.replace(`. Packdeck left its hidden folder at ${hidden}`, "") : reason(error.message);
    assert.equal(said !== error.message, open);
    assert.match(said, new RegExp(`^Cannot switch ${name}: Packdeck could not ${refused} \\S+agents ${refused === putBack ? "later " : ""}\\(${why}\\), so it moved nothing$`));
    assert.ok(error.message.includes(` ${path.dirname(place)} `));
    return true;
  });
  again?.();
  if (open) assert.deepEqual([fs.lstatSync(hidden).mode & 0o7777, fs.readdirSync(hidden)], [0o755, []]);
  if (open) dropHidden(place);
  assert.deepEqual([stand(from), beside(from), beside(to), entries()], [original, here, [], recorded]);
  restore(t);
  onAnotherDisk(t, homes.packdeck);
  switchTo(on);
  assert.deepEqual([stand(to), fs.existsSync(from)], [original, false]);
});

// Intent: docs/restore.md, "The list is made by running Restore's own steps without their writes", for a subagent that an earlier version
// moved to another disk: Restore lists it as going back only where Packdeck will take it back, and says why where it will not.
const spoiledWhy = (_: string, there: string) => `${path.join(there, HIDDEN)} is not as Packdeck left it. Check it and move it away before you try again`;
const unreadWhy = (file: string) => (parked: string, there: string) => `Packdeck could not read ${path.join(path.dirname(parked), file)} (${windows ? "EPERM" : "EACCES"}), so it could not copy ${path.basename(path.dirname(parked))} to ${there}, which is on another disk`;
const listings: { where: string; why?: string | ((parked: string, there: string) => string); system?: string; folder?: true; one?: true; gone?: true; put?: (t: TestContext, folder: string, parked: string) => unknown }[] = [
  { where: "to a disk of a kind that Packdeck knows" },
  { where: "to a disk of an unknown kind", why: unknownWhy, put: unknownDisk },
  { where: "to a disk of an unknown kind where its folder is gone", why: unknownWhy, gone: true, put: (t, folder) => { unknownDisk(t, folder); unknownDisk(t, path.dirname(folder)); } },
  { where: "to another place on the same disk of an unknown kind", one: true, put: unknownDisk },
  ...(windows ? [] : [
    { where: "to a disk that keeps times in whole seconds", why: unknownWhy, put: inSeconds },
    { where: "to a disk of any kind on macOS", why: unknownWhy, put: (t: TestContext) => asOn(t, "darwin") },
  ]),
  {
    where: "to a disk of a known kind on Windows with more in it than a copy keeps", system: " on Windows",
    why: (parked) => `Packdeck cannot copy ${parked} to another disk with all that Windows keeps with it (the stream notes), so it moved nothing`,
    put: (_t, _folder, parked) => fs.writeFileSync(`${parked}:notes`, "Kept by hand"),
  },
  ...(process.platform === "linux" ? [
    { where: "to where somebody looked into Packdeck's closed folder", why: spoiledWhy, put: (_: TestContext, folder: string) => between["looked into it"](path.join(folder, HIDDEN)) },
    { where: "to where somebody has a folder with the name of Packdeck's closed one", why: spoiledWhy, put: (_: TestContext, folder: string) => { dropHidden(path.join(folder, "any")); fs.mkdirSync(path.join(folder, HIDDEN)); } },
    { where: "to where Packdeck's closed folder has no file yet", put: (_: TestContext, folder: string) => { dropHidden(path.join(folder, "any")); fs.mkdirSync(path.join(folder, HIDDEN), { mode: CLOSED }); } },
  ] : []),
  // The digest passes over .git, which a copy takes.
  { where: "to another disk with a folder in it that cannot be opened", folder: true, why: unreadWhy(".git/hooks"), put: (_t, _folder, parked) => denyRead(path.join(path.dirname(parked), ".git", "hooks")) },
  { where: "to another disk with a file in it that cannot be read", folder: true, why: unreadWhy(".git/config"), put: (_t, _folder, parked) => denyRead(path.join(path.dirname(parked), ".git", "config")) },
  {
    where: "to another disk on Windows with a link in it", folder: true, system: " on Windows",
    why: (parked) => `${path.join(path.dirname(parked), ".git", "shared")} is a link, and on Windows Packdeck copies no folder with a link in it to another disk`,
    put: (_t, _folder, parked) => fs.symlinkSync(path.join(path.dirname(parked), "templates"), path.join(path.dirname(parked), ".git", "shared"), "junction"),
  },
];
for (const name of ["planner", "reviewer"]) for (const { where, why, system = "", folder: only, one, gone, put } of listings) if (!only || name === "planner") moveTest(`Restore lists ${name === "planner" ? "a subagent" : "a subagent in a single file"} that would go back ${where} as ${why ? "left, with the reason" : "put back"}, and does so`, (t) => {
  const { homes, live, file, planner, turn, entries } = single(t), folder = name === "planner", at = folder ? live : file, there = path.dirname(at);
  if (system) onSystem(t, system, live);
  (folder ? planner : turn)(false);
  const [{ quarantinePath: parked }] = entries();
  if (gone) {
    dropHidden(at);
    fs.rmdirSync(there);
    // Restore leaves an agent's folder alone when nothing is in it.
    fs.writeFileSync(path.join(path.dirname(there), "settings.json"), "{}\n");
  }
  if (one) restore(t);
  else showsAnotherDisk(t, homes.packdeck);
  const main = folder ? path.join(parked, "agent.md") : parked, clear = put?.(t, there, main), hidden = path.join(there, HIDDEN);
  const original = stand(parked), before = entries(), closed = () => fs.existsSync(hidden) && exactly(hidden), left = closed();
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: false });
  const plan = engine.restorePlan(), said = typeof why === "function" ? why(main, there) : why && `Packdeck could not ${copyIn} ${there} (${why}), so it moved nothing`;
  assert.deepEqual(plan.changes.filter((change) => change.file === at), [{ group: why ? "kept" : "folder", name: `agent ${name}`, file: at, ...(why ? { reason: `Cannot switch ${name}: ${said}` } : {}) }]);
  assert.deepEqual([stand(parked), fs.existsSync(at), fs.existsSync(there), closed(), entries()], [original, false, !gone, left, before]);
  let done: typeof plan | undefined;
  engine.restore(false, { expect: plan.sha256, done: (told) => { done = told; } });
  assert.deepEqual(done?.changes, plan.changes);
  assert.deepEqual([stand(why ? parked : at), fs.existsSync(why ? at : parked), entries()], [original, false, why ? before : []]);
  if (typeof clear === "function") clear();
});

// Intent: the ruling that Packdeck does nothing to what somebody else put beside its copy, for something of theirs that has the name
// of Packdeck's closed folder on Linux: beside the new place or, when there would be no way back, beside the original.
const ofThatName: Record<string, (at: string, root: string) => void> = {
  "a file": (at) => fs.writeFileSync(at, "Kept by hand"),
  "an empty folder": (at) => fs.mkdirSync(at),
  "a folder with a file": (at) => addByHand(at),
  "a closed folder": (at) => { fs.mkdirSync(at, { mode: 0o300 }); fs.writeFileSync(path.join(at, "notes.md"), "Kept by hand"); },
  "a link to a folder": (at, root) => { fs.mkdirSync(path.join(root, "notes")); fs.symlinkSync(path.join(root, "notes"), at); },
};
if (process.platform === "linux") for (const [what, put] of Object.entries(ofThatName)) for (const { on, off } of [{ on: false, off: false }, { on: false, off: true }, { on: true, off: false }]) moveTest(`a subagent switched ${on ? "back on" : "off"} stays where it was while ${what} has the name of Packdeck's own folder beside ${off ? "it" : "the new place"}, which stays too`, (t) => {
  const { homes, live, parked, recorded, turn } = setup(t);
  turn(false);
  if (!on) turn(true);
  const [from, to] = on ? [parked, live] : [live, parked], theirs = path.join(path.dirname(off ? from : to), HIDDEN), notes = path.join(path.dirname(homes.packdeck), "notes");
  dropHidden(off ? from : to);
  put(theirs, path.dirname(homes.packdeck));
  const original = stand(from), before = recorded(), kept = exactly(theirs);
  refusesChanged(() => turn(on), "planner", theirs);
  assert.deepEqual([exactly(theirs), under(notes), stand(from), fs.existsSync(to), recorded()], [kept, [], original, false, before]);
  moveAway(theirs);
  turn(on);
  assert.deepEqual([stand(to), fs.existsSync(from)], [original, false]);
});

// Intent: the ruling that Packdeck reuses its work folder, so that a move that keeps failing takes no more and more room of the
// disk, and that taking away what was in the way is enough for a later try.
if (process.platform === "linux") for (const on of [false, true]) for (const name of ["planner", "reviewer"]) moveTest(`${name === "planner" ? "a subagent" : "a subagent in a single file"} that a full disk keeps from being switched ${on ? "back on" : "off"} again and again leaves the same one closed folder, and moves once there is room`, (t) => {
  const { live, file, planner, turn, entries } = single(t), switchTo = name === "planner" ? planner : turn, at = name === "planner" ? live : file;
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked], original = stand(from), { fchmodSync } = fs;
  dropHidden(from);
  dropHidden(to);
  let full = true;
  t.mock.method(fs, "fchmodSync", (handle: number, mode: fs.Mode) => full ? failWith("ENOSPC") : fchmodSync(handle, mode));
  const hidden = [to, from].map((place) => path.join(path.dirname(place), HIDDEN)), left = on ? hidden.slice(0, 1) : hidden, there: unknown[] = [];
  for (let round = 0; round < 10; round += 1) {
    assert.throws(() => switchTo(on), (error: Error) => {
      assert.equal(error.message, `Cannot switch ${name}: ENOSPC: refused by the disk${round ? "" : `. Packdeck left its hidden folder${on ? "" : "s"} at ${left.join(" and ")}`}`);
      return true;
    });
    assert.deepEqual([beside(from), beside(to)], [[path.basename(from)], []]);
    there.push([from, to].map((place) => fs.readdirSync(path.dirname(place), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => [entry.name, fs.lstatSync(path.join(entry.parentPath, entry.name)).ino])));
  }
  assert.deepEqual([left.map(isAtRest), there], [left.map(() => true), there.map(() => there[0])]);
  full = false;
  switchTo(on);
  assert.deepEqual([stand(to), fs.existsSync(from), beside(to)], [original, false, [path.basename(to)]]);
});

// Intent: the same choice, "a later try works" when the disk had no room left for the file in the closed folder, or not for its time.
const withoutStamp: Record<string, (t: TestContext) => void> = {
  "has no room for the file in it": (t) => {
    const { openSync } = fs;
    let refusing = 1;
    t.mock.method(fs, "openSync", (file: string, flags?: fs.OpenMode, mode?: fs.Mode) => makesFile(flags) && path.basename(file) === STAMP && refusing-- > 0 ? failWith("ENOSPC") : openSync(file, flags ?? "r", mode));
  },
  "takes no time for that file until a file of the copy is there": (t) => {
    const { futimesSync, openSync } = fs;
    let refusing = true, copy: number | undefined = -1;
    t.mock.method(fs, "openSync", (file: string, flags?: fs.OpenMode, mode?: fs.Mode) => { const handle = openSync(file, flags ?? "r", mode); if (copy && makesFile(flags) && path.basename(file) === "config") copy = handle; return handle; });
    t.mock.method(fs, "futimesSync", (handle: number, ...times: [fs.TimeLike, fs.TimeLike]) => {
      if (handle === copy) { [refusing, copy] = [false, undefined]; failWith("ENOSPC"); }
      return refusing ? failWith("ENOSPC") : futimesSync(handle, ...times);
    });
  },
};
if (process.platform === "linux") for (const on of [false, true]) for (const [what, refuse] of Object.entries(withoutStamp)) moveTest(`a subagent moves ${on ? "back on" : "off"} at the next try after a disk that ${what}`, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked], original = stand(from), before = recorded();
  dropHidden(from);
  dropHidden(to);
  refuse(t);
  assert.throws(() => turn(on), (error: Error) => { assert.equal(reason(error.message), "Cannot switch planner: ENOSPC: refused by the disk"); return true; });
  assert.deepEqual([stand(from), beside(to), recorded()], [original, [], before]);
  turn(on);
  assert.deepEqual([stand(to), fs.existsSync(from)], [original, false]);
});

// Intent: the same choice, "freeing the original obstacle should be enough to retry", where folders hand their group down to what is
// made in them, as in one that several people share: the closed folder takes that on, and is still Packdeck's own.
if (process.platform === "linux") moveTest("a subagent moves to another disk and back again and again between folders that hand their group down", (t) => {
  const { live, parked, turn } = setup(t), original = stand(live), places = [parked, live], closed = places.map((place) => path.join(path.dirname(place), HIDDEN));
  turn(false);
  turn(true);
  for (const place of places) { dropHidden(place); fs.chmodSync(path.dirname(place), 0o2755); }
  let numbers: number[] = [];
  for (let round = 0; round < 4; round += 1) {
    turn(round % 2 === 1);
    assert.deepEqual([stand(places[round % 2]), fs.existsSync(places[1 - round % 2])], [original, false]);
    if (round === 0) numbers = closed.map((folder) => fs.lstatSync(folder).ino);
  }
  assert.deepEqual(closed.map((folder) => [fs.lstatSync(folder).ino, fs.lstatSync(folder).mode & 0o7777]), numbers.map((number) => [number, 0o2000 | CLOSED]));
});

// Intent: the same choice, "refuse without allocating another folder when it cannot be reused safely", for whatever somebody does to
// the closed folder between two moves, from which on they could follow what Packdeck puts in it: Packdeck names it, changes nothing of
// it and moves nothing until it is out of the way.
const between: Record<string, (closed: string) => void> = {
  "looked into it": (closed) => { fs.chmodSync(closed, 0o700); fs.chmodSync(closed, CLOSED); },
  "opened it": (closed) => fs.chmodSync(closed, 0o700),
  "gave it another mode": (closed) => fs.chmodSync(closed, 0o750),
  "added a file": (closed) => fs.writeFileSync(path.join(closed, "notes.md"), "Kept by hand"),
  "removed its file": (closed) => fs.unlinkSync(path.join(closed, STAMP)),
  "put a link in place of its file": (closed) => { fs.unlinkSync(path.join(closed, STAMP)); fs.symlinkSync("../elsewhere.md", path.join(closed, STAMP)); },
  // Opening a pipe waits for its other end.
  "put a pipe in place of its file": (closed) => { fs.unlinkSync(path.join(closed, STAMP)); execFileSync("mkfifo", [path.join(closed, STAMP)]); },
  "gave its file another time": (closed) => fs.utimesSync(path.join(closed, STAMP), new Date(), new Date()),
  "moved it away and back": (closed) => { moveAway(closed); fs.renameSync(`${closed}-moved`, closed); },
  "put another one in its place": (closed) => { moveAway(closed); putAlike(`${closed}-moved`, closed); },
  "put a copy in its place": (closed) => {
    moveAway(closed);
    fs.mkdirSync(closed, { mode: CLOSED });
    fs.cpSync(path.join(`${closed}-moved`, STAMP), path.join(closed, STAMP), { preserveTimestamps: true });
  },
};
if (process.platform === "linux") for (const { on, off } of [{ on: false, off: false }, { on: false, off: true }, { on: true, off: false }]) for (const [what, change] of Object.entries(between)) moveTest(`a subagent switched ${on ? "back on" : "off"} stays where it was once somebody ${what}, the closed folder beside ${off ? "it" : "the new place"}, and moves when that is out of the way`, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  turn(false);
  if (!on) turn(true);
  const [from, to] = on ? [parked, live] : [live, parked], place = off ? from : to, closed = path.join(path.dirname(place), HIDDEN);
  assert.ok(isAtRest(closed));
  // The time that a change gets can be the same as that of one right before it.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  change(closed);
  assert.equal(isAtRest(closed), false);
  const original = stand(from), before = recorded(), theirs = exactly(closed), all = () => fs.readdirSync(path.dirname(place)).sort(), there = all();
  for (let tries = 0; tries < 2; tries += 1) refusesChanged(() => turn(on), "planner", closed);
  assert.deepEqual([exactly(closed), all(), stand(from), recorded()], [theirs, there, original, before]);
  fs.renameSync(closed, `${closed}-theirs`);
  turn(on);
  assert.deepEqual([stand(to), fs.existsSync(from)], [original, false]);
});

// Intent: the same, when it only shows as Packdeck tries out its closed folder that somebody changes something all the time where
// the subagent is, so that Packdeck can no longer tell whether that folder is its own.
if (process.platform === "linux") moveTest("a subagent switched off from a folder where somebody starts to change something all the time stays where it was, the closed folder is named and a later try works", (t) => {
  const { live, parked, recorded, turn } = setup(t), original = stand(live);
  let tried = "", stop = () => {};
  whenHidden(t, live, (made) => { if (!tried) { tried = made; stop = neverQuiet(t, path.dirname(made)); } });
  assert.throws(() => turn(false), (error: Error) => {
    assert.equal(reason(error.message), `Cannot switch planner: ${tried} was moved, changed or replaced, or could not be checked. Packdeck could not clean up its copy of planner. Check ${tried}.`);
    return true;
  });
  stop();
  assert.deepEqual([stand(live), beside(live), beside(parked), recorded()], [original, [path.basename(live)], [], []]);
  turn(false);
  assert.deepEqual([stand(parked), fs.existsSync(live), recorded()], [original, false, ["planner"]]);
});

// Intent: the same choice on a real network disk: Windows shares its own drives with administrators.
const shared = (folder: string) => folder.replace(/^([a-z]):/i, "\\\\localhost\\$1$$");
if (windows && fs.existsSync(shared(process.cwd()))) test("a subagent stays where it was when ~/.packdeck is on a network disk, and the message says why", (t) => {
  const { homes, live, recorded, turn } = setup(t, { packdeck: shared }), original = stand(live);
  assert.throws(() => turn(false), (error: Error) => {
    assert.equal(reason(error.message), `Cannot switch planner: Packdeck could not ${copyIn} ${path.join(homes.packdeck, "disabled", "agents", "gemini", "agents")} (${unknownWhy}), so it moved nothing`);
    return true;
  });
  assert.ok(homes.packdeck.startsWith("\\\\localhost\\"));
  assert.deepEqual([stand(live), under(path.join(homes.packdeck, "disabled")), recorded()], [original, [], []]);
});

// Intent: docs/hooks.md, "both when you switch it off and when you switch it back on", for a subagent an earlier version left on a disk
// of a kind that Packdeck does not know: its way back is to one that it knows.
moveTest("a subagent comes back whole from a disk of an unknown kind", (t) => {
  const { live, parked, recorded, turn } = setup(t);
  const original = stand(live);
  turn(false);
  unknownDisk(t, path.dirname(parked));
  turn(true);
  assert.deepEqual([stand(live), beside(live), fs.existsSync(parked), recorded()], [original, [path.basename(live)], false, []]);
});

// Intent: docs/hooks.md, "with nothing lost", for a folder its owner made read-only as a whole.
if (!windows) moveTest("a subagent whose own folder is read-only moves to another disk and back with its mode", (t) => {
  const { live, parked, recorded, turn } = setup(t);
  t.after(() => { for (const folder of [live, parked]) if (fs.existsSync(folder)) fs.chmodSync(folder, 0o755); });
  fs.chmodSync(live, 0o555);
  const original = stand(live);
  turn(false);
  assert.deepEqual([stand(parked), beside(parked), fs.existsSync(live), recorded()], [original, [path.basename(parked)], false, ["planner"]]);
  turn(true);
  assert.deepEqual([stand(live), beside(live), fs.existsSync(parked), recorded()], [original, [path.basename(live)], false, []]);
});

// Intent: the ruling that Packdeck changes nothing of somebody else, for a mode somebody gives such a folder as soon as it is at its
// place, where anybody can find it: Packdeck has made it writable to move it, and gives it its own mode back only while nobody else
// gave it one.
if (!windows) for (const on of [false, true]) moveTest(`a mode somebody gives the copy of a subagent whose own folder is read-only, switched ${on ? "back on" : "off"}, as it takes its place stays, and a later try works`, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  t.after(() => { for (const folder of [live, parked]) if (fs.existsSync(folder)) fs.chmodSync(folder, 0o755); });
  fs.chmodSync(live, 0o555);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked], original = stand(from), before = recorded(), { renameSync } = fs;
  let given = false;
  t.mock.method(fs, "renameSync", (at: string, place: string) => {
    renameSync(at, place);
    if (!given && path.resolve(place) === to) { given = true; fs.chmodSync(to, 0o700); }
  });
  assert.throws(() => turn(on), (error: Error) => {
    assert.equal(reason(error.message), `Cannot switch planner: ${to} was moved, changed or replaced, or could not be checked. Packdeck left its copy of planner at ${to}. Check it and move it away before you try again`);
    return true;
  });
  assert.deepEqual([fs.lstatSync(to).mode & 0o7777, beside(to), stand(from), recorded()], [0o700, [path.basename(to)], original, before]);
  clearBeside(to);
  turn(on);
  assert.deepEqual([stand(to), fs.existsSync(from)], [original, false]);
});

// Intent: "leaves no partial copy behind", "names the subagent and what was in the way" and "a later try works" when a disk
// fills part way through a file, which then takes a part of it before it refuses the rest.
for (const on of [false, true]) for (const system of systems) for (const name of ["planner", "reviewer"]) moveTest(`nothing stays of ${name === "planner" ? "a subagent" : "a subagent in a single file"} switched ${on ? "back on" : "off"}${system} to a disk that fills part way through a file, and a later try works`, (t) => {
  const { live, file, planner, turn, entries } = single(t);
  const switchTo = name === "planner" ? planner : turn, at = name === "planner" ? live : file;
  onSystem(t, system, live);
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked];
  const original = stand(from), before = entries(), copied = filesInCopy(t), { writeSync } = fs;
  let parts = 0, full = true;
  t.mock.method(fs, "writeSync", (handle: number, part: Buffer, done: number) => {
    if (!full || !copied.has(handle)) return writeSync(handle, part, done);
    if (parts++) failWith("ENOSPC");
    return writeSync(handle, part, done, 5);
  });
  assert.throws(() => switchTo(on), (error: Error) => { assert.equal(reason(error.message), `Cannot switch ${name}: ENOSPC: refused by the disk`); return true; });
  assert.deepEqual([parts, stand(from), beside(to), entries()], [2, original, [], before]);
  full = false;
  switchTo(on);
  assert.deepEqual([stand(to), fs.existsSync(from), beside(to), entries().length], [original, false, [path.basename(to)], on ? 0 : 1]);
});

// Intent: "leaves no partial copy behind, and a later try works" on a disk that has no room for one more name by the time Packdeck
// cleans up, not even for another name of what is there: it takes no such name then, and nobody has to remove anything by hand.
for (const on of [false, true]) for (const system of systems) for (const name of ["planner", "reviewer"]) moveTest(`nothing stays of ${name === "planner" ? "a subagent" : "a subagent in a single file"} switched ${on ? "back on" : "off"}${system} to a disk that has no room for another name from its last file on, and a later try works`, (t) => {
  const { live, file, planner, turn, entries } = single(t), switchTo = name === "planner" ? planner : turn, at = name === "planner" ? live : file;
  onSystem(t, system, live);
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked], original = stand(from), before = entries(), { fchmodSync } = fs;
  let left = name === "planner" ? Object.keys(files).length : 1, full = false;
  const refused: string[] = [], there = (at: string) => path.resolve(at).startsWith(path.dirname(to) + path.sep);
  t.mock.method(fs, "fchmodSync", (handle: number, mode: fs.Mode) => { fchmodSync(handle, mode); if (--left === 0) { full = true; failWith("ENOSPC"); } });
  for (const [call, named] of Object.entries({ mkdirSync: 0, openSync: 0, symlinkSync: 1, linkSync: 1, renameSync: 1 })) {
    const run = fs[call as "openSync"] as (...args: unknown[]) => unknown;
    t.mock.method(fs, call as "openSync", (...args: unknown[]) => {
      if (full && there(String(args[named])) && (call !== "openSync" || makesFile(args[1]))) { refused.push(call); failWith("ENOSPC"); }
      return run(...args) as number;
    });
  }
  assert.throws(() => switchTo(on), (error: Error) => { assert.equal(reason(error.message), `Cannot switch ${name}: ENOSPC: refused by the disk`); return true; });
  assert.deepEqual([full, refused, stand(from), beside(to), entries()], [true, [], original, [], before]);
  full = false;
  switchTo(on);
  assert.deepEqual([stand(to), fs.existsSync(from), beside(to), entries().length], [original, false, [path.basename(to)], on ? 0 : 1]);
});

// Intent: VISION.md, "A file or folder that someone edited by hand is left as it is and named, never overwritten or removed",
// when a disk fills part way through a file on Windows. The times of the file are only final once Packdeck has closed it, so an
// edit right after that, with the length and time it had, shows in nothing but its content, and another stream only in the list of
// them.
const addStream = (file: string, name: string) => { const { atime, mtime } = fs.lstatSync(file); fs.writeFileSync(`${file}:${name}`, "Kept by hand"); fs.utimesSync(file, atime, mtime); };
const afterClosing: { then: string; edit?: (file: string) => void }[] = [
  { then: "is removed" },
  { then: "stays and is named when somebody adds a stream to it as it is closed", edit: (file) => addStream(file, "notes") },
  { then: "stays and is named when somebody marks it as from the web as it is closed", edit: (file) => addStream(file, "Zone.Identifier") },
  { then: "stays and is named when somebody edits it as it is closed", edit: rewriteAlike },
  { then: "stays and is named when somebody makes it read-only as it is closed", edit: (file) => fs.chmodSync(file, 0o444) },
];
for (const on of [false, true]) for (const { then, edit } of afterClosing) for (const name of ["planner", "reviewer"]) moveTest(`the unfinished copy of ${name === "planner" ? "a subagent" : "a subagent in a single file"} switched ${on ? "back on" : "off"} on Windows ${then}, and a later try works`, (t) => {
  const { live, file, planner, turn, entries } = single(t), switchTo = name === "planner" ? planner : turn, at = name === "planner" ? live : file;
  let full = false, unfinished = { handle: -1, copy: "" }, theirs: unknown;
  onSystem(t, " on Windows", live);
  const original = stand(at);
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked], before = entries(), copied = filesInCopy(t), { closeSync, writeSync } = fs;
  full = true;
  t.mock.method(fs, "writeSync", (handle: number, part: Buffer, done: number) => {
    const copy = copied.get(handle);
    if (!full || !copy) return writeSync(handle, part, done);
    if (done) failWith("ENOSPC");
    unfinished = { handle, copy };
    return writeSync(handle, part, done, 5);
  });
  t.mock.method(fs, "closeSync", (handle: number) => {
    closeSync(handle);
    if (!full || handle !== unfinished.handle) return;
    full = false;
    edit?.(unfinished.copy);
    theirs = stand(unfinished.copy);
  });
  assert.throws(() => switchTo(on), (error: Error) => { assert.equal(reason(error.message), `Cannot switch ${name}: ENOSPC: refused by the disk${edit ? `. Packdeck could not clean up its copy of ${name}. Check ${unfinished.copy}.` : ""}`); return true; });
  assert.deepEqual([full, stand(from), entries(), beside(to).length], [false, original, before, edit ? 1 : 0]);
  if (edit) {
    assert.deepEqual(stand(unfinished.copy), theirs);
    fs.chmodSync(unfinished.copy, 0o644);
    clearBeside(to);
  }
  switchTo(on);
  assert.deepEqual([stand(to), beside(to), fs.existsSync(from), entries().length], [original, [path.basename(to)], false, on ? 0 : 1]);
});

// Intent: the same, for a file of a copy that gets finished, where neither its time nor the scan of the subagent shows the edit. The
// copy does not take its place, where Packdeck could no longer take it away.
for (const on of [false, true]) moveTest(`a file in the copy of a subagent switched ${on ? "back on" : "off"} on Windows that somebody edits as Packdeck closes it stays and is named, and a later try works`, (t) => {
  const { live, parked, recorded, turn } = setupOn(t, " on Windows");
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked], original = stand(from), before = recorded(), { closeSync, openSync } = fs;
  let edited = "", handle = -1, theirs: unknown;
  t.mock.method(fs, "openSync", (file: string, flags?: fs.OpenMode, mode?: fs.Mode) => {
    const opened = openSync(file, flags ?? "r", mode);
    if (!edited && makesFile(flags) && path.basename(file) === "config") [edited, handle] = [path.resolve(file), opened];
    return opened;
  });
  t.mock.method(fs, "closeSync", (closed: number) => {
    closeSync(closed);
    if (closed !== handle) return;
    handle = -1;
    rewriteAlike(edited);
    theirs = stand(edited);
  });
  assert.throws(() => turn(on), (error: Error) => {
    assert.equal(reason(error.message), `Cannot switch planner: ${edited} was moved, changed or replaced, or could not be checked. Packdeck could not clean up its copy of planner. Check ${edited}.`);
    return true;
  });
  assert.deepEqual([stand(edited), stand(from), fs.existsSync(to), recorded()], [theirs, original, false, before]);
  turn(on);
  assert.deepEqual([stand(to), under(from)], [original, []]);
});

// Intent: the ruling "refuse only moves Packdeck cannot verify" and the choice to stop before copying where Packdeck cannot protect
// what others put there, on macOS, which has neither what Packdeck uses on Linux nor what it uses on Windows.
if (!windows) for (const on of [false, true]) test(`a subagent and one in a single file switched ${on ? "back on" : "off"} on macOS stay where they were, and the message says why`, (t) => {
  const { homes, live, file, planner, turn, entries } = single(t), originals = [stand(live), stand(file)];
  // They were switched off while ~/.packdeck was on the same disk, which works everywhere.
  if (on) { restore(t); planner(false); turn(false); onAnotherDisk(t, homes.packdeck); }
  const places = on ? ["planner", "reviewer"].map((name) => entries().find((entry) => entry.name === name)!.quarantinePath) : [live, file], before = entries();
  asOn(t, "darwin");
  for (const [name, switchTo] of [["planner", planner], ["reviewer", turn]] as const) {
    assert.throws(() => switchTo(on), (error: Error) => { assert.match(reason(error.message), new RegExp(`^Cannot switch ${name}: Packdeck could not ${copyIn} \\S+agents \\(${unknownWhy}\\), so it moved nothing$`)); return true; });
  }
  assert.deepEqual([places.map(stand), entries(), on ? [live, file].flatMap(beside) : under(path.join(homes.packdeck, "disabled"))], [originals, before, []]);
});

// Intent: docs/hooks.md, "with nothing lost", for times from before 1970, which Node takes for the current one when they are
// numbers. Node does not promise to keep them on Windows.
if (!windows) moveTest("a subagent and one in a single file from before 1970 move to another disk and back with their times", (t) => {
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
});

// Intent: "names the subagent and what was in the way, leaves no partial copy behind, and a later try works" when the program that
// makes, names and removes entries for Packdeck on Windows is not there.
if (windows) for (const on of [false, true]) test(`a subagent switched ${on ? "back on" : "off"} on Windows without PowerShell stays where it was, and a later try works`, (t) => {
  const { homes, live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded(), { SystemRoot } = process.env;
  process.env.SystemRoot = homes.packdeck;
  try {
    assert.throws(() => turn(on), /^PackdeckError: Cannot switch planner: Packdeck could not make sure that nobody else changes its copy in \S+agents \(spawnSync .*powershell\.exe ENOENT\), so it moved nothing$/);
  } finally {
    process.env.SystemRoot = SystemRoot;
  }
  assert.deepEqual([stand(from), beside(to), recorded()], [original, [], before]);
  turn(on);
  assert.deepEqual([stand(to), under(from), recorded()], [original, [], on ? [] : ["planner"]]);
});

// Intent: docs/hooks.md, "with nothing lost", for what Windows notes on a file from the web, by which it warns before it runs one.
moveTest("a subagent and one in a single file move to another disk and back with the mark Windows gives files from the web", (t) => {
  const { live, file, planner, turn, entries } = single(t);
  onSystem(t, " on Windows", live);
  const mark = "[ZoneTransfer]\r\nZoneId=3\r\n", hook = path.join(".git", "hooks", "pre-commit");
  for (const at of [path.join(live, hook), file]) fs.writeFileSync(`${at}:Zone.Identifier`, mark);
  setTimes(live);
  fs.utimesSync(file, new Date(2026, 2, 1), new Date(2026, 2, 1));
  const originals = [stand(live), stand(file)], marks = (folder: string, one: string) => [path.join(folder, hook), one].map((at) => fs.readFileSync(`${at}:Zone.Identifier`, "utf8"));
  planner(false);
  turn(false);
  const [folder, one] = ["planner", "reviewer"].map((name) => entries().find((entry) => entry.name === name)!.quarantinePath);
  assert.deepEqual([stand(folder), stand(one), marks(folder, one)], [...originals, [mark, mark]]);
  planner(true);
  turn(true);
  assert.deepEqual([stand(live), stand(file), marks(live, file), entries()], [...originals, [mark, mark], []]);
});

// Intent: docs/hooks.md, "with nothing lost", for a file with that mark and a disk that cannot keep it, on which Windows finds no
// such stream, or that is full by then.
for (const on of [false, true]) for (const full of [false, true]) moveTest(`a subagent in a single file from the web switched ${on ? "back on" : "off"} on Windows stays where it was when the other disk ${full ? "is full by" : "cannot keep"} its mark, and moves once it has none`, (t) => {
  const { file, turn, entries } = single(t);
  asOnWindows(t);
  const original = stand(file), { writeFileSync } = fs;
  if (on) turn(false);
  const from = on ? entries()[0].quarantinePath : file, before = entries();
  addStream(from, "Zone.Identifier");
  t.mock.method(fs, "writeFileSync", (at: fs.PathOrFileDescriptor, text: string | Buffer, options?: fs.WriteFileOptions) => {
    if (!String(at).endsWith(":Zone.Identifier")) return writeFileSync(at, text, options);
    if (full) writeFileSync(at, text.slice(0, 5), options);
    failWith(full ? "ENOSPC" : "ENOENT");
  });
  let hidden = "";
  const { openSync } = fs;
  t.mock.method(fs, "openSync", (at: string, flags?: fs.OpenMode, mode?: fs.Mode) => { if (makesFile(flags) && isInCopy(at)) hidden = path.dirname(path.resolve(at)); return openSync(at, flags ?? "r", mode); });
  assert.throws(() => turn(on), (error: Error) => { assert.equal(reason(error.message), `Cannot switch reviewer: ${full ? "ENOSPC: refused by the disk" : `Packdeck cannot copy ${from} to another disk with all that Windows keeps with it (the mark that it came from the web), so it moved nothing`}`); return true; });
  assert.ok(hidden);
  assert.deepEqual([stand(from), entries(), fs.readdirSync(hidden)], [original, before, []]);
  const { atime, mtime } = fs.lstatSync(from);
  fs.unlinkSync(`${from}:Zone.Identifier`);
  fs.utimesSync(from, atime, mtime);
  turn(on);
  assert.deepEqual([stand(on ? file : entries()[0].quarantinePath), fs.existsSync(from), entries().length], [original, false, on ? 0 : 1]);
});

// Intent: docs/hooks.md, "with nothing lost", for what else Windows keeps with a file: more text or data in a stream of its own, and
// that it is hidden or a part of the system. Elsewhere PowerShell is answered for, as it answers there.
const extras: { what: string; put: (file: string) => void; take: (file: string) => void }[] = [
  { what: "the stream notes für später", put: (file) => fs.writeFileSync(`${file}:notes für später`, "Kept by hand"), take: (file) => fs.unlinkSync(`${file}:notes für später`) },
  ...[["Hidden", "h"], ["System", "s"]].map(([what, letter]) => ({ what, put: (file: string) => void execFileSync("attrib", [`+${letter}`, file]), take: (file: string) => void execFileSync("attrib", [`-${letter}`, file]) })),
];
for (const on of [false, true]) for (const { what, put, take } of extras) for (const name of ["planner", "reviewer"]) moveTest(`${name === "planner" ? "a subagent" : "a subagent in a single file"} switched ${on ? "back on" : "off"} on Windows stays where it was when a copy would lose what Windows keeps with a file (${what}), and moves once it has none`, (t) => {
  const { homes, live, file, planner, turn, entries } = single(t), kept = new Map<string, string>(), folder = name === "planner";
  const switchTo = folder ? planner : turn, at = folder ? live : file, inside = folder ? path.join("references", "stil für 日本.md") : "";
  if (inside) fs.writeFileSync(path.join(live, inside), "Eine Zeile je Änderung.\n");
  onSystem(t, " on Windows", live, (holds) => kept.get(holds));
  const original = stand(at);
  if (on) switchTo(false);
  const from = on ? entries()[0].quarantinePath : at, holds = path.join(from, inside), before = entries(), { atime, mtime } = fs.lstatSync(holds);
  if (windows || what.startsWith("the stream")) put(holds); else kept.set(holds, what);
  assert.throws(() => switchTo(on), (error: Error) => { assert.equal(reason(error.message), `Cannot switch ${name}: Packdeck cannot copy ${holds} to another disk with all that Windows keeps with it (${what}), so it moved nothing`); return true; });
  if (windows || what.startsWith("the stream")) take(holds); else kept.delete(holds);
  fs.utimesSync(holds, atime, mtime);
  assert.deepEqual([stand(from), entries(), on ? beside(at) : under(path.join(homes.packdeck, "disabled"))], [original, before, []]);
  switchTo(on);
  assert.deepEqual([stand(on ? at : entries()[0].quarantinePath), fs.existsSync(from), entries().length], [original, false, on ? 0 : 1]);
});

// Intent: the ruling "refuse only moves Packdeck cannot verify", when PowerShell gives no answer or may not run what Packdeck needs,
// as on a PC that a company limits to programs it knows.
type Unanswered = { when: string; what: Asked["what"]; told: string; says: (from: string, to: string) => string };
const unanswered: Unanswered[] = [
  { when: "PowerShell does not tell what Windows keeps with it", what: "extras", told: "", says: (from) => `Packdeck could not find out what else Windows keeps with ${from} (PowerShell did not tell), so it moved nothing` },
  { when: "PowerShell does not answer", what: "disk", told: "", says: (_, to) => `Packdeck could not ${copyIn} ${path.dirname(to)} (PowerShell did not answer), so it moved nothing` },
  // Two entries can have one number on ReFS, and on the others the number of one goes by where its name is.
  ...["UDF", "ReFS", "FAT32", "exFAT"].map((kind): Unanswered => ({ when: `the other disk is of the kind ${kind}`, what: "disk", told: `${kind}\r\ndone\r\n`, says: (_, to) => `Packdeck could not ${copyIn} ${path.dirname(to)} (${unknownWhy}), so it moved nothing` })),
  { when: "Windows limits PowerShell", what: "disk", told: "limited\r\n", says: (_, to) => `Packdeck could not ${copyIn} ${path.dirname(to)} (Windows limits PowerShell on this PC), so it moved nothing` },
];
for (const on of [false, true]) for (const { when, what, told, says } of unanswered) for (const name of ["planner", "reviewer"]) moveTest(`${name === "planner" ? "a subagent" : "a subagent in a single file"} switched ${on ? "back on" : "off"} on Windows stays where it was when ${when}, and a later try works`, (t) => {
  const { live, file, planner, turn, entries } = single(t), switchTo = name === "planner" ? planner : turn, at = name === "planner" ? live : file;
  onSystem(t, " on Windows", live);
  const original = stand(at);
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked], before = entries();
  let silent = true;
  forPowerShell(t, (asked) => silent && asked.what === what ? told : undefined);
  assert.throws(() => switchTo(on), (error: Error) => { assert.equal(reason(error.message), `Cannot switch ${name}: ${says(from, to)}`); return true; });
  assert.deepEqual([stand(from), beside(to), entries()], [original, [], before]);
  silent = false;
  switchTo(on);
  assert.deepEqual([stand(to), fs.existsSync(from), entries().length], [original, false, on ? 0 : 1]);
});

// Intent: the ruling that Packdeck does nothing to what somebody else put in place of what it noted, for the folder that a copy goes to,
// or back to: somebody puts another one there right before PowerShell tells what kind of disk it is on.
for (const { on, off } of [{ on: false, off: false }, { on: false, off: true }, { on: true, off: false }]) moveTest(`a folder somebody puts in place of the one ${off ? "a subagent would come back to" : `a subagent switched ${on ? "back on" : "off"} goes to`} as Windows tells its disk stays as it is, and a later try works`, (t) => {
  const { live, parked, recorded, turn } = setupOn(t, " on Windows");
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked], original = stand(from), before = recorded(), theirs = path.dirname(off ? from : to);
  let put: unknown;
  forPowerShell(t, ({ what, rows }) => {
    if (what === "disk" && !put && rows[0][0] === theirs) {
      moveAway(theirs);
      fs.mkdirSync(theirs);
      put = exactly(theirs);
    }
    return undefined;
  });
  assert.throws(() => turn(on), (error: Error) => {
    assert.equal(reason(error.message), `Cannot switch planner: Packdeck could not ${off ? putBack : copyIn} ${theirs}${off ? " later" : ""} (it was changed or replaced), so it moved nothing`);
    return true;
  });
  assert.deepEqual([exactly(theirs), recorded()], [put, before]);
  fs.rmdirSync(theirs);
  fs.renameSync(`${theirs}-moved`, theirs);
  assert.deepEqual(stand(from), original);
  turn(on);
  assert.deepEqual([stand(to), under(from)], [original, []]);
});

// Intent: the same ruling, right before PowerShell makes the copy's folders on Windows: the replacement stays empty and is named.
for (const on of [false, true]) moveTest(`a folder somebody puts in place of the one a subagent switched ${on ? "back on" : "off"} goes to as Windows makes its folders stays as it is, and a later try works`, (t) => {
  const { live, parked, recorded, turn } = setupOn(t, " on Windows");
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked], original = stand(from), before = recorded(), theirs = path.dirname(to);
  let put: unknown;
  forPowerShell(t, ({ what, rows }) => {
    if (what === "make" && !put && rows[0][0] === theirs) {
      moveAway(theirs);
      fs.mkdirSync(theirs);
      put = exactly(theirs);
    }
    return undefined;
  });
  assert.throws(() => turn(on), (error: Error) => {
    assert.equal(reason(error.message), `Cannot switch planner: ${theirs} was moved, changed or replaced, or could not be checked`);
    return true;
  });
  assert.deepEqual([exactly(theirs), recorded()], [put, before]);
  fs.rmdirSync(theirs);
  fs.renameSync(`${theirs}-moved`, theirs);
  assert.deepEqual(stand(from), original);
  turn(on);
  assert.deepEqual([stand(to), under(from)], [original, []]);
});

// Intent: "names the subagent and what was in the way, leaves no partial copy behind, and a later try works", when a folder of
// Windows that tells apart names that differ only in case, as one of Linux on that PC does, goes to one that does not. Only Linux
// can stand in for the first.
if (process.platform === "linux") for (const on of [false, true]) for (const what of ["folders", "files"]) moveTest(`a subagent with two ${what} whose names differ only in case, switched ${on ? "back on" : "off"} on Windows, stays where it was, and a later try works`, (t) => {
  const { homes, live, parked, recorded, turn } = setup(t);
  const tellApart = ignoresCase(t, on ? path.dirname(live) : homes.packdeck);
  onSystem(t, " on Windows", live);
  for (const name of ["Fix", "fix"]) {
    const file = path.join(live, "references", name);
    if (what === "folders") fs.mkdirSync(file);
    fs.writeFileSync(what === "folders" ? path.join(file, "notes.md") : file, name);
  }
  setTimes(live);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked], original = stand(from), before = recorded(), second = path.join(from, "references", "fix");
  assert.throws(() => turn(on), (error: Error) => { assert.equal(reason(error.message), `Cannot switch planner: ${second} and something beside it have the same name on the other disk, which may ignore case`); return true; });
  assert.deepEqual([stand(from), beside(to), recorded()], [original, [], before]);
  tellApart();
  turn(on);
  assert.deepEqual([stand(to), under(from)], [original, []]);
});

// Intent: "leaves no partial copy behind": PowerShell can end late, or be ended, right after it gave the copy its place.
for (const on of [false, true]) for (const name of ["planner", "reviewer"]) moveTest(`${name === "planner" ? "a subagent" : "a subagent in a single file"} is switched ${on ? "back on" : "off"} on Windows when PowerShell ends without an answer right after its copy took its place`, (t) => {
  const { live, file, planner, turn, entries } = single(t), switchTo = name === "planner" ? planner : turn, at = name === "planner" ? live : file;
  onSystem(t, " on Windows", live);
  const original = stand(at);
  switchTo(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) switchTo(true);
  const [from, to] = on ? [parked, at] : [at, parked];
  let ended = 0;
  afterPowerShell(t, ({ what }) => { if (what === "name") { ended += 1; return ""; } });
  switchTo(on);
  assert.deepEqual([ended, stand(to), beside(to), fs.existsSync(from), entries().length], [1, original, [path.basename(to)], false, on ? 0 : 1]);
});

// Intent: the ruling that Packdeck protects replacements, when somebody replaces the finished copy on Windows right before
// PowerShell would give it its place.
for (const on of [false, true]) moveTest(`a folder somebody puts in place of the finished copy of a subagent switched ${on ? "back on" : "off"} on Windows is not moved to its place, and a later try works`, (t) => {
  const { live, parked, recorded, turn } = setupOn(t, " on Windows");
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked], original = stand(from), before = recorded();
  let theirs = "", put: unknown;
  const look = () => [fs.lstatSync(theirs, { bigint: true }).ino, stand(theirs)];
  forPowerShell(t, ({ what, rows }) => {
    if (what === "name" && !theirs) {
      theirs = rows[0][0];
      moveAway(theirs);
      putAlike(`${theirs}-moved`, theirs);
      put = look();
    }
    return undefined;
  });
  assert.throws(() => turn(on), (error: Error) => {
    assert.equal(reason(error.message), `Cannot switch planner: ${theirs} was moved, changed or replaced, or could not be checked. Packdeck could not clean up its copy of planner. Check ${theirs}.`);
    return true;
  });
  assert.deepEqual([look(), stand(from), fs.existsSync(to), recorded()], [put, original, false, before]);
  turn(on);
  assert.deepEqual([stand(to), under(from)], [original, []]);
});

// Intent: the choice to stop before copying where Packdeck cannot protect what others put there: Windows has no way to make a link
// so that Packdeck could tell it from another one that somebody puts there.
moveTest("a subagent with a link in it stays where it was on Windows, the message names the link, and it moves without that", (t) => {
  const { live, parked, recorded, turn } = setupOn(t, " on Windows"), link = path.join(live, "references", "shared");
  fs.symlinkSync(path.join(live, "templates"), link, "junction");
  setTimes(live);
  const original = stand(live);
  assert.throws(() => turn(false), (error: Error) => { assert.equal(reason(error.message), `Cannot switch planner: ${link} is a link, and on Windows Packdeck copies no folder with a link in it to another disk`); return true; });
  assert.deepEqual([stand(live), beside(parked), recorded()], [original, [], []]);
  fs.unlinkSync(link);
  turn(false);
  assert.deepEqual([under(parked), fs.existsSync(live), recorded()], [Object.keys(files).sort(), false, ["planner"]]);
});

// Intent: "leaves no partial copy behind, and a later try works" when Packdeck is stopped before the copy is finished: the
// place is free, and only a hidden folder that no list of subagents shows is left beside it.
for (const on of [false, true]) moveTest(`a subagent stays whole when Packdeck is stopped part way through its move ${on ? "back on" : "off"}, and the next try works`, (t) => {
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
  const [name, ...others] = beside(to), hidden = path.join(path.dirname(to), name);
  assert.deepEqual([stand(from), recorded(), others, agents()], [original, before, [], listed]);
  turn(on);
  assert.deepEqual([stand(to), beside(to).sort(), under(from), recorded()], [original, [name, path.basename(to)].sort(), [], on ? [] : ["planner"]]);
  // On Linux the hidden folder is a closed one, which its owner can open.
  if (!windows) fs.chmodSync(hidden, 0o700);
  assert.equal(under(hidden).filter((name) => Object.keys(files).some((file) => name.endsWith(file))).length, 2);
});

// Intent: "leaves no partial copy behind, and a later try works" on a disk that fills. Bounded check of it on the real
// engine. Entries: the switch is refused, with nothing at the place, for every number from none to one less than the copy
// takes. Folders: the same, since a full disk can still have an entry for an empty file but no block for a folder. Bytes are
// sampled: it is refused for every multiple of the smallest file's size below what the files take, and for one byte less than
// they take. With room for exactly the entries, the folders or the bytes, it works. On Windows PowerShell makes the folders, out of
// reach of a stand-in, so there it is bytes only.
for (const on of [false, true]) moveTest(`a subagent switched ${on ? "back on" : "off"} leaves nothing on a disk with room for ${windows ? "" : "too few entries or folders, or for "}sampled numbers of too few bytes, and works with just enough`, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded();
  const disk = path.dirname(to) + path.sep;
  const room = { entries: Infinity, folders: Infinity, bytes: Infinity };
  const made = new Set<string>();
  // On Linux nobody can list what is in the closed folder.
  const used = () => [...made].flatMap((file) => fs.lstatSync(file, { throwIfNoEntry: false }) ?? []);
  const isOn = (file: string) => path.resolve(file).startsWith(disk);
  const take = (at: string, folder = false) => {
    if (!isOn(at)) return;
    const there = used();
    if (there.length + 1 > room.entries || (folder && there.filter((info) => info.isDirectory()).length + 1 > room.folders)) failWith("ENOSPC");
    made.add(path.resolve(at));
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
  // The closed folder is one more, and so is the file in it.
  const enough = { entries: 3 + (fs.readdirSync(from, { recursive: true })).length, folders: 2 + 5, bytes: texts.reduce((sum, each) => sum + each) };
  for (const [what, step] of [["entries", 1], ["folders", 1], ["bytes", Math.min(...texts)]] as const) {
    if (windows && what !== "bytes") continue;
    const tooLittle = Array.from({ length: Math.ceil(enough[what] / step) }, (_, i) => i * step);
    for (const amount of new Set([...tooLittle, enough[what] - 1])) {
      room[what] = amount;
      const label = `room for ${amount} of ${enough[what]} ${what}`;
      assert.throws(() => turn(on), (error: Error) => { assert.match(reason(error.message), /^Cannot switch planner: ENOSPC: refused by the disk$/, label); return true; }, label);
      assert.deepEqual([stand(from), beside(to), recorded()], [original, [], before], label);
      clearBeside(to);
    }
    room[what] = enough[what];
    turn(on);
    assert.deepEqual([stand(to), beside(to), under(from), recorded()], [original, [path.basename(to)], [], on ? [] : ["planner"]]);
    room[what] = Infinity;
    turn(!on);
    clearBeside(to);
  }
});

// Intent: docs/hooks.md, "with nothing lost": the original is the only whole one until all of it is at the place. Bounded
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
for (const on of [false, true]) moveTest(`a subagent switched ${on ? "back on" : "off"} keeps its original unless all of it is at the other place`, (t) => {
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
      assert.match(reason(error.message), new RegExp(`^Cannot switch planner: ${changed}\\. ${stays}`), label);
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
for (const on of [false, true]) moveTest(`a subagent switched ${on ? "back on" : "off"} whose original cannot be removed is switched and both places are named`, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from);
  const { rmSync } = fs;
  t.mock.method(fs, "rmSync", (file: string, options: fs.RmOptions) => file === from ? failWith("EIO") : rmSync(file, options));
  assert.throws(() => turn(on), (error: Error) => {
    assert.equal(reason(error.message), `planner is ${on ? "switched back on" : "recorded as switched off"} at ${to}, but removal of ${from} did not finish: EIO: refused by the disk`);
    return true;
  });
  assert.deepEqual([stand(to), beside(to), stand(from), recorded()], [original, [path.basename(to)], original, on ? [] : ["planner"]]);
});

// Intent: "nothing lost" for a subagent cloned from a repository, whose .git may hold a file Node refuses to read in one
// piece, as it does above 2 GB. Here it refuses from 2 MB on.
for (const on of [false, true]) moveTest(`a subagent with a file too large to read in one piece is switched ${on ? "back on" : "off"}, unless the end of that file changed meanwhile`, (t) => {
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
  assert.throws(() => turn(on), (error: Error) => { assert.match(reason(error.message), new RegExp(`^Cannot switch planner: \\S+release-notes changed while Packdeck moved it\\. ${stays}`)); return true; });
  limited = false;
  assert.deepEqual([change, stand(from), recorded()], [undefined, original, before]);
  setModes(to, 0o755);
  fs.rmSync(to, { recursive: true });
  limited = true;
  turn(on);
  limited = false;
  assert.deepEqual([stand(to), under(from), recorded()], [original, [], on ? [] : ["planner"]]);
});

// Intent: Packdeck reaches what it keeps through plain folders only. Here only the folder above the switched-off one becomes
// a link, while that one and its copy stay as they were.
moveTest("a subagent switched back on keeps the switched-off folder when the folder above it became a link meanwhile", (t) => {
  const { homes, live, parked, recorded, turn } = setup(t);
  turn(false);
  const original = stand(parked), above = path.dirname(parked);
  let change: (() => void) | undefined = () => { moveAway(above); fs.symlinkSync(`${above}-moved`, above, "junction"); };
  aroundRecord(t, homes.packdeck, () => {}, () => { const hand = change; change = undefined; hand?.(); });
  assert.throws(() => turn(true), (error: Error) => { assert.match(reason(error.message), new RegExp(`\\bplanner\\b.*not reached through a plain directory\\. ${stays}`)); return true; });
  assert.deepEqual([change, stand(parked), stand(live), recorded()], [undefined, original, original, ["planner"]]);
});

// Intent: "names the subagent and what was in the way". Packdeck names what it writes from the folder it is in, and the system then
// names it so in its error. The closed folder that is there already does not hide that until the copy is made.
for (const on of [false, true]) for (const name of ["planner", "reviewer"]) moveTest(`${name === "planner" ? "a subagent" : "a subagent in a single file"} switched ${on ? "back on" : "off"} to a folder nobody may write in names that folder, and a later try works`, { skip: windows && "POSIX access bits to close a folder for writing" }, (t) => {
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
    assert.throws(() => switchTo(on), (error: Error) => { message = reason(error.message); return true; });
    assert.deepEqual(look(), there);
  } finally {
    fs.chmodSync(folder, 0o755);
  }
  assert.equal(message, `Cannot switch ${name}: EACCES: permission denied, access '${folder}'`);
  assert.deepEqual([stand(from), beside(to), entries()], [original, [], before]);
  switchTo(on);
  assert.deepEqual([stand(to), fs.existsSync(from)], [original, false]);
});

// Intent: "names the subagent and what was in the way", when the disk refuses to remove the copy again. On Windows PowerShell removes
// it, out of reach of a stand-in for these calls, and a test above has Windows refuse that.
if (!windows) moveTest("a hidden copy of a subagent that cannot be removed again is named", (t) => {
  const { live, parked, turn } = setup(t), copied = filesInCopy(t), { writeSync } = fs;
  let full = false;
  t.mock.method(fs, "writeSync", (handle: number, part: Buffer, done: number) => {
    if (!copied.has(handle)) return writeSync(handle, part, done);
    full = true;
    failWith("ENOSPC");
  });
  for (const call of ["unlinkSync", "rmdirSync"] as const) {
    const run = fs[call];
    t.mock.method(fs, call, (file: string) => full ? failWith("EIO") : run(file));
  }
  let message = "";
  assert.throws(() => turn(false), (error: Error) => { message = reason(error.message); return true; });
  const closed = path.join(path.dirname(parked), HIDDEN);
  assert.deepEqual([beside(parked), under(live)], [[HIDDEN], whole]);
  fs.chmodSync(closed, 0o700);
  const copies = fs.readdirSync(closed).filter((name) => name !== STAMP);
  assert.equal(copies.length, 1);
  assert.ok(message.startsWith(`Cannot switch planner: ENOSPC: refused by the disk. Packdeck could not clean up its copy of planner. Check ${path.join(closed, ...copies)}`), message);
});

// Intent: the ruling "refuse only moves Packdeck cannot verify", for a disk that does not tell files apart, on which Packdeck
// could never say which copy is its own.
for (const system of systems) moveTest(`a subagent${system} stays where it was when the other disk does not tell files apart, and nothing is made there`, (t) => {
  const { homes, live, parked, recorded, turn } = setupOn(t, system), original = stand(live);
  const { lstatSync } = fs;
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const info = lstatSync(file, options);
    if (options?.bigint && path.resolve(file).startsWith(homes.packdeck + path.sep)) (info as fs.BigIntStats).ino = 0n;
    return info;
  });
  assert.throws(() => turn(false), (error: Error) => { assert.equal(reason(error.message), `Cannot switch planner: ${path.dirname(parked)} was moved, changed or replaced, or could not be checked`); return true; });
  assert.deepEqual([stand(live), under(path.join(homes.packdeck, "disabled")), recorded()], [original, [], []]);
});

// Intent: docs/hooks.md, "with nothing lost", for a subagent cloned with Git, which makes its objects read-only, and for an empty
// folder that can be listed and not entered. Windows can refuse to change or remove such a file.
moveTest("a subagent with a read-only Git object and an empty folder that nobody may enter moves to another disk and back with nothing lost", (t) => {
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
moveTest("a subagent moves to another disk when the mode of a folder in it cannot be changed and need not be", { skip: windows && "POSIX access bits to make a folder read-only" }, (t) => {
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

// Intent: docs/hooks.md, "Standalone files ... move to quarantine in ~/.packdeck/disabled with nothing lost": they share the copy.
// A disk that has room for the file once has enough.
moveTest("a subagent in a single file moves to another disk and back with nothing lost, and never onto a file made there meanwhile", (t) => {
  const { homes, file, turn, entries } = single(t);
  const original = stand(file);
  const { openSync, renameSync } = fs;
  let recordable = true, copies = 0;
  t.mock.method(fs, "openSync", (at: string, flags: string, mode?: number) => {
    if (makesFile(flags) && isCopy(at)) copies += 1;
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
  assert.equal(copies, 2);

  recordable = false;
  assert.throws(() => turn(false), (error: Error) => { assert.equal(reason(error.message), `Cannot switch reviewer: ENOSPC: refused by the disk. Packdeck left its copy of reviewer at ${place}. Check it and move it away before you try again`); return true; });
  assert.deepEqual([stand(file), stand(place), beside(place)], [original, original, [path.basename(place)]]);
  fs.rmSync(place);

  recordable = true;
  afterLastLook(t, place, () => fs.writeFileSync(place, "Kept by hand"));
  assert.throws(() => turn(false), (error: Error) => { assert.equal(reason(error.message), `Cannot switch reviewer: ${place} already exists`); return true; });
  assert.deepEqual([beside(place), fs.readFileSync(place, "utf8"), stand(file), entries()], [[path.basename(place)], "Kept by hand", original, []]);
});

// Intent: the ruling "refuse before copying where Packdeck cannot use verified placement, and do not switch a subagent off when the same
// route cannot bring it back": on Linux Packdeck gives a single file its place by a second name, which replaces nothing, so a disk or a
// policy that gives a file none stops it before it has written anything of the subagent. A folder needs no second name.
if (process.platform === "linux") for (const { way, on, off, refused } of [
  { way: "off to a disk without hard links", on: false, off: false, refused: copyIn },
  { way: "off from a disk without hard links", on: false, off: true, refused: putBack },
  { way: "back on to a disk without hard links", on: true, off: false, refused: copyIn },
]) moveTest(`a subagent in a single file switched ${way} stays where it was, nothing of it is copied and a later try works`, (t) => {
  const { live, file, planner, turn, entries } = single(t), original = stand(file);
  turn(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) turn(true);
  const [from, to] = on ? [parked, file] : [file, parked], before = entries(), there = path.dirname(off ? from : to), copied = filesInCopy(t), { linkSync, writeSync } = fs;
  let refuses = (place: string) => path.resolve(place).startsWith(there + path.sep), written = 0;
  t.mock.method(fs, "linkSync", (at: string, place: string) => refuses(place) ? failWith("EPERM") : linkSync(at, place));
  t.mock.method(fs, "writeSync", (handle: number, part: Buffer, done: number) => { if (copied.has(handle)) written += 1; return writeSync(handle, part, done); });
  assert.throws(() => turn(on), (error: Error) => { assert.equal(reason(error.message), `Cannot switch reviewer: Packdeck could not ${refused} ${there}${off ? " later" : ""} (a file cannot get a second name there, EPERM), so it moved nothing`); return true; });
  assert.deepEqual([written, stand(from), beside(from), beside(to), entries()], [0, original, [path.basename(from)], [], before]);
  refuses = () => true;
  const whole = stand(live);
  planner(false);
  planner(true);
  assert.deepEqual(stand(live), whole);
  refuses = () => false;
  turn(on);
  assert.deepEqual([stand(to), beside(to), fs.existsSync(from), entries().length], [original, ["reviewer.md"], false, on ? 0 : 1]);
});

// Intent: VISION.md, "A file or folder that someone edited by hand is left as it is and named, never overwritten or
// removed", also when it takes the place of the copy of a single file right after Packdeck made what is hidden or gave the copy
// its place, or just before the switch is recorded.
const replaced = /^Cannot switch reviewer: \S+reviewer\.md changed while Packdeck moved it\. Packdeck no longer finds its copy of reviewer at \S+reviewer\.md, and left what is there as it is$/;
const swaps: { when: string; systems: string[]; says: RegExp; at: (t: TestContext, home: string, to: string, swap: (place: string) => void) => void }[] = [
  // Windows moves no file that Packdeck has opened for itself alone.
  { when: "as soon as what is hidden is made", systems: systems.filter((system) => !windows && !system), says: leftHidden, at: (t, _, to, swap) => whenHidden(t, to, swap) },
  { when: "as soon as it is at its place", systems, says: replaced, at: (t, _, to, swap) => {
    if (process.platform === "win32") return afterPowerShell(t, ({ what }) => { if (what === "name") swap(to); });
    const { linkSync } = fs;
    t.mock.method(fs, "linkSync", (from: string, place: string) => { linkSync(from, place); if (path.resolve(place) === to) swap(to); });
  } },
  { when: "before the switch is recorded", systems, says: replaced, at: (t, home, to, swap) => aroundRecord(t, home, () => swap(to), () => {}) },
];
for (const on of [false, true]) for (const { when, systems, says, at } of swaps) for (const system of systems) moveTest(`a file someone puts in place of the copy of a subagent in a single file switched ${on ? "back on" : "off"}${system} ${when} is left as it is and named, and a later try works`, (t) => {
  const { homes, live, file, turn, entries } = single(t);
  onSystem(t, system, live);
  const original = stand(file);
  turn(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) turn(true);
  const [from, to] = on ? [parked, file] : [file, parked], before = entries();
  let swapped = "", theirs: unknown;
  at(t, homes.packdeck, to, (place) => {
    if (swapped) return;
    swapped = place;
    moveAway(place);
    fs.writeFileSync(place, "Kept by hand");
    theirs = stand(place);
  });
  assert.throws(() => turn(on), (error: Error) => { assert.match(reason(error.message), says); return true; });
  assert.deepEqual([stand(swapped), beside(to), stand(from), entries()], [theirs, [swapped, `${swapped}-moved`].map((name) => path.relative(path.dirname(to), name)), original, before]);
  clearBeside(to);
  turn(on);
  assert.deepEqual([stand(to), beside(to), fs.existsSync(from), entries().length], [original, ["reviewer.md"], false, on ? 0 : 1]);
});

// Intent: the ruling that Packdeck protects replacements, for the mark that a file came from the web, which Windows takes only by
// the name of the file. Right before that, somebody tries each way to have that name lead elsewhere, or to change the file. Windows
// lets nobody do so with a file that is open and shared with nobody, which Node asks for with this flag. Elsewhere a stand-in
// refuses it.
const conflicts: Record<string, (copy: string, other: string) => void> = {
  "gives it another name": (copy) => fs.renameSync(copy, `${copy}-moved`),
  "removes it": (copy) => fs.unlinkSync(copy),
  "puts another file in its place": (copy, other) => fs.renameSync(other, copy),
  "opens it to write": (copy) => fs.closeSync(fs.openSync(copy, "r+")),
};
for (const on of [false, true]) for (const [what, conflict] of Object.entries(conflicts)) moveTest(`nobody ${what} while the copy of a subagent in a single file switched ${on ? "back on" : "off"} on Windows gets the mark that it came from the web`, (t) => {
  const { homes, file, turn, entries } = single(t), other = path.join(path.dirname(homes.packdeck), "other.md");
  asOnWindows(t);
  addStream(file, "Zone.Identifier");
  const original = stand(file);
  turn(false);
  const [{ quarantinePath: parked }] = entries();
  if (!on) turn(true);
  const [from, to] = on ? [parked, file] : [file, parked];
  // A rename from another disk would be refused for that alone.
  const theirs = path.join(path.dirname(to), path.basename(other));
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(theirs, "Kept by hand");
  if (!windows) {
    const { closeSync, openSync, renameSync, unlinkSync } = fs, alone = new Map<number, string>();
    const refuse = (...files: string[]) => { if (files.some((file) => [...alone.values()].includes(path.resolve(file)))) failWith("EBUSY"); };
    t.mock.method(fs, "openSync", (at: string, flags?: fs.OpenMode, mode?: fs.Mode) => {
      refuse(at);
      const handle = openSync(at, flags ?? "r", mode);
      if (Number(flags) & 0x10000000) alone.set(handle, path.resolve(at));
      return handle;
    });
    t.mock.method(fs, "closeSync", (handle: number) => { closeSync(handle); alone.delete(handle); });
    t.mock.method(fs, "renameSync", (at: string, place: string) => { refuse(at, place); renameSync(at, place); });
    t.mock.method(fs, "unlinkSync", (at: string) => { refuse(at); unlinkSync(at); });
  }
  const { writeFileSync } = fs;
  let refused = "";
  t.mock.method(fs, "writeFileSync", (at: string, text: string | Buffer, options?: fs.WriteFileOptions) => {
    const [copy, stream] = path.basename(at).split(":"), place = path.resolve(path.dirname(at), copy);
    if (stream) {
      const { ino } = fs.lstatSync(place);
      try {
        conflict(place, theirs);
        refused = "nothing";
      } catch (error) {
        refused = (error as NodeJS.ErrnoException).code!;
      }
      assert.deepEqual([fs.lstatSync(place).ino, fs.readFileSync(theirs, "utf8")], [ino, "Kept by hand"]);
    }
    writeFileSync(at, text, options);
  });
  turn(on);
  assert.match(refused, /^(EBUSY|EPERM|EACCES)$/);
  assert.deepEqual([stand(to), fs.readFileSync(`${to}:Zone.Identifier`, "utf8"), beside(to).sort(), fs.existsSync(from), entries().length], [original, "Kept by hand", ["other.md", "reviewer.md"], false, on ? 0 : 1]);
});

// Intent: the ruling that a subagent in a single file keeps its time, also on a disk that keeps a time in steps of 10 ms and rounds
// it down, as exFAT does, which Packdeck copies to on Windows. Node hands 0.120 s over as a little less, which is the step before,
// and hands a time it reads back over as another one: Node 22 does so with 0.123005 s, later ones with 0.123078 s. So touch sets the
// exact time first.
if (!windows) for (const { fraction, step, kept } of [{ fraction: "123", step: 10, kept: 120 }, { fraction: "120", step: 10, kept: 120 }, { fraction: "123005", step: 0, kept: 123 }, { fraction: "123078", step: 0, kept: 123 }]) moveTest(`a subagent in a single file written at 09:30:00.${fraction} moves to ${step ? `a disk on Windows that keeps times in steps of ${step} ms` : "another disk"} and back with its time`, (t) => {
  const { homes, file, turn, entries } = single(t);
  const second = Date.UTC(2026, 2, 1, 9, 30), steps = BigInt(step) * 1_000_000n;
  execFileSync("touch", ["-d", `2026-03-01T09:30:00.${fraction}Z`, file]);
  const text = fs.readFileSync(file, "utf8");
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
    asOnWindows(t);
  }
  const found = (place: string) => [Math.round(fs.lstatSync(place).mtimeMs) - second, fs.readFileSync(place, "utf8")];
  turn(false);
  const [{ quarantinePath: parked }] = entries();
  assert.deepEqual([found(parked), fs.existsSync(file)], [[kept, text], false]);
  turn(true);
  assert.deepEqual([found(file), fs.existsSync(parked), entries()], [[kept, text], false, []]);
});
