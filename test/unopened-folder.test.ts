// Intent: a report that the desktop app's Skills screen said nothing about a skill folder it could not open, though
// packdeck blind-spots named it. The app's snapshot must name the same folders. VISION.md: "When a file cannot be read or
// matched to Packdeck's record, Packdeck leaves it alone and says so."
// A later report: an agent's own folder that could not be opened, such as ~/.claude, left the app showing only the error
// and stopped packdeck blind-spots. Both must still show every other agent and name that folder.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { computeBlindSpots } from "../src/blind-spots.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, withCustomSkillRoots } from "../src/paths.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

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

// Closes the given folders while check runs. The innermost is closed first and the outermost opened first, because a
// folder inside a closed one cannot be reached to change it.
function closed(folders: string[], check: () => void): void {
  const inner = [...folders].sort((a, b) => b.length - a.length);
  const reopen: Array<() => void> = [];
  try {
    for (const folder of inner) reopen.unshift(denyRead(folder));
    check();
  } finally {
    for (const open of reopen) open();
  }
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

// Every agent folder in a home folder, each with something of its own inside. A closed folder also closes those in it.
function agentFolders(t: TestContext) {
  const home = scratchFolder(t, "packdeck-agent-folders-");
  const homes = defaultHomes(home);
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    fs.writeFileSync(path.join(home, file), text);
  };
  const skill = (folder: string, description: string) => write(`${folder}/SKILL.md`, `---\nname: ${path.basename(folder)}\ndescription: ${description}\n---\n\nRead the project's instructions first.\n`);
  skill(".claude/skills/code-review", "Reviews a pull request for regressions");
  write(".claude/settings.json", JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "npm run lint" }] }] } }));
  skill(".agents/skills/house-style", "Applies the team's writing style");
  skill(".codex/skills/deploy-checks", "Runs the checks a deploy needs");
  write(".codex/config.toml", '[mcp_servers.docs]\ncommand = "docs-server"\n');
  skill(".grok/skills/release-notes", "Drafts release notes from merged pull requests");
  write(".gemini/settings.json", "{}\n");
  skill(".gemini/config/skills/screenshots", "Compares screenshots before and after a change");
  skill(".cursor/skills/refactor", "Splits a large module into smaller ones");
  skill(".pi/agent/skills/changelog", "Keeps the changelog in order");
  skill(".copilot/skills/issue-triage", "Labels new issues");
  skill(".kimi/skills/translate", "Translates the interface texts");
  skill(".kimi-code/skills/benchmarks", "Runs the benchmarks and compares them with the last release");
  skill(".config/agents/skills/onboarding", "Explains the project to a new teammate");
  skill(".config/opencode/skills/migrations", "Writes database migrations");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  return { home, homes, engine, snapshot: () => createPanelRequests(engine)["packdeck.snapshot"]() };
}

const passesThrough = process.platform === "win32" && "Windows lets a path pass through a folder it may not list";

