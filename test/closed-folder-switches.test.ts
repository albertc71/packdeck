// Intent: a finding while the app was made to show the other agents beside an agent's own folder it cannot open: every
// skill and profile switch, All off and Restore still refused for all of them. They must go on for the other agents, name
// the folder left out and keep Packdeck's record of what it wrote there. VISION.md: "When a file cannot be read or matched
// to Packdeck's record, Packdeck leaves it alone and says so." A later finding: a closed folder of subagents inside an
// agent's own, such as ~/.claude/agents/reviewer, made all of them and packdeck dedupe --fix refuse in the same way.
// A third: with an agent's folder empty, as a drive that drops out leaves it, a switch or Restore dropped the record of
// what was in it, so once the files were back Restore left Packdeck's entries there and reported success. A fourth:
// because Grok Build also reads ~/.cursor/hooks.json as a compatibility hook file, Restore leaves a stashed Cursor hook
// off and names ~/.grok/disabled-hooks (EACCES) while ~/.grok cannot be opened, then puts it back once ~/.grok opens.
// A closed folder also blocked Undo, edits to an active profile, hook and tool server switches and mixed change sets.
// Subagent and slash command switches went through but left the saved profiles unwritten.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, homesFromEnv, withCustomSkillRoots } from "../src/paths.ts";
import { readHistory } from "../src/plugins.ts";
import { loadProfiles, loadState, loadSwitches } from "../src/store.ts";
import { assignmentValue } from "../src/toml-edit.ts";
import { agents, readJson, source, writeJson } from "./agent-commands.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { agentFiles, agentFolders, closed, filesOf, inside, passesThrough } from "./agent-folders.ts";
import { denyEntry, denyRead, readsEverything } from "./deny-read.ts";
import { linearSpec } from "./mcp-translate-fixture.ts";
import { scratchFolder } from "./scratch-folder.ts";

const skip = readsEverything || passesThrough;
const folders = [".claude", ".agents", ".codex", ".grok", ".gemini", ".gemini/config", ".cursor", ".pi", ".pi/agent", ".copilot", ".kimi", ".kimi-code", ".config", ".config/agents", ".config/opencode"];
// Where Packdeck looks for a person's own subagents to compare with those of a profile. Each holds one kept as a folder.
const subagentFolders = [".grok/agents", ".grok/personas", ".claude/agents", ".codex/agents", ".gemini/config/agents", ".cursor/agents", ".copilot/agents", ".kimi/agents", ".kimi-code/agents", ".config/opencode/agents", ".config/opencode/agent", ".pi/agent/agents"];
const subagent = "release-checks";
// The folders not inside another one.
const outer = folders.filter((folder) => !folders.some((other) => folder.startsWith(`${other}/`)));

// Two library packs in a profile each, the first on, with a hook a person said yes to, and something of each kind Packdeck
// takes out of an agent's folder and puts back on Restore. A third pack was switched off. The linked folders are kept in one
// folder of settings, as many people keep theirs, with a link to each. With everywhere, Packdeck took something out of each
// of the other agents' folders too.
function prepared(t: TestContext, linked: string[] = [], everywhere = false) {
  const { home, homes, engine, write, skill, snapshot } = agentFolders(t);
  for (const folder of subagentFolders) write(`${folder}/${subagent}/agent.md`, `---\nname: ${subagent}\ndescription: Runs the checks a release needs, from ${folder}\n---\n\nReport each check that fails.\n`);
  write(".cursor/commands/ship.md", "Run the release checks.\n");
  for (const folder of linked) {
    fs.mkdirSync(path.dirname(path.join(home, "dotfiles", folder)), { recursive: true });
    fs.renameSync(path.join(home, folder), path.join(home, "dotfiles", folder));
    fs.symlinkSync(path.join(home, "dotfiles", folder), path.join(home, folder));
  }
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  for (const folder of ["team/hooks", "team/.claude-plugin"]) fs.mkdirSync(path.join(home, folder));
  fs.writeFileSync(path.join(home, "team/.claude-plugin/plugin.json"), `${JSON.stringify({ name: "team", version: "1.0.0", description: "The team's skills" }, null, 2)}\n`);
  fs.writeFileSync(path.join(home, "team/hooks/hooks.json"), `${JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/changed-files.sh" }] }] } }, null, 2)}\n`);
  fs.writeFileSync(path.join(home, "team/hooks/changed-files.sh"), "#!/bin/sh\ngit diff --name-only main\n", { mode: 0o755 });
  // The same subagent as Claude Code's own, so a profile gives it to Claude Code only while that one is switched off.
  fs.mkdirSync(path.join(home, "team/agents"));
  fs.copyFileSync(path.join(home, ".claude/agents/reviewer.md"), path.join(home, "team/agents/reviewer.md"));
  skill("bugs/skills/triage", "Sorts new bugs by area");
  for (const name of ["glossary", "outline", "summary"]) skill(`writing/skills/${name}`, `Writes the ${name} of a document`);
  const original = filesOf(home);
  for (const [profile, folder] of [["Daily", "team"], ["Release", "bugs"]]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, engine.add(path.join(home, folder)).id);
  }
  const writing = engine.add(path.join(home, "writing")).id;
  snapshot();
  const hooks = engine.parts().filter((part) => part.kind === "hook");
  assert.equal(hooks.length, 1);
  for (const { id, hash } of hooks) engine.allowPart(id, hash!);
  engine.on("Daily");
  engine.toggleHook(snapshot().hooks.find((hook) => hook.command === "npm run format")!.id, false);
  engine.toggleMcpServer(snapshot().mcpServers.find((server) => server.name === "docs")!.id, false);
  engine.toggleAgent(snapshot().subagents.find((agent) => agent.name === "reviewer")!.id, false, "claude");
  engine.toggleInstalledSkill({ packId: "installed:copilot", relativePath: "issue-triage", enabled: false });
  if (everywhere) {
    for (const [root, relativePath] of [["pi", "changelog"], ["kimi", "translate"], ["kimi-code", "benchmarks"], ["config-agents", "onboarding"], ["opencode", "migrations"]]) engine.toggleInstalledSkill({ packId: `installed:${root}`, relativePath, enabled: false });
    engine.toggleAgent(snapshot().subagents.find((agent) => agent.name === "researcher")!.id, false);
  }
  engine.packSwitch(writing, false);
  // The agents each skill of the pack is recorded as off for.
  const recordedOff = () => loadSwitches(homes.packdeck).filter((item) => item.packId === writing && !item.enabled)
    .flatMap((item) => (item.harness ? [item.harness] : ["claude", "codex", "antigravity", "grok"]).map((agent) => `${item.name} ${agent}`)).sort();
  return { home, engine, original, snapshot, writing, recordedOff };
}
type World = ReturnType<typeof prepared>;

// What a switch and Restore say about each closed folder.
const LEFT = {
  switch: "so it changed nothing there and kept its record of what it wrote there. Once you can open that folder, switch again.",
  // Of what asking again would not repeat.
  edit: "so it changed nothing there and kept its record of what it wrote there. Once you can open that folder, your next profile switch brings it up to date.",
  singleSkill: "so it saved the setting, changed nothing there and kept its record of what it wrote there. Once you can open that folder, your next profile switch brings it up to date.",
  grokSetting: "so it saved the setting but changed nothing there. Once you can open that folder, run packdeck dedupe --fix.",
  Restore: "so it restored nothing there and kept its record of what it wrote there; hooks and tool servers there may still run. Once you can open that folder, run Restore again.",
  fix: "so it changed nothing there and kept its record of what it wrote there. Once you can open that folder, run packdeck dedupe --fix again.",
  // Of a folder of subagents, which holds no hook or tool server of its own.
  subagents: "so it restored nothing there and kept its record of what it wrote there. Once you can open that folder, run Restore again.",
};

// A hook's id holds where this computer keeps the program it runs, so it is looked up by its command.
const hookId = (engine: World["engine"], command: string) => createPanelRequests(engine)["packdeck.snapshot"]().hooks.find((hook) => hook.command === command)!.id;
// The tool server, subagents and slash command the agents' own folders hold, as every list names them.
const DOCS = "codex:mcp:docs";
const REVIEWER = "claude:agent:agents/reviewer.md";
const PLANNER = "cursor:agent:agents/planner.md";
const SHIP = "cursor:command:ship.md";

// The packdeck command as a script starts it, with no terminal to ask in.
function packdeck(home: string, ...line: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), ...line], { env: fileOnlyEnv(home), encoding: "utf8" });
  return { status, stdout, stderr: stderr.trim() };
}

// What a person selects in the app beside a skill Packdeck moved out of its folder earlier, as it did with issue-triage.
const selected = { ".copilot": "issue-triage", ".cursor": "refactor" };
const selection = (engine: World["engine"], enabled: boolean, without: string[] = []) => engine.toggleInstalledMany({ enabled, items: Object.entries(selected)
  .filter(([folder]) => !inside(folder, without)).map(([folder, relativePath]) => ({ packId: `installed:${folder.slice(1)}`, relativePath })) }).effects;

// A set that edits one profile and switches another, checked and then applied as the person was shown it.
const mixed = [{ op: "add-member", profile: "profile:Daily", pack: "pack:bugs" }, { op: "switch", id: "profile:Release", enabled: true }];
const applySet = (engine: World["engine"], operations: object[]) => engine.plugins.apply({ operations }, engine.plugins.check({ operations }).digest).effects;
const hookYes = (engine: World["engine"], yes: boolean) => createPanelRequests(engine)["packdeck.parts"]().filter((part) => part.kind === "hook").flatMap(({ id, hash }) => (yes ? engine.allowPart(id, hash!) : engine.denyPart(id)).effects);

// Each switch and edit the app and the command line offer. One of something installed needs the folders it names, and a
// selection can be asked for without the skills in some folders. "moves" is each skill it moves, by the folder that holds
// it, and "open" is what happens before any folder closes.
const switches: Array<{ name: string; needs?: string[]; needsDisabledHooks?: true; moves?: Record<string, string>; again?: true; left?: string; open?: (engine: World["engine"]) => unknown; run: (engine: World["engine"], writing: string, without?: string[]) => string[] }> = [
  { name: "Undo of a set applied before the folder closed", left: LEFT.edit, open: (engine) => applySet(engine, mixed), run: (engine) => engine.plugins.undo().effects },
  { name: "a profile on", run: (engine) => engine.on("Release").effects },
  { name: "a profile off", run: (engine) => engine.off("Daily").effects },
  { name: "a previewed switch", run: (engine) => applySet(engine, [{ op: "switch", id: "profile:Release", enabled: false }, { op: "switch", id: "profile:Daily", enabled: true }]) },
  { name: "a pack added to a profile that is on", left: LEFT.edit, run: (engine) => engine.addToProfile("Daily", "bugs").report!.effects },
  { name: "a pack taken out of a profile that is on", left: LEFT.edit, run: (engine) => engine.removeFromProfile("Daily", "bugs").report!.effects },
  { name: "several packs added to a profile that is on", left: LEFT.edit, run: (engine) => engine.addManyToProfile("Daily", [{ packId: "bugs" }]).report!.effects },
  { name: "a set that edits a profile and switches others", run: (engine) => applySet(engine, [{ op: "remove-member", profile: "profile:Daily", pack: "pack:bugs" }, { op: "switch", id: "profile:Release", enabled: true }]) },
  { name: "Undo of that set", left: LEFT.edit, run: (engine) => engine.plugins.undo().effects },
  { name: "the yes to a pack's hook taken back", left: LEFT.edit, run: (engine) => hookYes(engine, false) },
  { name: "the yes to a pack's hook given again", left: LEFT.edit, run: (engine) => hookYes(engine, true) },
  { name: "an installed hook on", left: LEFT.edit, needs: [".cursor"], needsDisabledHooks: true, run: (engine) => engine.toggleHook(hookId(engine, "npm run format"), true).effects },
  { name: "an installed hook off", left: LEFT.edit, needs: [".cursor"], run: (engine) => engine.toggleHook(hookId(engine, "npm run format"), false).effects },
  { name: "a tool server on", left: LEFT.edit, needs: [".codex"], run: (engine) => engine.toggleMcpServer(DOCS, true).effects },
  { name: "a tool server off", left: LEFT.edit, needs: [".codex"], run: (engine) => engine.toggleMcpServer(DOCS, false).effects },
  { name: "a subagent on", left: LEFT.edit, needs: [".claude/agents"], run: (engine) => engine.toggleAgent(REVIEWER, true).effects },
  { name: "a subagent off", left: LEFT.edit, needs: [".claude/agents"], run: (engine) => engine.toggleAgent(REVIEWER, false).effects },
  { name: "a slash command off", left: LEFT.edit, needs: [".cursor"], run: (engine) => engine.toggleCommand(SHIP, false).effects },
  { name: "a slash command on", left: LEFT.edit, needs: [".cursor"], run: (engine) => engine.toggleCommand(SHIP, true).effects },
  { name: "a library skill off", run: (engine) => engine.skillSwitch("triage", false).effects },
  { name: "a library skill on", again: true, run: (engine) => engine.skillSwitch("glossary", true).effects },
  { name: "a library skill on in the app", again: true, run: (engine, writing) => engine.skillSwitchMany([{ packId: writing, name: "outline", enabled: true }]).effects },
  { name: "a library pack on", again: true, run: (engine, writing) => engine.packSwitch(writing, true).effects },
  { name: "an installed skill off for one agent", needs: [".agents", ".codex"], run: (engine) => engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "house-style", harness: "codex", enabled: false }).effects },
  { name: "an installed skill off by moving it", needs: [".cursor"], moves: { ".cursor": "refactor" }, run: (engine) => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "refactor", harness: "cursor", enabled: false }).effects },
  { name: "selected skills on", again: true, run: (engine, _, without) => selection(engine, true, without) },
  { name: "selected skills off", again: true, moves: selected, run: (engine, _, without) => selection(engine, false, without) },
  { name: "single-skill-switch on", left: LEFT.singleSkill, run: (engine) => engine.setSingleSkillSwitch(true).effects },
  { name: "single-skill-switch off", left: LEFT.singleSkill, run: (engine) => engine.setSingleSkillSwitch(false).effects },
  { name: "grok-dedupe disable-compat", left: LEFT.grokSetting, run: (engine) => engine.setGrokDedupeMode("disable-compat").effects },
  { name: "grok-dedupe smart-omission", left: LEFT.grokSetting, run: (engine) => engine.setGrokDedupeMode("smart-omission").effects },
  { name: "All off", run: (engine) => engine.allProfilesOff().effects },
  { name: "the duplicate fix", left: LEFT.fix, run: (engine) => {
    const { applied, warnings } = engine.dedupe({ fix: true });
    return [...applied!.effects, ...warnings.map(({ message }) => message)];
  } },
];

