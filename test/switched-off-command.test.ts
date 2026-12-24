// Intent: a report that a saved profile lost a slash command at the first switch after the command was switched off by moving
// its file, stayed without it after Restore, and blamed the file's path. A saved profile keeps publishing its commands while
// they are switched off and after Restore, or its notice says the command is switched off. README.md, "The Skills hub", says
// the same.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, resolveHarnessHomes } from "../src/paths.ts";
import { installStandIns } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

installStandIns("node", "sh");

const body = (name: string) => `---\ndescription: Used for ${name}\n---\n\nHow to do ${name}\n`;

function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

// Two commands, Claude Code's /deploy and a Pi prompt in a subfolder, both in the profile Daily, /deploy in Review too.
function setup(t: TestContext) {
  const root = scratchFolder(t, "packdeck-switched-off-command-");
  const homes = defaultHomes(root);
  for (const home of [homes.claude, homes.codex]) fs.mkdirSync(home, { recursive: true });
  const own = { deploy: write(path.join(homes.claude, "commands", "deploy.md"), body("deploy")), standup: write(path.join(resolveHarnessHomes(homes).pi, "prompts", "team", "standup.md"), body("standup")) };
  write(path.join(homes.skillRoots.find((item) => item.id === "claude")!.path, "changelog", "SKILL.md"), "---\nname: changelog\ndescription: Used for changelog\n---\n");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  const ids = { deploy: "claude:command:deploy.md", standup: "pi:command:team/standup.md" };
  const save = (profile: string, commandIds: string[]) => {
    engine.createProfile(profile);
    for (const memberId of commandIds) engine.addToProfile(profile, "", undefined, undefined, { kind: "command", memberId });
  };
  save("Daily", [ids.deploy, ids.standup]);
  save("Review", [ids.deploy]);
  engine.on("Daily");
  // Each command a profile publishes and each skill it makes from one for Codex, with its text.
  const published = (slug: string) => ["commands", "command-skills"].flatMap((folder) => {
    const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", slug);
    if (!fs.existsSync(path.join(plugin, folder))) return [];
    return (fs.readdirSync(path.join(plugin, folder), { recursive: true }) as string[]).filter((file) => file.endsWith(".md")).map((file) =>
      `${folder}/${file.split(path.sep).join("/")}: ${/How to do .*/.exec(fs.readFileSync(path.join(plugin, folder, file), "utf8"))?.[0]}`);
  }).sort();
  const moved = path.join(homes.packdeck, "disabled", "commands", "claude", "commands", "deploy.md");
  const switchSkill = (enabled: boolean) => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "changelog", enabled }).effects;
  return { root, homes, engine, own, ids, moved, save, published, switchSkill };
}

const DEPLOY = ["command-skills/deploy/SKILL.md: How to do deploy", "commands/deploy.md: How to do deploy"];
const STANDUP = ["command-skills/team-standup/SKILL.md: How to do standup", "commands/team/standup.md: How to do standup"];
const DAILY = [...DEPLOY, ...STANDUP].sort();
const leftOut = (said: string[]) => said.filter((line) => line.includes("left out"));
const active = (said: string[]) => said.filter((line) => line.includes("remains active"));

