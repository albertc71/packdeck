// Intent: a finding while switches were made to go on beside a closed agent folder: when a folder stopped opening while a
// switch was writing, the other agents kept part of the refused switch, and a later Restore left Packdeck's entries in
// their files. VISION.md: "A switch that fails part way is undone, or its error names each copy that still holds the
// change."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { loadApprovals } from "../src/approvals.ts";
import { loadProfiles, loadState } from "../src/store.ts";
import { agentFiles, agentFolders, filesOf, inside, passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

const skip = readsEverything || passesThrough;

// Stays off, and holds a skill from each folder a profile is written in. No switch here is about this profile, so whichever
// folder closes, its plugin keeps them all.
function addReviews(engine: ReturnType<typeof agentFolders>["engine"]) {
  engine.createProfile("Reviews");
  for (const [root, name] of [["claude", "code-review"], ["codex", "deploy-checks"], ["gemini", "screenshots"], ["grok", "release-notes"]]) engine.addToProfile("Reviews", `installed:${root}`, name);
}

// One profile is on. No switch here is about the one that holds a skill from Cursor's folder, but its plugin is written too.
function prepared(t: TestContext, claudePlugins?: Record<string, boolean>) {
  let onWrite = (_file: string) => {};
  const { home, homes, engine, write, skill, snapshot } = agentFolders(t, { beforeWrite: (file) => onWrite(file) });
  if (claudePlugins) write(".claude/settings.json", JSON.stringify({ enabledPlugins: claudePlugins }));
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  skill("bugs/skills/triage", "Sorts new bugs by area");
  const original = filesOf(home);
  const [team, bugs] = ["team", "bugs"].map((folder) => engine.add(path.join(home, folder)).id);
  snapshot();
  for (const [profile, pack, name] of [["Daily", team], ["Release", bugs], ["Standup", "installed:cursor", "refactor"]]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, pack, name);
  }
  addReviews(engine);
  engine.on("Daily");
  const onRecord = () => Object.keys(loadState(homes.packdeck).grokPlugins ?? {});
  return { home, engine, team, bugs, original, onRecord, profiles: () => loadProfiles(homes.packdeck), beforeWrites: (hook: typeof onWrite) => { onWrite = hook; } };
}
type World = ReturnType<typeof prepared>;

const switches: Record<string, (world: World) => string[]> = {
  "a profile on": ({ engine }) => engine.on("Release").effects,
  "a profile off": ({ engine }) => engine.off("Daily").effects,
  "a pack into a profile that is on": ({ engine, bugs }) => engine.addToProfile("Daily", bugs).report!.effects,
  // Codex, Grok Build and Pi switch it in their settings; the other agents that read ~/.agents need its folder moved.
  "an installed skill off": ({ engine }) => engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "house-style", enabled: false }).effects,
  // Antigravity keeps it in a second settings file, written right after the one that holds its plugins.
  "a library skill off": ({ engine }) => engine.skillSwitch("sprint-notes", false).effects,
};

const emptied = (folder: string) => {
  const away = `${folder}.away`;
  const moveContents = (from: string, to: string) => {
    for (const name of fs.readdirSync(from)) fs.renameSync(path.join(from, name), path.join(to, name));
  };
  fs.mkdirSync(away);
  moveContents(folder, away);
  return () => {
    for (const name of fs.readdirSync(folder)) fs.rmSync(path.join(folder, name), { recursive: true });
    moveContents(away, folder);
    fs.rmdirSync(away);
  };
};

// A drive that drops out can leave a folder that refuses to open, none at all, or the empty one it was mounted on, which an
// agent may start to fill again.
const ways: Record<string, (folder: string) => () => void> = {
  "cannot be opened": denyRead,
  "is gone": (folder) => {
    fs.renameSync(folder, `${folder}.away`);
    return () => {
      fs.rmSync(folder, { recursive: true, force: true });
      fs.renameSync(`${folder}.away`, folder);
    };
  },
  "loses its contents": emptied,
  "loses its contents and gets a new skills folder": (folder) => {
    const back = emptied(folder);
    fs.mkdirSync(path.join(folder, "skills"));
    return back;
  },
};

type Change = { kind: "settings" | "copy" | "move" | "moved"; place: string };

