// Intent: a report that the desktop app's Skills screen said nothing about a skill folder it could not open, though
// packdeck blind-spots named it. The app's snapshot must name the same folders. VISION.md: "When a file cannot be read or
// matched to Packdeck's record, Packdeck leaves it alone and says so."
// A later report: an agent's own folder that could not be opened, such as ~/.claude, left the app showing only the error
// and stopped packdeck blind-spots. Both must still show every other agent and name that folder.
// A third: with an agent's folder empty, as a drive that drops out leaves it, Home still counted the agent as having the
// profiles' skills. One Packdeck has something in on record is treated as a closed one, and named as empty.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { computeBlindSpots } from "../src/blind-spots.ts";
import { openEngine } from "../src/engine.ts";
import { agentName, HARNESSES } from "../src/harness-registry.ts";
import { computeLoadout, formatLoadoutText } from "../src/loadout.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, withCustomSkillRoots } from "../src/paths.ts";
import { agentFolders, closed, emptied, passesThrough } from "./agent-folders.ts";
import { tree } from "./build-draft-fixture.ts";
import { denyEntry, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { switchOffWays } from "./switch-off-ways.ts";

function setup(t: TestContext) {
  const home = scratchFolder(t, "packdeck-unopened-");
  const shared = path.join(home, "team");
  const homes = withCustomSkillRoots(defaultHomes(home), [{ id: "team", path: path.join(shared, "skills") }]);
  for (const home of [homes.packdeck, homes.claude, homes.codex, homes.cursor!]) fs.mkdirSync(home, { recursive: true });
  const root = (id: string) => homes.skillRoots.find((item) => item.id === id)!.path;
  const skill = (folder: string, name: string, description: string) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nRead the project's instructions first.\n`);
    return folder;
  };
  const link = (target: string, at: string) => {
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
    return at;
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [homes.userHome!], registerWithCli: false });
  const snapshot = () => createPanelRequests(engine)["packdeck.snapshot"]();
  const auditNames = () => computeBlindSpots(homes, homes.packdeck).warnings.filter((warning) => /^Could not open a folder in \S+ skills: /.test(warning.message)).map((warning) => warning.path).sort();
  return { homes, engine, shared, root, skill, link, snapshot, auditNames };
}

// Bounded check of one rule on the real scan: whichever skill folders cannot be opened, the app and packdeck blind-spots
// both name exactly those the scan reaches, a linked one also by its link, and every skill outside them stays listed.
// Every combination of the six folders below is tried, ending with all of them open again.
test("whichever of six skill folders cannot be opened, the app and packdeck blind-spots name the same ones and list every other skill", { skip: readsEverything }, (t) => {
  const { root, skill, link, snapshot, auditNames } = setup(t);
  const [claude, agents, cursor] = ["claude", "agents", "cursor"].map(root);
  const review = skill(path.join(claude, "code-review"), "code-review", "Reviews a pull request for regressions");
  const scripts = path.join(review, "scripts");
  fs.mkdirSync(scripts);
  fs.writeFileSync(path.join(scripts, "changed-files.sh"), "git diff --name-only main\n");
  const notes = skill(path.join(claude, "release-notes"), "release-notes", "Drafts release notes from merged pull requests");
  const style = skill(path.join(agents, "house-style"), "house-style", "Applies the team's writing style");
  const linked = link(style, path.join(claude, "house-style"));
  const suite = skill(path.join(cursor, "suite"), "suite", "Runs every check the project has");
  const lint = skill(path.join(suite, "lint"), "suite:lint", "Runs the linter alone");
  const folders = [notes, scripts, style, cursor, suite, lint];
  // Each skill with the folders that hold it.
  const skills: Array<[key: string, within: string[]]> = [
    ["installed:agents:house-style", [style]],
    ["installed:claude:code-review", []],
    ["installed:claude:house-style", [style]],
    ["installed:claude:release-notes", [notes]],
    ["installed:cursor:suite", [cursor, suite]],
    ["installed:cursor:suite/lint", [cursor, suite, lint]],
  ];
  const outer = new Map([[suite, [cursor]], [lint, [cursor, suite]]]);

  let tried = 0;
  for (let step = 2 ** folders.length - 1; step >= 0; step -= 1) {
    const shut = folders.filter((_, index) => step & (1 << index));
    const label = shut.map((folder) => path.basename(folder)).join(", ") || "none";
    const expected = shut.filter((folder) => !outer.get(folder)?.some((parent) => shut.includes(parent)));
    if (shut.includes(style)) expected.push(linked);
    closed(shut, () => {
      const { installed, unopenedFolders } = snapshot();
      assert.deepEqual(unopenedFolders.map((folder) => folder.path).sort(), expected.sort(), `the app, closed: ${label}`);
      for (const folder of unopenedFolders) assert.match(folder.code, /^(EACCES|EPERM)$/);
      assert.deepEqual(auditNames(), expected, `blind-spots, closed: ${label}`);
      assert.deepEqual(installed.map((item) => item.key).sort(), skills.filter(([, within]) => !within.some((folder) => shut.includes(folder))).map(([key]) => key), `listed, closed: ${label}`);
    });
    tried += 1;
  }
  assert.equal(tried, 64);
});

test("a skill link or skills folder that lies behind a closed folder is named, and a link that leads nowhere is not", {
  skip: readsEverything || (process.platform === "win32" && "Windows lets a path pass through a folder it may not list"),
}, (t) => {
  const { homes, shared, root, skill, link, snapshot, auditNames } = setup(t);
  const claude = root("claude");
  skill(path.join(claude, "code-review"), "code-review", "Reviews a pull request for regressions");
  skill(path.join(root("team"), "deploy-checks"), "deploy-checks", "Runs the checks a deploy needs");
  const linked = link(skill(path.join(shared, "drafts", "release-notes"), "release-notes", "Drafts release notes from merged pull requests"), path.join(claude, "release-notes"));
  link(path.join(homes.userHome!, "removed-skill"), path.join(claude, "removed-skill"));
  link(path.join(claude, "itself"), path.join(claude, "itself"));

  closed([shared], () => {
    const { installed, unopenedFolders } = snapshot();
    assert.deepEqual(unopenedFolders, [{ path: linked, code: "EACCES" }, { path: root("team"), code: "EACCES" }]);
    assert.deepEqual(auditNames(), [linked, root("team")].sort());
    assert.deepEqual(installed.map((item) => item.name), ["code-review"]);
  });
  const { installed, unopenedFolders } = snapshot();
  assert.deepEqual(unopenedFolders, []);
  assert.deepEqual(installed.map((item) => item.name).sort(), ["code-review", "deploy-checks", "release-notes"]);
});

// The copy published when a profile was switched on stays for agents to load, so a clash with another profile stays true.
test("a profile that is on and holds a skill in a closed folder keeps neither the app from opening and naming the folder nor a name clash from showing", { skip: readsEverything }, (t) => {
  const { engine, root, skill, snapshot } = setup(t);
  const review = skill(path.join(root("claude"), "code-review"), "code-review", "Reviews a pull request for regressions");
  skill(path.join(root("claude"), "release-notes"), "release-notes", "Drafts release notes from merged pull requests");
  skill(path.join(root("agents"), "code-review"), "code-review", "Reviews a pull request against the house rules");
  snapshot();
  for (const [profile, pack] of [["Daily", "installed:claude"], ["Review", "installed:agents"]]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, pack, "code-review");
    engine.on(profile);
  }

  closed([review], () => {
    const { installed, profiles, clashes, unopenedFolders } = snapshot();
    assert.deepEqual(unopenedFolders.map((folder) => folder.path), [review]);
    assert.deepEqual(installed.map((item) => item.key).sort(), ["installed:agents:code-review", "installed:claude:release-notes"]);
    assert.deepEqual(profiles.map((profile) => [profile.name, profile.on, profile.members.map((member) => member.skillName)]), [["Daily", true, ["code-review"]], ["Review", true, ["code-review"]]], "the profile still holds the skill");
    assert.deepEqual(clashes, [{ name: "code-review", profiles: ["Daily", "Review"] }]);
  });
  assert.deepEqual(snapshot().installed.map((item) => item.key).sort(), ["installed:agents:code-review", "installed:claude:code-review", "installed:claude:release-notes"]);
});

// Bounded check of one rule on the real scan: whichever agent folders cannot be opened, the app and packdeck blind-spots
// both name exactly those, one inside another only by the outer and one linked into a closed folder by its link, show
// everything outside them, and list nothing as used by an agent whose own folder is closed, save the MCP servers of
// ~/.claude.json, a file outside ~/.claude that can still be read. Every set of up to two of the fifteen folders is tried,
// all fifteen at once, and each of the eleven outer ones as a link into a closed folder. With one folder closed, each hook
// and subagent also opens with the agents it was listed with.
test("whichever agents' own folders cannot be opened, the app and packdeck blind-spots name exactly those, show every other agent and list nothing for an agent they cannot check", { skip: readsEverything || passesThrough }, (t) => {
  leavesOutAgents(t, false);
});

