// Intent: a finding while the app was made to show the other agents beside an agent's own folder it cannot open: every
// skill and profile switch, All off and Restore still refused for all of them. They must go on for the other agents, name
// the folder left out and keep Packdeck's record of what it wrote there. VISION.md: "When a file cannot be read or matched
// to Packdeck's record, Packdeck leaves it alone and says so."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv } from "../src/paths.ts";
import { loadProfiles } from "../src/store.ts";
import { agentFolders, closed, passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { linearSpec } from "./mcp-translate-fixture.ts";
import { scratchFolder } from "./scratch-folder.ts";

const skip = readsEverything || passesThrough;
const folders = [".claude", ".agents", ".codex", ".grok", ".gemini", ".gemini/config", ".cursor", ".pi", ".pi/agent", ".copilot", ".kimi", ".kimi-code", ".config", ".config/agents", ".config/opencode"];
// The folders not inside another one.
const outer = folders.filter((folder) => !folders.some((other) => folder.startsWith(`${other}/`)));
const inside = (folder: string, shut: string[]) => shut.some((other) => folder === other || folder.startsWith(`${other}/`));

// Every file and link outside the closed folders: in the home folder, but for Packdeck's own, and in the plugins Packdeck
// generates there for agents to load.
function filesOf(home: string, shut: string[] = []): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (at: string) => {
    for (const entry of fs.readdirSync(path.join(home, at), { withFileTypes: true })) {
      const name = path.posix.join(at, entry.name);
      if (name === ".packdeck" || inside(name, shut)) continue;
      if (entry.isDirectory()) walk(name);
      else files.set(name, (entry.isSymbolicLink() ? `link to ${fs.readlinkSync(path.join(home, name))}` : fs.readFileSync(path.join(home, name), "utf8")).replaceAll(home, "~"));
    }
  };
  walk("");
  if (fs.existsSync(path.join(home, ".packdeck/generated/marketplace"))) walk(".packdeck/generated/marketplace");
  return files;
}
// Restore leaves the plugins Packdeck generated in its own folder, where no agent is told to load them any more.
const agentFiles = (home: string, shut?: string[]) => new Map([...filesOf(home, shut)].filter(([name]) => !name.startsWith(".packdeck/")));

// Two library packs in a profile each, the first on, with a hook a person said yes to, and something of each kind Packdeck
// takes out of an agent's folder and puts back on Restore. The linked folders are kept in one folder of settings, as many
// people keep theirs, with a link to each.
function prepared(t: TestContext, linked: string[] = []) {
  const { home, engine, skill, snapshot } = agentFolders(t);
  if (linked.length) fs.mkdirSync(path.join(home, "dotfiles"));
  for (const folder of linked) {
    fs.renameSync(path.join(home, folder), path.join(home, "dotfiles", folder));
    fs.symlinkSync(path.join(home, "dotfiles", folder), path.join(home, folder));
  }
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  for (const folder of ["team/hooks", "team/.claude-plugin"]) fs.mkdirSync(path.join(home, folder));
  fs.writeFileSync(path.join(home, "team/.claude-plugin/plugin.json"), `${JSON.stringify({ name: "team", version: "1.0.0", description: "The team's skills" }, null, 2)}\n`);
  fs.writeFileSync(path.join(home, "team/hooks/hooks.json"), `${JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/changed-files.sh" }] }] } }, null, 2)}\n`);
  fs.writeFileSync(path.join(home, "team/hooks/changed-files.sh"), "#!/bin/sh\ngit diff --name-only main\n", { mode: 0o755 });
  skill("bugs/skills/triage", "Sorts new bugs by area");
  const original = filesOf(home);
  for (const [profile, folder] of [["Daily", "team"], ["Release", "bugs"]]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, engine.add(path.join(home, folder)).id);
  }
  snapshot();
  const hooks = engine.parts();
  assert.equal(hooks.length, 1);
  for (const part of hooks) engine.allowPart(part.id, (part as { hash: string }).hash);
  engine.on("Daily");
  engine.toggleHook(snapshot().hooks.find((hook) => hook.command === "npm run format")!.id, false);
  engine.toggleMcpServer(snapshot().mcpServers.find((server) => server.name === "docs")!.id, false);
  engine.toggleAgent(snapshot().subagents.find((agent) => agent.name === "reviewer")!.id, false, "claude");
  engine.toggleInstalledSkill({ packId: "installed:copilot", relativePath: "issue-triage", enabled: false });
  return { home, engine, original };
}
type World = ReturnType<typeof prepared>;

