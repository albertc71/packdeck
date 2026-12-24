// Intent: when Packdeck switches a subagent's folder off by moving it to ~/.packdeck on another disk and the copy cannot
// be made, the switch names the subagent and what was in the way, leaves no partial copy behind, and a later try works.
// The same holds for putting the folder back. Before, a copy that stopped part way stayed and every later try was refused.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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

// Unlike the time of a copy, and another one for each entry.
const setTimes = (folder: string) => {
  const entries = ["", ...(fs.readdirSync(folder, { recursive: true }) as string[]).filter((file) => !fs.lstatSync(path.join(folder, file)).isSymbolicLink())].sort().reverse();
  entries.forEach((file, day) => fs.utimesSync(path.join(folder, file), new Date(2026, 2, 1 + day), new Date(2026, 2, 1 + day)));
};
const setModes = (folder: string, mode: number) => {
  if (!windows) for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) if (entry.name === "archive" && entry.isDirectory()) fs.chmodSync(path.join(entry.parentPath, entry.name), mode);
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
  setTimes(live);
  fs.mkdirSync(homes.packdeck);
  onAnotherDisk(t, homes.packdeck);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const { id } = engine.agents().find((agent) => agent.name === "planner")!;
  const parked = path.join(homes.packdeck, "disabled", "agents", "gemini", "agents", "release-notes");
  return { homes, live, parked, id, recorded: () => loadEntityQuarantine(homes.packdeck).map((entry) => entry.name), turn: (on: boolean) => engine.toggleAgent(id, on) };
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