// The same rule and the same sets of folders, found empty instead.
test("whichever agents' own folders are found empty after Packdeck changed something in them, the app and packdeck blind-spots name exactly those, show every other agent and list nothing for an agent they cannot check", (t) => {
  leavesOutAgents(t, true);
});

function leavesOutAgents(t: TestContext, empty: boolean): void {
  const { home, homes, engine, skill, snapshot } = agentFolders(t);
  const folders = [".claude", ".agents", ".codex", ".grok", ".gemini", ".gemini/config", ".cursor", ".pi", ".pi/agent", ".copilot", ".kimi", ".kimi-code", ".config", ".config/agents", ".config/opencode"];
  const skills = {
    ".agents": "agents:house-style", ".claude": "claude:code-review", ".codex": "codex:deploy-checks", ".config/agents": "config-agents:onboarding",
    ".config/opencode": "opencode:migrations", ".copilot": "copilot:issue-triage", ".cursor": "cursor:refactor", ".gemini/config": "gemini:screenshots",
    ".grok": "grok:release-notes", ".kimi": "kimi:translate", ".kimi-code": "kimi-code:benchmarks", ".pi/agent": "pi:changelog",
  };
  // The folders any one of which shows that an agent is set up here.
  const agents: Record<string, string[]> = {
    antigravity: [".gemini/config"], claude: [".claude"], codex: [".codex"], copilot: [".copilot"], cursor: [".cursor"], "gemini-cli": [".gemini"],
    grok: [".grok"], kimi: [".kimi", ".kimi-code", ".config/agents"], opencode: [".config/opencode"], pi: [".pi/agent"],
  };
  // A closed settings folder can hide an agent's choice not to load another agent's hooks or shared subagents and skills.
  const rootFolders = new Map(Object.entries(skills).map(([folder, key]) => [key.split(":")[0], folder]));
  const sets = [[], ...folders.map((folder) => [folder]), ...folders.flatMap((one, index) => folders.slice(index + 1).map((two) => [one, two])), folders];

  // Puts something of each folder on Packdeck's record. The app can keep listing it, as off, while the folder is out of
  // reach, because the files of a skill Packdeck moved are in Packdeck's own folder.
  for (const [folder, key] of Object.entries(skills)) {
    skill(`${folder}/skills/glossary`, "Explains the words the project uses");
    engine.toggleInstalledSkill({ packId: `installed:${key.split(":")[0]}`, relativePath: "glossary", enabled: false });
  }
  const requests = createPanelRequests(engine);
  const { leave, code, warning, words } = empty
    ? { leave: emptied, code: "ENOENT", warning: "Found an agent's folder empty, though Packdeck changed something in it before", words: "[emptied] — Packdeck found this agent's folder empty, so what it loads is unknown" }
    : { leave: closed, code: "EACCES", warning: "Could not open an agent's folder: EACCES: permission denied", words: "[closed] — Packdeck could not open this agent's folder, so what it loads is unknown" };

  // closing is what is closed on disk when that is not the agents' folders themselves.
  const check = (shut: string[], closing = shut, label = `${empty ? "empty" : "closed"}: ${shut.join(", ") || "none"}`) => {
    const within = (folder: string) => shut.some((other) => folder === other || folder.startsWith(`${other}/`));
    const named = shut.filter((folder) => !shut.some((other) => folder.startsWith(`${other}/`))).map((folder) => path.join(home, folder)).sort();
    const open = Object.keys(agents).filter((id) => agents[id].some((folder) => !within(folder))).sort();
    const shownFor = (folder: string, readers: string[]) => within(folder) ? [] : readers.filter((id) => open.includes(id));
    leave(closing.map((folder) => path.join(home, folder)), () => {
      const app = snapshot();
      assert.deepEqual(app.unopenedFolders.map((folder) => folder.path).sort(), named, `the app names, ${label}`);
      assert.ok(app.unopenedFolders.every((folder) => folder.agentFolder && folder.code === code && Boolean(folder.emptied) === empty), label);
      assert.deepEqual(app.installed.map((item) => item.key).filter((key) => !key.endsWith(":glossary")).sort(), Object.entries(skills).filter(([folder]) => !within(folder)).map(([, key]) => `installed:${key}`).sort(), `the app's skills, ${label}`);
      assert.deepEqual(app.installed.flatMap((item) => item.states).filter((state) => !open.includes(state.harness)), [], `no skill is shown for an agent left out, ${label}`);
      const sharedReaders = ["claude", "codex", "antigravity", "grok", "cursor", "copilot", "kimi", "opencode"];
      assert.ok(app.hooks.every(({ rootId }) => rootId !== "agents"), `shared hooks are not listed, ${label}`);
      for (const [records, name, folder, readers] of [
        [app.hooks, "npm run lint", ".claude", ["claude", "grok"]], [app.hooks, "npm run format", ".cursor", ["cursor", "grok"]],
        [app.subagents, "reviewer", ".claude", ["claude", "grok"]], [app.subagents, "planner", ".cursor", ["cursor", "grok"]],
        [app.subagents, "researcher", ".agents", sharedReaders],
      ] as const) {
        const record = records.find((item) => ("command" in item && item.command) === name || item.name === name);
        assert.equal(Boolean(record), !within(folder), `${name} is shown, ${label}`);
        assert.deepEqual([record?.harnesses ?? [], record?.states.map((state) => state.harness) ?? []], [shownFor(folder, [...readers]), shownFor(folder, [...readers])], `the agents ${name} is shown for, ${label}`);
        if (record && shut.length < 2) assert.deepEqual(("command" in record ? requests["packdeck.hooks.read"](record).hook : requests["packdeck.agents.read"](record).agent).states, record.states, `${name} opens as it is listed, ${label}`);
      }
      assert.deepEqual(app.mcpServers.map((server) => [server.name, server.harnesses]).sort(), [...(within(".codex") ? [] : [["docs", ["codex"]]]), ["tracker", ["claude"]]], `the app's MCP servers, ${label}`);
      assert.deepEqual(app.agents.filter((agent) => agent.folderFound).map((agent) => agent.id).sort(), open, `the app's agents, ${label}`);
      const without = app.agents.filter((agent) => agent.folderClosed);
      assert.deepEqual(without.map((agent) => agent.id).sort(), Object.keys(agents).filter((id) => !open.includes(id)).sort(), `the agents the app leaves out, ${label}`);
      const outermost = (folder: string) => named.find((other) => within(folder) && `${path.join(home, folder)}/`.startsWith(`${other}/`))!;
      for (const { id, emptiedFolders } of without) assert.deepEqual(emptiedFolders?.toSorted(), empty ? [...new Set(agents[id].map(outermost))].sort() : undefined, `why the app leaves out ${id}, ${label}`);

      const audit = computeBlindSpots(homes, homes.packdeck);
      assert.deepEqual(audit.warnings.map((warning) => warning.path).sort(), named, `blind-spots names, ${label}`);
      assert.ok(audit.warnings.every(({ message }) => message === warning), label);
      // No agent reads every folder above, so each one that is open skips some.
      assert.deepEqual([...new Set(audit.skippedFolders.map((folder) => folder.harness))].sort(), open, `blind-spots' agents, ${label}`);

      const loadout = computeLoadout(homes, homes.packdeck);
      const text = formatLoadoutText(loadout);
      for (const agent of loadout.agents) {
        if (!open.includes(agent.harness)) {
          assert.deepEqual(agent.entries, [], `the loadout lists nothing for ${agent.harness}, ${label}`);
          assert.ok(text.includes(`${agent.display} ${words}\n`), `the loadout's text on ${agent.harness}, ${label}`);
          continue;
        }
        const reads = HARNESSES.find((spec) => spec.id === agent.harness)!.reads.flatMap((root) => rootFolders.get(root) ?? []);
        assert.deepEqual(agent.entries.filter((entry) => entry.kind === "skill" && entry.activeOnSession).map((entry) => entry.name).sort(), reads.filter((folder) => !within(folder)).map((folder) => skills[folder as keyof typeof skills].split(":")[1]).sort(), `the loadout of ${agent.harness}, ${label}`);
      }
    });
  };
  for (const shut of sets) check(shut);
  assert.equal(sets.length, 122);

  const outer = folders.filter((folder) => !folders.some((other) => folder.startsWith(`${other}/`)));
  assert.equal(outer.length, 11);
  fs.mkdirSync(path.join(home, "dotfiles"));
  for (const folder of outer) {
    const moved = path.join(home, "dotfiles", path.basename(folder));
    fs.renameSync(path.join(home, folder), moved);
    fs.symlinkSync(moved, path.join(home, folder));
    check([folder], ["dotfiles"], `${empty ? "empty" : "closed"}: where ${folder} links to`);
    fs.unlinkSync(path.join(home, folder));
    fs.renameSync(moved, path.join(home, folder));
  }
}

