// Intent: a finding while switches were made to go on beside a closed agent folder: when a folder stopped opening while a
// switch was writing, the other agents kept part of the refused switch, and a later Restore left Packdeck's entries in
// their files. VISION.md: "A switch that fails part way is undone, or its error names each copy that still holds the
// change."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { loadProfiles, loadState } from "../src/store.ts";
import { agentFiles, agentFolders, filesOf, inside, passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";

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
};

// A drive that drops out can leave a folder that refuses to open, or none at all.
const ways: Record<string, (folder: string) => () => void> = {
  "cannot be opened": denyRead,
  "is gone": (folder) => {
    fs.renameSync(folder, `${folder}.away`);
    return () => {
      fs.rmSync(folder, { recursive: true, force: true });
      fs.renameSync(`${folder}.away`, folder);
    };
  },
};

type Change = { kind: "settings" | "copy" | "move" | "moved"; place: string };

// Runs a switch and calls before ahead of each write of an agent's settings and each change in Grok's plugins folder, and
// once more right after a plugin was moved there, before the switch looks at it again. Copying a plugin there is told apart
// from moving or removing one.
function watching(t: TestContext, world: World, run: () => string[], before: (change: Change) => void) {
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
// changes that came first.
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
    return { ...ended, made };
  } finally {
    reopen?.();
  }
}

// Bounded check of one rule on the real engine: when an agent's own folder stops opening during a switch, every other
// agent's files and the plugins Packdeck generates are as they were before a switch that refuses, or as the switch leaves
// them if it still finishes; a refused switch names the folder and each file or plugin copy there that still holds the
// change, and no other copy; and once the folder opens, Restore leaves every file as it was before Packdeck, whether or
// not the same switch is asked for again first. The bound is one folder closing once, just before each settings write of
// four switches: a profile switched on, one switched off, a pack put into one that is on, and an installed skill off.
// - Refusing to open: each of the four folders a profile is written in, and for the profile switched on also Cursor's,
//   which a switch only reads. Only for that profile is the switch asked for again. For the skill, Codex's and Grok's.
// - Missing: the same four for the profile switched on, Grok's for the pack, and Codex's and Grok's for the skill.
// Grok's folder also closes before each plugin in it is moved or removed and right after each move, and for the pack before
// each step of copying one.
const written = [".claude", ".codex", ".gemini", ".grok"];
type Case = { folder: string; how: keyof typeof ways; again?: true; copies?: true };
const refusing = (folders: string[]) => folders.map((folder): Case => ({ folder, how: "cannot be opened" }));
const cases: Record<keyof typeof switches, Case[]> = {
  "a profile on": [...refusing([...written, ".cursor"]), ...refusing(written).map((item): Case => ({ ...item, again: true })), ...written.map((folder): Case => ({ folder, how: "is gone" }))],
  "a profile off": refusing(written),
  "a pack into a profile that is on": [...refusing([".claude", ".codex", ".gemini"]), { folder: ".grok", how: "cannot be opened", copies: true }, { folder: ".grok", how: "is gone" }],
  "an installed skill off": [...refusing([".codex", ".grok"]), { folder: ".codex", how: "is gone" }, { folder: ".grok", how: "is gone" }],
};
for (const [name, run] of Object.entries(switches)) {
  test(`whenever an agent's folder closes while Packdeck switches ${name}, the other agents' files are put back and Restore leaves nothing behind`, { skip }, (t) => {
    const clean = prepared(t);
    const changes: Change[] = [];
    assert.equal(watching(t, clean, () => run(clean), (change) => changes.push(change)).refused, false);
    assert.deepEqual(clean.onRecord().filter((copy) => !fs.existsSync(copy)), [], "a copy set aside goes off the record with its folder");
    const switched = { files: filesOf(clean.home), profiles: clean.profiles() };
    for (const { folder, how, again, copies } of cases[name]) {
      let refusals = 0;
      for (const [number, { kind, place }] of changes.entries()) {
        if (kind !== "settings" && (folder !== ".grok" || (kind === "copy" && !copies))) continue;
        const world = prepared(t);
        const before = { files: filesOf(world.home), profiles: world.profiles() };
        const { refused, said } = closingAt(t, world, folder, ways[how], number, () => run(world));
        const label = `~/${folder} ${how} ${{ settings: `before ${place} is written`, copy: `before ${place} is copied`, move: `before ${place} is moved or removed`, moved: `right after ${place} was moved there` }[kind]}`;
        const expected = refused ? before : switched;
        const files = filesOf(world.home);
        const others = (all: Map<string, string>) => new Map([...all].filter(([file]) => !inside(file, [folder])));
        assert.deepEqual(others(files), others(expected.files), `${label}: ${said}`);
        assert.deepEqual(world.profiles(), expected.profiles, label);
        if (refused) {
          refusals += 1;
          assert.ok(said.includes(path.join(world.home, folder)), `${label}, the error names the folder: ${said}`);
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
  const { home, engine, write, skill, snapshot } = world;
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  write("team/.claude-plugin/plugin.json", `${JSON.stringify({ name: "team", version: "1.0.0", description: "The team's skills" }, null, 2)}\n`);
  write("team/hooks/hooks.json", `${JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/changed-files.sh" }] }] } }, null, 2)}\n`);
  write("team/hooks/changed-files.sh", "#!/bin/sh\ngit diff --name-only main\n");
  fs.chmodSync(path.join(home, "team/hooks/changed-files.sh"), 0o755);
  for (const folder of ["bugs/skills/triage", ".claude/skills/triage"]) skill(folder, "Sorts new bugs by area");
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
  return { ...world, allow: () => engine.allowPart(part.id, part.hash) };
}

// Claude Code and Codex load the plugins Packdeck generates, so a hook in one runs though its yes was refused.
test("a yes for a hook that is refused because an agent's folder closed leaves the hook out of every plugin, and each other plugin as it was", { skip }, (t) => {
  for (const folder of [".claude", ".codex", ".gemini", ".grok", ".cursor"]) {
    let onWrite = (_file: string) => {};
    const { home, allow } = withHook(t, { beforeWrite: (file) => onWrite(file) });
    const before = filesOf(home);
    const at = path.join(home, folder);
    // No settings of Cursor's are written, so its folder is closed before the yes instead.
    let reopen = folder === ".cursor" ? denyRead(at) : undefined;
    onWrite = () => { reopen ??= denyRead(at); };
    try {
      assert.throws(allow, (error: Error) => error.message.includes(at), folder);
    } finally {
      onWrite = () => {};
      reopen?.();
    }
    // Grok Build reads Cursor's folder itself, so Daily gives that skill to the other agents only, in a folder for each.
    // Written again while Grok's folder is closed, Daily holds the same files with that skill in the one folder all share.
    const compared = (files: typeof before) => folder !== ".grok" ? files : new Map([...files].map(([file, text]) =>
      inside(file, [".packdeck/generated/marketplace/plugins/pd-daily"]) ? [file.replace(/\/\w+-skills\//, "/skills/"), file.endsWith("plugin.json") ? "" : text] : [file, text]));
    assert.deepEqual(compared(filesOf(home)), compared(before), folder);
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
