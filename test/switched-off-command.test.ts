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
import { SOURCE_LIMITS } from "../src/plugin-parts.ts";
import { loadEntityQuarantine, saveEntityQuarantine } from "../src/store.ts";
import { installStandIns } from "./agent-env.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

installStandIns("node", "sh");

const body = (name: string) => `---\ndescription: Used for ${name}\n---\n\nHow to do ${name}\n`;
// A command as a profile publishes it, whole, and the skill made from it for Codex.
const command = (place: string, name: string): [string, string][] => [
  [`command-skills/${place.replaceAll("/", "-")}/SKILL.md`, `---\nname: ${place.replaceAll("/", "-")}\ndescription: "Used for ${name}"\n---\nHow to do ${name}\n`],
  [`commands/${place}.md`, body(name)],
];
// The words for a file Packdeck cannot read or look at, with the code Node gives for the refusal.
const closed = (file: string) => `Packdeck could not read ${file} (${process.platform === "win32" ? "EPERM" : "EACCES"}). The next skill or profile switch tries it again`;
const NO_CLOSED_FOLDER = process.platform === "win32" ? "there a file in a folder that refuses its listing can still be looked at" : readsEverything;
const inOrder = (files: [string, string][]) => files.sort(([one], [other]) => (one < other ? -1 : 1));

function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

// Two commands, Claude Code's /deploy and a Pi prompt in a subfolder, both in the profile Daily, /deploy in Review too.
function setup(t: TestContext, linked = false) {
  const root = scratchFolder(t, "packdeck-switched-off-command-");
  const homes = defaultHomes(root);
  if (linked) {
    const base = path.join(root, "library");
    fs.mkdirSync(base);
    fs.symlinkSync(base, homes.packdeck, "junction");
  }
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
  // Every command file a profile publishes and every skill it makes from one for Codex, with its whole text.
  const published = (slug: string) => inOrder(["commands", "command-skills"].flatMap((folder) => {
    const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", slug);
    if (!fs.existsSync(path.join(plugin, folder))) return [];
    return (fs.readdirSync(path.join(plugin, folder), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry): [string, string] => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(plugin, file).split(path.sep).join("/"), fs.readFileSync(file, "utf8")];
    });
  }));
  const moved = path.join(homes.packdeck, "disabled", "commands", "claude", "commands", "deploy.md");
  const switchSkill = (enabled: boolean) => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "changelog", enabled }).effects;
  return { root, homes, engine, own, ids, moved, save, published, switchSkill };
}

const DEPLOY = command("deploy", "deploy");
const STANDUP = command("team/standup", "standup");
const DAILY = inOrder([...DEPLOY, ...STANDUP]);
const leftOut = (said: string[]) => said.filter((line) => line.includes("left out"));
const active = (said: string[]) => said.filter((line) => line.includes("remains active"));