// Intent: the app may leave an agent out for an empty folder only when Packdeck has something in that folder on record. A
// change set that failed counts as that while Packdeck still has to undo it there, even when it was the first change of all.
test("an agent with an empty folder is counted until Packdeck has something in it on record, and left out also when that is only a failed change still to undo", (t) => {
  let beforeWrite = (_file: string) => {};
  const { home, engine, skill, snapshot } = agentFolders(t, { beforeWrite: (file) => beforeWrite(file) });
  const codex = path.join(home, ".codex");
  const seen = (id = "codex") => {
    const { agents, unopenedFolders } = snapshot();
    const { folderFound, emptiedFolders } = agents.find((agent) => agent.id === id)!;
    return { folderFound, emptiedFolders, named: unopenedFolders.map((folder) => folder.path) };
  };
  const counted = { folderFound: true, emptiedFolders: undefined, named: [] };
  emptied([codex], () => assert.deepEqual(seen(), counted));

  skill("bugs/skills/triage", "Sorts new bugs by area");
  engine.createProfile("Release");
  engine.addToProfile("Release", engine.add(path.join(home, "bugs")).id);
  // Claude Code's and Codex's settings are written first, then Antigravity's.
  beforeWrite = (file) => {
    if (!file.startsWith(path.join(home, ".gemini"))) return;
    beforeWrite = () => {};
    fs.renameSync(codex, `${codex}.away`);
    fs.mkdirSync(codex);
    throw new Error("the disk is full");
  };
  assert.throws(() => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Release", enabled: true }] }), /the disk is full/);
  assert.deepEqual(seen(), { folderFound: false, emptiedFolders: [codex], named: [codex] });
  emptied([path.join(home, ".copilot")], () => assert.deepEqual(seen("copilot"), { ...counted, named: [codex] }, "what is on record in Codex's folder says nothing of another agent's"));
  fs.rmdirSync(codex);
  fs.renameSync(`${codex}.away`, codex);
  assert.deepEqual(seen(), counted);
});

// Kimi Code also reads ~/.config/agents as its own, and that alone shows it is set up here.
test("an agent set up only through a skill folder of its own is left out by name when that folder is found empty", (t) => {
  const { home, engine, snapshot } = agentFolders(t);
  for (const folder of [".kimi", ".kimi-code"]) fs.rmSync(path.join(home, folder), { recursive: true });
  const kimi = () => snapshot().agents.filter((agent) => agent.id === "kimi").map(({ folderFound, emptiedFolders }) => ({ folderFound, emptiedFolders }));
  engine.toggleInstalledSkill({ packId: "installed:config-agents", relativePath: "onboarding", enabled: false });
  assert.deepEqual(kimi(), [{ folderFound: true, emptiedFolders: undefined }]);
  const own = path.join(home, ".config/agents");
  emptied([own], () => assert.deepEqual(kimi(), [{ folderFound: false, emptiedFolders: [own] }]));
});

// A review found this one named twice, once as closed and once as empty: its list of names opens, and is empty, but nothing
// tells whether anything is in it.
test("an empty folder of an agent's that Packdeck may list but not look inside is named once, as one it cannot open", { skip: readsEverything || passesThrough }, (t) => {
  const { home, homes, engine, snapshot } = agentFolders(t);
  engine.toggleInstalledSkill({ packId: "installed:codex", relativePath: "deploy-checks", enabled: false });
  const codex = path.join(home, ".codex");
  emptied([codex], () => {
    const reopen = denyEntry(codex);
    try {
      const { agents, unopenedFolders } = snapshot();
      assert.deepEqual(unopenedFolders, [{ path: codex, code: "EACCES", agentFolder: true }]);
      const { folderClosed, emptiedFolders } = agents.find((agent) => agent.id === "codex")!;
      assert.deepEqual({ folderClosed, emptiedFolders }, { folderClosed: true, emptiedFolders: undefined });
      assert.deepEqual(computeBlindSpots(homes, homes.packdeck).warnings, [{ path: codex, scope: "user", message: "Could not open an agent's folder: EACCES: permission denied" }]);
    } finally {
      reopen();
    }
  });
});

// A review found that looking for the empty folder behind such a link never ended, so nothing could be shown or switched.
// Each link leads back to its own name; the second only by its spelling, and the system finds no folder there at all.
test("an agent's folder that became a link back to itself is left out, and the app and a switch go on without it", { skip: process.platform === "win32" && "a folder link holds a full path there, so it cannot be spelled this way" }, (t) => {
  for (const [target, named] of [[".codex", [{ code: "ELOOP", agentFolder: true }]], ["drive/../.codex", []]] as const) {
    const { home, engine, snapshot } = agentFolders(t);
    const codex = path.join(home, ".codex");
    const off = () => snapshot().installed.filter((item) => item.states[0].status !== "on").map((item) => item.name).sort();
    engine.toggleInstalledSkill({ packId: "installed:codex", relativePath: "deploy-checks", enabled: false });
    fs.renameSync(codex, `${codex}.away`);
    fs.symlinkSync(target, codex);
    const { agents, unopenedFolders } = snapshot();
    assert.deepEqual(unopenedFolders, named.map((folder) => ({ path: codex, ...folder })), target);
    assert.deepEqual(agents.filter((agent) => !agent.folderFound).map((agent) => agent.id), ["codex"], target);
    engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: false });
    fs.unlinkSync(codex);
    fs.renameSync(`${codex}.away`, codex);
    assert.deepEqual(off(), ["code-review", "deploy-checks"], `what is off in both once Codex's folder is back, ${target}`);
  }
});

// Every folder Packdeck reads subagents from, each with a subagent's file and a folder that holds another. The app lists the
// second only where listed is true; the duplicate check reads it in all but ~/.agents/agents.
const SUBAGENT_FOLDERS = [
  { folder: ".claude/agents", file: "reviewer", inside: "release-notes" }, { folder: ".codex/agents", file: "sql-tuner", inside: "deploy-checker" },
  { folder: ".gemini/config/agents", file: "screenshot-checker", inside: "layout-checker", listed: true }, { folder: ".grok/agents", file: "log-reader", inside: "incident-writer" },
  { folder: ".grok/personas", file: "tutor", inside: "interviewer" }, { folder: ".pi/agent/agents", file: "changelog-writer", inside: "version-checker" },
  { folder: ".copilot/agents", file: "issue-sorter", inside: "label-checker" }, { folder: ".kimi/agents", file: "translator", inside: "glossary-keeper" },
  { folder: ".kimi-code/agents", file: "benchmarker", inside: "profiler" }, { folder: ".config/opencode/agents", file: "migration-writer", inside: "schema-checker" },
  { folder: ".config/opencode/agent", file: "test-writer", inside: "fixture-writer" }, { folder: ".cursor/agents", file: "planner", inside: "refactorer" },
  { folder: ".agents/agents", file: "researcher", inside: "librarian", listed: true },
];

function subagentFolders(t: TestContext) {
  const { home, homes, snapshot } = agentFolders(t);
  const subagent = (file: string, name: string) => {
    fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    fs.writeFileSync(path.join(home, file), `---\nname: ${name}\ndescription: Works on one part of a project\n---\n\nName each file you read.\n`);
  };
  for (const { folder } of SUBAGENT_FOLDERS) fs.rmSync(path.join(home, folder), { recursive: true, force: true });
  for (const { folder, file, inside } of SUBAGENT_FOLDERS) {
    subagent(`${folder}/${file}.md`, file);
    subagent(`${folder}/${inside}/agent.md`, inside);
  }
  const namedBy = (audit: ReturnType<typeof computeBlindSpots>) => audit.warnings.map((warning) => {
    assert.equal(warning.message, "Could not open a subagent folder: EACCES: permission denied");
    return warning.path!;
  }).sort();
  const audit = () => computeBlindSpots(homes, homes.packdeck);
  return { home, snapshot, subagent, audit, namedBy };
}