// Bounded check on the real engine: whichever folders below are closed or emptied after a recorded write, each switch,
// change to a profile, change set, Undo, All off, the duplicate fix and Restore changes every file outside them exactly as
// with every folder open, except for a stashed Cursor hook while Grok Build's disabled hooks cannot be read. Each step
// names the folders and any such refusal, and changes nothing in the folders left out. Once they open, a later switch
// leaves every file as if they had never been closed, and Restore puts each back as it was before Packdeck.
// Two switches have to be asked for again. A library skill switched on stays recorded as
// off for the agents whose own folders were closed, since their settings still hold that, and selected skills kept in a
// closed folder stay as they were. The profile's copy of reviewer starts with Claude Code's own copy switched off.
// Separate tests cover omissions based on recorded copies and the fallback when only one subagent's directory is closed.
type Closed = { shut: string[]; linked?: string[]; hidden?: string[]; deny?: typeof denyRead };

// Leaves the empty folder a drive was mounted on. Putting the files back fails if anything was written there meanwhile.
function dropOut(folder: string): () => void {
  const drive = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-drive-"));
  fs.renameSync(folder, path.join(drive, "files"));
  fs.mkdirSync(folder);
  return () => {
    fs.rmdirSync(folder);
    fs.renameSync(path.join(drive, "files"), folder);
    fs.rmdirSync(drive);
  };
}

const disabledHooksRefusal = (home: string, file: string) =>
  `${home}/.grok/disabled-hooks could not be read (EACCES), so Packdeck cannot check whether editing ${file} would shift a disabled hook`;

function goesOnBeside(t: TestContext, cases: Closed[]): void {
  // The same steps with every folder open, for each choice of switches and selected skills a case leaves out.
  const everyFolderOpen = new Map<string, Array<{ said: string[]; files: Map<string, string> }>>();
  for (const { shut, linked, hidden = linked ? ["dotfiles"] : shut, deny } of cases) {
    const emptied = deny === dropOut;
    const label = `${emptied ? "emptied" : "closed"}: ${shut.join(", ")}${linked ? ` through links to ${hidden.join(", ")}` : ""}`;
    const run = switches.filter(({ needs }) => !needs?.some((folder) => inside(folder, shut)));
    const key = [...run.map(({ name }) => name), ...Object.keys(selected).filter((folder) => inside(folder, shut)), ...linked ?? [], emptied].join();
    const again = run.filter((item) => item.again);
    const steps: Array<(engine: World["engine"], writing: string) => string[]> = [...run.map((item): typeof item.run => (engine, writing) => item.run(engine, writing, shut)), ...again.map((item) => item.run)];
    steps.push((engine) => engine.on("Release").effects, (engine) => engine.restore());
    if (!everyFolderOpen.has(key)) {
      const { home, engine, writing } = prepared(t, linked, emptied);
      for (const { open } of run) open?.(engine);
      everyFolderOpen.set(key, steps.map((step) => ({ said: step(engine, writing).map((line) => line.replaceAll(home, "~")), files: filesOf(home) })));
    }
    const expected = everyFolderOpen.get(key)!;
    const [later, restored] = expected.slice(-2);

    const { home, engine, original, writing, recordedOff } = prepared(t, linked, emptied);
    for (const { open } of run) open?.(engine);
    const at = hidden.map((folder) => path.join(home, folder));
    const kept = () => new Map([...filesOf(home)].filter(([name]) => inside(name, hidden)));
    const lines = (what: string, ofSubagents = what) => shut.map((folder) => emptied
      ? `Packdeck found ~/${folder} empty, ${what.replace("Once you can open that folder", "Once its files are back")} If you emptied it yourself, put any file in it first.`
      : `Packdeck could not open ~/${folder} (EACCES), ${folders.includes(folder) ? what : ofSubagents}`);
    const grokBlocksCursorHook = !emptied && inside(".grok", shut) && !inside(".cursor", shut);
    const before = kept();
    closed(at, () => {
      for (const [index, { name, needsDisabledHooks, moves, left = LEFT.switch, run: step }] of run.entries()) {
        if (needsDisabledHooks && grokBlocksCursorHook) {
          const untouched = filesOf(home, hidden);
          assert.throws(() => step(engine, writing), { message: disabledHooksRefusal(home, `${home}/.cursor/hooks.json`) }, label);
          assert.deepEqual(filesOf(home, hidden), untouched, `${name} refused, ${label}`);
          continue;
        }
        const more = step(engine, writing).map((line) => line.replaceAll(home, "~")).filter((line) => !expected[index].said.includes(line));
        const moved = Object.entries(moves ?? {}).filter(([folder]) => !inside(folder, shut)).map(([, skill]) => skill);
        const [from, them, it] = moved.length > 1 ? ["their folders", "them", "the skill"] : ["its folder", "it", "it"];
        const links = moved.length ? shut.filter((folder) => folders.includes(folder)).map((folder) => `Packdeck moved ${moved.join(", ")} out of ${from} and could not check ~/${folder} for a link to ${them}; such a link leads nowhere until you switch ${it} back on`) : [];
        assert.deepEqual(more.sort(), [...links, ...lines(left)].sort(), `${name} says, ${label}`);
        assert.deepEqual(filesOf(home, hidden), new Map([...expected[index].files].filter(([file]) => !inside(file, hidden))), `${name}, ${label}`);
      }
    }, deny);
    assert.deepEqual(kept(), before, `inside the closed folders after the switches, ${label}`);

    const left = Object.entries({ claude: ".claude", codex: ".codex", antigravity: ".gemini/config", grok: ".grok" }).filter(([, folder]) => inside(folder, shut));
    assert.deepEqual(recordedOff(), ["glossary", "outline", "summary"].flatMap((name) => left.map(([agent]) => `${name} ${agent}`)).sort(), `skills switched on that are still off, ${label}`);
    for (const item of again) item.run(engine, writing);
    assert.deepEqual(recordedOff(), [], `switched on again: ${label}`);
    engine.on("Release");
    assert.deepEqual(filesOf(home), later.files, `a later switch, opened again: ${label}`);

    const cursorHookRefusal = `Packdeck could not restore stashed hook afterFileEdit:*:npm run format in ~/.cursor/hooks.json: ${disabledHooksRefusal("~", "~/.cursor/hooks.json")}`;
    const on = kept();
    closed(at, () => {
      const more = engine.restore().map((line) => line.replaceAll(home, "~")).filter((line) => !restored.said.includes(line));
      assert.deepEqual(more.filter((line) => line.includes("run Restore again.")).sort(), lines(LEFT.Restore, LEFT.subagents).sort(), `Restore names, ${label}`);
      assert.deepEqual(more.filter((line) => !shut.some((folder) => line.includes(folder) && (emptied ? /found \S+ empty/ : /EACCES|cannot be read/).test(line))), [], `Restore gives the reason for what it did not put back, ${label}`);
      assert.deepEqual(more.filter((line) => line === cursorHookRefusal), grokBlocksCursorHook ? [cursorHookRefusal] : [], `Restore Grok disabled-hooks guard on Cursor hook, ${label}`);
      const restoredFiles = new Map([...original].filter(([file]) => !inside(file, hidden)));
      if (grokBlocksCursorHook) restoredFiles.set(".cursor/hooks.json", '{\n  "version": 1,\n  "hooks": {}\n}\n');
      assert.deepEqual(agentFiles(home, hidden), restoredFiles, `Restore, ${label}`);
    }, deny);
    assert.deepEqual(kept(), on, `inside the closed folders after Restore, ${label}`);
    engine.restore();
    assert.deepEqual(agentFiles(home), original, `Restore, opened again: ${label}`);
  }
}

// Each of the fifteen agents' own folders is closed alone, all of them together but for each of the four agents a profile
// is turned on in, and two that are links into one closed folder.
test("whichever agents' own folders cannot be opened, every switch, profile change, change set, Undo and Restore goes on for the other agents, names those folders and keeps the record of what is in them", { skip }, (t) => {
  const cases: Closed[] = [
    ...folders.map((folder) => ({ shut: [folder] })),
    ...[".claude", ".codex", ".grok", ".gemini"].map((open) => ({ shut: outer.filter((folder) => folder !== open) })),
    { shut: [".codex", ".grok"], linked: [".codex", ".grok"] },
  ];
  assert.equal(cases.length, 20);
  goesOnBeside(t, cases);
});

// The same bound with each folder emptied instead, and with the one folder two links lead into. Packdeck has something in
// each of them on record; test/emptied-folders.test.ts has the empty folders it has nothing in.
test("whichever agents' own folders are empty though Packdeck has something in them on record, every switch and Restore goes on for the other agents, names those folders and leaves nothing behind once the files are back", { skip }, (t) => {
  const cases: Closed[] = [
    ...folders.map((folder) => ({ shut: [folder] })),
    ...[".claude", ".codex", ".grok", ".gemini"].map((open) => ({ shut: outer.filter((folder) => folder !== open) })),
    { shut: [".codex", ".grok"], linked: [".codex", ".grok"] },
  ].map((item) => ({ ...item, deny: dropOut }));
  assert.equal(cases.length, 20);
  goesOnBeside(t, cases);
});

// The bound: each of the twelve folders of subagents closed alone, the folder inside each closed alone, all twelve of
// either kind, and the two kinds in turn. Then one case each of a folder that still lists its names, a link to a closed
// folder, a link into one, and a folder beside an agent's own closed one, which alone is named for everything in it.
test("whichever folders of subagents cannot be opened, every switch, profile change, change set, Undo and Restore goes on outside them, names those folders and keeps the record of what is in them", { skip }, (t) => {
  const within = subagentFolders.map((folder) => `${folder}/${subagent}`);
  const link = `.claude/agents/${subagent}`;
  const cases: Closed[] = [
    ...[...subagentFolders, ...within].map((folder) => ({ shut: [folder] })),
    { shut: subagentFolders },
    { shut: within },
    { shut: subagentFolders.map((folder, index) => (index % 2 ? folder : within[index])) },
    { shut: [".claude/agents"], deny: denyEntry },
    { shut: [link], linked: [link], hidden: [`dotfiles/${link}`] },
    { shut: [link], linked: [link] },
    { shut: [".codex", link] },
  ];
  assert.equal(cases.length, 31);
  goesOnBeside(t, cases);
});

// Ask switches a skill off for Codex, and profiles through a change set the person applies. A press beside a closed folder
// writes the profiles that are on too, so it needs the same care as the switches above.
test("a skill switched off and a change set applied from Ask go on beside a closed folder and name it", { skip }, async (t) => {
  const { home, homes, snapshot } = agentFolders(t);
  snapshot();
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false, accountsHome: path.join(home, "accounts") });
  for (const [profile, packId, name] of [["Daily", "installed:agents", "house-style"], ["Release", "installed:codex", "deploy-checks"]]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, packId, name);
  }
  engine.on("Daily");
  const at = path.join(home, ".cursor");
  const open = denyRead(at);
  try {
    const question = { conversation: null, text: "Which of my skills can go?", library: true };
    const request = await engine.converseRequest(question);
    const skill = request.targets.find((target) => target.name === "deploy-checks")!.id;
    const answer = await engine.converseReply({ ...question, sha256: request.sha256, reply: { answer: "You can switch this one off.", suggestions: [{ action: "switch-off", skill }] } });
    const pressed = await engine.converseSuggestion({ conversation: answer.id, message: 1, suggestion: skill, decision: "switch-off" });
    assert.ok(pressed.applied?.effects.includes(`Packdeck could not open ${at} (EACCES), ${LEFT.switch}`), pressed.warning);
    assert.match(fs.readFileSync(path.join(home, ".codex/config.toml"), "utf8"), /deploy-checks[\s\S]*enabled = false/);

    const ask = { conversation: null, text: "Turn Release on" };
    const shown = await engine.changePlanRequest(ask);
    const kept = await engine.changePlanReply({ ...ask, sha256: shown.sha256, reply: JSON.stringify({ answer: "I can turn it on.", changeSet: { operations: [{ op: "switch", id: "profile:Release", enabled: true }] } }) });
    const { digest, note } = await engine.changePlanCheck({ conversation: kept.id, message: 1 });
    assert.match(note!, new RegExp(`Packdeck could not open ${at} \\(EACCES\\), so this changes nothing there`));
    const { applied } = await engine.changePlanDecide({ conversation: kept.id, message: 1, decision: "apply", digest });
    assert.ok(applied?.effects.includes(`Packdeck could not open ${at} (EACCES), ${LEFT.switch}`));
    assert.equal(loadProfiles(homes.packdeck).find((profile) => profile.name === "Release")!.on, true);
  } finally {
    open();
  }
});

// The line on a closed folder ends with "Once you can open that folder, switch again."
test("a skill switched off while one of its agents' folders is closed is off for that agent too once it opens and the switch is asked for again", { skip }, (t) => {
  const { home, engine, snapshot } = agentFolders(t);
  snapshot();
  const off = () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: false });
  const grok = () => fs.readFileSync(path.join(home, ".grok/config.toml"), "utf8");
  closed([path.join(home, ".grok")], off);
  assert.equal(fs.existsSync(path.join(home, ".claude/skills/code-review")), false, "off for Claude Code");
  off();
  assert.match(grok(), /code-review/);
});

// The off never reached the closed agent's settings, so keeping it on record would switch the skill off there later, though
// the last thing the person asked for was on.
test("a library skill switched off and on again while a folder is closed stays on for that agent once it opens", { skip }, (t) => {
  const { home, engine, writing, recordedOff } = prepared(t);
  const off = recordedOff();
  closed([path.join(home, ".claude")], () => engine.packSwitch(writing, false));
  assert.deepEqual(recordedOff(), off, "each off is on record once, however often it is asked for");
  engine.packSwitch(writing, true);
  const settings = () => fs.readFileSync(path.join(home, ".claude/settings.json"), "utf8");
  closed([path.join(home, ".claude")], () => {
    engine.skillSwitch("glossary", false);
    engine.skillSwitch("glossary", true);
    engine.skillSwitchMany([{ packId: writing, name: "outline", enabled: false }]);
    engine.skillSwitchMany([{ packId: writing, name: "outline", enabled: true }]);
  });
  assert.deepEqual(recordedOff(), []);
  engine.on("Release");
  assert.doesNotMatch(settings(), /glossary|outline/);
});

