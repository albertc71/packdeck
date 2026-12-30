// Confirm refuses a set only when what it would write has changed since its preview, and says what changed. A change the
// preview did not show is never applied.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, homesFromEnv } from "../src/paths.ts";
import { removeTree } from "../src/remove-tree.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { agentFolders, closed, emptied, filesOf, passesThrough } from "./agent-folders.ts";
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

const skipClosed = readsEverything || passesThrough;
const MISLEADING_CLOSED_WORDS = /(?:is no longer in |can no longer be read|no skill .+ in |no pack |repair its folders|no longer loads its own copy|would no longer be on standby|would no longer (?:both|all) have |would now (?:both|all) have |now change .+ in another way)/;

// filesOf skips .packdeck outside generated/marketplace; include durable records so a refusal that saves state fails.
function durableStateOf(home: string, shut: string[] = []): Map<string, string> {
  const files = filesOf(home, shut);
  const walkPackdeck = (at: string) => {
    for (const entry of fs.readdirSync(path.join(home, at), { withFileTypes: true })) {
      const name = path.posix.join(at, entry.name);
      if (name === ".packdeck/generated/marketplace") continue;
      if (entry.isDirectory()) walkPackdeck(name);
      else files.set(name, (entry.isSymbolicLink() ? `link to ${fs.readlinkSync(path.join(home, name))}` : fs.readFileSync(path.join(home, name), "utf8")).replaceAll(home, "~"));
    }
  };
  if (fs.existsSync(path.join(home, ".packdeck"))) walkPackdeck(".packdeck");
  return files;
}