// Intent: a report that a folder inside an agent's agents folder that could not be opened, such as ~/.claude/agents/reviewer,
// stopped the app and packdeck blind-spots. Both must show everything else and name that folder.
// Bounded check of one rule on the real scan: whichever subagent folders, or folders inside them, cannot be opened, the app
// and packdeck blind-spots both name exactly those, one inside another only by the outer, and show everything outside them.
// Every set of up to two of the thirteen inner folders is tried, each of the thirteen subagent folders alone and with the
// folder inside it, and all twenty-six at once.
test("whichever subagent folders, or folders inside them, cannot be opened, the app and packdeck blind-spots name exactly those and show everything else", { skip: readsEverything || passesThrough }, (t) => {
  const { home, snapshot, audit, namedBy } = subagentFolders(t);
  const inner = SUBAGENT_FOLDERS.map(({ folder, inside }) => `${folder}/${inside}`);
  const outer = SUBAGENT_FOLDERS.map(({ folder }) => folder);
  const sets = [
    [], ...inner.map((folder) => [folder]), ...inner.flatMap((one, index) => inner.slice(index + 1).map((two) => [one, two])),
    ...outer.map((folder) => [folder]), ...outer.map((folder, index) => [folder, inner[index]]), [...outer, ...inner],
  ];
  assert.equal(sets.length, 119);
  const others = (app: ReturnType<typeof snapshot>, { warnings: _, generatedAt: _at, ...findings }: ReturnType<typeof audit>) => ({
    skills: app.installed.map((item) => item.key), hooks: app.hooks.map((hook) => [hook.id, hook.harnesses]), servers: app.mcpServers.map((server) => [server.name, server.harnesses]), agents: app.agents, findings,
  });
  const open = others(snapshot(), audit());
  assert.deepEqual([open.skills.length, open.hooks.length, open.servers.length], [12, 2, 2]);

  for (const shut of sets) {
    const label = `closed: ${shut.join(", ") || "none"}`;
    const within = (folder: string) => shut.some((other) => folder === other || folder.startsWith(`${other}/`));
    const named = shut.filter((folder) => !shut.some((other) => folder.startsWith(`${other}/`))).map((folder) => path.join(home, folder)).sort();
    closed(shut.map((folder) => path.join(home, folder)), () => {
      const app = snapshot();
      const blind = audit();
      assert.deepEqual([...app.unopenedFolders].sort((a, b) => a.path < b.path ? -1 : 1), named.map((folder) => ({ path: folder, code: "EACCES", subagentFolder: true })), `the app names, ${label}`);
      assert.deepEqual(namedBy(blind), named, `blind-spots names, ${label}`);
      assert.deepEqual(app.subagents.map((agent) => agent.name).sort(), SUBAGENT_FOLDERS.flatMap(({ folder, file, inside, listed }) => [
        ...(within(folder) ? [] : [file]), ...(listed && !within(`${folder}/${inside}`) ? [inside] : []),
      ]).sort(), `the app's subagents, ${label}`);
      assert.deepEqual(others(app, blind), open, `everything else, ${label}`);
    });
  }
});

test("a subagent folder is named by its link, inside a closed agent's folder only by that folder, and not when it leads nowhere or can still be read", { skip: readsEverything || passesThrough }, (t) => {
  const { home, snapshot, subagent, audit, namedBy } = subagentFolders(t);
  const at = (folder: string) => path.join(home, folder);
  subagent("team/subagents/onboarding/agent.md", "onboarding");
  subagent("team/subagents/handbook.md", "handbook");
  subagent(".claude/agents/.retired/agent.md", "retired");
  fs.symlinkSync(at("team/subagents/onboarding"), at(".claude/agents/onboarding"));
  fs.symlinkSync(at("team/subagents/handbook.md"), at(".claude/agents/handbook.md"));
  fs.symlinkSync(at("removed"), at(".claude/agents/removed"));
  fs.symlinkSync(at(".claude/agents/itself"), at(".claude/agents/itself"));
  const names = () => [snapshot().unopenedFolders.map((folder) => folder.path).sort(), namedBy(audit())];
  assert.deepEqual(names(), [[], []]);
  for (const [shut, named] of [
    [["team/subagents/onboarding"], [".claude/agents/onboarding"]],
    [["team"], [".claude/agents/onboarding"]],
    [[".claude/agents/.retired"], [".claude/agents/.retired"]],
  ]) {
    closed(shut.map(at), () => assert.deepEqual(names(), [named.map(at), named.map(at)], `closed: ${shut}`));
  }
  closed([at(".claude"), at(".claude/agents/release-notes")], () => {
    assert.deepEqual([snapshot().unopenedFolders.map((folder) => folder.path), audit().warnings.map((warning) => warning.path)], [[at(".claude")], [at(".claude")]]);
  });
  // Listing and entering a folder are two permissions, and Packdeck needs each somewhere: it lists the subagent folder and
  // only looks for agent.md in a folder inside it.
  for (const [mode, folder, named] of [
    [0o444, ".claude/agents", true], [0o111, ".claude/agents", true], [0o444, ".claude/agents/release-notes", true], [0o111, ".claude/agents/release-notes", false],
  ] as const) {
    fs.chmodSync(at(folder), mode);
    try {
      assert.deepEqual(names(), named ? [[at(folder)], [at(folder)]] : [[], []], `${folder} at mode ${mode.toString(8)}`);
    } finally {
      fs.chmodSync(at(folder), 0o755);
    }
  }
});

// Every folder Packdeck reads hooks or commands from, each with a file. Where Packdeck also looks in the folders inside it,
// one of those holds another. The app lists a hook or command from every file but those marked unlisted: the first is a
// script that Claude Code's settings may start, and only the duplicate check reads the second.
const HOOK_AND_COMMAND_FOLDERS: Array<{ folder: string; file: string; inside?: string; unlisted?: true }> = [
  { folder: ".claude/hooks", file: "format.sh", unlisted: true }, { folder: ".config/opencode/hooks", file: "format.json", unlisted: true },
  { folder: ".grok/hooks", file: "deploy.json" }, { folder: ".codex/hooks", file: "notify.sh" },
  { folder: ".copilot/hooks", file: "label.sh" }, { folder: ".kimi/hooks", file: "translate.sh" }, { folder: ".kimi-code/hooks", file: "benchmark.sh" },
  { folder: ".cursor/hooks", file: "lint.sh" },
  { folder: ".pi/agent/extensions", file: "status.ts", inside: "review/index.ts" }, { folder: ".config/opencode/plugins", file: "notify.js", inside: "guard/index.ts" },
  { folder: ".claude/commands", file: "release.md", inside: "git/commit.md" }, { folder: ".grok/commands", file: "triage.md", inside: "logs/tail.md" },
  { folder: ".cursor/commands", file: "explain.md", inside: "docs/outline.md" }, { folder: ".pi/agent/prompts", file: "summarize.md", inside: "issues/label.md" },
  { folder: ".config/opencode/commands", file: "migrate.md", inside: "db/seed.md" },
];

function hookAndCommandFolders(t: TestContext) {
  const { home, homes, snapshot } = agentFolders(t);
  const at = (file: string) => path.join(home, file);
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(at(file)), { recursive: true });
    fs.writeFileSync(at(file), text);
  };
  for (const { folder, file, inside } of HOOK_AND_COMMAND_FOLDERS) for (const name of inside ? [file, inside] : [file]) {
    write(`${folder}/${name}`, name.endsWith(".json") ? JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `npm run ${path.parse(name).name}` }] }] } })
      : name.endsWith(".md") ? `---\ndescription: Works on ${path.parse(name).name}\n---\n\nName each file you read.\n`
      : name.endsWith(".sh") ? "#!/bin/sh\nprintf 'done\\n'\n" : "export default () => {};\n");
  }
  // What the app and packdeck blind-spots each name, by path from the home folder.
  const names = (app = snapshot(), agentHomes = homes) => {
    const { warnings, generatedAt: _, ...findings } = computeBlindSpots(agentHomes, homes.packdeck);
    return {
      app, findings,
      named: app.unopenedFolders.map(({ path: folder, ...rest }) => ({ path: path.relative(home, folder), ...rest })).sort((a, b) => a.path < b.path ? -1 : 1),
      warned: warnings.map((warning) => [path.relative(home, warning.path ?? ""), warning.message]).sort(),
    };
  };
  return { home, homes, at, write, names };
}

// What both must say of the given hook and command folders, and of nothing else.
const isCommands = (folder: string) => /\/(?:commands|prompts)(?:\/|$)/.test(folder);
const saysOf = (folders: string[]) => ({
  named: [...folders].sort().map((folder) => ({ path: folder, code: "EACCES", ...(isCommands(folder) ? { commandFolder: true } : { hookFolder: true }) })),
  warned: [...folders].sort().map((folder) => [folder, `Could not open a ${isCommands(folder) ? "command" : "hook"} folder: EACCES: permission denied`]),
});