// Runs a switch and calls before ahead of each write of an agent's settings and each change in Grok's plugins folder, and
// once more right after a plugin was moved there, before the switch looks at it again. Copying a plugin there is told apart
// from moving or removing one.
function watching(t: TestContext, world: Pick<World, "home" | "beforeWrites">, run: () => string[], before: (change: Change) => void) {
  const plugins = path.join(world.home, ".grok/plugins");
  const tell = (kind: Change["kind"], file: string) => before({ kind, place: path.relative(world.home, file).replace(/packdeck-[0-9a-f]+/, "packdeck-TAG") });
  const watch = (name: "mkdirSync" | "writeFileSync" | "copyFileSync" | "renameSync" | "rmSync", at: 0 | 1, kind: Change["kind"]) => {
    const original = fs[name] as (...args: unknown[]) => unknown;
    return t.mock.method(fs, name, (...args: unknown[]) => {
      const watched = inside(String(args[at]), [plugins]);
      if (watched) tell(kind, String(args[at]));
      const result = original(...args);
      if (watched && name === "renameSync") tell("moved", String(args[at]));
      return result;
    });
  };
  const watched = [watch("mkdirSync", 0, "copy"), watch("writeFileSync", 0, "copy"), watch("copyFileSync", 1, "copy"), watch("renameSync", 1, "move"), watch("rmSync", 0, "move")];
  world.beforeWrites((file) => tell("settings", file));
  try {
    return { refused: false, said: run().join("\n") };
  } catch (error) {
    return { refused: true, said: (error as Error).message };
  } finally {
    world.beforeWrites(() => {});
    for (const { mock } of watched) {
      mock.restore();
      mock.resetCalls();
    }
  }
}

// Closes folder just before the change of the given number and opens it again once the switch has ended. made lists the
// changes that came first, and put the files that stand in an emptied folder by then.
function closingAt(t: TestContext, world: World, folder: string, close: (folder: string) => () => void, number: number, run: () => string[]) {
  let reopen: (() => void) | undefined;
  const made: Change[] = [];
  try {
    const ended = watching(t, world, run, (change) => {
      if (reopen) return;
      if (made.length === number) reopen = close(path.join(world.home, folder));
      else made.push(change);
    });
    assert.ok(reopen, `~/${folder} closed during the switch`);
    const put = close === denyRead ? [] : [...filesOf(world.home).keys()].filter((file) => inside(file, [folder]));
    return { ...ended, made, put };
  } finally {
    reopen?.();
  }
}

