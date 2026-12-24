// Intent: when Packdeck switches a skill off by moving its folder to ~/.packdeck on another disk and a file in that folder
// cannot be read, All off and other switches still go through, name the skill they left on, and leave no partial copy.
// Before, the copy threw outside any undo, so the switch stopped and the next one found the partial copy in its way.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
import { defaultHomes } from "../src/paths.ts";
import { loadQuarantine } from "../src/store.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { changeTimes, ignoresCase, lookAlikes, onAnotherDisk, withChangeTime } from "./two-disks.ts";

// macOS joins its reports about one name, so Packdeck moves no folder between disks there. The refusal is tested for a
// subagent, and tests of a folder that moves are only there where one does.
const folderTest = (process.platform === "darwin" ? () => {} : test) as typeof test;

function setup(t: TestContext, ...agents: ("claude" | "codex" | "kimi" | "opencode" | "cursor")[]) {
  const root = scratchFolder(t, "packdeck-disks-");
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, ...agents.map((id) => homes[id]!)]) fs.mkdirSync(home, { recursive: true });
  const disabled = path.join(homes.packdeck, "disabled");
  onAnotherDisk(t, homes.packdeck);
  const skill = (folder: string, name: string) => {
    fs.mkdirSync(path.join(folder, "templates"), { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: Keeps CHANGELOG.md in order after each merge\n---\n\nStart from templates/minor.md.\n`);
    fs.writeFileSync(path.join(folder, "templates", "minor.md"), "## Added\n\n## Fixed\n");
    // A skill cloned from a repository keeps this folder, which Packdeck's own scan passes over.
    fs.mkdirSync(path.join(folder, ".git"));
    fs.writeFileSync(path.join(folder, ".git", "config"), "[core]\n\tbare = false\n");
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  return { root, homes, engine, disabled, skill, skillRoot: (id: string) => homes.skillRoots.find((item) => item.id === id)!.path };
}

const under = (folder: string) => fs.existsSync(folder) ? (fs.readdirSync(folder, { recursive: true }) as string[]).filter((file) => !fs.lstatSync(path.join(folder, file)).isDirectory()).map((file) => file.replaceAll("\\", "/")).sort() : [];
const whole = [".git/config", "SKILL.md", "templates/minor.md"];

// What keeps a skill's folder where it is: puts it there, and returns what the message must name and how to take it away.
// One the scan already meets keeps the folder in place before any move, and its message starts with that reason instead.
type Obstacle = (folder: string, place: string) => { named: string[]; more?: boolean; met?: string; clear: () => void };
const deny = (...files: string[]): Obstacle => (folder) => {
  const named = files.map((file) => path.join(folder, file));
  const allow = named.map(denyRead);
  return { named, more: files.length > 1, clear: () => allow.forEach((undo) => undo()) };
};
const metByScan = (met: string, file: string): Obstacle => (...at) => ({ ...deny(file)(...at), met });
const obstacles: Record<string, Obstacle | undefined> = {
  nothing: undefined,
  "an unreadable file": deny("templates/minor.md"),
  "two unreadable files, one where the scan does not look": deny(".git/config", "templates/minor.md"),
  "a folder that cannot be opened": metByScan("Packdeck could not open", "templates"),
  "a folder that cannot be opened where the scan does not look": deny(".git"),
  "a SKILL.md that cannot be read": metByScan("Packdeck could not read", "SKILL.md"),
  "the partial copy an earlier version left": (_, place) => {
    fs.mkdirSync(place, { recursive: true });
    fs.writeFileSync(path.join(place, "SKILL.md"), "partial");
    return { named: [place], clear: () => fs.rmSync(place, { recursive: true }) };
  },
  ...(process.platform === "win32" ? {} : {
    "a pipe": (folder: string) => {
      const pipe = path.join(folder, "events");
      execFileSync("mkfifo", [pipe]);
      return { named: [pipe], clear: () => fs.rmSync(pipe) };
    },
  }),
  // Two such names cannot be made where the disk they start from ignores case as well.
  ...(process.platform === "linux" ? {
    "two names the other disk takes for one": (folder: string) => {
      const files = ["Notes.md", "notes.md"].map((name) => path.join(folder, name));
      for (const file of files) fs.writeFileSync(file, "Kept in the skill\n");
      return { named: files, clear: () => files.forEach((file) => fs.rmSync(file)) };
    },
  } : {}),
};

// Bounded check of one rule on the real engine: whatever keeps the folders of two skills from being copied to another
// disk, All off, a whole pack and several picked skills go through, also when they can change nothing. Each skill in the
// way stays on, whole and in place, and is named once with what was in the way and the agents that still load it, or, when
// the scan already met what is in the way, by that file or folder. Every other one is moved whole, and nothing else is in
// Packdeck's folder. A switch of one skill that can change nothing says the same as an error. Every pair of obstacles is
// tried with every action, once where Codex's settings also switch the skills and once where only moving the folder does.
for (const { packId, agents, readers } of [
  { packId: "installed:agents", agents: ["codex", "kimi", "opencode"], readers: "Kimi Code CLI and OpenCode" },
  { packId: "installed:cursor", agents: ["cursor"], readers: agentName("cursor") },
] as const) folderTest(`whatever keeps two skills of ${packId} from moving to another disk, each stays on whole and is named, and every other switch goes through`, { skip: readsEverything }, (t) => {
  const { homes, engine, disabled, skill, skillRoot } = setup(t, ...agents);
  ignoresCase(t, disabled);
  const id = packId.slice("installed:".length);
  const skills = skillRoot(id);
  const names = ["changelog", "release-notes"];
  for (const name of names) skill(path.join(skills, name), name);
  engine.scan();
  const items = names.map((name) => ({ packId, relativePath: name, harness: "all" as const }));
  const single = id === "agents" ? "kimi" : "cursor";
  const actions: Record<string, { asked: string[]; run: () => { effects: string[] } }> = {
    "all skills off": { asked: names, run: () => engine.allPacksOff() },
    "the pack off": { asked: names, run: () => engine.packSwitch(packId, false) },
    "both skills off": { asked: names, run: () => engine.toggleInstalledMany({ items, enabled: false }) },
    "one skill off": { asked: ["changelog"], run: () => engine.skillSwitch("changelog", false) },
    "one skill off by name for all agents": { asked: ["changelog"], run: () => engine.toggleInstalledMany({ names: ["changelog"], harness: "all", enabled: false }) },
    "one skill off for one agent": { asked: ["changelog"], run: () => engine.toggleInstalledSkill({ packId, relativePath: "changelog", harness: single, enabled: false }) },
  };

  let tried = 0;
  for (const first of Object.keys(obstacles)) for (const second of Object.keys(obstacles)) for (const [action, { asked, run }] of Object.entries(actions)) {
    const label = `${action}, changelog with ${first}, release-notes with ${second}`;
    const place = (name: string) => path.join(disabled, id, name);
    const met = new Map([[names[0], first], [names[1], second]].flatMap(([name, what]) => {
      const obstacle = obstacles[what]?.(path.join(skills, name), place(name));
      return obstacle ? [[name, obstacle] as const] : [];
    }));
    const staying = asked.filter((name) => met.has(name));
    const moving = asked.filter((name) => !met.has(name));
    try {
      const locked = (name: string) => met.get(name)?.named[0] === path.join(skills, name, "SKILL.md");
      // Codex's settings switch a skill whose folder cannot be moved, unless its SKILL.md cannot be read.
      const configured = id === "agents" && !action.endsWith("for one agent") ? asked.filter((name) => !locked(name)) : [];
      const refused = action.startsWith("one") && moving.length === 0 && configured.length === 0;
      let said: string[];
      if (refused) {
        let message = "";
        assert.throws(run, (error: Error) => { message = error.message; return true; }, label);
        said = [message];
      } else said = run().effects;

      for (const name of names) {
        const lines = said.filter((line) => [`${name} stays on for `, `${name} was not switched for `, ...["read", "open"].map((verb) => `Packdeck could not ${verb} ${path.join(skills, name)}`)].some((start) => line.startsWith(start)));
        assert.equal(lines.length, staying.includes(name) ? 1 : 0, `${name}, ${label}:\n${said.join("\n")}`);
        if (!staying.includes(name)) continue;
        const { named, more, met: reason } = met.get(name)!;
        const kept = action.endsWith("for one agent") ? (id === "agents" ? "Kimi Code CLI" : agentName("cursor")) : readers;
        const allReaders = id === "agents" ? `Codex, ${readers}` : readers;
        const noAgentOne = action === "one skill off" || action === "one skill off by name for all agents";
        const prefix = reason
          ? noAgentOne
            ? `${name} was not switched for ${reason === "Packdeck could not read" ? allReaders : kept}: ${reason} ${named[0]} (`
            : `${reason} ${named[0]} (`
          : `${name} stays on for ${kept}: `;
        assert.ok(lines[0].startsWith(prefix), `${label}: ${lines[0]}`);
        assert.ok(named.some((file) => lines[0].includes(file)), `${label}: ${lines[0]}`);
        assert.equal(lines[0].includes(" and 1 more, "), Boolean(more), `${label}: ${lines[0]}`);
      }
      assert.deepEqual(fs.readdirSync(skills).sort(), names.filter((name) => !moving.includes(name)), label);
      const earlier = names.filter((name) => met.get(name)?.named[0] === place(name));
      assert.deepEqual(under(path.join(disabled, id)), [...moving.flatMap((name) => whole.map((file) => `${name}/${file}`)), ...earlier.map((name) => `${name}/SKILL.md`)].sort(), label);
      const config = path.join(homes.codex, "config.toml");
      const settings = fs.existsSync(config) ? fs.readFileSync(config, "utf8").split("[[skills.config]]").slice(1) : [];
      assert.deepEqual(settings.map((entry) => [names.find((name) => entry.includes(name)), /^enabled = false$/m.test(entry)]).sort(), configured.map((name) => [name, true]).sort(), label);
    } finally {
      for (const { clear } of met.values()) clear();
    }
    engine.restore();
    for (const name of names) assert.deepEqual(under(path.join(skills, name)), whole, `${name} after Restore, ${label}`);
    tried += 1;
  }
  assert.equal(tried, Object.keys(obstacles).length ** 2 * Object.keys(actions).length);
});

// Intent: "other switches still go through", for a name an installed skill shares with one in the library.
test("switching a name off switches the library's skill when the installed one of that name has to stay on", { skip: readsEverything }, (t) => {
  const { root, homes, engine, skill, skillRoot } = setup(t, "claude", "cursor");
  skill(path.join(skillRoot("cursor"), "changelog"), "changelog");
  skill(path.join(root, "team-pack", "changelog"), "changelog");
  const pack = engine.add(path.join(root, "team-pack"));
  engine.scan();
  const template = path.join(skillRoot("cursor"), "changelog", "templates", "minor.md");
  denyRead(template);
  const { effects } = engine.skillSwitch("changelog", false);
  assert.equal(effects.filter((line) => line.startsWith(`changelog stays on for ${agentName("cursor")}: Packdeck could not read ${template} (`)).length, 1, effects.join("\n"));
  assert.deepEqual(engine.status().switches.map(({ packId, name, enabled }) => ({ packId, name, enabled })), [{ packId: pack.id, name: "changelog", enabled: false }]);
  assert.ok(fs.existsSync(path.join(homes.cursor!, "skills", "changelog", "SKILL.md")));
});

// Intent: VISION.md, "A file or folder that someone edited by hand is left as it is and named, never overwritten or removed", for
// an empty folder that the skill would move to: nothing tells whether Packdeck made it.
test("a skill that stays on since a file in it cannot be read leaves an empty folder that was there before", { skip: readsEverything }, (t) => {
  const { engine, disabled, skill, skillRoot } = setup(t, "cursor"), there = path.join(disabled, "cursor"), folder = path.join(skillRoot("cursor"), "changelog");
  skill(folder, "changelog");
  engine.scan();
  fs.mkdirSync(there, { recursive: true, mode: 0o750 });
  const look = () => { const { ino, mode } = fs.lstatSync(there); return [ino, mode, fs.readdirSync(there)]; }, before = look();
  denyRead(path.join(folder, "templates", "minor.md"));
  assert.throws(() => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "changelog", harness: "cursor", enabled: false }), /changelog stays on for Cursor: Packdeck could not read /);
  assert.deepEqual(look(), before);
});

// Intent: "leave no partial copy behind", and VISION.md: "A switch that fails part way is undone". A copy that cannot be
// written, as on a full disk, stops the switch, which must leave nothing in the next one's way. The failure is real: the
// skill's deepest folder is as long as a path may be, and its copy's path is longer. On Node 22.18 the copy Node makes in
// C++ ends the whole process there.
folderTest("a copy that fails part way stops the switch, puts back what moved and leaves nothing in the way of the next one", { skip: process.platform === "win32" && "Windows has no path limit that would stop this copy" }, (t) => {
  const { engine, disabled, skill, skillRoot } = setup(t, "cursor");
  const skills = skillRoot("cursor");
  const names = ["changelog", "release-notes"];
  for (const name of names) skill(path.join(skills, name), name);
  const longest = process.platform === "darwin" ? 1023 : 4095;
  const top = path.join(skills, "release-notes", "examples");
  let deepest = top;
  while (longest - deepest.length > 250) deepest = path.join(deepest, "n".repeat(200));
  deepest = path.join(deepest, "n".repeat(longest - deepest.length - 1));
  fs.mkdirSync(deepest, { recursive: true });
  engine.scan();
  assert.throws(() => engine.allPacksOff(), { code: "ENAMETOOLONG" });
  for (const name of names) assert.deepEqual(under(path.join(skills, name)), whole, name);
  assert.ok(fs.existsSync(deepest));
  assert.deepEqual(under(path.join(disabled, "cursor")), []);

  fs.rmSync(top, { recursive: true });
  engine.allPacksOff();
  assert.deepEqual(fs.readdirSync(skills), []);
  assert.deepEqual(under(path.join(disabled, "cursor")), names.flatMap((name) => whole.map((file) => `${name}/${file}`)));
});

// Intent: VISION.md, "nothing lost" on a switch, for a skill as for a subagent: the original is the only whole one until all
// of it is at the place. Every entry in turn goes from the copy once Packdeck has looked at the last file there for the last
// time, just before it would remove the original.
folderTest("a skill switched off keeps its folder when something goes from the copy just before that folder would be removed", (t) => {
  const { homes, engine, disabled, skill, skillRoot } = setup(t, "cursor");
  const from = path.join(skillRoot("cursor"), "changelog"), to = path.join(disabled, "cursor", "changelog");
  skill(from, "changelog");
  engine.scan();
  const { lstatSync, renameSync } = fs;
  let losing = "", recorded = false, looks = 0;
  t.mock.method(fs, "renameSync", (source: string, place: string) => {
    renameSync(source, place);
    if (path.basename(place) === "manifest.json") recorded = true;
  });
  t.mock.method(fs, "lstatSync", (file: string, options?: fs.StatSyncOptions) => {
    const info = lstatSync(file, options);
    // Its first look at the copy is ahead of the reading.
    if (recorded && options?.bigint && file === path.join(to, "templates", "minor.md") && ++looks === 2) fs.rmSync(path.join(to, losing), { recursive: true });
    return info;
  });
  const entries = fs.readdirSync(from, { recursive: true }) as string[];
  for (losing of entries) {
    [recorded, looks] = [false, 0];
    assert.throws(() => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "changelog", harness: "cursor", enabled: false }), (error: Error) => {
      assert.ok(error.message.includes(`Packdeck left its copy of changelog at ${to}. Check it and move it away before you try again`), `${losing}: ${error.message}`);
      return true;
    });
    assert.deepEqual([looks, fs.existsSync(path.join(to, losing)), under(from), loadQuarantine(homes.packdeck)], [2, false, whole, []], losing);
    fs.rmSync(to, { recursive: true });
  }
  assert.equal(entries.length, 5);
});

// Intent: VISION.md, "A file or folder that someone edited by hand is left as it is and named, never overwritten or
// removed", and the ruling that Packdeck protects replacements in its hidden copy, for a skill as for a subagent. Each kind of
// entry is replaced as soon as Packdeck made it: a folder by a link, and every one by another that looks just like it.
for (const { what, entry, link } of [
  { what: "the hidden copy itself", entry: "", link: false },
  { what: "a folder in it", entry: "templates", link: false },
  { what: "a folder in it by a link", entry: "templates", link: true },
  { what: "a file in it", entry: "SKILL.md", link: false },
]) folderTest(`what somebody puts in place of ${what} while a skill is switched off stays and is named, and a later try works`, (t) => {
  const { root, engine, disabled, skill, skillRoot } = setup(t, "cursor");
  const from = path.join(skillRoot("cursor"), "changelog"), to = path.join(disabled, "cursor", "changelog"), theirs = path.join(root, "Notes");
  skill(from, "changelog");
  fs.mkdirSync(theirs);
  fs.writeFileSync(path.join(theirs, "notes.md"), "Kept by hand");
  engine.scan();
  const { mkdirSync, openSync } = fs;
  let copy = "", place = "";
  // Packdeck names what it writes in a copy from the folder that is the current one by then.
  const made = (at: string, again: (file: string) => void) => {
    if (place || !copy || path.relative(copy, at) !== entry) return;
    place = path.resolve(at);
    fs.rmSync(place, { recursive: true });
    if (link) fs.symlinkSync(theirs, place, "junction");
    else again(place);
  };
  t.mock.method(fs, "mkdirSync", (folder: string, options?: fs.MakeDirectoryOptions) => {
    const first = mkdirSync(folder, options);
    if (path.basename(folder).startsWith(".packdeck-move-")) copy = path.resolve(folder);
    made(folder, (file) => mkdirSync(file, options));
    return first;
  });
  t.mock.method(fs, "openSync", (file: string, flags: string, mode?: number) => {
    const handle = openSync(file, flags, mode);
    made(file, (at) => fs.copyFileSync(path.join(from, entry), at));
    return handle;
  });
  const off = () => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "changelog", harness: "cursor", enabled: false });
  assert.throws(off, (error: Error) => { assert.ok(error.message.endsWith(`Packdeck could not clean up its copy of changelog. Check ${place}`), error.message); return true; });
  const kept = () => { const { ino, ctimeNs } = fs.lstatSync(place, { bigint: true }); return [ino, ctimeNs, fs.realpathSync(place), under(theirs)]; };
  const theirsNow = kept();
  assert.equal(theirsNow[2] === fs.realpathSync(theirs), link);
  assert.deepEqual([under(from), fs.existsSync(to), theirsNow[3]], [whole, false, ["notes.md"]]);
  off();
  assert.deepEqual([kept(), fs.existsSync(from), under(to)], [theirsNow, false, whole]);
});

// Intent: "leave no partial copy", and VISION.md: "A file or folder that someone edited by hand is left as it is and named,
// never overwritten or removed", on a disk that fills part way through a file, also where only its content tells that a file
// was rewritten.
const refusedBy = "ENOSPC: refused by the disk";
for (const { disk, changed } of [{ disk: "" }, ...changeTimes]) folderTest(`nothing stays of a skill switched off${disk} when that disk fills part way through a file, but for a file somebody rewrote there meanwhile`, (t) => {
  const { homes, engine, disabled, skill, skillRoot } = setup(t, "cursor");
  const from = path.join(skillRoot("cursor"), "changelog"), to = path.join(disabled, "cursor", "changelog");
  skill(from, "changelog");
  // Whole milliseconds, so that the time somebody sets back is the same.
  for (const file of whole) fs.utimesSync(path.join(from, file), new Date("2026-08-01T10:00:00Z"), new Date("2026-08-01T10:00:00Z"));
  engine.scan();
  if (changed) withChangeTime(t, disabled, changed);
  const { readdirSync, writeSync } = fs, off = () => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "changelog", harness: "cursor", enabled: false });
  const copies = () => fs.existsSync(path.dirname(to)) ? fs.readdirSync(path.dirname(to)) : [];
  let parts = 0, full = true, rewrite = "", failed = false;
  t.mock.method(fs, "writeSync", (handle: number, part: Buffer, done: number) => {
    if (!full || parts++ === 0) return writeSync(handle, part, done);
    if (parts === 2) return writeSync(handle, part, done, 5);
    failed = true;
    throw Object.assign(new Error(refusedBy), { code: "ENOSPC" });
  });
  // Packdeck lists the copy as it starts to take it away.
  t.mock.method(fs, "readdirSync", (folder: string, options?: { recursive: boolean }) => {
    if (failed && rewrite && path.basename(folder).startsWith(".packdeck-move-")) {
      failed = false;
      const file = path.join(folder, rewrite), { atime, mtime, size } = fs.lstatSync(file);
      fs.writeFileSync(file, "x".repeat(size));
      fs.utimesSync(file, atime, mtime);
    }
    return readdirSync(folder, options);
  });
  assert.throws(off, { message: refusedBy });
  assert.deepEqual([parts, under(from), copies(), loadQuarantine(homes.packdeck)], [3, whole, [], []]);

  // The first file is whole by then and the second one is not.
  const kept: string[] = [];
  for (const file of whole.slice(0, 2)) {
    [parts, rewrite, failed] = [0, path.normalize(file), false];
    let message = "";
    assert.throws(off, (error: Error) => { message = error.message; return true; });
    const [left, ...others] = copies().filter((name) => !kept.includes(name)), theirs = path.join(path.dirname(to), left, rewrite);
    assert.equal(message, `${refusedBy}. Packdeck could not clean up its copy of changelog. Check ${theirs}.`);
    assert.match(fs.readFileSync(theirs, "utf8"), file === "SKILL.md" ? /^x{5}$/ : /^x{6,}$/);
    assert.deepEqual([others, under(from), loadQuarantine(homes.packdeck)], [[], whole, []]);
    kept.push(left);
  }

  full = false;
  off();
  assert.deepEqual([fs.existsSync(from), under(to), copies().sort()], [false, whole, [...kept, "changelog"].sort()]);
});

// Intent: the ruling that Packdeck protects replacements in its hidden copy, for the folder it is about to write in. Bounded check
// of it on the real engine: right before every step that makes or changes something in the copy or beside its place, or goes into
// a folder for that, somebody puts a folder that looks just like it in its place, which stays exactly as it is.
folderTest("a folder somebody puts where Packdeck is about to write the copy of a skill stays as it is, and a later try works", (t) => {
  const { homes, engine, disabled, skill, skillRoot } = setup(t, "cursor");
  const from = path.join(skillRoot("cursor"), "changelog"), to = path.join(disabled, "cursor", "changelog"), beside = path.dirname(to);
  skill(from, "changelog");
  engine.scan();
  const look = (folder: string) => ["", ...(fs.readdirSync(folder, { recursive: true }) as string[])].sort().map((file) => { const { mode, size, mtimeMs } = fs.lstatSync(path.join(folder, file)); return [file, mode, size, mtimeMs]; });
  // A time on the millisecond, since the way back on rounds others.
  for (const file of ["", ...(fs.readdirSync(from, { recursive: true }) as string[])].sort().reverse()) fs.utimesSync(path.join(from, file), new Date(2026, 2, 1), new Date(2026, 2, 1));
  const original = look(from), somebody = lookAlikes(t, beside, look), off = () => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "changelog", harness: "cursor", enabled: false });
  let round = 0;
  for (let last = false; !last; round += 1) {
    fs.mkdirSync(beside, { recursive: true });
    let message = "";
    const { reached, theirs, put } = somebody.during(round, () => { try { off(); } catch (error) { ({ message } = error as Error); } });
    last = !reached;
    if (theirs) {
      assert.ok(message.includes(theirs), `step ${round}: ${message}`);
      assert.deepEqual([look(theirs), look(from), loadQuarantine(homes.packdeck)], [put, original, []], `step ${round}: ${message}`);
      for (const at of [beside, `${beside}-moved`]) fs.rmSync(at, { recursive: true, force: true });
    } else {
      assert.deepEqual([message, look(to), fs.existsSync(from), fs.readdirSync(beside)], ["", original, false, ["changelog"]], `step ${round}`);
      if (!last) engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "changelog", harness: "cursor", enabled: true });
    }
  }
  // Making each entry and going into its folder are steps of their own.
  assert.ok(round > 2 * original.length, `${round} steps`);
});

// Intent: "All off and other switches still go through, name the skill they left on", when what keeps a skill from moving
// turns up only in the middle of its copy, whether or not a part of that has to stay. Each happens as the last folder of the
// copy is made or gets its mode, or as the finished copy takes its place, and returns what must stay as it is from then on.
const most = process.platform === "linux" ? Number(fs.readFileSync("/proc/sys/fs/inotify/max_queued_events", "utf8")) : 0;
const keepNotes = (folder: string) => { fs.mkdirSync(folder); fs.writeFileSync(path.join(folder, "notes.md"), "Kept by hand"); return folder; };
const unsure = (file: string) => `${file} was moved, changed or replaced, or could not be checked`;
const stayed = (file: string) => `. Packdeck could not clean up its copy of changelog. Check ${file}`;
const moveOut = { happen: (folder: string) => { const moved = `${path.dirname(folder)}-templates`; fs.renameSync(folder, moved); return moved; }, says: unsure };
const losses: { what: string; at?: "chmodSync" | "renameSync"; happen: (folder: string, place: string) => string; says: (folder: string, place: string) => string }[] = [
  { what: "somebody replaces a folder in its copy", happen: (folder) => { fs.renameSync(folder, `${folder}-moved`); fs.mkdirSync(folder); return folder; }, says: (folder) => unsure(folder) + stayed(folder) },
  { what: "somebody moves a folder out of its copy", ...moveOut },
  // Windows moves no folder that Packdeck is in.
  ...(process.platform === "win32" ? [] : [{ what: "somebody moves a folder out of its copy as soon as it has its mode", at: "chmodSync" as const, ...moveOut }]),
  { what: "somebody edits a file in its copy", happen: (folder) => { const file = path.join(path.dirname(folder), "SKILL.md"); fs.appendFileSync(file, "Kept by hand"); return file; }, says: (folder) => `Quarantine copy verification failed for changelog; original folder left intact${stayed(path.join(path.dirname(folder), "SKILL.md"))}` },
  { what: "somebody edits a file in its copy where the scan does not look", happen: (folder) => { const file = path.join(path.dirname(folder), ".git", "config"); fs.appendFileSync(file, "Kept by hand"); return file; }, says: (folder) => { const file = path.join(path.dirname(folder), ".git", "config"); return unsure(file) + stayed(file); } },
  { what: "somebody makes a folder at its place", happen: (_, place) => keepNotes(place), says: (_, place) => `${place} already exists` },
  // On Windows PowerShell takes the last step, out of reach of a stand-in.
  ...(process.platform === "win32" ? [] : [{ what: "somebody makes a folder at its place at the last instant", at: "renameSync" as const, happen: (_: string, place: string) => keepNotes(place), says: (_: string, place: string) => `${place} already exists` }]),
  ...(most ? [{ what: "more happens in its copy than the system surely reports", happen: (folder: string) => { for (let round = 0; round * 2 < most; round += 1) { fs.mkdirSync(`${folder}-drafts`); fs.rmdirSync(`${folder}-drafts`); } return folder; }, says: (folder: string) => unsure(folder) + stayed(folder) }] : []),
];
for (const { what, at, happen, says } of losses) folderTest(`All off leaves a skill on when ${what}, says so and switches the other ones`, (t) => {
  const { homes, engine, disabled, skill, skillRoot } = setup(t, "cursor"), skills = skillRoot("cursor"), names = ["changelog", "release-notes"];
  for (const name of names) skill(path.join(skills, name), name);
  engine.scan();
  const { chmodSync, mkdirSync, renameSync } = fs, parked = path.join(disabled, "cursor"), place = path.join(parked, "changelog");
  let made = "", theirs = "", kept: unknown;
  const theirsNow = () => { const { ino, ctimeNs } = fs.lstatSync(theirs, { bigint: true }); return [ino, ctimeNs]; };
  const meet = () => { theirs = happen(made, place); kept = theirsNow(); };
  t.mock.method(fs, "mkdirSync", (folder: string, options?: fs.MakeDirectoryOptions) => {
    const first = mkdirSync(folder, options);
    const whole = path.resolve(folder);
    if (!made && whole.startsWith(disabled) && path.basename(whole) === "templates") { made = whole; if (!at) meet(); }
    return first;
  });
  t.mock.method(fs, "chmodSync", (file: string, mode: fs.Mode) => { const whole = path.resolve(file); chmodSync(file, mode); if (at === "chmodSync" && !theirs && whole === made) meet(); });
  t.mock.method(fs, "renameSync", (from: string, to: string) => { if (at === "renameSync" && !theirs && path.resolve(to) === place && path.resolve(from) === path.dirname(made)) meet(); renameSync(from, to); });
  const { effects } = engine.allPacksOff(), [found] = path.relative(parked, theirs).split(path.sep);
  assert.deepEqual(effects.filter((line) => names.some((name) => line.startsWith(`${name} `))), [`changelog stays on for Cursor: ${says(made, place)}.`]);
  assert.deepEqual([under(path.join(skills, "changelog")), fs.readdirSync(skills), fs.readdirSync(parked).sort(), under(path.join(parked, "release-notes"))], [whole, ["changelog"], [found, "release-notes"].sort(), whole]);
  assert.deepEqual([theirsNow(), loadQuarantine(homes.packdeck).map((entry) => entry.name)], [kept, ["release-notes"]]);
  fs.rmSync(path.join(parked, found), { recursive: true });
  engine.allPacksOff();
  assert.deepEqual([fs.readdirSync(skills), names.map((name) => under(path.join(parked, name)))], [[], [whole, whole]]);
});

// Intent: the same ruling, "refuse only moves Packdeck cannot verify", with "All off and other switches still go through, name
// the skill they left on": here on a disk whose changes the system does not report in full.
if (process.platform === "linux") test("All off names each skill it leaves on because its copy could not be told from somebody else's, and a later one works", (t) => {
  const { engine, disabled, skill, skillRoot } = setup(t, "cursor"), skills = skillRoot("cursor"), names = ["changelog", "release-notes"];
  for (const name of names) skill(path.join(skills, name), name);
  engine.scan();
  const { statfsSync } = fs;
  const { mock } = t.mock.method(fs, "statfsSync", (at: string) => Object.assign(statfsSync(at), { type: 0x65735546 }));
  const { effects } = engine.allPacksOff();
  for (const name of names) assert.deepEqual(effects.filter((line) => line.startsWith(`${name} `)), [`${name} stays on for Cursor: Packdeck could not make sure that nobody else changes its copy in ${path.join(disabled, "cursor")} (not every change there is reported), so it moved nothing.`]);
  assert.deepEqual([names.map((name) => under(path.join(skills, name))), under(disabled)], [[whole, whole], []]);
  mock.restore();
  engine.allPacksOff();
  assert.deepEqual([fs.readdirSync(skills), names.map((name) => under(path.join(disabled, "cursor", name)))], [[], [whole, whole]]);
});

// Intent: the ruling that switching stays possible, "Keep switching with a verified move": a skill's folder is put back by an
// ordinary copy, so one that a disk does not report every change of can be switched off, and comes back whole.
if (process.platform === "linux") test("a skill on a disk that does not report every change is switched off and comes back whole", (t) => {
  const { homes, engine, disabled, skill, skillRoot } = setup(t, "cursor"), skills = skillRoot("cursor"), folder = path.join(skills, "changelog"), parked = path.join(disabled, "cursor", "changelog");
  skill(folder, "changelog");
  engine.scan();
  const { statfsSync } = fs;
  t.mock.method(fs, "statfsSync", (at: string) => Object.assign(statfsSync(at), at.startsWith(skills) ? { type: 0x65735546 } : {}));
  engine.allPacksOff();
  assert.deepEqual([fs.existsSync(folder), under(parked)], [false, whole]);
  engine.restore();
  assert.deepEqual([under(folder), fs.existsSync(parked), loadQuarantine(homes.packdeck)], [whole, false, []]);
});