// The app shows a skill as off for an agent, and as switched off by Packdeck, from the switches on record. It lists the
// installed skills again whenever it looks, which it cannot do for those in a closed folder. Switching house-style off for
// every agent also moves its folder.
test("what is still switched off in a closed folder after Restore stays on record as Packdeck's, until Restore reaches it", { skip }, (t) => {
  const { home, engine, writing, recordedOff, snapshot } = prepared(t);
  const agents = {
    claude: { folder: ".claude", off: ["code-review"] },
    codex: { folder: ".codex", off: ["deploy-checks", "house-style"] },
    antigravity: { folder: ".gemini", off: ["screenshots"] },
    grok: { folder: ".grok", off: ["code-review", "house-style"] },
    pi: { folder: ".pi", off: ["changelog", "house-style"] },
  };
  const installed = () => snapshot().installed.flatMap((item) => item.states.filter((state) => state.status !== "on").map((state) => `${item.name} ${state.harness} ${state.status}`)).sort();
  for (const [agent, { folder, off }] of Object.entries(agents)) {
    engine.packSwitch(writing, false);
    for (const [packId, relativePath, harness] of [["claude", "code-review", "claude"], ["claude", "code-review", "grok"], ["codex", "deploy-checks", "codex"], ["gemini", "screenshots", "antigravity"], ["pi", "changelog", "pi"], ["agents", "house-style", "all"]] as const) {
      engine.toggleInstalledSkill({ packId: `installed:${packId}`, relativePath, harness, enabled: false });
    }
    closed([path.join(home, folder)], () => {
      snapshot();
      engine.restore();
    });
    assert.deepEqual(recordedOff(), agent === "pi" ? [] : ["glossary", "outline", "summary"].map((name) => `${name} ${agent}`), folder);
    assert.deepEqual(installed(), off.map((name) => `${name} ${agent} off-packdeck`), folder);
    engine.restore();
    assert.deepEqual([recordedOff(), installed()], [[], []], folder);
  }
});

// Settings kept elsewhere behind a link in the closed folder can still be reached under their own place, so Restore puts
// them back, and nothing may switch the skill off again after that.
test("a skill whose agent's settings Restore still reached beside a closed folder stays on", { skip }, (t) => {
  const { home, engine, snapshot } = prepared(t, [".pi/agent"]);
  const settings = () => fs.readFileSync(path.join(home, "dotfiles/.pi/agent/settings.json"), "utf8");
  fs.writeFileSync(path.join(home, ".pi/agent/settings.json"), '{\n  "theme": "dark"\n}\n');
  engine.toggleInstalledSkill({ packId: "installed:pi", relativePath: "changelog", harness: "pi", enabled: false });
  assert.match(settings(), /changelog/);
  closed([path.join(home, ".pi")], () => engine.restore());
  snapshot();
  engine.on("Release");
  assert.doesNotMatch(settings(), /changelog/);
});

// The same skill is often kept in two agents' folders. The copy in the closed one was found by an earlier scan and cannot
// be read now, so it must not pass for a different skill.
test("a skill with an identical copy in a closed folder is switched by name at once, and refused when every copy is in one", { skip }, (t) => {
  for (const harness of [undefined, "grok"] as const) {
    const { home, engine, skill, snapshot } = agentFolders(t);
    skill(".claude/skills/house-style", "Applies the team's writing style");
    snapshot();
    const at = path.join(home, ".claude");
    closed([at], () => {
      assert.ok(engine.skillSwitch("house-style", false, undefined, { harness }).effects.includes(`Packdeck could not open ${at} (EACCES), ${LEFT.switch}`));
    });
    assert.match(fs.readFileSync(path.join(home, ".grok/config.toml"), "utf8"), /house-style/);
    engine.skillSwitch("house-style", false);
    closed([at, path.join(home, ".agents")], () => {
      assert.throws(() => engine.skillSwitch("house-style", true, undefined, { harness }), /could not open .* \(EACCES\), so it cannot switch the skills in it/);
    });
  }
});

// The app and the command line still offer a skill Packdeck moved out of a folder, so it can be asked for beside others
// once that folder is closed.
test("a skill moved out of a closed folder does not stop the others selected with it, and by name is taken as off and cannot be put back", { skip }, (t) => {
  // With ~/.copilot closed, no agent found here reads issue-triage. Other agents still read ~/.agents.
  for (const [pack, moved, folder] of [["installed:agents", "house-style", ".agents"], ["installed:copilot", "issue-triage", ".copilot"]]) {
    const { home, engine, snapshot } = agentFolders(t);
    snapshot();
    const asked: Record<string, (enabled: boolean) => { effects: string[] }> = {
      "selected in the app": (enabled) => engine.toggleInstalledMany({ items: [{ packId: pack, relativePath: moved }, { packId: "installed:cursor", relativePath: "refactor" }], enabled }),
      "several names": (enabled) => engine.toggleInstalledMany({ names: [moved, "refactor"], enabled }),
    };
    const at = path.join(home, folder);
    const isOn = (skill: string) => fs.existsSync(path.join(home, skill, "SKILL.md"));
    for (const [how, ask] of Object.entries(asked)) {
      const said = `${moved}, ${how}`;
      engine.toggleInstalledSkill({ packId: pack, relativePath: moved, enabled: false });
      closed([at], () => {
        for (const enabled of [false, true]) {
          // Off already, so switching it off is done. Putting it back is not, and a name not switched as asked stops the others.
          const others = how === "several names" && enabled ? () => {
            assert.throws(() => ask(enabled), { message: `${moved} cannot be switched: Packdeck could not open ${at} (EACCES); nothing was switched` }, said);
            assert.equal(isOn(".cursor/skills/refactor"), false, said);
            return engine.toggleInstalledMany({ names: ["refactor"], enabled });
          } : () => ask(enabled);
          assert.ok(others().effects.includes(`Packdeck could not open ${at} (EACCES), ${LEFT.switch}`), said);
          assert.equal(isOn(".cursor/skills/refactor"), enabled, said);
          assert.throws(() => engine.toggleInstalledMany({ names: [moved], harness: "all", enabled }), { message: `Packdeck could not open ${at} (EACCES), so it cannot switch the skills in it` });
        }
      });
      assert.equal(isOn(`${folder}/skills/${moved}`), false, said);
      ask(true);
      assert.equal(isOn(`${folder}/skills/${moved}`), true, said);
    }
  }
});

// Intent: README.md, "It does the same when a name matches no skill it can switch". A moved skill's closed folder is why it
// stays off only for an agent that reads that folder; for any other agent the name matches nothing it loads.
test("a skill moved out of a closed folder and asked for by name for one agent is taken as off only if that agent reads its folder", { skip }, (t) => {
  const { home, engine, skill, snapshot } = agentFolders(t);
  // Claude Code has a copy of house-style that Codex does not read. Codex loads library skills and Copilot does not.
  skill(".claude/skills/house-style", "Applies the team's writing style");
  skill(".agents/skills/glossary", "Explains the project's terms");
  skill("team/skills/glossary", "Explains the project's terms");
  engine.add(path.join(home, "team"));
  snapshot();
  const reached = {
    codex: () => !/deploy-checks/.test(fs.readFileSync(path.join(home, ".codex/config.toml"), "utf8")),
    copilot: () => fs.existsSync(path.join(home, ".copilot/skills/issue-triage/SKILL.md")),
  };
  const others = { codex: "deploy-checks", copilot: "issue-triage" };
  const library = "glossary is a library skill, switched only by itself and without --harness all";
  for (const [folder, moved, harness, refusal] of [
    [".copilot", "issue-triage", "codex", { off: "issue-triage is not loaded by codex", on: "issue-triage is not loaded by codex" }],
    [".agents", "house-style", "codex", { on: "house-style cannot be switched for codex" }],
    [".agents", "glossary", "copilot", { on: "glossary cannot be switched for copilot" }],
    [".agents", "glossary", "codex", { off: library, on: library }],
  ] as Array<[string, string, "codex" | "copilot", { off?: string; on: string }]>) {
    const at = path.join(home, folder);
    const skillInIt = { packId: `installed:${folder.slice(1)}`, relativePath: moved };
    const other = others[harness];
    engine.toggleInstalledSkill({ ...skillInIt, enabled: false });
    for (const which of ["off", "on"] as const) {
      const said = `${moved} and ${other} ${which} for ${harness}`;
      engine.toggleInstalledMany({ names: [other], harness, enabled: which === "off" });
      closed([at], () => {
        const ask = (names: string[]) => engine.toggleInstalledMany({ names, harness, enabled: which === "on" });
        const why = refusal[which];
        if (!why) assert.ok(ask([moved, other]).effects.includes(`Packdeck could not open ${at} (EACCES), ${LEFT.switch}`), said);
        else {
          const message = `${why}${why.includes("cannot be switched") ? ":" : ";"} Packdeck could not open ${at} (EACCES); nothing was switched`;
          assert.throws(() => ask([moved, other]), { message }, said);
          if (why.includes("not loaded")) assert.throws(() => ask([moved]), { message }, `${said}, alone`);
        }
        assert.equal(reached[harness](), why ? which === "off" : which === "on", said);
      });
    }
    engine.toggleInstalledMany({ names: [other], harness, enabled: true });
    engine.toggleInstalledSkill({ ...skillInIt, enabled: true });
  }
});

// Intent: a ruling that packdeck skill on with several names, one of them moved out of a folder that is closed now, switches
// nothing and says why. A person can add a skills folder of their own inside a subagent's folder, so it holds there too.
test("several names switched on beside a closed folder of subagents go on, unless one of them was moved out of it", { skip }, (t) => {
  const { home, homes, skill } = agentFolders(t);
  const at = path.join(home, ".claude/agents", subagent);
  skill(`.claude/agents/${subagent}/skills/audit`, "Checks a release before it goes out");
  const engine = openEngine({ home: homes.packdeck, homes: withCustomSkillRoots(homes, [{ id: "release-team", path: path.join(at, "skills") }]), allowRoots: [home], registerWithCli: false });
  const isOn = (folder: string) => fs.existsSync(path.join(home, folder, "SKILL.md"));
  const elsewhere = [".copilot/skills/issue-triage", ".cursor/skills/refactor"];
  const others = elsewhere.map((folder) => path.basename(folder));
  createPanelRequests(engine)["packdeck.snapshot"]();
  engine.toggleInstalledMany({ names: ["audit", ...others], enabled: false });
  closed([at], () => {
    assert.throws(() => engine.toggleInstalledMany({ names: ["audit", ...others], enabled: true }), { message: `audit cannot be switched: Packdeck could not open ${at} (EACCES); nothing was switched` });
    // Cursor reads refactor and never reads audit, so for it the closed folder is not the reason, nor is audit off already.
    for (const enabled of [true, false]) {
      assert.throws(() => engine.toggleInstalledMany({ names: ["audit", "refactor"], harness: "cursor", enabled }), /^PackdeckError: audit is not loaded by cursor; nothing was switched$/);
    }
    assert.deepEqual(elsewhere.filter(isOn), []);
    assert.ok(engine.toggleInstalledMany({ names: others, enabled: true }).effects.includes(`Packdeck could not open ${at} (EACCES), ${LEFT.switch}`));
    assert.deepEqual(elsewhere.filter(isOn), elsewhere);
  });
  engine.toggleInstalledMany({ names: ["audit"], enabled: true });
  assert.equal(isOn(`.claude/agents/${subagent}/skills/audit`), true);
});

// Asked for alone, a skill that has to stay on is an error. Beside one in a closed folder it is reported, so that both are named.
test("a skill that has to stay on and the closed folder of another asked for with it are both named", { skip }, (t) => {
  const selected = { items: [["installed:agents", "house-style"], ["installed:kimi", "translate"]].map(([packId, relativePath]) => ({ packId, relativePath, harness: "all" as const })) };
  for (const [what, { keepOn, asked }] of Object.entries({
    "a partial copy is where it would move to": { keepOn: (home: string) => { fs.mkdirSync(path.join(home, ".packdeck/disabled/kimi/translate"), { recursive: true }); return () => {}; }, asked: { names: ["house-style", "translate"], harness: "all" as const } },
    // By name, a skill that cannot be read stops the others, so this one is asked for as the app's selection asks.
    "its SKILL.md cannot be read": { keepOn: (home: string) => denyRead(path.join(home, ".kimi/skills/translate/SKILL.md")), asked: selected },
  })) {
    const { home, engine, snapshot } = agentFolders(t);
    snapshot();
    engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "house-style", enabled: false });
    const at = path.join(home, ".agents");
    const undo = keepOn(home);
    try {
      closed([at], () => {
        const said = engine.toggleInstalledMany({ ...asked, enabled: false }).effects.join("\n");
        assert.match(said, /translate/, what);
        assert.ok(said.includes(`could not open ${at} (EACCES)`), what);
      });
    } finally { undo(); }
    assert.equal(fs.existsSync(path.join(home, ".kimi/skills/translate/SKILL.md")), true, what);
  }
});

// A profile is switched on without what it holds in the closed folder, and names each: VISION.md, "Failures are named,
// never guessed."
test("a profile switched on while a folder it holds things from is closed names each of them and the folder, and loads them once it opens", { skip }, (t) => {
  const { home, engine, write, skill, snapshot } = agentFolders(t);
  write(".claude/commands/ship.md", "---\ndescription: Ships a release\n---\n\nRun the release checks.\n");
  skill(".deepseek/skills/summaries", "Summarizes a long discussion");
  engine.plugins.apply({ operations: [{ op: "add", id: "agent:deepseek", manifest: {
    id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session", skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }],
  } }] });
  const { subagents, commands, installed } = snapshot();
  const summaries = installed.find((item) => item.name === "summaries")!;
  const reviewer = subagents.find((item) => item.name === "reviewer")!;
  const ship = commands.find((item) => item.name.includes("ship"))!;
  engine.createProfile("Release");
  engine.addToProfile("Release", "installed:claude", "code-review");
  engine.addToProfile("Release", reviewer.packId, undefined, undefined, { kind: "agent", memberId: reviewer.id });
  engine.addToProfile("Release", ship.packId, undefined, undefined, { kind: "command", memberId: ship.id });
  engine.addToProfile("Release", summaries.packId, "summaries");
  engine.addToProfile("Release", "installed:cursor", "refactor");
  const shut = [".claude", ".deepseek"];
  const loaded = () => [...new Set([...filesOf(home, shut).keys()].filter((name) => name.includes("/pd-release/")).flatMap((name) => /refactor|code-review|reviewer|ship|summaries/.exec(name) ?? []))].sort();

  closed(shut.map((folder) => path.join(home, folder)), () => {
    const said = engine.on("Release").effects.map((line) => line.replaceAll(home, "~"));
    for (const [name, folder] of [["code-review", ".claude"], ["reviewer", ".claude"], ["ship", ".claude"], ["summaries", ".deepseek"]]) {
      const lines = said.filter((line) => line.includes(name));
      assert.ok(lines.length === 1 && lines[0].startsWith("Release: left out the ") && lines[0].includes(`~/${folder}`), `${name}: ${said.join("\n")}`);
    }
    assert.deepEqual(loaded(), ["refactor"]);
  });
  engine.on("Release");
  assert.deepEqual(loaded(), ["code-review", "refactor", "reviewer", "ship", "summaries"]);
});