// Bounded check of one rule on the real engine: when an agent's own folder stops opening or empties during a switch, every
// other agent's files and the plugins Packdeck generates are as they were before a switch that refuses, or as the switch
// leaves them if it still finishes; a refused switch names the folder and each file or plugin copy there that still holds
// the change, and no other copy, and never says of a folder it could not open that its files went missing; and once the
// folder is back, Restore leaves every file as it was before Packdeck, whether or not the same switch is asked for again
// first. Nothing is written in a folder that is gone or empty by then. The bound is one folder closing once, just before
// each settings write of five switches: a profile switched on, one switched off, a pack put into one that is on, an
// installed skill off, and a library skill off.
// - Refusing to open: each of the four folders a profile is written in, and for the profile switched on also Cursor's,
//   which a switch only reads. Only for that profile is the switch asked for again. For the skill, Codex's and Grok's.
// - Missing: the same four for the profile switched on, Grok's for the pack, and Codex's and Grok's for the skill.
// - Emptied: Antigravity's for all five and Grok's for the first four. For the profiles, and Antigravity's for the library
//   skill, also with a new skills folder made there at once. Claude Code's and Codex's for the profile switched on. For that
//   one also Grok's when a person had deleted its settings file before, so that only a plugin copy is there to miss.
// Grok's folder also closes before each plugin in it is moved or removed and right after each move, and for the pack before
// each step of copying one.
const written = [".claude", ".codex", ".gemini", ".grok"];
type Case = { folder: string; how: keyof typeof ways; again?: true; copies?: true; withoutSettings?: true };
const refusing = (folders: string[]) => folders.map((folder): Case => ({ folder, how: "cannot be opened" }));
const antigravity = ".gemini/config";
const emptying = (folder: string) => ["loses its contents", "loses its contents and gets a new skills folder"].map((how): Case => ({ folder, how }));
const cases: Record<keyof typeof switches, Case[]> = {
  "a profile on": [...refusing([...written, ".cursor"]), ...refusing(written).map((item): Case => ({ ...item, again: true })), ...written.map((folder): Case => ({ folder, how: "is gone" })), ...[".claude", ".codex"].map((folder): Case => ({ folder, how: "loses its contents" })), ...emptying(antigravity), ...emptying(".grok"), { folder: ".grok", how: "loses its contents", withoutSettings: true }],
  "a profile off": [...refusing(written), ...emptying(antigravity), ...emptying(".grok")],
  "a pack into a profile that is on": [...refusing([".claude", ".codex", ".gemini"]), { folder: ".grok", how: "cannot be opened", copies: true }, { folder: ".grok", how: "is gone" }, { folder: antigravity, how: "loses its contents" }, { folder: ".grok", how: "loses its contents", copies: true }],
  "an installed skill off": [...refusing([".codex", ".grok"]), { folder: ".codex", how: "is gone" }, { folder: ".grok", how: "is gone" }, { folder: antigravity, how: "loses its contents" }, { folder: ".grok", how: "loses its contents" }],
  "a library skill off": emptying(antigravity).map((item): Case => ({ ...item, again: true })),
};
for (const [name, run] of Object.entries(switches)) {
  test(`whenever an agent's folder closes while Packdeck switches ${name}, the other agents' files are put back and Restore leaves nothing behind`, { skip }, (t) => {
    const clean = prepared(t);
    const changes: Change[] = [];
    assert.equal(watching(t, clean, () => run(clean), (change) => changes.push(change)).refused, false);
    assert.deepEqual(clean.onRecord().filter((copy) => !fs.existsSync(copy)), [], "a copy set aside goes off the record with its folder");
    const switched = { files: filesOf(clean.home), profiles: clean.profiles() };
    for (const { folder, how, again, copies, withoutSettings } of cases[name]) {
      let refusals = 0;
      for (const [number, { kind, place }] of changes.entries()) {
        if (kind !== "settings" && (folder !== ".grok" || (kind === "copy" && !copies))) continue;
        const world = prepared(t);
        if (withoutSettings) fs.rmSync(path.join(world.home, folder, "config.toml"));
        const before = { files: filesOf(world.home), profiles: world.profiles() };
        const { refused, said, put } = closingAt(t, world, folder, ways[how], number, () => run(world));
        const label = `~/${folder}${withoutSettings ? ", without its settings file," : ""} ${how} ${{ settings: `before ${place} is written`, copy: `before ${place} is copied`, move: `before ${place} is moved or removed`, moved: `right after ${place} was moved there` }[kind]}`;
        assert.deepEqual(put, [], `${label}, nothing is written there: ${said}`);
        const expected = refused ? before : switched;
        const files = filesOf(world.home);
        const others = (all: Map<string, string>) => new Map([...all].filter(([file]) => !inside(file, [folder])));
        assert.deepEqual(others(files), others(expected.files), `${label}: ${said}`);
        assert.deepEqual(world.profiles(), expected.profiles, label);
        if (refused) {
          refusals += 1;
          assert.ok(said.includes(path.join(world.home, folder)), `${label}, the error names the folder: ${said}`);
          if (how === "cannot be opened") assert.doesNotMatch(said, /went missing/, label);
        }
        for (const [file, text] of files) {
          // An agent whose folder is missing counts as not installed, so a switch that finishes may have passed it by.
          if (text === expected.files.get(file) || (how === "is gone" && text === before.files.get(file))) continue;
          const copy = /^\.grok\/plugins\/[^/]+/.exec(file)?.[0] ?? file;
          assert.ok(said.includes(path.join(world.home, copy)), `${label}, ${copy} is named: ${said}`);
        }
        for (const [, copy] of said.matchAll(/Packdeck left (\/\S+?):? /g)) assert.ok(fs.existsSync(copy), `${label}, ${copy} is there as said: ${said}`);
        // A copy left under a name of Packdeck's own is on record, but no plugin Grok Build could load.
        if (folder === ".grok") assert.deepEqual(world.engine.dedupe().grokFallbacks.map(({ slug }) => slug), ["pd-daily", "pd-release", "pd-reviews", "pd-standup"], label);
        if (again) {
          run(world);
          assert.deepEqual(filesOf(world.home), switched.files, `${label}, switched again`);
        }
        world.engine.restore();
        assert.deepEqual(agentFiles(world.home), world.original, `${label}, Restore${again ? " after switching again" : ""}`);
      }
      assert.ok(refusals > 0, `the switch refused at least once when ~/${folder} ${how}`);
    }
  });
}

