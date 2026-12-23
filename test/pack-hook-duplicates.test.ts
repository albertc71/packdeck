// Intent: an approved pack hook that an agent's own settings already run is shown as a duplicate, where the list used to
// call it unique, and as running twice only while it does: Packdeck names what it knows and never guesses (VISION.md).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { verifyGrokInspect } from "../src/dedupe.ts";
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

// The full path of a stand-in program, whose file has an ending on Windows.
const installed = (bin: string, name: string) => path.join(bin, fs.readdirSync(bin).find((file) => path.parse(file).name === name)!);

// The home's name holds a space, as a Windows account's often does, and "$&", which a text replacement reads as its match.
function open(t: TestContext, name = "First $& Last") {
  const root = scratchFolder(t, "packdeck-pack-duplicates-");
  const home = path.join(root, name);
  const bin = path.join(root, "bin");
  for (const name of ["sh", "node", "echo", "true"]) writeExecutableStandIn(bin, name);
  t.after(scopeExecutableSearch(bin));
  const homes = defaultHomes(home);
  for (const agent of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(agent, { recursive: true });
  const panel = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false }));
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const list = (sourceKind: "installed" | "library") => panel["packdeck.hooks.list"]({ sourceKind });
  return {
    root, home, homes, bin, panel, plugin, list,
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
    profileOn(name = "Work") {
      panel["packdeck.profile.create"]({ name });
      for (const pack of new Set(list("library").map((hook) => hook.packId!))) panel["packdeck.profile.add"]({ name, pack });
      panel["packdeck.profile.switch"]({ name, enabled: true });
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

// Intent: a settings hook that names its script through the home folder runs beside the pack's copy just as one naming the
// full path does, so all three places treat the two as one hook. Rule: they are one hook exactly when a shell given the
// settings' command starts that script with those arguments. sh itself is asked, not the reader under test.
test("bounded check: a settings hook that names its script through the home folder is the pack's hook exactly when sh would start that script (2 homes, 6 settings files, 49 commands)", { skip: process.platform === "win32" && "needs macOS or Linux, where a shell reads the home folder in a command" }, (t) => {
  type Entry = { command: string; args?: string[] };
  const at = ".claude/hooks/check.sh", ends = " --strict";
  const words = [
    `~/${at}`, `~/"${at}"`, `~/'${at}'`, `~/.claude/../${at}`, `"~/${at}"`, `'~/${at}'`, `~"/${at}"`, `""~/${at}`, `\\~/${at}`,
    `$HOME/${at}`, `"$HOME/${at}"`, `"$HOME"/${at}`, `$HOME"/${at}"`, `'$HOME/${at}'`, `\\$HOME/${at}`, `"\\$HOME/${at}"`, `$HOMES/${at}`, `"$HOMES/${at}"`,
    `\${HOME}/${at}`, `"\${HOME}/${at}"`, `"\${HOME}"'/${at}'`, `'\${HOME}/${at}'`,
  ];
  const others: Entry[] = [
    { command: `sh ~/.claude/hooks/other.sh${ends}` }, { command: `sh ~/${at} --loose` }, { command: `sh ~/.claude/hooks/missing.sh${ends}` },
    { command: "sh", args: [`~/${at}`, ends.trim()] }, { command: "sh", args: [`$HOME/${at}`, ends.trim()] },
  ];
  const commands = [...words.flatMap((word): Entry[] => [{ command: `sh ${word}${ends}` }, { command: `${word}${ends}` }]), ...others];
  let checked = 0, same = 0;
  for (const name of ["plain", "First $& Last"]) {
    const { home, homes, panel, plugin, add, allowAll, profileOn } = open(t, name);
    // The folder with an S after the home's name is where $HOMES would lead if it were read as $HOME.
    for (const [folder, script, says] of [[home, "check", "ran"], [home, "other", "other"], [`${home}S`, "check", "ran"]]) write(path.join(folder, ".claude", "hooks", `${script}.sh`), `#!/bin/sh\necho "${says} $*"\n`);
    const starts = ({ command, args }: Entry) => {
      const [program, words] = args ? [`/bin/${command}`, args] : ["/bin/sh", ["-c", command]];
      return spawnSync(program, words, { cwd: homes.claude, env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8" }).stdout === `ran${ends}\n`;
    };
    const entries = commands.map((entry, index) => ({ ...entry, matcher: `Tool${index}`, starts: starts(entry) }));
    const matchers = (started: boolean) => entries.filter((entry) => entry.starts === started).map(({ matcher }) => matcher).sort();
    const sorted = (hooks: { matcher: string }[]) => hooks.map(({ matcher }) => matcher).sort();
    add("guard", entries.map(({ matcher, command }) => ({ matcher, command: `${command.startsWith("sh") ? "sh " : ""}"${ROOT}/check.sh"${ends}` })), { "check.sh": `#!/bin/sh\necho "ran $*"\n` });
    allowAll();
    profileOn();
    const inPlugin = { claude: path.join(plugin, "hooks", "hooks.json"), codex: path.join(plugin, "hooks", "codex-hooks.json"), grok: path.join(homes.grok, "plugins", "pd-work", "hooks", "hooks.json") };
    const heldIn = (agent: keyof typeof inPlugin) => sorted(JSON.parse(fs.readFileSync(inPlugin[agent], "utf8")).hooks.PreToolUse);
    const places: { file: string; runs: Agent[] }[] = [
      { file: path.join(homes.claude, "settings.json"), runs: ["claude", "grok"] }, { file: path.join(homes.codex, "hooks.json"), runs: ["codex"] },
      { file: path.join(homes.gemini, "hooks.json"), runs: ["antigravity"] }, { file: path.join(home, ".cursor", "hooks.json"), runs: ["grok"] },
      { file: path.join(homes.grok, "config.toml"), runs: ["grok"] }, { file: path.join(homes.grok, "hooks", "own.json"), runs: ["grok"] },
    ];
    for (const { file, runs } of places) {
      const where = `${path.relative(home, file)} in a home named ${name}`, was = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
      const settings = () => write(file, file.endsWith(".toml")
        ? `${was ?? ""}\n${entries.map(({ matcher, command, args }) => `[[hooks.pre_tool_use]]\nmatcher = "${matcher}"\ncommand = ${JSON.stringify(command)}\n${args ? `args = ${JSON.stringify(args)}\n` : ""}`).join("\n")}`
        : JSON.stringify({ ...JSON.parse(was ?? "{}"), hooks: { PreToolUse: entries.map(({ matcher, command, args }) => ({ matcher, hooks: [{ type: "command", command, args }] })) } }));
      // Packdeck delivers no plugin to Antigravity, so the pack's copy never runs beside the settings there.
      const delivered = runs.filter((agent) => agent !== "antigravity"), twice = delivered.length > 0;
      // The matchers of the hooks marked for exactly these agents, then of those not marked at all.
      const marks = () => {
        const hooks = panel["packdeck.hooks.list"]({});
        return (kind: "installed" | "library", status: string) => {
          const mine = hooks.filter(({ sourceKind }) => sourceKind === kind);
          return [mine.filter(({ duplicateStatus }) => duplicateStatus.status === status && duplicateStatus.harnesses!.join() === runs.join()), mine.filter(({ duplicateStatus }) => duplicateStatus.status === "unique")].map(sorted);
        };
      };
      settings();
      const beside = marks();
      assert.deepEqual(beside("library", twice ? "active-duplicate" : "inactive-duplicate"), [matchers(true), matchers(false)], `the pack's hooks: ${where}`);
      assert.deepEqual(beside("installed", "active-duplicate"), twice ? [matchers(true), matchers(false)] : [[], sorted(entries)], `the settings hooks: ${where}`);
      const overlaps = panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook");
      for (const agent of runs) {
        const reported = overlaps.filter(({ harness }) => harness === agent).map((overlap) => ({ matcher: overlap.name.split(":")[1] }));
        assert.deepEqual(sorted(reported), twice ? matchers(true) : [], `packdeck dedupe for ${agent}: ${where}`);
      }
      panel["packdeck.dedupe"]({ fix: true });
      for (const agent of delivered) {
        assert.deepEqual(heldIn(agent), matchers(false), `held in ${agent}'s plugin: ${where}`);
      }
      assert.deepEqual(marks()("library", "inactive-duplicate"), [matchers(true), matchers(false)], `the pack's hooks once left out: ${where}`);
      if (was === null) fs.rmSync(file);
      else write(file, was);
      panel["packdeck.dedupe"]({ fix: true });
      for (const agent of delivered) assert.equal(heldIn(agent).length, entries.length, `held in ${agent}'s plugin once the settings hooks are gone: ${where}`);
      checked += entries.length;
      same += matchers(true).length;
    }
  }
  // sh starts the script from 11 of the 22 spellings, and from 8 in a home whose name holds a space, which splits a bare
  // $HOME. Each is tried with sh before it and without.
  assert.deepEqual([checked, same], [2 * 6 * 49, 6 * 2 * (11 + 8)]);
});

// Intent: saved tags and CLI references name a settings hook by its id, so reading the home folder in its command must not
// change it. These were read with the version before the home folder was read.
test("a settings hook that names its script through the home folder keeps the id and fingerprint it had", (t) => {
  const { homes, list } = open(t);
  write(path.join(homes.claude, "hooks", "check.mjs"), "process.exit(0);\n");
  const known = {
    "/usr/bin/node ~/.claude/hooks/check.mjs": "11922a71ec8ae2247f84916b2b03560c363ce9283f0709debf377de49590bd92",
    '/usr/bin/node "$HOME/.claude/hooks/check.mjs"': "a69048a59c04290ddb8f1dafd96ff29e0f2d146f6555f53ede93648ab2d25b01",
    "/usr/bin/node ${HOME}/.claude/hooks/check.mjs": "aad6c574a92dc5fc35ccb0c57e952e824066a343f7c9eb3c127b9c4e22850c8c",
  };
  write(path.join(homes.claude, "settings.json"), declared(Object.keys(known).map((command, index) => ({ matcher: `Tool${index}`, command }))));
  assert.deepEqual(list("installed").map(({ id, sha256, command }) => [command, sha256, id]),
    Object.entries(known).map(([command, sha256]) => [command, sha256, `claude:settings.json:PreToolUse:${sha256.slice(0, 8)}`]));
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
  if (process.platform !== "win32") {
    write(path.join(homes.gemini, "hooks.json"), declared([{ command: "node ~/check.mjs" }]));
    assert.deepEqual([marks(), reported()], [twice, ["antigravity"]], "with the script named through the home folder");
  }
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

test("of two packs with the same hook in one profile, only the one the plugin left out is marked, whichever way the second names the program or every tool", (t) => {
  type Spell = (bin: string) => Hook;
  const pairs: Record<string, [Spell, Spell]> = {
    "the same words": [() => ({ matcher: "Bash", command: "echo hi" }), () => ({ matcher: "Bash", command: "echo hi" })],
    "the full path": [() => ({ matcher: "Bash", command: "echo hi" }), (bin) => ({ matcher: "Bash", command: `"${installed(bin, "echo")}" hi` })],
    "a matcher of *": [() => ({ command: "echo hi" }), () => ({ matcher: "*", command: "echo hi" })],
  };
  for (const [second, [first, other]] of Object.entries(pairs)) {
    const { bin, homes, add, allowAll, profileOn, held, list } = open(t);
    add("first", [first(bin)]);
    add("second", [other(bin)]);
    allowAll();
    profileOn();
    const marks = () => list("library").map((hook) => hook.duplicateStatus.status).sort();
    assert.equal(held("claude", "echo"), 1, second);
    assert.deepEqual(marks(), ["inactive-duplicate", "unique"], second);
    write(path.join(homes.claude, "settings.json"), declared([first(bin)]));
    assert.deepEqual(marks(), ["active-duplicate", "inactive-duplicate"], second);
  }
});

test("the Hooks list and the report tell hooks apart by the arguments and the script each one gets, also where both command lines are written alike", (t) => {
  const { homes, bin, add, allowAll, profileOn, list, reported } = open(t);
  const pairs: { pack: string; own: { command: string; args?: string[] }; same: boolean }[] = [
    { pack: "echo 'a  b'", own: { command: "echo 'a b'" }, same: false },
    { pack: "echo 'one two'", own: { command: "echo", args: ["one two"] }, same: true },
    { pack: "echo three four", own: { command: "echo", args: ["three four"] }, same: false },
    { pack: "echo ~/notes", own: { command: "echo ~/notes" }, same: false },
    // Two installed programs with the same bytes, as the programs of a multi-call package are.
    { pack: `"${installed(bin, "echo")}" hi`, own: { command: `"${installed(bin, "true")}" hi` }, same: false },
  ];
  add("guard", pairs.map(({ pack }, index) => ({ matcher: `Tool${index}`, command: pack })));
  allowAll();
  profileOn();
  write(path.join(homes.claude, "settings.json"), JSON.stringify({ hooks: { PreToolUse: pairs.map(({ own }, index) => ({ matcher: `Tool${index}`, hooks: [{ type: "command", ...own }] })) } }));
  const packs = list("library");
  for (const [index, { pack, own, same }] of pairs.entries()) assert.equal(packs.find((hook) => hook.matcher === `Tool${index}`)!.duplicateStatus.status, same ? "active-duplicate" : "unique", `${pack} beside ${JSON.stringify(own)}`);
  assert.deepEqual(reported().sort(), ["claude", "grok"]);
  // Grok Build reads both files, and each agent's line names the script beside its own settings.
  for (const [agent, text] of [[homes.claude, "one\n"], [homes.grok, "two\n"]]) write(path.join(agent, "check.sh"), text);
  write(path.join(homes.claude, "settings.json"), declared([{ command: "sh ./check.sh && true" }]));
  write(path.join(homes.grok, "config.toml"), '[[hooks.PreToolUse]]\ncommand = "sh ./check.sh && true"\n');
  assert.deepEqual([list("installed").map((hook) => hook.duplicateStatus.status), reported()], [["unique", "unique"], []]);
});

// Intent: saved hook ids do not change. Saved tags and command line references hold them, so each is typed here as an
// earlier version gave it.
test("a settings hook keeps its id for each spelling of its program, its words and every tool", (t) => {
  const { homes, list } = open(t);
  write(path.join(homes.claude, "settings.json"), declared([{ command: "absent hi" }, { matcher: "*", command: "absent hi" }, { matcher: "Bash", command: "/absent/echo hi" }, { matcher: "Bash", command: '"/absent/echo"  hi' }]));
  assert.deepEqual(list("installed").map((hook) => hook.id), ["240c6a28", "85d16425", "b6eb86ee", "b6eb86ee:1"].map((hash) => `claude:settings.json:PreToolUse:${hash}`));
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
  const { home, homes, bin, panel, add, allowAll, profileOn, list } = open(t);
  add("guard", [{ command: "echo hi" }]);
  allowAll();
  profileOn();
  write(path.join(homes.claude, "settings.json"), declared([{ matcher: "*", command: `"${installed(bin, "echo")}" hi` }]));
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

// Intent of the tests below: packdeck dedupe lists a pack hook as an active duplicate exactly for the agents that run it
// twice, an installed program's hook included, and never for an agent Packdeck gives no plugin to.
const AGENTS: Agent[] = ["claude", "codex", "antigravity", "grok"];
// Grok Build also reads the hooks in Claude Code's settings.
const READ_BY: Record<Agent, Agent[]> = { claude: ["claude", "grok"], codex: ["codex"], antigravity: ["antigravity"], grok: ["grok"] };

function settingsOf({ homes }: Pick<ReturnType<typeof open>, "homes">, owner: Agent) {
  const file = { claude: path.join(homes.claude, "settings.json"), codex: path.join(homes.codex, "hooks.json"), antigravity: path.join(homes.gemini, "hooks.json"), grok: path.join(homes.grok, "config.toml") }[owner];
  const kept = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  return (hooks: Hook[]) => write(file, owner === "grok"
    ? `${kept}\n${hooks.map(({ event = "PreToolUse", matcher = "", command }) => `[[hooks.${event}]]\nmatcher = ${JSON.stringify(matcher)}\ncommand = ${JSON.stringify(command)}\n`).join("\n")}`
    : JSON.stringify({ ...JSON.parse(kept || "{}"), ...JSON.parse(declared(hooks)) }));
}

// For the list the intent is that it marks a pack hook as the report does when the settings name its installed program by
// the full path or through a linked folder, or when only one of the two gives every tool as *.
test("bounded check: packdeck dedupe lists a pack's hook once for each copy an agent loads beyond the first, and the Hooks list marks it where the settings hold a copy (4 agents' settings, 5 sets of plugins, 8 ways to spell the settings hook, 7 hooks)", (t) => {
  const own = (s: ReturnType<typeof open>, file: string) => path.join(s.homes.userHome!, "my hooks", file);
  // The word that starts each settings hook. The other program has the same bytes, so only its name tells it apart.
  const program = (name: string, other: string) => (s: ReturnType<typeof open>, way: string) => {
    const at = (folder: string, item: string) => `"${path.join(s.root, folder, path.basename(installed(s.bin, item)))}"`;
    return way === "full path" ? at("bin", name) : way === "linked folder" ? at("linked", name) : way === "another program" ? at("bin", other) : name;
  };
  const rows: { matcher: string; own?: string; agy: string; pack: string; starts: ReturnType<typeof program>; rest: (s: ReturnType<typeof open>) => string; leftOut?: Agent[]; anyProgram?: true }[] = [
    { matcher: "Bash", agy: "run_command", pack: "echo hi", starts: program("echo", "true"), rest: () => " hi" },
    // The list alone counts one script as one hook whichever program starts it. The report keeps the two apart.
    { matcher: "Grep", agy: "grep_search", pack: `sh "${ROOT}/check.sh" --strict`, starts: program("sh", "node"), rest: (s) => ` "${own(s, "check.sh")}" --strict`, anyProgram: true },
    // Codex's plugin leaves out a command with a double quote, and Antigravity's one with words that need quoting.
    { matcher: "Glob", agy: "find_by_name", pack: `echo 'say "hi"'`, starts: program("echo", "true"), rest: () => ` 'say "hi"'`, leftOut: ["codex", "antigravity"] },
    // A script started directly is told by its bytes, wherever the person keeps a copy. Windows starts none by its first line.
    ...(process.platform === "win32" ? [] : [{ matcher: "Read", agy: "view_file|read_file", pack: `"${ROOT}/check.sh" --strict`, starts: (s: ReturnType<typeof open>, way: string) => `"${own(s, way === "full path" ? "copy.sh" : way === "another program" ? "other.sh" : "check.sh")}"`, rest: () => " --strict" }]),
    // The two ways to name every tool: the settings hold the one the pack does not.
    { matcher: "", own: "*", agy: "", pack: "echo every", starts: program("echo", "true"), rest: () => " every" },
    { matcher: "*", own: "", agy: "*", pack: "echo each", starts: program("echo", "true"), rest: () => " each" },
    // Never in the settings: each plugin holds its own copy of the file this program reads.
    { matcher: "WebFetch", agy: "read_url_content", pack: `echo -f "${ROOT}/list.txt"`, starts: () => "", rest: () => "" },
  ];
  // Whether the settings hook is the pack's own hook, spelled this way.
  const ways: Record<string, boolean> = { "bare name": true, "full path": true, "linked folder": true, "another program": false, "one more argument": false, "another matcher": false, "another event": false, "no settings hook": false };
  // How many plugins with the pack's hooks each agent loads.
  const sets: { profiles: string[]; disabledInGrok?: string; copiesInAntigravity?: true; loads: Record<Agent, number> }[] = [
    { profiles: ["Work"], loads: { claude: 1, codex: 1, antigravity: 0, grok: 1 } },
    { profiles: ["Work", "Home"], loads: { claude: 2, codex: 2, antigravity: 0, grok: 2 } },
    { profiles: ["Work", "Home"], disabledInGrok: "pd-home", loads: { claude: 2, codex: 2, antigravity: 0, grok: 1 } },
    { profiles: ["Work"], copiesInAntigravity: true, loads: { claude: 1, codex: 1, antigravity: 1, grok: 1 } },
    { profiles: ["Work", "Home"], copiesInAntigravity: true, loads: { claude: 2, codex: 2, antigravity: 2, grok: 2 } },
  ];
  let checked = 0, marked = 0;
  for (const { profiles, disabledInGrok, copiesInAntigravity, loads } of sets) for (const owner of AGENTS) {
    const s = open(t);
    fs.symlinkSync(s.bin, path.join(s.root, "linked"), "junction");
    // One file under many names, as the programs of a multi-call package are. Links to files need a right on Windows.
    if (process.platform !== "win32") for (const [name, other] of [["echo", "true"], ["sh", "node"]]) {
      fs.rmSync(path.join(s.bin, other));
      fs.symlinkSync(name, path.join(s.bin, other));
    }
    const script = "#!/bin/sh\nexit 0\n";
    for (const file of ["check.sh", "copy.sh"]) write(own(s, file), script);
    write(own(s, "other.sh"), `${script}\n`);
    s.add("guard", rows.map(({ matcher, pack }) => ({ matcher, command: pack })), { "check.sh": script, "list.txt": "a\n" });
    s.allowAll();
    for (const name of profiles) s.profileOn(name);
    if (disabledInGrok) write(path.join(s.homes.grok, "config.toml"), `[plugins]\ndisabled = ["${disabledInGrok}"]\n`);
    if (copiesInAntigravity) for (const name of profiles) fs.cpSync(path.join(s.plugin, "..", `pd-${name.toLowerCase()}`), path.join(s.homes.gemini, "plugins", `pd-${name.toLowerCase()}`), { recursive: true });
    const settings = settingsOf(s, owner);
    for (const [way, same] of Object.entries(ways)) {
      // Packdeck follows no folder link on Windows, where looking up a share that is away can take minutes.
      if (way === "linked folder" && process.platform === "win32") continue;
      settings(way === "no settings hook" ? [] : rows.filter(({ pack }) => !pack.includes("list.txt")).map(({ matcher, own = matcher, agy, starts, rest }) => ({
        event: way === "another event" ? "PostToolUse" : "PreToolUse",
        matcher: way === "another matcher" ? "Other" : owner === "antigravity" && own === matcher ? agy : own,
        command: `${starts(s, way)}${rest(s)}${way === "one more argument" ? " more" : ""}`,
      })));
      const listed = s.panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook").map(({ harness, items }) => `${harness} ${items[1].hookMeta!.matcher}`).sort();
      const wanted = AGENTS.flatMap((agent) => rows.flatMap(({ matcher, agy, pack, leftOut }) => {
        const copies = (leftOut?.includes(agent) ? 0 : loads[agent]) + (same && !pack.includes("list.txt") && READ_BY[owner].includes(agent) ? 1 : 0);
        checked++;
        return Array.from({ length: Math.max(0, copies - 1) }, () => `${agent} ${agent === "antigravity" ? agy : matcher}`);
      })).sort();
      const where = `${owner}'s settings, ${way}; ${JSON.stringify({ profiles, disabledInGrok, copiesInAntigravity })}`;
      assert.deepEqual(listed, wanted, where);
      const all = s.panel["packdeck.hooks.list"]({}), packs = all.filter((hook) => hook.sourceKind === "library"), mine = all.filter((hook) => hook.sourceKind === "installed");
      for (const { matcher, own = matcher, pack, leftOut, anyProgram } of rows) {
        // The list compares Antigravity's settings by Claude Code's tool names, so only a hook for every tool pairs there.
        if (owner === "antigravity" && own === matcher) continue;
        const holds = (same || (anyProgram && way === "another program")) && !pack.includes("list.txt") ? READ_BY[owner] : [];
        const twice = holds.filter((agent) => loads[agent] > 0 && !leftOut?.includes(agent));
        const marks = (hooks: typeof packs) => hooks.map(({ duplicateStatus: { status, harnesses } }) => [status, harnesses]);
        assert.deepEqual(marks(packs.filter((hook) => hook.matcher === matcher)), [twice.length > 0 ? ["active-duplicate", twice] : holds.length > 0 ? ["inactive-duplicate", holds] : ["unique", undefined]], `the pack's ${pack}: ${where}`);
        if (holds.length > 0) assert.deepEqual(marks(mine.filter((hook) => hook.matcher === own)), [twice.length > 0 ? ["active-duplicate", twice] : ["unique", undefined]], `the settings' copy of ${pack}: ${where}`);
        marked++;
      }
    }
  }
  assert.deepEqual([checked, marked], process.platform === "win32" ? [3360, 700] : [4480, 920]);
});

test("packdeck dedupe --fix leaves a pack's hook out of the plugin whichever way the settings name its program or every tool, and nothing is listed after it", (t) => {
  for (const word of ["bare name", "full path", ...(process.platform === "win32" ? [] : ["linked folder"])]) {
    const { root, bin, homes, panel, add, allowAll, profileOn, held, reported } = open(t);
    fs.symlinkSync(bin, path.join(root, "linked"), "junction");
    const file = fs.readdirSync(bin).find((name) => path.parse(name).name === "echo")!;
    add("guard", [{ matcher: "Bash", command: "echo hi" }, { command: "echo every" }, { matcher: "*", command: "echo each" }]);
    allowAll();
    profileOn();
    const settings = path.join(homes.claude, "settings.json"), hooks = () => JSON.parse(fs.readFileSync(settings, "utf8")).hooks;
    const program = word === "bare name" ? "echo" : `"${path.join(word === "full path" ? bin : path.join(root, "linked"), file)}"`;
    settingsOf({ homes }, "claude")([{ matcher: "Bash", command: `${program} hi` }, { matcher: "*", command: `${program} every` }, { command: `${program} each` }]);
    const before = hooks();
    assert.deepEqual([held("claude", "echo"), held("codex", "echo"), held("grok", "echo"), reported()], [3, 3, 3, ["claude", "claude", "claude", "grok", "grok", "grok"]], word);
    panel["packdeck.dedupe"]({ fix: true });
    assert.deepEqual([held("claude", "echo"), held("codex", "echo"), held("grok", "echo"), reported()], [0, 3, 0, []], `${word}, after --fix`);
    assert.deepEqual(hooks(), before);
  }
});

test("a plugin that holds one hook twice, as an earlier version wrote two packs' spellings of one program or of every tool, is listed until --fix", { skip: process.platform === "win32" && "Packdeck follows no folder link on Windows" }, (t) => {
  const { root, bin, plugin, panel, add, allowAll, profileOn, held, reported } = open(t);
  const file = path.join(root, "linked", "echo");
  fs.symlinkSync(bin, path.dirname(file));
  add("first", [{ matcher: "Bash", command: "echo hi" }, { command: "echo every" }]);
  add("second", [{ matcher: "Bash", command: `"${file}" hi` }, { matcher: "*", command: "echo every" }]);
  allowAll();
  profileOn();
  assert.deepEqual([held("claude", "echo"), reported()], [2, []]);
  const hooks = path.join(plugin, "hooks", "hooks.json"), written = JSON.parse(fs.readFileSync(hooks, "utf8"));
  written.hooks.PreToolUse.push(...JSON.parse(declared([{ matcher: "Bash", command: `${file} hi` }, { matcher: "*", command: `${path.join(bin, "echo")} every` }])).hooks.PreToolUse);
  write(hooks, JSON.stringify(written, null, 2));
  assert.deepEqual([held("claude", "echo"), reported()], [4, ["claude", "claude"]]);
  panel["packdeck.dedupe"]({ fix: true });
  assert.deepEqual([held("claude", "echo"), reported()], [2, []]);
});

test("a hook a pack's skill declares is listed for Claude Code beside each always-on copy, never beside the same skill in another profile", (t) => {
  const { homes, panel, add, allowAll, profileOn, list } = open(t);
  add("release", [], { "skills/ship/SKILL.md": "---\nname: ship\ndescription: Ships a release.\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: echo hi\n---\nShip it.\n" });
  allowAll();
  profileOn("Work");
  profileOn("Home");
  const listed = () => panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook").map(({ harness, items: [, copy], detail }) => [harness, copy.slug, /runs twice while the skill is in use; Packdeck leaves both in place$/.test(detail)]);
  assert.deepEqual(listed(), []);
  write(path.join(homes.claude, "settings.json"), declared([{ matcher: "Bash", command: "echo hi" }]));
  const twice = [["claude", "pd-home", true], ["claude", "pd-work", true]];
  assert.deepEqual(listed().sort(), twice);
  assert.equal(list("library")[0].duplicateStatus.status, "active-duplicate");
  panel["packdeck.dedupe"]({ fix: true });
  assert.deepEqual(listed().sort(), twice, "Packdeck leaves the skill's hook in place");
  write(path.join(homes.claude, "settings.json"), "{}");
  add("guard", [{ matcher: "Bash", command: "echo hi" }]);
  allowAll();
  profileOn("Always");
  assert.deepEqual(listed().sort(), [["claude", "pd-always", true], ...twice], "one plugin's hooks.json holds it too");
});

test("a skill and a subagent in two switched-on profiles are listed for the agents given both plugins, and for Antigravity only while it holds both copies", (t) => {
  const { homes, plugin, panel, add, profileOn } = open(t);
  add("team", [{ command: "echo hi" }], { "skills/ship/SKILL.md": "---\nname: ship\ndescription: Ships a release.\n---\nShip it.\n", "agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews a change.\n---\nReview it.\n" });
  profileOn("Work");
  profileOn("Home");
  const listed = () => panel["packdeck.dedupe"]({}).activeDuplicates.map(({ harness, kind }) => `${harness} ${kind}`).sort();
  // Codex reads no subagent from a plugin.
  const given = ["claude agent", "claude skill", "codex skill", "grok agent", "grok skill"];
  assert.deepEqual(listed(), given);
  const copy = (slug: string) => fs.cpSync(path.join(plugin, "..", slug), path.join(homes.gemini, "plugins", slug), { recursive: true });
  copy("pd-work");
  assert.deepEqual(listed(), given);
  copy("pd-home");
  assert.deepEqual(listed(), ["antigravity agent", "antigravity skill", ...given]);
});

test("packdeck dedupe --verify-grok pairs a plugin's hooks with a settings hook that names the installed program and with a hook file of the person's own that runs the same script", (t) => {
  const { root, homes, add, allowAll, profileOn } = open(t);
  const script = "exit 0\n", own = path.join(homes.userHome!, "my hooks", "check.sh"), mine = path.join(homes.grok, "hooks", "mine.json");
  add("guard", [{ matcher: "Bash", command: "echo hi" }, { matcher: "Grep", command: `sh "${ROOT}/check.sh"` }], { "check.sh": script });
  allowAll();
  profileOn();
  write(own, script);
  write(mine, declared([{ matcher: "Grep", command: `sh "${own}"` }]));
  const plugin = path.join(homes.grok, "plugins", "pd-work"), said = path.join(root, "inspect.json"), grok = path.join(root, process.platform === "win32" ? "grok.cmd" : "grok.sh");
  write(said, JSON.stringify({
    hooks: [
      { event: "pre_tool_use", matcher: "Bash", hookType: "command", target: "echo hi", source: { type: "user", path: homes.claude } },
      { event: "(plugin)", matcher: null, hookType: "file", target: path.join(plugin, "hooks", "hooks.json"), source: { type: "plugin", plugin_name: "pd-work" } },
      { event: "(file)", matcher: null, hookType: "file", target: mine, source: { type: "user", path: homes.grok } },
    ],
    plugins: [{ name: "pd-work", enabled: true, path: plugin }],
  }));
  write(grok, process.platform === "win32" ? `@echo off\r\ntype "${said}"\r\n` : `#!/bin/sh\nwhile IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < '${said}'\n`);
  assert.deepEqual(verifyGrokInspect(homes, { grokBin: grok }).duplicateHooks.map(({ matcher, sources }) => [matcher, sources]), [["Bash", [`user:${homes.claude}`, "plugin:pd-work"]], ["Grep", ["plugin:pd-work", `file:${mine}`]]]);
});
