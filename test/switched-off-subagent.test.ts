// Intent: a report that a saved profile lost a subagent once it was switched off by moving its file, stayed without it after
// Restore, and blamed the file's path. A saved profile keeps publishing its subagents while they are switched off and after
// Restore, or its notice says the subagent is switched off. README.md, "Hooks and subagents", says the same.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
import { defaultHomes, resolveHarnessHomes } from "../src/paths.ts";
import { SOURCE_LIMITS } from "../src/plugin-parts.ts";
import { installStandIns } from "./agent-env.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

installStandIns("node", "sh");

const body = (name: string) => `---\nname: ${name}\ndescription: Used for ${name}\n---\n\nHow to do ${name}\n`;

// Two subagents, one a single file and one a folder with an agent.md, both in the profile Daily, the first in Review too.
function setup(t: TestContext) {
  const root = scratchFolder(t, "packdeck-switched-off-subagent-");
  const homes = defaultHomes(root);
  for (const home of [homes.claude, homes.codex]) fs.mkdirSync(home, { recursive: true });
  const write = (file: string, name: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body(name));
    return file;
  };
  const own = { reviewer: write(path.join(homes.claude, "agents", "reviewer.md"), "reviewer"), planner: write(path.join(homes.agents!, "agents", "planner", "agent.md"), "planner") };
  write(path.join(homes.skillRoots.find((item) => item.id === "claude")!.path, "changelog", "SKILL.md"), "changelog");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  const ids = { reviewer: "claude:agent:agents/reviewer.md", planner: "agents:agent:agents/planner" };
  for (const [profile, names] of [["Daily", ["reviewer", "planner"]], ["Review", ["reviewer"]]] as const) {
    engine.createProfile(profile);
    for (const name of names) engine.addToProfile(profile, "", undefined, undefined, { kind: "agent", memberId: ids[name] });
  }
  engine.on("Daily");
  const plugin = (slug: string) => path.join(homes.packdeck, "generated", "marketplace", "plugins", slug);
  // Each subagent a profile publishes, with its text.
  const published = (slug: string) => {
    const folder = path.join(plugin(slug), "agents");
    return fs.existsSync(folder) ? fs.readdirSync(folder).sort().map((file) => `${file}: ${/How to do .*/.exec(fs.readFileSync(path.join(folder, file), "utf8"))?.[0]}`) : [];
  };
  // The ones Claude Code loads from it: those its manifest lists, or all of them when it lists none by name.
  const forClaude = (slug: string): string[] => {
    const { agents } = JSON.parse(fs.readFileSync(path.join(plugin(slug), ".claude-plugin", "plugin.json"), "utf8"));
    return agents ? agents.map((file: string) => path.basename(file)).sort() : fs.existsSync(path.join(plugin(slug), "agents")) ? fs.readdirSync(path.join(plugin(slug), "agents")).sort() : [];
  };
  const moved = path.join(homes.packdeck, "disabled", "agents", "claude", "agents", "reviewer.md");
  const switchSkill = (enabled: boolean) => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "changelog", enabled }).effects;
  return { root, homes, engine, own, ids, moved, published, forClaude, switchSkill };
}

const REVIEWER = "reviewer.md: How to do reviewer";
const PLANNER = "planner.md: How to do planner";