// Intent: the reports that Grok's folder, and then Antigravity's, emptied during a direct switch, was taken for one Packdeck had
// not set up yet. That is how it looks before a person's first switch too, when Packdeck has no record there to miss. Without
// settings of the agent's own, only its skills folder is there, so a new one could not be told from it until the switch wrote
// something beside it.
for (const { name: agent, folder, files } of [
  { name: "Antigravity", folder: antigravity, files: ["config.json", "skills.json"] },
  { name: "Grok", folder: ".grok", files: ["config.toml"] },
]) test(`${agent}'s folder emptied during a person's first switch is not set up afresh, and Restore leaves nothing behind`, { skip }, (t) => {
  const first: Record<string, { run: (engine: World["engine"]) => unknown; last: string }> = {
    "a profile on": { run: (engine) => engine.on("Daily"), last: files[0] },
    "an installed skill off": { run: (engine) => engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "house-style", enabled: false }), last: files[0] },
    ...(files.length > 1 ? { "a library skill off": { run: (engine) => engine.skillSwitch("sprint-notes", false), last: files[1] } } : {}),
  };
  const starts: { settings: boolean; how: string; from?: string }[] = [
    { settings: false, how: "loses its contents" },
    { settings: true, how: "loses its contents" },
    { settings: true, how: "loses its contents and gets a new skills folder" },
    ...files.slice(1).map((from) => ({ settings: false, how: "loses its contents and gets a new skills folder", from })),
  ];
  for (const [name, { run, last: end }] of Object.entries(first)) for (const { settings, how, from } of starts) for (let last = false, number = 0; !last; number += 1) {
    if (from && from !== end) break;
    let onWrite = (_file: string) => {};
    const { home, homes, engine, write, skill, snapshot } = agentFolders(t, { beforeWrite: (file) => onWrite(file) });
    const at = path.join(home, folder);
    if (settings) write(`${folder}/${files[0]}`, files[0].endsWith(".json") ? '{\n  "theme": "dark"\n}\n' : '[ui]\ntheme = "dark"\n');
    skill("team/skills/sprint-notes", "Writes the notes of a sprint");
    const team = engine.add(path.join(home, "team")).id;
    snapshot();
    engine.createProfile("Daily");
    engine.addToProfile("Daily", team);
    const before = { files: agentFiles(home), profiles: loadProfiles(homes.packdeck) };
    let writes = 0;
    let back: (() => void) | undefined;
    let label = "";
    let said = "";
    onWrite = (file) => {
      if (back || (from ? file !== path.join(at, from) : writes++ !== number)) return;
      last = file === path.join(at, end);
      label = `${name} ${settings ? "with" : "without"} settings, ~/${folder} ${how} before ${path.relative(home, file)} is written`;
      back = ways[how](at);
    };
    assert.throws(() => run(engine), (error: Error) => {
      said = error.message;
      return said.includes(at);
    }, `${name}, write ${number}`);
    onWrite = () => {};
    assert.deepEqual([...agentFiles(home, [`${folder}.away`]).keys()].filter((file) => inside(file, [folder])), [], label);
    back!();
    // What the switch wrote there before the folder was emptied is out of reach until its files are back, so it is named.
    const wrote = [...agentFiles(home)].flatMap(([file, text]) => !inside(file, [folder]) || text === before.files.get(file) ? [] : /^\.grok\/plugins\/[^/]+/.exec(file)?.[0] ?? file);
    for (const place of wrote) assert.ok(said.includes(path.join(home, place)), `${label}, ${place} is named: ${said}`);
    const others = (all: Map<string, string>) => new Map([...all].filter(([file]) => !inside(file, wrote)));
    assert.deepEqual({ files: others(agentFiles(home)), profiles: loadProfiles(homes.packdeck) }, { ...before, files: others(before.files) }, label);
    engine.restore();
    assert.deepEqual(agentFiles(home), before.files, `${label}, Restore`);
  }
});