// What a switch and Restore say about each closed folder.
const LEFT = {
  switch: "so it changed nothing there and kept its record of what it wrote there. Once you can open that folder, switch again.",
  Restore: "so it restored nothing there and kept its record of what it wrote there; hooks and tool servers there may still run. Once you can open that folder, run Restore again.",
};

// Each switch the app and the command line offer. One of an installed skill needs the folders it names.
const switches: Array<{ name: string; needs?: string[]; moves?: string; run: (engine: World["engine"]) => string[] }> = [
  { name: "a profile on", run: (engine) => engine.on("Release").effects },
  { name: "a profile off", run: (engine) => engine.off("Daily").effects },
  { name: "a previewed switch", run: (engine) => {
    const operations = [{ op: "switch", id: "profile:Release", enabled: false }, { op: "switch", id: "profile:Daily", enabled: true }];
    return engine.plugins.apply({ operations }, engine.plugins.check({ operations }).digest).effects;
  } },
  { name: "a library skill off", run: (engine) => engine.skillSwitch("triage", false).effects },
  { name: "an installed skill off for one agent", needs: [".agents", ".codex"], run: (engine) => engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "house-style", harness: "codex", enabled: false }).effects },
  { name: "an installed skill off by moving it", needs: [".cursor"], moves: "refactor", run: (engine) => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "refactor", harness: "cursor", enabled: false }).effects },
  { name: "All off", run: (engine) => engine.allProfilesOff().effects },
];