// Intent: task goal and VISION.md ("Failures are named, never guessed") across every agent folder kind, cross-folder links, and both scan states.
test("bounded check: closing any agent's own folder between check and Apply refuses naming that folder and never calls its skills gone", { skip: skipClosed }, (t) => {
  type FolderCase = { folder: string; packId: string; skill: string; settingsAgent?: string; link?: "home" | "skill-dir" | "skill-md" };
  const folderCases: FolderCase[] = [
    { folder: ".claude", packId: "installed:claude", skill: "code-review", settingsAgent: "Claude Code" },
    { folder: ".codex", packId: "installed:codex", skill: "deploy-checks", settingsAgent: "Codex" },
    { folder: ".grok", packId: "installed:grok", skill: "release-notes", settingsAgent: "Grok Build terminal" },
    { folder: ".gemini/config", packId: "installed:gemini", skill: "screenshots", settingsAgent: "Antigravity" },
    { folder: ".gemini", packId: "installed:gemini", skill: "screenshots", settingsAgent: "Antigravity" },
    { folder: ".pi/agent", packId: "installed:pi", skill: "changelog", settingsAgent: "Pi" },
    { folder: ".pi", packId: "installed:pi", skill: "changelog", settingsAgent: "Pi" },
    { folder: ".cursor", packId: "installed:cursor", skill: "refactor" },
    { folder: ".agents", packId: "installed:agents", skill: "house-style" },
    { folder: ".copilot", packId: "installed:copilot", skill: "issue-triage" },
    { folder: ".kimi", packId: "installed:kimi", skill: "translate" },
    { folder: ".kimi-code", packId: "installed:kimi-code", skill: "benchmarks" },
    { folder: ".config/agents", packId: "installed:config-agents", skill: "onboarding" },
    { folder: ".config/opencode", packId: "installed:opencode", skill: "migrations" },
    { folder: ".config", packId: "installed:opencode", skill: "migrations" },
    { folder: ".deepseek", packId: "installed:agent-deepseek-0", skill: "summaries" },
    { folder: ".claude", packId: "installed:claude", skill: "code-review", settingsAgent: "Claude Code", link: "home" },
    { folder: ".agents", packId: "installed:cursor", skill: "shared-target", link: "skill-dir" },
    { folder: ".agents", packId: "installed:cursor", skill: "shared-target", link: "skill-md" },
  ];
  let checkedCases = 0;
  for (const { folder, packId, skill: skillName, settingsAgent, link } of folderCases) {
    for (const rescan of [false, true]) {
      const label = `${folder}${link ? ` (${link})` : ""}, scan=${rescan}`;
      const { home, engine, skill, snapshot } = agentFolders(t);
      if (folder === ".deepseek") {
        skill(".deepseek/skills/summaries", "Summarizes long discussions");
        engine.plugins.apply({
          operations: [{
            op: "add",
            id: "agent:deepseek",
            manifest: { id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session", skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }] },
          }],
        });
      }
      if (link === "home") {
        fs.mkdirSync(path.join(home, "dotfiles"), { recursive: true });
        fs.renameSync(path.join(home, folder), path.join(home, "dotfiles", folder));
        fs.symlinkSync(path.join(home, "dotfiles", folder), path.join(home, folder));
      } else if (link === "skill-dir") {
        skill(".agents/skills/shared-target", "Shared skill reached through a Cursor link");
        fs.symlinkSync(path.join(home, ".agents/skills/shared-target"), path.join(home, ".cursor/skills/linked-copy"));
      } else if (link === "skill-md") {
        skill(".agents/skills/shared-target", "Shared skill reached through a linked SKILL.md");
        fs.mkdirSync(path.join(home, ".cursor/skills/linked-md"), { recursive: true });
        fs.symlinkSync(path.join(home, ".agents/skills/shared-target/SKILL.md"), path.join(home, ".cursor/skills/linked-md/SKILL.md"));
      }
      snapshot();
      engine.createProfile("Focus");
      engine.addToProfile("Focus", packId, skillName);
      const set = { operations: [{ op: "switch" as const, id: "profile:Focus", enabled: true }] };
      const shown = engine.plugins.check(set).digest;
      const at = path.join(home, folder);
      const shut = link === "home" ? [folder, `dotfiles/${folder}`] : [folder];
      closed([at], () => {
        if (rescan) engine.scan();
        const before = durableStateOf(home, shut);
        let refused = "";
        assert.throws(() => engine.plugins.apply(set, shown), (error: Error) => {
          refused = error.message;
          return true;
        }, label);
        assert.deepEqual(durableStateOf(home, shut), before, `${label}: refused Apply wrote something`);
        assert.ok(refused.includes(`Packdeck could not open ${at} (EACCES)`), `${label}: expected closed folder in "${refused}"`);
        assert.doesNotMatch(refused, MISLEADING_CLOSED_WORDS, `${label}: misleading wording in "${refused}"`);
        if (settingsAgent) assert.ok(refused.includes(`${settingsAgent}'s settings would no longer be written`), `${label}: expected settings line in "${refused}"`);
        const fresh = engine.plugins.check(set);
        assert.equal(fresh.ok, true, label);
        assert.ok(fresh.note?.includes(`Packdeck could not open ${at} (EACCES)`), `${label}: fresh check note`);
        const applied = engine.plugins.apply(set, fresh.digest);
        assert.ok(applied.effects.some((line) => line.includes(`Packdeck could not open ${at} (EACCES)`)), `${label}: applied effects`);
      });
      checkedCases++;
    }
  }
  assert.equal(checkedCases, 38);

  // Open-folder deletion control for cross-folder links: deleting the target while .agents stays open must still report the skill gone.
  for (const link of ["skill-dir", "skill-md"] as const) {
    const { home, engine, skill, snapshot } = agentFolders(t);
    skill(".agents/skills/shared-target", "Shared skill target");
    if (link === "skill-dir") {
      fs.symlinkSync(path.join(home, ".agents/skills/shared-target"), path.join(home, ".cursor/skills/linked-copy"));
    } else {
      fs.mkdirSync(path.join(home, ".cursor/skills/linked-md"), { recursive: true });
      fs.symlinkSync(path.join(home, ".agents/skills/shared-target/SKILL.md"), path.join(home, ".cursor/skills/linked-md/SKILL.md"));
    }
    snapshot();
    engine.createProfile("Focus");
    engine.addToProfile("Focus", "installed:cursor", "shared-target");
    const set = { operations: [{ op: "switch" as const, id: "profile:Focus", enabled: true }] };
    const shown = engine.plugins.check(set).digest;
    fs.rmSync(path.join(home, ".agents/skills/shared-target"), { recursive: true });
    engine.scan();
    let refused = "";
    assert.throws(() => engine.plugins.apply(set, shown), (error: Error) => { refused = error.message; return true; }, link);
    assert.ok(refused.includes(`the skill shared-target in Focus is no longer in ${path.join(home, ".cursor/skills")}`), `${link}: ${refused}`);
    assert.ok(!refused.includes("Packdeck could not open"), `${link}: ${refused}`);
  }
  t.diagnostic(`${checkedCases} folder cases + 2 open-link controls`);
});

test("refusals across change-set shapes name the closed or emptied folder and never blame skills in it", { skip: skipClosed }, (t) => {
  // Five skills in ~/.claude/skills plus four open deletions test that closed folders precede other changes and are never truncated past NAMED=4.
  {
    const { home, engine, skill, snapshot } = agentFolders(t);
    for (const extra of ["s1", "s2", "s3", "s4"]) skill(`.claude/skills/${extra}`, `Extra skill ${extra}`);
    snapshot();
    engine.createProfile("Whole");
    engine.addToProfile("Whole", "installed:claude");
    engine.addToProfile("Whole", "installed:codex", "deploy-checks");
    const set = { operations: [{ op: "switch" as const, id: "profile:Whole", enabled: true }] };
    for (const rescan of [false, true]) {
      const shown = engine.plugins.check(set).digest;
      const at = path.join(home, ".claude");
      closed([at], () => {
        if (rescan) engine.scan();
        let msg = "";
        assert.throws(() => engine.plugins.apply(set, shown), (e: Error) => { msg = e.message; return true; });
        assert.ok(msg.includes(`Packdeck could not open ${at} (EACCES)`), `whole folder scan=${rescan}: ${msg}`);
        assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, `whole folder scan=${rescan}: ${msg}`);
      });
      if (rescan) engine.scan();
    }
    for (const extra of ["o1", "o2", "o3"]) skill(`.codex/skills/${extra}`, `Open skill ${extra}`);
    snapshot();
    for (const extra of ["o1", "o2", "o3"]) engine.addToProfile("Whole", "installed:codex", extra);
    const shown = engine.plugins.check(set).digest;
    const at = path.join(home, ".claude");
    for (const gone of ["deploy-checks", "o1", "o2", "o3"]) fs.rmSync(path.join(home, `.codex/skills/${gone}`), { recursive: true });
    closed([at], () => {
      engine.scan();
      let msg = "";
      assert.throws(() => engine.plugins.apply(set, shown), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${at} (EACCES)`), msg);
      assert.ok(msg.includes(`the skill deploy-checks in Whole is no longer in ${path.join(home, ".codex/skills")}`), msg);
      assert.ok(!msg.includes("code-review") && !msg.includes("s1"), msg);
    });
  }

  // Quarantined skill lives in ~/.packdeck/disabled, so refusal attribution must fall back to its pack source in ~/.deepseek.
  {
    const { home, engine, skill, snapshot } = agentFolders(t);
    skill(".deepseek/skills/summaries", "Summarizes long discussions");
    engine.plugins.apply({
      operations: [{
        op: "add",
        id: "agent:deepseek",
        manifest: { id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session", skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }] },
      }],
    });
    snapshot();
    engine.toggleInstalledSkill({ packId: "installed:agent-deepseek-0", relativePath: "summaries", enabled: false });
    engine.createProfile("Focus");
    engine.addToProfile("Focus", "installed:agent-deepseek-0", "summaries");
    const set = { operations: [{ op: "switch" as const, id: "profile:Focus", enabled: true }] };
    const shown = engine.plugins.check(set).digest;
    const at = path.join(home, ".deepseek");
    closed([at], () => {
      let msg = "";
      assert.throws(() => engine.plugins.apply(set, shown), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${at} (EACCES)`), msg);
      assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, msg);
    });
  }

  {
    const { home, engine, write, snapshot } = agentFolders(t);
    write(".claude/commands/ship.md", "---\ndescription: Ships a release\n---\n\nRun checks.\n");
    snapshot();
    engine.createProfile("Ops");
    engine.addToProfile("Ops", "installed:claude", undefined, undefined, { kind: "agent", memberId: "claude:agent:agents/reviewer.md" });
    engine.addToProfile("Ops", "installed:claude", undefined, undefined, { kind: "command", memberId: "claude:command:ship.md" });
    const set = { operations: [{ op: "switch" as const, id: "profile:Ops", enabled: true }] };
    const agentsDir = path.join(home, ".claude/agents");
    const shownAgents = engine.plugins.check(set).digest;
    closed([agentsDir], () => {
      let msg = "";
      assert.throws(() => engine.plugins.apply(set, shownAgents), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${agentsDir} (EACCES)`), msg);
      assert.ok(!msg.includes("would now be left out"), msg);
    });
    const shownClaude = engine.plugins.check(set).digest;
    const claudeDir = path.join(home, ".claude");
    closed([claudeDir], () => {
      let msg = "";
      assert.throws(() => engine.plugins.apply(set, shownClaude), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${claudeDir} (EACCES)`), msg);
      assert.ok(!msg.includes("would now be left out"), msg);
    });
    engine.createProfile("Notes");
    engine.createProfile("CursorOnly");
    engine.addToProfile("CursorOnly", "installed:cursor", "refactor");
    const mixed = {
      operations: [
        { op: "add-member" as const, profile: "profile:Notes", pack: "pack:installed:codex", skill: "deploy-checks" },
        { op: "switch" as const, id: "profile:CursorOnly", enabled: true },
      ],
    };
    const shownMixed = engine.plugins.check(mixed).digest;
    const cursorDir = path.join(home, ".cursor");
    closed([cursorDir], () => {
      engine.scan();
      let msg = "";
      assert.throws(() => engine.plugins.apply(mixed, shownMixed), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${cursorDir} (EACCES)`), msg);
      assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, msg);
    });
  }

  {
    const { home, engine, skill, snapshot } = agentFolders(t);
    skill("team/skills/sprint-notes", "Writes sprint notes");
    const team = engine.add(path.join(home, "team"));
    snapshot();
    engine.toggleInstalledSkill({ packId: "installed:codex", relativePath: "deploy-checks", enabled: false });
    // Take the saved line out of config.toml so profileOutcome.switched tracks the edit Apply would restore there.
    const codexConfig = path.join(home, ".codex/config.toml");
    fs.writeFileSync(codexConfig, fs.readFileSync(codexConfig, "utf8").replace(/\[\[skills\.config\]\]\npath = .*\nenabled = false\n/, ""));
    engine.createProfile("Team");
    engine.addToProfile("Team", team.id);
    const set = { operations: [{ op: "switch" as const, id: "profile:Team", enabled: true }] };
    for (const [folder, name] of [[".claude", "Claude Code"], [".codex", "Codex"]] as const) {
      const shown = engine.plugins.check(set).digest;
      const at = path.join(home, folder);
      closed([at], () => {
        let msg = "";
        assert.throws(() => engine.plugins.apply(set, shown), (e: Error) => { msg = e.message; return true; });
        assert.ok(msg.includes(`Packdeck could not open ${at} (EACCES)`), `${folder}: ${msg}`);
        assert.ok(msg.includes(`${name}'s settings would no longer be written`), `${folder}: ${msg}`);
        assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, `${folder}: ${msg}`);
      });
    }
  }

  {
    const { home, engine, write, snapshot } = agentFolders(t);
    write("team/skills/house-style/SKILL.md", fs.readFileSync(path.join(home, ".agents/skills/house-style/SKILL.md"), "utf8"));
    const script = "#!/usr/bin/env node\nconsole.log('checked')\n";
    const guardHook = (command: string) => JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] } });
    write("team/.claude-plugin/plugin.json", JSON.stringify({ name: "team", version: "1.0.0" }));
    write("team/hooks/hooks.json", guardHook('"${CLAUDE_PLUGIN_ROOT}/check.mjs"'));
    for (const place of ["team/check.mjs", "check.mjs"]) {
      write(place, script);
      fs.chmodSync(path.join(home, place), 0o755);
    }
    write(".claude/settings.json", guardHook("~/check.mjs"));
    const team = engine.add(path.join(home, "team"));
    snapshot();
    for (const part of engine.hooks({ sourceKind: "library" })) engine.allowPart(part.id, part.approvalHash!);
    engine.createProfile("Team");
    engine.addToProfile("Team", team.id);
    const set = { operations: [{ op: "switch" as const, id: "profile:Team", enabled: true }] };
    const agentsDir = path.join(home, ".agents");
    const shownAgents = engine.plugins.check(set).digest;
    closed([agentsDir], () => {
      let msg = "";
      assert.throws(() => engine.plugins.apply(set, shownAgents), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${agentsDir} (EACCES)`), msg);
      assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, msg);
    });
    const claudeDir = path.join(home, ".claude");
    const shownClaude = engine.plugins.check(set).digest;
    closed([claudeDir], () => {
      let msg = "";
      assert.throws(() => engine.plugins.apply(set, shownClaude), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${claudeDir} (EACCES)`), msg);
      assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, msg);
    });
  }

  // Linked-root dedupe omission: Codex loads linked-target only via a symlink into .agents (not a direct .agents/skills entry).
  {
    const { home, engine, write, skill, snapshot } = agentFolders(t);
    skill(".agents/linked-target", "Only reached through a Codex link");
    write("team/skills/linked-target/SKILL.md", fs.readFileSync(path.join(home, ".agents/linked-target/SKILL.md"), "utf8"));
    fs.mkdirSync(path.join(home, ".codex/skills/linked-target"), { recursive: true });
    fs.symlinkSync(path.join(home, ".agents/linked-target/SKILL.md"), path.join(home, ".codex/skills/linked-target/SKILL.md"));
    const team = engine.add(path.join(home, "team"));
    snapshot();
    engine.createProfile("LinkedOmit");
    engine.addToProfile("LinkedOmit", team.id);
    const set = { operations: [{ op: "switch" as const, id: "profile:LinkedOmit", enabled: true }] };
    const agentsDir = path.join(home, ".agents");
    const shown = engine.plugins.check(set).digest;
    closed([agentsDir], () => {
      let msg = "";
      assert.throws(() => engine.plugins.apply(set, shown), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${agentsDir} (EACCES)`), msg);
      assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, msg);
    });
    engine.on("LinkedOmit");
    const dedupe = engine.dedupe();
    assert.ok(dedupe.omissions.length > 0, "expected dedupe omission for linked-target");
    for (const omission of dedupe.omissions) assert.equal("coveredPaths" in omission, false, "dedupe JSON must stay free of preview diagnostics");
  }

  // Grok scans agents before personas and gives both the same item id; closing the active nested agents folder must
  // attribute the omission to that folder rather than the shadowed personas copy.
  {
    const { home, engine, write, snapshot } = agentFolders(t);
    const activeBody = "---\nname: helper\ndescription: Primary helper\n---\n\nPrimary body.\n";
    write(".grok/agents/nested/agent.md", activeBody);
    write(".grok/personas/helper.md", "---\nname: helper\ndescription: Shadowed persona\n---\n\nDifferent persona body.\n");
    write("team/.claude-plugin/plugin.json", JSON.stringify({ name: "team", version: "1.0.0" }));
    write("team/agents/helper.md", activeBody);
    const team = engine.add(path.join(home, "team"));
    snapshot();
    engine.createProfile("ShadowCover");
    engine.addToProfile("ShadowCover", team.id);
    const set = { operations: [{ op: "switch" as const, id: "profile:ShadowCover", enabled: true }] };
    const nestedDir = path.join(home, ".grok/agents/nested");
    const shown = engine.plugins.check(set).digest;
    closed([nestedDir], () => {
      let msg = "";
      assert.throws(() => engine.plugins.apply(set, shown), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${nestedDir} (EACCES)`), `shadowed cover: ${msg}`);
      assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, `shadowed cover: ${msg}`);
    });
  }

  {
    const { home, engine, write, skill, snapshot } = agentFolders(t);
    const copy = fs.readFileSync(path.join(home, ".claude/skills/code-review/SKILL.md"), "utf8");
    write("team/skills/code-review/SKILL.md", copy);
    write(".codex/skills/code-review/SKILL.md", copy);
    const team = engine.add(path.join(home, "team"));
    snapshot();
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "installed:claude");
    engine.createProfile("Review");
    engine.addToProfile("Review", team.id, "code-review");
    engine.createProfile("Work");
    engine.addToProfile("Work", "installed:codex", "code-review");
    engine.on("Daily");
    const set = { operations: [{ op: "switch" as const, id: "profile:Review", enabled: true }] };
    const at = path.join(home, ".claude");
    for (const threeWay of [false, true]) {
      if (threeWay) engine.on("Work");
      const checked = engine.plugins.check(set);
      assert.equal(checked.clashes?.length, 1, `threeWay=${threeWay}: expected clash before closing`);
      const shown = checked.digest;
      closed([at], () => {
        engine.scan();
        let msg = "";
        assert.throws(() => engine.plugins.apply(set, shown), (e: Error) => { msg = e.message; return true; });
        assert.ok(msg.includes(`Packdeck could not open ${at} (EACCES)`), `threeWay=${threeWay}: ${msg}`);
        assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, `threeWay=${threeWay}: ${msg}`);
      });
      engine.scan();
    }

    skill(".agents/skills/shared-clash", "Shared clashing skill");
    fs.symlinkSync(path.join(home, ".agents/skills/shared-clash"), path.join(home, ".cursor/skills/shared-clash"));
    write("other/skills/shared-clash/SKILL.md", fs.readFileSync(path.join(home, ".agents/skills/shared-clash/SKILL.md"), "utf8"));
    const other = engine.add(path.join(home, "other"));
    snapshot();
    engine.createProfile("LinkA");
    engine.addToProfile("LinkA", "installed:cursor");
    engine.createProfile("LinkB");
    engine.addToProfile("LinkB", other.id, "shared-clash");
    engine.on("LinkA");
    const linkSet = { operations: [{ op: "switch" as const, id: "profile:LinkB", enabled: true }] };
    const linkChecked = engine.plugins.check(linkSet);
    assert.ok(linkChecked.clashes?.some((item) => item.name === "shared-clash"), "expected linked skill clash");
    const agentsDir = path.join(home, ".agents");
    closed([agentsDir], () => {
      engine.scan();
      let msg = "";
      assert.throws(() => engine.plugins.apply(linkSet, linkChecked.digest), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${agentsDir} (EACCES)`), msg);
      assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, msg);
    });
    engine.scan();
  }

  // Closing a skill folder must not suppress an independently vanishing (2-way) or shrinking (3-way) command clash with the same name.
  for (const threeWay of [false, true]) {
    const { home, homes, engine, write, snapshot } = agentFolders(t);
    write("cmd-a/.claude-plugin/plugin.json", JSON.stringify({ name: "cmd-a", version: "1.0.0" }));
    write("cmd-a/commands/code-review.md", "---\ndescription: Command A\n---\n\nRun A.\n");
    write("cmd-b/.claude-plugin/plugin.json", JSON.stringify({ name: "cmd-b", version: "1.0.0" }));
    write("cmd-b/commands/code-review.md", "---\ndescription: Command B\n---\n\nRun B.\n");
    write("cmd-c/.claude-plugin/plugin.json", JSON.stringify({ name: "cmd-c", version: "1.0.0" }));
    write("cmd-c/commands/code-review.md", "---\ndescription: Command C\n---\n\nRun C.\n");
    const cmdA = engine.add(path.join(home, "cmd-a"));
    const cmdB = engine.add(path.join(home, "cmd-b"));
    const cmdC = engine.add(path.join(home, "cmd-c"));
    snapshot();
    engine.createProfile("CmdOne");
    engine.addToProfile("CmdOne", "installed:claude");
    engine.addToProfile("CmdOne", cmdA.id);
    engine.createProfile("CmdTwo");
    engine.addToProfile("CmdTwo", cmdB.id);
    engine.createProfile("CmdThree");
    engine.addToProfile("CmdThree", cmdC.id);
    engine.on("CmdOne");
    if (threeWay) engine.on("CmdThree");
    const set = { operations: [{ op: "switch" as const, id: "profile:CmdTwo", enabled: true }] };
    const checked = engine.plugins.check(set);
    assert.ok(checked.clashes?.some((item) => item.kind === "command" && item.name === "code-review"), `threeWay=${threeWay}: expected command clash`);
    fs.rmSync(path.join(homes.packdeck, "library", cmdA.id, "files", "commands", "code-review.md"));
    const claudeDir = path.join(home, ".claude");
    closed([claudeDir], () => {
      engine.scan();
      let msg = "";
      assert.throws(() => engine.plugins.apply(set, checked.digest), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${claudeDir} (EACCES)`), `threeWay=${threeWay}: ${msg}`);
      const expected = threeWay
        ? "CmdTwo and CmdThree would now both have code-review"
        : "CmdOne and CmdTwo would no longer both have code-review";
      assert.ok(msg.includes(expected), `threeWay=${threeWay}: command clash lost: ${msg}`);
    });
  }

  // Folder closed before Check without a scan (UNREAD_SKILL), then scanned before Apply.
  {
    const { home, engine, snapshot } = agentFolders(t);
    snapshot();
    engine.createProfile("Focus");
    engine.addToProfile("Focus", "installed:claude", "code-review");
    const set = { operations: [{ op: "switch" as const, id: "profile:Focus", enabled: true }] };
    const at = path.join(home, ".claude");
    closed([at], () => {
      const shown = engine.plugins.check(set).digest;
      engine.scan();
      let msg = "";
      assert.throws(() => engine.plugins.apply(set, shown), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${at} (EACCES)`), msg);
      assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, msg);
    });
  }

  // PACKDECK_CLAUDE_SKILLS outside ~/.claude: deleting a skill in ~/shared must still report that deletion when ~/.claude closes.
  {
    const root = scratchFolder(t, "packdeck-refusal-external-skills-");
    const shared = path.join(root, "shared");
    const claude = path.join(root, ".claude");
    fs.mkdirSync(path.join(shared, "standup"), { recursive: true });
    fs.writeFileSync(path.join(shared, "standup", "SKILL.md"), "---\nname: standup\ndescription: Writes standup notes\n---\n\nBe concise.\n");
    fs.mkdirSync(claude, { recursive: true });
    fs.writeFileSync(path.join(claude, "settings.json"), "{}\n");
    fs.mkdirSync(path.join(root, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(root, ".codex/config.toml"), 'model = "gpt-5"\n');
    const homes = homesFromEnv({ PACKDECK_CLAUDE_SKILLS: shared }, root);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    engine.scan();
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "installed:claude", "standup");
    const set = { operations: [{ op: "switch" as const, id: "profile:Daily", enabled: true }] };
    const shown = engine.plugins.check(set).digest;
    fs.rmSync(path.join(shared, "standup"), { recursive: true });
    closed([claude], () => {
      engine.scan();
      let msg = "";
      assert.throws(() => engine.plugins.apply(set, shown), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${claude} (EACCES)`), msg);
      assert.ok(msg.includes(`the skill standup in Daily is no longer in ${shared}`), msg);
    });
  }

  {
    const { home, engine, snapshot } = agentFolders(t);
    snapshot();
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "installed:claude", "code-review");
    engine.on("Daily");
    const set = { operations: [{ op: "switch" as const, id: "profile:Daily", enabled: false }] };
    const shown = engine.plugins.check(set).digest;
    const at = path.join(home, ".claude");
    emptied([at], () => {
      let msg = "";
      assert.throws(() => engine.plugins.apply(set, shown), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck found ${at} empty`), msg);
      assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, msg);
    });
  }

  {
    const { home, engine, skill, snapshot } = agentFolders(t);
    skill(".deepseek/skills/summaries", "Summarizes long discussions");
    skill(".agents/skills/shared-target", "Shared skill whose link name differs from its skill name");
    fs.symlinkSync(path.join(home, ".agents/skills/shared-target"), path.join(home, ".cursor/skills/linked-copy"));
    engine.plugins.apply({
      operations: [{
        op: "add",
        id: "agent:deepseek",
        manifest: { id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session", skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }] },
      }],
    });
    snapshot();
    engine.createProfile("Empty");
    const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const addClaude = { operations: [{ op: "add-member" as const, profile: "profile:Empty", pack: "pack:installed:claude", skill: "code-review" }] };
    const setFile = path.join(home, "add-claude.json");
    fs.writeFileSync(setFile, JSON.stringify(addClaude));
    const cliCheck = spawnSync(process.execPath, [cliPath, "plugins", "check", setFile, "--json"], { env: fileOnlyEnv(home), encoding: "utf8" });
    assert.equal(cliCheck.status, 0, cliCheck.stderr);
    const cliDigest = (JSON.parse(cliCheck.stdout) as { digest: string }).digest;
    const shownAddClaude = engine.plugins.check(addClaude).digest;
    const removeClaude = { operations: [{ op: "remove" as const, id: "pack:installed:claude" }] };
    const shownRemoveClaude = engine.plugins.check(removeClaude).digest;
    const claudeDir = path.join(home, ".claude");
    closed([claudeDir], () => {
      engine.scan();
      for (const [set, digest] of [[addClaude, shownAddClaude], [removeClaude, shownRemoveClaude]] as const) {
        let msg = "";
        assert.throws(() => engine.plugins.apply(set, digest), (e: Error) => { msg = e.message; return true; });
        assert.ok(msg.includes(`Packdeck could not open ${claudeDir} (EACCES)`), msg);
        assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, msg);
      }
      const cliApply = spawnSync(process.execPath, [cliPath, "plugins", "apply", setFile, "--digest", cliDigest], { env: fileOnlyEnv(home), encoding: "utf8" });
      assert.equal(cliApply.status, 1);
      assert.ok(cliApply.stderr.includes(`Packdeck could not open ${claudeDir} (EACCES)`), cliApply.stderr);
      assert.doesNotMatch(cliApply.stderr, MISLEADING_CLOSED_WORDS, cliApply.stderr);
    });
    engine.scan();

    // Differently named link (linked-copy -> shared-target, no relativePath), with a surviving sibling and without one.
    const addLinked = { operations: [{ op: "add-member" as const, profile: "profile:Empty", pack: "pack:installed:cursor", skill: "shared-target" }] };
    const removeCursor = { operations: [{ op: "remove" as const, id: "pack:installed:cursor" }] };
    const agentsDir = path.join(home, ".agents");
    const shownWithSibling = engine.plugins.check(addLinked).digest;
    const shownPartialRemove = engine.plugins.check(removeCursor).digest;
    closed([agentsDir], () => {
      engine.scan();
      let msg = "";
      assert.throws(() => engine.plugins.apply(addLinked, shownWithSibling), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${agentsDir} (EACCES)`), `with sibling: ${msg}`);
      assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, `with sibling: ${msg}`);

      // Partial inventory removal: linked-copy dropped because .agents closed while refactor survives.
      let partialMsg = "";
      assert.throws(() => engine.plugins.apply(removeCursor, shownPartialRemove), (e: Error) => { partialMsg = e.message; return true; });
      assert.ok(partialMsg.includes(`Packdeck could not open ${agentsDir} (EACCES)`), `partial remove: ${partialMsg}`);
      assert.ok(!partialMsg.includes("the pack installed:cursor changed"), `partial remove: ${partialMsg}`);

      // Proposal text with path traversal must never call readlink or realpath on a unique path outside the pack.
      const marker = "packdeck-outside-probe-marker";
      const traversal = { operations: [{ op: "add-member" as const, profile: "profile:Empty", pack: "pack:installed:cursor", skill: `../../${marker}` }] };
      const probed: string[] = [];
      const origReadlink = fs.readlinkSync;
      const origRealpathNative = fs.realpathSync.native;
      t.mock.method(fs, "readlinkSync", ((p: fs.PathLike, ...rest: unknown[]) => {
        if (String(p).includes(marker)) probed.push(String(p));
        return (origReadlink as (...args: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.readlinkSync);
      t.mock.method(fs.realpathSync, "native", ((p: fs.PathLike, ...rest: unknown[]) => {
        if (String(p).includes(marker)) probed.push(String(p));
        return (origRealpathNative as (...args: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.realpathSync.native);
      let bad = "";
      try {
        assert.throws(() => engine.plugins.apply(traversal), (e: Error) => { bad = e.message; return true; });
      } finally {
        t.mock.restoreAll();
      }
      assert.deepEqual(probed, [], `proposal text probed outside pack: ${probed.join(", ")}`);
      assert.ok(bad.includes(`no skill ../../${marker} in installed:cursor`), bad);
      assert.ok(!bad.includes("Packdeck could not open"), bad);
    });
    engine.scan();

    // Partial inventory removal with an independent open skill addition must report both the closed folder and the pack change.
    const shownPartialAndOpen = engine.plugins.check(removeCursor).digest;
    skill(".cursor/skills/open-extra", "Added open skill in Cursor");
    try {
      closed([agentsDir], () => {
        engine.scan();
        let msg = "";
        assert.throws(() => engine.plugins.apply(removeCursor, shownPartialAndOpen), (e: Error) => { msg = e.message; return true; });
        assert.ok(msg.includes(`Packdeck could not open ${agentsDir} (EACCES)`), `partial+open remove: ${msg}`);
        assert.ok(msg.includes("the pack installed:cursor changed"), `partial+open remove: ${msg}`);
      });
    } finally {
      fs.rmSync(path.join(home, ".cursor/skills/open-extra"), { recursive: true, force: true });
    }
    engine.scan();

    // Remove the surviving sibling so closing .agents and scanning retires installed:cursor completely.
    fs.rmSync(path.join(home, ".cursor/skills/refactor"), { recursive: true });
    engine.scan();
    const shownRetiredAdd = engine.plugins.check(addLinked).digest;
    const shownRetiredRemove = engine.plugins.check(removeCursor).digest;
    closed([agentsDir], () => {
      engine.scan();
      for (const [set, digest] of [[addLinked, shownRetiredAdd], [removeCursor, shownRetiredRemove]] as const) {
        let msg = "";
        assert.throws(() => engine.plugins.apply(set, digest), (e: Error) => { msg = e.message; return true; });
        assert.ok(msg.includes(`Packdeck could not open ${agentsDir} (EACCES)`), `retired cursor: ${msg}`);
        assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, `retired cursor: ${msg}`);
      }
    });
    engine.scan();

    // Open-deletion controls for add-member and remove: deleting the target while .agents stays open keeps missing-skill / pack-changed / no-pack refusals.
    for (const withSibling of [true, false]) {
      const { home: h2, engine: e2, skill: s2, snapshot: snap2 } = agentFolders(t);
      s2(".agents/skills/shared-target", "Shared target");
      fs.symlinkSync(path.join(h2, ".agents/skills/shared-target"), path.join(h2, ".cursor/skills/linked-copy"));
      if (!withSibling) fs.rmSync(path.join(h2, ".cursor/skills/refactor"), { recursive: true });
      snap2();
      e2.createProfile("Empty");
      const shownOpenAdd = e2.plugins.check(addLinked).digest;
      const shownOpenRemove = e2.plugins.check(removeCursor).digest;
      fs.rmSync(path.join(h2, ".agents/skills/shared-target"), { recursive: true });
      e2.scan();
      let addMsg = "";
      assert.throws(() => e2.plugins.apply(addLinked, shownOpenAdd), (e: Error) => { addMsg = e.message; return true; });
      assert.ok(addMsg.includes(withSibling ? "no skill shared-target in installed:cursor" : "no pack pack:installed:cursor"), `open add sibling=${withSibling}: ${addMsg}`);
      assert.ok(!addMsg.includes("Packdeck could not open"), addMsg);
      let remMsg = "";
      assert.throws(() => e2.plugins.apply(removeCursor, shownOpenRemove), (e: Error) => { remMsg = e.message; return true; });
      assert.ok(remMsg.includes(withSibling ? "the pack installed:cursor changed" : "no pack pack:installed:cursor"), `open remove sibling=${withSibling}: ${remMsg}`);
      assert.ok(!remMsg.includes("Packdeck could not open"), remMsg);
    }

    // A linked SKILL.md inside an open folder stays listed in pack.json with its unreadable error code (EACCES) rather
    // than being dropped, while an off profile on disk keeps an empty pack.json instead of retiring it.
    {
      const { home: h3, engine: e3, skill: s3, snapshot: snap3 } = agentFolders(t);
      s3(".agents/skills/shared-target", "Shared target for linked SKILL.md");
      fs.mkdirSync(path.join(h3, ".cursor/skills/linked-md"), { recursive: true });
      fs.symlinkSync(path.join(h3, ".agents/skills/shared-target/SKILL.md"), path.join(h3, ".cursor/skills/linked-md/SKILL.md"));
      snap3();
      const shownMdRemove = e3.plugins.check(removeCursor).digest;
      const a3 = path.join(h3, ".agents");
      closed([a3], () => {
        e3.scan();
        let msg = "";
        assert.throws(() => e3.plugins.apply(removeCursor, shownMdRemove), (e: Error) => { msg = e.message; return true; });
        assert.ok(msg.includes(`Packdeck could not open ${a3} (EACCES)`), `linked-md remove: ${msg}`);
        assert.ok(!msg.includes("the pack installed:cursor changed"), `linked-md remove: ${msg}`);
      });
      e3.scan();

      // Identical linked and plain copies of one skill name: removing plain-copy/SKILL.md while closing the link target
      // leaves plain-copy on disk and must name the closed folder and open path without claiming the directory or skill is gone.
      const plainCopy = path.join(h3, ".cursor/skills/plain-copy");
      e3.createProfile("Empty");
      fs.rmSync(path.join(h3, ".cursor/skills/linked-md"), { recursive: true });
      fs.symlinkSync(path.join(h3, ".agents/skills/shared-target"), path.join(h3, ".cursor/skills/linked-copy"));
      fs.mkdirSync(plainCopy, { recursive: true });
      fs.copyFileSync(path.join(h3, ".agents/skills/shared-target/SKILL.md"), path.join(plainCopy, "SKILL.md"));
      e3.scan();
      const shownTwoCopies = e3.plugins.check(addLinked).digest;
      fs.rmSync(path.join(plainCopy, "SKILL.md"));
      closed([a3], () => {
        e3.scan();
        let msg = "";
        assert.throws(() => e3.plugins.apply(addLinked, shownTwoCopies), (e: Error) => { msg = e.message; return true; });
        assert.ok(msg.includes(`Packdeck could not open ${a3} (EACCES)`), `two-copy add: ${msg}`);
        assert.ok(msg.includes(`Packdeck no longer finds shared-target at ${plainCopy}`), `two-copy add: ${msg}`);
        assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, `two-copy add: ${msg}`);
      });
      e3.scan();

      // Concurrent open sibling deletion + closed link retires installed:cursor: preserve both reasons.
      const addWholeCursor = { operations: [{ op: "add-member" as const, profile: "profile:Empty", pack: "pack:installed:cursor" }] };
      const shownRetireRemove = e3.plugins.check(removeCursor).digest;
      const shownRetireAdd = e3.plugins.check(addWholeCursor).digest;
      fs.rmSync(path.join(h3, ".cursor/skills/refactor"), { recursive: true });
      closed([a3], () => {
        e3.scan();
        let remMsg = "";
        assert.throws(() => e3.plugins.apply(removeCursor, shownRetireRemove), (e: Error) => { remMsg = e.message; return true; });
        assert.ok(remMsg.includes(`Packdeck could not open ${a3} (EACCES)`), `concurrent retire remove: ${remMsg}`);
        assert.ok(remMsg.includes("no pack pack:installed:cursor"), `concurrent retire remove: ${remMsg}`);
        let addMsg = "";
        assert.throws(() => e3.plugins.apply(addWholeCursor, shownRetireAdd), (e: Error) => { addMsg = e.message; return true; });
        assert.ok(addMsg.includes(`Packdeck could not open ${a3} (EACCES)`), `concurrent retire add: ${addMsg}`);
        assert.ok(addMsg.includes("no pack pack:installed:cursor"), `concurrent retire add: ${addMsg}`);
      });
      e3.scan();

      // Off profile still holding installed:cursor on disk makes scan retain pack.json with skills: [] instead of retiring it.
      e3.createProfile("OffHold");
      e3.addToProfile("OffHold", "installed:cursor");
      const unlinkAndRemove = {
        operations: [
          { op: "remove-member" as const, profile: "profile:OffHold", pack: "pack:installed:cursor" },
          { op: "remove" as const, id: "pack:installed:cursor" },
        ],
      };
      const shownEmptyRetain = e3.plugins.check(unlinkAndRemove).digest;
      closed([a3], () => {
        e3.scan();
        let msg = "";
        assert.throws(() => e3.plugins.apply(unlinkAndRemove, shownEmptyRetain), (e: Error) => { msg = e.message; return true; });
        assert.ok(msg.includes(`Packdeck could not open ${a3} (EACCES)`), `empty retained remove: ${msg}`);
        assert.ok(!msg.includes("the pack installed:cursor changed"), `empty retained remove: ${msg}`);
      });
    }

    // Local library pack named after Object.prototype properties (constructor) must keep ordinary library refusals without TypeError.
    {
      const { home: h4, homes: homes4, engine: e4, skill: s4, snapshot: snap4 } = agentFolders(t);
      s4("constructor/skills/demo", "Pack named constructor");
      const ctor = e4.add(path.join(h4, "constructor"));
      assert.equal(ctor.id, "constructor");
      snap4();
      e4.createProfile("CtorProf");
      e4.addToProfile("CtorProf", "constructor");
      const switchCtor = { operations: [{ op: "switch" as const, id: "profile:CtorProf", enabled: true }] };
      const shownSwitch = e4.plugins.check(switchCtor).digest;
      const removeBoth = {
        operations: [
          { op: "remove-member" as const, profile: "profile:CtorProf", pack: "pack:constructor" },
          { op: "remove" as const, id: "pack:constructor" },
          { op: "remove" as const, id: "pack:installed:cursor" },
        ],
      };
      const shownRemoveBoth = e4.plugins.check(removeBoth).digest;
      const ctorFile = path.join(homes4.packdeck, "library", "constructor", "files", "skills", "demo", "SKILL.md");
      fs.writeFileSync(ctorFile, fs.readFileSync(ctorFile, "utf8") + "\nExtra note.\n");
      const claude4 = path.join(h4, ".claude");
      closed([claude4], () => {
        let switchMsg = "";
        assert.throws(() => e4.plugins.apply(switchCtor, shownSwitch), (e: Error) => {
          assert.equal(e.name, "PackdeckError", `unexpected error type: ${e.name}: ${e.message}`);
          switchMsg = e.message;
          return true;
        });
        assert.ok(switchMsg.includes("the pack constructor changed"), switchMsg);

        let removeMsg = "";
        assert.throws(() => e4.plugins.apply(removeBoth, shownRemoveBoth), (e: Error) => {
          assert.equal(e.name, "PackdeckError", `unexpected error type: ${e.name}: ${e.message}`);
          removeMsg = e.message;
          return true;
        });
        assert.ok(removeMsg.includes("the pack constructor changed"), removeMsg);
      });
      const shownMissingCtor = e4.plugins.check(removeBoth).digest;
      fs.rmSync(path.join(homes4.packdeck, "library", "constructor"), { recursive: true });
      closed([claude4], () => {
        let msg = "";
        assert.throws(() => e4.plugins.apply(removeBoth, shownMissingCtor), (e: Error) => {
          assert.equal(e.name, "PackdeckError", `unexpected error type: ${e.name}: ${e.message}`);
          msg = e.message;
          return true;
        });
        assert.ok(msg.includes("no pack pack:constructor"), msg);
      });
    }

    const addDeepseek = { operations: [{ op: "add-member" as const, profile: "profile:Empty", pack: "pack:installed:agent-deepseek-0", skill: "summaries" }] };
    const removeDeepseekPack = { operations: [{ op: "remove" as const, id: "pack:installed:agent-deepseek-0" }] };
    const switchDeepseek = { operations: [{ op: "switch" as const, id: "agent:deepseek", enabled: false }] };
    const deepseekDir = path.join(home, ".deepseek");
    for (const rescan of [false, true]) {
      const shownAdd = engine.plugins.check(addDeepseek).digest;
      const shownRemove = rescan ? engine.plugins.check(removeDeepseekPack).digest : undefined;
      const shownSwitch = engine.plugins.check(switchDeepseek).digest;
      closed([deepseekDir], () => {
        if (rescan) engine.scan();
        const cases = [[addDeepseek, shownAdd], ...(shownRemove ? [[removeDeepseekPack, shownRemove]] : []), [switchDeepseek, shownSwitch]] as const;
        for (const [set, digest] of cases) {
          let msg = "";
          assert.throws(() => engine.plugins.apply(set, digest), (e: Error) => { msg = e.message; return true; });
          assert.ok(msg.includes(`Packdeck could not open ${deepseekDir} (EACCES)`), `deepseek scan=${rescan}: ${msg}`);
          assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, `deepseek scan=${rescan}: ${msg}`);
        }
      });
      if (rescan) engine.scan();
    }
    const deepseekFile = path.join(home, "add-deepseek.json");
    fs.writeFileSync(deepseekFile, JSON.stringify(addDeepseek));
    const cliDeepseekCheck = spawnSync(process.execPath, [cliPath, "plugins", "check", deepseekFile, "--json"], { env: fileOnlyEnv(home), encoding: "utf8" });
    assert.equal(cliDeepseekCheck.status, 0, cliDeepseekCheck.stderr);
    const cliDeepseekDigest = (JSON.parse(cliDeepseekCheck.stdout) as { digest: string }).digest;
    closed([deepseekDir], () => {
      engine.scan();
      const cliDeepseekApply = spawnSync(process.execPath, [cliPath, "plugins", "apply", deepseekFile, "--digest", cliDeepseekDigest], { env: fileOnlyEnv(home), encoding: "utf8" });
      assert.equal(cliDeepseekApply.status, 1);
      assert.ok(cliDeepseekApply.stderr.includes(`Packdeck could not open ${deepseekDir} (EACCES)`), cliDeepseekApply.stderr);
      assert.doesNotMatch(cliDeepseekApply.stderr, MISLEADING_CLOSED_WORDS, cliDeepseekApply.stderr);
    });
    engine.scan();

    engine.toggleInstalledSkill({ packId: "installed:agent-deepseek-0", relativePath: "summaries", enabled: false });
    const removeDeepseekAgent = { operations: [{ op: "remove" as const, id: "agent:deepseek" }] };
    const shownRemoveAgent = engine.plugins.check(removeDeepseekAgent).digest;
    closed([deepseekDir], () => {
      let msg = "";
      assert.throws(() => engine.plugins.apply(removeDeepseekAgent, shownRemoveAgent), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${deepseekDir} (EACCES)`), msg);
      assert.doesNotMatch(msg, MISLEADING_CLOSED_WORDS, msg);
    });

    engine.toggleInstalledSkill({ packId: "installed:copilot", relativePath: "issue-triage", enabled: false });
    const removeCopilot = { operations: [{ op: "remove" as const, id: "pack:installed:copilot" }] };
    const shownRemove = engine.plugins.check(removeCopilot).digest;
    const copilotDir = path.join(home, ".copilot");
    closed([copilotDir], () => {
      let msg = "";
      assert.throws(() => engine.plugins.apply(removeCopilot, shownRemove), (e: Error) => { msg = e.message; return true; });
      assert.ok(msg.includes(`Packdeck could not open ${copilotDir} (EACCES)`), msg);
      assert.ok(!msg.includes("lstat"), msg);
    });

    // Missing (not closed) manifest folder keeps its repair-folders refusal.
    fs.rmSync(deepseekDir, { recursive: true });
    assert.throws(() => engine.plugins.apply(switchDeepseek), /DeepSeek Harness: repair its folders before continuing/);
  }

  // Diagnostic metadata must stay out of boundDigest so unrelated sets still apply beside a closed folder, while cross-process checks keep generic wording.
  {
    const { home, homes, engine, snapshot } = agentFolders(t);
    snapshot();
    engine.createProfile("Focus");
    engine.addToProfile("Focus", "installed:claude", "code-review");
    const unrelated = { operations: [{ op: "switch" as const, id: "view:studio", enabled: false }] };
    const shownUnrelated = engine.plugins.check(unrelated).digest;
    const switchFocus = { operations: [{ op: "switch" as const, id: "profile:Focus", enabled: true }] };
    const shownFocus = engine.plugins.check(switchFocus).digest;
    const claudeDir = path.join(home, ".claude");
    closed([claudeDir], () => {
      const applied = engine.plugins.apply(unrelated, shownUnrelated);
      assert.ok(applied.effects.some((line) => line.includes(`Packdeck could not open ${claudeDir} (EACCES)`)));
      const other = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
      assert.throws(() => other.plugins.apply(switchFocus, shownFocus), {
        message: "what this set would do differs from what was shown, so nothing changed; review it again",
      });
    });
  }
});