// Nothing is left to go on with, so these refuse, as they do for an agent that is not on this computer. A selection made in
// the app says so in its result, because the app switches the library skills selected with it next.
test("a switch asked for only in a closed folder, or only for its agent, names the folder and changes nothing", { skip }, (t) => {
  const { home, engine } = prepared(t);
  const at = path.join(home, ".claude");
  const before = filesOf(home);
  closed([at], () => {
    assert.throws(() => engine.skillSwitch("code-review", false), { message: `Packdeck could not open ${at} (EACCES), so it cannot switch the skills in it` });
    for (const [name, ask] of Object.entries({
      "a skill in it": () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: false }),
      "skills in it, several at once": () => engine.toggleInstalledMany({ names: ["code-review"], pack: "installed:claude", enabled: false }),
      "skills in it by name, several at once": () => engine.toggleInstalledMany({ names: ["code-review"], enabled: false }),
      "another skill for its agent by name": () => engine.skillSwitch("house-style", false, undefined, { harness: "claude" }),
      "another skill for its agent": () => engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "house-style", harness: "claude", enabled: false }),
    })) assert.throws(ask, (error: Error) => error.message.includes(`could not open ${at} (EACCES)`), name);
    const { effects } = engine.toggleInstalledMany({ items: [{ packId: "installed:claude", relativePath: "code-review", harness: "all" }], enabled: false });
    assert.deepEqual(effects, [`Packdeck could not open ${at} (EACCES), ${LEFT.switch}`]);
  });
  assert.deepEqual(filesOf(home), before);
});

// PACKDECK_CLAUDE_SKILLS keeps the skills outside ~/.claude, so they can be read while the settings that decide them cannot.
test("an agent whose skills are kept outside its closed folder is left out too", { skip }, (t) => {
  const home = scratchFolder(t, "packdeck-skills-elsewhere-");
  for (const [folder, name] of [["shared", "standup"], [".pi/agent/skills", "changelog"]]) {
    fs.mkdirSync(path.join(home, folder, name), { recursive: true });
    fs.writeFileSync(path.join(home, folder, name, "SKILL.md"), `---\nname: ${name}\ndescription: Writes the ${name} notes\n---\n\nRead the project's instructions first.\n`);
  }
  const at = path.join(home, ".claude");
  fs.mkdirSync(at);
  fs.writeFileSync(path.join(at, "settings.json"), "{}\n");
  const homes = homesFromEnv({ PACKDECK_CLAUDE_SKILLS: path.join(home, "shared") }, home);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  createPanelRequests(engine)["packdeck.snapshot"]();
  engine.createProfile("Release");
  engine.addToProfile("Release", "installed:pi", "changelog");
  closed([at], () => {
    assert.deepEqual(engine.on("Release").effects.filter((line) => line.includes(at)), [`Packdeck could not open ${at} (EACCES), ${LEFT.switch}`]);
    assert.throws(() => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "standup", enabled: false }), (error: Error) => error.message.includes(`could not open ${at} (EACCES)`));
  });
});

// Only a folder found closed before the switch began is left out. Taking one that closes later for empty could drop
// Packdeck's record of what it wrote there. VISION.md asks that a failed switch is undone.
test("beside a folder that was already closed, a switch refuses and is undone when another agent's folder closes after it began", { skip }, (t) => {
  let onWrite = (_file: string) => {};
  const { home, engine, snapshot } = agentFolders(t, { beforeWrite: (file) => onWrite(file) });
  snapshot();
  for (const [profile, pack, name] of [["Daily", "installed:cursor", "refactor"], ["Release", "installed:kimi", "translate"]]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, pack, name);
  }
  engine.on("Daily");
  const before = filesOf(home);
  // Claude Code's settings are written before Codex's, and nothing is written for the Grok Build desktop app.
  for (const [folder, writing] of [[".codex", ".codex"], [".cursor", ".claude"]].map((names) => names.map((name) => path.join(home, name)))) {
    let reopen: (() => void) | undefined;
    onWrite = (file) => { if (inside(file, [writing])) reopen ??= denyRead(folder); };
    closed([path.join(home, ".pi")], () => {
      try {
        assert.throws(() => engine.on("Release"), (error: Error) => error.message.includes(folder), folder);
      } finally {
        reopen?.();
      }
    });
    assert.ok(reopen, `${folder} closed during the switch`);
    onWrite = () => {};
    assert.deepEqual(filesOf(home), before, folder);
    assert.deepEqual(snapshot().profiles.map((profile) => [profile.name, profile.on]), [["Daily", true], ["Release", false]]);
  }
});

// The folders are looked at once before a switch and once by its comparison, which reads the list between the two.
test("a switch refuses and changes nothing when a folder of subagents closes after it began", { skip }, (t) => {
  const { home, engine } = prepared(t);
  const folder = path.join(home, ".claude/agents", subagent);
  const before = filesOf(home);
  const list = fs.readdirSync;
  let listed = 0;
  let reopen: (() => void) | undefined;
  const lists = t.mock.method(fs, "readdirSync", ((at: string, options: never) => {
    if (at === path.dirname(folder) && ++listed === 2) reopen = denyRead(folder);
    return list(at, options);
  }) as never);
  try {
    assert.throws(() => engine.on("Release"), (error: Error) => error.message.includes(folder));
  } finally {
    lists.mock.restore();
    reopen?.();
  }
  assert.deepEqual(filesOf(home), before);
});

// The line on a closed folder says to run the duplicate fix again once it opens. Until then nothing says the agent loads
// the person's own copy, which it could not open either.
test("a profile gives an agent its own copy of a subagent while the folder of the person's same one is closed, and leaves it out again once that opens", { skip }, (t) => {
  const { home, engine, write, snapshot } = agentFolders(t);
  const text = `---\nname: ${subagent}\ndescription: Runs the checks a release needs\n---\n\nReport each check that fails.\n`;
  write(`.claude/agents/${subagent}/agent.md`, text);
  write(`team/agents/${subagent}.md`, text);
  write("team/.claude-plugin/plugin.json", `${JSON.stringify({ name: "team", version: "1.0.0", description: "The team's subagents" }, null, 2)}\n`);
  snapshot();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", engine.add(path.join(home, "team")).id);
  engine.on("Daily");
  const open = filesOf(home);
  // Claude Code loads every subagent in the plugin's folder when the plugin lists none itself.
  const plugin = path.join(home, ".packdeck/generated/marketplace/plugins/pd-daily");
  const given = () => (readJson(path.join(plugin, ".claude-plugin/plugin.json")) as { agents?: string[] }).agents ?? fs.readdirSync(path.join(plugin, "agents"));
  assert.deepEqual(given(), []);
  closed([path.join(home, ".claude/agents", subagent)], () => { engine.dedupe({ fix: true }); });
  assert.deepEqual(given(), [`${subagent}.md`]);
  engine.dedupe({ fix: true });
  assert.deepEqual(filesOf(home), open);
});

// The writer can still omit a skill Codex was recorded as loading from ~/.agents/skills. The report skips Codex
// until its own folder opens and Packdeck can check its settings again.
test("beside an agent's closed folder, the duplicate fix reports no duplicate for that agent, and leaves out its copy of a skill it already has once the folder opens", { skip }, (t) => {
  const { home, engine, skill, snapshot } = agentFolders(t);
  skill("team/skills/house-style", "Applies the team's writing style");
  snapshot();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", engine.add(path.join(home, "team")).id);
  engine.on("Daily");
  const open = filesOf(home);
  closed([path.join(home, ".codex")], () => { assert.deepEqual(engine.dedupe({ fix: true }).activeDuplicates, []); });
  engine.dedupe({ fix: true });
  assert.deepEqual(filesOf(home), open);
});

// The fix is done and has let go of its lock by then, so nothing in its answer would name the folder.
test("the duplicate fix refuses to report on what is left when a folder of subagents closes after it", { skip }, (t) => {
  const { home, engine } = prepared(t);
  const folder = path.join(home, ".claude/agents", subagent);
  const move = fs.renameSync;
  let reopen: (() => void) | undefined;
  const moves = t.mock.method(fs, "renameSync", ((from: string, to: string) => {
    move(from, to);
    if (from === path.join(home, ".packdeck/.write-lock")) reopen ??= denyRead(folder);
  }) as never);
  try {
    assert.throws(() => engine.dedupe({ fix: true }), (error: Error) => error.message.includes(folder));
    assert.ok(reopen, "the folder closed after the fix");
  } finally {
    moves.mock.restore();
    reopen?.();
  }
});

// A switch must not mistake an ignored folder, a file link or a link loop for a closed folder of subagents.
test("a switch names no closed folder of subagents for what it never looks in", { skip }, (t) => {
  const { home, engine, write, snapshot } = agentFolders(t);
  write(".claude/agents/.git/HEAD", "ref: refs/heads/main\n");
  write("notes/planner.md", "---\nname: planner\ndescription: Plans a change before it is written\n---\n\nList the files it touches.\n");
  fs.symlinkSync(path.join(home, "notes/planner.md"), path.join(home, ".claude/agents/planner.md"));
  fs.symlinkSync("again", path.join(home, ".claude/agents/again"));
  snapshot();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:cursor", "refactor");
  const loop = path.join(home, ".codex/agents");
  fs.symlinkSync("agents", loop);
  closed([path.join(home, ".claude/agents/.git"), path.join(home, "notes")], () => {
    assert.deepEqual(engine.on("Daily").effects.filter((line) => line.startsWith("Packdeck could not open")), []);
    const warnings = engine.dedupe({ fix: true }).warnings.filter((warning) => warning.path === loop);
    assert.deepEqual(warnings.map((warning) => warning.code), ["unreadable-path"]);
    assert.match(warnings[0].message, /ELOOP/);
  });
});

// Two library packs in a profile each, both off, and every file before Packdeck writes one. Restore gives the list in
// Grok Build's settings back byte for byte only while the record keeps its entries in the order Packdeck wrote them.
function profilesOff(t: TestContext) {
  const { home, engine, write, skill, snapshot } = agentFolders(t);
  write(".grok/config.toml", "[plugins]\nenabled = [\n  'notes' # used every day\n]\n");
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  skill("bugs/skills/triage", "Sorts new bugs by area");
  for (const [profile, pack] of [["Daily", "team"], ["Release", "bugs"]]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, engine.add(path.join(home, pack)).id);
  }
  snapshot();
  return { home, engine, original: filesOf(home) };
}
// Packdeck's record of what it wrote in a folder: settings, plugin folders and the agents' homes in it. "undoHeld" is what
// Undo itself marks an entry with.
function recordOf(home: string, folder: string) {
  const at = path.join(fs.realpathSync(home), folder);
  const { files, grokPlugins, antigravityCopies, agentHomes } = loadState(path.join(home, ".packdeck"));
  const within = <T,>(kept: Record<string, T> = {}) => Object.fromEntries(Object.entries(kept).filter(([place]) => inside(place, [at])));
  return {
    settings: Object.values(within(files)).map((book) => ({ ...book, entries: book.entries.map(({ undoHeld: _, ...entry }) => entry) })),
    plugins: within({ ...grokPlugins, ...antigravityCopies }),
    homes: Object.values(agentHomes ?? {}).flat().filter((place) => inside(place, [at])),
  };
}
const dailyOn = [{ op: "switch", id: "profile:Daily", enabled: true }];
// The folder of each agent a profile is turned on in.
const profileFolders = [".claude", ".codex", ".gemini", ".grok"];

// README.md: while a folder is left out, a plugin goes by the last switch that could read it. Undo lost that record
// for the first set, or brought back a copy since removed or switched off in settings outside the copy's own folder.
test("Undo keeps the last readable copies and settings for the next profile switch beside a closed or emptied folder", { skip }, (t) => {
  for (const deny of [denyRead, dropOut]) for (const first of [true, false]) {
    const { home, engine, skill, write } = agentFolders(t);
    skill("team/skills/sprint-notes", "Writes the notes of a sprint");
    const own = ".codex/skills/deploy-checks";
    const shared = ".agents/skills/house-style";
    for (const folder of [own, shared]) write(`team/skills/${path.basename(folder)}/SKILL.md`, fs.readFileSync(path.join(home, folder, "SKILL.md"), "utf8"));
    engine.createProfile("Daily");
    engine.addToProfile("Daily", engine.add(path.join(home, "team")).id);
    const plugin = path.join(home, ".packdeck/generated/marketplace/plugins/pd-daily");
    const given = () => [own, shared].map((folder) => ["skills", "codex-skills"].filter((dir) => fs.existsSync(path.join(plugin, dir, path.basename(folder), "SKILL.md"))).length);
    if (!first) {
      engine.off("Daily");
      assert.deepEqual(given(), [0, 0]);
      fs.rmSync(path.join(home, own), { recursive: true });
      fs.appendFileSync(path.join(home, ".codex/config.toml"), `\n[[skills.config]]\npath = ${JSON.stringify(path.join(home, shared, "SKILL.md"))}\nenabled = false\n`);
    }
    applySet(engine, dailyOn);
    const expected = first ? [0, 0] : [1, 1];
    assert.deepEqual(given(), expected, "with Codex's folder open");
    closed([path.join(home, ".codex")], () => {
      engine.plugins.undo();
      engine.on("Daily");
      assert.ok(fs.existsSync(path.join(plugin, "skills/sprint-notes/SKILL.md")));
      assert.deepEqual(given(), expected, `after Undo with Codex's folder ${deny === dropOut ? "emptied" : "closed"}`);
    }, deny);
  }
});

// What Packdeck wrote in a folder is on record only since the set Undo takes back, and the record Undo puts back is older.
// Each folder is closed in turn, before any other change.
test("Undo of the sets that first wrote in a folder closed since keeps what they wrote there on record, so Restore still takes it out", { skip }, (t) => {
  for (const folder of profileFolders) {
    const { home, engine, original } = profilesOff(t);
    applySet(engine, dailyOn);
    applySet(engine, mixed);
    const inFolder = () => new Map([...filesOf(home)].filter(([name]) => inside(name, [folder])));
    const [written, onRecord] = [inFolder(), recordOf(home, folder)];
    assert.notDeepEqual(written, new Map([...original].filter(([name]) => inside(name, [folder]))), folder);
    closed([path.join(home, folder)], () => {
      for (const set of ["the newest set", "the set before"]) {
        const { effects } = engine.plugins.undo();
        assert.equal(effects.filter((line) => line === `Packdeck could not open ${path.join(home, folder)} (EACCES), ${LEFT.edit}`).length, 1, `${set}, ${folder}`);
      }
      assert.deepEqual(filesOf(home, [folder]), new Map([...original].filter(([name]) => !inside(name, [folder]))), folder);
      assert.deepEqual(loadProfiles(path.join(home, ".packdeck")).map(({ name, on, members }) => [name, on, members.length]), [["Daily", false, 1], ["Release", false, 1]]);
    });
    assert.deepEqual([inFolder(), recordOf(home, folder)], [written, onRecord], folder);
    engine.restore();
    assert.deepEqual(agentFiles(home), original, folder);
  }
});

