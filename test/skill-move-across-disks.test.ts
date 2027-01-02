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
import { denyList, denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { asOnWindows, beside, clearBeside, exactly, filesInCopy, HIDDEN, ignoresCase, isAtRest, isCopy, isHidden, lookAlikes, moveTest, onAnotherDisk, openAll, putAlike, reason, stand, under, whenHidden, withoutChangeTime } from "./two-disks.ts";

// Packdeck protects its copy on Windows in another way than on Linux, so what goes by that is tried in both.
const windows = process.platform === "win32", systems = windows ? [""] : ["", " on Windows"];

function setup(t: TestContext, ...agents: ("claude" | "codex" | "kimi" | "opencode" | "cursor")[]) {
  // Registered ahead of the removal of the scratch folder, which a closed folder would stop.
  t.after(() => { t.mock.reset(); openAll(root); });
  const root = scratchFolder(t, "packdeck-disks-");
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, ...agents.map((id) => homes[id]!)]) fs.mkdirSync(home, { recursive: true });
  const disabled = path.join(homes.packdeck, "disabled");
  onAnotherDisk(t, homes.packdeck);
  // Switches one skill off, as every step in this file that somebody interrupts.
  const off = () => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "changelog", harness: "cursor", enabled: false });
  const skill = (folder: string, name: string) => {
    fs.mkdirSync(path.join(folder, "templates"), { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: Keeps CHANGELOG.md in order after each merge\n---\n\nStart from templates/minor.md.\n`);
    fs.writeFileSync(path.join(folder, "templates", "minor.md"), "## Added\n\n## Fixed\n");
    // A skill cloned from a repository keeps this folder, which Packdeck's own scan passes over.
    fs.mkdirSync(path.join(folder, ".git"));
    fs.writeFileSync(path.join(folder, ".git", "config"), "[core]\n\tbare = false\n");
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  return { root, homes, engine, disabled, off, skill, skillRoot: (id: string) => homes.skillRoots.find((item) => item.id === id)!.path };
}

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
] as const) moveTest(`whatever keeps two skills of ${packId} from moving to another disk, each stays on whole and is named, and every other switch goes through`, (t) => {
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
  assert.throws(() => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "changelog", harness: "cursor", enabled: false }), new RegExp(`changelog stays on for ${agentName("cursor")}: Packdeck could not read `));
  assert.deepEqual(look(), before);
});

// Intent: "a later try works", for a skill whose place on the other disk holds only the folder that the move of a skill inside it
// left there for the next one. Anything else there is somebody's: VISION.md, "A file or folder that someone edited by hand is left
// as it is and named, never overwritten or removed".
for (const system of systems) for (const inner of ["notes", "tools/notes"]) moveTest(`a skill goes off and on again after its ${inner} was switched off and on and then deleted, and stays on while something else is in its place${system}`, (t) => {
  if (system) asOnWindows(t);
  const { engine, disabled, skill, skillRoot, homes } = setup(t, "cursor"), skills = skillRoot("cursor"), suite = path.join(skills, "release"), notes = path.join(suite, inner);
  const place = path.join(disabled, "cursor", "release"), left = path.dirname(path.join(place, inner)), aside = path.join(homes.packdeck, "aside");
  skill(suite, "release");
  skill(notes, "notes");
  const go = (relativePath: string, enabled: boolean) => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath, harness: "cursor", enabled });
  const offAndOn = () => {
    go("release", false);
    const [{ quarantinePath }] = loadQuarantine(homes.packdeck);
    assert.deepEqual([fs.readdirSync(skills), under(quarantinePath)], [[], whole]);
    go("release", true);
    assert.deepEqual([under(suite), loadQuarantine(homes.packdeck), under(disabled)], [whole, [], []]);
  };
  go(`release/${inner}`, false);
  go(`release/${inner}`, true);
  assert.deepEqual(under(suite), [...whole, ...whole.map((file) => `${inner}/${file}`)].sort());
  fs.rmSync(notes, { recursive: true });
  offAndOn();

  const holdsOne = (folder: string) => fs.mkdirSync(path.join(folder, HIDDEN), { recursive: true });
  const others: Record<string, () => (() => void) | void> = {
    "a file beside such a folder": () => { holdsOne(left); fs.writeFileSync(path.join(left, "draft.md"), "Written by hand\n"); },
    "a link to a folder that holds one": () => { holdsOne(path.join(homes.packdeck, "theirs")); fs.symlinkSync(path.join(homes.packdeck, "theirs"), left, "junction"); },
    "an empty folder": () => { fs.mkdirSync(left); },
    // A listing is refused by the system the test runs on, which the stand-in for Windows does not change.
    ...(system ? {} : { "a folder that refuses its listing": () => { holdsOne(left); return denyList(left); } }),
  };
  for (const [what, put] of Object.entries(others)) {
    // Windows keeps no folder there between moves.
    const kept = fs.existsSync(left);
    if (kept) fs.renameSync(left, aside);
    const made = fs.mkdirSync(path.dirname(left), { recursive: true }) ?? left;
    const undo = put(), before = [exactly(left), exactly(suite)];
    let message = "";
    try { go("release", false); } catch (error) { message = (error as Error).message; }
    assert.ok(message.startsWith(`release stays on for ${agentName("cursor")}: ${place} already exists`), `${what}: ${message}`);
    assert.deepEqual([exactly(left), exactly(suite)], before, what);
    undo?.();
    fs.rmSync(made, { recursive: true });
    if (kept) fs.renameSync(aside, left);
  }
  offAndOn();
});

// Intent: Packdeck names each folder of subagents or commands that it cannot open, so that the person can open it again. The one
// it keeps closed for its next move is not for them to open, and it must not hide what is beside it.
moveTest("a subagent and a command switched off and on leave no folder that the lists name as one Packdeck cannot open", (t) => {
  const { engine, homes } = setup(t, "claude"), files = ["agents/planner.md", "commands/release/draft.md", "commands/release/notes.md"];
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(homes.claude, file)), { recursive: true });
    fs.writeFileSync(path.join(homes.claude, file), `---\nname: ${path.basename(file, ".md")}\ndescription: Drafts the next release from merged pull requests\n---\n\nStart from CHANGELOG.md.\n`);
  }
  const closed: string[] = [], unopened = (folder: string) => { closed.push(folder); };
  const listed = () => [...engine.agents({}, unopened), ...engine.commands({}, unopened)].map(({ name }) => name).sort();
  const names = listed(), agent = engine.agents()[0].id, command = engine.commands()[0].id;
  assert.equal(names.length, 3);
  for (const on of [false, true]) {
    engine.toggleAgent(agent, on);
    engine.toggleCommand(command, on);
    assert.deepEqual([listed(), closed, under(homes.claude).length], [names, [], on ? 3 : 1]);
  }
});

// Intent: "leave no partial copy behind", and VISION.md: "A switch that fails part way is undone". A copy that cannot be
// written, as on a full disk, stops the switch, which must leave nothing in the next one's way. The failure is real: the
// skill's deepest folder is as long as a path may be, and its copy's path is longer. On Node 22.18 the copy Node makes in
// C++ ends the whole process there.
moveTest("a copy that fails part way stops the switch, puts back what moved and leaves nothing in the way of the next one", { skip: process.platform === "win32" && "Windows has no path limit that would stop this copy" }, (t) => {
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

// Intent: docs/hooks.md, "with nothing lost", for a skill as for a subagent: the original is the only whole one until all
// of it is at the place. Every entry in turn goes from the copy once Packdeck has looked at the last file there for the last
// time, just before it would remove the original.
moveTest("a skill switched off keeps its folder when something goes from the copy just before that folder would be removed", (t) => {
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
// removed", and the ruling that Packdeck protects replacements in its hidden copy, for a skill as for a subagent. What somebody can
// find of that is replaced as soon as Packdeck made it: by a link, or by another folder that looks just like it. On Linux that is a
// closed folder, and on Windows the copy and each folder in it.
for (const { system, entry } of [...systems.map((system) => ({ system, entry: "" })), { system: windows ? "" : " on Windows", entry: "templates" }]) for (const link of [false, true]) {
  moveTest(`${link ? "a link" : "a folder"} somebody puts in place of ${entry ? "a folder in the hidden copy" : "what is hidden"} while a skill is switched off${system} stays and is named, and a later try works${entry || system || windows ? "" : " once it is out of the way"}`, (t) => {
    const { root, disabled, engine, off, skill, skillRoot } = setup(t, "cursor");
    const from = path.join(skillRoot("cursor"), "changelog"), to = path.join(disabled, "cursor", "changelog"), theirs = path.join(root, "Notes");
    skill(from, "changelog");
    fs.mkdirSync(theirs);
    fs.writeFileSync(path.join(theirs, "notes.md"), "Kept by hand");
    engine.scan();
    if (system) asOnWindows(t);
    let place = "";
    const kept = () => { const { ino, ctimeNs } = fs.lstatSync(place, { bigint: true }); return [ino, ctimeNs, stand(place), stand(theirs)]; };
    let theirsNow: unknown;
    whenHidden(t, to, (made) => {
      if (place) return;
      place = path.join(made, entry);
      fs.renameSync(place, `${place}-moved`);
      if (link) fs.symlinkSync(theirs, place, "junction");
      else putAlike(`${place}-moved`, place);
      theirsNow = kept();
    });
    assert.throws(off, (error: Error) => { assert.ok(error.message.endsWith(` was moved, changed or replaced, or could not be checked. Packdeck could not clean up its copy of changelog. Check ${place}`), error.message); return true; });
    assert.deepEqual([kept(), under(from), fs.existsSync(to)], [theirsNow, whole, false]);
    // Packdeck has one name for its closed folder, and on Windows another one for each copy.
    if (process.platform === "linux") {
      assert.throws(off, (error: Error) => { assert.equal(error.message, `changelog stays on for ${agentName("cursor")}: ${place} is not as Packdeck left it. Check it and move it away before you try again`); return true; });
      assert.deepEqual(kept(), theirsNow);
      fs.renameSync(place, `${place}-theirs`);
      place += "-theirs";
      theirsNow = kept();
    }
    off();
    assert.deepEqual([kept(), fs.existsSync(from), under(to)], [theirsNow, false, whole]);
  });
}

// Intent: "leave no partial copy", and VISION.md: "A file or folder that someone edited by hand is left as it is and named,
// never overwritten or removed", on a disk that fills part way through a file, also where only its content tells that a file
// was rewritten.
const refusedBy = "ENOSPC: refused by the disk";
for (const { system, back } of [...systems.map((system) => ({ system, back: "" })), ...(windows ? [] : [{ system: " on Windows", back: " and set the time of its last change back" }])]) moveTest(`nothing stays of a skill switched off${system} when that disk fills part way through a file, but for a file somebody rewrote there meanwhile${back}`, (t) => {
  const { homes, engine, disabled, off, skill, skillRoot } = setup(t, "cursor");
  const from = path.join(skillRoot("cursor"), "changelog"), to = path.join(disabled, "cursor", "changelog");
  skill(from, "changelog");
  // The incomplete file never gets its original time. Give it whole milliseconds too, so an edit can restore that exact time.
  const time = new Date("2026-08-01T10:00:00Z");
  for (const file of whole) fs.utimesSync(path.join(from, file), time, time);
  engine.scan();
  if (back) withoutChangeTime(t, disabled);
  if (system) asOnWindows(t);
  const copied = filesInCopy(t), { readdirSync, writeSync } = fs;
  let parts = 0, full = true, rewrite = "", theirs = "", failed = false;
  t.mock.method(fs, "writeSync", (handle: number, part: Buffer, done: number) => {
    if (!full || !copied.has(handle) || parts++ === 0) return writeSync(handle, part, done);
    if (parts === 2) {
      const written = writeSync(handle, part, done, 5);
      if (back) fs.futimesSync(handle, time, time);
      return written;
    }
    failed = true;
    throw Object.assign(new Error(refusedBy), { code: "ENOSPC" });
  });
  // Packdeck lists the copy as it starts to take it away.
  t.mock.method(fs, "readdirSync", (folder: string, options?: { recursive: boolean }) => {
    if (failed && rewrite && isCopy(folder)) {
      [failed, theirs] = [false, path.join(folder, rewrite)];
      const { atime, mtime, size } = fs.lstatSync(theirs);
      // Only the change time tells of this edit on Linux, where nobody else gets into the closed folder without a report, and
      // where the time that a change gets can be the same as that of one right before it.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      fs.writeFileSync(theirs, "x".repeat(size));
      fs.utimesSync(theirs, atime, mtime);
    }
    return readdirSync(folder, options);
  });
  assert.throws(off, (error: Error) => { assert.equal(reason(error.message), refusedBy); return true; });
  assert.deepEqual([parts, under(from), beside(to), loadQuarantine(homes.packdeck)], [3, whole, [], []]);

  // The first file is whole by then and the second one is not.
  const kept: string[] = [], left = () => [...new Set(kept.map((file) => path.relative(path.dirname(to), file).split(path.sep)[0]))];
  for (const [index, file] of whole.slice(0, 2).entries()) {
    [parts, rewrite, failed] = [0, path.normalize(file), false];
    let message = "";
    assert.throws(off, (error: Error) => { message = error.message; return true; });
    assert.equal(message, `${refusedBy}. Packdeck could not clean up its copy of changelog. Check ${theirs}.`);
    assert.match(fs.readFileSync(theirs, "utf8"), file === "SKILL.md" ? /^x{5}$/ : /^x{6,}$/);
    // On Linux tampering inside .packdeck-move spoils its stamp so later retries refuse it until moved away.
    if (process.platform === "linux" && !system) {
      const closed = path.join(path.dirname(to), HIDDEN);
      assert.equal(isAtRest(closed), false);
      assert.throws(off, (error: Error) => { assert.equal(error.message, `changelog stays on for ${agentName("cursor")}: ${closed} is not as Packdeck left it. Check it and move it away before you try again`); return true; });
      const aside = `${closed}-kept-${index}`;
      fs.renameSync(closed, aside);
      theirs = path.join(aside, path.relative(closed, theirs));
    }
    kept.push(theirs);
    assert.deepEqual([beside(to).sort(), under(from), loadQuarantine(homes.packdeck)], [left().sort(), whole, []]);
  }

  full = false;
  off();
  assert.deepEqual([fs.existsSync(from), under(to), beside(to).sort(), kept.map((file) => fs.existsSync(file))], [false, whole, [...left(), "changelog"].sort(), [true, true]]);
});

// Intent: the ruling that Packdeck protects replacements in its hidden copy, for the folder it is about to write in. Bounded check
// of it on the real engine: right before every step that makes or changes something in the copy or beside its place, or goes into
// a folder for that, somebody puts a folder that looks just like it in its place, which stays exactly as it is.
for (const system of systems) moveTest(`a folder somebody puts where Packdeck is about to write the copy of a skill switched off${system} stays as it is, and a later try works`, (t) => {
  const { homes, engine, disabled, off, skill, skillRoot } = setup(t, "cursor");
  const from = path.join(skillRoot("cursor"), "changelog"), to = path.join(disabled, "cursor", "changelog"), parked = path.dirname(to);
  skill(from, "changelog");
  engine.scan();
  if (system) asOnWindows(t);
  // The way back on keeps no times.
  const date = () => { for (const file of ["", ...(fs.readdirSync(from, { recursive: true }) as string[])].sort().reverse()) fs.utimesSync(path.join(from, file), new Date(2026, 2, 1), new Date(2026, 2, 1)); };
  date();
  const original = stand(from), somebody = lookAlikes(t, parked, exactly);
  let round = 0;
  for (let last = false; !last; round += 1) {
    fs.mkdirSync(parked, { recursive: true });
    let message = "";
    const { reached, theirs, put } = somebody.during(round, () => { try { off(); } catch (error) { ({ message } = error as Error); } });
    last = !reached;
    if (theirs) {
      assert.deepEqual([exactly(theirs), message.includes(theirs)], [put, true], `step ${round}: ${message}`);
      assert.deepEqual([stand(from), loadQuarantine(homes.packdeck)], [original, []], `step ${round}: ${message}`);
      for (const at of [to, path.join(`${parked}-moved`, "any")]) if (fs.existsSync(path.dirname(at))) clearBeside(at);
      fs.rmSync(`${parked}-moved`, { recursive: true, force: true });
    } else {
      assert.deepEqual([message, stand(to), fs.existsSync(from), beside(to)], ["", original, false, ["changelog"]], `step ${round}`);
      if (last) continue;
      engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "changelog", harness: "cursor", enabled: true });
      date();
      clearBeside(to);
    }
  }
  // Going into the folder of each of the three files and writing it are steps of their own.
  assert.ok(round > 2 * whole.length, `${round} steps`);
});

// Intent: "All off and other switches still go through, name the skill they left on", when what keeps a skill from moving
// turns up only in the middle of its copy, whether or not a part of that has to stay. Each happens as soon as what is hidden is
// made, as the last folder of the copy gets its mode, or as the finished copy takes its place, and returns what must stay as it is
// from then on. On Windows somebody can also change what is in the copy. Where they put something in place of the closed folder on Linux,
// the next skill that would go to the same place stays on too, since Packdeck makes no other folder there.
const most = process.platform === "linux" ? Number(fs.readFileSync("/proc/sys/fs/inotify/max_queued_events", "utf8")) : 0;
const keepNotes = (folder: string) => { fs.mkdirSync(folder); fs.writeFileSync(path.join(folder, "notes.md"), "Kept by hand"); return folder; };
const unsure = (file: string) => `${file} was moved, changed or replaced, or could not be checked`;
const stayed = (file: string) => `. Packdeck could not clean up its copy of changelog. Check ${file}`;
const edit = (file: string) => { fs.appendFileSync(file, "Kept by hand"); return file; };
const onWindows = windows ? "" : " on Windows", inCopy = (copy: string, file: string) => path.join(copy, ...file.split("/"));
const losses: { what: string; systems: string[]; at?: "chmodSync" | "last"; happen: (hidden: string, place: string) => string; says: (hidden: string, place: string) => string }[] = [
  { what: "somebody replaces what is hidden", systems, happen: (hidden) => { fs.renameSync(hidden, `${hidden}-moved`); return keepNotes(hidden); }, says: (hidden) => unsure(hidden) + stayed(hidden) },
  { what: "somebody moves away what is hidden", systems: [""], happen: (hidden) => { fs.renameSync(hidden, `${hidden}-moved`); return `${hidden}-moved`; }, says: (hidden) => unsure(hidden) + stayed(hidden) },
  { what: "somebody replaces a folder in its copy", systems: [onWindows], happen: (hidden) => { const folder = inCopy(hidden, "templates"); fs.renameSync(folder, `${folder}-moved`); return keepNotes(folder); }, says: (hidden) => unsure(inCopy(hidden, "templates")) + stayed(inCopy(hidden, "templates")) },
  { what: "somebody edits a file in its copy", systems: [onWindows], at: "chmodSync", happen: (hidden) => edit(inCopy(hidden, "SKILL.md")), says: (hidden) => `Quarantine copy verification failed for changelog; original folder left intact${stayed(inCopy(hidden, "SKILL.md"))}` },
  { what: "somebody edits a file in its copy where the scan does not look", systems: [onWindows], at: "chmodSync", happen: (hidden) => edit(inCopy(hidden, ".git/config")), says: (hidden) => unsure(inCopy(hidden, ".git/config")) + stayed(inCopy(hidden, ".git/config")) },
  { what: "somebody makes a folder at its place", systems, happen: (_, place) => keepNotes(place), says: (_, place) => `${place} already exists` },
  // On Windows PowerShell takes the last step, out of reach of a stand-in.
  ...(windows ? [] : [{ what: "somebody makes a folder at its place at the last instant", systems: [""], at: "last" as const, happen: (_: string, place: string) => keepNotes(place), says: (_: string, place: string) => `${place} already exists` }]),
  ...(most ? [{ what: "more happens beside its copy than the system surely reports", systems: [""], happen: (hidden: string) => { for (let round = 0; round * 2 <= most; round += 1) { fs.mkdirSync(`${hidden}-drafts`); fs.rmdirSync(`${hidden}-drafts`); } return hidden; }, says: (hidden: string) => unsure(hidden) + stayed(hidden) }] : []),
];
for (const { what, systems, at, happen, says } of losses) for (const system of systems) moveTest(`All off${system} leaves a skill on when ${what}, says so and switches the other ones`, (t) => {
  const { homes, engine, disabled, skill, skillRoot } = setup(t, "cursor", "kimi"), skills = skillRoot("cursor"), names = ["changelog", "release-notes"], elsewhere = path.join(skillRoot("agents"), "triage");
  for (const name of names) skill(path.join(skills, name), name);
  skill(elsewhere, "triage");
  engine.scan();
  if (system) asOnWindows(t);
  const { chmodSync, renameSync } = fs, parked = path.join(disabled, "cursor"), place = path.join(parked, "changelog");
  let hidden = "", theirs = "", kept: unknown;
  const meet = () => { theirs = happen(hidden, place); kept = stand(theirs); };
  whenHidden(t, place, (made) => { if (hidden) return; hidden = made; if (!at) meet(); });
  t.mock.method(fs, "chmodSync", (file: string, mode: fs.Mode) => { const whole = path.resolve(file); chmodSync(file, mode); if (at === "chmodSync" && !theirs && whole === inCopy(hidden, "templates")) meet(); });
  t.mock.method(fs, "renameSync", (from: string, to: string) => { if (at === "last" && !theirs && path.resolve(to) === place && path.dirname(path.resolve(from)) === hidden) meet(); renameSync(from, to); });
  const { effects } = engine.allPacksOff(), others = beside(place).filter((name) => ![theirs, `${hidden}-moved`].some((left) => `${left}${path.sep}`.startsWith(path.join(parked, name, path.sep))));
  const both = isHidden(theirs) && process.platform === "linux" && fs.existsSync(path.join(theirs, "notes.md")), stay = both ? names : ["changelog"], go = both ? [] : ["release-notes"];
  assert.deepEqual(effects.filter((line) => [...names, "triage"].some((name) => line.startsWith(`${name} `))).map(reason), [
    `changelog stays on for ${agentName("cursor")}: ${says(hidden, place)}.`,
    ...(both ? [`release-notes stays on for ${agentName("cursor")}: ${hidden} is not as Packdeck left it. Check it and move it away before you try again.`] : []),
  ]);
  assert.deepEqual([stay.map((name) => under(path.join(skills, name))), fs.readdirSync(skills).sort(), others, go.map((name) => under(path.join(parked, name)))], [stay.map(() => whole), stay, go, go.map(() => whole)]);
  // Packdeck goes on using its folder where only its reports were lost.
  assert.deepEqual([fs.existsSync(elsewhere), theirs === hidden && !both ? kept : stand(theirs), loadQuarantine(homes.packdeck).map((entry) => entry.name).sort()], [false, kept, [...go, "triage"]]);
  openAll(parked);
  for (const name of fs.readdirSync(parked)) if (name !== "release-notes") fs.rmSync(path.join(parked, name), { recursive: true });
  engine.allPacksOff();
  assert.deepEqual([fs.readdirSync(skills), names.map((name) => under(path.join(parked, name)))], [[], [whole, whole]]);
});

// Intent: the same ruling, "refuse only moves Packdeck cannot verify", with "All off and other switches still go through, name
// the skill they left on": here on a disk of a kind on which Packdeck cannot tell its own entries from others.
if (process.platform === "linux") moveTest("All off names each skill it leaves on because its copy could not be told from somebody else's, and a later one works", (t) => {
  const { engine, disabled, skill, skillRoot } = setup(t, "cursor"), skills = skillRoot("cursor"), names = ["changelog", "release-notes"];
  for (const name of names) skill(path.join(skills, name), name);
  engine.scan();
  const { statfsSync } = fs;
  const { mock } = t.mock.method(fs, "statfsSync", (at: string) => Object.assign(statfsSync(at), { type: 0x65735546 }));
  const { effects } = engine.allPacksOff();
  for (const name of names) assert.deepEqual(effects.filter((line) => line.startsWith(`${name} `)), [`${name} stays on for ${agentName("cursor")}: Packdeck could not make sure that nobody else changes its copy in ${path.join(disabled, "cursor")} (it cannot tell for sure there which entries are its own), so it moved nothing.`]);
  assert.deepEqual([names.map((name) => under(path.join(skills, name))), under(disabled)], [[whole, whole], []]);
  mock.restore();
  engine.allPacksOff();
  assert.deepEqual([fs.readdirSync(skills), names.map((name) => under(path.join(disabled, "cursor", name)))], [[], [whole, whole]]);
});

// Intent: the ruling that switching stays possible, "Keep switching with a verified move": a skill's folder is put back by an
// ordinary copy, so one on a disk of an unknown kind can be switched off, and comes back whole.
if (process.platform === "linux") moveTest("a skill on a disk of an unknown kind is switched off and comes back whole", (t) => {
  const { homes, engine, disabled, skill, skillRoot } = setup(t, "cursor"), skills = skillRoot("cursor"), folder = path.join(skills, "changelog"), parked = path.join(disabled, "cursor", "changelog");
  skill(folder, "changelog");
  engine.scan();
  const { statfsSync } = fs;
  t.mock.method(fs, "statfsSync", (at: string) => Object.assign(statfsSync(at), path.resolve(at) === skills ? { type: 0x65735546 } : {}));
  engine.allPacksOff();
  assert.deepEqual([fs.existsSync(folder), under(parked)], [false, whole]);
  engine.restore();
  assert.deepEqual([under(folder), fs.existsSync(parked), loadQuarantine(homes.packdeck)], [whole, false, []]);
});