// Bounded check of one rule on the real engine: from every combination of the two subagents, a skill and a profile being on
// or off, every switch, All off and Restore leaves each saved profile's published copy with all its subagents and their
// text, and Claude Code with one reviewer, the person's own or the profile's.
test("whichever subagents, skill and profile are on, every switch, All off and Restore keeps each saved profile's subagents published", (t) => {
  const { engine, own, ids, published, forClaude, switchSkill } = setup(t);
  type State = { reviewer: boolean; planner: boolean; skill: boolean; daily: boolean };
  const parts: (keyof State)[] = ["reviewer", "planner", "skill", "daily"];
  const actions = [...parts, "both subagents", "All off", "Restore"] as const;
  type Action = (typeof actions)[number];
  const next = (from: State, action: Action): State =>
    action === "both subagents" ? { ...from, reviewer: !from.reviewer, planner: !from.planner }
    : action === "All off" ? { ...from, skill: false }
    : action === "Restore" ? { reviewer: true, planner: true, skill: true, daily: false }
    : { ...from, [action]: !from[action] };
  const run = (to: State, action: Action): string[] =>
    action === "reviewer" || action === "planner" ? engine.toggleAgent(ids[action], to[action]).effects
    : action === "both subagents" ? engine.toggleAgentsMany((["reviewer", "planner"] as const).map((name) => ({ id: ids[name], enabled: to[name] }))).effects
    : action === "skill" ? switchSkill(to.skill)
    : action === "daily" ? (to.daily ? engine.on("Daily") : engine.off("Daily")).effects
    : action === "All off" ? engine.allPacksOff().effects
    : engine.restore();
  let now: State = { reviewer: true, planner: true, skill: true, daily: true };
  const act = (action: Action) => {
    const label = `${action} from ${JSON.stringify(now)}`;
    const to = next(now, action);
    const said = run(to, action);
    for (const name of ["reviewer", "planner"] as const) assert.equal(fs.existsSync(own[name]), to[name], `${name}'s own file, ${label}`);
    assert.deepEqual([published("pd-daily"), published("pd-review")], [[PLANNER, REVIEWER], [REVIEWER]], label);
    assert.deepEqual(said.filter((line) => /left out|could not/.test(line)), [], label);
    const switchedOff = (["reviewer", "planner"] as const).filter((name) => now[name] && !to[name]);
    assert.deepEqual(said.filter((line) => line.includes("still gives")), to.daily ? switchedOff.map((name) => `Daily: still gives Claude Code the subagent ${name}; switch the profile off or take the subagent out of it to stop that`) : [], label);
    // Restore turns every profile off and then puts the files back, so what a manifest lists for Claude Code waits for a switch.
    if (action !== "Restore") assert.deepEqual([forClaude("pd-daily"), forClaude("pd-review")], to.reviewer ? [["planner.md"], []] : [["planner.md", "reviewer.md"], ["reviewer.md"]], label);
    now = to;
  };
  const left = new Set(Array.from({ length: 2 ** parts.length }, (_, bits) => Object.fromEntries(parts.map((part, index) => [part, Boolean(bits & (1 << index))])) as State)
    .flatMap((from) => actions.map((action) => JSON.stringify([from, action]))));
  assert.equal(left.size, 112);
  // Each case starts where the last one ended when it can, and otherwise at the nearest state with a case left.
  while (left.size > 0) {
    const open = actions.find((action) => left.has(JSON.stringify([now, action])));
    if (open !== undefined) {
      left.delete(JSON.stringify([now, open]));
      act(open);
      continue;
    }
    const away = (from: State) => parts.filter((part) => from[part] !== now[part]);
    act([...left].map((item) => away(JSON.parse(item)[0])).sort((one, other) => one.length - other.length)[0][0]);
  }
});