// Intent: a review's finding. The newer set was undone while the folder was closed, so what it wrote there stayed. Undo of
// the older set, with the folder open again, then dropped that from the record. When the folder was closed for the older
// set too, that set wrote nothing there and says nothing of it.
test("what a set wrote in a folder closed for its Undo stays on record through Undo of an older set once the folder opens, so Restore takes it out", { skip }, (t) => {
  for (const folder of profileFolders) {
    for (const shutBefore of [false, true]) {
      const { home, engine, original } = profilesOff(t);
      const at = [path.join(home, folder)];
      const which = `${folder}, the older set applied with it ${shutBefore ? "closed" : "open"}`;
      closed(shutBefore ? at : [], () => applySet(engine, dailyOn));
      applySet(engine, mixed);
      const onRecord = recordOf(home, folder);
      closed(at, () => engine.plugins.undo());
      engine.plugins.undo();
      assert.deepEqual(filesOf(home, [folder]), new Map([...original].filter(([name]) => !inside(name, [folder]))), which);
      // Once Grok Build's home is moved, the record alone says where its plugin folders were left.
      if (shutBefore && folder === ".grok") assert.deepEqual(recordOf(home, folder), onRecord);
      engine.restore();
      assert.deepEqual(agentFiles(home), original, which);
    }
  }
});

// Intent: the request for all of this asks that Packdeck keeps its record of what it wrote in a closed folder. Undo leaves
// out a folder it found closed even once that opens. Looked at then, a home with no plugin installed in it and a plugin
// folder a person changed since would both drop out of the record.
test("what Packdeck wrote in a closed folder stays on record when the folder opens while Undo runs", { skip }, (t) => {
  for (const folder of profileFolders) {
    const { home, engine } = profilesOff(t);
    applySet(engine, mixed);
    const at = path.join(home, folder);
    const onRecord = recordOf(home, folder);
    assert.equal(onRecord.homes.length, 1, folder);
    for (const plugin of Object.keys(onRecord.plugins)) fs.appendFileSync(path.join(plugin, "plugin.json"), "\n");
    const saved = path.join(fs.realpathSync(home), ".packdeck/plugin-history");
    const read = fs.readFileSync;
    const open = denyRead(at);
    let opened = false;
    const reads = t.mock.method(fs, "readFileSync", ((file: string, options: never) => {
      if (!opened && String(file).startsWith(`${saved}${path.sep}`)) { opened = true; open(); }
      return read(file, options);
    }) as never);
    try {
      assert.ok(engine.plugins.undo().effects.includes(`Packdeck could not open ${at} (EACCES), ${LEFT.edit}`), folder);
    } finally {
      reads.mock.restore();
      if (!opened) open();
    }
    assert.ok(opened, `${folder} opened during Undo`);
    assert.deepEqual(recordOf(home, folder), onRecord, folder);
  }
});

// Nothing later moves a skill back out of the folder, as the next profile switch does with an agent's settings.
// docs/plugins.md: "Undo is all or nothing."
test("Undo of a set that put a skill back into a folder closed since refuses, names the folder and changes nothing until it opens", { skip }, (t) => {
  const { home, engine } = prepared(t);
  const at = path.join(home, ".copilot");
  const skill = path.join(at, "skills/issue-triage");
  const operations = [{ op: "remove", id: "pack:installed:copilot" }, { op: "switch", id: "profile:Release", enabled: true }];
  closed([at], () => {
    const { ok, refusals } = engine.plugins.check({ operations });
    assert.ok(!ok && refusals.some(({ text }) => text.includes(at)), "a set that has to write in the folder is refused before anything changes");
  });
  applySet(engine, operations);
  assert.ok(fs.existsSync(skill));
  const before = filesOf(home);
  closed([at], () => {
    assert.throws(() => engine.plugins.undo(), (error: Error) => error.message.includes(`Packdeck could not open ${at} (EACCES), and this set changed ${skill}`));
  });
  assert.deepEqual(filesOf(home), before);
  engine.plugins.undo();
  assert.ok(!fs.existsSync(skill));
});

// History holds only a settings file's bytes, not its access rules, so Undo still refuses a settings file recorded as
// absent after the set even when its agent folder is emptied or closed, including legacy History without settingsFile.
test("Undo refuses a settings file recorded as absent after the set even while its agent folder is emptied or closed", { skip }, (t) => {
  for (const mode of ["emptied", "closed"] as const) for (const legacy of [false, true]) {
    const { home, engine } = profilesOff(t);
    applySet(engine, dailyOn);
    const setId = engine.plugins.history().sets[0].id;
    const claude = path.join(fs.realpathSync(home), ".claude");
    const settings = path.join(claude, "settings.json");
    const historyPath = path.join(home, ".packdeck", "plugin-history.json");
    const history = JSON.parse(fs.readFileSync(historyPath, "utf8")) as {
      sets: Array<{ targets: Array<{ path: string; after?: string; settingsFile?: boolean }> }>;
    };
    const label = `${mode}, legacy=${legacy}`;
    const target = history.sets[0].targets.find((item) => path.resolve(item.path) === path.resolve(settings));
    assert.ok(target, label);
    target.after = "-";
    if (legacy) delete target.settingsFile;
    const damaged = JSON.stringify(history, null, 2) + "\n";
    fs.writeFileSync(historyPath, damaged);
    const hidden = mode === "closed" ? [".claude"] : [];
    const check = () => {
      const before = filesOf(home, hidden);
      assert.throws(() => engine.plugins.undo(setId), /cannot preserve access rules for missing settings file/, label);
      assert.equal(fs.readFileSync(historyPath, "utf8"), damaged, label);
      assert.deepEqual(filesOf(home, hidden), before, label);
    };
    if (mode === "emptied") {
      for (const entry of fs.readdirSync(claude)) fs.rmSync(path.join(claude, entry), { recursive: true });
      check();
      assert.equal(fs.existsSync(settings), false, label);
    } else {
      closed([claude], check);
    }
  }
});

test("the check of a set that edits a profile and switches another names the closed folder before Apply", { skip }, (t) => {
  const { home, engine } = prepared(t);
  const at = path.join(home, ".claude");
  closed([at], () => {
    const { ok, note } = engine.plugins.check({ operations: mixed });
    assert.ok(ok && note!.split("\n").includes(`Packdeck could not open ${at} (EACCES), so this changes nothing there and keeps its record of what it wrote there. Once you can open that folder, switch again.`), note);
  });
});

// Nothing is left to go on with when all that is asked for is in the closed folder. The Grok Build terminal also
// loads the hooks and subagents in ~/.cursor, but its own folder decides which.
test("a hook, tool server, subagent or slash command kept in a closed folder is refused with the folder's name, and does not stop the others selected with it", { skip }, (t) => {
  const { home, engine, write, snapshot } = agentFolders(t);
  const [deploy, triager] = ["claude:command:deploy.md", "copilot:agent:agents/triager.md"];
  write(".copilot/agents/triager.md", "---\nname: triager\ndescription: Sorts new issues\n---\n\nLabel each issue.\n");
  write(".claude/commands/deploy.md", "Deploy the branch that is checked out.\n");
  write(".cursor/commands/ship.md", "Run the release checks.\n");
  write(".codex/hooks.json", JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "npm run audit" }] }] } }));
  snapshot();
  const [lint, format, audit] = ["npm run lint", "npm run format", "npm run audit"].map((command) => hookId(engine, command));
  const refused = (folder: string, what: string) => ({ message: `Packdeck could not open ${path.join(home, folder)} (EACCES), so it cannot switch ${what}` });
  const named = (folder: string) => `Packdeck could not open ${path.join(home, folder)} (EACCES), ${LEFT.switch}`;
  const before = filesOf(home);
  closed([path.join(home, ".claude")], () => {
    assert.throws(() => engine.toggleHook(lint, false), refused(".claude", "the hooks in it"));
    assert.throws(() => engine.toggleHooksMany([{ id: lint, enabled: false }]), refused(".claude", "the hooks in it"));
    assert.throws(() => engine.toggleAgent(REVIEWER, false), refused(".claude", "the subagents in it"));
    assert.throws(() => engine.toggleAgentsMany([{ id: REVIEWER, enabled: false }]), refused(".claude", "the subagents in it"));
    assert.throws(() => engine.toggleCommand(deploy, false), refused(".claude", "the slash commands in it"));
  });
  closed([path.join(home, ".claude/agents")], () => assert.throws(() => engine.toggleAgent(REVIEWER, false), refused(".claude/agents", "the subagents in it")));
  closed([path.join(home, ".codex")], () => assert.throws(() => engine.toggleMcpServer(DOCS, false), refused(".codex", "the MCP servers in it")));
  closed([path.join(home, ".grok")], () => {
    assert.throws(() => engine.toggleHook(format, false, "grok"), refused(".grok", "hooks for Grok Build terminal"));
    assert.throws(() => engine.toggleHooksMany([{ id: format, enabled: false, harness: "grok" }]), refused(".grok", "hooks for Grok Build terminal"));
    assert.throws(() => engine.toggleAgent(PLANNER, false, "grok"), refused(".grok", "subagents for Grok Build terminal"));
    assert.throws(() => engine.toggleAgentsMany([{ id: PLANNER, enabled: false, harness: "grok" }]), refused(".grok", "subagents for Grok Build terminal"));
    // It never loads a subagent of Copilot CLI, so its closed folder is not the reason.
    assert.throws(() => engine.toggleAgent(triager, false, "grok"), { message: `agent ${triager} does not apply to harness grok` });
  });
  assert.deepEqual(filesOf(home), before);

  closed([path.join(home, ".claude")], () => {
    assert.ok(engine.toggleHooksMany([{ id: lint, enabled: false }, { id: format, enabled: false }]).effects.includes(named(".claude")));
    assert.ok(engine.toggleAgentsMany([{ id: REVIEWER, enabled: false }, { id: PLANNER, enabled: false }]).effects.includes(named(".claude")));
    const { effects, errors } = engine.toggleCommandsMany([{ id: deploy, enabled: false }, { id: SHIP, enabled: false }]);
    assert.ok(effects.includes(named(".claude")));
    assert.deepEqual(errors, [{ id: deploy, error: refused(".claude", "the slash commands in it").message }]);
  });
  closed([path.join(home, ".claude/agents")], () => {
    assert.ok(engine.toggleAgentsMany([{ id: REVIEWER, enabled: false }, { id: PLANNER, enabled: true }, { id: PLANNER, enabled: false }]).effects.includes(named(".claude/agents")));
  });
  closed([path.join(home, ".grok")], () => {
    // Grok can also read Cursor's hooks. Only the independent Codex hook can be switched safely here.
    assert.throws(() => engine.toggleHooksMany([{ id: lint, enabled: true, harness: "grok" }, { id: format, enabled: true }]),
      { message: disabledHooksRefusal(home, `${home}/.cursor/hooks.json`) });
    for (const enabled of [false, true]) {
      const result = engine.toggleHooksMany([{ id: lint, enabled: true, harness: "grok" }, { id: audit, enabled }]);
      assert.ok(result.effects.includes(named(".grok")));
      assert.equal(fs.readFileSync(path.join(home, ".codex/hooks.json"), "utf8").includes("npm run audit"), enabled);
    }
    assert.ok(engine.toggleAgentsMany([{ id: REVIEWER, enabled: false, harness: "grok" }, { id: PLANNER, enabled: true }, { id: PLANNER, enabled: false }]).effects.includes(named(".grok")));
  });
  closed([path.join(home, ".codex")], () => {
    const { effects, errors } = engine.toggleMcpServersMany([{ id: DOCS, enabled: false }, { id: "claude-json:mcp:tracker", enabled: false }]);
    assert.ok(effects.includes(named(".codex")));
    assert.deepEqual(errors, [{ id: DOCS, error: refused(".codex", "the MCP servers in it").message }]);
  });
  const changed = [...filesOf(home)].filter(([file, text]) => before.get(file) !== text).map(([file]) => file);
  const gone = [...before.keys()].filter((file) => !fs.existsSync(path.join(home, file)));
  assert.deepEqual([changed.sort(), gone.sort()], [[".claude.json", ".cursor/hooks.json"], [".cursor/agents/planner.md", ".cursor/commands/ship.md"]]);
});

// A command a profile holds is published from where Packdeck moved it, so its switch can write the saved profiles too.
test("a slash command a profile holds is switched beside another agent's closed folder as with every folder open, and names the folder", { skip }, (t) => {
  const release = "claude:command:release.md";
  const steps = (shut?: string) => {
    const { home, engine, write, snapshot } = agentFolders(t);
    write(".claude/commands/release.md", "---\ndescription: Runs the release checks\n---\n\nRun the release checks and report each one that fails.\n");
    snapshot();
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "", undefined, undefined, { kind: "command", memberId: release });
    engine.on("Daily");
    const seen: Array<{ said: string[]; files: Map<string, string> }> = [];
    const switched = () => {
      for (const enabled of [false, true]) {
        const said = engine.toggleCommand(release, enabled).effects.map((line) => line.replaceAll(home, "~"));
        assert.equal(fs.existsSync(path.join(home, ".claude/commands/release.md")), enabled);
        seen.push({ said, files: filesOf(home, shut ? [shut] : []) });
      }
    };
    if (shut) closed([path.join(home, shut)], switched);
    else switched();
    return seen;
  };
  const open = steps();
  for (const shut of [".codex", ".cursor/agents"]) {
    const expected = open.map(({ said, files }) => ({
      said: [...said, `Packdeck could not open ~/${shut} (EACCES), ${LEFT.edit}`],
      files: new Map([...files].filter(([file]) => !inside(file, [shut]))),
    }));
    assert.deepEqual(steps(shut), expected, `closed: ${shut}`);
  }
});