// Before ownership is saved (openSync after mkdtempSync), an emptied folder can leave only the empty hidden staging
// directory; once ownership is saved (renameSync), the refusal names the private copy and Restore removes everything.
test("Antigravity's folder emptied while its settings file is being replaced stops the switch, names the folder and private copy, and Restore leaves no settings copy behind", { skip }, (t) => {
  for (const [name, at] of [["openSync", 0], ["renameSync", 1]] as const) {
    const world = prepared(t);
    const folder = path.join(world.home, antigravity);
    const before = { files: filesOf(world.home), profiles: world.profiles() };
    const originalEntries = [...new Set([...world.original.keys()].filter((file) => inside(file, [antigravity])).map((file) => path.relative(antigravity, file).split("/")[0]))].sort();
    let back: (() => void) | undefined;
    const original = fs[name] as (...args: unknown[]) => unknown;
    const step = t.mock.method(fs, name, (...args: unknown[]) => {
      const file = String(args[at]);
      const privateOpen = name === "openSync" && path.basename(file) === "owned" &&
        path.dirname(path.dirname(file)) === folder && path.basename(path.dirname(file)).startsWith(".packdeck-settings-");
      const publication = name === "renameSync" && file === path.join(folder, "config.json");
      if (!back && (privateOpen || publication)) back = emptied(folder);
      return original(...args);
    });
    let said = "";
    try {
      world.engine.on("Release");
    } catch (error) {
      said = (error as Error).message;
    } finally {
      step.mock.restore();
    }
    const put = [...filesOf(world.home).keys()].filter((file) => inside(file, [antigravity]));
    const putEntries = fs.readdirSync(folder);
    back!();
    const label = `emptied before ${name}: ${said || "the switch went through"}`;
    assert.ok(said.includes(`Check that Antigravity's folder ${folder} has its files again`), label);
    assert.deepEqual(put, [], label);
    assert.deepEqual(putEntries, [], label);
    const copies = [...filesOf(world.home).keys()].filter((file) => !before.files.has(file));
    assert.equal(copies.length, name === "renameSync" ? 1 : 0, label);
    if (name === "renameSync") {
      const privateCopy = path.join(world.home, copies[0]);
      assert.match(copies[0], /^\.gemini\/config\/\.packdeck-settings-[a-zA-Z0-9]{6}\/owned$/, label);
      assert.ok(said.includes(`Packdeck kept ${privateCopy}`), label);
      assert.doesNotMatch(said, /\.config\.json\.[0-9a-f-]+\.tmp/, label);
    }
    const others = (all: Map<string, string>) => new Map([...all].filter(([file]) => !copies.includes(file)));
    assert.deepEqual({ files: others(filesOf(world.home)), profiles: world.profiles() }, before, label);
    world.engine.restore();
    assert.deepEqual(agentFiles(world.home), world.original, `${label}, Restore`);
    const afterEntries = fs.readdirSync(folder).sort();
    if (name === "renameSync") {
      assert.deepEqual(afterEntries, originalEntries, `${label}, Restore entries`);
    } else {
      const extra = afterEntries.filter((entry) => !originalEntries.includes(entry));
      assert.equal(extra.length, 1, `${label}, pre-claim empty cell`);
      assert.match(extra[0], /^\.packdeck-settings-[a-zA-Z0-9]{6}$/, label);
      assert.deepEqual(fs.readdirSync(path.join(folder, extra[0])), [], `${label}, pre-claim cell is empty`);
    }
  }
});

// Intent: a review finding, by VISION.md's "Failures are named, never guessed". An agent's folder can be a link, which someone
// points at an empty folder while Claude Code's settings, the first of the switch, are being written.
test("an agent's folder that leads outside the allowed folders by its turn is refused for that and is not said to have lost its files", (t) => {
  for (const [folder, file] of [[".codex", "config.toml"], [antigravity, "config.json"]]) {
    const outside = scratchFolder(t, "packdeck-other-drive-");
    let onWrite = (_file: string) => {};
    const { home, engine, skill } = agentFolders(t, { beforeWrite: (written) => onWrite(written) });
    const link = path.join(home, folder);
    fs.renameSync(link, path.join(home, "first"));
    fs.symlinkSync(path.join(home, "first"), link, "junction");
    skill("team/skills/sprint-notes", "Writes the notes of a sprint");
    engine.createProfile("Daily");
    engine.addToProfile("Daily", engine.add(path.join(home, "team")).id);
    engine.on("Daily");
    engine.off("Daily");
    const unlinked = () => new Map([...filesOf(home)].filter(([name]) => name !== folder));
    const before = unlinked();
    onWrite = (written) => {
      assert.equal(written, path.join(home, ".claude/settings.json"));
      onWrite = () => {};
      fs.unlinkSync(link);
      fs.symlinkSync(outside, link, "junction");
    };
    assert.throws(() => engine.on("Daily"), { message: `refusing to write outside Packdeck's homes: ${path.join(link, file)}` });
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.deepEqual(unlinked(), before);
  }
});

