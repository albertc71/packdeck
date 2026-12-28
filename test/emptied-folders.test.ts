// Intent: a drive that drops out can leave an agent's own folder open but empty, which looks just like a folder its owner
// cleared. A switch or Restore that found it so dropped Packdeck's record of what it wrote there or set the folder up
// afresh, and once the files were back Restore left them as they were and said nothing. An empty folder Packdeck has
// something in on record is left out and named until it holds something again, however it was emptied. Every other empty
// folder is still used as before. VISION.md: "Failures are named, never guessed". The bounded check over every agent's
// folder and every switch is in test/closed-folder-switches.test.ts.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { grokCustodyOf } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { loadState, saveState } from "../src/store.ts";
import { agentFiles, agentFolders } from "./agent-folders.ts";
import { linearSpec, linearUrl } from "./mcp-translate-fixture.ts";
import { scratchFolder } from "./scratch-folder.ts";

const inHome = (home: string, folder: string) => path.join(home, ...folder.split("/"));
// Where a profile is written.
const written = [".claude", ".codex", ".grok", ".gemini/config"];

// Two packs in a profile each, the first with a hook, and switched on unless on is false.
function prepared(t: TestContext, on = true) {
  const world = agentFolders(t);
  const { home, engine, skill, write } = world;
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  skill("bugs/skills/triage", "Sorts new bugs by area");
  write("team/.claude-plugin/plugin.json", `${JSON.stringify({ name: "team", version: "1.0.0", description: "The team's skills" })}\n`);
  write("team/hooks/hooks.json", JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/changed-files.sh" }] }] } }));
  write("team/hooks/changed-files.sh", "#!/bin/sh\ngit diff --name-only main\n");
  fs.chmodSync(path.join(home, "team/hooks/changed-files.sh"), 0o755);
  write(".claude/commands/standup.md", "---\ndescription: Writes the notes of a standup\n---\n\nList what changed since yesterday.\n");
  const original = agentFiles(home);
  for (const [profile, folder] of [["Daily", "team"], ["Release", "bugs"]]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, engine.add(path.join(home, folder)).id);
  }
  if (on) engine.on("Daily");
  return { ...world, original };
}
type World = ReturnType<typeof prepared>;

// Leaves the empty folder a drive was mounted on, and returns how to put the files back, which fails if anything was
// written there meanwhile.
function dropOut(folder: string): () => void {
  const away = `${folder}.away`;
  fs.renameSync(folder, away);
  fs.mkdirSync(folder);
  return () => {
    fs.rmdirSync(folder);
    fs.renameSync(away, folder);
  };
}

function clear(folder: string): void {
  for (const entry of fs.readdirSync(folder)) fs.rmSync(path.join(folder, entry), { recursive: true });
}

const saidEmpty = (lines: string[]) => lines.filter((line) => /^Packdeck found .* empty, so /.test(line));

test("a folder cleared on purpose stops no switch, and is used again once anything is in it", (t) => {
  for (const folder of written) {
    const { home, engine } = prepared(t);
    const at = inHome(home, folder);
    const others = () => [...agentFiles(home, [folder])];
    clear(at);
    const before = others();
    const { effects } = engine.on("Release");
    assert.deepEqual(saidEmpty(effects), [`Packdeck found ${at} empty, so it changed nothing there and kept its record of what it wrote there. Once its files are back, switch again. If you emptied it yourself, put any file in it first.`]);
    assert.deepEqual(fs.readdirSync(at), [], folder);
    assert.notDeepEqual(others(), before, `the other agents are switched beside ${folder}`);

    fs.writeFileSync(path.join(at, "notes.txt"), "Started over\n");
    assert.deepEqual(saidEmpty(engine.on("Release").effects), []);
    assert.ok(fs.readdirSync(at).length > 1, `${folder} is set up again`);
    assert.deepEqual(saidEmpty(engine.restore()), []);
    assert.deepEqual([...agentFiles(home, ["team", "bugs"])].filter(([file]) => file.startsWith(`${folder}/`)), [[`${folder}/notes.txt`, "Started over\n"]]);
  }
});