// Intent: a review of the subagent folders above found that a closed folder of hooks or commands, such as ~/.grok/hooks or
// ~/.claude/commands, left what it holds out of the app and packdeck blind-spots with nothing saying so. Both must name that
// folder and still show everything else.
// Bounded check of one rule on the real scans: whichever folders of hooks or commands, or folders inside them, cannot be
// opened, the app and packdeck blind-spots both name exactly those, one inside another only by the outer, and show
// everything outside them. Each of the twenty-two folders is tried alone, every two of the seven inner ones, each inner one
// with the one around it, and all at once.
test("whichever hook or command folders, or folders inside them, cannot be opened, the app and packdeck blind-spots name exactly those and show everything else", { skip: readsEverything || passesThrough }, (t) => {
  const { home, at, names } = hookAndCommandFolders(t);
  const nested = HOOK_AND_COMMAND_FOLDERS.flatMap(({ folder, inside }) => inside ? [[folder, `${folder}/${path.dirname(inside)}`]] : []);
  const inner = nested.map(([, folder]) => folder);
  const folders = [...HOOK_AND_COMMAND_FOLDERS.map(({ folder }) => folder), ...inner];
  const sets = [[], ...folders.map((folder) => [folder]), ...inner.flatMap((one, index) => inner.slice(index + 1).map((two) => [one, two])), ...nested, folders];
  assert.equal(sets.length, 52);
  const files = [".claude/settings.json", ".cursor/hooks.json", ...HOOK_AND_COMMAND_FOLDERS.flatMap(({ folder, file, inside, unlisted }) => unlisted ? [] : [file, ...(inside ? [inside] : [])].map((name) => `${folder}/${name}`))].sort();
  const others = ({ app, findings }: ReturnType<typeof names>) => ({
    skills: app.installed.map((item) => item.key), subagents: app.subagents.map((agent) => [agent.id, agent.harnesses]), servers: app.mcpServers.map((server) => [server.name, server.harnesses]), agents: app.agents, findings,
  });
  const open = names();
  assert.deepEqual([open.app.installed.length, open.app.subagents.length, open.app.mcpServers.length], [12, 3, 2]);
  const agentsOf = new Map([...open.app.hooks, ...open.app.commands].map((item) => [item.id, item.harnesses]));

  for (const shut of sets) {
    const label = `closed: ${shut.join(", ") || "none"}`;
    const within = (file: string) => shut.some((folder) => file.startsWith(`${folder}/`));
    closed(shut.map(at), () => {
      const now = names();
      assert.deepEqual({ named: now.named, warned: now.warned }, saysOf(shut.filter((folder) => !within(folder))), label);
      const listed = [...now.app.hooks, ...now.app.commands];
      // An OpenCode plugin that is a folder is listed by that folder.
      assert.deepEqual(listed.map((item) => path.relative(home, item.sourceFile).replace(/\/guard$/, "/guard/index.ts")).sort(), files.filter((file) => !within(file)), `the app's hooks and commands, ${label}`);
      for (const item of listed) assert.deepEqual(item.harnesses, agentsOf.get(item.id), `the agents ${item.id} is shown for, ${label}`);
      assert.deepEqual(others(now), others(open), `everything else, ${label}`);
    });
  }
});

test("a hook or command folder is named by its link, inside a closed agent's folder only by that folder, once for two agents that share it, and not when nothing in it is missing", { skip: readsEverything || passesThrough }, (t) => {
  const { homes, at, write, names } = hookAndCommandFolders(t);
  const link = (target: string, from: string) => fs.symlinkSync(at(target), at(from));
  const says = () => { const { named, warned } = names(); return { named, warned }; };
  write(".pi/agent/extensions/bundle/package.json", JSON.stringify({ name: "bundle", pi: { extensions: ["./dist/pi/main.js"] } }));
  write(".pi/agent/extensions/bundle/dist/pi/main.js", "export default () => {};\n");
  write("team/review/index.ts", "export default () => {};\n");
  write("team/commands/deploy.md", "Deploy the current branch.\n");
  fs.renameSync(at(".copilot/hooks"), at("team/hooks"));
  link("team/hooks", ".copilot/hooks");
  link("team/review", ".pi/agent/extensions/team-review");
  link("team/review", ".config/opencode/plugins/team-review");
  // Packdeck lists nothing from any of these, whether or not they can be opened.
  fs.renameSync(at(".grok/commands"), at("team/grok-commands"));
  link("team/grok-commands", ".grok/commands");
  link("team/commands", ".claude/commands/team");
  link("removed", ".pi/agent/extensions/removed");
  link(".pi/agent/extensions/itself", ".pi/agent/extensions/itself");
  for (const file of [".gemini/config/hooks/screenshot.sh", ".codex/hooks/lib/shared.sh", ".pi/agent/extensions/node_modules/index.ts", ".pi/agent/extensions/.retired/index.ts"]) write(file, "exit 0\n");
  assert.deepEqual(says(), saysOf([]));

  const linked = [".config/opencode/plugins/team-review", ".copilot/hooks", ".pi/agent/extensions/team-review"];
  for (const [shut, named] of [
    [["team/hooks"], [".copilot/hooks"]], [["team/review"], linked.filter((folder) => folder !== ".copilot/hooks")], [["team"], linked],
    [["team/grok-commands", "team/commands", ".gemini/config/hooks", ".codex/hooks/lib", ".pi/agent/extensions/node_modules", ".pi/agent/extensions/.retired"], []],
    [[".pi/agent/extensions/bundle/dist/pi"], [".pi/agent/extensions/bundle/dist/pi"]], [[".pi/agent/extensions/bundle/dist"], [".pi/agent/extensions/bundle/dist"]],
  ]) closed(shut.map(at), () => assert.deepEqual(says(), saysOf(named), `closed: ${shut}`));

  closed([".claude", ".claude/commands", ".claude/hooks"].map(at), () => assert.deepEqual(says(), {
    named: [{ path: ".claude", code: "EACCES", agentFolder: true }], warned: [[".claude", "Could not open an agent's folder: EACCES: permission denied"]],
  }));
  closed([at(".kimi/hooks")], () => {
    const shared = { ...homes, kimiCode: homes.kimi };
    const engine = openEngine({ home: homes.packdeck, homes: shared, allowRoots: [homes.userHome!], registerWithCli: false });
    const { named, warned } = names(createPanelRequests(engine)["packdeck.snapshot"](), shared);
    assert.deepEqual({ named, warned }, saysOf([".kimi/hooks"]));
  });

  // Listing and entering a folder are two permissions. Packdeck needs both where it lists a folder, and only the second
  // where it opens a file by a name it already knows.
  const opensByName = [".claude/hooks", ".pi/agent/extensions/review", ".config/opencode/plugins/guard"];
  for (const folder of [...opensByName, ".grok/hooks", ".config/opencode/hooks", ".pi/agent/extensions", ".config/opencode/plugins", ".claude/commands", ".claude/commands/git"]) for (const mode of [0o444, 0o111]) {
    fs.chmodSync(at(folder), mode);
    try {
      assert.deepEqual(says(), saysOf(mode === 0o111 && opensByName.includes(folder) ? [] : [folder]), `${folder} at mode ${mode.toString(8)}`);
    } finally {
      fs.chmodSync(at(folder), 0o755);
    }
  }
});

// Intent: a report that the app showed only an error and no skill when Grok Build's plugins folder was closed while any
// agent still listed a plugin that Packdeck wrote for a profile. The app must keep showing everything it can read and name
// what it could not check, and a write beside that folder must refuse as before.
function pluginFolders(t: TestContext) {
  const { home, homes, engine, write, skill, snapshot } = agentFolders(t);
  const at = (file: string) => path.join(home, file);
  const settings = JSON.parse(fs.readFileSync(at(".claude/settings.json"), "utf8"));
  // Each way a profile's plugin is listed. pd-daily@packdeck is the name Packdeck gives the plugin of a profile Daily.
  const lists = {
    catalog: () => write(".claude/plugins/installed_plugins.json", JSON.stringify({ version: 2, plugins: { "pd-daily@packdeck": [{ scope: "user", installPath: at(".claude/plugins/cache/packdeck/pd-daily/1.0.0"), version: "1.0.0" }] } })),
    settings: () => write(".claude/settings.json", JSON.stringify({ ...settings, enabledPlugins: { "pd-daily@packdeck": true } })),
    "profile off": () => {
      snapshot();
      engine.createProfile("Daily");
      engine.addToProfile("Daily", "installed:claude", "code-review");
    },
    "profile on": () => {
      lists["profile off"]();
      engine.on("Daily");
    },
  };
  for (const folder of PLUGIN_FOLDERS) fs.mkdirSync(at(folder), { recursive: true });
  write(".claude/commands/changes.md", "List each merged change.\n");
  return { home, homes, engine, at, write, skill, snapshot, lists };
}
const PLUGIN_FOLDERS = [".claude/plugins", ".codex/plugins", ".grok/plugins", ".gemini/config/plugins"];
const byPath = <T extends { path: string }>(items: T[]): T[] => items.sort((a, b) => a.path.localeCompare(b.path));
const GROK_PLUGINS = { path: ".grok/plugins", code: "EACCES", pluginFolder: true };
const ANTIGRAVITY_PLUGINS = { path: ".gemini/config/plugins", code: "EACCES", pluginFolder: true, switchesGoOn: true };
const CODEX_PLUGINS = { path: ".codex/plugins", code: "EACCES", pluginFolder: true, switchesGoOn: true };