// Before it writes anything, a switch reads the agents' settings to work out what each plugin needs. A folder emptied by then
// must not be taken for one that held nothing when the switch began. Each round empties it just before one more of those reads.
// The plugin of the profile that holds a skill from the folder may by then be worked out without it, which has to be said.
for (const { name, folder, file, left } of [
  { name: "Antigravity", folder: antigravity, file: "config.json", left: "screenshots from installed:gemini" },
  { name: "Grok", folder: ".grok", file: "config.toml", left: "release-notes from installed:grok" },
]) test(`${name}'s folder emptied while a switch is still being worked out stops the switch, and Restore leaves nothing behind`, { skip }, (t) => {
  let leftOut = false;
  for (let number = 0, writing = false; !writing; number += 1) {
    const world = prepared(t);
    const settings = path.join(world.home, folder, file);
    const reviews = ".packdeck/generated/marketplace/plugins/pd-reviews";
    const seen = () => ({ files: new Map([...filesOf(world.home)].filter(([at]) => !inside(at, [reviews]))), profiles: world.profiles() });
    const plugin = () => [...filesOf(world.home)].filter(([at]) => inside(at, [reviews]));
    const before = seen();
    const whole = plugin();
    const { readFileSync } = fs;
    let reads = 0;
    let back: (() => void) | undefined;
    const reading = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFileSync>) => {
      if (args[0] === settings && !writing && !back && reads++ === number) back = emptied(path.dirname(settings));
      return readFileSync(...args);
    });
    world.beforeWrites(() => { writing ||= !back; });
    let said = "";
    try {
      world.engine.on("Release");
    } catch (error) {
      said = (error as Error).message;
    } finally {
      reading.mock.restore();
    }
    if (writing) break;
    const label = `~/${folder} emptied before read ${number} of its settings`;
    assert.ok(said.includes(path.dirname(settings)), `${label}: ${said || "the switch went through"}`);
    assert.equal(said.includes(`Reviews: left out the skill ${left}`), !isDeepStrictEqual(plugin(), whole), `${label}: ${said}`);
    leftOut ||= said.includes(left);
    back!();
    assert.deepEqual(seen(), before, label);
    world.engine.restore();
    assert.deepEqual(agentFiles(world.home), world.original, `${label}, Restore`);
  }
  assert.ok(leftOut, `a plugin was worked out without the skill from ~/${folder}`);
});

// Claude Code has the pack as a plugin of its own, which Packdeck switches in place of the profile's. Taking the pack out
// puts that plugin back as it was set and then switches the profile's, in two writes of one file.
test("a file a refused switch wrote twice in the folder that closed keeps the record of the second write, so Restore leaves nothing behind", { skip }, (t) => {
  const world = prepared(t, { "team@acme": false });
  const settings = path.join(world.home, ".claude/settings.json");
  const { refused, said, made } = closingAt(t, world, ".claude", denyRead, 2, () => world.engine.removeFromProfile("Daily", world.team).report!.effects);
  assert.deepEqual(made.map(({ place }) => place), [".claude/settings.json", ".claude/settings.json"]);
  assert.ok(refused && said.includes(settings), said);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")).enabledPlugins, { "team@acme": false, "pd-daily@packdeck": true, "pd-release@packdeck": false, "pd-reviews@packdeck": false, "pd-standup@packdeck": false });
  world.engine.restore();
  assert.deepEqual(agentFiles(world.home), world.original);
});

// The skill cannot be read back from the closed folder, so the plugin is put back without it, which has to be said.
test("a refused change to a profile that holds a skill from the folder that closed takes the change back, names that skill, and the next switch puts the skill back", { skip }, (t) => {
  const world = prepared(t);
  const { home, engine, bugs } = world;
  engine.on("Standup");
  const plugin = () => fs.readdirSync(path.join(home, ".packdeck/generated/marketplace/plugins/pd-standup/skills"));
  const before = { files: filesOf(home), profiles: world.profiles() };
  const closing = closingAt(t, world, ".cursor", denyRead, 0, () => engine.addToProfile("Standup", bugs).report!.effects);
  assert.equal(closing.refused, true);
  assert.match(closing.said, /Standup: left out the skill refactor from installed:cursor/);
  assert.deepEqual(plugin(), []);
  assert.deepEqual([agentFiles(home), world.profiles()], [new Map([...before.files].filter(([file]) => !file.startsWith(".packdeck/"))), before.profiles]);
  engine.on("Standup");
  assert.deepEqual(filesOf(home), before.files);
});

// Only Restore puts the switched-off file back. A rollback notice must not use Restore's past tense.
test("a refused profile edit says the subagent it cannot publish is still switched off", { skip }, (t) => {
  const world = prepared(t);
  const { home, engine, bugs } = world;
  const memberId = "claude:agent:agents/reviewer.md";
  engine.addToProfile("Daily", "", undefined, undefined, { kind: "agent", memberId });
  const file = path.join(home, ".claude/agents/reviewer.md");
  fs.writeFileSync(file, "---\nname: reviewer\n\nReport each problem with its line.\n");
  engine.toggleAgent(memberId, false);
  const { refused, said } = closingAt(t, world, ".codex", denyRead, 0, () => engine.addToProfile("Daily", bugs).report!.effects);
  assert.ok(refused, said);
  assert.equal(fs.existsSync(file), false);
  assert.match(said, /left out the subagent reviewer[^;]*; it is switched off/);
});