// Bounded check of one rule on the real engine: whichever agents' own folders cannot be opened, each switch, All off and
// Restore changes the other agents' files exactly as with every folder open, says nothing more than it says then but for
// one line on each closed folder, and changes nothing inside those; once they open, a later switch leaves every file as if
// they had never been closed, and Restore puts each back as it was before Packdeck. Each of the fifteen folders is closed
// alone, all of them together but for each of the four agents a profile is turned on in, and two that are links into one
// closed folder.
test("whichever agents' own folders cannot be opened, every switch and Restore goes on for the other agents, names those folders and keeps the record of what is in them", { skip }, (t) => {
  const cases: Array<{ shut: string[]; linked?: string[] }> = [
    ...folders.map((folder) => ({ shut: [folder] })),
    ...[".claude", ".codex", ".grok", ".gemini"].map((open) => ({ shut: outer.filter((folder) => folder !== open) })),
    { shut: [".codex", ".grok"], linked: [".codex", ".grok"] },
  ];
  assert.equal(cases.length, 20);
  // The same steps with every folder open, for each choice of switches a case leaves out.
  const everyFolderOpen = new Map<string, Array<{ said: string[]; files: Map<string, string> }>>();
  for (const { shut, linked } of cases) {
    const label = `closed: ${shut.join(", ")}${linked ? " through links" : ""}`;
    const hidden = linked ? ["dotfiles"] : shut;
    const run = switches.filter(({ needs }) => !needs?.some((folder) => inside(folder, shut)));
    const key = [...run.map(({ name }) => name), ...linked ?? []].join();
    const steps = [...run.map((item) => item.run), (engine: World["engine"]) => engine.on("Release").effects, (engine: World["engine"]) => engine.restore()];
    if (!everyFolderOpen.has(key)) {
      const { home, engine } = prepared(t, linked);
      everyFolderOpen.set(key, steps.map((step) => ({ said: step(engine).map((line) => line.replaceAll(home, "~")), files: filesOf(home) })));
    }
    const expected = everyFolderOpen.get(key)!;
    const [later, restored] = expected.slice(-2);

    const { home, engine, original } = prepared(t, linked);
    const at = hidden.map((folder) => path.join(home, folder));
    const kept = () => new Map([...filesOf(home)].filter(([name]) => inside(name, hidden)));
    const lines = (what: string) => shut.map((folder) => `Packdeck could not open ~/${folder} (EACCES), ${what}`);
    const before = kept();
    closed(at, () => {
      for (const [index, { name, moves, run: step }] of run.entries()) {
        const more = step(engine).map((line) => line.replaceAll(home, "~")).filter((line) => !expected[index].said.includes(line));
        const links = moves ? shut.map((folder) => `Packdeck moved ${moves} out of its folder and could not check ~/${folder} for a link to it; such a link leads nowhere until you switch it back on`) : [];
        assert.deepEqual(more.sort(), [...links, ...lines(LEFT.switch)].sort(), `${name} says, ${label}`);
        assert.deepEqual(filesOf(home, hidden), new Map([...expected[index].files].filter(([file]) => !inside(file, hidden))), `${name}, ${label}`);
      }
    });
    assert.deepEqual(kept(), before, `inside the closed folders after the switches, ${label}`);

    engine.on("Release");
    assert.deepEqual(filesOf(home), later.files, `a later switch, opened again: ${label}`);

    const on = kept();
    closed(at, () => {
      const more = engine.restore().map((line) => line.replaceAll(home, "~")).filter((line) => !restored.said.includes(line));
      assert.deepEqual(more.filter((line) => line.endsWith("run Restore again.")).sort(), lines(LEFT.Restore).sort(), `Restore names, ${label}`);
      assert.deepEqual(more.filter((line) => !shut.some((folder) => line.includes(folder) && /EACCES|cannot be read/.test(line))), [], `Restore gives the reason for what it did not put back, ${label}`);
      assert.deepEqual(agentFiles(home, hidden), new Map([...original].filter(([file]) => !inside(file, hidden))), `Restore, ${label}`);
    });
    assert.deepEqual(kept(), on, `inside the closed folders after Restore, ${label}`);
    engine.restore();
    assert.deepEqual(agentFiles(home), original, `Restore, opened again: ${label}`);
  }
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

// Nothing is left to go on with, so these refuse, as they do for an agent that is not on this computer.
test("a switch asked for only in a closed folder, or only for its agent, names the folder and changes nothing", { skip }, (t) => {
  const { home, engine } = prepared(t);
  const at = path.join(home, ".claude");
  const before = filesOf(home);
  closed([at], () => {
    for (const [name, ask] of Object.entries({
      "a skill in it": () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: false }),
      "a skill in it by name": () => engine.skillSwitch("code-review", false),
      "skills in it, several at once": () => engine.toggleInstalledMany({ names: ["code-review"], pack: "installed:claude", enabled: false }),
      "skills in it by name, several at once": () => engine.toggleInstalledMany({ names: ["code-review"], enabled: false }),
      "another skill for its agent by name": () => engine.skillSwitch("house-style", false, undefined, { harness: "claude" }),
      "another skill for its agent": () => engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "house-style", harness: "claude", enabled: false }),
    })) assert.throws(ask, (error: Error) => error.message.includes(`could not open ${at} (EACCES)`), name);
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
  const codex = path.join(home, ".codex");
  let reopen: (() => void) | undefined;
  // Claude Code's settings are written before Codex's.
  onWrite = (file) => { if (inside(file, [codex])) reopen ??= denyRead(codex); };
  closed([path.join(home, ".pi")], () => {
    try {
      assert.throws(() => engine.on("Release"), (error: Error) => error.message.includes(codex));
    } finally {
      reopen?.();
    }
  });
  assert.ok(reopen, "the folder closed during the switch");
  onWrite = () => {};
  assert.deepEqual(filesOf(home), before);
  assert.deepEqual(snapshot().profiles.map((profile) => [profile.name, profile.on]), [["Daily", true], ["Release", false]]);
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

// Packdeck wrote nothing in the folder, so there is no file of its own there for a person to repair.
test("Restore says nothing more of a closed folder Packdeck never wrote in than that it could not open it", { skip }, (t) => {
  const { home, engine } = agentFolders(t);
  for (const folder of folders) {
    closed([path.join(home, folder)], () => {
      assert.deepEqual(engine.restore().map((line) => line.replaceAll(home, "~")), [`Packdeck could not open ~/${folder} (EACCES), ${LEFT.Restore}`]);
    });
  }
});