// Intent: "leaves no partial copy behind", VISION.md: "A switch that fails part way is undone, or its error names each copy
// that still holds the change" and "A file or folder that someone edited by hand is left as it is and named", and the
// ruling on them: Packdeck moves a folder without ever replacing one, and leaves and names a copy that is at its place.
type Meanwhile = (at: { from: string; to: string; hidden: string }) => void;
type Mishap = {
  what: string;
  // When it happens: once the hidden copy is made, the folder is about to be made at its place, the first file is in it, or
  // the switch is about to be recorded or just was.
  copied?: Meanwhile; placing?: Meanwhile; partWay?: Meanwhile; recording?: Meanwhile; recorded?: Meanwhile;
  // What is found at the end: the original's files, everything beside the place, and of that what a person put there.
  left?: string[]; place?: Record<string, string[]>; byHand?: string[]; says: RegExp;
};
const moveAway = (file: string) => fs.renameSync(file, `${file}-moved`);
const stays = (copy: string) => `Packdeck left ${copy} copy of planner at \\S+release-notes\\. Check it and move it away before you try again$`;
const refused = "Cannot switch planner: ENOSPC: refused by the disk\\. ";
const first = ".git/hooks/pre-commit";
const hiddenFiles = whole.map((file) => `copy/${file}`);
const mishaps: Mishap[] = [
  { what: "loses a file on the way", copied: ({ hidden }) => fs.rmSync(path.join(hidden, "copy", "templates", "minor.md")), says: /^Cannot switch planner: its copy does not match .*release-notes, which is left as it was$/ },
  {
    what: "has its hidden folder replaced", copied: ({ hidden }) => { moveAway(hidden); fs.cpSync(`${hidden}-moved`, hidden, { recursive: true, verbatimSymlinks: true }); },
    place: { hidden: hiddenFiles, "hidden-moved": hiddenFiles }, byHand: ["hidden"], says: /packdeck-move-\S+ was moved or replaced.*could not clean up its copy of planner\. Check .*packdeck-move-[0-9a-f-]+\.$/,
  },
  { what: "finds a folder someone made in its place", copied: ({ to }) => addByHand(to), place: { "release-notes": ["notes.md"] }, byHand: ["release-notes"], says: /^Cannot switch planner: .*release-notes already exists$/ },
  { what: "cannot make the folder in its place", placing: () => failWith("EIO"), says: /^Cannot switch planner: EIO: refused by the disk$/ },
  { what: "meets a full disk part way into its place", partWay: () => failWith("ENOSPC"), place: { "release-notes": [first] }, says: new RegExp(`^${refused}${stays("an unfinished")}`) },
  { what: "finds an empty folder someone made in place of its own part way", partWay: ({ to }) => { moveAway(to); fs.mkdirSync(to); }, place: { "release-notes": [], "release-notes-moved": [first] }, byHand: ["release-notes"], says: new RegExp(`release-notes\\S+ was moved or replaced, or could not be checked\\. ${stays("an unfinished")}`) },
  { what: "cannot be recorded", recording: () => failWith("ENOSPC"), place: { "release-notes": whole }, says: new RegExp(`^${refused}${stays("its")}`) },
  { what: "cannot be recorded after someone put a file in its copy", recording: ({ to }) => { fs.writeFileSync(path.join(to, "notes.md"), "Kept by hand"); failWith("ENOSPC"); }, place: { "release-notes": [...whole, "notes.md"].sort() }, byHand: ["release-notes/notes.md"], says: new RegExp(`^${refused}${stays("its")}`) },
  { what: "is recorded after someone replaced the folder", recorded: ({ from }) => { moveAway(from); addByHand(from); }, left: ["notes.md"], place: { "release-notes": whole }, says: new RegExp(`^Cannot switch planner: .* changed while being quarantined; refresh and try again\\. ${stays("its")}`) },
  { what: "is recorded after someone replaced its copy", recorded: ({ to }) => { moveAway(to); addByHand(to); }, place: { "release-notes": ["notes.md"], "release-notes-moved": whole }, byHand: ["release-notes"], says: new RegExp(`release-notes was moved or replaced, or could not be checked\\. ${stays("its")}`) },
];
for (const on of [false, true]) for (const { what, copied, placing, partWay, recording, recorded: afterwards, left = whole, place = {}, byHand = [], says } of mishaps) {
  // Only the way off saves a record for the copy; the way back takes one away once all is done.
  if (on && (recording || afterwards)) continue;
  test(`a subagent whose move ${on ? "back on" : "off"} ${what} stays where it was, nothing at the place is replaced or removed, and a later try works`, (t) => {
    const { homes, live, parked, recorded, turn } = setup(t);
    if (on) turn(false);
    const [from, to] = on ? [parked, live] : [live, parked];
    const original = stand(from), before = recorded();
    const { cpSync, mkdirSync, linkSync, copyFileSync, renameSync } = fs;
    const record = path.join(homes.packdeck, "disabled", "entities.json");
    let hidden = "", placed = 0, handled = false, over = false, full: unknown;
    const standing = () => byHand.map((name) => stand(path.join(path.dirname(to), name.replace("hidden", path.basename(hidden)))));
    let put: unknown;
    const meanwhile = (hook?: Meanwhile) => {
      if (!hook || handled || over) return;
      handled = true;
      try { hook({ from, to, hidden }); } finally { put = standing(); }
    };
    t.mock.method(fs, "cpSync", (source: string, copy: string, options: fs.CopySyncOptions) => {
      cpSync(source, copy, options);
      if (handled || path.basename(copy) === "copy") return;
      hidden = path.dirname(path.dirname(copy));
      meanwhile(copied);
    });
    t.mock.method(fs, "mkdirSync", (folder: string, options?: fs.MakeDirectoryOptions) => {
      if (folder === to) meanwhile(placing);
      return mkdirSync(folder, options);
    });
    const putIn = (step: (file: string, at: string, mode?: number) => void) => (file: string, at: string, mode?: number) => {
      if (full && !over) throw full;
      step(file, at, mode);
      placed += 1;
      try { if (placed === 1 && at.startsWith(to)) meanwhile(partWay); } catch (error) { full = error; }
    };
    t.mock.method(fs, "linkSync", putIn(linkSync));
    t.mock.method(fs, "copyFileSync", putIn(copyFileSync));
    t.mock.method(fs, "renameSync", (source: string, target: string) => {
      if (target === record) meanwhile(recording);
      renameSync(source, target);
      if (target === record) meanwhile(afterwards);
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

// Intent: the ruling that Packdeck never replaces what is at the place. Bounded check of it on the real engine: a file, an
// empty folder or a link that someone makes there in the last instant, where Packdeck is about to put any one entry of the
// folder, stays as it is, the switch is refused with an error that names it, and the original stays whole.
const inTheWay: Record<string, (file: string) => void> = {
  "a file": (file) => fs.writeFileSync(file, "Kept by hand"),
  "an empty folder": (file) => fs.mkdirSync(file),
  ...(windows ? {} : { "a link": (file: string) => fs.symlinkSync("elsewhere.md", file) }),
};
for (const on of [false, true]) for (const hardLinks of windows ? [false] : [true, false]) test(`nothing someone puts in the way of a subagent switched ${on ? "back on" : "off"} at the last instant is replaced on a disk with${hardLinks ? "" : "out"} hard links`, (t) => {
  const { live, parked, recorded, turn } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded();
  const entries = ["", ...(fs.readdirSync(from, { recursive: true }) as string[])];
  let at = "", put: (() => void) | undefined;
  for (const [name, target] of [["mkdirSync", 0], ["symlinkSync", 1], ["linkSync", 1], ["copyFileSync", 1]] as const) {
    const step = fs[name] as (...args: unknown[]) => unknown;
    t.mock.method(fs, name, (...args: unknown[]) => {
      if (name === "linkSync" && !hardLinks) failWith("EPERM");
      if (args[target] === at && put) { const hand = put; put = undefined; hand(); }
      return step(...args);
    });
  }
  let tried = 0;
  for (const entry of entries) for (const [what, make] of Object.entries(inTheWay)) {
    const label = `${what} at ${entry || "the place itself"}`;
    let found: unknown;
    at = path.join(to, entry);
    put = () => { make(at); found = stand(at); };
    let message = "";
    assert.throws(() => turn(on), (error: Error) => { message = error.message; return true; }, label);
    assert.ok(found && message.startsWith("Cannot switch planner: ") && message.includes(at), `${label}: ${message}`);
    assert.equal(/ Packdeck left an unfinished copy of planner at /.test(message), entry !== "", `${label}: ${message}`);
    assert.deepEqual([stand(at), stand(from), beside(to), recorded()], [found, original, [path.basename(to)], before], label);
    setModes(path.dirname(to), 0o755);
    fs.rmSync(to, { recursive: true });
    tried += 1;
  }
  assert.equal(tried, (1 + whole.length + 5) * Object.keys(inTheWay).length);
  turn(on);
  assert.deepEqual([stand(to), under(from), recorded()], [original, [], on ? [] : ["planner"]]);
});

// Intent: a folder on its way to its place is not moved in one step, so Packdeck may be stopped with some of it there: the
// original stays whole and the next try names what is at the place.
for (const on of [false, true]) test(`a subagent stays whole when Packdeck is stopped part way through its move ${on ? "back on" : "off"}, and the next try names the unfinished copy`, (t) => {
  const { homes, live, parked, recorded, turn, id } = setup(t);
  if (on) turn(false);
  const [from, to] = on ? [parked, live] : [live, parked];
  const original = stand(from), before = recorded();
  const file = (name: string) => JSON.stringify(new URL(name, import.meta.url).href);
  const script = `
    import fs from "node:fs";
    import { openEngine } from ${file("../src/engine.ts")};
    import { onAnotherDisk } from ${file("./two-disks.ts")};
    const [homes, root, id, on, to] = JSON.parse(process.argv[1]);
    onAnotherDisk({ mock: { method: (object, name, step) => { object[name] = step; } } }, homes.packdeck);
    let placed = 0;
    for (const name of ["linkSync", "copyFileSync"]) {
      const step = fs[name];
      fs[name] = (file, at, mode) => { if (at.startsWith(to) && ++placed === 3) process.kill(process.pid, "SIGKILL"); step(file, at, mode); };
    }
    openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }).toggleAgent(id, on);
    console.log("not stopped");`;
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify([homes, path.dirname(homes.packdeck), id, on, to])], { encoding: "utf8" });
  assert.deepEqual([status === 0, stdout, stderr.replaceAll(/\(node:\d+\) ExperimentalWarning.*\n.*\n/g, "")], [false, "", ""]);
  assert.deepEqual([stand(from), recorded(), under(to).length], [original, before, 2]);
  assert.throws(() => turn(on), (error: Error) => { assert.match(error.message, /\bplanner\b/); assert.ok(error.message.includes(to), error.message); return true; });
  assert.deepEqual([stand(from), recorded(), under(to).length], [original, before, 2]);
  moveAway(to);
  turn(on);
  assert.deepEqual([stand(to), under(from), recorded()], [original, [], on ? [] : ["planner"]]);
});

// Intent: "leaves no partial copy behind" on a disk that fills: what the last steps need is known to be free before anything
// is at the place. The disk here holds as many entries as Packdeck has made on it by then, and no more. Some disks, such as
// a tmpfs, count a second name of a file as an entry too.
test("a subagent that fits on the other disk while it is copied also fits when it is put in its place", (t) => {
  const { live, parked, recorded, turn } = setup(t);
  const { cpSync } = fs;
  const taken = () => fs.readdirSync(path.dirname(parked), { recursive: true }).length;
  let room = 0;
  t.mock.method(fs, "cpSync", (from: string, to: string, options: fs.CopySyncOptions) => { cpSync(from, to, options); room = taken(); });
  for (const name of ["mkdirSync", "symlinkSync", "linkSync", "copyFileSync"] as const) {
    const step = fs[name] as (...args: unknown[]) => unknown;
    t.mock.method(fs, name, (...args: unknown[]) => {
      if (String(args[name === "mkdirSync" ? 0 : 1]).startsWith(parked) && taken() >= room) failWith("ENOSPC");
      return step(...args);
    });
  }
  turn(false);
  assert.ok(room > 0);
  assert.deepEqual([under(live), under(parked), recorded()], [[], whole, ["planner"]]);
});

// Intent: the switch works on disks without hard links, and gives up no more than room for one more file there.
test("a subagent moves to a disk without hard links and back with nothing lost, and no two files of it are there twice", (t) => {
  const { live, parked, recorded, turn } = setup(t);
  const original = stand(live);
  const { copyFileSync } = fs;
  const count = (folder: string) => under(folder).filter((file) => fs.lstatSync(path.join(folder, file)).isFile()).length;
  let copied = 0;
  t.mock.method(fs, "linkSync", () => failWith("EPERM"));
  t.mock.method(fs, "copyFileSync", (from: string, to: string, mode?: number) => {
    const folder = to.startsWith(parked) ? parked : live;
    const hidden = beside(folder).find((name) => name.startsWith(".packdeck-move-"))!;
    assert.equal(count(folder) + count(path.join(path.dirname(folder), hidden, "copy")), Object.keys(files).length);
    copyFileSync(from, to, mode);
    copied += 1;
  });
  turn(false);
  assert.deepEqual([stand(parked), beside(parked), under(live), recorded()], [original, ["release-notes"], [], ["planner"]]);
  turn(true);
  assert.deepEqual([stand(live), beside(live), under(parked), recorded()], [original, ["release-notes"], [], []]);
  assert.equal(copied, 2 * Object.keys(files).length);
});

test("a hidden copy of a subagent that cannot be removed again is named", { skip: windows ? "POSIX access bits to keep a folder from being emptied" : readsEverything }, (t) => {
  const { live, parked, turn } = setup(t);
  const { cpSync } = fs;
  t.mock.method(fs, "cpSync", (from: string, to: string, options: fs.CopySyncOptions) => {
    cpSync(from, to, options);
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

// Intent: the hidden copy is removed only while it is surely the one Packdeck made.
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
  const { copyFileSync, linkSync, renameSync } = fs;
  let late = false, recordable = true;
  const intoPlace = (step: (from: string, to: string, mode?: number) => void) => (from: string, to: string, mode?: number) => {
    if (late) fs.writeFileSync(to, "Kept by hand");
    step(from, to, mode);
  };
  t.mock.method(fs, "linkSync", intoPlace(linkSync));
  // Where files can have two names, each disk needs room for one copy only.
  t.mock.method(fs, "copyFileSync", intoPlace(windows ? copyFileSync : () => failWith("ENOSPC")));
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!recordable && path.basename(to) === "entities.json") failWith("ENOSPC");
    renameSync(from, to);
  });
  fs.utimesSync(file, new Date(2026, 2, 1), new Date(2026, 2, 1));
  const original = stand(file);
  engine.toggleAgent(id, false);
  const [{ name, quarantinePath: place }] = loadEntityQuarantine(homes.packdeck);
  assert.deepEqual([fs.existsSync(file), name, stand(place), beside(place)], [false, "reviewer", original, [path.basename(place)]]);
  engine.toggleAgent(id, true);
  assert.deepEqual([stand(file), beside(file), loadEntityQuarantine(homes.packdeck), under(path.join(homes.packdeck, "disabled"))], [original, [path.basename(file)], [], []]);

  recordable = false;
  assert.throws(() => engine.toggleAgent(id, false), (error: Error) => { assert.equal(error.message, `Cannot switch reviewer: ENOSPC: refused by the disk. Packdeck left its copy of reviewer at ${place}. Check it and move it away before you try again`); return true; });
  assert.deepEqual([stand(file), stand(place), beside(place)], [original, original, [path.basename(place)]]);
  fs.rmSync(place);

  // Someone makes the file as soon as Packdeck has seen the place free.
  recordable = late = true;
  assert.throws(() => engine.toggleAgent(id, false), /Cannot switch reviewer: EEXIST: .*reviewer\.md'$/);
  assert.deepEqual([beside(place), fs.readFileSync(place, "utf8"), stand(file), loadEntityQuarantine(homes.packdeck)], [[path.basename(place)], "Kept by hand", original, []]);
});