// The skill's folder is moved away before any settings are written, and meanwhile the profile's plugin gives the skill to
// Claude Code too. Once the folder is back, Claude Code would load it twice.
test("a refused switch of an installed skill takes the skill out of the profile's plugin for Claude Code again though another agent's folder closed", { skip }, (t) => {
  let onWrite = (_file: string) => {};
  const { home, engine, snapshot } = agentFolders(t, { beforeWrite: (file) => onWrite(file) });
  snapshot();
  engine.createProfile("Style");
  engine.addToProfile("Style", "installed:claude", "code-review");
  engine.addToProfile("Style", "installed:codex", "deploy-checks");
  engine.on("Style");
  const plugin = path.join(home, ".packdeck/generated/marketplace/plugins/pd-style");
  const forClaude = () => ["skills", "claude-skills"].map((folder) => path.join(plugin, folder)).filter((folder) => fs.existsSync(folder)).flatMap((folder) => fs.readdirSync(folder));
  assert.deepEqual(forClaude(), ["deploy-checks"]);
  let reopen: (() => void) | undefined;
  onWrite = (file) => {
    if (reopen) return;
    reopen = denyRead(path.join(home, ".codex"));
    throw new Error(`${file} changed while Packdeck was writing it`);
  };
  let said = "";
  try {
    engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: false });
  } catch (error) {
    said = (error as Error).message;
  } finally {
    reopen?.();
  }
  assert.match(said, /changed while Packdeck was writing it/);
  assert.equal(said.split("Style: left out the skill deploy-checks from installed:codex").length, 2, `named once: ${said}`);
  assert.ok(fs.existsSync(path.join(home, ".claude/skills/code-review/SKILL.md")));
  assert.deepEqual(forClaude(), []);
  engine.on("Style");
  assert.deepEqual(forClaude(), ["deploy-checks"], "the first switch after the folder opened");
});

// Daily is on and holds a pack whose hook has no yes yet, and a skill from Cursor's folder. Weekly is on with a library skill
// Claude Code has too and a subagent of Claude Code's. Grok Build reads both from there, so Weekly's copy for Grok Build goes
// without them.
function withHook(t: TestContext, options: Parameters<typeof agentFolders>[1]) {
  const world = agentFolders(t, options);
  const { home, homes, engine, write, skill, snapshot } = world;
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  write("team/.claude-plugin/plugin.json", `${JSON.stringify({ name: "team", version: "1.0.0", description: "The team's skills" }, null, 2)}\n`);
  write("team/hooks/hooks.json", `${JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/changed-files.sh" }] }] } }, null, 2)}\n`);
  write("team/hooks/changed-files.sh", "#!/bin/sh\ngit diff --name-only main\n");
  fs.chmodSync(path.join(home, "team/hooks/changed-files.sh"), 0o755);
  for (const folder of ["bugs/skills/triage", ".claude/skills/triage"]) skill(folder, "Sorts new bugs by area");
  const original = agentFiles(home);
  const [team, bugs] = ["team", "bugs"].map((folder) => engine.add(path.join(home, folder)).id);
  const reviewer = snapshot().subagents.find(({ name }) => name === "reviewer")!;
  engine.createProfile("Daily");
  engine.addToProfile("Daily", team);
  engine.addToProfile("Daily", "installed:cursor", "refactor");
  engine.createProfile("Weekly");
  engine.addToProfile("Weekly", bugs, "triage");
  engine.addToProfile("Weekly", reviewer.packId, undefined, undefined, { kind: "agent", memberId: reviewer.id });
  addReviews(engine);
  engine.on("Daily");
  engine.on("Weekly");
  assert.deepEqual([...filesOf(home).keys()].filter((file) => /^\.grok\/plugins\/pd-weekly\/.*(triage|reviewer)/.test(file)), []);
  const [part] = engine.parts() as Array<{ id: string; hash: string }>;
  return { ...world, original, allow: () => engine.allowPart(part.id, part.hash), agreed: () => loadApprovals(homes.packdeck).length > 0 };
}