// The command first asks where the server comes from, before the switch that leaves the folder out.
test("packdeck mcp off switches a tool server beside a closed folder and names the folder", { skip }, (t) => {
  const { home } = agentFolders(t);
  const at = path.join(home, ".claude");
  closed([at], () => {
    const { status, stdout, stderr } = packdeck(home, "mcp", "off", DOCS);
    assert.equal(status, 0, stderr);
    assert.ok((JSON.parse(stdout) as { effects: string[] }).effects.includes(`Packdeck could not open ${at} (EACCES), ${LEFT.edit}`), stdout);
  });
  assert.match(fs.readFileSync(path.join(home, ".codex/config.toml"), "utf8"), /\[mcp_servers\.docs\][^[]*enabled = false/);
});

// The yes itself is a person's, given in a terminal, so what a script is told shows how far the command came.
test("packdeck parts allow finds a pack's hook beside a closed folder and asks for the yes in a terminal", { skip }, (t) => {
  const { home } = prepared(t);
  const parts = JSON.parse(packdeck(home, "parts").stdout) as Array<{ id?: string; kind: string }>;
  const id = parts.find((part) => part.kind === "hook")!.id!;
  closed([path.join(home, ".claude")], () => {
    assert.deepEqual(packdeck(home, "parts", "allow", id), { status: 4, stdout: "", stderr: "parts allow asks you in a terminal; run it yourself, not from a script or an agent" });
  });
});

// README.md: --harness never changes a hook for an unnamed agent. Grok Build was missing from the list of readers
// precisely when Packdeck could not tell whether it also read the hook.
test("packdeck hooks with --harness refuses a change Grok Build may also read while its folder is closed or emptied", { skip }, (t) => {
  for (const deny of [denyRead, dropOut]) {
    const { home, engine } = profilesOff(t);
    engine.on("Daily");
    const at = path.join(home, ".grok");
    fs.writeFileSync(path.join(home, ".cursor/hooks.json"), JSON.stringify({ version: 1, hooks: { preToolUse: [{ command: "npm run format" }] } }));
    fs.mkdirSync(path.join(home, ".cursor/hooks"));
    fs.writeFileSync(path.join(home, ".cursor/hooks/audit.sh"), "#!/bin/sh\ngit diff --check\n");
    const hooks = JSON.parse(packdeck(home, "hooks", "list", "--json").stdout) as Array<{ id: string; command?: string; sourceFile: string }>;
    const hookFor = (command: string) => hooks.find((hook) => hook.command === command)!;
    const groups = { claude: [hookFor("npm run lint")], cursor: [hookFor("npm run format"), hookFor(path.join(home, ".cursor/hooks/audit.sh"))] };
    const why = deny === denyRead ? `Packdeck could not open ${at} (EACCES)` : `Packdeck found ${at} empty`;
    for (const [harness, items] of Object.entries(groups)) {
      const ids = items.map((item) => item.id);
      for (const action of ["off", "on"]) {
        closed([at], () => {
          const before = filesOf(home, [".grok"]);
          const named = (what: string) => packdeck(home, "hooks", what, ...ids, "--harness", harness);
          const refusal = named(action);
          assert.equal(refusal.status, 4, refusal.stderr);
          assert.equal(
            refusal.stderr,
            `${items.map((item) => `hook ${item.id} comes from ${item.sourceFile}, which Grok Build terminal may also read (${why}), so it cannot be switched for ${harness} alone`).join("; ")}; ${items.length > 1 ? "nothing was switched" : "nothing was changed"}`,
          );
          assert.deepEqual(filesOf(home, [".grok"]), before);
          const noop = named(action === "on" ? "off" : "on");
          assert.equal(noop.status, 0, noop.stderr);
          assert.deepEqual(filesOf(home, [".grok"]), before);
          const all = packdeck(home, "hooks", action, ...ids);
          if (deny === denyRead) {
            assert.equal(all.status, 1, all.stderr);
            assert.ok(all.stderr.includes(disabledHooksRefusal(home, items[0].sourceFile)), all.stderr);
            assert.deepEqual(filesOf(home, [".grok"]), before);
          } else {
            assert.equal(all.status, 0, all.stderr);
            assert.notDeepEqual(filesOf(home, [".grok"]), before);
          }
        }, deny);
        // Set up the opposite direction only once Grok's disabled positions can be checked.
        if (deny === denyRead) {
          const retried = packdeck(home, "hooks", action, ...ids);
          assert.equal(retried.status, 0, retried.stderr);
        }
      }
    }
    closed([at], () => {
      const toggle = createPanelRequests(engine)["packdeck.hooks.toggle"];
      const switchLint = (enabled: boolean) => toggle({ id: hookId(engine, "npm run lint"), harness: "claude", enabled });
      if (deny === denyRead) assert.throws(() => switchLint(false), { message: disabledHooksRefusal(home, groups.claude[0].sourceFile) });
      else for (const enabled of [false, true]) assert.ok(switchLint(enabled).changed);
    }, deny);
  }
});

// Intent: two of the maintainer's rulings that meet here. A switch for one agent in the app names every agent that reads
// the hook's file and changes nothing until confirmed, and a hook switch goes on beside a folder Packdeck cannot use. Grok
// Build reads the file again once its folder is back, so the app must still name it.
test("in the app, a hook switch for one agent still asks about Grok Build while its folder is closed or emptied, and a selection leaves out a hook in a closed folder", { skip }, (t) => {
  for (const deny of [denyRead, dropOut]) {
    const { home, engine } = profilesOff(t);
    engine.on("Daily");
    const app = createPanelRequests(engine);
    const lint = hookId(engine, "npm run lint");
    const settings = path.join(home, ".claude/settings.json");
    closed([path.join(home, ".grok")], () => {
      const before = filesOf(home, [".grok"]);
      const ask = { id: lint, harness: "claude" as const, enabled: false, singleAgent: true };
      const asked = app["packdeck.hooks.toggle"](ask);
      assert.deepEqual([...asked.needsConfirmation!.readers].sort(), ["claude", "grok"]);
      assert.equal(asked.needsConfirmation!.sourceFile, settings);
      assert.deepEqual(filesOf(home, [".grok"]), before);
      const confirm = () => app["packdeck.hooks.toggle"]({ ...ask, confirmedReaders: ["claude", "grok"] });
      if (deny === denyRead) {
        assert.throws(confirm, { message: disabledHooksRefusal(home, settings) });
        assert.deepEqual(filesOf(home, [".grok"]), before);
      } else {
        const said = confirm();
        assert.ok(said.changed);
        assert.ok(said.effects.some((line) => line.startsWith(`Packdeck found ${path.join(home, ".grok")} empty, so it changed nothing there`)), said.effects.join("\n"));
        assert.doesNotMatch(fs.readFileSync(settings, "utf8"), /npm run lint/);
      }
    }, deny);
  }

  const { home, engine } = profilesOff(t);
  const app = createPanelRequests(engine);
  const [format, lint] = ["npm run format", "npm run lint"].map((command) => ({ id: hookId(engine, command), harness: "grok" as const, enabled: false }));
  const at = path.join(home, ".cursor");
  closed([at], () => {
    const before = filesOf(home, [".cursor"]);
    const asked = app["packdeck.hooks.toggleMany"]({ items: [format, lint], singleAgent: true });
    assert.deepEqual(asked.needsConfirmation!.map(({ id, readers }) => [id, [...readers].sort()]), [[lint.id, ["claude", "grok"]]]);
    assert.deepEqual(filesOf(home, [".cursor"]), before);
    const said = app["packdeck.hooks.toggleMany"]({ items: [format, { ...lint, confirmedReaders: ["claude", "grok"] }], singleAgent: true });
    assert.ok(said.changed);
    assert.deepEqual(said.changedTargets.map(({ id }) => id), [lint.id], "Undo covers the hook that was switched, not the one left out before it");
    assert.ok(said.effects.some((line) => line.startsWith(`Packdeck could not open ${at} (EACCES), so it changed nothing there`)), said.effects.join("\n"));
    assert.doesNotMatch(fs.readFileSync(path.join(home, ".claude/settings.json"), "utf8"), /npm run lint/);
  });
  assert.match(fs.readFileSync(path.join(at, "hooks.json"), "utf8"), /npm run format/);
});

// Intent: the app asks about a shared hook only when the answer can switch one. With every selected hook left out, it says
// at once which folder keeps them, as it does for one hook.
test("in the app, a selection none of whose hooks can switch beside a closed or emptied Grok Build folder is refused at once, without asking about shared hooks", { skip }, (t) => {
  for (const deny of [denyRead, dropOut]) {
    const { home, engine } = profilesOff(t);
    engine.on("Daily");
    const app = createPanelRequests(engine);
    const lint = hookId(engine, "npm run lint");
    engine.toggleHook(lint, false);
    const items = [{ id: lint, harness: "grok" as const, enabled: true }];
    const at = path.join(home, ".grok");
    const why = deny === denyRead ? `Packdeck could not open ${at} (EACCES)` : `Packdeck found ${at} empty`;
    closed([at], () => {
      const before = filesOf(home, [".grok"]);
      assert.throws(() => app["packdeck.hooks.toggleMany"]({ items, singleAgent: true }), { message: `${why}, so it cannot switch hooks for Grok Build terminal` });
      assert.deepEqual(filesOf(home, [".grok"]), before);
    }, deny);
  }
});

// Intent: the maintainer's ruling for a command that names several skills, one of them kept off by a closed folder. It
// switches nothing and is run again without that one, so a script never reads success for a switch that was not made.
// Hooks and subagents follow the same ruling.
test("packdeck hooks off and agents off with several ids switch none while one of them needs a closed folder, and the others once it is left out", { skip }, (t) => {
  const { home } = agentFolders(t);
  // The id of a hook depends on which programs its reader finds, so it is taken from the command's own list.
  const hooks = JSON.parse(packdeck(home, "hooks", "list", "--json").stdout) as Array<{ id: string; command?: string }>;
  const [lint, format] = ["npm run lint", "npm run format"].map((command) => hooks.find((hook) => hook.command === command)!.id);
  const at = path.join(home, ".claude");
  const before = filesOf(home);
  const refused = (ids: readonly string[], folder: string, harness?: string) => ({ status: 1, stdout: "", stderr: `${ids.map((id) => `${id} cannot be switched${harness ? ` for ${harness}` : ""}: Packdeck could not open ${folder} (EACCES)`).join("; ")}; nothing was switched` });
  closed([at], () => {
    for (const [line, id, other] of [["hooks", lint, format], ["agents", REVIEWER, PLANNER]]) {
      assert.deepEqual(packdeck(home, line, "off", other, id), refused([id], at), line);
    }
  });
  // The Grok Build terminal's own folder decides which hooks and subagents in ~/.claude and ~/.cursor it loads, but not
  // the shared subagent in ~/.agents.
  const grok = path.join(home, ".grok");
  closed([grok], () => {
    const { status, stdout, stderr } = packdeck(home, "agents", "off", "agents:agent:agents/researcher.md", REVIEWER, PLANNER, "--harness", "grok");
    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.ok(stderr.startsWith("agent agents:agent:agents/researcher.md comes from "), stderr);
    assert.ok(stderr.endsWith(`cannot be switched for grok alone; ${refused([REVIEWER, PLANNER], grok, "grok").stderr}`), stderr);
    assert.deepEqual(packdeck(home, "hooks", "off", lint, format, "--harness", "grok"), refused([lint, format], grok, "grok"));
  });
  assert.deepEqual(filesOf(home), before);
  closed([at], () => {
    for (const [line, other] of [["hooks", format], ["agents", PLANNER]]) {
      const { status, stderr } = packdeck(home, line, "off", other);
      assert.equal(status, 0, `${line}: ${stderr}`);
    }
  });
  const files = filesOf(home);
  const changed = [...new Set([...before.keys(), ...files.keys()])].filter((file) => before.get(file) !== files.get(file)).sort();
  assert.deepEqual(changed, [".cursor/agents/planner.md", ".cursor/hooks.json"]);
});

// Packdeck never writes Grok's own settings. With ~/.grok closed it cannot tell whether a file's second name on disk is
// that file.
test("with Grok's folder closed, a settings file with a second name on disk is not written", { skip }, (t) => {
  const { home, engine } = prepared(t);
  const file = path.join(home, ".codex/config.toml");
  fs.linkSync(file, path.join(home, ".codex/shared.toml"));
  const before = filesOf(home);
  closed([path.join(home, ".grok")], () => {
    assert.throws(() => engine.on("Release"), (error: Error) => error.message.includes(file) && error.message.includes(`could not open ${path.join(home, ".grok")}`));
  });
  assert.deepEqual(filesOf(home), before);
});

test("Restore names a tool server it could not take out of a closed folder, and takes it out once the folder opens", { skip }, (t) => {
  const { home, engine } = agentFolders(t);
  const original = agentFiles(home);
  engine.applyMcpTranslation(linearSpec, engine.previewMcpTranslation(linearSpec).sha256);
  const shut = [".codex", ".gemini", ".config/opencode"];
  closed(shut.map((folder) => path.join(home, folder)), () => {
    const said = engine.restore();
    for (const folder of shut) assert.ok(said.some((line) => line.includes("translated MCP server linear") && line.endsWith(`could not open ${path.join(home, folder)} (EACCES)`)), `${folder}: ${said.join("\n")}`);
  });
  engine.restore();
  assert.deepEqual(new Map([...agentFiles(home)].filter(([file]) => inside(file, shut))), new Map([...original].filter(([file]) => inside(file, shut))));
});

test("with Claude Code's folder closed, Restore keeps the plugin Claude Code installed on record, and uninstalls it once the folder opens", { skip }, (t) => {
  const { home, homes, engine, skill } = agentFolders(t);
  const claude = path.join(home, ".claude");
  const sent: string[] = [];
  const withCommands = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: true, runner: agents(homes, {}, sent) });
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  engine.createProfile("Daily");
  engine.addToProfile("Daily", engine.add(path.join(home, "team")).id);
  engine.on("Daily");
  const plugin = "pd-daily@packdeck";
  const marketplace = path.join(homes.packdeck, "generated", "marketplace");
  writeJson(path.join(claude, "plugins/known_marketplaces.json"), { packdeck: { ...source(marketplace), installLocation: marketplace } });
  writeJson(path.join(claude, "plugins/installed_plugins.json"), { version: 2, plugins: { [plugin]: [{ scope: "user", installPath: path.join(claude, "plugins/cache/packdeck/pd-daily/0.0.0"), version: "0.0.0" }] } });
  const inClaude = () => new Map([...agentFiles(home)].filter(([file]) => inside(file, [".claude"])));
  const before = inClaude();
  closed([claude], () => { withCommands.restore(); });
  assert.deepEqual([sent.filter((command) => command.startsWith("claude")), inClaude()], [[], before]);
  withCommands.restore();
  assert.deepEqual(sent.filter((command) => command.startsWith("claude")), [`claude uninstall ${plugin}`]);
  assert.deepEqual(readJson(path.join(claude, "plugins/installed_plugins.json")).plugins, {});
});