test("a profile keeps a switched-off subagent from each agent's own folder that is switched off by moving its file", (t) => {
  const { homes, engine, published, switchSkill } = setup(t);
  const from = resolveHarnessHomes(homes);
  const folders = [["claude", from.claude, "agents"], ["codex", from.codex, "agents"], ["gemini", from.gemini, "agents"], ["pi", from.pi, "agents"], ["copilot", from.copilot, "agents"], ["kimi", from.kimi, "agents"], ["kimi-code", from.kimiCode, "agents"], ["opencode", from.opencode, "agents"], ["opencode", from.opencode, "agent"], ["cursor", from.cursor, "agents"], ["agents", from.agents, "agents"]] as const;
  const added = [...folders.map(([rootId, home, folder]) => ({ name: `${rootId}-${folder}`, file: path.join(home, folder, `${rootId}-${folder}.md`), id: `${rootId}:agent:${folder}/${rootId}-${folder}.md` })),
    { name: "gemini-folder", file: path.join(from.gemini, "agents", "gemini-folder", "agent.md"), id: "gemini:agent:agents/gemini-folder" }];
  for (const { name, file } of added) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: Used for ${name}\n---\n\nHow to do ${name}\n`);
  }
  engine.scan();
  engine.createProfile("Every agent");
  for (const { id } of added) engine.addToProfile("Every agent", "", undefined, undefined, { kind: "agent", memberId: id });
  engine.on("Every agent");
  const whole = added.map(({ name }) => `${name}.md: How to do ${name}`).sort();
  assert.deepEqual(published("pd-every-agent"), whole);
  const said = engine.toggleAgentsMany(added.map(({ id }) => ({ id, enabled: false }))).effects;
  assert.deepEqual(added.filter(({ file }) => fs.existsSync(file)), [], "each file moved");
  assert.deepEqual(published("pd-every-agent"), whole, said.join("\n"));
  assert.deepEqual(switchSkill(false).filter((line) => line.includes("left out")), []);
  assert.deepEqual(published("pd-every-agent"), whole, "at the next switch");
});

test("a switched-off subagent whose moved file cannot be used is left out by name as switched off, and nothing else is published for it", (t) => {
  const { root, homes, engine, own, ids, moved, published, switchSkill } = setup(t);
  engine.toggleAgent(ids.reviewer, false);
  const line = (why: string) => ["Daily", "Review"].map((profile) => `${profile}: left out the subagent reviewer; ${why}`);
  const leftOut = (said: string[]) => said.filter((item) => item.includes("left out"));
  const gone = `it is switched off, and Packdeck has no plain copy of its file at ${moved}`;
  const text = fs.readFileSync(moved);

  fs.rmSync(moved);
  assert.deepEqual(leftOut(switchSkill(false)), line(gone));
  assert.deepEqual([published("pd-daily"), published("pd-review")], [[PLANNER], []]);

  if (process.platform !== "win32") {
    const elsewhere = path.join(root, "elsewhere.md");
    fs.writeFileSync(elsewhere, "---\nname: reviewer\n---\n\nHow to do something else\n");
    fs.symlinkSync(elsewhere, moved);
    assert.deepEqual(leftOut(switchSkill(true)), line(gone));
    assert.deepEqual([published("pd-daily"), published("pd-review")], [[PLANNER], []]);
    fs.rmSync(moved);
  }

  // With the file back, the next switch publishes it again.
  fs.writeFileSync(moved, text);
  assert.deepEqual(leftOut(switchSkill(false)), []);
  assert.deepEqual([published("pd-daily"), published("pd-review")], [[PLANNER, REVIEWER], [REVIEWER]]);

  // A record that cannot be read stops no switch either.
  const record = path.join(homes.packdeck, "disabled", "entities.json");
  const entries = fs.readFileSync(record);
  fs.writeFileSync(record, "[");
  const unread = leftOut(switchSkill(true));
  assert.equal(unread.length, 2);
  for (const said of unread) assert.match(said, /: left out the subagent reviewer; it is not in its folder, and Packdeck could not read its record of switched-off files \(/);
  fs.writeFileSync(record, entries);

  // The person's own new file at the old place is the one a profile takes.
  fs.writeFileSync(own.reviewer, "---\nname: reviewer\n---\n\nHow to do it anew\n");
  assert.deepEqual(leftOut(switchSkill(false)), []);
  assert.deepEqual(published("pd-review"), ["reviewer.md: How to do it anew"]);
});

// VISION.md: "Failures are named, never guessed". The switch says a profile still gives a subagent only when the write it
// just made gave it to an agent that loads a plugin's subagents.
test("a subagent's switch says a profile still gives it only when an agent gets it from that profile", (t) => {
  const { homes, engine, own, ids, published } = setup(t);
  const still = (said: string[]) => said.filter((line) => line.includes("still gives"));
  const text = fs.readFileSync(own.reviewer);
  // Left out because its front matter never ends, so Packdeck cannot tell what it declares.
  fs.writeFileSync(own.reviewer, "---\nname: reviewer\n\nHow to do reviewer\n");
  const unread = engine.toggleAgent(ids.reviewer, false).effects;
  assert.ok(unread.some((line) => line.startsWith("Daily: left out the subagent reviewer.md")), unread.join("\n"));
  assert.deepEqual([published("pd-daily"), still(unread)], [[PLANNER], []]);
  engine.toggleAgent(ids.reviewer, true);
  fs.writeFileSync(own.reviewer, text);

  // Left out for another subagent of its name, which the profile gives instead.
  const twin = path.join(homes.codex, "agents", "reviewer.md");
  fs.mkdirSync(path.dirname(twin), { recursive: true });
  fs.writeFileSync(twin, "---\nname: reviewer\ndescription: Used for reviewer\n---\n\nHow to do another reviewer\n");
  engine.scan();
  engine.addToProfile("Daily", "", undefined, undefined, { kind: "agent", memberId: "codex:agent:agents/reviewer.md" });
  const taken = engine.toggleAgent("codex:agent:agents/reviewer.md", false).effects;
  assert.ok(taken.some((line) => line.startsWith("Daily: left out the subagent reviewer.md from installed:codex")), taken.join("\n"));
  assert.deepEqual([published("pd-daily"), still(taken)], [[PLANNER, REVIEWER], []]);

  // The Grok Build terminal gets it too once it is here, but not from a plugin folder of the person's own under the profile's name.
  const theirs = path.join(homes.grok, "plugins", "pd-daily");
  fs.mkdirSync(theirs, { recursive: true });
  fs.writeFileSync(path.join(theirs, "notes.md"), "My own notes\n");
  const line = (agents: string) => [`Daily: still gives ${agents} the subagent planner; switch the profile off or take the subagent out of it to stop that`];
  assert.deepEqual(still(engine.toggleAgent(ids.planner, false).effects), line("Claude Code"));
  engine.toggleAgent(ids.planner, true);
  fs.rmSync(theirs, { recursive: true });
  assert.deepEqual(still(engine.toggleAgent(ids.planner, false).effects), line(`Claude Code and ${agentName("grok")}`));
  engine.toggleAgent(ids.planner, true);

  // Codex, the only agent left here, loads no plugin's subagents.
  for (const home of [homes.claude, homes.grok]) fs.rmSync(home, { recursive: true });
  assert.deepEqual(still(engine.toggleAgent(ids.planner, false).effects), []);
  assert.deepEqual(published("pd-daily"), [PLANNER, "reviewer.md: How to do another reviewer"]);
});

// VISION.md: a switch's "error names each copy that still holds the change". The records a profile is written from are read
// only after the file moved, so one that cannot be read must not hide the move, nor what stopped a batch.
test("a record the saved profiles are written from that cannot be read is named beside the subagent's switch, never instead of it", (t) => {
  const { homes, engine, own, ids } = setup(t);
  for (const name of ["profiles.json", "switches.json", "approvals.json"]) {
    const file = path.join(homes.packdeck, name);
    const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
    const unwritten = "The switch went through, but Packdeck could not write the saved profiles again: ";
    fs.writeFileSync(file, "[");
    const said = engine.toggleAgent(ids.reviewer, false).effects;
    assert.equal(fs.existsSync(own.reviewer), false, name);
    assert.equal(said.filter((line) => line.startsWith(unwritten)).length, 1, `${name}: ${said.join("\n")}`);
    assert.throws(() => engine.toggleAgentsMany([{ id: ids.reviewer, enabled: true }, { id: "claude:agent:agents/nobody.md", enabled: true }]), (error: Error) => error.message.includes(`nobody.md; ${unwritten}`), name);
    assert.equal(fs.existsSync(own.reviewer), true, name);
    if (before) fs.writeFileSync(file, before);
    else fs.rmSync(file);
  }
});

// VISION.md: a switch's "error names each copy that still holds the change". Moving a subagent's file needs nothing from the
// saved profiles, so one that cannot be written, here because Claude Code's settings.json is cut short, is named and does not undo it.
test("a subagent's switch stands beside a saved profile that cannot be written, and a batch that fails part way leaves the profiles matching the subagents it did switch", (t) => {
  const { homes, engine, own, ids, forClaude } = setup(t);
  const nobody = { id: "claude:agent:agents/nobody.md", enabled: false };
  assert.throws(() => engine.toggleAgentsMany([{ id: ids.reviewer, enabled: false }, nobody]), /no agent found with id claude:agent:agents\/nobody\.md$/);
  assert.equal(fs.existsSync(own.reviewer), false);
  assert.deepEqual(forClaude("pd-daily"), ["planner.md", "reviewer.md"]);
  engine.toggleAgent(ids.reviewer, true);
  assert.deepEqual(forClaude("pd-daily"), ["planner.md"]);

  fs.writeFileSync(path.join(homes.claude, "settings.json"), '{\n  "model": "example",\n');
  const unwritten = "The switch went through, but Packdeck could not write the saved profiles again: ";
  const said = engine.toggleAgent(ids.reviewer, false).effects;
  assert.equal(fs.existsSync(own.reviewer), false);
  assert.deepEqual(said.filter((line) => line.startsWith(unwritten)).map((line) => /: settings\.json was not written: /.test(line)), [true], said.join("\n"));
  assert.deepEqual(said.filter((line) => line.includes("still gives")), [], "nothing is said to be given by a profile that was not written");
  assert.throws(() => engine.toggleAgentsMany([{ id: ids.reviewer, enabled: true }, nobody]), (error: Error) => error.message.includes(`nobody.md; ${unwritten}`));
  assert.equal(fs.existsSync(own.reviewer), true);
});

// VISION.md: Packdeck names what it cannot match to its record. Restore takes a left-out subagent's published copy away too,
// so it says so as a switch does.
test("a switched-off subagent whose file or folder was edited is left out as switched off, by a switch and by Restore", (t) => {
  const { homes, engine, own, ids, moved, published, switchSkill } = setup(t);
  engine.toggleAgentsMany([{ id: ids.reviewer, enabled: false }, { id: ids.planner, enabled: false }]);
  const planner = path.join(homes.packdeck, "disabled", "agents", "agents", "agents", "planner");
  const line = (state: string) => (([["Daily", "reviewer", `file at ${moved}`], ["Daily", "planner", `folder at ${planner}`], ["Review", "reviewer", `file at ${moved}`]]) as const).map(([profile, name, place]) =>
    `${profile}: left out the subagent ${name}; it ${state} switched off, and its ${place} does not match Packdeck's record of what it moved`);
  const leftOut = (said: string[]) => said.filter((item) => item.includes("left out"));
  for (const file of [moved, path.join(planner, "agent.md")]) fs.appendFileSync(file, "One more step\n");
  assert.deepEqual(leftOut(switchSkill(false)), line("is"));
  assert.deepEqual([published("pd-daily"), published("pd-review")], [[], []]);
  assert.deepEqual(leftOut(engine.restore()), line("was"));
  assert.deepEqual([fs.existsSync(own.reviewer), fs.existsSync(own.planner)], [false, false]);
  assert.deepEqual([moved, path.join(planner, "agent.md")].map((file) => fs.readFileSync(file, "utf8")), ["reviewer", "planner"].map((name) => `${body(name)}One more step\n`));
});

