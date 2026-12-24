// Intent: README.md says a profile leaves out what an agent already loads from its own folders, and that switching one of
// the person's own skills updates every profile that is on in the same step. A profile left one switch behind takes a
// skill from an agent, or gives it twice.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { installStandIns } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

installStandIns("echo");

// Who reads each skill folder, as README.md lists it. Agents under settings have a switch there for one skill; the one
// under folder has none, so Packdeck moves the skill's folder away for every reader.
const READERS = {
  claude: { settings: ["claude", "grok"], folder: "kimi" },
  agents: { settings: ["codex", "grok"], folder: "antigravity" },
  codex: { settings: ["codex"], folder: "kimi" },
  cursor: { settings: ["grok"], folder: "cursor" },
  gemini: { settings: ["antigravity"], folder: null },
  grok: { settings: ["grok"], folder: null },
} as const;
type Root = keyof typeof READERS;
type Agent = "claude" | "codex" | "antigravity" | "grok";
const PLUGIN_AGENTS: Agent[] = ["claude", "codex", "antigravity", "grok"];
const SKILL_MD = "---\nname: NAME\ndescription: Used for NAME\n---\n\nRead the project's instructions first.\n";

function setup(t: TestContext, root: Root, beforeWrite?: (file: string) => void) {
  const scratch = scratchFolder(t, "packdeck-follows-");
  const homes = defaultHomes(scratch);
  for (const home of [homes.claude, homes.codex, homes.gemini, homes.grok, path.join(scratch, ".cursor"), path.join(scratch, ".kimi")]) fs.mkdirSync(home, { recursive: true });
  const write = (folder: string, name: string, text = SKILL_MD.replaceAll("NAME", name)) => {
    fs.mkdirSync(path.join(folder, name), { recursive: true });
    fs.writeFileSync(path.join(folder, name, "SKILL.md"), text);
  };
  const own = homes.skillRoots.find((item) => item.id === root)!.path;
  const team = path.join(scratch, "team-skills");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [scratch], registerWithCli: false, accountsHome: path.join(scratch, "accounts"), beforeWrite });
  // The agents whose copy of the profile's plugin leads to the skill, read through the manifest each one loads.
  const given = (slug: string, name: string) => PLUGIN_AGENTS.filter((agent) => {
    const plugin = agent === "grok" ? path.join(homes.grok, "plugins", slug) : path.join(homes.packdeck, "generated", "marketplace", "plugins", slug);
    const manifest = { claude: ".claude-plugin/plugin.json", codex: ".codex-plugin/plugin.json", antigravity: "plugin.json", grok: ".claude-plugin/plugin.json" }[agent];
    const { skills } = JSON.parse(fs.readFileSync(path.join(plugin, manifest), "utf8")) as { skills: string | string[] };
    return [skills].flat().some((folder) => fs.existsSync(path.join(plugin, folder, name, "SKILL.md")));
  });
  // Ask with the reply an AI gives for one skill, then the person's press on the button that reply puts there.
  const askSwitchOff = async (key: string) => {
    const question = { conversation: null, text: "Which of my skills can go?", library: true };
    const request = await engine.converseRequest(question);
    const skill = request.targets.find((target) => target.key === key)!.id;
    const kept = await engine.converseReply({ ...question, sha256: request.sha256, reply: { answer: "You can switch this one off.", suggestions: [{ action: "switch-off", skill }] } });
    return engine.converseSuggestion({ conversation: kept.id, message: 1, suggestion: skill, decision: "switch-off" });
  };
  return { homes, engine, own, team, write, given, askSwitchOff };
}

const leftOutFor = (effects: string[], profile: string, name: string) =>
  PLUGIN_AGENTS.filter((agent) => effects.some((line) => line.startsWith(`${profile}: omitted skill ${name} for ${agent} (`)));

const switchedOffInCodex = (home: string) => {
  const file = path.join(home, "config.toml");
  return fs.existsSync(file) ? [...fs.readFileSync(file, "utf8").matchAll(/^path = '(.*)'\nenabled = false$/gm)].map((match) => match[1]).sort() : [];
};