// Bounded check of one rule on the real engine: from every combination of the two commands, a skill and a profile being on or
// off, every switch, All off and Restore leaves each saved profile's published copy with all its commands and their text.
test("whichever commands, skill and profile are on, every switch, All off and Restore keeps each saved profile's commands published", (t) => {
  const { engine, own, ids, published, switchSkill } = setup(t);
  type State = { deploy: boolean; standup: boolean; skill: boolean; daily: boolean };
  const parts: (keyof State)[] = ["deploy", "standup", "skill", "daily"];
  const actions = [...parts, "both commands", "All off", "Restore"] as const;
  type Action = (typeof actions)[number];
  const next = (from: State, action: Action): State =>
    action === "both commands" ? { ...from, deploy: !from.deploy, standup: !from.standup }
    : action === "All off" ? { ...from, skill: false }
    : action === "Restore" ? { deploy: true, standup: true, skill: true, daily: false }
    : { ...from, [action]: !from[action] };
  const run = (to: State, action: Action): string[] =>
    action === "deploy" || action === "standup" ? engine.toggleCommand(ids[action], to[action]).effects
    : action === "both commands" ? engine.toggleCommandsMany((["deploy", "standup"] as const).map((name) => ({ id: ids[name], enabled: to[name] }))).effects
    : action === "skill" ? switchSkill(to.skill)
    : action === "daily" ? (to.daily ? engine.on("Daily") : engine.off("Daily")).effects
    : action === "All off" ? engine.allPacksOff().effects
    : engine.restore();
  let now: State = { deploy: true, standup: true, skill: true, daily: true };
  const act = (action: Action) => {
    const label = `${action} from ${JSON.stringify(now)}`;
    const to = next(now, action);
    const said = run(to, action);
    for (const name of ["deploy", "standup"] as const) assert.equal(fs.existsSync(own[name]), to[name], `${name}'s own file, ${label}`);
    assert.deepEqual([published("pd-daily"), published("pd-review")], [DAILY, DEPLOY], label);
    assert.deepEqual(said.filter((line) => /left out|could not/.test(line)), [], label);
    now = to;
  };
  let cases = 0;
  for (let bits = 0; bits < 2 ** parts.length; bits += 1) {
    for (const action of actions) {
      for (const [index, part] of parts.entries()) if (now[part] !== Boolean(bits & (1 << index))) act(part);
      act(action);
      cases += 1;
    }
  }
  assert.equal(cases, 112);
});

test("a profile keeps a switched-off command from each commands folder Packdeck switches", (t) => {
  const { homes, engine, save, published, switchSkill } = setup(t);
  const from = resolveHarnessHomes(homes);
  const added = ([["claude", "commands"], ["grok", "commands"], ["cursor", "commands"], ["pi", "prompts"], ["opencode", "commands"]] as const).map(([rootId, folder]) =>
    ({ name: `from-${rootId}`, file: write(path.join(from[rootId], folder, `from-${rootId}.md`), body(`from-${rootId}`)), id: `${rootId}:command:from-${rootId}.md` }));
  engine.scan();
  save("Every agent", added.map(({ id }) => id));
  engine.on("Every agent");
  const whole = added.flatMap(({ name }) => [`command-skills/${name}/SKILL.md: How to do ${name}`, `commands/${name}.md: How to do ${name}`]).sort();
  assert.deepEqual(published("pd-every-agent"), whole);
  const off = engine.toggleCommandsMany(added.map(({ id }) => ({ id, enabled: false })));
  assert.deepEqual([off.errors, added.filter(({ file }) => fs.existsSync(file))], [[], []], "each file moved");
  assert.deepEqual(leftOut(switchSkill(false)), []);
  assert.deepEqual(published("pd-every-agent"), whole);
});