// The same for one whose old place is taken: Packdeck takes no folder and follows no link there.
test("a switched-off subagent whose old place holds a folder or a link is left out as switched off, by a switch and by Restore", (t) => {
  const { root, homes, engine, own, ids, moved, published, switchSkill } = setup(t);
  engine.toggleAgentsMany([{ id: ids.reviewer, enabled: false }, { id: ids.planner, enabled: false }]);
  fs.mkdirSync(own.reviewer);
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, "agent.md"), "---\nname: planner\n---\n\nHow to do something else\n");
  fs.symlinkSync(elsewhere, path.dirname(own.planner), process.platform === "win32" ? "junction" : "dir");
  const lines = ([["Daily", "reviewer"], ["Daily", "planner"], ["Review", "reviewer"]] as const).map(([profile, name]) =>
    `${profile}: left out the subagent ${name}; it is switched off, and something else, such as a link or a folder, has taken its place at ${own[name]}`);
  const leftOut = (said: string[]) => said.filter((item) => item.includes("left out"));
  assert.deepEqual(leftOut(switchSkill(false)), lines);
  assert.deepEqual([published("pd-daily"), published("pd-review")], [[], []]);
  assert.deepEqual(leftOut(engine.restore()), lines);
  assert.deepEqual([moved, path.join(homes.packdeck, "disabled", "agents", "agents", "agents", "planner", "agent.md")].map((file) => fs.readFileSync(file, "utf8")), [body("reviewer"), body("planner")]);
  assert.deepEqual([fs.readdirSync(own.reviewer), fs.lstatSync(path.dirname(own.planner)).isSymbolicLink(), fs.readFileSync(path.join(elsewhere, "agent.md"), "utf8")], [[], true, "---\nname: planner\n---\n\nHow to do something else\n"]);
});