// Packdeck's own work never leaves a folder that would then be taken for an emptied one: not a first switch, one that is
// undone, or Restore.
test("folders that were empty before Packdeck are set up, emptied again by Restore and set up again, and none is called emptied", (t) => {
  const home = scratchFolder(t, "packdeck-empty-agents-");
  const homes = defaultHomes(home);
  for (const folder of [...written, ".agents", ".cursor", ".pi/agent", ".copilot", ".config/opencode"]) fs.mkdirSync(inHome(home, folder), { recursive: true });
  for (const [pack, name] of [["team", "sprint-notes"], ["bugs", "triage"]]) {
    fs.mkdirSync(path.join(home, pack, "skills", name), { recursive: true });
    fs.writeFileSync(path.join(home, pack, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Used by the team\n---\n\nAsk before you start.\n`);
  }
  const original = agentFiles(home);
  let refuse = "";
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false, beforeWrite: (file) => {
    if (refuse && file.startsWith(refuse)) throw new Error("the disk is full");
  } });
  for (const [profile, folder] of [["Daily", "team"], ["Release", "bugs"]]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, engine.add(path.join(home, folder)).id);
  }
  const used = () => written.filter((folder) => fs.readdirSync(inHome(home, folder)).length > 0);
  for (const folder of written) {
    refuse = inHome(home, folder);
    assert.throws(() => engine.on("Daily"), /the disk is full/, folder);
  }
  refuse = "";
  for (const round of [1, 2]) {
    const steps: Record<string, () => string[]> = {
      on: () => engine.on("Daily").effects,
      off: () => engine.off("Daily").effects,
      "on again": () => engine.on("Release").effects,
      "All off": () => engine.allProfilesOff().effects,
      "on after All off": () => engine.on("Daily").effects,
      Restore: () => engine.restore(),
    };
    for (const [name, run] of Object.entries(steps)) {
      assert.deepEqual(saidEmpty(run()), [], `${name}, round ${round}`);
      if (name !== "Restore") assert.deepEqual(used(), written, `${name}, round ${round}`);
    }
    assert.deepEqual(agentFiles(home), original, `Restore, round ${round}`);
  }
});

test("a change to a profile that is on names the emptied folder and reaches it on the next switch once its files are back", (t) => {
  for (const route of ["direct", "change set"]) {
    const { home, engine, original, snapshot } = prepared(t);
    const at = path.join(home, ".grok");
    const { packId } = snapshot().profiles.find((profile) => profile.name === "Release")!.members[0];
    const triage = "plugins/pd-daily/skills/triage/SKILL.md";
    const shared = path.join(home, ".packdeck/generated/marketplace", triage);
    assert.equal(fs.existsSync(shared), false, route);
    const putBack = dropOut(at);
    const effects = route === "direct" ? engine.addToProfile("Daily", packId).report!.effects
      : engine.plugins.apply({ operations: [{ op: "add-member", profile: "profile:Daily", pack: `pack:${packId}` }] }).effects;
    assert.ok(saidEmpty(effects).some((line) => line.includes(at)), route);
    assert.deepEqual(fs.readdirSync(at), [], route);
    assert.equal(fs.existsSync(shared), true, route);
    putBack();
    assert.equal(fs.existsSync(path.join(at, triage)), false, route);
    engine.on("Daily");
    assert.equal(fs.readFileSync(path.join(at, triage), "utf8"), fs.readFileSync(shared, "utf8"), route);
    engine.restore();
    assert.deepEqual(agentFiles(home), original, route);
  }
});

// README.md: while an agent's folder cannot be opened, or one Packdeck wrote in is empty, it "goes by the skills and subagents it
// found there at the last switch before that". The same for a closed folder is checked in test/closed-folder-copies.test.ts.
test("a profile written again beside an emptied folder does not give the agent a second copy of a skill it has there", (t) => {
  const world = agentFolders(t);
  const { home, engine, skill, write } = world;
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  write("team/skills/code-review/SKILL.md", fs.readFileSync(path.join(home, ".claude/skills/code-review/SKILL.md"), "utf8"));
  const { id } = engine.add(path.join(home, "team"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", id);
  engine.on("Daily");
  const plugin = path.join(home, ".packdeck/generated/marketplace/plugins/pd-daily");
  const given = (name: string) => ["skills", "claude-skills"].filter((folder) => fs.existsSync(path.join(plugin, folder, name, "SKILL.md"))).length;
  assert.deepEqual([given("sprint-notes"), given("code-review")], [1, 0], "Claude Code loads its own");
  const putBack = dropOut(path.join(home, ".claude"));
  assert.equal(saidEmpty(engine.skillSwitch("sprint-notes", false, id).effects).length, 1);
  assert.deepEqual([given("sprint-notes"), given("code-review")], [0, 0]);
  putBack();
});

// Each kind of thing Packdeck takes out of an agent's folder or puts in it without a profile, alone in its folder and on a
// record of its own. turn switches it on or off; the translated server is only ever put in.
const kinds: Record<string, { folder: string; find: (world: World) => string; turn: (world: World, id: string, on: boolean) => unknown }> = {
  "a skill": { folder: ".grok", find: () => "release-notes", turn: ({ engine }, relativePath, enabled) => engine.toggleInstalledSkill({ packId: "installed:grok", relativePath, enabled }) },
  "a subagent": { folder: ".claude", find: ({ snapshot }) => snapshot().subagents.find((agent) => agent.name === "reviewer")!.id, turn: ({ engine }, id, on) => engine.toggleAgent(id, on, "claude") },
  "a command": { folder: ".claude", find: ({ snapshot }) => snapshot().commands.find((command) => command.name === "standup")!.id, turn: ({ engine }, id, on) => engine.toggleCommand(id, on) },
  "a hook": { folder: ".claude", find: ({ snapshot }) => snapshot().hooks.find((hook) => hook.command === "npm run lint")!.id, turn: ({ engine }, id, on) => engine.toggleHook(id, on) },
  "a tool server": { folder: ".codex", find: ({ snapshot }) => snapshot().mcpServers.find((server) => server.name === "docs")!.id, turn: ({ engine }, id, on) => engine.toggleMcpServer(id, on) },
};
test("the Grok duplicate setting is saved beside an emptied folder, which it names, and the fix it asks for applies it once the files are back", (t) => {
  const { home, engine, original } = prepared(t);
  const at = inHome(home, ".grok"), config = path.join(at, "config.toml");
  const putBack = dropOut(at);
  assert.deepEqual(engine.setGrokDedupeMode("disable-compat").effects.filter((line) => line.includes(at)), [`Packdeck found ${at} empty, so it saved the setting but changed nothing there. Once its files are back, run packdeck dedupe --fix. If you emptied it yourself, put any file in it first.`]);
  assert.equal(engine.grokDedupeMode(), "disable-compat");
  putBack();
  assert.doesNotMatch(fs.readFileSync(config, "utf8"), /\[compat\.claude\]/);
  engine.dedupe({ fix: true });
  assert.match(fs.readFileSync(config, "utf8"), /\[compat\.claude\]/);
  engine.restore();
  assert.deepEqual([...agentFiles(home)], [...original]);
});

for (const [kind, { folder, find, turn }] of Object.entries(kinds)) test(`${kind} switched off in a folder that was then emptied stays on record, and goes back once the folder's files are`, (t) => {
  const world = prepared(t, false);
  const { home, engine, original } = world;
  const at = path.join(home, folder);
  const id = find(world);
  turn(world, id, false);
  const off = agentFiles(home, []);
  const putBack = dropOut(at);
  const names = (error: Error) => error.message.includes(`Packdeck found ${at} empty`);
  assert.throws(() => turn(world, id, true), names);
  assert.equal(saidEmpty(engine.on("Daily").effects).length, 1);
  assert.equal(saidEmpty(engine.restore()).length, 1);
  putBack();
  assert.deepEqual([...agentFiles(home)].filter(([file]) => file.startsWith(`${folder}/`)), [...off].filter(([file]) => file.startsWith(`${folder}/`)));
  engine.restore();
  assert.deepEqual(agentFiles(home), original);
});

test("a tool server translated into a folder that was then emptied is taken out by Restore once the folder's files are back", (t) => {
  const { home, engine, original } = prepared(t, false);
  engine.applyMcpTranslation(linearSpec, engine.previewMcpTranslation(linearSpec).sha256);
  const putBack = dropOut(path.join(home, ".codex"));
  assert.equal(saidEmpty(engine.on("Daily").effects).length, 1);
  putBack();
  engine.restore();
  assert.deepEqual([...agentFiles(home)].filter(([file]) => file.startsWith(".codex/")), [...original].filter(([file]) => file.startsWith(".codex/")));
});

// A settings file made in the emptied folder would stop it reading as emptied, and the next switch or Restore would then
// lose the record of what is in the real one.
test("a tool server translated for every agent is not written in an emptied folder, which the preview names, and Restore leaves nothing behind once its files are back", (t) => {
  const targets: Record<string, string[]> = { ".claude": ["claude"], ".codex": ["codex"], ".grok": ["grok"], ".gemini": ["antigravity", "gemini-cli"], ".config/opencode": ["opencode"] };
  const all = Object.values(targets).flat().sort();
  for (const [folder, harnesses] of Object.entries(targets)) {
    const { home, engine, original } = prepared(t);
    const at = inHome(home, folder);
    engine.toggleInstalledSkill({ packId: "installed:opencode", relativePath: "migrations", enabled: false });
    const before = agentFiles(home, [folder]);
    const putBack = dropOut(at);
    const preview = engine.previewMcpTranslation(linearSpec);
    assert.deepEqual(preview.skipped.filter(({ harness }) => harnesses.includes(harness)), harnesses.map((harness) => ({ harness, reason: `Packdeck found ${at} empty` })), folder);
    engine.applyMcpTranslation(linearSpec, preview.sha256);
    assert.deepEqual(preview.writes.map(({ harness }) => harness).sort(), all.filter((harness) => !harnesses.includes(harness)), folder);
    assert.notDeepEqual(agentFiles(home, [folder]), before, `the other agents get the server beside ${folder}`);
    assert.equal(saidEmpty(engine.on("Release").effects).length, 1, folder);
    putBack();
    engine.restore();
    const own = (files: Map<string, string>) => [...files].filter(([file]) => file.startsWith(`${folder}/`));
    const restored = agentFiles(home);
    assert.deepEqual(own(restored), own(original), folder);
    assert.deepEqual([...restored].filter(([, text]) => text.includes(linearUrl)), [], `the server is gone from the other agents beside ${folder}`);
  }
});

// With every profile off Ask writes the one Codex setting itself, not through a profile's switch, so it has to refuse for
// the same reason. It offers a skill only when Codex is the one agent that switches it by a setting, and Grok Build and Pi
// switch the skills in ~/.agents/skills by a setting too, so those two are off here.
test("a skill Ask offers to switch off is refused by name while Codex's folder is emptied, and Restore leaves nothing behind once its files are back", async (t) => {
  const { home, homes, engine: first, original, snapshot } = prepared(t, false);
  first.toggleMcpServer(snapshot().mcpServers.find((server) => server.name === "docs")!.id, false);
  first.plugins.apply({ operations: ["grok", "pi"].map((id) => ({ op: "switch", id: `agent:${id}`, enabled: false })) });
  const engine = openEngine({ home: homes.packdeck, homes: defaultHomes(home), allowRoots: [home], registerWithCli: false, accountsHome: scratchFolder(t, "packdeck-accounts-") });
  const at = path.join(home, ".codex");
  const question = { conversation: null, text: "Which of my skills can go?", library: true };
  const request = await engine.converseRequest(question);
  const skill = request.targets.find((target) => target.name === "house-style")!.id;
  const answer = await engine.converseReply({ ...question, sha256: request.sha256, reply: { answer: "You can switch this one off.", suggestions: [{ action: "switch-off", skill }] } });
  const putBack = dropOut(at);
  const pressed = await engine.converseSuggestion({ conversation: answer.id, message: 1, suggestion: skill, decision: "switch-off" });
  assert.deepEqual(fs.readdirSync(at), []);
  assert.equal(pressed.applied, undefined);
  assert.ok(pressed.warning?.endsWith(`Packdeck found ${at} empty`), pressed.warning);
  assert.equal(saidEmpty(engine.on("Daily").effects).length, 1);
  putBack();
  engine.restore();
  assert.deepEqual(agentFiles(home), original);
});

test("a tool server is translated into an empty folder Packdeck has nothing in on record", (t) => {
  const { home, engine } = prepared(t, false);
  clear(path.join(home, ".codex"));
  const { sha256 } = engine.previewMcpTranslation(linearSpec);
  engine.applyMcpTranslation(linearSpec, sha256);
  assert.deepEqual(fs.readdirSync(path.join(home, ".codex")), ["config.toml"]);
});

// The copy alone is on record: in Grok Build's folder when a switch published it and could go no further, and in
// Antigravity's when an earlier version put it there, which Restore leaves in place.
for (const [agent, folder, settings] of [["Grok Build", ".grok", "config.toml"], ["Antigravity", ".gemini/config", "config.json"]]) {
  test(`a plugin copy is all Packdeck has on record in ${agent}'s folder, which is still left alone while it is empty`, (t) => {
    const { home, homes, engine } = prepared(t);
    const at = inHome(home, folder);
    const copy = path.join(at, "plugins", "pd-daily");
    if (agent === "Antigravity") fs.cpSync(path.join(homes.packdeck, "generated/marketplace/plugins/pd-daily"), copy, { recursive: true });
    const { key, custody } = grokCustodyOf(homes.packdeck, copy);
    const { files, ...state } = loadState(homes.packdeck);
    const { [path.join(at, settings)]: _dropped, ...others } = files;
    assert.equal(Object.keys(others).length, Object.keys(files).length - 1);
    saveState(homes.packdeck, { ...state, files: others, ...(agent === "Antigravity" && { antigravityCopies: { [key]: custody! } }) });
    fs.rmSync(path.join(at, settings));
    const inside = () => [...agentFiles(home)].filter(([file]) => file.startsWith(`${folder}/`));
    const before = inside();

    const putBack = dropOut(at);
    assert.equal(saidEmpty(engine.on("Release").effects).length, 1);
    assert.equal(saidEmpty(engine.restore()).length, 1);
    putBack();
    assert.deepEqual(inside(), before);
    engine.restore();
    assert.equal(fs.existsSync(copy), agent === "Antigravity");
  });
}

// Taking a yes back is saved before any plugin is written, so what the emptied folder's own copy still runs has to go once
// the folder is back.
test("a yes given or taken back beside Grok's emptied folder leaves it empty, and its copy follows once its files are back", (t) => {
  const world = prepared(t);
  const { home, engine, original, snapshot } = world;
  const hook = () => snapshot().hooks.find((item) => item.sourceKind === "library")!;
  const inGrok = () => [...agentFiles(home)].some(([file, text]) => file.startsWith(".grok/plugins/") && text.includes("changed-files.sh"));
  for (const yes of [true, false]) {
    const putBack = dropOut(path.join(home, ".grok"));
    const { effects } = yes ? engine.allowPart(hook().id, hook().approvalHash!) : engine.denyPart(hook().id);
    assert.equal(saidEmpty(effects).length, 1, effects.join("\n"));
    putBack();
    engine.off("Daily");
    engine.on("Daily");
    assert.equal(inGrok(), yes);
  }
  engine.restore();
  assert.deepEqual(agentFiles(home), original);
});