// Bounded check of one rule on the real scan: whichever agent folders cannot be opened, the app and packdeck blind-spots
// both name exactly those, one inside another only by the outer, and show everything outside them. Every set of up to two
// of the fifteen folders is tried, and all fifteen at once.
test("whichever agents' own folders cannot be opened, the app and packdeck blind-spots name exactly those and show every other agent", { skip: readsEverything || passesThrough }, (t) => {
  const { home, homes, snapshot } = agentFolders(t);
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
  const sets = [[], ...folders.map((folder) => [folder]), ...folders.flatMap((one, index) => folders.slice(index + 1).map((two) => [one, two])), folders];

  for (const shut of sets) {
    const label = `closed: ${shut.join(", ") || "none"}`;
    const within = (folder: string) => shut.some((other) => folder === other || folder.startsWith(`${other}/`));
    const named = shut.filter((folder) => !shut.some((other) => folder.startsWith(`${other}/`))).map((folder) => path.join(home, folder)).sort();
    const open = Object.keys(agents).filter((id) => agents[id].some((folder) => !within(folder))).sort();
    closed(shut.map((folder) => path.join(home, folder)), () => {
      const app = snapshot();
      assert.deepEqual(app.unopenedFolders.map((folder) => folder.path).sort(), named, `the app names, ${label}`);
      assert.ok(app.unopenedFolders.every((folder) => folder.agentFolder && folder.code === "EACCES"), label);
      assert.deepEqual(app.installed.map((item) => item.key).sort(), Object.entries(skills).filter(([folder]) => !within(folder)).map(([, key]) => `installed:${key}`).sort(), `the app's skills, ${label}`);
      assert.deepEqual(app.hooks.map((hook) => hook.command), within(".claude") ? [] : ["npm run lint"], `the app's hooks, ${label}`);
      assert.deepEqual(app.mcpServers.map((server) => server.name), within(".codex") ? [] : ["docs"], `the app's MCP servers, ${label}`);
      assert.deepEqual(app.agents.filter((agent) => agent.folderFound).map((agent) => agent.id).sort(), open, `the app's agents, ${label}`);
      assert.deepEqual(app.agents.filter((agent) => agent.folderClosed).map((agent) => agent.id).sort(), Object.keys(agents).filter((id) => !open.includes(id)).sort(), `the app's closed agents, ${label}`);

      const audit = computeBlindSpots(homes, homes.packdeck);
      assert.deepEqual(audit.warnings.map((warning) => warning.path).sort(), named, `blind-spots names, ${label}`);
      assert.ok(audit.warnings.every((warning) => warning.message === "Could not open an agent's folder: EACCES: permission denied"), label);
      // No agent reads every folder above, so each one that is open skips some.
      assert.deepEqual([...new Set(audit.skippedFolders.map((folder) => folder.harness))].sort(), open, `blind-spots' agents, ${label}`);
    });
  }
  assert.equal(sets.length, 122);
});

// Showing what else is there must not let a switch go on without the folder: Packdeck could then drop its record of what
// it wrote inside.
test("with an agent's own folder closed, the app still shows a profile that holds a skill in it, and every switch refuses and changes no agent's files", { skip: readsEverything || passesThrough }, (t) => {
  const { home, engine, snapshot } = agentFolders(t);
  snapshot();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude", "code-review");
  engine.on("Daily");
  engine.createProfile("Release");
  engine.addToProfile("Release", "installed:grok", "release-notes");
  const profiles = () => snapshot().profiles.map((profile) => [profile.name, profile.on, profile.members.map((member) => member.skillName)]);
  const agentFiles = () => fs.readdirSync(home, { recursive: true, encoding: "utf8" }).filter((name) => !name.startsWith(".packdeck")).sort().map((name) => {
    const file = path.join(home, name);
    return fs.lstatSync(file).isFile() ? `${name}: ${fs.readFileSync(file, "utf8")}` : name;
  });
  const before = { profiles: profiles(), files: agentFiles() };
  assert.deepEqual(before.profiles, [["Daily", true, ["code-review"]], ["Release", false, ["release-notes"]]]);

  for (const folder of [".claude", ".agents", ".codex", ".config"]) {
    closed([path.join(home, folder)], () => {
      assert.deepEqual(profiles(), before.profiles, `the profiles, closed: ${folder}`);
      for (const [name, turn] of Object.entries({
        "a profile on": () => engine.on("Release"),
        "a profile off": () => engine.off("Daily"),
        "All off": () => engine.allProfilesOff(),
        "a skill off": () => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "refactor", enabled: false }),
      })) assert.throws(turn, (error: Error) => error.message.includes(path.join(home, folder)), `${name}, closed: ${folder}`);
    });
    assert.deepEqual({ profiles: profiles(), files: agentFiles() }, before, `opened again: ${folder}`);
  }
});