// Every switch writes every profile, so one subagent's folder must not hold the others up, nor a part of it that can be read
// pass for the whole: a switch records a folder without what it could not open in it.
type Unchecked = { what: string; why: string; before?: (folder: string) => () => void; after?: (folder: string) => () => void; skip?: string | false };
const DENIED = process.platform === "win32" ? "EPERM" : "EACCES";
const over = `over the limit of ${SOURCE_LIMITS.files} files and folders and 100 MB for one folder`;
const tooLarge = (folder: string) => {
  const file = path.join(folder, "data.bin");
  fs.writeFileSync(file, "");
  // As large as all of the folder may be, so it is agent.md that takes it over. The file takes no room on most disks.
  fs.truncateSync(file, SOURCE_LIMITS.bytes);
  return () => fs.rmSync(file);
};
const tooMany = (folder: string) => {
  const cases = path.join(folder, "cases");
  fs.mkdirSync(cases);
  for (let index = 0; index < SOURCE_LIMITS.files; index += 1) fs.writeFileSync(path.join(cases, `${index}`), "");
  return () => fs.rmSync(cases, { recursive: true });
};
const unchecked: Unchecked[] = [
  { what: "holds more bytes than a pack may, agent.md included", why: `data.bin: ${over}`, before: tooLarge },
  { what: "holds more files than a pack may", why: `${path.join("cases", path.sep)}: ${over}`, before: tooMany },
  { what: "holds a file that cannot be read", why: `${path.join("notes", "steps.md")}: ${DENIED}`, after: (folder) => denyRead(path.join(folder, "notes", "steps.md")), skip: readsEverything },
  { what: "holds a folder that was closed before the switch", why: `${path.join("notes", path.sep)}: ${DENIED}`, before: (folder) => denyRead(path.join(folder, "notes")), skip: readsEverything },
];
for (const { what, why, before, after, skip } of unchecked) {
  test(`a switched-off subagent whose folder ${what} is left out as switched off, and every profile is written`, { skip }, (t) => {
    const { homes, engine, own, ids, published, switchSkill } = setup(t);
    const home = path.dirname(own.planner);
    const folder = path.join(homes.packdeck, "disabled", "agents", "agents", "agents", "planner");
    const leftOut = (said: string[]) => said.filter((item) => item.includes("left out"));
    const line = (state: string) => [`Daily: left out the subagent planner; it ${state} switched off, and Packdeck could not check its folder at ${folder} against its record of what it moved (${path.join(folder, why)})`];
    const anew = "reviewer.md: How to do it anew";
    fs.mkdirSync(path.join(home, "notes"));
    fs.writeFileSync(path.join(home, "notes", "steps.md"), "One step\n");
    let undo = before?.(home);
    const off = engine.toggleAgent(ids.planner, false).effects;
    assert.deepEqual([fs.existsSync(own.planner), leftOut(off), published("pd-daily")], [false, before ? line("is") : [], before ? [REVIEWER] : [PLANNER, REVIEWER]]);
    undo ??= after!(folder);
    fs.writeFileSync(own.reviewer, "---\nname: reviewer\n---\n\nHow to do it anew\n");
    assert.deepEqual(leftOut(switchSkill(false)), line("is"));
    assert.deepEqual([published("pd-daily"), published("pd-review")], [[anew], [anew]]);
    if (before) {
      assert.deepEqual(leftOut(engine.restore()), line("was"));
      assert.deepEqual([fs.readFileSync(own.planner, "utf8"), fs.existsSync(folder)], [body("planner"), false]);
    }
    undo();
    assert.deepEqual(leftOut(switchSkill(true)), []);
    assert.deepEqual([published("pd-daily"), published("pd-review")], [[PLANNER, anew], [anew]]);
  });
}