// Packdeck wrote nothing in the folder, so there is no file of its own there for a person to repair.
test("Restore says nothing more of a closed folder Packdeck never wrote in than that it could not open it", { skip }, (t) => {
  const { home, engine } = agentFolders(t);
  for (const folder of folders) {
    closed([path.join(home, folder)], () => {
      assert.deepEqual(engine.restore().map((line) => line.replaceAll(home, "~")), [`Packdeck could not open ~/${folder} (EACCES), ${LEFT.Restore}`]);
    });
  }
});

// Intent: single-skill-switch and grok-dedupe must work for open agents beside a closed or emptied agent or subagent
// folder, name the folder, keep takeover records for left-out agents, release taken-over installed plugins on the next
// profile switch once the folder returns, and roll back the setting on an unrelated write failure.
test("bounded check: single-skill-switch and grok-dedupe keep and release installed-plugin takeovers beside closed and emptied folders, from engine and CLI", { skip }, (t) => {
  const fixtures = fileURLToPath(new URL("./fixtures", import.meta.url));
  const setupTakeover = (extra?: { beforeWrite?: (file: string) => void }) => {
    const home = scratchFolder(t, "packdeck-single-closed-");
    const homes = defaultHomes(home);
    for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok, path.join(home, ".agents/skills"), path.join(homes.claude, "agents/reviewer")]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.copyFileSync(path.join(fixtures, "settings/claude-settings.json"), path.join(homes.claude, "settings.json"));
    fs.copyFileSync(path.join(fixtures, "settings/codex-config.toml"), path.join(homes.codex, "config.toml"));
    const gem = JSON.parse(fs.readFileSync(path.join(fixtures, "settings/gemini-config.json"), "utf8")) as { plugins: Record<string, unknown> };
    gem.plugins.pstack = { enabled: true, note: "kept" };
    fs.writeFileSync(path.join(homes.gemini, "config.json"), `${JSON.stringify(gem, null, 2)}\n`);
    fs.copyFileSync(path.join(fixtures, "settings/gemini-skills.json"), path.join(homes.gemini, "skills.json"));
    fs.copyFileSync(path.join(fixtures, "settings/grok-config.toml"), path.join(homes.grok, "config.toml"));
    fs.writeFileSync(path.join(homes.claude, "agents/reviewer/agent.md"), "---\nname: reviewer\ndescription: Reviews\n---\n\nCheck.\n");
    fs.mkdirSync(path.join(home, ".agents/skills/house-style"), { recursive: true });
    fs.writeFileSync(path.join(home, ".agents/skills/house-style/SKILL.md"), "---\nname: house-style\ndescription: Style\n---\n\nStyle.\n");
    const pstackSrc = path.join(home, "pstack");
    fs.cpSync(path.join(fixtures, "pstack"), pstackSrc, { recursive: true });
    const originalGemini = JSON.parse(fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8"));
    const originalAgentFiles = agentFiles(home);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false, ...extra });
    const { id } = engine.add(pstackSrc);
    engine.createProfile("Daily mix");
    engine.addToProfile("Daily mix", id, "blast-radius");
    engine.on("Daily mix");
    return { home, homes, engine, originalGemini, originalAgentFiles };
  };

  const control = (() => {
    const single = setupTakeover();
    single.engine.setSingleSkillSwitch(true);
    const singleOn = filesOf(single.home);
    assert.equal(JSON.parse(singleOn.get(".claude/settings.json")!).enabledPlugins["pstack@cursor-plugins"], false);
    assert.match(singleOn.get(".codex/config.toml")!, /\[plugins\."pstack@pstack-claude"\]\r?\nenabled = false\b/);
    assert.equal(JSON.parse(singleOn.get(".gemini/config/config.json")!).plugins.pstack.enabled, false);
    single.engine.setSingleSkillSwitch(false);
    const singleOff = filesOf(single.home);
    assert.equal(JSON.parse(singleOff.get(".claude/settings.json")!).enabledPlugins["pstack@cursor-plugins"], true);
    assert.match(singleOff.get(".codex/config.toml")!, /\[plugins\."pstack@pstack-claude"\]\r?\nenabled = true\b/);
    assert.deepEqual(JSON.parse(singleOff.get(".gemini/config/config.json")!).plugins.pstack, { enabled: true, note: "kept" });
    single.engine.restore();
    const singleRestored = agentFiles(single.home);
    for (const file of [".claude/settings.json", ".codex/config.toml", ".grok/config.toml"]) {
      assert.equal(singleRestored.get(file), single.originalAgentFiles.get(file), `open Restore ${file}`);
    }
    assert.deepEqual(JSON.parse(singleRestored.get(".gemini/config/config.json")!), single.originalGemini);

    const grok = setupTakeover();
    grok.engine.setGrokDedupeMode("disable-compat");
    const grokCompat = filesOf(grok.home);
    const grokCompatToml = grokCompat.get(".grok/config.toml")!;
    for (const header of ["[compat.claude]", "[compat.cursor]"]) {
      for (const key of ["skills", "agents", "hooks"]) {
        assert.equal(assignmentValue(grokCompatToml, header, key), "false", `${header}.${key} disabled`);
      }
    }
    grok.engine.setGrokDedupeMode("smart-omission");
    const grokSmart = filesOf(grok.home);
    const grokSmartToml = grokSmart.get(".grok/config.toml")!;
    for (const header of ["[compat.claude]", "[compat.cursor]"]) {
      for (const key of ["skills", "agents", "hooks"]) {
        assert.equal(assignmentValue(grokSmartToml, header, key), "absent", `${header}.${key} removed`);
      }
    }
    return { singleOn, singleOff, singleRestored, grokCompat, grokSmart };
  })();

  const layoutCases: Array<{ folder: string; deny: typeof denyRead }> = [
    ...[".claude", ".codex", ".gemini/config", ".grok", ".agents", ".claude/agents/reviewer"].map((folder) => ({ folder, deny: denyRead })),
    ...[".claude", ".codex", ".gemini/config", ".grok"].map((folder) => ({ folder, deny: dropOut })),
  ];
  assert.equal(layoutCases.length, 10);

  for (const { folder, deny } of layoutCases) {
    const isEmptied = deny === dropOut;
    const { home, homes, engine, originalGemini, originalAgentFiles } = setupTakeover();
    const at = path.join(home, folder);
    const expectedLine = isEmptied
      ? `Packdeck found ${at} empty, ${LEFT.singleSkill.replace("Once you can open that folder", "Once its files are back")} If you emptied it yourself, put any file in it first.`
      : `Packdeck could not open ${at} (EACCES), ${LEFT.singleSkill}`;

    const beforeOn = new Map([...filesOf(home)].filter(([file]) => inside(file, [folder])));
    closed([at], () => {
      const rep = engine.setSingleSkillSwitch(true);
      assert.ok(rep.effects.includes(expectedLine), `${folder} (${isEmptied ? "emptied" : "closed"}): ${rep.effects.join("\n")}`);
      assert.equal(engine.status().singleSkillSwitch, "on");
      assert.deepEqual(filesOf(home, [folder]), new Map([...control.singleOn].filter(([file]) => !inside(file, [folder]))), `ON outside ${folder}`);
    }, deny);
    assert.deepEqual(new Map([...filesOf(home)].filter(([file]) => inside(file, [folder]))), beforeOn, `ON inside ${folder}`);
    engine.on("Daily mix");
    assert.deepEqual(filesOf(home), control.singleOn, `ON catch-up ${folder}`);

    const takeoversBeforeOff = loadState(homes.packdeck).takeovers;
    assert.equal(takeoversBeforeOff.length, 3);
    const beforeOff = new Map([...filesOf(home)].filter(([file]) => inside(file, [folder])));
    closed([at], () => {
      const rep = engine.setSingleSkillSwitch(false);
      assert.ok(rep.effects.includes(expectedLine), `OFF ${folder}: ${rep.effects.join("\n")}`);
      assert.equal(engine.status().singleSkillSwitch, "off");
      assert.deepEqual(filesOf(home, [folder]), new Map([...control.singleOff].filter(([file]) => !inside(file, [folder]))), `OFF outside ${folder}`);
      assert.deepEqual(loadState(homes.packdeck).takeovers.map((item) => item.agent).sort(), ["antigravity", "claude", "codex"], `kept takeovers ${folder}`);
    }, deny);
    assert.deepEqual(new Map([...filesOf(home)].filter(([file]) => inside(file, [folder]))), beforeOff, `OFF inside ${folder}`);
    engine.on("Daily mix");
    assert.deepEqual(filesOf(home), control.singleOff, `OFF catch-up ${folder}`);
    engine.restore();
    const restoredFiles = agentFiles(home);
    assert.deepEqual(restoredFiles, control.singleRestored, `Restore ${folder}`);
    for (const [file, bytes] of originalAgentFiles) {
      if (file === ".gemini/config/config.json") {
        assert.deepEqual(JSON.parse(restoredFiles.get(file)!), originalGemini, `Restore JSON ${folder}`);
      } else {
        assert.equal(restoredFiles.get(file), bytes, `Restore bytes ${folder} ${file}`);
      }
    }
  }

  for (const { folder, deny } of [{ folder: ".grok", deny: denyRead }, { folder: ".claude", deny: denyRead }, { folder: ".grok", deny: dropOut }]) {
    const isEmptied = deny === dropOut;
    const { home, homes, engine } = setupTakeover();
    const at = path.join(home, folder);
    const expectedLine = isEmptied
      ? `Packdeck found ${at} empty, ${LEFT.grokSetting.replace("Once you can open that folder", "Once its files are back")} If you emptied it yourself, put any file in it first.`
      : `Packdeck could not open ${at} (EACCES), ${LEFT.grokSetting}`;
    closed([at], () => {
      const rep = engine.setGrokDedupeMode("disable-compat");
      assert.ok(rep.effects.includes(expectedLine), rep.effects.join("\n"));
      assert.deepEqual(filesOf(home, [folder]), new Map([...control.grokCompat].filter(([file]) => !inside(file, [folder]))));
      assert.deepEqual(loadState(homes.packdeck).takeovers.map((item) => item.agent).sort(), ["antigravity", "claude", "codex"]);
    }, deny);
    engine.dedupe({ fix: true });
    assert.deepEqual(filesOf(home), control.grokCompat);
    closed([at], () => {
      const rep = engine.setGrokDedupeMode("smart-omission");
      assert.ok(rep.effects.includes(expectedLine), rep.effects.join("\n"));
      assert.deepEqual(filesOf(home, [folder]), new Map([...control.grokSmart].filter(([file]) => !inside(file, [folder]))));
    }, deny);
    engine.dedupe({ fix: true });
    assert.deepEqual(filesOf(home), control.grokSmart);
  }

  {
    const { home, homes } = setupTakeover();
    fs.mkdirSync(path.join(home, "bin"), { recursive: true });
    for (const target of [homes.claude, path.join(homes.claude, "agents/reviewer")]) {
      closed([target], () => {
        const onJson = packdeck(home, "setting", "single-skill-switch", "on", "--json");
        assert.equal(onJson.status, 0, onJson.stderr);
        assert.deepEqual(JSON.parse(onJson.stdout), { singleSkillSwitch: "on" });
        assert.ok(onJson.stderr.includes(`Packdeck could not open ${target} (EACCES), ${LEFT.singleSkill}`), onJson.stderr);

        const offPlain = packdeck(home, "setting", "single-skill-switch", "off");
        assert.equal(offPlain.status, 0, offPlain.stderr);
        assert.ok(offPlain.stderr.includes(`Packdeck could not open ${target} (EACCES), ${LEFT.singleSkill}`), offPlain.stderr);

        const grokJson = packdeck(home, "setting", "grok-dedupe", "disable-compat", "--json");
        assert.equal(grokJson.status, 0, grokJson.stderr);
        assert.deepEqual(JSON.parse(grokJson.stdout), { grokDedupeMode: "disable-compat" });
        assert.ok(grokJson.stderr.includes(`Packdeck could not open ${target} (EACCES), ${LEFT.grokSetting}`), grokJson.stderr);

        const grokBack = packdeck(home, "setting", "grok-dedupe", "smart-omission");
        assert.equal(grokBack.status, 0, grokBack.stderr);
        assert.ok(grokBack.stderr.includes(`Packdeck could not open ${target} (EACCES), ${LEFT.grokSetting}`), grokBack.stderr);
      });
    }
  }

  {
    let failCodex = false;
    const { homes, engine } = setupTakeover({
      beforeWrite: (file) => {
        if (failCodex && inside(file, [homes.codex])) throw new Error("disk full");
      },
    });
    failCodex = true;
    closed([homes.claude], () => {
      assert.throws(() => engine.setSingleSkillSwitch(true), /disk full/);
      assert.equal(engine.status().singleSkillSwitch, "off");
    });
  }
});