test("a switched-off command whose moved file cannot be used is left out by name as switched off, and nothing else is published for it", (t) => {
  const { root, homes, engine, own, ids, moved, published, switchSkill } = setup(t);
  engine.toggleCommand(ids.deploy, false);
  const gone = ["Daily", "Review"].map((profile) => `${profile}: left out the command deploy; it is switched off, and Packdeck has no plain copy of its file at ${moved}`);
  const text = fs.readFileSync(moved);

  fs.rmSync(moved);
  assert.deepEqual(leftOut(switchSkill(false)), gone);
  assert.deepEqual([published("pd-daily"), published("pd-review")], [STANDUP, []]);

  if (process.platform !== "win32") {
    fs.symlinkSync(write(path.join(root, "elsewhere.md"), body("something else")), moved);
    assert.deepEqual(leftOut(switchSkill(true)), gone);
    assert.deepEqual([published("pd-daily"), published("pd-review")], [STANDUP, []]);
    fs.rmSync(moved);
  }

  // A record that cannot be read stops no switch either.
  fs.writeFileSync(moved, text);
  const record = path.join(homes.packdeck, "disabled", "entities.json");
  const entries = fs.readFileSync(record);
  fs.writeFileSync(record, "[");
  const unread = leftOut(engine.on("Review").effects);
  assert.equal(unread.length, 2);
  for (const said of unread) assert.match(said, /: left out the command deploy; it is not in its folder, and Packdeck could not read its record of switched-off files \(/);
  fs.writeFileSync(record, entries);

  // Switched on again, the command is back in each profile that had to leave it out, without another switch.
  assert.deepEqual(leftOut(engine.toggleCommand(ids.deploy, true).effects), []);
  assert.deepEqual([published("pd-daily"), published("pd-review")], [DAILY, DEPLOY]);

  // The person's own new file at the old place is the one a profile takes.
  engine.toggleCommand(ids.deploy, false);
  write(own.deploy, body("it anew"));
  assert.deepEqual(leftOut(switchSkill(false)), []);
  assert.deepEqual(published("pd-review"), ["command-skills/deploy/SKILL.md: How to do it anew", "commands/deploy.md: How to do it anew"]);
});

// VISION.md: "Failures are named, never guessed". The switch says a profile still has a command only when the write it just
// made published it there.
test("a command's switch says a profile still has it only when that profile publishes it", (t) => {
  const { engine, own, ids, published } = setup(t);
  const line = "Standalone file quarantined; generated copy remains active in profile(s): Daily";
  const off = engine.toggleCommandsMany([{ id: ids.deploy, enabled: false }, { id: ids.standup, enabled: false }]);
  assert.deepEqual([active(off.effects), off.results.map((item) => active(item.effects))], [[line], [[line], [line]]]);
  assert.deepEqual(active(engine.toggleCommand(ids.deploy, true).effects), []);

  // Left out because its front matter never ends, so Packdeck cannot tell what it declares.
  fs.writeFileSync(own.deploy, "---\ndescription: Used for deploy\n\nHow to do deploy\n");
  const unread = engine.toggleCommand(ids.deploy, false);
  assert.ok(unread.effects.some((said) => said.startsWith("Daily: left out the command deploy")), unread.effects.join("\n"));
  assert.deepEqual([published("pd-daily"), active(unread.effects), unread.command.activeInProfiles], [STANDUP, [], undefined]);
});

// VISION.md: a switch's "error names each copy that still holds the change". Moving a command's file needs nothing from the
// saved profiles, so one that cannot be written, here because Claude Code's settings.json is cut short, is named and does not
// undo it.
test("a command's switch stands beside a saved profile that cannot be written, alone and in a batch with one that fails", (t) => {
  const { homes, engine, own, ids } = setup(t);
  const unwritten = (said: string[]) => said.filter((line) => line.startsWith("The switch went through, but Packdeck could not write the saved profiles again: ") && /: settings\.json was not written: /.test(line)).length;
  fs.writeFileSync(path.join(homes.claude, "settings.json"), '{\n  "model": "example",\n');
  const off = engine.toggleCommand(ids.deploy, false);
  assert.deepEqual([fs.existsSync(own.deploy), off.command.quarantined, unwritten(off.effects)], [false, true, 1], off.effects.join("\n"));
  const batch = engine.toggleCommandsMany([{ id: ids.deploy, enabled: true }, { id: "claude:command:nobody.md", enabled: false }]);
  assert.deepEqual([fs.existsSync(own.deploy), batch.results.map((item) => item.command.quarantined), unwritten(batch.effects)], [true, [false], 1], batch.effects.join("\n"));
  assert.deepEqual(batch.errors, [{ id: "claude:command:nobody.md", error: "no slash command found: claude:command:nobody.md" }]);
});
