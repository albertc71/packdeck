// Intent: an approved pack hook that an agent's own settings already run is shown as a duplicate, where the list used to
// call it unique, and as running twice only while it does: Packdeck names what it knows and never guesses (VISION.md).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { scratchFolder } from "./scratch-folder.ts";

const ROOT = "${CLAUDE_PLUGIN_ROOT}";
type Hook = { event?: string; matcher?: string; command: string };
type Agent = "claude" | "codex" | "antigravity" | "grok";

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
}

function declared(hooks: Hook[]): string {
  const events: Record<string, unknown[]> = {};
  for (const { event = "PreToolUse", matcher, command } of hooks) (events[event] ??= []).push({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command }] });
  return JSON.stringify({ hooks: events });
}

// The home's name holds a space, as a Windows account's often does, and "$&", which a text replacement reads as its match.
function open(t: TestContext) {
  const root = scratchFolder(t, "packdeck-pack-duplicates-");
  const home = path.join(root, "First $& Last");
  const bin = path.join(root, "bin");
  for (const name of ["sh", "node", "echo"]) writeExecutableStandIn(bin, name);
  t.after(scopeExecutableSearch(bin));
  const homes = defaultHomes(home);
  for (const agent of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(agent, { recursive: true });
  const panel = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false }));
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const list = (sourceKind: "installed" | "library") => panel["packdeck.hooks.list"]({ sourceKind });
  return {
    home, homes, panel, plugin, list,
    add(name: string, hooks: Hook[], files: Record<string, string> = {}) {
      const pack = path.join(root, name);
      write(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version: "1.0.0" }));
      write(path.join(pack, "hooks", "hooks.json"), declared(hooks));
      for (const [file, text] of Object.entries(files)) write(path.join(pack, file), text);
      panel["packdeck.add"]({ source: pack, folders: [] });
    },
    allowAll() {
      for (const { id, approvalHash } of list("library")) panel["packdeck.part.allow"]({ id, hash: approvalHash! });
      assert.deepEqual([...new Set(list("library").map((hook) => hook.approvalStatus))], ["allowed"]);
    },
    profileOn() {
      panel["packdeck.profile.create"]({ name: "Work" });
      for (const pack of new Set(list("library").map((hook) => hook.packId!))) panel["packdeck.profile.add"]({ name: "Work", pack });
      panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
    },
    // How many of the hooks in the profile's plugin name this text, in the copy the agent loads. Packdeck delivers the
    // plugin to Claude Code, Codex and Grok Build, but not Antigravity (docs/plugin-parts.md).
    held(agent: Agent, text: string) {
      const file = {
        claude: path.join(plugin, "hooks", "hooks.json"), codex: path.join(plugin, "hooks", "codex-hooks.json"),
        antigravity: path.join(homes.gemini, "plugins", "pd-work", "hooks.json"), grok: path.join(homes.grok, "plugins", "pd-work", "hooks", "hooks.json"),
      }[agent];
      return fs.existsSync(file) ? [...fs.readFileSync(file, "utf8").matchAll(/"command": "(.*)"/g)].filter(([, command]) => command.includes(text)).length : 0;
    },
    // The agents dedupe says run one hook twice.
    reported: () => panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook").map(({ harness }) => harness),
  };
}

