// Confirm refuses a set only when what it would write has changed since its preview, and says what changed. A change the
// preview did not show is never applied.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { removeTree } from "../src/remove-tree.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

const SKILLS: Record<string, string> = {
  "release-notes": "Writes release notes from merged pull requests",
  "code-review": "Reviews a pull request for regressions",
  "sql-tuning": "Finds slow queries",
  "incident-report": "Turns an incident timeline into a report",
};
const SWITCH_ON = { operations: [{ op: "switch", id: "profile:Daily", enabled: true }] };
const SWITCH_OFF = { op: "switch", id: "profile:Daily", enabled: false };
const ADD_FOLDER = { operations: [{ op: "add-member", profile: "profile:Everything", pack: "pack:installed:claude" }, { op: "switch", id: "profile:Everything", enabled: true }] };

function putSkill(folder: string, name: string) {
  fs.mkdirSync(path.join(folder, "references"), { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${SKILLS[name]}\n---\n\nStart with the newest entry.\n`);
  fs.writeFileSync(path.join(folder, "references", "style.md"), "Short sentences.\n");
}

const text = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\nStart with the riskiest file.\n`;
function putText(file: string, name: string, description: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text(name, description));
}

// Claude Code's folder holds release-notes, which the profile Daily holds, and code-review, which it does not. Daily also
// holds the person's own subagent reviewer and command ship. Codex's folder holds sql-tuning, which the person switched off.
// Both agents have settings of their own. The profile Everything is empty.
function library(root: string) {
  const homes = defaultHomes(root);
  const at = (...parts: string[]) => path.join(root, ...parts);
  const claude = (...parts: string[]) => path.join(homes.claude, ...parts);
  const codex = (...parts: string[]) => path.join(homes.codex, ...parts);
  putSkill(claude("skills", "release-notes"), "release-notes");
  putSkill(claude("skills", "code-review"), "code-review");
  putSkill(codex("skills", "sql-tuning"), "sql-tuning");
  putText(claude("agents", "reviewer.md"), "reviewer", "Reads a change for mistakes");
  putText(claude("commands", "ship.md"), "ship", "Publishes the next version");
  fs.writeFileSync(claude("settings.json"), JSON.stringify({ model: "opus", permissions: { allow: ["Bash(npm test)"] } }, null, 2) + "\n");
  fs.writeFileSync(codex("config.toml"), 'model = "gpt-5"\n');
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  engine.toggleInstalledSkill({ packId: "installed:codex", relativePath: "sql-tuning", enabled: false });
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude", "release-notes");
  engine.addToProfile("Daily", "installed:claude", undefined, undefined, { kind: "agent", memberId: "claude:agent:agents/reviewer.md" });
  engine.addToProfile("Daily", "installed:claude", undefined, undefined, { kind: "command", memberId: "claude:command:ship.md" });
  engine.createProfile("Everything");
  return { homes, engine, at, claude, codex };
}

// A file a change closed reads as closed.
const read = (file: string) => {
  try { return fs.readFileSync(file, "utf8"); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "" : "closed"; }
};
const files = (folder: string) => !fs.existsSync(folder) ? {} : Object.fromEntries(fs.readdirSync(folder, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).sort().map((file) => [path.relative(folder, file), [read(file), fs.statSync(file).mode & 0o777]]));

// Codex's settings can hold one line in several tables, so each copy of it counts.
function linesOnlyIn(lines: string[], others: string[]) {
  const left = [...others];
  return lines.filter((line) => {
    const at = left.indexOf(line);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}

// What a press wrote, read from the disk: the profiles and plugins as they are now, and the lines it added to or took out of
// each agent's settings, so that what the agent itself wrote there meanwhile does not count.
function written({ homes, claude, codex }: ReturnType<typeof library>, press: () => void) {
  const settings = [claude("settings.json"), codex("config.toml")];
  const before = settings.map((file) => read(file).split("\n"));
  press();
  return JSON.stringify({
    profiles: read(path.join(homes.packdeck, "profiles.json")),
    plugins: files(path.join(homes.packdeck, "generated", "marketplace")),
    settings: settings.map((file, index) => {
      const now = read(file).split("\n");
      return [linesOnlyIn(now, before[index]), linesOnlyIn(before[index], now)];
    }),
  });
}

const COPY_BESIDE = "an exact copy came to the folder Daily takes the skill from";
const CHANGES: Record<string, (made: ReturnType<typeof library>) => void> = {
  "a skill and a subagent no profile holds were added": ({ claude }) => { putSkill(claude("skills", "incident-report"), "incident-report"); putText(claude("agents", "planner.md"), "planner", "Splits work into steps"); },
  "the SKILL.md of a skill Daily does not hold was closed": ({ claude }) => { if (fs.existsSync(claude("skills", "code-review"))) denyRead(claude("skills", "code-review", "SKILL.md")); },
  "a skill Daily does not hold was deleted": ({ claude }) => fs.rmSync(claude("skills", "code-review"), { recursive: true }),
  "a skill the person switched off was deleted": ({ codex }) => fs.rmSync(codex("skills", "sql-tuning"), { recursive: true }),
  "Claude Code wrote its own settings": ({ claude }) => fs.writeFileSync(claude("settings.json"), read(claude("settings.json")).replace('"opus"', '"sonnet"')),
  [COPY_BESIDE]: ({ claude }) => putSkill(claude("skills", "drafts", "release-notes"), "release-notes"),
  "an exact copy came to another agent's folder": ({ codex }) => putSkill(codex("skills", "release-notes"), "release-notes"),
  "a file beside the SKILL.md of the skill Daily holds was made executable": ({ claude }) => { if (fs.existsSync(claude("skills", "release-notes"))) fs.chmodSync(claude("skills", "release-notes", "references", "style.md"), 0o755); },
  "the SKILL.md of the skill Daily holds was closed": ({ claude }) => { if (fs.existsSync(claude("skills", "release-notes"))) denyRead(claude("skills", "release-notes", "SKILL.md")); },
  "the skill Daily holds was deleted": ({ claude }) => fs.rmSync(claude("skills", "release-notes"), { recursive: true, force: true }),
  "the subagent Daily holds was edited": ({ claude }) => fs.appendFileSync(claude("agents", "reviewer.md"), "End with the tests.\n"),
  "the command Daily holds was deleted": ({ claude }) => fs.rmSync(claude("commands", "ship.md")),
  "the line that keeps a skill switched off was taken out of Codex's settings by hand": ({ codex }) => fs.writeFileSync(codex("config.toml"), read(codex("config.toml")).replace(/\[\[skills\.config\]\]\npath = .*\nenabled = false\n/, "")),
  "Daily was given another skill": ({ engine }) => { engine.addToProfile("Daily", "installed:claude", "code-review"); },
};

type Run = { sets: string; set: { operations: object[] }; setUp?: (made: ReturnType<typeof library>) => void; changes: string[][]; leaves: boolean | undefined };
const alone = [[], ...Object.keys(CHANGES).map((name) => [name])];
const pairs = Object.keys(CHANGES).flatMap((name, index, names) => names.slice(index + 1).map((other) => [name, other]));
const switchOn = ({ engine }: ReturnType<typeof library>) => { engine.plugins.apply(SWITCH_ON); };
const RUNS: Run[] = [
  { sets: "switching a profile on", set: SWITCH_ON, changes: [...alone, ...pairs], leaves: true },
  // Beside a profile that holds the whole folder, two skills of one name in it stop every switch.
  { sets: "switching a profile on beside one that holds the whole folder", set: SWITCH_ON, setUp: ({ engine }) => { engine.addToProfile("Everything", "installed:claude"); }, changes: alone.filter((names) => !names.includes(COPY_BESIDE)), leaves: true },
  // The switch off writes Daily's plugin with the skill it holds. The steps after it take that skill away but write no plugin.
  { sets: "switching a profile off and taking out its skill", set: { operations: [SWITCH_OFF, { op: "remove-member", profile: "profile:Daily", pack: "pack:installed:claude", skill: "release-notes" }] }, setUp: switchOn, changes: alone, leaves: false },
  { sets: "switching a profile off, removing it and switching an agent off", set: { operations: [SWITCH_OFF, { op: "remove", id: "profile:Daily" }, { op: "switch", id: "agent:codex", enabled: false }] }, setUp: switchOn, changes: alone, leaves: undefined },
];

// Bounded check of one rule on the real engine: Confirm is refused exactly when the set would now write other profiles,
// plugins or settings lines than it would have when it was checked. None, each and every pair of the changes above is made
// between the check and Confirm of a switch, and none and each of them for the other sets. What a set writes is read from
// the disk after a real press, never from the check.
for (const { sets, set, setUp, changes: cases, leaves } of RUNS) test(`bounded check: Confirm is refused exactly when what ${sets} would write has changed, and a second press goes through`, { skip: readsEverything }, (t) => {
  const root = path.join(scratchFolder(t, "packdeck-refusal-"), "home");
  const make = () => {
    removeTree(root, true);
    fs.mkdirSync(root);
    const made = library(root);
    setUp?.(made);
    return made;
  };
  const verdicts = { refused: 0, applied: 0 };
  const first = make();
  const shownToWrite = written(first, () => first.engine.plugins.apply(set));
  for (const changes of cases) {
    const label = changes.join(", then ") || "nothing changed";
    const made = make();
    const { engine, homes } = made;
    const shown = engine.plugins.check(set).digest;
    for (const change of changes) CHANGES[change](made);
    engine.scan();
    const kept = JSON.stringify([files(homes.claude), files(homes.codex), files(homes.packdeck)]);
    let refusal = "";
    const nowWrites = written(made, () => {
      try {
        engine.plugins.apply(set, shown);
      } catch (error) {
        refusal = String(error);
        assert.equal(JSON.stringify([files(homes.claude), files(homes.codex), files(homes.packdeck)]), kept, `${label}: a refused press wrote something`);
        engine.plugins.apply(set, engine.plugins.check(set).digest);
      }
    });
    assert.equal(engine.status().profiles.find(({ name }) => name === "Daily")?.on, leaves, label);
    assert.equal(refusal !== "", nowWrites !== shownToWrite, `${label}: ${refusal || "applied"}`);
    if (refusal) assert.match(refusal, /differs from what was shown, so nothing changed: .+\. Review it again/, label);
    verdicts[refusal ? "refused" : "applied"]++;
  }
  assert.ok(verdicts.refused > 2 && verdicts.applied > 2, JSON.stringify(verdicts));
  t.diagnostic(JSON.stringify(verdicts));
});

// The checked-version rule in docs/plugins.md also covers a change from running the pack hook to keeping it on standby.
test("Confirm refuses exactly the changes to a direct hook's standby command (2 preview states × 2 confirmation states)", { skip: process.platform === "win32" }, (t) => {
  for (const before of [false, true]) for (const after of [false, true]) {
    const root = scratchFolder(t, "packdeck-switch-standby-");
    const { engine, at, homes, codex } = library(root);
    const script = "#!/usr/bin/env node\nconsole.log('checked')\n";
    const declared = (command: string) => JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] } });
    fs.mkdirSync(at("guard", "hooks"), { recursive: true });
    fs.mkdirSync(at("guard", ".claude-plugin"));
    fs.writeFileSync(at("guard", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
    fs.writeFileSync(at("guard", "hooks", "hooks.json"), declared('"${CLAUDE_PLUGIN_ROOT}/check.mjs"'));
    for (const file of [at("guard", "check.mjs"), at("check.mjs")]) fs.writeFileSync(file, script, { mode: 0o755 });
    const pack = engine.add(at("guard"));
    const [hook] = engine.hooks({ sourceKind: "library" });
    engine.allowPart(hook.id, hook.approvalHash!);
    engine.addToProfile("Daily", pack.id);
    const settings = (on: boolean) => fs.writeFileSync(codex("hooks.json"), on ? declared("~/check.mjs") : "{}");
    settings(before);
    const shown = engine.plugins.check(SWITCH_ON).digest;
    settings(after);
    if (before !== after) {
      const kept = files(homes.packdeck);
      const why = after ? /a hook in Daily would now run only if Codex cannot find its program/ : /a hook in Daily would no longer be on standby in Codex/;
      assert.throws(() => engine.plugins.apply(SWITCH_ON, shown), why);
      assert.deepEqual(files(homes.packdeck), kept);
    }
    engine.plugins.apply(SWITCH_ON, before === after ? shown : engine.plugins.check(SWITCH_ON).digest);
    assert.equal(engine.status().profiles.find(({ name }) => name === "Daily")?.on, true);
    assert.deepEqual(engine.dedupe().standbys.map(({ harness }) => harness), after ? ["codex"] : []);
  }
});

// The refusal says what changed in words a person can check against their own folders.
test("a refused switch names what changed since the check", (t) => {
  const scratch = scratchFolder(t, "packdeck-refusal-words-");
  const cases: [name: string, change: (made: ReturnType<typeof library>) => void, says: (made: ReturnType<typeof library>) => string, set?: typeof ADD_FOLDER, setUp?: (made: ReturnType<typeof library>) => void][] = [
    ["deleted", CHANGES["the skill Daily holds was deleted"], ({ claude }) => `the skill release-notes in Daily is no longer in ${claude("skills")}`],
    ["edited", ({ claude }) => fs.appendFileSync(claude("skills", "release-notes", "SKILL.md"), "End with the oldest.\n"), () => "the skill release-notes in Daily has other text, files or file permissions now"],
    ["a file beside SKILL.md edited", ({ claude }) => fs.writeFileSync(claude("skills", "release-notes", "references", "style.md"), "Long sentences.\n"), () => "the skill release-notes in Daily has other text, files or file permissions now"],
    ["copied to Codex's folder", CHANGES["an exact copy came to another agent's folder"], () => "Codex now loads its own copy of release-notes, so Daily leaves it out there"],
    ["switched off in Claude Code", ({ engine }) => { engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "release-notes", enabled: false }); }, () => "Claude Code no longer loads its own copy of release-notes, so Daily brings it there"],
    ["subagent edited", CHANGES["the subagent Daily holds was edited"], () => "the subagent reviewer in Daily has other text now"],
    ["subagent deleted", ({ claude }) => fs.rmSync(claude("agents", "reviewer.md")), () => "the subagent reviewer in Daily would now be left out"],
    ["command deleted", CHANGES["the command Daily holds was deleted"], () => "the command ship in Daily would now be left out"],
    ["command back in its folder", ({ claude }) => putText(claude("commands", "ship.md"), "ship", "Publishes the next version"), () => "the command ship in Daily would no longer be left out", SWITCH_ON, CHANGES["the command Daily holds was deleted"]],
    ["the file of a switched-off command edited where Packdeck keeps it", ({ homes }) => fs.appendFileSync(path.join(homes.packdeck, "disabled", "commands", "claude", "commands", "ship.md"), "Then tell the team.\n"), () => "the command ship in Daily would now be left out", SWITCH_ON, ({ engine }) => { engine.toggleCommand("claude:command:ship.md", false); }],
    ["a settings line taken out", CHANGES["the line that keeps a skill switched off was taken out of Codex's settings by hand"], ({ codex }) => `the skills you switched on or off now change ${codex("config.toml")} in another way`],
    ["another member", CHANGES["Daily was given another skill"], () => "Daily now holds code-review from installed:claude"],
    ["switched on elsewhere", ({ engine }) => { engine.plugins.apply(SWITCH_ON); }, () => "Daily was switched on"],
    ["two changes at once", (made) => { CHANGES["the skill Daily holds was deleted"](made); CHANGES["Daily was given another skill"](made); }, ({ claude }) => `Daily now holds code-review from installed:claude; the skill release-notes in Daily is no longer in ${claude("skills")}`],
    ["added to a folder the set adds", CHANGES["a skill and a subagent no profile holds were added"], ({ claude }) => `the skill incident-report in Everything is now in ${claude("skills")}`, ADD_FOLDER],
    ["deleted from a folder the set adds", CHANGES["a skill Daily does not hold was deleted"], ({ claude }) => `the skill code-review in Everything is no longer in ${claude("skills")}`, ADD_FOLDER],
  ];
  for (const [name, change, says, set = SWITCH_ON, setUp] of cases) {
    const root = path.join(scratch, name);
    fs.mkdirSync(root);
    const made = library(root);
    setUp?.(made);
    const shown = made.engine.plugins.check(set).digest;
    change(made);
    made.engine.scan();
    assert.throws(() => made.engine.plugins.apply(set, shown), { message: `what this set would do differs from what was shown, so nothing changed: ${says(made)}. Review it again` }, name);
  }
});