// Bounded check of one rule on the real scans: whichever agents' plugins folders cannot be opened and wherever a profile's
// plugin is listed, the app shows every skill, hook, subagent, tool server and command that it shows with all of them open,
// names each folder exactly when it is closed and its agent may load such a plugin from it, and claims nothing about a plugin
// there that it could not look up. Every set of the four folders is tried with each of six lists.
test("whichever agents' plugins folders cannot be opened and wherever a profile's plugin is listed, the app shows everything else and names each folder where it could not look for that plugin", { skip: readsEverything || passesThrough }, (t) => {
  const listed: Array<Array<keyof ReturnType<typeof pluginFolders>["lists"]>> = [[], ["catalog"], ["settings"], ["profile off"], ["profile on"], ["catalog", "settings", "profile off"]];
  let tried = 0;
  for (const ways of listed) {
    const { home, homes, at, snapshot, lists } = pluginFolders(t);
    for (const way of ways) lists[way]();
    const shows = ({ installed, hooks, subagents, mcpServers, commands, profiles }: ReturnType<typeof snapshot>) => ({
      skills: installed.map((item) => item.name).sort(), hooks: hooks.map((hook) => hook.command).sort(), subagents: subagents.map((agent) => agent.name).sort(),
      servers: mcpServers.map((server) => server.name).sort(), commands: commands.map((command) => command.name), profiles: profiles.map((profile) => [profile.name, profile.on]),
    });
    const everything = {
      skills: ["benchmarks", "changelog", "code-review", "deploy-checks", "house-style", "issue-triage", "migrations", "onboarding", "refactor", "release-notes", "screenshots", "translate"],
      hooks: ["npm run format", "npm run lint"], subagents: ["planner", "researcher", "reviewer"], servers: ["docs", "tracker"], commands: ["changes"],
      profiles: ways.includes("profile on") ? [["Daily", true]] : ways.includes("profile off") ? [["Daily", false]] : [],
    };
    for (let step = 2 ** PLUGIN_FOLDERS.length - 1; step >= 0; step -= 1) {
      const shut = PLUGIN_FOLDERS.filter((_, index) => step & (1 << index));
      const label = `listed by: ${ways.join(", ") || "none"}; closed: ${shut.join(", ") || "none"}`;
      // Claude Code's catalog lies in its own plugins folder, so with that one closed nothing says a plugin is listed there.
      const known = ways.filter((way) => way !== "catalog" || !shut.includes(".claude/plugins"));
      const grokShut = shut.includes(".grok/plugins");
      // Claude Code loads a profile's plugin from Packdeck's own folder, Codex only that of a profile that is on, and
      // Antigravity whatever an earlier version left there.
      const on = ways.includes("profile on");
      const named = [
        ...(grokShut && known.length ? [GROK_PLUGINS] : []),
        ...(shut.includes(ANTIGRAVITY_PLUGINS.path) && (on || ways.includes("profile off")) ? [ANTIGRAVITY_PLUGINS] : []),
        ...(shut.includes(CODEX_PLUGINS.path) && on ? [CODEX_PLUGINS] : []),
      ];
      closed(shut.map(at), () => {
        const app = snapshot();
        assert.deepEqual(shows(app), everything, `everything else, ${label}`);
        assert.deepEqual(byPath(app.unopenedFolders.map((folder) => ({ ...folder, path: path.relative(home, folder.path) }))), byPath(named), `named, ${label}`);
        const claims = app.dedupe.warnings.filter(({ code }) => code === "grok-foreign-plugin" || code === "claude-fallback-plugin").map(({ code }) => code);
        // Grok Build also loads what Claude Code has installed, so one of a profile that is off shows as a leak.
        const leaks = !grokShut && known.some((way) => way === "catalog" || way === "settings");
        assert.deepEqual(claims, leaks ? ["claude-fallback-plugin"] : [], `claimed of Grok Build, ${label}`);
        // The loadout looks for profile plugins even with no profile saved, so a renamed or deleted profile's Antigravity copy is checked.
        const warned = computeBlindSpots(homes, homes.packdeck).warnings.filter(({ path: folder, message }) => PLUGIN_FOLDERS.some((name) => folder === at(name)) || /scan hooks/.test(message));
        const blindSpots = [
          ...named.map((folder) => ({ path: folder.path, message: "Could not open a plugins folder: EACCES: permission denied" })),
          ...(!named.some((folder) => folder.path === ANTIGRAVITY_PLUGINS.path) && shut.includes(ANTIGRAVITY_PLUGINS.path)
            ? [{ path: ANTIGRAVITY_PLUGINS.path, message: "Could not be listed (EACCES)" }]
            : []),
        ];
        assert.deepEqual(byPath(warned.map(({ path: folder, message }) => ({ path: path.relative(home, folder ?? ""), message }))), byPath(blindSpots), `blind-spots, ${label}`);
      });
      tried += 1;
    }
  }
  assert.equal(tried, 96);
});

test("Grok Build's plugins folder is named by its link and when something else is in its place, not when a plugin can still be looked up or when Grok Build's own folder is closed", { skip: readsEverything || passesThrough }, (t) => {
  const { home, at, lists, snapshot } = pluginFolders(t);
  lists["profile off"]();
  const grok = at(".grok/plugins");
  const named = () => snapshot().unopenedFolders.map((folder) => ({ ...folder, path: path.relative(home, folder.path) }));
  // Entering a folder is enough to look up a name in it, and listing it is not.
  for (const [mode, expected] of [[0o111, []], [0o444, [GROK_PLUGINS]]] as const) {
    fs.chmodSync(grok, mode);
    try {
      assert.deepEqual(named(), expected, `mode ${mode.toString(8)}`);
    } finally {
      fs.chmodSync(grok, 0o755);
    }
  }
  closed([at(".grok"), grok], () => assert.deepEqual(named(), [{ path: ".grok", code: "EACCES", agentFolder: true }]));

  fs.rmdirSync(grok);
  fs.mkdirSync(at("team/plugins"), { recursive: true });
  fs.symlinkSync(at("team/plugins"), grok);
  closed([at("team")], () => assert.deepEqual(named(), [GROK_PLUGINS], "a link into a closed folder"));
  assert.deepEqual(named(), [], "a link that can be followed");
  fs.rmSync(at("team"), { recursive: true });
  assert.deepEqual(named(), [], "a link that leads nowhere");
  fs.unlinkSync(grok);
  fs.symlinkSync(grok, grok);
  assert.deepEqual(named(), [{ ...GROK_PLUGINS, code: "ELOOP" }], "a link to itself");
  fs.unlinkSync(grok);
  fs.writeFileSync(grok, "");
  assert.deepEqual(named(), [{ ...GROK_PLUGINS, code: "ENOTDIR" }], "a file in its place");
});