test("bounded check: a pack's hook is a duplicate exactly when Claude Code's settings run the same script with the same arguments on the same event and matcher (294 pairs)", (t) => {
  const node = { file: "check.mjs", text: "process.exit(0);\n" }, shell = { file: "check.sh", text: "#!/usr/bin/env sh\nexit 0\n" };
  // The words a pack starts its script with, and the two ways a person's settings may start their copy of it.
  const starts = [{ ...node, pack: "node ", own: ["node ", "/usr/bin/node "] }, { ...shell, pack: "sh ", own: ["sh ", ""] }, { ...shell, pack: "", own: ["", "sh "] }];
  const spellings = [(file: string) => `"${ROOT}/${file}"`, (file: string) => `"${ROOT}"/${file}`, (file: string) => `${ROOT}/${file}`];
  const folders = ["", "scripts/", "my scripts/"];
  const hooks = starts.flatMap((start) => folders.flatMap((folder) =>
    spellings.slice(0, folder.includes(" ") ? 1 : undefined).map((spell) => ({ ...start, command: `${start.pack}${spell(`${folder}${start.file}`)} --branch "release 1"` }))));
  const pairs: Record<string, { duplicate: boolean; event?: string; matcher?: string; words?: string; other?: true }> = {
    "the same hook": { duplicate: true },
    "a script with other bytes": { duplicate: false, other: true },
    "no arguments": { duplicate: false, words: "" },
    "one argument more": { duplicate: false, words: ' --branch "release 1" --force' },
    "another argument": { duplicate: false, words: ' --branch "release 2"' },
    "another event": { duplicate: false, event: "PostToolUse" },
    "another matcher": { duplicate: false, matcher: "Other" },
  };
  const { homes, add, allowAll, list } = open(t);
  add("guard", hooks.map(({ command }, index) => ({ matcher: `Tool${index}`, command })), Object.fromEntries([node, shell].flatMap(({ file, text }) => folders.map((folder) => [`${folder}${file}`, text]))));
  for (const { file, text } of [node, shell]) {
    write(path.join(homes.claude, "hooks", file), text);
    write(path.join(homes.claude, "hooks", `other-${file}`), `${text}\n`);
  }
  const settings = ({ event, matcher = "", words = ' --branch "release 1"', other }: (typeof pairs)[string], way: number) => write(path.join(homes.claude, "settings.json"), declared(hooks.map(({ file, own }, index) =>
    ({ event, matcher: `${matcher}Tool${index}`, command: `${own[way]}"${path.join(homes.claude, "hooks", `${other ? "other-" : ""}${file}`)}"${words}` }))));
  settings(pairs["the same hook"], 0);
  assert.deepEqual(new Set(list("library").map((hook) => `${hook.approvalStatus} ${hook.duplicateStatus.status}`)), new Set(["needs-yes unique"]));
  allowAll();
  let checked = 0;
  for (const [name, pair] of Object.entries(pairs)) for (const way of [0, 1]) {
    settings(pair, way);
    const mine = list("installed"), packs = list("library");
    assert.equal(mine.length, hooks.length);
    for (const [index, { command, own }] of hooks.entries()) {
      const { status, harnesses } = packs.find((hook) => hook.matcher === `Tool${index}`)!.duplicateStatus;
      assert.deepEqual({ status, harnesses }, pair.duplicate ? { status: "inactive-duplicate", harnesses: ["claude", "grok"] } : { status: "unique", harnesses: undefined }, `${command}, with ${name} started by "${own[way]}" in settings`);
      checked++;
    }
    assert.deepEqual(new Set(mine.map((hook) => hook.duplicateStatus.status)), new Set(["unique"]), `the settings hooks, ${name}`);
  }
  assert.equal(checked, 294);
});