// Bounded check of one rule on the real engine: right after a switch of an installed skill through the engine call that the
// Skills page and packdeck skill share (Ask's Switch off is a call of its own, checked below), a profile that is on gives an agent a skill
// exactly when that agent does not load the person's own identical copy under the settings that switch wrote, and the
// switch names exactly the agents it was left out for. Every way the agents reading one folder can have the skill on or
// off, its folder moved or not, is followed by every switch of one agent and by all of them at once.
for (const root of Object.keys(READERS) as Root[]) {
  test(`profiles that are on follow every switch of a skill in the ${root} folder at once`, (t) => {
    const { homes, engine, own, team, write, given } = setup(t, root);
    const readers = READERS[root];
    // Reviews holds the person's own skill itself; Release work holds a team's copy of another one.
    for (const name of ["code-review", "changelog"]) write(own, name);
    write(path.join(team, "skills"), "changelog");
    engine.scan();
    const pack = engine.add(team);
    engine.createProfile("Reviews");
    engine.addToProfile("Reviews", `installed:${root}`, "code-review");
    engine.createProfile("Release work");
    engine.addToProfile("Release work", pack.id, "changelog");
    for (const name of ["Reviews", "Release work"]) engine.on(name);

    type State = { off: string[]; moved: boolean };
    type Action = { harness: string; enabled: boolean };
    const all: string[] = [...readers.settings, ...(readers.folder ? [readers.folder] : [])];
    const actions = [...all, "all"].flatMap((harness) => [true, false].map((enabled) => ({ harness, enabled })));
    const isOff = (state: State, agent: string) => state.moved || state.off.includes(agent);
    // A switch for one agent is offered only while it changes something; switching any agent back on puts the folder back.
    const open = (state: State, { harness, enabled }: Action) =>
      harness === "all" ? all.some((agent) => isOff(state, agent) === enabled) : isOff(state, harness) === enabled;
    const next = (state: State, { harness, enabled }: Action): State => {
      const switched = harness === "all" ? all : [harness];
      const off = readers.settings.filter((agent) => (switched.includes(agent) ? !enabled : state.off.includes(agent)));
      return { off, moved: enabled ? false : state.moved || (readers.folder !== null && switched.includes(readers.folder)) };
    };
    let now: State = { off: [], moved: false };
    const act = (action: Action) => {
      const label = `${action.enabled ? "on" : "off"} for ${action.harness} from ${JSON.stringify(now)}`;
      const { effects } = engine.toggleInstalledMany({
        items: ["code-review", "changelog"].map((relativePath) => ({ packId: `installed:${root}`, relativePath, harness: action.harness as "all" })),
        enabled: action.enabled,
      });
      now = next(now, action);
      const ownCopy = PLUGIN_AGENTS.filter((agent) => all.includes(agent) && !isOff(now, agent));
      for (const [profile, slug, name] of [["Reviews", "pd-reviews", "code-review"], ["Release work", "pd-release-work", "changelog"]]) {
        assert.deepEqual(given(slug, name), PLUGIN_AGENTS.filter((agent) => !ownCopy.includes(agent)), `${profile} after ${label}`);
        assert.deepEqual(leftOutFor(effects, profile, name), ownCopy, `what the switch says of ${profile} after ${label}`);
      }
      assert.deepEqual(effects.filter((line) => line.startsWith("Dedupe warning:")), [], label);
      // Codex goes by path, so its setting must name the skill where Codex reads it, also while the folder is moved.
      assert.deepEqual(switchedOffInCodex(homes.codex), now.off.includes("codex") ? ["changelog", "code-review"].map((name) => path.join(own, name, "SKILL.md")) : [], label);
    };

    const key = (state: State, action: Action) => JSON.stringify([state, action]);
    const states = Array.from({ length: 2 ** readers.settings.length }, (_, bits) => readers.settings.filter((_, index) => bits & (1 << index)) as string[])
      .flatMap((off) => (readers.folder ? [false, true] : [false]).map((moved) => ({ off, moved })));
    const left = new Set(states.flatMap((state) => actions.filter((action) => open(state, action)).map((action) => key(state, action))));
    assert.equal(left.size, { claude: 35, agents: 35, codex: 13, cursor: 13, gemini: 4, grok: 4 }[root]);
    // Each case starts where the last one ended when it can, and otherwise at the end of the shortest way to one that is left.
    const wayToOne = () => {
      const seen = new Set([JSON.stringify(now)]);
      for (let ways: { at: State; first: Action | null }[] = [{ at: now, first: null }]; ways.length > 0;) {
        const found = ways.flatMap(({ at, first }) => actions.filter((action) => left.has(key(at, action))).map((action) => first ?? action))[0];
        if (found) return found;
        ways = ways.flatMap(({ at, first }) => actions.filter((action) => open(at, action)).map((action) => ({ at: next(at, action), first: first ?? action })))
          .filter(({ at }) => !seen.has(JSON.stringify(at)) && seen.add(JSON.stringify(at)));
      }
      throw new Error("no way to a case that is left");
    };
    while (left.size > 0) {
      const action = wayToOne();
      left.delete(key(now, action));
      act(action);
    }
  });
}