// Bounded check of one rule on the real engine: while Grok Build's plugins folder cannot be opened, switching a profile on,
// or a skill or an agent's hook off while a profile is on, is refused by that folder's name and changes no agent's file,
// wherever a profile's plugin is listed. The app now shows these switches beside that folder, so it is opened before each one.
test("with Grok Build's plugins folder closed, a switch that has to look in it is refused and changes no agent's file, wherever a profile's plugin is listed", { skip: readsEverything || passesThrough }, (t) => {
  for (const ways of [[], ["catalog"], ["settings"], ["profile off"], ["profile on"], ["catalog", "settings", "profile off"]] as const) {
    const { home, engine, at, snapshot, lists } = pluginFolders(t);
    for (const way of ways) lists[way]();
    const label = `listed by: ${ways.join(", ") || "none"}`;
    snapshot();
    engine.createProfile("Release");
    engine.addToProfile("Release", "installed:grok", "release-notes");
    const files = () => [...tree(home, ".packdeck")];
    const on = () => snapshot().profiles.map((profile) => [profile.name, profile.on]);
    const before = { files: files(), on: on() };
    closed([at(".grok/plugins")], () => {
      const { hooks, installed } = snapshot();
      const lint = hooks.find((hook) => hook.command === "npm run lint")!;
      const { packId, relativePath } = installed.find((item) => item.name === "deploy-checks")!;
      for (const [name, turn] of Object.entries({
        "a profile on": () => engine.on("Release"),
        ...((ways as readonly string[]).includes("profile on") ? {
          "a skill off": () => engine.toggleInstalledSkill({ packId, relativePath, enabled: false }),
          "a hook off": () => engine.toggleHook(lint.id, false),
        } : {}),
      })) {
        assert.throws(turn, { message: `Packdeck could not open ${at(".grok/plugins")} (EACCES), so it cannot check what Grok Build terminal loads from there. Once you can open that folder, try again.` }, `${name}, ${label}`);
      }
    });
    assert.deepEqual({ files: files(), on: on() }, before, `opened again, ${label}`);
    engine.on("Release");
    assert.ok(on().some(([name, active]) => name === "Release" && active), `switched on once the folder opens, ${label}`);
  }
});

// A person adds another agent by naming its folders in a manifest. A review found that such an agent dropped out of the app
// while its folder was closed, with nothing naming the folder.
test("a closed folder that holds what an added agent's manifest names is named, and a folder that is gone is not", { skip: readsEverything || passesThrough }, (t) => {
  const { home, engine, skill, snapshot } = agentFolders(t);
  skill(".deepseek/skills/summaries", "Summarizes a long discussion");
  fs.mkdirSync(path.join(home, "tools", "deepseek", "hooks"), { recursive: true });
  engine.plugins.apply({ operations: [{ op: "add", id: "agent:deepseek", manifest: {
    id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session",
    skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }], hooks: [{ path: "~/tools/deepseek/hooks", switch: "quarantine" }],
  } }] });
  const found = () => snapshot().agents.filter((agent) => agent.folderFound).map((agent) => agent.id).sort();
  const every = found();
  assert.ok(every.includes("deepseek"));

  for (const folder of [".deepseek", "tools/deepseek", "tools"]) {
    const at = path.join(home, folder);
    closed([at], () => {
      assert.deepEqual(snapshot().unopenedFolders, [{ path: at, code: "EACCES", agentFolder: true }], `the app names, closed: ${folder}`);
      assert.deepEqual(found(), every.filter((id) => id !== "deepseek"), `the app's agents, closed: ${folder}`);
      const audit = spawnSync(process.execPath, [fileURLToPath(new URL("../src/bin.js", import.meta.url)), "blind-spots", "--json"], { env: { PATH: process.env.PATH ?? "", HOME: home }, encoding: "utf8", timeout: 30_000 });
      assert.equal(audit.status, 0, audit.stderr);
      assert.deepEqual(JSON.parse(audit.stdout).warnings.map((warning: { path: string }) => warning.path), [at], `blind-spots names, closed: ${folder}`);
    });
  }
  fs.rmSync(path.join(home, ".deepseek"), { recursive: true });
  assert.deepEqual(snapshot().unopenedFolders, []);
});

// test/closed-folder-switches.test.ts owns what a switch does beside these folders.
test("with an agent's own folder or a folder inside its agents folder closed, the app still shows every profile", { skip: readsEverything || passesThrough }, (t) => {
  const { home, engine, write, snapshot } = agentFolders(t);
  const inner = ".claude/agents/release-notes";
  write(`${inner}/agent.md`, "---\nname: release-notes\ndescription: Drafts release notes\n---\n\nList each merged change.\n");
  snapshot();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude", "code-review");
  engine.on("Daily");
  engine.createProfile("Release");
  engine.addToProfile("Release", "installed:grok", "release-notes");

  for (const folders of [[], [".claude"], [".agents"], [".codex"], [".config"], [inner], [inner, ".codex"], [inner, ".cursor", ".grok"]]) {
    closed(folders.map((folder) => path.join(home, folder)), () => {
      const profiles = snapshot().profiles.map((profile) => [profile.name, profile.on, profile.members.map((member) => member.skillName)]);
      assert.deepEqual(profiles, [["Daily", true, ["code-review"]], ["Release", false, ["release-notes"]]], `closed: ${folders.join(", ")}`);
    });
  }
});

// Intent: a report that Cursor's skill suite, which holds the skill suite/lint, could be switched off once suite/lint was
// closed. The scan then no longer sees the inner skill, so the whole folder was moved and a link to suite/lint in Claude
// Code's skills folder led nowhere. Switching a skill off must never move a folder that holds a closed one, and must name
// the folder that stopped it. The maintainer's ruling on two skills that link to one closed folder: both stay until it
// opens, whichever is scanned first.
// Bounded check of that rule on the real engine: every combination of five folders inside the skills below or linked from
// them, with one beside them, and all six open, by every way Packdeck has to switch a skill off, for each skill alone and
// for all at once.
test("whichever folders inside a skill are closed, no way of switching a skill off moves a folder that holds a closed one, and each names it", { skip: readsEverything }, (t) => {
  const { homes, engine, shared, root, skill, link } = setup(t);
  const [claude, cursor] = ["claude", "cursor"].map(root);
  // The scan visits a folder once, under the first path it meets. One of these two links to a folder inside a skill is
  // made before the skills and one after, so that whichever order the system lists them in, one is met before the skill.
  link(path.join(cursor, "release-notes", "examples"), path.join(cursor, "a-first"));
  const suite = skill(path.join(cursor, "suite"), "suite", "Runs every check the project has");
  const lint = skill(path.join(suite, "lint"), "suite:lint", "Runs the linter alone");
  const linked = link(lint, path.join(claude, "lint"));
  const review = skill(path.join(cursor, "code-review"), "code-review", "Reviews a pull request for regressions");
  const notes = skill(path.join(cursor, "release-notes"), "release-notes", "Drafts release notes from merged pull requests");
  const [scripts, api, examples, templates, drafts] = [path.join(review, "scripts"), path.join(review, "reference", "api"), path.join(notes, "examples"), path.join(shared, "templates"), path.join(cursor, "drafts")];
  for (const folder of [scripts, api, examples, templates, drafts]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "example.md"), "Read this before you start.\n");
  }
  // Both skills link to one folder outside them, and each to a folder inside the other.
  const [notesTemplates, reviewTemplates] = [notes, review].map((folder) => link(templates, path.join(folder, "templates")));
  const [notesApi, reviewExamples] = [link(api, path.join(notes, "api")), link(examples, path.join(review, "examples"))];
  link(api, path.join(cursor, "z-last"));
  engine.scan();

  const folders = [lint, scripts, api, examples, templates];
  // Each skill with the folders inside it or linked from it, as closed and as the message must name them. No skill holds
  // drafts.
  const skills = [
    { name: "suite", directory: suite, holds: [[lint, lint]] },
    { name: "code-review", directory: review, holds: [[scripts, scripts], [api, api], [examples, reviewExamples], [templates, reviewTemplates]] },
    { name: "release-notes", directory: notes, holds: [[examples, examples], [api, notesApi], [templates, notesTemplates]] },
  ];
  const pack = "installed:cursor";
  type Asked = typeof skills;
  const { alone, together } = switchOffWays(engine, pack, "cursor");

  let tried = 0;
  const closings = Array.from({ length: 2 ** folders.length }, (_, step) => [drafts, ...folders.filter((_, index) => step & (1 << index))]);
  for (const shut of [...closings, []]) {
    closed(shut, () => {
      const attempt = (route: string, asked: Asked, switchOff: () => { effects: string[] }) => {
        const label = `${route}, ${asked.map(({ name }) => name).join(" and ")}, closed: ${shut.map((folder) => path.basename(folder)).join(", ") || "none"}`;
        let said: string;
        try { said = switchOff().effects.join("\n"); } catch (error) { said = (error as Error).message; }
        const moved = skills.filter(({ directory }) => !fs.existsSync(directory)).map(({ name }) => name);
        // The Grok Build desktop app reads Claude Code's folder too, so turning everything off may move the link itself.
        const linkMoved = !fs.lstatSync(linked, { throwIfNoEntry: false });
        const linkLeads = linkMoved ? route === "Turn off all skills" : fs.existsSync(lint);
        if (linkMoved) engine.toggleInstalledMany({ names: ["suite:lint"], pack: "installed:claude", enabled: true });
        // Put back before anything is asserted, because a closed folder can be opened again only where it was.
        if (moved.length) engine.toggleInstalledMany({ names: moved, pack, enabled: true });
        const stopped = (item: Asked[number]) => item.holds.filter(([folder]) => shut.includes(folder)).map(([, name]) => name);
        assert.deepEqual(moved, asked.filter((item) => item.name !== "suite" && !stopped(item).length).map(({ name }) => name), `moved by ${label}`);
        assert.ok(linkLeads, `Claude Code's link still leads to suite/lint after ${label}`);
        const kept = route === "the skill's switch" || route === "skill off" || route === "skill off --harness all" ? `${asked[0].name} was not switched for ${agentName("cursor")}: ` : "";
        const named = said.split("\n").filter((line) => line.startsWith(`${kept}Packdeck could not open `)).flatMap((line) => [...line.slice(kept.length).matchAll(/(?:open|or) (.+?) \((?:EACCES|EPERM)\)/g)].map((match) => match[1]));
        assert.deepEqual(named.sort(), asked.flatMap(stopped).sort(), `named by ${label}: ${said}`);
        tried += 1;
      };
      for (const [route, switchOff] of Object.entries(alone)) for (const item of skills) attempt(route, [item], () => switchOff(item.name));
      for (const [route, switchOff] of Object.entries(together)) attempt(route, skills, () => switchOff(skills.map(({ name }) => name)));
    });
  }
  assert.equal(tried, 33 * (6 * 3 + 4));
});

