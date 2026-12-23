// Intent: README.md says a profile leaves out what an agent already loads from its own folders, and that switching one of
// the person's own skills updates every profile that is on in the same step. A profile left one switch behind takes a
// skill from an agent, or gives it twice.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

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

// A settings file Packdeck will not edit, met after the plugins were written and, for one switch, after a folder moved.
for (const [what, root, harness, moves] of [
  ["one agent's setting", "claude", "claude", false],
  ["every agent's setting and the folder", "claude", "all", true],
  ["the folder alone", "cursor", "cursor", true],
] as const) {
  test(`a switch of ${what} that fails leaves the profile, the settings and the skill as they were`, (t) => {
    const { homes, engine, own, write, given } = setup(t, root);
    write(own, "code-review");
    engine.scan();
    engine.createProfile("Reviews");
    engine.addToProfile("Reviews", `installed:${root}`, "code-review");
    engine.on("Reviews");
    const settings = path.join(homes.claude, "settings.json");
    const grok = path.join(homes.grok, "config.toml");
    // Grok Build's list written as an inline table, which Packdeck refuses to edit.
    fs.writeFileSync(grok, "plugins = { enabled = [] }\n");
    const files = () => [settings, path.join(homes.codex, "config.toml"), grok].map((file) => fs.readFileSync(file, "utf8"));
    const before = { files: files(), given: given("pd-reviews", "code-review") };
    assert.throws(() => engine.toggleInstalledSkill({ packId: `installed:${root}`, relativePath: "code-review", harness, enabled: false }), /config\.toml/);
    assert.deepEqual({ files: files(), given: given("pd-reviews", "code-review") }, before);
    assert.ok(fs.existsSync(path.join(own, "code-review", "SKILL.md")), moves ? "the folder is moved back" : "the folder never moved");
    // The switch works as soon as the file can be edited, so nothing half done was left behind.
    fs.writeFileSync(grok, "");
    engine.toggleInstalledSkill({ packId: `installed:${root}`, relativePath: "code-review", harness, enabled: false });
    assert.ok(given("pd-reviews", "code-review").includes(root === "claude" ? "claude" : "grok"));
  });
}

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

// All off switches the person's own skills off too, and moves a Cursor skill's folder while the profile holds it.
test("All off leaves a profile that is on with the skill whose folder it moved", (t) => {
  const { engine, own, write, given } = setup(t, "cursor");
  write(own, "tidy");
  engine.scan();
  engine.createProfile("Notes");
  engine.addToProfile("Notes", "installed:cursor", "tidy");
  engine.on("Notes");
  assert.deepEqual(given("pd-notes", "tidy"), ["claude", "codex", "antigravity"]);
  const { effects } = engine.allPacksOff();
  assert.equal(fs.existsSync(path.join(own, "tidy")), false);
  assert.deepEqual(given("pd-notes", "tidy"), ["claude", "codex", "antigravity", "grok"]);
  assert.deepEqual(effects.filter((line) => /could not be read|ENOENT/.test(line)), []);
});

// A setting that names Packdeck's own folder for moved skills switches nothing off once the skill is back, and stays in the
// agent's file.
test("agents that switch by path keep a moved skill under the folder they read it from", (t) => {
  const { homes, engine, own, write } = setup(t, "agents");
  fs.mkdirSync(homes.pi!, { recursive: true });
  for (const name of ["code-review", "changelog"]) write(own, name);
  engine.scan();
  const act = (relativePath: string, harness: "all" | "codex" | "antigravity", enabled: boolean) => {
    engine.toggleInstalledSkill({ packId: "installed:agents", relativePath, harness, enabled });
    const pi = path.join(homes.pi!, "settings.json");
    return { codex: switchedOffInCodex(homes.codex), pi: fs.existsSync(pi) ? (JSON.parse(fs.readFileSync(pi, "utf8")).skills ?? []) : [] };
  };
  const review = path.join(own, "code-review");
  const off = { codex: [path.join(review, "SKILL.md")], pi: [`-${review}`] };
  assert.deepEqual(act("code-review", "all", false), off);
  assert.equal(fs.existsSync(review), false);
  assert.deepEqual(act("changelog", "codex", false), { ...off, codex: [path.join(own, "changelog", "SKILL.md"), ...off.codex] });
  assert.deepEqual(act("changelog", "codex", true), off);
  assert.deepEqual(act("code-review", "antigravity", true), off, "the folder is back, and Codex and Pi keep their own switch");
  assert.equal(fs.existsSync(review), true);
  assert.deepEqual(act("code-review", "all", true), { codex: [], pi: [] });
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