// A settings file Packdeck will not edit, met after the plugins were written.
test("a switch of one agent's setting that fails leaves the profile and the settings as they were", (t) => {
  const { homes, engine, own, write, given } = setup(t, "claude");
  write(own, "code-review");
  engine.scan();
  engine.createProfile("Reviews");
  engine.addToProfile("Reviews", "installed:claude", "code-review");
  engine.on("Reviews");
  const grok = path.join(homes.grok, "config.toml");
  // Grok Build's list written as an inline table, which Packdeck refuses to edit.
  fs.writeFileSync(grok, "plugins = { enabled = [] }\n");
  const files = () => [path.join(homes.claude, "settings.json"), path.join(homes.codex, "config.toml"), grok].map((file) => fs.readFileSync(file, "utf8"));
  const before = { files: files(), given: given("pd-reviews", "code-review") };
  const switchOff = () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", harness: "claude", enabled: false });
  assert.throws(switchOff, /config\.toml/);
  assert.deepEqual({ files: files(), given: given("pd-reviews", "code-review") }, before);
  // The switch works as soon as the file can be edited, so nothing half done was left behind.
  fs.writeFileSync(grok, "");
  switchOff();
  assert.ok(given("pd-reviews", "code-review").includes("claude"));
});

// A plugin that still holds a skill the agent now loads itself has that skill's hook where Packdeck no longer writes one,
// and the switch would tell the person to remove that copy.
test("switching an own copy with a hook on again asks nobody to remove it", (t) => {
  const { engine, own, team, write } = setup(t, "claude");
  const guarded = "---\nname: sql\ndescription: Checks a query\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: echo guard\n---\n\nRead the schema first.\n";
  write(own, "sql", guarded);
  write(path.join(team, "skills"), "sql", guarded);
  engine.scan();
  const pack = engine.add(team);
  engine.createProfile("Data");
  engine.addToProfile("Data", pack.id);
  for (const part of engine.parts()) if (part.hash) engine.allowPart(part.id, part.hash);
  engine.on("Data");
  for (const enabled of [false, true, false, true]) {
    const { effects } = engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "sql", harness: "claude", enabled });
    assert.deepEqual(effects.filter((line) => /still in|remove that copy|did not add/.test(line)), [], `switched ${enabled ? "on" : "off"}`);
    assert.deepEqual(leftOutFor(effects, "Data", "sql").includes("claude"), enabled);
  }
});

// Ask offers Switch off for a skill in Codex's own folder while Codex has it, so a press only ever takes a skill from on to
// off for Codex: the two presses here are every case for these two profiles.
test("profiles that are on follow Ask's Switch off at once", async (t) => {
  const { homes, engine, own, team, write, given, askSwitchOff } = setup(t, "codex");
  for (const name of ["code-review", "changelog"]) write(own, name);
  write(path.join(team, "skills"), "changelog");
  engine.scan();
  const pack = engine.add(team);
  const profiles = [["Reviews", "pd-reviews", "code-review", "installed:codex"], ["Release work", "pd-release-work", "changelog", pack.id]];
  for (const [profile, , name, packId] of profiles) {
    engine.createProfile(profile);
    engine.addToProfile(profile, packId, name);
    engine.on(profile);
  }
  const off: string[] = [];
  for (const pressed of ["code-review", "changelog"]) {
    const { applied, warning } = await askSwitchOff(`installed:codex:${pressed}`);
    off.push(pressed);
    assert.equal(warning, undefined);
    for (const [profile, slug, name] of profiles) {
      const ownCopy = off.includes(name) ? [] : ["codex"];
      assert.deepEqual(given(slug, name), PLUGIN_AGENTS.filter((agent) => !ownCopy.includes(agent)), `${profile} after ${pressed}`);
      assert.deepEqual(leftOutFor(applied!.effects, profile, name), ownCopy, `what the press says of ${profile} after ${pressed}`);
    }
    assert.deepEqual(switchedOffInCodex(homes.codex), off.map((name) => path.join(own, name, "SKILL.md")).sort());
  }
});