test("bounded check: a pack's hook reads as running twice only for the agents given a plugin that holds it (4 agents' settings, 5 moments)", (t) => {
  const script = "process.exit(0);\n";
  const agents: Agent[] = ["claude", "codex", "antigravity", "grok"];
  const owners: Record<Agent, Agent[]> = { claude: ["claude", "grok"], codex: ["codex"], antigravity: ["antigravity"], grok: ["grok"] };
  let checked = 0;
  for (const owner of agents) {
    const { homes, panel, add, allowAll, profileOn, held, list, reported } = open(t);
    const own = path.join(homes.userHome!, "my hooks", "check.mjs"), command = `node "${own}"`;
    write(own, script);
    const file = { claude: path.join(homes.claude, "settings.json"), codex: path.join(homes.codex, "hooks.json"), antigravity: path.join(homes.gemini, "hooks.json"), grok: path.join(homes.grok, "config.toml") }[owner];
    const settings = (there: boolean) => !there ? fs.rmSync(file) : write(file, owner === "grok" ? `[[hooks.pre_tool_use]]\ncommand = ${JSON.stringify(command)}\n` : declared([{ command }]));
    add("guard", [{ command: `node "${ROOT}/scripts/check.mjs"` }], { "scripts/check.mjs": script });
    const check = (moment: string, twice: boolean) => {
      const where = `${owner}'s settings, ${moment}`, runs = owners[owner];
      assert.deepEqual(agents.filter((agent) => runs.includes(agent) && held(agent, "check.mjs") > 0), twice ? runs : [], `plugins: ${where}`);
      const [pack] = list("library"), [mine] = list("installed");
      assert.deepEqual([pack.duplicateStatus.status, pack.duplicateStatus.harnesses], [twice ? "active-duplicate" : "inactive-duplicate", runs], `the pack's hook: ${where}`);
      assert.deepEqual([mine.duplicateStatus.status, mine.duplicateStatus.harnesses], twice ? ["active-duplicate", runs] : ["unique", undefined], `the settings hook: ${where}`);
      assert.deepEqual(reported(), twice ? runs : [], `dedupe: ${where}`);
      checked++;
    };
    settings(true);
    allowAll();
    check("approved in no profile", false);
    profileOn();
    check("the profile switched on after the settings hook", false);
    settings(false);
    panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
    panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
    assert.equal(list("library")[0].duplicateStatus.status, "unique");
    settings(true);
    check("the settings hook added after the profile was on", owner !== "antigravity");
    panel["packdeck.dedupe"]({ fix: true });
    check("deduplicated", false);
    panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
    check("the profile switched off", false);
  }
  assert.equal(checked, 20);
});

test("a copy of the plugin installed in Antigravity earlier runs the hook twice until Antigravity's config disables it", (t) => {
  const { homes, panel, plugin, add, allowAll, profileOn, list, reported } = open(t);
  const script = "process.exit(0);\n", own = path.join(homes.userHome!, "check.mjs");
  write(own, script);
  add("guard", [{ command: `node "${ROOT}/check.mjs"` }], { "check.mjs": script });
  allowAll();
  profileOn();
  fs.cpSync(plugin, path.join(homes.gemini, "plugins", "pd-work"), { recursive: true });
  write(path.join(homes.gemini, "hooks.json"), declared([{ command: `node "${own}"` }]));
  const marks = () => [...list("library"), ...list("installed")].map(({ duplicateStatus: { status, harnesses } }) => [status, harnesses]);
  const twice = [["active-duplicate", ["antigravity"]], ["active-duplicate", ["antigravity"]]];
  assert.deepEqual([marks(), reported()], [twice, ["antigravity"]]);
  panel["packdeck.dedupe"]({ fix: true });
  assert.deepEqual([marks(), reported()], [twice, ["antigravity"]], "Packdeck leaves that copy in place");
  write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: false } } }));
  assert.deepEqual([marks(), reported()], [[["inactive-duplicate", ["antigravity"]], ["unique", undefined]], []]);
});

test("a plugin that holds the hook is not counted once its profile or its agent is switched off, nor for Grok Build once its config disables it", (t) => {
  const script = "process.exit(0);\n";
  const both = ["claude", "grok"];
  for (const [change, runs] of [["none", both], ["profile", []], ["agent:claude", ["grok"]], ["agent:grok", ["claude"]], ["config.toml", ["claude"]]] as const) {
    const { homes, panel, add, allowAll, profileOn, held, list, reported } = open(t);
    const own = path.join(homes.userHome!, "check.mjs");
    write(own, script);
    add("guard", [{ command: `node "${ROOT}/check.mjs"` }], { "check.mjs": script });
    allowAll();
    profileOn();
    if (change === "config.toml") write(path.join(homes.grok, change), '[plugins]\ndisabled = ["pd-work"]\n');
    else if (change === "profile") panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
    else if (change !== "none") panel["packdeck.plugins.apply"]({ set: { operations: [{ op: "switch", id: change, enabled: false }] } });
    write(path.join(homes.claude, "settings.json"), declared([{ command: `node "${own}"` }]));
    assert.equal(held("claude", "check.mjs"), 1);
    const { status, harnesses } = list("library")[0].duplicateStatus;
    assert.deepEqual([status, harnesses, reported()], runs.length > 0 ? ["active-duplicate", runs, runs] : ["inactive-duplicate", both, []], `switched off: ${change}`);
  }
});