// Intent: after single-skill-switch turns off while an agent folder is closed, a hand-edited or unverified plugin entry
// (including a Codex table whose enabled key was deleted by hand) must be left untouched by draft checks, later switches,
// and Restore while untouched keys and files still restore cleanly.
test("reopening Codex, Claude or Antigravity after turning single-skill-switch off leaves hand-edited or unverified plugin keys alone through Restore and names them", { skip }, (t) => {
  const fixtures = fileURLToPath(new URL("./fixtures", import.meta.url));
  const setupAfterClosedOff = (closedFolder: "codex" | "claude" | "gemini") => {
    const home = scratchFolder(t, `packdeck-reopen-hand-edit-${closedFolder}-`);
    const homes = defaultHomes(home);
    for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(fixtures, "settings/claude-settings.json"), path.join(homes.claude, "settings.json"));
    fs.copyFileSync(path.join(fixtures, "settings/codex-config.toml"), path.join(homes.codex, "config.toml"));
    const gem = JSON.parse(fs.readFileSync(path.join(fixtures, "settings/gemini-config.json"), "utf8")) as { plugins: Record<string, unknown> };
    gem.plugins.pstack = { enabled: true, note: "kept" };
    fs.writeFileSync(path.join(homes.gemini, "config.json"), `${JSON.stringify(gem, null, 2)}\n`);
    fs.copyFileSync(path.join(fixtures, "settings/gemini-skills.json"), path.join(homes.gemini, "skills.json"));
    fs.copyFileSync(path.join(fixtures, "settings/grok-config.toml"), path.join(homes.grok, "config.toml"));
    const pstackSrc = path.join(home, "pstack");
    fs.cpSync(path.join(fixtures, "pstack"), pstackSrc, { recursive: true });
    const originals = {
      claude: fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"),
      codex: fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"),
      grok: fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8"),
      gemini: JSON.parse(fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8")),
    };
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
    const { id } = engine.add(pstackSrc);
    engine.createProfile("Daily mix");
    engine.addToProfile("Daily mix", id, "blast-radius");
    engine.on("Daily mix");
    engine.setSingleSkillSwitch(true);
    const stateOn = loadState(homes.packdeck);
    const codexFile = fs.realpathSync(path.join(homes.codex, "config.toml"));
    const codexEntry = stateOn.files[codexFile]?.entries.find((item) => item.pointer === 'toml-key:[plugins."pstack@pstack-claude"]/enabled');
    assert.equal(codexEntry?.wrote, "false");

    const shut = closedFolder === "codex" ? homes.codex : closedFolder === "claude" ? homes.claude : homes.gemini;
    closed([shut], () => {
      engine.setSingleSkillSwitch(false);
    });
    return { home, homes, engine, originals };
  };

  // Codex: user deletes enabled = false by hand while keeping the plugin table.
  {
    const { homes, engine, originals } = setupAfterClosedOff("codex");
    const codexConfig = path.join(homes.codex, "config.toml");
    const edited = fs.readFileSync(codexConfig, "utf8").replace(
      /(\[plugins\."pstack@pstack-claude"\]\r?\n)enabled = false\r?\n/,
      '$1note = "manual"\n',
    );
    assert.match(edited, /\[plugins\."pstack@pstack-claude"\]\r?\nnote = "manual"\r?\n/);
    assert.equal(assignmentValue(edited, '[plugins."pstack@pstack-claude"]', "enabled"), "absent");
    fs.writeFileSync(codexConfig, edited);

    const checked = engine.plugins.check({ operations: [{ op: "switch", id: "profile:Daily mix", enabled: false }] });
    assert.equal(checked.ok, true);
    assert.equal(fs.readFileSync(codexConfig, "utf8"), edited);

    const report = engine.on("Daily mix");
    const after = fs.readFileSync(codexConfig, "utf8");
    assert.equal(assignmentValue(after, '[plugins."pstack@pstack-claude"]', "note"), '"manual"');
    assert.equal(assignmentValue(after, '[plugins."pstack@pstack-claude"]', "enabled"), "absent");
    assert.ok(
      report.effects.some((line) => line.includes("pstack@pstack-claude") && line.includes("config.toml") && line.includes("changed since Packdeck wrote it")),
      report.effects.join("\n"),
    );

    engine.restore();
    const restoredCodex = fs.readFileSync(codexConfig, "utf8");
    assert.equal(assignmentValue(restoredCodex, '[plugins."pstack@pstack-claude"]', "note"), '"manual"');
    assert.equal(assignmentValue(restoredCodex, '[plugins."pstack@pstack-claude"]', "enabled"), "absent");
    assert.doesNotMatch(restoredCodex, /pd-daily-mix@packdeck|\[marketplaces\.packdeck\]/);
    assert.equal(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"), originals.claude);
    assert.equal(fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8"), originals.grok);
  }

  // Codex: user changes enabled = false to enabled = true by hand.
  {
    const { homes, engine, originals } = setupAfterClosedOff("codex");
    const codexConfig = path.join(homes.codex, "config.toml");
    const edited = fs.readFileSync(codexConfig, "utf8").replace(
      /(\[plugins\."pstack@pstack-claude"\]\r?\n)enabled = false\r?\n/,
      "$1enabled = true # manual\n",
    );
    fs.writeFileSync(codexConfig, edited);
    const report = engine.on("Daily mix");
    assert.match(fs.readFileSync(codexConfig, "utf8"), /\[plugins\."pstack@pstack-claude"\]\r?\nenabled = true # manual\r?\n/);
    assert.ok(
      report.effects.some((line) => line.includes("pstack@pstack-claude") && line.includes("config.toml") && line.includes("changed since Packdeck wrote it")),
      report.effects.join("\n"),
    );
    engine.restore();
    assert.match(fs.readFileSync(codexConfig, "utf8"), /\[plugins\."pstack@pstack-claude"\]\r?\nenabled = true # manual\r?\n/);
    assert.doesNotMatch(fs.readFileSync(codexConfig, "utf8"), /pd-daily-mix@packdeck|\[marketplaces\.packdeck\]/);
    assert.equal(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"), originals.claude);
  }

  // Codex: legacy state entry with no recorded wrote value is left alone as unverified through Restore and named.
  {
    const { homes, engine, originals } = setupAfterClosedOff("codex");
    const stateFile = path.join(homes.packdeck, "state.json");
    const codexConfig = fs.realpathSync(path.join(homes.codex, "config.toml"));
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as ReturnType<typeof loadState>;
    const entry = state.files[codexConfig]?.entries.find((item) => item.pointer === 'toml-key:[plugins."pstack@pstack-claude"]/enabled');
    assert.ok(entry);
    delete entry.wrote;
    fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
    const beforeText = fs.readFileSync(codexConfig, "utf8");

    const report = engine.on("Daily mix");
    assert.equal(fs.readFileSync(codexConfig, "utf8"), beforeText);
    assert.ok(
      report.effects.some((line) => line.includes("pstack@pstack-claude") && line.includes("config.toml") && line.includes("does not name the value Packdeck last wrote")),
      report.effects.join("\n"),
    );
    engine.restore();
    const restoredCodex = fs.readFileSync(codexConfig, "utf8");
    assert.equal(assignmentValue(restoredCodex, '[plugins."pstack@pstack-claude"]', "enabled"), "false");
    assert.doesNotMatch(restoredCodex, /pd-daily-mix@packdeck|\[marketplaces\.packdeck\]/);
    assert.equal(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"), originals.claude);
  }

  // Claude: user deletes the plugin key by hand; switch and Restore must not recreate it.
  {
    const { homes, engine, originals } = setupAfterClosedOff("claude");
    const claudeFile = path.join(homes.claude, "settings.json");
    const claudeJson = JSON.parse(fs.readFileSync(claudeFile, "utf8")) as { enabledPlugins: Record<string, boolean> };
    delete claudeJson.enabledPlugins["pstack@cursor-plugins"];
    fs.writeFileSync(claudeFile, `${JSON.stringify(claudeJson, null, 2)}\n`);
    const report = engine.on("Daily mix");
    assert.equal("pstack@cursor-plugins" in (JSON.parse(fs.readFileSync(claudeFile, "utf8")) as { enabledPlugins: Record<string, boolean> }).enabledPlugins, false);
    assert.ok(
      report.effects.some((line) => line.includes("pstack@cursor-plugins") && line.includes("settings.json") && line.includes("changed since Packdeck wrote it")),
      report.effects.join("\n"),
    );
    engine.restore();
    const restoredClaude = JSON.parse(fs.readFileSync(claudeFile, "utf8")) as { enabledPlugins?: Record<string, boolean>; extraKnownMarketplaces?: Record<string, unknown> };
    assert.equal("pstack@cursor-plugins" in (restoredClaude.enabledPlugins ?? {}), false);
    assert.equal("pd-daily-mix@packdeck" in (restoredClaude.enabledPlugins ?? {}), false);
    assert.equal(restoredClaude.extraKnownMarketplaces?.packdeck, undefined);
    assert.equal(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), originals.codex);
    assert.equal(fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8"), originals.grok);
  }

  // Antigravity: hand-edited plugin note must stay intact through both switch catch-up and Restore.
  {
    const { homes, engine, originals } = setupAfterClosedOff("gemini");
    const gemFile = path.join(homes.gemini, "config.json");
    const gemJson = JSON.parse(fs.readFileSync(gemFile, "utf8")) as { plugins: Record<string, Record<string, unknown>> };
    gemJson.plugins.pstack = { enabled: true, note: "hand-edited" };
    fs.writeFileSync(gemFile, `${JSON.stringify(gemJson, null, 2)}\n`);
    const report = engine.on("Daily mix");
    assert.deepEqual((JSON.parse(fs.readFileSync(gemFile, "utf8")) as { plugins: Record<string, unknown> }).plugins.pstack, { enabled: true, note: "hand-edited" });
    assert.ok(
      report.effects.some((line) => line.includes("pstack") && line.includes("config.json") && line.includes("changed since Packdeck wrote it")),
      report.effects.join("\n"),
    );
    engine.restore();
    const restoredGem = JSON.parse(fs.readFileSync(gemFile, "utf8")) as { plugins: Record<string, unknown> };
    assert.deepEqual(restoredGem.plugins.pstack, { enabled: true, note: "hand-edited" });
    assert.equal(restoredGem.plugins["pd-daily-mix"], undefined);
    assert.equal(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8"), originals.claude);
    assert.equal(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), originals.codex);
    assert.equal(fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8"), originals.grok);
  }
});

// A change set that switched Daily on, and the Codex keys Packdeck's record names a value for.
function codexSet(t: TestContext) {
  const fixtures = fileURLToPath(new URL("./fixtures", import.meta.url));
  const home = scratchFolder(t, "packdeck-undo-codex-record-");
  const homes = defaultHomes(home);
  for (const [fixture, folder, file] of [["claude-settings.json", homes.claude, "settings.json"], ["codex-config.toml", homes.codex, "config.toml"],
    ["gemini-config.json", homes.gemini, "config.json"], ["gemini-skills.json", homes.gemini, "skills.json"], ["grok-config.toml", homes.grok, "config.toml"]]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.copyFileSync(path.join(fixtures, "settings", fixture), path.join(folder, file));
  }
  const config = path.join(homes.codex, "config.toml");
  const original = fs.readFileSync(config, "utf8");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  const { id } = engine.add(path.join(fixtures, "pstack"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", id);
  const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
  const stateFile = path.join(homes.packdeck, "state.json");
  const keys = (state: ReturnType<typeof loadState>) => Object.values(state.files).flatMap(({ entries }) => entries).filter((entry) => entry.pointer.startsWith("toml-key:"));
  const named = () => keys(loadState(homes.packdeck)).filter((entry) => entry.wrote !== undefined).length;
  assert.ok(named() > 0);
  // The record as an earlier Packdeck left it, with no value it wrote for a Codex key.
  const unname = () => {
    const state = loadState(homes.packdeck);
    for (const entry of keys(state)) delete entry.wrote;
    const bytes = `${JSON.stringify(state, null, 2)}\n`;
    fs.writeFileSync(stateFile, bytes);
    return { state, bytes };
  };
  return { homes, engine, set, config, original, stateFile, keys, named, unname };
}

// The next write adds the values an earlier Packdeck kept no record of, without changing a setting.
for (const later of [false, true]) test(`Undo still takes back a change set an earlier Packdeck applied once a later write names what it wrote in Codex's config${later ? ", and after a later set is undone" : ""}`, (t) => {
  const { homes, engine, set, config, original, named, unname } = codexSet(t);
  const codexKeys = named();
  const { state, bytes } = unname();
  // History as the earlier version left it.
  const sum = (text: string) => createHash("sha256").update(text).digest("hex");
  const history = readHistory(homes.packdeck);
  const target = history.sets.find((item) => item.id === set.id)!.targets.find((item) => item.path.endsWith("state.json"))!;
  const { antigravityCopies, installedCopies, files, ...rest } = state;
  delete target.journalValues;
  Object.assign(target, { after: `f:${sum(bytes)}`, afterJournal: sum(JSON.stringify({ ...rest, files })) });
  writeJson(path.join(homes.packdeck, "plugin-history.json"), history);

  const applied = fs.readFileSync(config, "utf8");
  engine.dedupe({ fix: true });
  assert.equal(fs.readFileSync(config, "utf8"), applied);
  assert.equal(named(), codexKeys);
  if (later) {
    // Undo makes Grok Build's plugin folder again, so the older set must follow the record of the new folder.
    const off = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: false }] });
    engine.plugins.undo(off.id);
    assert.equal(fs.readFileSync(config, "utf8"), applied);
  }

  engine.plugins.undo(set.id);
  assert.equal(fs.readFileSync(config, "utf8"), original);
  assert.equal(loadProfiles(homes.packdeck)[0].on, false);
});

test("Undo refuses a change set once a value Packdeck recorded for Codex's config is changed or removed in its record", (t) => {
  const { homes, engine, set, config, original, stateFile, keys } = codexSet(t);
  const recorded = fs.readFileSync(stateFile, "utf8");
  const applied = fs.readFileSync(config, "utf8");
  for (const [edit, change] of [
    ["changed", (entry) => { entry.wrote = `${entry.wrote} `; }],
    ["removed", (entry) => { delete entry.wrote; }],
  ] as Array<[string, (entry: { wrote?: string }) => void]>) {
    const state = loadState(homes.packdeck);
    change(keys(state)[0]);
    const edited = `${JSON.stringify(state, null, 2)}\n`;
    assert.notEqual(edited, recorded);
    fs.writeFileSync(stateFile, edited);
    assert.throws(() => engine.plugins.undo(set.id), /state\.json changed after this set/, edit);
    assert.equal(fs.readFileSync(stateFile, "utf8"), edited, edit);
    assert.equal(fs.readFileSync(config, "utf8"), applied, edit);
    fs.writeFileSync(stateFile, recorded);
  }
  engine.plugins.undo(set.id);
  assert.equal(fs.readFileSync(config, "utf8"), original);
});

// The closed folder keeps the earlier version's record of Codex as it was, so the new set's record names no value there either.
for (const later of [false, true]) test(`Undo refuses a change set made beside a closed ~/.codex once a value is added to an earlier Packdeck's record of Codex${later ? ", and after a later set is undone" : ""}`, { skip: readsEverything }, (t) => {
  const { homes, engine, config, stateFile, keys, named, unname } = codexSet(t);
  unname();
  const open = denyRead(homes.codex);
  let set;
  try { set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: false }] }); } finally { open(); }
  assert.equal(named(), 0);
  const recorded = fs.readFileSync(stateFile, "utf8");
  const applied = fs.readFileSync(config, "utf8");

  const state = loadState(homes.packdeck);
  keys(state)[0].wrote = "true";
  const edited = `${JSON.stringify(state, null, 2)}\n`;
  fs.writeFileSync(stateFile, edited);
  if (later) engine.plugins.undo(engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] }).id);
  const left = fs.readFileSync(stateFile, "utf8");
  assert.equal(keys(loadState(homes.packdeck))[0].wrote, "true");
  assert.throws(() => engine.plugins.undo(set.id), /state\.json changed after this set/);
  assert.equal(fs.readFileSync(stateFile, "utf8"), left);
  assert.equal(fs.readFileSync(config, "utf8"), applied);
  assert.equal(loadProfiles(homes.packdeck)[0].on, false);

  fs.writeFileSync(stateFile, recorded);
  engine.plugins.undo(set.id);
  assert.equal(loadProfiles(homes.packdeck)[0].on, true);
});