// Claude Code and Codex load the plugins Packdeck generates, so a hook in one runs though its yes was refused. A yes writes the
// settings of four agents, Grok's last, once Grok's copy of the plugin holds the hook. Emptied at that write, the folder keeps
// that copy out of reach, so the yes stays on record with the copy named, as for any copy that still holds a hook.
test("a yes for a hook that is refused because an agent's folder closed or emptied leaves the hook out of every plugin within reach, each other plugin as it was, and nothing once Restore ran", { skip }, (t) => {
  const closings = [
    ...[".claude", ".codex", ".gemini", ".grok", ".cursor"].map((folder) => ({ folder, how: "cannot be opened", moment: ".claude/settings.json" })),
    ...[".claude/settings.json", ".codex/config.toml", ".gemini/config/config.json", ".grok/plugins/pd-daily", ".grok/config.toml"].map((moment) => ({ folder: ".grok", how: "loses its contents", moment })),
    ...emptying(antigravity).map(({ how }) => ({ folder: antigravity, how, moment: ".claude/settings.json" })),
  ];
  for (const { folder, how, moment } of closings) {
    let onWrite = (_file: string) => {};
    const { home, engine, original, allow, agreed } = withHook(t, { beforeWrite: (file) => onWrite(file) });
    const before = filesOf(home);
    const at = path.join(home, folder);
    const label = `~/${folder} ${how} before ${moment} is written`;
    let reopen: (() => void) | undefined;
    // Cursor has no settings file Packdeck writes, so close its folder as soon as the yes is saved instead.
    const rename = fs.renameSync;
    const renameMock = folder !== ".cursor" ? undefined : t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      rename(from, to);
      if (!reopen && path.basename(String(to)) === "approvals.json") reopen = denyRead(at);
    }).mock;
    let refused: boolean;
    let said: string;
    let put: string[] = [];
    try {
      ({ refused, said } = watching(t, { home, beforeWrites: (hook) => { onWrite = hook; } }, () => allow().effects, ({ place }) => {
        if (place === moment) reopen ??= ways[how](at);
      }));
      put = how === "cannot be opened" ? [] : [...filesOf(home).keys()].filter((file) => inside(file, [folder]));
    } finally {
      renameMock?.restore();
      renameMock?.resetCalls();
      reopen?.();
    }
    assert.ok(reopen, `${label}: folder closed during the yes`);
    assert.ok(refused && said.includes(at), `${label}: ${said}`);
    assert.deepEqual(put, [], `${label}, nothing is written there: ${said}`);
    const files = filesOf(home);
    // Each copy of a plugin the refused yes left in Grok's folder. Under the name it was staged by, Grok Build does not load it.
    const left = new Set([...files].flatMap(([file, text]) => before.get(file) === text ? [] : /^\.grok\/plugins\/[^/]+/.exec(file)?.[0] ?? []));
    for (const copy of left) assert.ok(said.includes(path.join(home, copy)), `${label}, ${copy} is named: ${said}`);
    if (how === "loses its contents") {
      assert.equal(left.has(".grok/plugins/pd-daily"), moment === ".grok/config.toml", label);
      assert.equal(agreed(), left.has(".grok/plugins/pd-daily"), `${label}, the yes is on record: ${said}`);
    }
    // Grok Build reads Cursor's folder itself, so Daily gives that skill to the other agents only, in a folder for each.
    const compared = (all: typeof before) => folder !== ".grok" || left.size === 0 ? all
      : new Map([...all].filter(([file]) => !inside(file, [".grok/plugins/pd-daily", ...left])));
    assert.deepEqual(compared(files), compared(before), label);
    engine.restore();
    assert.deepEqual(agentFiles(home), original, `${label}, Restore`);
  }
});

// By the time an agent's own command fails, the plugins hold the hook, so the profile is written again without it.
test("a refused yes names the skill its profile is written again without when that skill's folder closed", { skip }, (t) => {
  let command = () => {};
  const { home, allow } = withHook(t, { registerWithCli: true, runner: { run: () => { command(); return { code: 0, stdout: "", stderr: "" }; } } });
  let reopen: (() => void) | undefined;
  command = () => {
    if (reopen) return;
    reopen = denyRead(path.join(home, ".cursor"));
    throw new Error("an agent command is still running");
  };
  try {
    assert.throws(allow, /an agent command is still running.*Daily: left out the skill refactor from installed:cursor/s);
  } finally {
    reopen?.();
  }
  assert.equal(fs.existsSync(path.join(home, ".packdeck/generated/marketplace/plugins/pd-daily/hooks/hooks.json")), false);
});