test("of two packs with the same hook in one profile, only the one the plugin left out is marked", (t) => {
  const { homes, add, allowAll, profileOn, held, list } = open(t);
  for (const name of ["first", "second"]) add(name, [{ matcher: "Bash", command: "echo hi" }]);
  allowAll();
  profileOn();
  const marks = () => list("library").map((hook) => hook.duplicateStatus.status).sort();
  assert.equal(held("claude", "echo"), 1);
  assert.deepEqual(marks(), ["inactive-duplicate", "unique"]);
  write(path.join(homes.claude, "settings.json"), declared([{ matcher: "Bash", command: "echo hi" }]));
  assert.deepEqual(marks(), ["active-duplicate", "inactive-duplicate"]);
});

test("a hook a pack's skill declares runs twice for Claude Code alone, and only while the plugin gives Claude Code that skill", (t) => {
  const { homes, panel, plugin, add, allowAll, profileOn, list } = open(t);
  const skill = "---\nname: ship\ndescription: Ships a release.\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: echo hi\n---\nShip it.\n";
  add("release", [], { "skills/ship/SKILL.md": skill });
  allowAll();
  profileOn();
  write(path.join(homes.claude, "settings.json"), declared([{ matcher: "Bash", command: "echo hi" }]));
  const marks = () => list("library").map(({ duplicateStatus: { status, harnesses } }) => ({ status, harnesses }));
  assert.deepEqual(marks(), [{ status: "active-duplicate", harnesses: ["claude"] }]);
  // Codex already has the skill, so the plugin holds a copy for each other agent in a folder of its own.
  const again = () => { for (const enabled of [false, true]) panel["packdeck.profile.switch"]({ name: "Work", enabled }); };
  write(path.join(homes.codex, "skills", "ship", "SKILL.md"), skill);
  again();
  assert.deepEqual(fs.readdirSync(plugin).filter((name) => name.endsWith("-skills")).sort(), ["antigravity-skills", "claude-skills", "grok-skills"]);
  assert.deepEqual(marks(), [{ status: "active-duplicate", harnesses: ["claude"] }]);
  // Claude Code already has it too, so its copy is left out while the list of the plugin's parts still names the hook.
  write(path.join(homes.claude, "skills", "ship", "SKILL.md"), skill);
  again();
  assert.deepEqual(fs.readdirSync(plugin).filter((name) => name.endsWith("-skills")).sort(), ["antigravity-skills"]);
  assert.ok(fs.readFileSync(path.join(plugin, ".packdeck-parts.json"), "utf8").includes(list("library")[0].id));
  assert.deepEqual(marks(), [{ status: "inactive-duplicate", harnesses: ["claude", "grok"] }]);
});

test("packdeck hooks prints whether a pack's hook runs twice or is not loaded", (t) => {
  const { home, homes, panel, add, allowAll, profileOn, list } = open(t);
  const command = "echo hi";
  add("guard", [{ matcher: "Bash", command }]);
  allowAll();
  profileOn();
  write(path.join(homes.claude, "settings.json"), declared([{ matcher: "Bash", command }]));
  const ids = [list("library")[0].id, list("installed")[0].id];
  const env = { ...fileOnlyEnv(home), PATH: process.env.PATH };
  const ends = () => {
    const run = spawnSync(process.execPath, [path.resolve("src/bin.js"), "hooks"], { cwd: home, env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    return ids.map((id) => /(?:(?:in)?active-duplicate)?$/.exec(run.stdout.split("\n").find((line) => line.startsWith(`${id}  `))!.trimEnd())![0]);
  };
  assert.deepEqual(ends(), ["active-duplicate", "active-duplicate"]);
  panel["packdeck.dedupe"]({ fix: true });
  assert.deepEqual(ends(), ["inactive-duplicate", ""]);
});