// Intent: the same rule, with README.md's "Each agent has its own switch there": an agent that switches a skill in its own
// settings moves no folder, so a closed one does not keep it from being switched.
test("a shared skill holding a closed folder is switched off for the agent with a setting, stays on for the one that would move it, and says why", { skip: readsEverything }, (t) => {
  const { homes, engine, root, skill } = setup(t);
  fs.mkdirSync(path.join(homes.userHome!, ".kimi"));
  const deploy = skill(path.join(root("agents"), "deploy-checks"), "deploy-checks", "Runs the checks a deploy needs");
  const hosts = path.join(deploy, "hosts");
  fs.mkdirSync(hosts);
  engine.scan();
  const target = { packId: "installed:agents", relativePath: "deploy-checks" };
  const states = () => Object.fromEntries(engine.installed().find((item) => item.relativePath === "deploy-checks")!.states.map((state) => [state.harness, `${state.status}${state.canToggle ? "" : ", locked"}`]));
  const codex = path.join(homes.codex, "config.toml");

  closed([hosts], () => {
    assert.throws(() => engine.toggleInstalledSkill({ ...target, harness: "kimi", enabled: false }), (error: Error) => error.message.includes(`${hosts} (`));
    assert.equal(fs.existsSync(codex), false, "a refused switch writes no setting");
    const { effects } = engine.toggleInstalledSkill({ ...target, enabled: false });
    assert.equal(effects.filter((line) => line.startsWith(`deploy-checks was not switched for Kimi Code CLI and ${agentName("cursor")}: Packdeck could not open ${hosts} (`)).length, 1, effects.join("\n"));
    assert.ok(fs.existsSync(deploy), "the shared folder stays");
    assert.deepEqual(states(), { codex: "off-packdeck", kimi: "on, locked", cursor: "on, locked" });
    assert.deepEqual(engine.toggleInstalledSkill({ ...target, enabled: true }).effects.filter((line) => line.includes("Packdeck could not open")), [], "switching on moves nothing, so nothing stopped it");
    assert.deepEqual(states(), { codex: "on", kimi: "on, locked", cursor: "on, locked" });
    assert.deepEqual(engine.toggleInstalledMany({ items: [{ ...target, harness: "codex" }], enabled: false }).effects.filter((line) => line.includes("Packdeck could not open")), [], "Codex alone is switched, and no folder was asked to move");
  });
  engine.toggleInstalledSkill({ ...target, harness: "kimi", enabled: false });
  assert.equal(fs.existsSync(deploy), false, "once the folder opens, the skill is moved as before");
});

test("a skill Grok's own settings keep off still names the closed folder that keeps it on for the Grok Build desktop app", { skip: readsEverything }, (t) => {
  const { homes, engine, root, skill } = setup(t);
  fs.mkdirSync(homes.grok, { recursive: true });
  fs.writeFileSync(path.join(homes.grok, "config.toml"), '[skills]\nignore = ["suite"]\n');
  const lint = skill(path.join(skill(path.join(root("cursor"), "suite"), "suite", "Runs every check the project has"), "lint"), "suite:lint", "Runs the linter alone");

  closed([lint], () => {
    assert.deepEqual(engine.installed().find((item) => item.relativePath === "suite")!.states.map((state) => state.harness).sort(), ["cursor", "grok"]);
    assert.throws(() => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "suite", enabled: false }), (error: Error) => error.message.includes(`${lint} (`));
  });
});

test("a linked skill is still switched off while a folder it leads to holds a closed one, because only its link is moved", { skip: readsEverything }, (t) => {
  const { engine, shared, root, skill, link } = setup(t);
  const style = skill(path.join(shared, "house-style"), "house-style", "Applies the team's writing style");
  const rules = path.join(style, "rules");
  fs.mkdirSync(rules);
  const linked = link(style, path.join(root("cursor"), "house-style"));
  const target = { packId: "installed:cursor", relativePath: "house-style" };

  closed([rules], () => {
    engine.toggleInstalledSkill({ ...target, enabled: false });
    assert.equal(fs.existsSync(linked), false);
    assert.ok(fs.existsSync(path.join(style, "SKILL.md")), "the folder the link led to stays");
    engine.toggleInstalledSkill({ ...target, enabled: true });
    assert.ok(fs.existsSync(path.join(linked, "SKILL.md")));
  });
});

// Intent: a review found that with one of these folders closed the app listed every hook, but opening any of them, also one
// of another agent, showed only the error, and so did the guardrails saved for it. What the app lists must also open.
test("with an agent's own folder or a folder inside its agents folder closed, every hook and subagent outside it opens with its text and saved guardrails, and the pack parts load", { skip: readsEverything || passesThrough }, (t) => {
  const { home, engine } = agentFolders(t);
  const at = (file: string) => path.join(home, file);
  fs.mkdirSync(at(".claude/agents/release-notes"));
  fs.writeFileSync(at(".claude/agents/release-notes/agent.md"), "---\nname: release-notes\ndescription: Drafts release notes\n---\n\nList each merged change.\n");
  fs.mkdirSync(at(".codex/hooks"));
  fs.writeFileSync(at(".codex/hooks/guard.mjs"), 'import fs from "node:fs";\nconst call = JSON.parse(fs.readFileSync(0, "utf8"));\nprocess.exit(call.tool_input.command === "git push --force" ? 2 : 0);\n');
  fs.writeFileSync(at(".codex/hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `node ${JSON.stringify(at(".codex/hooks/guard.mjs"))}` }] }] } }));
  const ask = createPanelRequests(engine);
  const guarded = ask["packdeck.snapshot"]().hooks.find((hook) => hook.sourceFile === at(".codex/hooks.json"))!;
  ask["packdeck.hook.guardrail.save"]({ id: guarded.id, input: { name: "Block force push", expect: "deny", stdinJson: '{"tool_name":"Bash","tool_input":{"command":"git push --force"}}' } });

  const files = [
    ".agents/agents/researcher.md", ".claude/agents/reviewer.md", ".claude/settings.json",
    ".codex/hooks.json", ".codex/hooks/guard.mjs", ".cursor/agents/planner.md", ".cursor/hooks.json",
  ];
  const texts = files.map((file) => [file, fs.readFileSync(at(file), "utf8")]);
  for (const folder of [".claude/agents/release-notes", ".claude", ".agents", ".codex", ".cursor", ".grok", ".gemini", ".config"]) {
    closed([at(folder)], () => {
      const { hooks, subagents } = ask["packdeck.snapshot"]();
      const opened = [
        ...hooks.map(({ id, sourceFile }) => [path.relative(home, sourceFile), ask["packdeck.hooks.read"]({ id }).content]),
        ...subagents.map(({ id, sourceFile }) => [path.relative(home, sourceFile), ask["packdeck.agents.read"]({ id }).content]),
      ].sort(([a], [b]) => a < b ? -1 : 1);
      assert.deepEqual(opened, texts.filter(([file]) => !file.startsWith(`${folder}/`)), `closed: ${folder}`);
      const saved = hooks.flatMap(({ id }) => ask["packdeck.hook.guardrails"]({ id }).map((item) => item.name));
      assert.deepEqual(saved, folder === ".codex" ? [] : ["Block force push"], `the saved guardrails, closed: ${folder}`);
      assert.doesNotThrow(() => ask["packdeck.parts"](), `the pack parts, closed: ${folder}`);
    });
  }
});