// Ask reads the skill folders itself, while a switch's settings are written from the record of the last scan. A skill the
// record lacks would be called switched off with Codex still loading it.
for (const [what, earlier] of [["added", null], ["renamed", "release-notes"]] as const) {
  test(`Ask's Switch off reaches a skill ${what} since the last scan, in a folder of another name`, async (t) => {
    const { homes, engine, own, team, write, given, askSwitchOff } = setup(t, "codex");
    const md = (name: string) => SKILL_MD.replaceAll("NAME", name);
    if (earlier) write(own, "release-log", md(earlier));
    write(path.join(team, "skills"), "changelog");
    engine.scan();
    engine.createProfile("Release work");
    engine.addToProfile("Release work", engine.add(team).id, "changelog");
    engine.on("Release work");
    write(own, "release-log", md("changelog"));
    const { warning } = await askSwitchOff("installed:codex:release-log");
    assert.equal(warning, undefined);
    assert.deepEqual(switchedOffInCodex(homes.codex), [path.join(own, "release-log", "SKILL.md")]);
    assert.deepEqual(given("pd-release-work", "changelog"), PLUGIN_AGENTS);
  });
}

// A scan records a skill once, where it meets it first. Whichever of these two folders it reads first, that one's link
// is met before the other's own skill.
test("Ask's Switch off refuses, by name, a skill recorded only under a link to its folder", async (t) => {
  const { homes, engine, own, write, given, askSwitchOff } = setup(t, "codex");
  write(own, "changelog");
  const skills = { "home/release-log": "work/release-log", "work/code-review": "home/code-review" };
  for (const folder of Object.keys(skills)) write(path.join(own, path.dirname(folder)), path.basename(folder));
  for (const [folder, link] of Object.entries(skills)) fs.symlinkSync(path.join(own, folder), path.join(own, link), "junction");
  const recorded = engine.scan().map((skill) => skill.relativePath);
  const [missed, ...more] = Object.keys(skills).filter((folder) => !recorded.includes(folder));
  assert.deepEqual([typeof missed, more], ["string", []]);
  engine.createProfile("Release work");
  engine.addToProfile("Release work", "installed:codex", "changelog");
  engine.on("Release work");
  const before = given("pd-release-work", "changelog");
  assert.match((await askSwitchOff(`installed:codex:${missed}`)).warning!, new RegExp(`no skill ${path.basename(missed)} is recorded at ${missed} in installed:codex`));
  assert.deepEqual(switchedOffInCodex(homes.codex), []);
  assert.deepEqual(given("pd-release-work", "changelog"), before);
});

// The press writes the profiles' plugins before Codex's setting, so whatever stops it in between must take them back.
for (const [what, changed, why] of [
  ["another agent's settings cannot be written", "settings", /config\.toml/],
  ["the skill changes while the profiles are written", "skill", /the suggested skill changed/],
] as const) {
  test(`Ask's Switch off leaves the profile and the settings as they were when ${what}`, async (t) => {
    let meanwhile = (_file: string) => {};
    const { homes, engine, own, write, given, askSwitchOff } = setup(t, "codex", (file) => meanwhile(file));
    write(own, "code-review");
    engine.scan();
    engine.createProfile("Reviews");
    engine.addToProfile("Reviews", "installed:codex", "code-review");
    engine.on("Reviews");
    const codex = path.join(homes.codex, "config.toml");
    const grok = path.join(homes.grok, "config.toml");
    if (changed === "settings") fs.writeFileSync(grok, "plugins = { enabled = [] }\n");
    else meanwhile = (file) => { if (file === codex) fs.appendFileSync(path.join(own, "code-review", "SKILL.md"), "Then the tests.\n"); };
    const files = () => [path.join(homes.claude, "settings.json"), codex, grok].map((file) => fs.readFileSync(file, "utf8"));
    const before = { files: files(), given: given("pd-reviews", "code-review") };
    assert.deepEqual(before.given, ["claude", "antigravity", "grok"]);
    assert.match((await askSwitchOff("installed:codex:code-review")).warning!, why);
    assert.deepEqual({ files: files(), given: given("pd-reviews", "code-review") }, before);
  });
}