// Bounded check of one rule on the real engine: from every combination of the two commands, a skill and a profile being on or
// off, every switch, All off and Restore leaves each saved profile's published copy with all its commands and their text.
test("whichever commands, skill and profile are on, every switch, All off and Restore keeps each saved profile's commands published", (t) => {
  const { homes, engine, own, ids, published, switchSkill } = setup(t);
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
  // What is on as the agents find it: each command by its own file, the skill and the profile by Claude Code's settings.
  const real = (): State => {
    const file = path.join(homes.claude, "settings.json");
    const { skillOverrides, enabledPlugins } = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    return { deploy: fs.existsSync(own.deploy), standup: fs.existsSync(own.standup), skill: skillOverrides?.changelog !== "off", daily: enabledPlugins?.["pd-daily@packdeck"] === true };
  };
  let now: State = { deploy: true, standup: true, skill: true, daily: true };
  assert.deepEqual(real(), now);
  const act = (action: Action) => {
    const label = `${action} from ${JSON.stringify(now)}`;
    const to = next(now, action);
    const said = run(to, action);
    assert.deepEqual(real(), to, label);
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

test("a linked library previews and identifies the published copy of a switched-off command", (t) => {
  const { root, homes, engine, ids, own } = setup(t, true);
  assert.equal(engine.toggleCommand(ids.deploy, false).changed, true);
  assert.equal(engine.readCommand(ids.deploy).content, body("deploy"));

  write(own.deploy, body("replacement"));
  const backupId = `${ids.deploy}#quarantined`;
  const read = engine.readCommand(backupId);
  assert.equal(read.content, body("deploy"));
  assert.deepEqual(read.command.activeInProfiles, ["Daily"]);
  assert.equal(engine.readCommand(ids.deploy).command.activeInProfiles, undefined);

  const base = fs.realpathSync.native(homes.packdeck);
  const [entry] = loadEntityQuarantine(base);
  const outside = write(path.join(root, "outside.md"), body("deploy"));
  saveEntityQuarantine(base, [{ ...entry, quarantinePath: outside }]);
  assert.throws(() => engine.readCommand(backupId), /missing, linked, or too large to preview/);
  const backup = engine.commands().find((row) => row.id === backupId)!;
  assert.equal(backup.activeInProfiles, undefined);
  assert.match(backup.states[0].detail ?? "", /Publication status unverified/);
});

test("a profile keeps a switched-off command from each commands folder Packdeck switches", (t) => {
  const { homes, engine, save, published, switchSkill } = setup(t);
  const from = resolveHarnessHomes(homes);
  const added = ([["claude", "commands"], ["grok", "commands"], ["cursor", "commands"], ["pi", "prompts"], ["opencode", "commands"]] as const).map(([rootId, folder]) =>
    ({ name: `from-${rootId}`, file: write(path.join(from[rootId], folder, `from-${rootId}.md`), body(`from-${rootId}`)), id: `${rootId}:command:from-${rootId}.md` }));
  engine.scan();
  save("Every agent", added.map(({ id }) => id));
  engine.on("Every agent");
  const whole = inOrder(added.flatMap(({ name }) => command(name, name)));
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
  const unread = (said: string[], why: string) => assert.deepEqual(leftOut(said).map((line) => line.split(" (")[0]), ["Daily", "Review"].map((profile) => `${profile}: left out the command deploy; ${why}, and Packdeck could not read its record of switched-off files`));
  unread(engine.on("Review").effects, "it is not in its folder");
  fs.mkdirSync(own.deploy);
  unread(engine.off("Review").effects, "its path is outside allowed command folders, linked, or not a plain markdown file");
  fs.rmdirSync(own.deploy);
  if (!NO_CLOSED_FOLDER) {
    const open = denyRead(path.dirname(own.deploy));
    const said = leftOut(engine.on("Review").effects);
    open();
    assert.deepEqual(said.map((line) => line.replace(/ \(.*\), and /, ", and ")), ["Daily", "Review"].map((profile) => `${profile}: left out the command deploy from installed:claude; Packdeck could not read its record of switched-off files, and ${closed(own.deploy)}`));
  }
  fs.writeFileSync(record, entries);

  // Switched on again, the command is back in each profile that had to leave it out, without another switch.
  assert.deepEqual(leftOut(engine.toggleCommand(ids.deploy, true).effects), []);
  assert.deepEqual([published("pd-daily"), published("pd-review")], [DAILY, DEPLOY]);

  // The person's own new file at the old place is the one a profile takes.
  engine.toggleCommand(ids.deploy, false);
  write(own.deploy, body("it anew"));
  assert.deepEqual(leftOut(switchSkill(false)), []);
  assert.deepEqual(published("pd-review"), command("deploy", "it anew"));
});

// VISION.md: "Failures are named, never guessed". The switch says a profile still has a command only when the profile's
// published copy, looked at after the switch, holds it.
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

// VISION.md: Packdeck names what it cannot match to its record. Restore takes a left-out command's published copy away too,
// so it says so as a switch does.
// Restore puts back only a file that is the one Packdeck moved, and only where nothing is: left is what is then in the moved
// file's place, if not the command as it was, and in its old one, if anything.
type Unusable = { what: string; why: (moved: string, own: string) => string; from?: string; before?: (own: string) => void; after?: (moved: string, own: string) => void | (() => void); left?: { moved?: string | null; own?: string }; on?: string; stays?: true; skip?: string | false };
const holds = (place: string): string | null => {
  const stat = fs.lstatSync(place, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) return `a link to ${path.basename(fs.readlinkSync(place))}`;
  return stat.isDirectory() ? "a folder" : fs.readFileSync(place, "utf8").replace(/\0+$/, (rest) => `and ${rest.length} empty bytes`);
};
const ENDLESS = "---\ndescription: Used for deploy\n\nHow to do deploy\n";
const takenPlace = (own: string) => `something else, such as a link or a folder, has taken its place at ${own}`;
const dropDigest = (moved: string) => {
  const record = path.join(moved, "..", "..", "..", "..", "entities.json");
  const [{ sha256, ...entry }] = JSON.parse(fs.readFileSync(record, "utf8"));
  assert.match(sha256, /^[0-9a-f]{64}$/);
  fs.writeFileSync(record, JSON.stringify([entry]));
};
const unusable: Unusable[] = [
  { what: "was edited", why: (moved) => `its file at ${moved} does not match Packdeck's record of what it moved`, after: (moved) => fs.writeFileSync(moved, body("something else")), left: { moved: body("something else") } },
  { what: "has no digest in Packdeck's record", why: (moved) => `its file at ${moved} does not match Packdeck's record of what it moved`, after: dropDigest, on: "Cannot restore deploy: Packdeck's record has no SHA-256 digest to check the quarantined copy against" },
  // SOURCE_LIMITS.bytes and one more; the file takes no room on most disks.
  { what: "is over the size limit", why: () => "its file is missing, linked, or too large", after: (moved) => fs.truncateSync(moved, SOURCE_LIMITS.bytes + 1), left: { moved: `${body("deploy")}and ${SOURCE_LIMITS.bytes + 1 - body("deploy").length} empty bytes` } },
  { what: "has a folder in its old place", why: (_, own) => takenPlace(own), after: (_, own) => fs.mkdirSync(own), left: { own: "a folder" }, stays: true },
  { what: "has a link in its old place", why: (_, own) => takenPlace(own), after: (moved, own) => fs.symlinkSync(moved, own), left: { own: "a link to deploy.md" }, stays: true, skip: process.platform === "win32" && "a link to a file needs a right there" },
  { what: "has an old place in a folder that cannot be entered", from: " from installed:claude", why: (_, own) => closed(own), after: (_, own) => denyRead(path.dirname(own)), stays: true, skip: NO_CLOSED_FOLDER },
  { what: "was moved to a folder that cannot be entered", from: " from installed:claude", why: closed, after: (moved) => denyRead(path.dirname(moved)), stays: true, skip: NO_CLOSED_FOLDER },
  { what: "cannot be read", from: " from installed:claude", why: closed, after: denyRead, skip: readsEverything },
  { what: "has front matter that never ends", from: " from installed:claude", why: () => "its front matter is in a form Packdeck does not read, so it could declare hooks or tool servers Packdeck cannot see", before: (own) => fs.writeFileSync(own, ENDLESS), left: { moved: null, own: ENDLESS } },
];
for (const { what, why, from = "", before, after, left, on, stays, skip } of unusable) {
  test(`a switched-off command whose file ${what} is left out as switched off, by a switch and by Restore`, { skip }, (t) => {
    const { engine, own, ids, moved, published, switchSkill } = setup(t);
    const line = (state: string) => ["Daily", "Review"].map((profile) => `${profile}: left out the command deploy${from}; it ${state} switched off, and ${why(moved, own.deploy)}`);
    before?.(own.deploy);
    assert.deepEqual(leftOut(engine.toggleCommand(ids.deploy, false).effects), before ? line("is") : []);
    const undo = after?.(moved, own.deploy);
    assert.deepEqual(leftOut(engine.restore()), line(stays ? "is" : "was"));
    assert.deepEqual([published("pd-daily"), published("pd-review")], [STANDUP, []]);
    if (after) assert.deepEqual(leftOut(switchSkill(false)), line("is"));
    if (on) assert.throws(() => engine.toggleCommand(ids.deploy, true), { message: on });
    undo?.();
    assert.deepEqual({ moved: holds(moved), own: holds(own.deploy) }, { moved: body("deploy"), own: null, ...left });
  });
}

// An earlier version published the profiles without a switched-off command. Restore adds no command to a published plugin
// (docs/plugin-parts.md), so it says what is missing and why, never that the profile gained a command it always held.
test("Restore names a switched-off command the published profile was already without, and the next switch adds it back", (t) => {
  const { engine, own, ids, moved, published, switchSkill } = setup(t);
  engine.toggleCommand(ids.deploy, false);
  const text = fs.readFileSync(moved);
  fs.rmSync(moved);
  switchSkill(false);
  fs.writeFileSync(moved, text);
  assert.deepEqual([published("pd-daily"), published("pd-review")], [STANDUP, []]);
  const said = engine.restore();
  assert.deepEqual(said.filter((line) => /left out|did not add|gained/.test(line)), [["pd-daily", ""], ["pd-review", ", .packdeck-commands.json"]].map(([plugin, record]) =>
    `Packdeck's generated plugin ${plugin}: Restore did not add the files commands/deploy.md, command-skills/deploy/SKILL.md${record}, since the published plugin was already without the command deploy, which was switched off; the next skill or profile switch writes the command deploy into it`));
  assert.deepEqual([published("pd-daily"), published("pd-review"), fs.existsSync(own.deploy)], [STANDUP, [], true]);
  switchSkill(false);
  assert.deepEqual([published("pd-daily"), published("pd-review")], [DAILY, DEPLOY]);
});

// Moving a command no saved profile holds changes nothing a profile publishes, so it leaves the agents' settings alone, here
// a settings.json the person took Packdeck's entries out of.
test("switching a command no saved profile holds, alone or in a batch, writes no profile and no agent's settings", (t) => {
  const { homes, engine, own, ids } = setup(t);
  const names = ["notes", "retro"];
  const files = names.map((name) => write(path.join(homes.claude, "commands", `${name}.md`), body(name)));
  engine.scan();
  const settings = path.join(homes.claude, "settings.json");
  const mine = '{\n  "model": "example"\n}\n';
  fs.writeFileSync(settings, mine);
  for (const enabled of [false, true]) {
    engine.toggleCommand("claude:command:notes.md", enabled);
    assert.deepEqual([fs.existsSync(files[0]), fs.readFileSync(settings, "utf8")], [enabled, mine], `alone, ${enabled}`);
    const batch = engine.toggleCommandsMany(names.map((name) => ({ id: `claude:command:${name}.md`, enabled: name === "notes" ? !enabled : enabled })));
    assert.deepEqual([batch.errors, files.map((file) => fs.existsSync(file)), fs.readFileSync(settings, "utf8")], [[], [!enabled, enabled], mine], `in a batch, ${enabled}`);
  }
  // One of a batch in a profile is enough to write them.
  engine.toggleCommandsMany([{ id: "claude:command:retro.md", enabled: false }, { id: ids.deploy, enabled: false }]);
  assert.equal(fs.existsSync(own.deploy), false);
  assert.notEqual(fs.readFileSync(settings, "utf8"), mine);
});

test("a switch whose record cannot be saved leaves alone and names a new file where the command was", (t) => {
  const { homes, engine, own, ids } = setup(t), { renameSync } = fs, records = path.join(homes.packdeck, "disabled", "entities.json");
  const mock = t.mock.method(fs, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
    if (to !== records) return renameSync(from, to);
    mock.mock.restore();
    write(own.deploy, "Ask support first.\n");
    throw new Error("no space left");
  }) as never);
  let said = "";
  assert.throws(() => engine.toggleCommand(ids.deploy, false), (error: Error) => (said = error.message).includes(`${own.deploy} already exists, so Packdeck could not move`));
  assert.equal(fs.readFileSync(own.deploy, "utf8"), "Ask support first.\n");
  assert.equal(fs.readFileSync(/deploy stays switched off at (.+?) without/.exec(said)![1], "utf8"), body("deploy"));
});