test("a refused switch whose check another Packdeck made says only that something changed", (t) => {
  const root = path.join(scratchFolder(t, "packdeck-refusal-other-"), "home");
  fs.mkdirSync(root);
  const made = library(root);
  const { homes, engine } = made;
  const shown = engine.plugins.check(SWITCH_ON).digest;
  CHANGES["the skill Daily holds was deleted"](made);
  engine.scan();
  const other = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  assert.throws(() => other.plugins.apply(SWITCH_ON, shown), { message: "what this set would do differs from what was shown, so nothing changed; review it again" });
});

// A switch writes no kept names, so letting a gone name go from another profile leaves it unrefused.
test("releasing a kept skill name from another profile does not refuse a switch", (t) => {
  const root = path.join(scratchFolder(t, "packdeck-refusal-kept-switch-"), "home");
  fs.mkdirSync(root);
  const { engine, claude } = library(root);
  engine.addToProfile("Everything", "installed:claude");
  fs.rmSync(claude("skills", "code-review"), { recursive: true });
  engine.scan();
  assert.deepEqual(engine.status().goneNames.map((item) => item.name), ["code-review"]);
  const shown = engine.plugins.check(SWITCH_ON).digest;
  engine.removeFromProfile("Everything", "installed:claude", "code-review");
  assert.deepEqual(engine.status().goneNames, []);
  engine.plugins.apply(SWITCH_ON, shown);
  assert.equal(engine.status().profiles.find(({ name }) => name === "Daily")?.on, true);
});

// Taking a whole folder out of a profile frees its kept names, so a change to them refuses and says why.
test("taking a whole folder out of a profile refuses and says why when its kept skill names changed", (t) => {
  const root = path.join(scratchFolder(t, "packdeck-refusal-kept-remove-"), "home");
  fs.mkdirSync(root);
  const { engine, claude } = library(root);
  engine.addToProfile("Everything", "installed:claude");
  fs.rmSync(claude("skills", "code-review"), { recursive: true });
  engine.scan();
  const set = { operations: [{ op: "remove-member", profile: "profile:Everything", pack: "pack:installed:claude" }] };
  const shown = engine.plugins.check(set).digest;
  engine.removeFromProfile("Everything", "installed:claude", "code-review");
  assert.throws(
    () => engine.plugins.apply(set, shown),
    { message: "what this set would do differs from what was shown, so nothing changed: the kept skill names that would be freed changed. Review it again" },
  );
  engine.plugins.apply(set, engine.plugins.check(set).digest);
  assert.deepEqual(engine.status().profiles.find(({ name }) => name === "Everything")?.members, []);
});