// A profile gives an agent one of two subagents that say the same. One that is left out must not count as that one.
test("a switched-off subagent edited to say what another one in the profile says does not keep that one from Claude Code", (t) => {
  const { homes, engine, ids, moved, forClaude, switchSkill } = setup(t);
  const checker = path.join(homes.codex, "agents", "checker.md");
  fs.mkdirSync(path.dirname(checker), { recursive: true });
  fs.writeFileSync(checker, "---\nname: checker\ndescription: Used for checker\n---\n\nHow to do checker\n");
  engine.scan();
  engine.addToProfile("Daily", "", undefined, undefined, { kind: "agent", memberId: "codex:agent:agents/checker.md" });
  engine.toggleAgent(ids.reviewer, false);
  assert.deepEqual(forClaude("pd-daily"), ["checker.md", "planner.md", "reviewer.md"]);
  fs.copyFileSync(checker, moved);
  switchSkill(false);
  assert.deepEqual(forClaude("pd-daily"), ["checker.md", "planner.md"]);
});

// An earlier version published the profiles without a switched-off subagent. Restore adds no file to a published plugin
// (docs/plugin-parts.md), so it says what is missing and why, never that the profile gained a subagent it always held.
test("Restore names a switched-off subagent the published profile was already without, and the next switch adds it back", (t) => {
  const { engine, ids, moved, published, switchSkill } = setup(t);
  engine.toggleAgent(ids.reviewer, false);
  const text = fs.readFileSync(moved);
  fs.rmSync(moved);
  switchSkill(false);
  fs.writeFileSync(moved, text);
  assert.deepEqual([published("pd-daily"), published("pd-review")], [[PLANNER], []]);
  assert.deepEqual(engine.restore().filter((line) => /left out|did not add|gained/.test(line)), ["pd-daily", "pd-review"].map((plugin) =>
    `Packdeck's generated plugin ${plugin}: Restore did not add the file agents/reviewer.md, since the published plugin was already without the subagent reviewer, which was switched off; the next skill or profile switch writes the subagent reviewer into it`));
  assert.deepEqual([published("pd-daily"), published("pd-review")], [[PLANNER], []]);
  switchSkill(false);
  assert.deepEqual([published("pd-daily"), published("pd-review")], [[PLANNER, REVIEWER], [REVIEWER]]);
});
