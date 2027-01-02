// Intent: an approved pack hook that an agent's own settings already run is shown as a duplicate, where the list used to
// call it unique, and as running twice only while it does: Packdeck names what it knows and never guesses (VISION.md).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { activeCopies, grokCustodyOf } from "../src/apply.ts";
import { loadApprovals } from "../src/approvals.ts";
import { comparableHookIdentity, needsShellExecution, verifyGrokInspect } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { computeLoadout } from "../src/loadout.ts";
import { scanNativePlugins } from "../src/native-plugins.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { shellVariables } from "../src/hook-home.ts";
import { previewHookTest, runHookTest } from "../src/hook-runner.ts";
import { defaultHomes, entityAllowRoots, homesFromEnv } from "../src/paths.ts";
import { antigravityMatcher, PARTS_RECORD } from "../src/plugin-parts.ts";
import { loadState, saveState } from "../src/store.ts";
import { closed, passesThrough } from "./agent-folders.ts";
import { readsEverything } from "./deny-read.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { scopeExecutableSearch, scopeHomeFolder, writeExecutableStandIn } from "./executable-stand-in.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const ROOT = "${CLAUDE_PLUGIN_ROOT}";
type Hook = { event?: string; matcher?: string; command: string };
type Agent = "claude" | "codex" | "antigravity" | "grok";
// Independent of the writer and duplicate matcher: HOOK_EVENT_NAMES in the Codex source (codex-rs/hooks/src/lib.rs).
const codexSupported = new Set([
  "PreModelRequest", "PostModelRequest", "PreToolUse", "PermissionRequest", "PostToolUse", "PreCompact", "PostCompact",
  "SessionStart", "SessionEnd", "UserPromptSubmit", "SubagentStart", "SubagentStop", "Stop", "Interrupt",
]);
// The events Antigravity has in its own form, from agy plugin validate 1.6.4 and Google's hooks page of December 2026.
const antigravitySupported = ["SessionStart", "PreInvocation", "PostInvocation", "Stop", "PreToolUse", "PostToolUse"];

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
}

function declared(hooks: Hook[]): string {
  const events: Record<string, unknown[]> = {};
  for (const { event = "PreToolUse", matcher, command } of hooks) (events[event] ??= []).push({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command }] });
  return JSON.stringify({ hooks: events });
}

// A program that answers grok inspect with what the file said holds.
const inspectStandIn = (said: string) => (process.platform === "win32" ? `@echo off\r\ntype "${said}"\r\n` : `#!/bin/sh\nwhile IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < '${said}'\n`);

// The full path of a stand-in program, whose file has an ending on Windows.
const installed = (bin: string, name: string) => path.join(bin, fs.readdirSync(bin).find((file) => path.parse(file).name === name)!);

// node:test runs after hooks in the order they were added, so a home that saved the PATH of the home before it would put that
// one back last, for every later test. Each home therefore puts the computer's own PATH back first.
let restoreSearch = () => {};

// The home's name holds a space, as a Windows account's often does, and "$&", which a text replacement reads as its match.
// Given variables, it is a Windows computer that starts Packdeck with them.
function open(t: TestContext, name = "First $& Last", windows?: (home: string) => Record<string, string>) {
  const root = scratchFolder(t, "packdeck-pack-duplicates-");
  const home = path.join(root, name);
  const bin = path.join(root, "bin");
  for (const name of ["sh", "node", "echo", "true"]) writeExecutableStandIn(bin, name);
  restoreSearch();
  restoreSearch = scopeExecutableSearch(bin);
  t.after(restoreSearch);
  const env = windows?.(home);
  const homes = !env ? defaultHomes(home) : process.platform === "win32" ? homesFromEnv(env, home) : { ...defaultHomes(home), windowsEnv: shellVariables(env) };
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

test("bounded check: Apply keeps identical scripts given files from different packs, but omits true repeats in the profile", (t) => {
  const starts = process.platform === "win32" ? ["node "] : ["node ", ""];
  for (const launcher of starts) {
    const { homes, plugin, panel, add, allowAll } = open(t);
    const start = `${launcher}"${ROOT}/check.mjs"`;
    const script = "#!/usr/bin/env node\nprocess.exit(0);\n";
    const hooks = [
      { event: "PreToolUse", matcher: "Bash", command: `${start} "${ROOT}/rules.txt"` },
      { event: "PostToolUse", matcher: "Bash", command: `${start} --rules="${ROOT}/rules.txt"` },
      { event: "SessionStart", command: `${start} --literal` },
    ];
    add("first", [...hooks, hooks[0]], { "check.mjs": script, "rules.txt": "first rule\n" });
    add("second", hooks, { "check.mjs": script, "rules.txt": "second rule\n" });
    allowAll();
    panel["packdeck.profile.create"]({ name: "Work" });
    for (const pack of ["first", "second"]) panel["packdeck.profile.add"]({ name: "Work", pack });
    panel["packdeck.profile.switch"]({ name: "Work", enabled: true });

    const read = (root: string, file: string) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
    const grok = path.join(homes.grok, "plugins", "pd-work");
    type Command = { command: string };
    type Group = Command | { hooks: Command[] };
    const targets: { root: string; hooks: Record<string, Group[]>; name: string }[] = [
      { name: "Claude Code", root: plugin, hooks: read(plugin, "hooks/hooks.json").hooks },
      { name: "Codex", root: plugin, hooks: read(plugin, "hooks/codex-hooks.json").hooks },
      { name: "Grok Build", root: grok, hooks: read(grok, "hooks/hooks.json").hooks },
    ];
    // On Windows the scratch executable path can need quoting, which the Antigravity writer refuses.
    if (process.platform !== "win32") {
      const groups: Record<string, Group[]> = {};
      for (const entries of Object.values(read(plugin, "hooks.json")) as Record<string, Group[]>[]) {
        for (const [event, hooks] of Object.entries(entries)) (groups[event] ??= []).push(...hooks);
      }
      targets.push({ name: "Antigravity", root: plugin, hooks: groups });
    }
    for (const target of targets) {
      const commands = (event: string) => (target.hooks[event] ?? []).flatMap((group) => "hooks" in group ? group.hooks : [group]).map(({ command }) => command);
      for (const { event } of hooks.slice(0, 2)) {
        const where = `${launcher || "direct"}, ${target.name}, ${event}`;
        const data = commands(event).map((command) => {
          const file = /parts\/[\da-f]+\/rules\.txt/.exec(command)?.[0];
          assert.ok(file, where);
          return fs.readFileSync(path.join(target.root, file), "utf8");
        });
        assert.deepEqual(data.sort(), ["first rule\n", "second rule\n"], where);
      }
      assert.equal(commands("SessionStart").length, 1, `${launcher || "direct"}, ${target.name}, literal repeat`);
    }
  }
});

test("bounded check: a pack's hook is a duplicate exactly when Claude Code's settings run the same script with the same arguments on the same event and matcher, whatever name the copy has (448 pairs)", (t) => {
  const node = { file: "check.mjs", text: "process.exit(0);\n" }, shell = { file: "check.sh", text: "#!/usr/bin/env sh\nexit 0\n" }, bare = { ...shell, file: "check" };
  // The words a pack starts its script with, and the two ways a person's settings may start their copy of it.
  const starts = [{ ...node, pack: "node ", own: ["node ", "/usr/bin/node "] }, { ...shell, pack: "sh ", own: ["sh ", ""] }, { ...shell, pack: "", own: ["", "sh "] }, { ...bare, pack: "", own: ["", "sh "] }];
  const spellings = [(file: string) => `"${ROOT}/${file}"`, (file: string) => `"${ROOT}"/${file}`, (file: string) => `${ROOT}/${file}`];
  const folders = ["", "scripts/", "my scripts/"];
  const hooks = starts.flatMap((start) => folders.flatMap((folder) =>
    spellings.slice(0, folder.includes(" ") ? 1 : undefined).map((spell) => ({ ...start, command: `${start.pack}${spell(`${folder}${start.file}`)} --branch "release 1"` }))));
  const pairs: Record<string, { duplicate: boolean; event?: string; matcher?: string; words?: string; copy?: string }> = {
    "the same hook": { duplicate: true },
    "a copy under another name": { duplicate: true, copy: "copied-" },
    "a script with other bytes": { duplicate: false, copy: "other-" },
    "no arguments": { duplicate: false, words: "" },
    "one argument more": { duplicate: false, words: ' --branch "release 1" --force' },
    "another argument": { duplicate: false, words: ' --branch "release 2"' },
    "another event": { duplicate: false, event: "PostToolUse" },
    "another matcher": { duplicate: false, matcher: "Other" },
  };
  const { homes, add, allowAll, list } = open(t);
  add("guard", hooks.map(({ command }, index) => ({ matcher: `Tool${index}`, command })), Object.fromEntries([node, shell, bare].flatMap(({ file, text }) => folders.map((folder) => [`${folder}${file}`, text]))));
  for (const { file, text } of [node, shell, bare]) {
    for (const copy of ["", "copied-"]) write(path.join(homes.claude, "hooks", `${copy}${file}`), text);
    write(path.join(homes.claude, "hooks", `other-${file}`), `${text}\n`);
  }
  const settings = ({ event, matcher = "", words = ' --branch "release 1"', copy = "" }: (typeof pairs)[string], way: number) => write(path.join(homes.claude, "settings.json"), declared(hooks.map(({ file, own }, index) =>
    ({ event, matcher: `${matcher}Tool${index}`, command: `${own[way]}"${path.join(homes.claude, "hooks", `${copy}${file}`)}"${words}` }))));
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
  assert.equal(checked, 448);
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
test("bounded check: a settings hook that names its script through the home folder is the pack's hook exactly when sh would start that script (2 homes, 6 settings files, 49 commands)", { skip: process.platform === "win32" && "needs macOS or Linux, whose own sh this check asks" }, (t) => {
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
  // Tools Antigravity has names for, since a pack's hook for any other tool is the same as none in its settings.
  const tools = ["Bash", "Read", "Grep", "Glob", "WebFetch", "Task"];
  const matcherOf = (index: number) => tools.filter((_, bit) => (index + 1) & (1 << bit)).join("|");
  let checked = 0, same = 0;
  for (const name of ["plain", "First $& O'Last"]) {
    const { home, homes, panel, plugin, add, allowAll, profileOn } = open(t, name);
    // The folder with an S after the home's name is where $HOMES would lead if it were read as $HOME.
    for (const [folder, script, says] of [[home, "check", "ran"], [home, "other", "other"], [`${home}S`, "check", "ran"]]) write(path.join(folder, ".claude", "hooks", `${script}.sh`), `#!/bin/sh\necho "${says} $*"\n`);
    const starts = ({ command, args }: Entry) => {
      const [program, words] = args ? [`/bin/${command}`, args] : ["/bin/sh", ["-c", command]];
      return spawnSync(program, words, { cwd: homes.claude, env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8" }).stdout === `ran${ends}\n`;
    };
    const entries = commands.map((entry, index) => ({ ...entry, matcher: matcherOf(index), starts: starts(entry) }));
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
      const named = (matcher: string) => (runs.includes("antigravity") ? antigravityMatcher(matcher)! : matcher);
      const where = `${path.relative(home, file)} in a home named ${name}`, was = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
      const settings = () => write(file, file.endsWith(".toml")
        ? `${was ?? ""}\n${entries.map(({ matcher, command, args }) => `[[hooks.pre_tool_use]]\nmatcher = "${matcher}"\ncommand = ${JSON.stringify(command)}\n${args ? `args = ${JSON.stringify(args)}\n` : ""}`).join("\n")}`
        : JSON.stringify({ ...JSON.parse(was ?? "{}"), hooks: { PreToolUse: entries.map(({ matcher, command, args }) => ({ matcher: named(matcher), hooks: [{ type: "command", command, args }] })) } }));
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
      assert.deepEqual(beside("installed", "active-duplicate"), twice ? [matchers(true), matchers(false)] : [[], entries.map(({ matcher }) => named(matcher)).sort()], `the settings hooks: ${where}`);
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

// Agents and folders: never omit an approved hook for a home path that the settings shell does not read as that folder.
// The shell gets the declared HOME, not the one Packdeck used to find the settings. PowerShell's quoted path is text.
test("bounded check: only a matching shell and home suppress a pack hook in the list and generated plugins", { skip: process.platform === "win32" && "uses the system sh" }, (t) => {
  const { home, homes, panel, plugin, add, allowAll, profileOn, list } = open(t);
  const at = ".claude/hooks/check.sh", plainAt = "check.sh", script = '#!/bin/sh\nprintf "checked:%s\\n" "$1"\n', away = path.join(home, "other");
  for (const file of [at, plainAt]) {
    write(path.join(home, file), script);
    // A second command cannot execute this script directly. Only the interpreter can read it.
    fs.chmodSync(path.join(home, file), 0o644);
  }
  // A fallback to reading the unexpanded word beside the settings would also find matching bytes.
  for (const word of ["~", "$HOME"]) write(path.join(homes.claude, word, at), script);
  const settings = path.join(homes.claude, "settings.json"), local = path.join(homes.claude, "settings.local.json");
  type Entry = { command: string; shell?: string; env?: { HOME: string }; direct?: boolean; argument?: string };
  const entries: Entry[] = [`~/${at}`, `"$HOME/${at}"`].flatMap((word) => [
    { command: `sh ${word}` }, { command: `sh ${word}`, shell: "bash" }, { command: `sh ${word}`, env: { HOME: away } },
    { command: `sh ${word} # don't start anything else` }, { command: `sh ${word}'` },
  ]);
  entries.push({ command: `"$HOME/${at}"`, shell: "powershell", direct: true }, { command: `sh "$HOME/${at}` },
    { command: `sh "$HOME/${at}"\r\n# note` }, { command: `sh "$HOME/${at}" # note\r\n` },
    { command: `sh # note\n"$HOME/${at}"` }, { command: `# note\nsh "$HOME/${at}"` },
    { command: `sh \\\n~/${plainAt}` }, { command: `sh \\\n~/${at}` }, { command: `sh "${path.join(home, at)}" \\\n~/notes`, argument: " '~/notes'" });
  for (const argument of ["", " '~/notes'", " text~/notes", ' "~/notes"']) {
    entries.push({ command: `sh "${path.join(home, at)}"${argument}`, argument });
  }
  const expected = entries.map(({ argument = "" }) => {
    const run = spawnSync("/bin/sh", ["-c", `sh "${path.join(home, at)}"${argument}`], { cwd: homes.claude, env: { PATH: "/usr/bin:/bin", HOME: home }, encoding: "utf8" });
    assert.ifError(run.error);
    assert.equal(run.status, 0);
    return run.stdout;
  });
  const hooks = entries.map(({ command, shell, env }, index) => ({ matcher: `Tool${index}`, hooks: [{ type: "command", command, shell, env }] }));
  add("guard", hooks.map(({ matcher }, i) => ({ matcher, command: `${entries[i].direct ? "" : "sh "}"${ROOT}/check.sh"${entries[i].argument ?? ""}` })), { "check.sh": script });
  allowAll();
  profileOn();
  const original = JSON.parse(fs.readFileSync(settings, "utf8")), grok = path.join(homes.grok, "config.toml");
  for (const [file, folder] of [[settings, home], [settings, away], [local, home], [local, away], [grok, home]] as const) {
    const env = { HOME: folder };
    if (file === grok) {
      // Claude Code's HOME does not reach commands in Grok Build's own settings.
      write(settings, JSON.stringify({ ...original, env: { HOME: away } }));
      for (const { matcher, hooks: [entry] } of hooks) {
        const { command, shell, env } = entry;
        fs.appendFileSync(grok, `\n[[hooks.pre_tool_use]]\nmatcher = "${matcher}"\ncommand = ${JSON.stringify(command)}\n`
          + (shell ? `shell = "${shell}"\n` : "") + (env ? `env = { HOME = ${JSON.stringify(env.HOME)} }\n` : ""));
      }
    } else {
      write(settings, JSON.stringify({ ...original, hooks: { PreToolUse: hooks }, env: file === settings ? env : undefined }));
      write(local, JSON.stringify({ env: file === local ? env : undefined }));
    }
    const runs = entries.map(({ command, shell, env: own }, i) => {
      if (shell === "powershell") return false;
      const run = spawnSync(shell === "bash" ? "/bin/bash" : "/bin/sh", ["-c", command], { cwd: homes.claude, env: { PATH: "/usr/bin:/bin", ...env, ...own }, encoding: "utf8" });
      assert.ifError(run.error);
      return run.status === 0 && run.stdout === expected[i];
    });
    panel["packdeck.dedupe"]({ fix: true });
    const packs = list("library");
    const where = `${path.basename(file)} HOME=${folder}`;
    for (const [i, { matcher }] of hooks.entries()) {
      const pack = packs.find((item) => item.matcher === matcher)!;
      assert.equal(pack.duplicateStatus.status, runs[i] ? "inactive-duplicate" : "unique", `${where} ${JSON.stringify(entries[i])}`);
    }
    for (const directory of [plugin, path.join(homes.grok, "plugins", "pd-work")]) {
      const written = JSON.parse(fs.readFileSync(path.join(directory, "hooks", "hooks.json"), "utf8"));
      const held = hooks.filter((_, i) => !runs[i] || (file === grok && directory === plugin));
      assert.deepEqual(written.hooks.PreToolUse.map((group: Hook) => group.matcher).sort(), held.map(({ matcher }) => matcher).sort(), `${where} ${directory}`);
    }
  }
  // Escaped $HOME inside double quotes stays literal even when HOME is overridden, so a genuine settings duplicate still matches.
  const escaped = `sh "${path.join(home, at)}" "\\$HOME/notes"`, literal = `sh "${path.join(home, at)}" '$HOME/notes'`;
  const runLiteral = (command: string, folder: string) => spawnSync("/bin/sh", ["-c", command], { cwd: homes.claude, env: { PATH: "/usr/bin:/bin", HOME: folder }, encoding: "utf8" }).stdout;
  assert.equal(runLiteral(escaped, away), runLiteral(literal, home));
  write(local, "{}");
  write(settings, JSON.stringify({ ...original, env: { HOME: away }, hooks: { PreToolUse: [{ matcher: "EscapedDollar", hooks: [{ type: "command", command: escaped }] }] } }));
  write(grok, `[[hooks.pre_tool_use]]\nmatcher = "EscapedDollar"\ncommand = ${JSON.stringify(literal)}\n`);
  assert.deepEqual(list("installed").filter((item) => item.matcher === "EscapedDollar").map((item) => [item.rootId, item.duplicateStatus.status, item.duplicateStatus.harnesses]),
    [["claude", "active-duplicate", ["grok"]], ["grok", "active-duplicate", ["grok"]]]);
  assert.deepEqual(panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind, name }) => kind === "hook" && name.includes(":EscapedDollar:")).map(({ harness }) => harness), ["grok"]);
});

// The same handler can be written several ways in Grok's TOML. Only the one given the matching HOME may replace a pack copy.
test("Grok handler tables keep each HOME with its command in Source, the hook list and the plugin", { skip: process.platform === "win32" && "POSIX home paths" }, (t) => {
  const { home, homes, panel, add, allowAll, profileOn, list } = open(t);
  const script = "#!/bin/sh\necho checked\n", file = path.join(homes.claude, "check.sh");
  write(file, script);
  const command = `command = 'sh ~/.claude/check.sh'`;
  const forms = [
    (value: string) => `${command}\nenv.HOME = ${value}`,
    (value: string) => `${command}\nenv = { HOME = ${value}, DEBUG = true }`,
    (value: string) => `${command}\n[hooks.pre_tool_use.env]\nHOME = ${value}\nDEBUG = true`,
    (value: string) => `${command}\n[projects.${value}]\ntrust_level = 'trusted'\n[hooks.pre_tool_use.env]\nHOME = ${value}`,
    (value: string) => `[[hooks.pre_tool_use.hooks]]\n${command}\nenv.HOME = ${value}`,
    (value: string) => `[[hooks.pre_tool_use.hooks]]\n${command}\n[hooks.pre_tool_use.hooks.env]\nHOME = ${value}`,
    (value: string) => `hooks = [{ ${command}, env.HOME = ${value}, env.DEBUG = true }]`,
  ];
  const handlers = forms.flatMap((form, i) => [home, path.join(home, "other")].map((folder, j) => ({
    matcher: `Tool${2 * i + j}`, matches: folder === home, body: form(JSON.stringify(folder)),
  })));
  for (const body of [`${command}\nshell = 1`, `[[hooks.pre_tool_use.hooks]]\n${command}\nshell = false`, `hooks = [{ ${command}, shell = [] }]`]) {
    handlers.push({ matcher: `Tool${handlers.length}`, matches: false, body });
  }
  const blocks = handlers.map(({ matcher, body }) => `[[hooks.pre_tool_use]]\nmatcher = "${matcher}"\n${body}\n`).join("\n");
  const groups = [home, path.join(home, "other")].map((folder, i) => {
    const matcher = `Array${i}`;
    const body = `{ matcher = "${matcher}", hooks = [{ ${command}, env.HOME = ${JSON.stringify(folder)} }] }`;
    handlers.push({ matcher, matches: folder === home, body });
    return body;
  });
  write(path.join(homes.grok, "config.toml"), `hooks.PreToolUse = [${groups.join(", ")}]\n${blocks}`);
  add("guard", handlers.map(({ matcher }) => ({ matcher, command: `sh "${ROOT}/check.sh"` })), { "check.sh": script });
  allowAll();
  profileOn();
  const mine = list("installed"), packs = list("library");
  for (const { matcher, matches, body } of handlers) {
    const id = mine.find((item) => item.matcher === matcher)!.id;
    assert.equal(panel["packdeck.hooks.read"]({ id }).scriptPath, matches ? file : undefined, body);
    assert.equal(packs.find((item) => item.matcher === matcher)!.duplicateStatus.status, matches ? "inactive-duplicate" : "unique", body);
  }
  const written = JSON.parse(fs.readFileSync(path.join(homes.grok, "plugins", "pd-work", "hooks", "hooks.json"), "utf8"));
  assert.deepEqual(written.hooks.PreToolUse.map((group: Hook) => group.matcher).sort(), handlers.filter((item) => !item.matches).map((item) => item.matcher).sort());
});

// Grok's disabled list and saved guardrails depend on the handler indices and matcher, not just its command.
test("checking a Grok child environment preserves the next hook's saved identity", { skip: process.platform === "win32" && "POSIX home paths" }, (t) => {
  const { homes, panel, list } = open(t);
  const saved = "user:pre_tool_use[0].hooks[1]";
  write(path.join(homes.grok, "disabled-hooks"), `${saved}\n`);
  write(path.join(homes.claude, "check.sh"), "#!/bin/sh\necho checked\n");
  const config = (child: string) => write(path.join(homes.grok, "config.toml"), `[[hooks.pre_tool_use]]
matcher = "Bash"
[[hooks.pre_tool_use.hooks]]
command = "sh ~/.claude/check.sh"
${child}
[[hooks.pre_tool_use.hooks]]
command = "echo second"
`);
  config("");
  const before = list("installed").find((hook) => hook.command === "echo second")!;
  config('[hooks.pre_tool_use.hooks.env]\nHOME = "/another"');
  const hooks = list("installed");
  const second = hooks.find((hook) => hook.command === "echo second")!;
  assert.deepEqual([second.id, second.tagKey, second.grokHookName, second.matcher, second.states[0].status],
    [before.id, before.tagKey, saved, "Bash", "off-external"]);
  const first = hooks.find((hook) => hook.command === "sh ~/.claude/check.sh")!;
  assert.equal(first.env?.HOME, "/another");
  assert.equal(panel["packdeck.hooks.read"]({ id: first.id }).scriptPath, undefined);
});

// The runner already reads attached child tables. Reading detached ones and dotted keys to compare HOME
// must not give their values to the hook list or Test Hook.
test("TOML home comparison keeps private settings out of hook JSON, previews and test processes", { skip: process.platform === "win32" && "uses the system sh" }, async (t) => {
  const { homes, home, list } = open(t);
  const marker = "private-test-value", options = { baseEnv: fileOnlyEnv(home) };
  write(path.join(homes.grok, "check.sh"), 'if [ -n "$API_TOKEN" ]; then echo leaked; else echo private; fi\n');
  const command = `command = '/bin/sh ./check.sh'`;
  const bodies = [`${command}\nenv.API_TOKEN = '${marker}'`, `${command}\n[ui]\ntheme = 'dark'\n[hooks.pre_tool_use.env]\nAPI_TOKEN = '${marker}'`,
    `hooks = [{ ${command}, env.API_TOKEN = '${marker}' }]`, `url = 'https://example.invalid/check'\nheaders.Authorization = '${marker}'`];
  write(path.join(homes.grok, "config.toml"), bodies.map((body) => `[[hooks.pre_tool_use]]\n${body}\n`).join("\n"));
  const hooks = list("installed");
  assert.equal(hooks.length, bodies.length);
  assert.equal(JSON.stringify(hooks).includes(marker), false);
  for (const { id, kind } of hooks) {
    const preview = previewHookTest(homes, homes.packdeck, id, options);
    assert.equal(JSON.stringify(preview).includes(marker), false);
    if (kind === "http") {
      assert.equal(preview.httpRequest?.dryRun, true);
      assert.equal(preview.httpRequest?.headers.Authorization, undefined);
    } else {
      const result = await runHookTest(homes, homes.packdeck, id, { ...options, previewHash: preview.previewHash, confirmed: true });
      assert.equal(result.stdout, "private\n");
    }
  }
});

// Malformed settings cannot supply the shell or home a byte match requires, even though the runner accepts only string fields.
test("malformed shell and HOME fields do not make a retained hook look like a duplicate", { skip: process.platform === "win32" && "POSIX home paths" }, (t) => {
  const { homes, panel, add, allowAll, profileOn, list, held } = open(t);
  const script = "#!/bin/sh\necho checked\n";
  write(path.join(homes.claude, "check.sh"), script);
  const entries = [{ shell: null }, { env: { HOME: null } }, { env: null }].map((entry) => ({ ...entry, command: "sh ~/.claude/check.sh" }));
  const PreToolUse = [{ hooks: entries }];
  write(path.join(homes.claude, "settings.json"), JSON.stringify({ hooks: { PreToolUse } }));
  write(path.join(homes.gemini, "hooks.json"), JSON.stringify({ Guard: { PreToolUse } }));
  add("guard", [{ command: `sh "${ROOT}/check.sh"` }], { "check.sh": script });
  allowAll();
  profileOn();
  assert.equal(held("claude", "check.sh"), 1);
  assert.equal(list("library")[0].duplicateStatus.status, "unique");
  const installed = list("installed").filter((hook) => hook.command === entries[0].command);
  assert.equal(installed.length, 2 * entries.length);
  for (const { id } of installed) assert.equal(panel["packdeck.hooks.read"]({ id }).scriptPath, undefined);
});

// Intent: on Windows a pack's hook is left out of Claude Code's plugin only when the settings' copy of it will start, since a
// hook that runs twice is better than one that never runs. Rule: it is left out exactly when the hook's shell is known to
// start the script: Git Bash when it is installed and nothing names another home folder, or PowerShell when the hook asks
// for it. Grok Build reads the same settings in a shell of its own.
test("bounded check: on Windows a pack's hook is left out for Claude Code alone, and only where the shell its settings hook gets starts that script (17 setups, 4 shell settings, 13 commands)", (t) => {
  const at = ".claude/hooks/check.mjs", back = at.replaceAll("/", "\\"), script = 'console.log(["ran", ...process.argv.slice(2)].join(" "));\n';
  // Whether Git Bash starts the script with the words the pack's hook gives it, then whether Windows PowerShell does, in a
  // home whose name holds a space.
  const commands: [command: string, bash: boolean, powershell: boolean, words?: string, given?: string][] = [
    [`node ~/${at}`, true, false], [`node "$HOME/${at}"`, true, true], [`node "\${HOME}/${at}"`, true, true], [`node "$HOME"/${at}`, true, false],
    [`node $HOME/${at}`, false, true], [`"node" "$HOME/${at}"`, true, false], [`node "~/${at}"`, false, false], [`node '~/${at}'`, false, false],
    [`node '$HOME/${at}'`, false, false], [`node ~/${back}`, false, false], [`node "$HOME\\${back}"`, false, true],
    [`node "$HOME/${at}"`, true, false, " --strict @all"], [`node "$HOME/${at}"`, true, false, String.raw` "a\\b"`, String.raw` a\b`],
  ];
  const root = scratchFolder(t, "packdeck-git-for-windows-");
  // Opening a scratch home replaces PATH with a folder of stand-ins.
  const computerPath = process.env.PATH ?? "";
  const git = (name: string, files: string[]) => { for (const file of files) write(path.join(root, name, file), ""); return path.join(root, name, "cmd"); };
  const full = git("Git", ["cmd/git.exe", "mingw64/bin/git.exe", "bin/bash.exe"]), small = git("MinGit", ["cmd/git.exe"]), wsl = path.join(git("Windows", ["System32/bash.exe"]), "..", "System32", "bash.exe"), bash = path.join(root, "Git", "bin", "bash.exe");
  const own = (home: string) => {
    const drive = path.parse(home).root.replace(/[\\/]$/, "");
    return { HOMEDRIVE: drive || "/", HOMEPATH: home.slice(drive.length || 1), UserProfile: home };
  };
  // The variables beside the account's own, and the shells Packdeck can then tell will read the home folder.
  const setups: { name: string; env?: Record<string, string>; settings?: Record<string, string>; local?: Record<string, string>; fromHere?: true; bash?: false; powershell?: false }[] = [
    { name: "Git for Windows on PATH", env: { Path: [path.join(root, "bin"), full].join(path.delimiter) } },
    { name: "Packdeck started from Git Bash", env: { PATH: [path.join(root, "Git", "mingw64", "bin"), full].join(path.delimiter), HOME: "" } },
    { name: "Git Bash named in the environment", env: { CLAUDE_CODE_GIT_BASH_PATH: bash } },
    { name: "Git Bash named in the settings", settings: { CLAUDE_CODE_GIT_BASH_PATH: bash } },
    { name: "no Git Bash", bash: false },
    { name: "a Git without Git Bash", env: { PATH: small }, bash: false },
    { name: "a Git without Git Bash before Git for Windows", env: { PATH: [small, full].join(path.delimiter) }, bash: false },
    { name: "a named Git Bash that is gone", env: { PATH: full, CLAUDE_CODE_GIT_BASH_PATH: path.join(root, "gone", "bin", "bash.exe") }, bash: false },
    { name: "the bash of Windows' own Linux named as Git Bash", env: { PATH: full, CLAUDE_CODE_GIT_BASH_PATH: wsl }, bash: false },
    { name: "a command prefix", env: { PATH: full, CLAUDE_CODE_SHELL_PREFIX: "log.exe" }, bash: false },
    { name: "paths passed on as Git Bash writes them", settings: { MSYS_NO_PATHCONV: "1" }, env: { PATH: full }, bash: false },
    { name: "some paths passed on as Git Bash writes them", env: { PATH: full, MSYS2_ARG_CONV_EXCL: "*" }, bash: false },
    { name: "another HOME", env: { PATH: full, HOME: root }, bash: false, powershell: false },
    { name: "another HOMEPATH", env: { PATH: full, HOMEPATH: own(root).HOMEPATH }, bash: false, powershell: false },
    { name: "another HOME in the local settings", env: { PATH: full }, local: { HOME: root }, bash: false, powershell: false },
    { name: "a HOME that names the folder only from here", env: { PATH: full }, fromHere: true, bash: false, powershell: false },
    { name: "no home folder named", env: { PATH: full, HOMEPATH: "", USERPROFILE: "" }, bash: false, powershell: false },
  ];
  const shells = [undefined, "bash", "powershell", "zsh"];
  const entries = shells.flatMap((shell) => commands.map(([command, inBash, inPowerShell, words = " --strict"], index) =>
    ({ matcher: `Tool${shell ?? ""}${index}`, command: `${command}${words}`, words, shell, starts: (known: { bash?: false; powershell?: false }) =>
      shell === "powershell" ? inPowerShell && known.powershell !== false : shell !== "zsh" && inBash && known.bash !== false })));
  const sorted = (hooks: { matcher: string }[]) => hooks.map(({ matcher }) => matcher).sort();
  let left = 0;
  for (const setup of setups) {
    const { home, homes, panel, plugin, add, allowAll, profileOn, list } = open(t, "First Last", (home) => {
      const env: Record<string, string> = own(home);
      for (const [name, value] of Object.entries(setup.env ?? {})) env[name === "USERPROFILE" ? "UserProfile" : name] = value;
      if (setup.fromHere) env.HOME = process.platform === "win32" ? home.slice("C:".length) : path.relative(process.cwd(), home);
      return env;
    });
    // Off Windows these are files whose names hold backslashes.
    for (const file of [`${home}/${at}`, `${home}/${back}`, `${home}\\${back}`]) write(file, script);
    if (process.platform === "win32" && setup === setups[0]) {
      const real = computerPath.split(path.delimiter).map((folder) => path.join(folder, "..", "bin", "bash.exe")).find((file) => fs.existsSync(file));
      assert.ok(real, "this check asks the Git Bash of the Git for Windows on PATH");
      const env = { ...process.env, ...own(home), HOME: home, USERPROFILE: home, PATH: [path.dirname(process.execPath), computerPath].join(path.delimiter) };
      const ran = (program: string, args: string[], words: string) => spawnSync(program, args, { cwd: homes.claude, env, encoding: "utf8" }).stdout.trim() === `ran${words}`;
      for (const [command, inBash, inPowerShell, words = " --strict", given = words] of commands) {
        // Git Bash may open a quoted path with backslashes too, which Packdeck does not count on.
        if (!command.startsWith('node "$HOME\\')) assert.equal(ran(real, ["-c", `${command}${words}`], given), inBash, `Git Bash: ${command}`);
        assert.equal(ran("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `${command}${words}`], given), inPowerShell, `Windows PowerShell: ${command}`);
      }
    }
    add("guard", entries.map(({ matcher, words }) => ({ matcher, command: `node "${ROOT}/check.mjs"${words}` })), { "check.mjs": script });
    allowAll();
    profileOn();
    const settings = path.join(homes.claude, "settings.json");
    write(path.join(homes.claude, "settings.local.json"), JSON.stringify({ env: setup.local }));
    write(settings, JSON.stringify({ env: setup.settings, hooks: { PreToolUse: entries.map(({ matcher, command, shell }) => ({ matcher, hooks: [{ type: "command", command, shell }] })) } }));
    const matchers = (started: boolean) => sorted(entries.filter(({ starts }) => starts(setup) === started));
    const marked = (kind: "installed" | "library", status: string) => {
      const hooks = list(kind);
      assert.deepEqual([...new Set(hooks.flatMap(({ duplicateStatus }) => duplicateStatus.harnesses ?? []))], matchers(true).length > 0 ? ["claude"] : [], setup.name);
      return [sorted(hooks.filter(({ duplicateStatus }) => duplicateStatus.status === status)), sorted(hooks.filter(({ duplicateStatus }) => duplicateStatus.status === "unique"))];
    };
    for (const kind of ["library", "installed"] as const) assert.deepEqual(marked(kind, "active-duplicate"), [matchers(true), matchers(false)], `the ${kind} hooks beside each other: ${setup.name}`);
    const reported = panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook").map(({ harness, name }) => ({ matcher: `${harness}:${name.split(":")[1]}` }));
    assert.deepEqual(sorted(reported), matchers(true).map((matcher) => `claude:${matcher}`), `packdeck dedupe: ${setup.name}`);
    panel["packdeck.dedupe"]({ fix: true });
    const heldIn = (file: string) => sorted(JSON.parse(fs.readFileSync(file, "utf8")).hooks.PreToolUse);
    assert.deepEqual(heldIn(path.join(plugin, "hooks", "hooks.json")), matchers(false), `held in Claude Code's plugin: ${setup.name}`);
    for (const file of [path.join(plugin, "hooks", "codex-hooks.json"), path.join(homes.grok, "plugins", "pd-work", "hooks", "hooks.json")]) assert.deepEqual(heldIn(file), sorted(entries), `held in ${file}: ${setup.name}`);
    assert.deepEqual(marked("library", "inactive-duplicate"), [matchers(true), matchers(false)], `the pack's hooks once left out: ${setup.name}`);
    left += matchers(true).length;
  }
  // Git Bash starts the script from 7 of the 13 commands and is known in 4 setups, for 2 of the shell settings.
  // PowerShell starts it from 4 and is known in 12 setups.
  assert.deepEqual([setups.length * entries.length, left], [17 * 4 * 13, 4 * 2 * 7 + 12 * 4]);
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
  // The disabled copy is still on disk. Losing access to the setting is not evidence that the copy began running.
  if (!readsEverything) closed([path.join(homes.gemini, "config.json")], () => {
    const { hooks, dedupe, settingsError } = panel["packdeck.snapshot"]();
    assert.ok(settingsError?.includes(path.join(homes.gemini, "config.json")));
    assert.equal(hooks.length, 2);
    assert.ok(hooks.every((hook) => hook.duplicateStatus.status !== "active-duplicate"));
    assert.ok(!dedupe.activeDuplicates.some((entry) => entry.harness === "antigravity"));
  });
});

// The Hooks list missed a personal hook beside an old Antigravity copy after its pack changed or went away.
// Antigravity's plugin setting and the group's own enabled flag decide whether the installed hook runs, not the profile switch.
test("Antigravity reports the old hook twice exactly while both its installed copy and the matching personal hook run", (t) => {
  const { home, homes, panel, plugin, add, allowAll, profileOn, list, reported } = open(t);
  const script = "process.exit(0);\n";
  const file = path.join(home, "guard.mjs");
  write(file, script);
  add("guard", [{ matcher: "Bash", command: `node "${ROOT}/guard.mjs"` }], { "guard.mjs": script });
  allowAll();
  profileOn();
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const [part] = list("library");
  const hooksFile = path.join(copy, "hooks.json");
  const installed = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
  const command = process.platform === "win32" ? `node "${file}"` : "node ~/guard.mjs";
  for (const pack of ["approved", "withdrawn", "changed", "deleted"]) {
    if (pack === "withdrawn") panel["packdeck.part.deny"]({ id: part.id });
    if (pack === "changed") {
      panel["packdeck.part.allow"]({ id: part.id, hash: part.approvalHash! });
      write(path.join(part.pluginRoot!, "guard.mjs"), "process.exit(1);\n");
    }
    if (pack === "deleted") {
      panel["packdeck.profile.remove"]({ name: "Work", pack: part.packId! });
      panel["packdeck.pack.remove"]({ pack: part.packId! });
    }
    for (const profile of [true, false]) {
      panel["packdeck.profile.switch"]({ name: "Work", enabled: profile });
      for (const disabled of [false, true]) for (const groupOff of [false, true]) {
        write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: disabled ? { "pd-work": { enabled: false } } : {} }));
        write(hooksFile, JSON.stringify(groupOff ? { [part.id]: { ...installed[part.id], enabled: false } } : installed));
        for (const enabled of [true, false]) for (const matcher of ["run_command", "Bash"]) {
          write(path.join(homes.gemini, "hooks.json"), JSON.stringify({ guard: { enabled, PreToolUse: [{ matcher, hooks: [{ type: "command", command }] }] } }));
          const [own] = list("installed");
          const twice = !disabled && !groupOff && enabled && matcher === "run_command";
          const where = JSON.stringify({ pack, profile, disabled, groupOff, enabled, matcher });
          assert.deepEqual(reported(), twice ? ["antigravity"] : [], where);
          assert.deepEqual([own.duplicateStatus.status, own.duplicateStatus.harnesses], twice ? ["active-duplicate", ["antigravity"]] : ["unique", undefined], where);
          if (twice && (pack === "changed" || pack === "deleted")) assert.match(own.duplicateStatus.detail!, /Antigravity.*pd-work/, where);
        }
      }
    }
  }
});

// Intent: requiring a current profile and hash hid hooks the parts audit still finds in Antigravity's older copies,
// and rejecting links hid switches in linked config.json or copy hooks.json (docs/plugin-parts.md, Antigravity copies).
// For a copy under a current profile name, packdeck hooks and packdeck dedupe agree across plain and linked files;
// after a profile rename only the Hooks list counts the old copy.
for (const change of ["a profile rename after withdrawal", "a change beside the script", "withdrawal"]) {
  test(`Antigravity keeps both duplicate marks after ${change} unless the copy or its hook is off`, (t) => {
    const { root, home, homes, panel, plugin, add, allowAll, profileOn, list, reported } = open(t);
    const script = "process.exit(0);\n";
    add("guard", [{ command: `node "${ROOT}/scripts/guard.mjs"` }], { "scripts/guard.mjs": script });
    allowAll();
    profileOn();
    const [part] = list("library");
    const copy = path.join(homes.gemini, "plugins", "pd-work");
    fs.cpSync(plugin, copy, { recursive: true });
    if (change === "a profile rename after withdrawal") {
      // A replacement at the old name keeps its own switch, but the record lets the audit find that name.
      const { key, custody } = grokCustodyOf(homes.packdeck, copy);
      assert.ok(custody);
      saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [key]: custody } });
      fs.renameSync(copy, path.join(home, "original"));
      fs.cpSync(plugin, copy, { recursive: true });
      panel["packdeck.part.deny"]({ id: part.id });
      panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
      panel["packdeck.profile.rename"]({ name: "Work", nextName: "Daily" });
    } else if (change === "withdrawal") {
      panel["packdeck.part.deny"]({ id: part.id });
      panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
    } else {
      write(path.join(part.pluginRoot!, "scripts", "options.json"), "{}\n");
      assert.notEqual(list("library")[0].approvalHash, part.approvalHash);
    }
    const own = path.join(home, "guard.mjs");
    write(own, script);
    write(path.join(homes.gemini, "hooks.json"), declared([{ command: `node "${own}"` }]));
    const settings = path.join(homes.gemini, "config.json");
    const file = path.join(copy, "hooks.json");
    const hooks = JSON.parse(fs.readFileSync(file, "utf8"));
    const dotfiles = path.join(home, "dotfiles");
    const modes = canLinkFiles(t, root) ? (["plain", "linked"] as const) : (["plain"] as const);
    const place = (at: string, name: string, text: string, linked: boolean) => {
      fs.rmSync(at, { force: true });
      if (!linked) {
        write(at, text);
        return () => assert.equal(fs.readFileSync(at, "utf8"), text);
      }
      const target = path.join(dotfiles, name);
      const link = path.relative(path.dirname(at), target);
      write(target, text);
      fs.symlinkSync(link, at, "file");
      return () => {
        assert.equal(fs.readlinkSync(at), link);
        assert.equal(fs.readFileSync(target, "utf8"), text);
      };
    };
    for (const mode of modes) {
      const linked = mode === "linked";
      // Antigravity ignores every plugin entry while one has a value it refuses, so the copy runs although its own entry is off.
      for (const off of ["neither", "refused-entry", "plugin", "hook"] as const) {
        const runs = off === "neither" || off === "refused-entry";
        const plugins = { "pd-work": { enabled: off === "neither" || off === "hook" }, ...(off === "refused-entry" ? { "team-lint": false } : {}) };
        hooks[part.id].enabled = off !== "hook";
        const checkConfig = place(settings, "config.json", JSON.stringify({ plugins }), linked);
        const checkHooks = place(file, "copy-hooks.json", JSON.stringify(hooks), linked);
        const label = `${mode}:${off}`;
        const all = panel["packdeck.hooks.list"]({});
        const marks = all.filter((hook) => hook.duplicateStatus.status === "active-duplicate");
        assert.deepEqual(marks.map((hook) => hook.sourceKind).sort(), runs ? ["installed", "library"] : [], label);
        assert.equal(all.find((hook) => hook.sourceKind === "library")!.states.find((s) => s.harness === "antigravity")?.status, "still-active", label);
        if (change !== "a profile rename after withdrawal") {
          assert.deepEqual(reported(), runs ? ["antigravity"] : [], label);
        }
        // Packdeck cannot tell whether a copy runs while Antigravity's settings are unreadable.
        if (!readsEverything) closed([settings], () => {
          const { hooks: listed, settingsError } = panel["packdeck.snapshot"]();
          assert.ok(settingsError?.includes(settings), label);
          assert.deepEqual(listed.filter((hook) => hook.duplicateStatus.status === "active-duplicate").map((hook) => hook.sourceKind), [], label);
        });
        checkConfig();
        checkHooks();
      }
    }
  });
}

// Intent: when a pack's hook changed since its yes and an active profile's plugin for Claude Code or Grok Build still
// holds the old hook, packdeck hooks marks a matching personal hook as running twice for the exact agents loading both,
// agreeing with packdeck dedupe --check (and avoiding a false positive when the personal hook matches the edited library
// script instead of the old plugin copy).
test("bounded check: after a pack's hook changes, Claude Code and Grok Build mark a personal hook as running twice iff that agent loads both the old plugin hook and the matching personal hook (96 combinations)", (t) => {
  const old = "process.exit(0);\n", edited = "process.exit(1);\n", other = "process.exit(2);\n";
  const scripts = { old, edited, other } as const;
  let checked = 0;
  for (const packChange of ["edited-script", "changed-sibling"] as const) {
    const { home, homes, panel, add, allowAll, profileOn, list, reported } = open(t);
    add("guard", [{ matcher: "Bash", command: `node "${ROOT}/scripts/guard.mjs"` }], { "scripts/guard.mjs": old });
    allowAll();
    profileOn();
    const [part] = list("library");
    if (packChange === "edited-script") write(path.join(part.pluginRoot!, "scripts", "guard.mjs"), edited);
    else write(path.join(part.pluginRoot!, "scripts", "options.json"), "{}\n");
    assert.notEqual(list("library")[0].approvalHash, part.approvalHash);
    const claudeSettings = path.join(homes.claude, "settings.json");
    const grokConfig = path.join(homes.grok, "config.toml");
    const baseClaude = JSON.parse(fs.readFileSync(claudeSettings, "utf8")) as Record<string, unknown>;
    const own = path.join(home, "guard.mjs");
    const command = process.platform === "win32" ? `node "${own}"` : "node ~/guard.mjs";
    for (const grokPlugin of ["enabled", "disabled"] as const) for (const grokCompat of [true, false]) {
      for (const owner of ["claude", "grok"] as const) for (const personalScript of ["old", "edited", "other"] as const) for (const matcher of ["Bash", "Read"] as const) {
        write(own, scripts[personalScript]);
        write(claudeSettings, JSON.stringify(owner === "claude" ? { ...baseClaude, ...JSON.parse(declared([{ matcher, command }])) } : baseClaude, null, 2));
        const grokLines = [
          "[plugins]",
          grokPlugin === "enabled" ? 'enabled = ["pd-work"]' : 'disabled = ["pd-work"]',
          ...(grokCompat ? [] : ["", "[compat.claude]", "hooks = false"]),
          ...(owner === "grok" ? ["", "[[hooks.pre_tool_use]]", `matcher = ${JSON.stringify(matcher)}`, `command = ${JSON.stringify(command)}`] : []),
        ];
        write(grokConfig, `${grokLines.join("\n")}\n`);
        const sameAsCopy = personalScript === "old" && matcher === "Bash";
        const expectedAgents: Agent[] = !sameAsCopy
          ? []
          : owner === "claude"
            ? (grokPlugin === "enabled" && grokCompat ? ["claude", "grok"] : ["claude"])
            : (grokPlugin === "enabled" ? ["grok"] : []);
        const where = JSON.stringify({ packChange, grokPlugin, grokCompat, owner, personalScript, matcher });
        assert.deepEqual(reported().sort(), [...expectedAgents].sort(), `dedupe: ${where}`);
        const [mine] = list("installed"), [lib] = list("library");
        assert.deepEqual(
          [mine.duplicateStatus.status, mine.duplicateStatus.harnesses],
          expectedAgents.length ? ["active-duplicate", expectedAgents] : ["unique", undefined],
          `personal hook: ${where}`,
        );
        if (packChange === "edited-script") {
          assert.deepEqual([lib.duplicateStatus.status, lib.duplicateStatus.harnesses], ["unique", undefined], `library hook: ${where}`);
          if (expectedAgents.includes("claude")) assert.match(mine.duplicateStatus.detail!, /Claude Code's copy of pd-work/, where);
          if (expectedAgents.includes("grok")) assert.match(mine.duplicateStatus.detail!, /Grok Build terminal's copy of pd-work/, where);
        } else {
          assert.deepEqual(
            [lib.duplicateStatus.status, lib.duplicateStatus.harnesses],
            expectedAgents.length ? ["active-duplicate", expectedAgents] : ["unique", undefined],
            `library hook: ${where}`,
          );
        }
        checked++;
      }
    }
    write(own, old);
    write(claudeSettings, JSON.stringify({ ...baseClaude, ...JSON.parse(declared([{ matcher: "Bash", command }])) }, null, 2));
    write(grokConfig, '[plugins]\nenabled = ["pd-work"]\n');
    assert.deepEqual(reported().sort(), ["claude", "grok"], `${packChange} before --fix`);
    panel["packdeck.dedupe"]({ fix: true });
    assert.deepEqual(reported(), [], `${packChange} after --fix`);
    assert.deepEqual([list("installed")[0].duplicateStatus.status, list("library")[0].duplicateStatus.status], ["unique", "unique"], `${packChange} after --fix`);
  }
  assert.equal(checked, 96);
});

// Intent: when comparing a personal hook in Claude Code's settings against an old plugin copy, Claude Code must use its
// own Windows home-path reading (Git Bash or PowerShell) rather than the shared reading, agreeing with packdeck dedupe --check.
test("bounded check: on Windows, a changed pack's old plugin copy matches Claude Code settings hooks through Claude Code's own home-path reading only (64 combinations)", (t) => {
  const old = "process.exit(0);\n", edited = "process.exit(1);\n";
  const root = scratchFolder(t, "packdeck-changed-win-home-");
  const full = path.join(root, "Git", "cmd");
  for (const file of ["cmd/git.exe", "mingw64/bin/git.exe", "bin/bash.exe"]) write(path.join(root, "Git", file), "");
  const ownEnv = (home: string, gitBash: boolean) => {
    const drive = path.parse(home).root.replace(/[\\/]$/, "");
    return {
      HOMEDRIVE: drive || "/",
      HOMEPATH: home.slice(drive.length || 1),
      UserProfile: home,
      ...(gitBash ? { Path: [path.join(root, "bin"), full].join(path.delimiter) } : {}),
    };
  };
  const commands = [
    ["node ~/guard.mjs", true, false],
    ['node "$HOME/guard.mjs"', true, true],
    ['node "$HOME\\guard.mjs"', false, true],
    ["node '~/guard.mjs'", false, false],
  ] as const;
  let checked = 0;
  for (const gitBash of [true, false]) {
    const { home, homes, add, allowAll, profileOn, list, reported } = open(t, "First Last", (h) => ownEnv(h, gitBash));
    add("guard", [{ matcher: "Bash", command: `node "${ROOT}/guard.mjs"` }], { "guard.mjs": old });
    allowAll();
    profileOn();
    const [part] = list("library");
    write(path.join(part.pluginRoot!, "guard.mjs"), edited);
    const claudeSettings = path.join(homes.claude, "settings.json");
    const baseClaude = JSON.parse(fs.readFileSync(claudeSettings, "utf8")) as Record<string, unknown>;
    for (const script of ["old", "edited"] as const) {
      const content = script === "old" ? old : edited;
      for (const file of [`${home}/guard.mjs`, `${home}\\guard.mjs`]) write(file, content);
      for (const shell of [undefined, "bash", "powershell", "zsh"] as const) {
        for (const [command, inBash, inPowerShell] of commands) {
          write(claudeSettings, JSON.stringify({
            ...baseClaude,
            hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command, ...(shell ? { shell } : {}) }] }] },
          }, null, 2));
          const expected = script === "old" && (shell === "powershell" ? inPowerShell : shell !== "zsh" && gitBash && inBash) ? ["claude"] : [];
          const where = JSON.stringify({ gitBash, script, shell, command });
          assert.deepEqual(reported(), expected, `dedupe: ${where}`);
          const [mine] = list("installed"), [lib] = list("library");
          assert.deepEqual(
            [mine.duplicateStatus.status, mine.duplicateStatus.harnesses],
            expected.length ? ["active-duplicate", expected] : ["unique", undefined],
            `personal hook: ${where}`,
          );
          assert.deepEqual([lib.duplicateStatus.status, lib.duplicateStatus.harnesses], ["unique", undefined], `library hook: ${where}`);
          checked++;
        }
      }
    }
  }
  assert.equal(checked, 64);
});

// Intent: when a skill front-matter hook in a library pack changes after approval, Claude Code's published plugin still
// holds the old front-matter hook until rebuild, so packdeck hooks and packdeck dedupe --check both flag a matching personal hook.
test("a changed skill front-matter hook still held in Claude Code's published plugin flags a matching personal hook until dedupe --fix", (t) => {
  const old = "process.exit(0);\n", edited = "process.exit(1);\n";
  const { home, homes, panel, add, allowAll, profileOn, list, reported } = open(t);
  add("release", [], {
    "guard.mjs": old,
    "skills/ship/SKILL.md": `---\nname: ship\ndescription: Ships a release.\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: node "${ROOT}/guard.mjs"\n---\nShip it.\n`,
  });
  allowAll();
  profileOn();
  const [part] = list("library");
  write(path.join(part.pluginRoot!, "guard.mjs"), edited);
  const own = path.join(home, "guard.mjs");
  const claudeSettings = path.join(homes.claude, "settings.json");
  const baseClaude = JSON.parse(fs.readFileSync(claudeSettings, "utf8")) as Record<string, unknown>;
  const command = process.platform === "win32" ? `node "${own}"` : "node ~/guard.mjs";
  write(claudeSettings, JSON.stringify({ ...baseClaude, ...JSON.parse(declared([{ matcher: "Bash", command }])) }, null, 2));

  write(own, old);
  assert.deepEqual(reported(), ["claude"]);
  const [mineOld] = list("installed");
  assert.deepEqual([mineOld.duplicateStatus.status, mineOld.duplicateStatus.harnesses], ["active-duplicate", ["claude"]]);
  assert.match(mineOld.duplicateStatus.detail!, /Claude Code's copy of pd-work/);
  assert.equal(list("library")[0].duplicateStatus.status, "unique");

  write(own, edited);
  assert.deepEqual(reported(), []);
  assert.deepEqual([list("installed")[0].duplicateStatus.status, list("library")[0].duplicateStatus.status], ["unique", "unique"]);

  write(own, old);
  panel["packdeck.dedupe"]({ fix: true });
  assert.deepEqual(reported(), []);
  assert.equal(list("installed")[0].duplicateStatus.status, "unique");
});

// Intent: when two packs in one profile declare the same hook and the plugin holds it once with no settings copy,
// changing a sibling file in one pack or in both must still count that single held hook for one pack only so neither
// pack row is falsely marked active-duplicate.
test("one held hook shared by two packs in a profile counts for one pack only after sibling-file edits in one or both packs", (t) => {
  const script = "process.exit(0);\n";
  const { add, allowAll, profileOn, held, list, reported } = open(t);
  add("first", [{ matcher: "Bash", command: `node "${ROOT}/scripts/guard.mjs"` }], { "scripts/guard.mjs": script });
  add("second", [{ matcher: "Bash", command: `node "${ROOT}/scripts/guard.mjs"` }], { "scripts/guard.mjs": script });
  allowAll();
  profileOn();
  assert.equal(held("claude", "guard.mjs"), 1);
  assert.equal(held("grok", "guard.mjs"), 1);
  assert.deepEqual(reported(), []);

  const packs = () => list("library");
  const first = packs().find((hook) => hook.packId === "first")!;
  const second = packs().find((hook) => hook.packId === "second")!;

  write(path.join(second.pluginRoot!, "scripts", "options.json"), "{}\n");
  assert.notEqual(packs().find((hook) => hook.packId === "second")!.approvalHash, second.approvalHash);
  assert.deepEqual(reported(), []);
  assert.deepEqual(
    packs().filter((hook) => hook.duplicateStatus.status === "active-duplicate"),
    [],
    "changing one pack's sibling file must not count the approved pack's single plugin hook a second time",
  );

  write(path.join(first.pluginRoot!, "scripts", "options.json"), "{}\n");
  assert.notEqual(packs().find((hook) => hook.packId === "first")!.approvalHash, first.approvalHash);
  assert.deepEqual(reported(), []);
  assert.deepEqual(
    packs().filter((hook) => hook.duplicateStatus.status === "active-duplicate"),
    [],
    "changing both packs' sibling files must not count the single still-active plugin hook for both packs",
  );
});

test("bounded check: two packs can claim each portable Antigravity hook only once across the profile and the audit", (t) => {
  const { homes, plugin, add, allowAll, profileOn, panel, list } = open(t);
  for (const name of ["first", "second"]) add(name, [{ matcher: "Bash", command: "echo guard" }]);
  allowAll();
  profileOn();
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const schema = "https://agent-plugins.org/schemas/1.1.0/";
  write(path.join(copy, "plugin.json"), JSON.stringify({ name: "pd-work", $schema: `${schema}plugin.schema.json` }));
  const group = { matcher: "run_command", hooks: [{ type: "command", command: "echo guard" }] };
  const profiles = path.join(homes.packdeck, "profiles.json"), saved = fs.readFileSync(profiles, "utf8");
  const check = (folder: string, phase: string) => {
    for (const text of [saved, "{}\n"]) for (const count of [0, 1, 2]) {
      write(profiles, text);
      write(path.join(folder, "hooks.json"), JSON.stringify({ $schema: `${schema}hooks.schema.json`, hooks: { PreToolUse: Array(count).fill(group) } }));
      const rows = list("library");
      assert.equal(rows.find((hook) => hook.packId === "second")?.approvalStatus, "still-active");
      const twice = rows.filter(({ duplicateStatus: mark }) => mark.status === "active-duplicate" && mark.harnesses?.includes("antigravity"));
      assert.equal(twice.length, count === 2 ? 2 : 0, `${phase}, portable occurrences: ${count}, profiles ${text === saved ? "read" : "damaged"}`);
    }
    write(profiles, saved);
  };
  for (const withdrawn of ["second", "first"]) {
    const id = list("library").find((hook) => hook.packId === withdrawn)!.id;
    panel["packdeck.part.deny"]({ id });
    check(copy, `after withdrawing ${withdrawn}`);
  }
  // A previous home is visited by the audit alone, so it must also consume each occurrence there.
  const old = path.join(homes.packdeck, "former-gemini");
  fs.mkdirSync(path.join(old, "plugins"), { recursive: true });
  const former = path.join(old, "plugins", "pd-work");
  fs.renameSync(copy, former);
  const state = loadState(homes.packdeck);
  saveState(homes.packdeck, { ...state, agentHomes: { codex: [], ...state.agentHomes, gemini: [fs.realpathSync(old)] } });
  check(former, "audit alone");
});

// Intent: a renamed or deleted profile hid a hook that ran twice, since its copy was looked for only under the names of
// saved profiles. Antigravity's plugin setting and each hook's own switch still decide what runs (README, Hooks and duplicate loads).
for (const change of ["renamed", "deleted"]) {
  test(`bounded check: Antigravity reports the hook in a ${change} profile's old copy twice exactly while the copy and the matching personal hook both run (64 states)`, (t) => {
    const { home, homes, panel, plugin, add, allowAll, profileOn, list, reported } = open(t);
    const script = "process.exit(0);\n", own = path.join(home, "guard.mjs");
    write(own, script);
    add("guard", [{ matcher: "Bash", command: `node "${ROOT}/guard.mjs"` }], { "guard.mjs": script });
    allowAll();
    profileOn();
    const [part] = list("library");
    const copy = path.join(homes.gemini, "plugins", "pd-work"), hooksFile = path.join(copy, "hooks.json");
    fs.cpSync(plugin, copy, { recursive: true });
    const installed = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
    panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
    if (change === "renamed") panel["packdeck.profile.rename"]({ name: "Work", nextName: "Daily" });
    else panel["packdeck.profile.delete"]({ name: "Work" });
    let checked = 0;
    const savedProfiles = fs.readFileSync(path.join(homes.packdeck, "profiles.json"), "utf8");
    for (const pack of ["approved", "removed"]) {
      if (pack === "removed") {
        if (change === "renamed") panel["packdeck.profile.remove"]({ name: "Daily", pack: part.packId! });
        panel["packdeck.pack.remove"]({ pack: part.packId! });
        assert.equal(fs.existsSync(plugin), false, "nothing outside the copy names the old profile any more");
      }
      const both = pack === "approved" ? ["installed antigravity", "library antigravity"] : ["installed antigravity"];
      for (const damagedProfiles of [false, true]) {
        write(path.join(homes.packdeck, "profiles.json"), damagedProfiles ? "{}\n" : savedProfiles);
        for (const loads of [true, false]) for (const pluginOn of [true, false]) for (const hookOn of [true, false]) for (const personalOn of [true, false]) {
          write(path.join(copy, "plugin.json"), JSON.stringify({ name: "pd-work", disabled: !loads }));
          write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: pluginOn ? {} : { "pd-work": { enabled: false } } }));
          write(hooksFile, JSON.stringify({ [part.id]: { ...installed[part.id], enabled: hookOn } }));
          write(path.join(homes.gemini, "hooks.json"), JSON.stringify({ guard: { enabled: personalOn, PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: `node "${own}"` }] }] } }));
          const marks = panel["packdeck.hooks.list"]({}).filter(({ duplicateStatus }) => duplicateStatus.status === "active-duplicate")
            .map(({ sourceKind, duplicateStatus }) => `${sourceKind} ${duplicateStatus.harnesses}`).sort();
          const twice = loads && pluginOn && hookOn && personalOn;
          assert.deepEqual([marks, reported()], twice ? [both, ["antigravity"]] : [[], []], JSON.stringify({ pack, damagedProfiles, loads, pluginOn, hookOn, personalOn }));
          checked++;
        }
      }
      write(path.join(homes.packdeck, "profiles.json"), savedProfiles);
    }
    assert.equal(checked, 64);
  });
}

// Intent: Packdeck names only what it can match to its own record (VISION.md), so a name that starts with pd- is not enough.
// The home is reached through a link, as a dotfiles folder makes it, while the record keeps the place it leads to.
test("a deleted profile's copy without its list of parts counts by the plugin Packdeck generated or by its install record, and another plugin named like one does not", (t) => {
  const { root, homes, panel, plugin, add, allowAll, profileOn, list, reported } = open(t);
  const dotfiles = path.join(root, "dotfiles");
  fs.renameSync(homes.gemini, dotfiles);
  fs.symlinkSync(dotfiles, homes.gemini, "junction");
  add("guard", [{ command: "echo checked" }]);
  allowAll();
  profileOn();
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  fs.rmSync(path.join(copy, PARTS_RECORD));
  panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
  panel["packdeck.profile.delete"]({ name: "Work" });
  write(path.join(homes.gemini, "hooks.json"), declared([{ command: "echo checked" }]));
  const seen = () => [list("installed")[0].duplicateStatus.status, reported()];
  assert.deepEqual(seen(), ["active-duplicate", ["antigravity"]], "the plugin Packdeck generated is still there");
  panel["packdeck.pack.remove"]({ pack: "guard" });
  assert.equal(fs.existsSync(plugin), false);
  assert.deepEqual(seen(), ["unique", []], "nothing ties pd-work to Packdeck");
  const { key, custody } = grokCustodyOf(homes.packdeck, copy);
  assert.ok(custody);
  saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [key]: custody } });
  assert.deepEqual(seen(), ["active-duplicate", ["antigravity"]], "Packdeck recorded the copy");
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

test("of two packs with the same hook in one profile, only the one the plugin left out is marked, and both while the profiles cannot be read, whichever way the second names the program or every tool", (t) => {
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
    const profiles = path.join(homes.packdeck, "profiles.json"), saved = fs.readFileSync(profiles, "utf8");
    write(profiles, "{}\n");
    assert.deepEqual(marks(), ["possible-duplicate", "possible-duplicate"], `${second}: which one the plugin left out cannot be told`);
    write(profiles, saved);
    write(path.join(homes.claude, "settings.json"), declared([first(bin)]));
    assert.deepEqual(marks(), ["active-duplicate", "inactive-duplicate"], second);
  }
});

test("the Hooks list and the report tell hooks apart by the arguments and the script each one gets, also where both command lines are written alike", (t) => {
  // Packdeck writes a word holding an apostrophe in quotes of its own.
  const { home, homes, bin, panel, add, allowAll, profileOn, list, reported } = open(t, "First $& O'Last");
  t.after(scopeHomeFolder(home));
  const pairs: { pack: string; own: { command: string; args?: string[] }; same: boolean }[] = [
    { pack: "echo 'a  b'", own: { command: "echo 'a b'" }, same: false },
    { pack: "echo 'one two'", own: { command: "echo", args: ["one two"] }, same: true },
    { pack: "echo three four", own: { command: "echo", args: ["three four"] }, same: false },
    // On Windows nothing here tells Packdeck that Claude Code starts the settings hook in Git Bash, so both stay.
    { pack: "echo ~/notes", own: { command: "echo ~/notes" }, same: process.platform !== "win32" },
    { pack: "echo ~/notes", own: { command: 'echo "$HOME/notes"' }, same: process.platform !== "win32" },
    { pack: "echo ~", own: { command: "echo ~" }, same: process.platform !== "win32" },
    { pack: "echo ~/notes", own: { command: "echo '~/notes'" }, same: false },
    { pack: "echo '~/notes'", own: { command: "echo ~/notes" }, same: false },
    { pack: "echo '~/notes'", own: { command: 'echo "~/notes"' }, same: true },
    { pack: "echo 'out=a:~/notes'", own: { command: "echo out=a:~/notes" }, same: false },
    { pack: 'echo "it\'s"', own: { command: "echo 'it'\\''s'" }, same: true },
    { pack: 'echo "it\'s"', own: { command: "echo 'it'\\''s not'" }, same: false },
    // A shell refuses these settings hooks, whose double quote is never closed.
    { pack: `echo "''"'"'`, own: { command: `echo "''\\''''` }, same: false },
    { pack: String.raw`echo "a\\b"`, own: { command: String.raw`echo "a\\b` }, same: false },
    // The first gives echo \.ts, and so does the third. On Windows only Git Bash is known to read it so.
    { pack: String.raw`echo "\\.ts"`, own: { command: String.raw`echo "\\.ts"` }, same: process.platform !== "win32" },
    { pack: String.raw`echo "\\.ts"`, own: { command: String.raw`echo '\\.ts'` }, same: false },
    { pack: String.raw`echo "\\.ts"`, own: { command: String.raw`echo '\.ts'` }, same: true },
    // Two installed programs with the same bytes, as the programs of a multi-call package are.
    { pack: `"${installed(bin, "echo")}" hi`, own: { command: `"${installed(bin, "true")}" hi` }, same: false },
    // sh gives the script the pattern itself from the first line, and the names that match it from the second. \*.ts and
    // ~"lee"/a are text to sh, and so are braces and a [ that hold nothing to choose from. Some versions of bash, that of
    // macOS among them, read a ~ after a : in name=a:~/b when they run as sh.
    ...(process.platform === "win32" ? [] : ([
      ["'*.ts'", "*.ts", false], ["'*.ts'", '"*.ts"', true], ["'*.ts'", String.raw`\*.ts`, true], ["'a?.ts'", "a?.ts", false],
      ["'[ab].ts'", "[ab].ts", false], ["'a[1'", "a[1", true], ["'~lee/a'", "~lee/a", false], ["'~lee/a'", '~"lee"/a', true], ["'out=~/b'", "out=~/b", true], ["'out=a:~/b'", "out=a:~/b", false],
      ["'{a,b}.ts'", "{a,b}.ts", false], ["'{}'", "{}", true], ["'&&' true", "&& true", false], ["'&&' true", "'&&' true", true],
    ] as const).map(([words, others, same]) => ({ pack: `"${ROOT}/check.sh" ${words}`, own: { command: `~/check.sh ${others}` }, same }))),
  ];
  write(path.join(home, "check.sh"), "#!/bin/sh\n");
  add("guard", pairs.map(({ pack }, index) => ({ matcher: `Tool${index}`, command: pack })), { "check.sh": "#!/bin/sh\n" });
  allowAll();
  profileOn();
  write(path.join(homes.claude, "settings.json"), JSON.stringify({ hooks: { PreToolUse: pairs.map(({ own }, index) => ({ matcher: `Tool${index}`, hooks: [{ type: "command", ...own }] })) } }));
  const marked = (status: string) => {
    const packs = list("library");
    for (const [index, { pack, own, same }] of pairs.entries()) assert.equal(packs.find((hook) => hook.matcher === `Tool${index}`)!.duplicateStatus.status, same ? status : "unique", `${pack} beside ${JSON.stringify(own)}`);
  };
  marked("active-duplicate");
  assert.deepEqual(reported().sort(), ["claude", "grok"].flatMap((agent) => pairs.filter(({ same }) => same).map(() => agent)));
  panel["packdeck.dedupe"]({ fix: true });
  marked("inactive-duplicate");
  assert.deepEqual(reported(), []);
  // Grok Build reads both files, and each agent's line names the script beside its own settings.
  for (const [agent, text] of [[homes.claude, "one\n"], [homes.grok, "two\n"]]) write(path.join(agent, "check.sh"), text);
  write(path.join(homes.claude, "settings.json"), declared([{ command: "sh ./check.sh && true" }]));
  write(path.join(homes.grok, "config.toml"), '[[hooks.PreToolUse]]\ncommand = "sh ./check.sh && true"\n');
  assert.deepEqual([list("installed").map((hook) => hook.duplicateStatus.status), reported()], [["unique", "unique"], []]);
});

// Intent: packdeck dedupe lists, Deduplicate clears and the Hooks list marks a pack hook that the settings hold too when its
// command has a backslash inside double quotes that a shell keeps, such as grep "\.ts".
test("a pack hook with a backslash a shell keeps is listed, marked and cleared beside the settings hook that gives its program the same argument, and stays beside one that gives another", (t) => {
  const { bin, homes, panel, plugin, add, allowAll, profileOn, list } = open(t);
  const grep = writeExecutableStandIn(bin, "grep"), pack = String.raw`grep "\.ts"`;
  // The settings line, then whether a shell gives grep the argument \.ts from it.
  const lines: [command: string, same: boolean][] = [
    [pack, true], [String.raw`grep '\.ts'`, true], [String.raw`"${grep}" "\.ts"`, true], [String.raw`grep "\."ts`, true],
    ['grep ".ts"', false], [String.raw`grep \.ts`, false], [String.raw`grep "\.tsx"`, false], [String.raw`grep "\\\.ts"`, false], [String.raw`grep "\.ts" "\.ts"`, false],
  ];
  const matchers = (same: boolean) => lines.flatMap(([, is], index) => (is === same ? [`Tool${index}`] : []));
  add("guard", lines.map((_, index) => ({ matcher: `Tool${index}`, command: pack })));
  allowAll();
  profileOn();
  const settings = path.join(homes.claude, "settings.json");
  write(settings, declared(lines.map(([command], index) => ({ matcher: `Tool${index}`, command }))));
  const own = () => JSON.parse(fs.readFileSync(settings, "utf8")).hooks, before = own();
  const reported = () => panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook").map(({ harness, items }) => `${harness} ${items[1].hookMeta!.matcher}`).sort();
  const marked = (kind: "installed" | "library", status: string) => list(kind).filter(({ duplicateStatus }) => duplicateStatus.status === status).map(({ matcher }) => matcher).sort();
  const heldIn = (file: string) => JSON.parse(fs.readFileSync(file, "utf8")).hooks.PreToolUse.map(({ matcher }: { matcher: string }) => matcher).sort();
  assert.deepEqual(reported(), ["claude", "grok"].flatMap((agent) => matchers(true).map((matcher) => `${agent} ${matcher}`)));
  for (const kind of ["library", "installed"] as const) assert.deepEqual([marked(kind, "active-duplicate"), marked(kind, "unique")], [matchers(true), matchers(false)], kind);
  panel["packdeck.dedupe"]({ fix: true });
  assert.deepEqual(reported(), []);
  assert.deepEqual([marked("library", "inactive-duplicate"), marked("library", "unique")], [matchers(true), matchers(false)]);
  assert.deepEqual([path.join(plugin, "hooks", "hooks.json"), path.join(homes.grok, "plugins", "pd-work", "hooks", "hooks.json")].map(heldIn), [matchers(false), matchers(false)]);
  assert.equal(heldIn(path.join(plugin, "hooks", "codex-hooks.json")).length, lines.length, "Codex's settings hold none of them");
  assert.deepEqual(own(), before);
});

// The same intent. Rule: a settings line with double quotes is the same hook as a plugin's line only when sh gives both
// programs the same words, and always when sh keeps every backslash as written and the quotes hold no dollar sign, backtick,
// double quote or line break. Packdeck reads one of those after a backslash, as sh does, and otherwise leaves the line
// unread, even where sh keeps it. sh itself is asked, not the reader under test.
test("bounded check: a double-quoted argument is compared as the words sh gives, and is read whenever sh keeps each backslash and it holds no dollar sign, backtick, double quote or line break (every argument of up to 3 of 7 characters)", { skip: process.platform === "win32" && "needs macOS or Linux, whose own sh this check asks" }, () => {
  const characters = ["\\", ".", " ", "$", "`", '"', "\n"];
  const args = [""];
  for (let from = 0, length = 1; length <= 3; length++) for (const to = args.length; from < to; from++) args.push(...characters.map((character) => args[from] + character));
  const lines = args.slice(1).map((text) => `"${text}"`);
  // Each line is read in a shell of its own, since a quote left open ends the shell that reads it, and such a line gives no words.
  const asked = spawnSync("/bin/sh", ["-c", String.raw`for line do (eval "set -- $line" && printf '%s\0' "$@") 2>/dev/null; printf '\1'; done`, "sh", ...lines], { env: { PATH: "" }, encoding: "utf8" });
  assert.equal(asked.status, 0, asked.stderr);
  const given = asked.stdout.split("\u0001").slice(0, -1).map((words) => words.split("\0").slice(0, -1));
  assert.equal(given.length, lines.length);
  const compared = (rest: string) => comparableHookIdentity("PreToolUse", "Bash", "command", `/bin/echo ${rest}`).sha256;
  // Every list of words a line here gives, or would give if its backslashes were all kept, as a plugin writes it.
  const inPlugin = new Map([...given, ...args.slice(1).map((text) => [text])].filter((words) => words.length > 0).map((words) => [compared(words.map((word) => `'${word}'`).join(" ")), words]));
  let kept = 0;
  for (const [index, line] of lines.entries()) {
    const text = args[index + 1], match = inPlugin.get(compared(line));
    if (match) assert.deepEqual(match, given[index], `${JSON.stringify(line)} is compared as words sh does not give`);
    if (!/^[\\. ]*\\[\\. ]*$/.test(text) || given[index][0] !== text) continue;
    assert.ok(match, `${JSON.stringify(line)} is not read, though sh keeps each backslash`);
    kept++;
  }
  // sh keeps a backslash before a dot or a space, so of the arguments made of these three, those with no two backslashes in
  // a row and none at the end: 0, 2 and 8 of them with 1, 2 and 3 characters.
  assert.deepEqual([lines.length, kept], [7 + 7 ** 2 + 7 ** 3, 2 + 8]);
});

// The same intent changes only what hooks are compared by. Test Hook starts such a line as an agent does, through a shell,
// which makes one backslash of the two in the second line. Packdeck's own reader would hand its program both.
test("Test Hook still leaves a line with a backslash inside double quotes to the shell on macOS and Linux", () => {
  for (const command of [String.raw`grep "\.ts"`, String.raw`echo "a\\b"`]) assert.equal(needsShellExecution(command, "linux"), true, command);
});

// Intent: two of a person's own hooks that start two different installed programs by full path are not called duplicates, in
// the Hooks list or packdeck dedupe, even when both files are byte for byte the same, while two copies of one script still
// are. Rule: on one event and matcher, with the same arguments, they are one hook exactly when the files they start have the
// same name and the same bytes. The project's owner chose the name for every file, which leaves a renamed copy of a person's
// own script unmarked. The shims are what pyenv and pyenv-win write, one text under every program's name.
test("bounded check: two hooks of a person's own are one hook exactly when they start files with the same name and the same bytes (78 pairs of files, 5 pairs of settings, 4 spellings, 3 changes, 2 ways to add bash, 2 arguments)", (t) => {
  const shim = '#!/usr/bin/env bash\nset -e\n[ -n "$PYENV_DEBUG" ] && set -x\n\nprogram="${0##*/}"\n\nexport PYENV_ROOT="/opt/pyenv"\nexec "/opt/pyenv/libexec/pyenv" exec "$program" "$@"\n';
  const batch = "@echo off\r\nchcp 1250 > NUL\r\ncall pyenv exec %~n0 %*\r\n", script = "#!/bin/sh\nexit 0\n";
  const files: { at: string; text: string; is: string }[] = [
    { at: "pyenv/shims/black", text: shim, is: "black" }, { at: "pyenv/shims/isort", text: shim, is: "isort" },
    { at: "pyenv/shims/black.bat", text: batch, is: "black on Windows" }, { at: "pyenv/shims/isort.bat", text: batch, is: "isort on Windows" },
    { at: "pyenv/shims/rst2html.py", text: shim, is: "rst2html" }, { at: "pyenv/shims/rst2latex.py", text: shim, is: "rst2latex" },
    { at: "my hooks/guard", text: script, is: "guard" }, { at: "team hooks/guard", text: script, is: "guard" },
    { at: "my hooks/guard.sh", text: script, is: "guard.sh" }, { at: "team hooks/guard.sh", text: script, is: "guard.sh" }, { at: "my hooks/guard copy.sh", text: script, is: "a renamed guard.sh" },
    { at: "other hooks/guard.sh", text: `${script}\n`, is: "another script named guard.sh" },
  ];
  const pairs = files.flatMap((left, index) => files.slice(index).map((right) => ({ left, right, same: left.is === right.is }))).map((pair, index) => ({ ...pair, matcher: `Tool${index}` }));
  type Entry = { event?: string; matcher: string; command: string; args?: string[] };
  const { home, homes, panel } = open(t, "First Last");
  for (const { at, text } of files) write(path.join(home, at), text);
  fs.symlinkSync(home, path.join(home, "linked"), "junction");
  const full = (at: string) => `"${path.join(home, at)}"`;
  type Spell = (at: string, argument: string) => Pick<Entry, "command" | "args">;
  const spellings: Record<string, Spell> = {
    "full path": (at, argument) => ({ command: `${full(at)} ${argument}` }), "linked folder": (at, argument) => ({ command: `${full(`linked/${at}`)} ${argument}` }),
    ...(process.platform === "win32" ? { capitals: ((at, argument) => ({ command: `${full(at).toUpperCase()} ${argument}` })) satisfies Spell }
      : { "~": ((at, argument) => ({ command: `~/"${at}" ${argument}` })) satisfies Spell }),
    "args list": (at, argument) => ({ command: path.join(home, at), args: [argument] }),
  };
  const changes: Record<string, (entry: Entry) => Entry> = {
    "one more argument": (entry) => ({ ...entry, command: `${entry.command} --fast` }), "another matcher": (entry) => ({ ...entry, matcher: `Other${entry.matcher}` }), "another event": (entry) => ({ ...entry, event: "PostToolUse" }),
  };
  // Only a shell fills in $FILE, so Packdeck has no words to compare a command that holds it by. No shell reads an args list.
  // The list counts one file as one hook whichever program starts it, and the report does not.
  type Right = [name: string, argument: string, entry: (at: string, matcher: string) => Entry, alike: { list: boolean; report: boolean }, first?: Spell];
  const both = { list: true, report: true }, neither = { list: false, report: false };
  const bash: Spell = (at, argument) => ({ command: `bash ${full(at)} ${argument}` });
  const rights = ["--quiet", '"$FILE"'].flatMap((argument): Right[] => [
    ...Object.entries(spellings).filter(([name]) => name !== "args list" || argument === "--quiet").map(([name, spell]): Right => [name, argument, (at, matcher) => ({ matcher, ...spell(at, argument) }), both]),
    ...Object.entries(changes).map(([name, change]): Right => [name, argument, (at, matcher) => change({ matcher, ...spellings["full path"](at, argument) }), neither]),
    ["bash before the file", argument, (at, matcher) => ({ matcher, ...bash(at, argument) }), { list: true, report: false }],
    ["bash before the file, as the first has", argument, (at, matcher) => ({ matcher, ...bash(at, argument) }), both, bash],
  ]);
  const own = { claude: path.join(homes.claude, "settings.json"), codex: path.join(homes.codex, "hooks.json"), antigravity: path.join(homes.gemini, "hooks.json"), grok: path.join(homes.grok, "config.toml") };
  // Where the two hooks are, and the agents that read both.
  const places: { left: Agent; right: Agent; runs: Agent[] }[] = [
    { left: "claude", right: "claude", runs: ["claude", "grok"] }, { left: "codex", right: "codex", runs: ["codex"] }, { left: "antigravity", right: "antigravity", runs: ["antigravity"] },
    { left: "grok", right: "grok", runs: ["grok"] }, { left: "claude", right: "grok", runs: ["grok"] },
  ];
  const settings = (agent: Agent, entries: Entry[]) => write(own[agent], agent === "grok"
    ? entries.map(({ event = "PreToolUse", matcher, command, args }) => `[[hooks.${event}]]\nmatcher = "${matcher}"\ncommand = ${JSON.stringify(command)}\n${args ? `args = ${JSON.stringify(args)}\n` : ""}`).join("\n")
    : JSON.stringify({ hooks: Object.fromEntries(["PreToolUse", "PostToolUse"].map((on) => [on, entries.filter(({ event = "PreToolUse" }) => event === on).map(({ matcher, command, args }) => ({ matcher, hooks: [{ type: "command", command, args }] }))])) }));
  for (const { left, right, runs } of places) {
    for (const [name, argument, entry, alike, first = spellings["full path"]] of rights) {
      const lefts = pairs.map(({ left: { at }, matcher }): Entry => ({ matcher, ...first(at, argument) })), others = pairs.map(({ right: { at }, matcher }) => entry(at, matcher));
      if (left === right) settings(left, [...lefts, ...others]);
      else {
        settings(left, lefts);
        settings(right, others);
      }
      const where = `${left}'s and ${right}'s settings, both with ${argument}, the second hook with ${name}`, same = pairs.filter((pair) => pair.same).map(({ matcher }) => matcher);
      const listed = panel["packdeck.hooks.list"]({});
      assert.equal(listed.length, 2 * pairs.length, where);
      assert.deepEqual(listed.filter(({ duplicateStatus }) => duplicateStatus.status !== "unique").map(({ matcher, duplicateStatus: { status, harnesses } }) => `${matcher} ${status} ${harnesses}`).sort(),
        (alike.list ? same : []).flatMap((matcher) => Array(2).fill(`${matcher} active-duplicate ${runs}`)).sort(), `the Hooks list: ${where}`);
      assert.deepEqual(panel["packdeck.dedupe"]({}).activeDuplicates.map(({ harness, name }) => `${harness} ${name.split(":")[1]}`).sort(), runs.flatMap((agent) => (alike.report ? same : []).map((matcher) => `${agent} ${matcher}`)).sort(), `packdeck dedupe: ${where}`);
    }
    for (const agent of new Set([left, right])) fs.rmSync(own[agent]);
  }
});

// Intent: saved hook ids do not change. Saved tags and command line references hold them, so each is typed here as an
// earlier version gave it.
test("a settings hook keeps its id for each spelling of its program, its words and every tool", (t) => {
  const { homes, list } = open(t);
  write(path.join(homes.claude, "settings.json"), declared([{ command: "absent hi" }, { matcher: "*", command: "absent hi" }, { matcher: "Bash", command: "/absent/echo hi" }, { matcher: "Bash", command: '"/absent/echo"  hi' }]));
  assert.deepEqual(list("installed").map((hook) => hook.id), ["240c6a28", "85d16425", "b6eb86ee", "b6eb86ee:1"].map((hash) => `claude:settings.json:PreToolUse:${hash}`));
});

// Intent: as above. These were read with the version that still split the joined command, with no file at the cut path.
test("a settings hook written with separate arguments keeps its id, also when its script or a file at the path cut at its space changes", (t) => {
  const { homes, list } = open(t);
  const known: [args: string[], hash: string][] = [
    [["my checks/guard.mjs"], "e5ec5614"],
    [["my checks/guard.mjs", "--strict"], "ed92aee0"],
    [["checks/guard.mjs", "my rules.txt"], "a30228d8"],
    [["checks/guard.mjs", 'say "two words"'], "64902018"],
  ];
  const script = path.join(homes.claude, "my checks", "guard.mjs");
  for (const file of [script, path.join(homes.claude, "checks", "guard.mjs")]) write(file, "process.exit(0);\n");
  write(path.join(homes.claude, "settings.json"), JSON.stringify({ hooks: { PreToolUse: known.map(([args], index) => ({ matcher: `Tool${index}`, hooks: [{ type: "command", command: "/usr/bin/node", args }] })) } }));
  const ids = () => list("installed").map((hook) => hook.id);
  const saved = known.map(([, hash]) => `claude:settings.json:PreToolUse:${hash}`);
  assert.deepEqual(ids(), saved);
  write(path.join(homes.claude, "my"), "other\n");
  assert.deepEqual(ids(), saved, "with a file at the cut path");
  write(script, "edited\n");
  assert.deepEqual(ids(), saved, "with the script edited");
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
// the full path or through a linked folder, when only one of the two gives every tool as *, or when Antigravity's settings
// name the tool as Antigravity does, and that a tool named as another agent does is not the pack's.
test("bounded check: packdeck dedupe lists a pack's hook once for each copy an agent loads beyond the first, and the Hooks list marks it where the settings hold a copy (4 agents' settings, 5 sets of plugins, 9 ways to spell the settings hook, 8 hooks)", (t) => {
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
    // A shell keeps this backslash, and each plugin holds the word in single quotes.
    { matcher: "Edit", agy: "replace_file_content|edit_file", pack: String.raw`echo "\.ts"`, starts: program("echo", "true"), rest: () => String.raw` "\.ts"`, leftOut: ["antigravity"] },
    // A script started directly is told by its bytes, wherever the person keeps a copy. Windows starts none by its first line.
    ...(process.platform === "win32" ? [] : [{ matcher: "Read", agy: "view_file|read_file", pack: `"${ROOT}/check.sh" --strict`, starts: (s: ReturnType<typeof open>, way: string) => `"${own(s, way === "full path" ? "copy.sh" : way === "another program" ? "other.sh" : "check.sh")}"`, rest: () => " --strict" }]),
    // The two ways to name every tool: the settings hold the one the pack does not.
    { matcher: "", own: "*", agy: "", pack: "echo every", starts: program("echo", "true"), rest: () => " every" },
    { matcher: "*", own: "", agy: "*", pack: "echo each", starts: program("echo", "true"), rest: () => " each" },
    // Never in the settings: each plugin holds its own copy of the file this program reads.
    { matcher: "WebFetch", agy: "read_url_content", pack: `echo -f "${ROOT}/list.txt"`, starts: () => "", rest: () => "" },
  ];
  // Whether the settings hook is the pack's own hook, spelled this way.
  const ways: Record<string, boolean> = { "bare name": true, "full path": true, "linked folder": true, "another program": false, "one more argument": false, "another matcher": false, "another agent's tool name": false, "another event": false, "no settings hook": false };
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
    for (const [way, sameWay] of Object.entries(ways)) {
      // Packdeck follows no folder link on Windows, where looking up a share that is away can take minutes.
      if (way === "linked folder" && process.platform === "win32") continue;
      const swapped = way === "another agent's tool name";
      // Two of the settings hooks start one script, so with one matcher they would be the same hook.
      const named = ({ matcher, own = matcher, agy }: (typeof rows)[number], index: number) => way === "another matcher" ? `Other${index}` : own === matcher && (owner === "antigravity") !== swapped ? agy : own;
      // Every tool is written alike for every agent.
      const isSame = ({ matcher, own = matcher, pack }: (typeof rows)[number]) => !pack.includes("list.txt") && (sameWay || (swapped && own !== matcher));
      settings(way === "no settings hook" ? [] : rows.filter(({ pack }) => !pack.includes("list.txt")).map((row, index) => ({ ...row, matcher: named(row, index) })).map(({ matcher, starts, rest }) => ({
        event: way === "another event" ? "PostToolUse" : "PreToolUse",
        matcher,
        command: `${starts(s, way)}${rest(s)}${way === "one more argument" ? " more" : ""}`,
      })));
      const listed = s.panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook").map(({ harness, items }) => `${harness} ${items[1].hookMeta!.matcher}`).sort();
      const wanted = AGENTS.flatMap((agent) => rows.flatMap((row) => {
        const { matcher, agy, leftOut } = row;
        const copies = (leftOut?.includes(agent) ? 0 : loads[agent]) + (isSame(row) && READ_BY[owner].includes(agent) ? 1 : 0);
        checked++;
        return Array.from({ length: Math.max(0, copies - 1) }, () => `${agent} ${agent === "antigravity" ? agy : matcher}`);
      })).sort();
      const where = `${owner}'s settings, ${way}; ${JSON.stringify({ profiles, disabledInGrok, copiesInAntigravity })}`;
      assert.deepEqual(listed, wanted, where);
      const all = s.panel["packdeck.hooks.list"]({}), packs = all.filter((hook) => hook.sourceKind === "library"), mine = all.filter((hook) => hook.sourceKind === "installed");
      let twiceInSettings = 0;
      for (const [index, row] of rows.entries()) {
        const { matcher, pack, leftOut, anyProgram } = row;
        const holds = isSame(row) || (anyProgram && way === "another program") ? READ_BY[owner] : [];
        const twice = holds.filter((agent) => loads[agent] > 0 && !leftOut?.includes(agent));
        const marks = (hooks: typeof packs) => hooks.map(({ duplicateStatus: { status, harnesses } }) => [status, harnesses]);
        assert.deepEqual(marks(packs.filter((hook) => hook.matcher === matcher)), [twice.length > 0 ? ["active-duplicate", twice] : holds.length > 0 ? ["inactive-duplicate", holds] : ["unique", undefined]], `the pack's ${pack}: ${where}`);
        if (holds.length > 0) assert.deepEqual(marks(mine.filter((hook) => hook.matcher === named(row, index))), [twice.length > 0 ? ["active-duplicate", twice] : ["unique", undefined]], `the settings' copy of ${pack}: ${where}`);
        if (twice.length > 0) twiceInSettings++;
        marked++;
      }
      assert.equal(mine.filter(({ duplicateStatus }) => duplicateStatus.status !== "unique").length, twiceInSettings, `the settings hooks marked: ${where}`);
    }
  }
  assert.deepEqual([checked, marked], process.platform === "win32" ? [4480, 1120] : [5760, 1440]);
});

// Intent: beside Antigravity's settings the list, packdeck dedupe omissions and generated Antigravity hooks.json
// compare a pack's hook by Antigravity's own tool names, as packdeck dedupe does with a copy installed there, and on
// events other than PreToolUse and PostToolUse without a matcher, since Packdeck writes Antigravity none there. Rule: on
// each of Antigravity's six events, a settings hook there that runs the same plain words as a hook in a pack's hooks.json is
// that hook (leaving it out of generated hooks.json and listing it as an Antigravity omission in packdeck dedupe)
// exactly when it has the matcher Packdeck writes for Antigravity, and never when Packdeck has no Antigravity name for
// the pack's matcher. Hooks left out for Antigravity for words that need quoting, or declared in front matter, are not
// covered here: the list marks those beside the same settings hook, while packdeck dedupe has nothing to omit. The
// settings are given the matchers in that copy, not ones a table here repeats.
for (const event of antigravitySupported) test(`bounded check: a hook in Antigravity's settings matches a pack's ${event} hook in the list, lists it as an Antigravity omission in packdeck dedupe and leaves it out of generated hooks.json exactly when it has the matcher Packdeck writes for Antigravity (every one or two of 10 tools, both ways to name every tool, a session source, 3 ways to write the settings, with and without a copy in Antigravity)`, (t) => {
  const { homes, plugin, panel, add, allowAll, profileOn } = open(t);
  // Packdeck knows no Antigravity name for the last one, so it writes Antigravity no hook that names it.
  const tools = ["Bash", "Edit", "MultiEdit", "Write", "Read", "Grep", "Glob", "WebFetch", "Task", "NotebookEdit"];
  // Claude Code's SessionStart matches how the session began, which is no tool either.
  const matchers = ["", "*", "startup", ...tools, ...tools.flatMap((first, index) => tools.slice(index + 1).map((second) => `${first}|${second}`))];
  add("guard", matchers.map((matcher, index) => ({ event, matcher, command: `echo hook${index}` })));
  allowAll();
  profileOn();
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const word = (text: string) => text.split(" ").at(-1)!;
  // How each hook is written in a generated Antigravity hooks.json: under a matcher in a group, or bare.
  type Form = { matcher?: string; bare?: boolean };
  const formsIn = (folder: string) => new Map((Object.values(JSON.parse(fs.readFileSync(path.join(folder, "hooks.json"), "utf8"))) as Record<string, { matcher?: string; command?: string; hooks?: { command: string }[] }[]>[]).map((events): [string, Form] => {
    assert.deepEqual([Object.keys(events), events[event].length], [[event], 1]);
    const [{ matcher, command, hooks }] = events[event];
    return [word(command ?? hooks![0].command), hooks ? { matcher } : { bare: true }];
  }));
  const written = formsIn(copy);
  const known = (matcher: string) => !matcher.includes("NotebookEdit") && matcher !== "startup";
  const everyTool = (matcher: string) => matcher === "" || matcher === "*";
  const wordsOf = (keep: (matcher: string) => boolean) => matchers.flatMap((matcher, index) => (keep(matcher) ? [`hook${index}`] : [])).sort();
  assert.deepEqual([...written.keys()].sort(), wordsOf(known));
  const onTools = event === "PreToolUse" || event === "PostToolUse";
  assert.deepEqual([...new Set([...written.values()].map(({ bare }) => bare === true))], [!onTools]);
  const settingsWith = (formOf: (matcher: string, index: number) => Form, grouped = onTools) => JSON.stringify({ hooks: { [event]: matchers.map((own, index) => {
    const { matcher, bare } = formOf(own, index), hook = { type: "command", command: `echo hook${index}` };
    if (bare) return hook;
    const match = matcher ? { matcher } : {};
    return grouped ? { ...match, hooks: [hook] } : { ...match, ...hook };
  }) } });
  const layouts: [string, (matcher: string, index: number) => Form, string[]][] = [
    ["as Packdeck writes Antigravity's hooks", (_, index) => written.get(`hook${index}`) ?? { bare: !onTools }, wordsOf(known)],
    ["with Claude Code's matchers", (matcher) => ({ matcher }), wordsOf(everyTool)],
    onTools
      ? ["with no matcher", () => ({}), wordsOf(everyTool)]
      : ["with Antigravity's tool names", (matcher) => ({ matcher: antigravityMatcher(matcher) ?? matcher }), wordsOf(everyTool)],
  ];
  const marks = (kind: "installed" | "library") => panel["packdeck.hooks.list"]({ sourceKind: kind }).map(({ command, duplicateStatus: { status, harnesses } }) => `${word(command!)} ${[status, ...(harnesses ?? [])].join(" ")}`).sort();
  let checked = 0;
  for (const held of [true, false]) {
    if (!held) fs.rmSync(copy, { recursive: true });
    for (const [settings, formOf, same] of layouts) {
      write(path.join(homes.gemini, "hooks.json"), settingsWith(formOf));
      const where = `${event} settings ${settings}, ${held ? "with" : "without"} a copy in Antigravity`;
      const wanted = (status: string | null) => matchers.map((_, index) => `hook${index} ${status && same.includes(`hook${index}`) ? `${status} antigravity` : "unique"}`).sort();
      assert.deepEqual(marks("library"), wanted(held ? "active-duplicate" : "inactive-duplicate"), `the pack's hooks: ${where}`);
      assert.deepEqual(marks("installed"), wanted(held ? "active-duplicate" : null), `the settings hooks: ${where}`);
      const report = panel["packdeck.dedupe"]({});
      assert.deepEqual(report.activeDuplicates.filter(({ kind }) => kind === "hook").map(({ harness, items }) => `${harness} ${word(items[1].hookMeta!.target)}`).sort(), held ? same.map((item) => `antigravity ${item}`) : [], `packdeck dedupe: ${where}`);
      assert.deepEqual(report.omissions.filter(({ kind }) => kind === "hook").map(({ harness, name }) => `${harness} ${word(name)} ${name.split(":")[1]}`).sort(), same.map((item) => `antigravity ${item} ${written.get(item)!.matcher || "*"}`).sort(), `packdeck dedupe omissions: ${where}`);
      if (!held) {
        panel["packdeck.dedupe"]({ fix: true });
        const expectedKept = wordsOf(known).filter((item) => !same.includes(item));
        if (expectedKept.length === 0) assert.equal(fs.existsSync(path.join(plugin, "hooks.json")), false, `generated hooks.json omitted: ${where}`);
        else assert.deepEqual([...formsIn(plugin).keys()].sort(), expectedKept, `generated hooks.json: ${where}`);
        assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), [], `activeCopies: ${where}`);
      }
      checked += matchers.length;
    }
  }
  assert.equal(checked, 2 * 3 * (3 + 10 + 45));
  // Packdeck writes Claude Code and Grok Build a pack's matcher on every event, so there only a hook for every tool matches.
  fs.rmSync(path.join(homes.gemini, "hooks.json"));
  write(path.join(homes.claude, "settings.json"), settingsWith(() => ({}), true));
  assert.deepEqual(marks("library"), matchers.map((matcher, index) => `hook${index} ${everyTool(matcher) ? "active-duplicate claude grok" : "unique"}`).sort(), `${event} in Claude Code's settings`);
});

// Intent: profile hook deduplication and packdeck dedupe omissions compare a pack's hook with Antigravity's settings by
// Antigravity's own tool names, omit a later same hook in the same profile, and leave hooks Packdeck does not write
// for Antigravity out of Antigravity omissions.
// Rule: for a profile that is on, while Antigravity is present and not paused, an approved pack hook is left out of the
// generated Antigravity hooks.json and listed as an Antigravity omission in packdeck dedupe exactly when Packdeck would
// write it for Antigravity and the same hook is already active in Antigravity's settings or comes earlier in the same
// profile. Two hooks are the same when they have the same event, the same matcher as Packdeck writes it for
// Antigravity, and start the same program, or a script with the same bytes through the same interpreter, with the same
// arguments. Timeouts are not compared.
test("bounded check: profile hook deduplication leaves an Antigravity hook out of generated hooks.json and lists it as an Antigravity omission in packdeck dedupe exactly when the same hook is active in Antigravity settings or comes earlier in the same profile (PreToolUse, PostToolUse, SessionStart, Stop, UserPromptSubmit, unknown tool, quoted command, pack scripts and same-profile Bash|Bash collapse across 3 settings states)", (t) => {
  const { homes, plugin, panel, add, allowAll, profileOn, held } = open(t);
  const script = "#!/bin/sh\nexit 0\n";
  const ownScript = path.join(homes.userHome!, "own", "check.sh");
  write(ownScript, script);
  // On POSIX, settings may name the user's copy of a pack script through ~.
  const ownRef = process.platform === "win32" ? `"${ownScript}"` : "~/own/check.sh";

  type Case = {
    tag: string;
    pack: "guard" | "twin";
    event: string;
    matcher?: string;
    packCommand: string;
    settingsCommand?: string;
    antigravityWrites: boolean;
    sameProfileDuplicate?: boolean;
    claudeMatchesAntigravity: boolean;
    claudeOnlyMatcher?: string;
  };
  const cases: Case[] = [
    { tag: "pre-bash", pack: "guard", event: "PreToolUse", matcher: "Bash", packCommand: "echo pre-bash", settingsCommand: "echo pre-bash", antigravityWrites: true, claudeMatchesAntigravity: false },
    { tag: "pre-bash-twin", pack: "twin", event: "PreToolUse", matcher: "Bash|Bash", packCommand: "echo pre-bash", antigravityWrites: true, sameProfileDuplicate: true, claudeMatchesAntigravity: false },
    { tag: "pre-notebook", pack: "guard", event: "PreToolUse", matcher: "NotebookEdit", packCommand: "echo pre-notebook", settingsCommand: "echo pre-notebook", antigravityWrites: false, claudeMatchesAntigravity: false },
    { tag: "post-bash", pack: "guard", event: "PostToolUse", matcher: "Bash", packCommand: "echo post-bash", settingsCommand: "echo post-bash", antigravityWrites: true, claudeMatchesAntigravity: false },
    { tag: "post-edit", pack: "guard", event: "PostToolUse", matcher: "Edit", packCommand: "echo post-edit", settingsCommand: "echo post-edit", antigravityWrites: true, claudeMatchesAntigravity: false },
    { tag: "session-plain", pack: "guard", event: "SessionStart", packCommand: "echo session-plain", settingsCommand: "echo session-plain", antigravityWrites: true, claudeMatchesAntigravity: true },
    { tag: "session-bash", pack: "guard", event: "SessionStart", matcher: "Bash", packCommand: "echo session-bash", settingsCommand: "echo session-bash", antigravityWrites: true, claudeMatchesAntigravity: false },
    { tag: "stop-plain", pack: "guard", event: "Stop", packCommand: "echo stop-plain", settingsCommand: "echo stop-plain", antigravityWrites: true, claudeMatchesAntigravity: true },
    { tag: "prompt-unsupported", pack: "guard", event: "UserPromptSubmit", packCommand: "echo prompt-unsupported", settingsCommand: "echo prompt-unsupported", antigravityWrites: false, claudeMatchesAntigravity: false },
    { tag: "glob-quoted", pack: "guard", event: "PreToolUse", matcher: "Glob", packCommand: `echo 'say "hi"'`, settingsCommand: `echo 'say "hi"'`, antigravityWrites: false, claudeMatchesAntigravity: false, claudeOnlyMatcher: "find_by_name" },
    { tag: "grep-interp", pack: "guard", event: "PreToolUse", matcher: "Grep", packCommand: `sh "${ROOT}/check.sh" --strict`, settingsCommand: `sh ${ownRef} --strict`, antigravityWrites: true, claudeMatchesAntigravity: false },
    ...(process.platform === "win32" ? [] : [{ tag: "read-direct", pack: "guard" as const, event: "PreToolUse", matcher: "Read", packCommand: `"${ROOT}/check.sh" --direct`, settingsCommand: `${ownRef} --direct`, antigravityWrites: true, claudeMatchesAntigravity: false }]),
  ];

  add("guard", cases.filter((item) => item.pack === "guard").map(({ event, matcher, packCommand }) => ({ event, ...(matcher !== undefined ? { matcher } : {}), command: packCommand })), { "check.sh": script });
  add("twin", cases.filter((item) => item.pack === "twin").map(({ event, matcher, packCommand }) => ({ event, ...(matcher !== undefined ? { matcher } : {}), command: packCommand })));
  allowAll();

  const idByTag = new Map<string, string>();
  const tagById = new Map<string, string>();
  for (const record of panel["packdeck.hooks.list"]({ sourceKind: "library" })) {
    const found = cases.find((item) => {
      if (record.packId !== item.pack || record.rawEvent !== item.event || (record.matcher ?? "") !== (item.matcher ?? "")) return false;
      if (item.tag === "glob-quoted") return record.command?.includes('say "hi"');
      if (item.tag === "grep-interp") return record.command?.includes("--strict");
      if (item.tag === "read-direct") return record.command?.includes("--direct");
      if (item.tag === "pre-bash-twin") return record.command?.endsWith(" pre-bash");
      return record.command?.endsWith(` ${item.tag}`);
    });
    assert.ok(found, `could not match library hook ${record.id}`);
    idByTag.set(found.tag, record.id);
    tagById.set(record.id, found.tag);
  }
  assert.equal(idByTag.size, cases.length);

  profileOn();
  const agyHooksPath = path.join(plugin, "hooks.json");
  const readAgyHooks = (): Map<string, { event: string; matcher: string }> => {
    const out = new Map<string, { event: string; matcher: string }>();
    if (!fs.existsSync(agyHooksPath)) return out;
    const raw = JSON.parse(fs.readFileSync(agyHooksPath, "utf8")) as Record<string, Record<string, unknown[]>>;
    for (const [partId, eventMap] of Object.entries(raw)) {
      const tag = tagById.get(partId);
      assert.ok(tag, `unexpected partId in hooks.json: ${partId}`);
      for (const [event, entries] of Object.entries(eventMap)) {
        const first = entries[0] as { matcher?: string; hooks?: unknown[] };
        out.set(tag, { event, matcher: Array.isArray(first.hooks) ? (first.matcher ?? "") : "" });
      }
    }
    return out;
  };

  // Derive every expected Antigravity matcher from the plugin Packdeck itself wrote with empty Antigravity settings.
  const baseline = readAgyHooks();
  const writtenWithEmptySettings = cases.filter((item) => item.antigravityWrites && !item.sameProfileDuplicate).map((item) => item.tag).sort();
  assert.deepEqual([...baseline.keys()].sort(), writtenWithEmptySettings);
  const matcherFor = (tag: string) => baseline.get(tag === "pre-bash-twin" ? "pre-bash" : tag)!.matcher;

  const claudeCountBefore = held("claude", "");
  const codexCountBefore = held("codex", "");
  const grokCountBefore = held("grok", "");

  const writeAgySettings = (entries: { event: string; matcher?: string; command: string }[]) => {
    const grouped: Record<string, unknown[]> = {};
    for (const { event, matcher, command } of entries) {
      const match = matcher ? { matcher } : {};
      const handler = { type: "command", command };
      (grouped[event] ??= []).push(
        event === "SessionStart" || event === "Stop"
          ? { ...match, ...handler }
          : { ...match, hooks: [handler] },
      );
    }
    write(path.join(homes.gemini, "hooks.json"), JSON.stringify({ hooks: grouped }, null, 2));
  };

  const omissionTags = (harness?: string) =>
    panel["packdeck.dedupe"]({}).omissions
      .filter((om) => om.kind === "hook" && (harness === undefined || om.harness === harness))
      .map((om) => `${om.harness} ${tagById.get(om.partId!)} ${om.name.split(":")[1]}`)
      .sort();

  const settingsCases = cases.filter((item) => item.settingsCommand !== undefined);
  const states: Array<{
    label: string;
    settings: { event: string; matcher?: string; command: string }[];
    expectedOmitted: string[];
  }> = [
    {
      label: "Antigravity's own tool names",
      settings: settingsCases.map((item) => {
        const written = baseline.get(item.tag);
        if (written) {
          return {
            event: written.event,
            ...(written.event === "PreToolUse" || written.event === "PostToolUse" ? { matcher: written.matcher } : {}),
            command: item.settingsCommand!,
          };
        }
        return { event: item.event, matcher: item.claudeOnlyMatcher ?? item.matcher, command: item.settingsCommand! };
      }),
      expectedOmitted: cases.filter((item) => item.antigravityWrites).map((item) => item.tag).sort(),
    },
    {
      label: "Claude Code's tool names",
      settings: settingsCases.map((item) => ({ event: item.event, matcher: item.matcher, command: item.settingsCommand! })),
      expectedOmitted: cases.filter((item) => item.antigravityWrites && (item.claudeMatchesAntigravity || item.sameProfileDuplicate)).map((item) => item.tag).sort(),
    },
    {
      label: "no Antigravity settings hooks",
      settings: [],
      expectedOmitted: cases.filter((item) => item.sameProfileDuplicate).map((item) => item.tag).sort(),
    },
  ];

  let checked = 0;
  for (const state of states) {
    writeAgySettings(state.settings);
    const expectedEntries = state.expectedOmitted.map((tag) => `antigravity ${tag} ${matcherFor(tag) || "*"}`).sort();
    assert.deepEqual(omissionTags("antigravity"), expectedEntries, `dedupe --check antigravity omissions (${state.label})`);
    assert.deepEqual(omissionTags().filter((line) => !line.startsWith("antigravity ")), [], `non-antigravity omissions (${state.label})`);

    panel["packdeck.dedupe"]({ fix: true });
    const expectedKept = writtenWithEmptySettings.filter((tag) => !state.expectedOmitted.includes(tag)).sort();
    if (expectedKept.length === 0) {
      assert.equal(fs.existsSync(agyHooksPath), false, `hooks.json should be omitted when every writable hook is covered (${state.label})`);
    } else {
      assert.deepEqual([...readAgyHooks().keys()].sort(), expectedKept, `generated hooks.json entries (${state.label})`);
    }
    assert.deepEqual([held("claude", ""), held("codex", ""), held("grok", "")], [claudeCountBefore, codexCountBefore, grokCountBefore], `other agents unchanged (${state.label})`);
    assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), [], `activeCopies clean (${state.label})`);
    checked += cases.length;
  }
  assert.equal(checked, 3 * (process.platform === "win32" ? 11 : 12));
});

test("Antigravity hook deduplication respects enabled: false groups and preserves left-out notices for unwritten hooks", (t) => {
  const { homes, plugin, panel, add, allowAll } = open(t);
  add("first", [{ matcher: "Bash", command: "echo hi" }, { matcher: "NotebookEdit", command: "echo nb" }, { event: "UserPromptSubmit", command: "echo prompt" }, { matcher: "Glob", command: `echo 'say "hi"'` }]);
  allowAll();

  write(path.join(homes.gemini, "hooks.json"), JSON.stringify({
    "disabled-group": {
      enabled: false,
      PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "echo hi" }] }],
    },
    "unwritten-matches": {
      enabled: true,
      PreToolUse: [
        { matcher: "NotebookEdit", hooks: [{ type: "command", command: "echo nb" }] },
        { matcher: "find_by_name", hooks: [{ type: "command", command: `echo 'say "hi"'` }] },
      ],
      UserPromptSubmit: [{ type: "command", command: "echo prompt" }],
    },
  }, null, 2));

  panel["packdeck.profile.create"]({ name: "Work" });
  panel["packdeck.profile.add"]({ name: "Work", pack: "first" });
  const applied = panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
  const effects = applied.effects.join("\n");
  assert.match(effects, /Antigravity: left out the hook on PreToolUse matching NotebookEdit/);
  assert.match(effects, /Antigravity: left out the hook on UserPromptSubmit/);
  assert.match(effects, /Antigravity: left out the hook on PreToolUse matching Glob/);

  const agyOmissions = panel["packdeck.dedupe"]({}).omissions.filter((om) => om.harness === "antigravity" && om.kind === "hook");
  assert.equal(agyOmissions.length, 0);
  const agyHooksPath = path.join(plugin, "hooks.json");
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(agyHooksPath, "utf8"))).length, 1);

  write(path.join(homes.gemini, "hooks.json"), JSON.stringify({
    "enabled-group": {
      enabled: true,
      PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "echo hi" }] }],
    },
  }, null, 2));
  panel["packdeck.dedupe"]({ fix: true });
  assert.equal(fs.existsSync(agyHooksPath), false);
  const enabledOmissions = panel["packdeck.dedupe"]({}).omissions.filter((om) => om.harness === "antigravity" && om.kind === "hook");
  assert.equal(enabledOmissions.length, 1);
  assert.match(enabledOmissions[0].name, /^pretooluse:run_command:/);
});

test("bounded check: the Antigravity hook list and dedupe count Stop copies only in hooks.json (up to two entries there and two files in hooks/)", (t) => {
  const { homes, list, reported } = open(t);
  const settings = path.join(homes.gemini, "hooks.json");
  const dir = path.join(homes.gemini, "hooks");
  const stop = { type: "command", command: "echo stop-check" };
  for (const diskCopies of [0, 1, 2]) {
    fs.rmSync(dir, { recursive: true, force: true });
    for (let i = 0; i < diskCopies; i++) {
      write(path.join(dir, `${i}.json`), JSON.stringify({ hooks: { Stop: [stop] } }));
    }
    for (const loadedCopies of [0, 1, 2]) {
      const where = `${diskCopies} files in hooks/, ${loadedCopies} entries in hooks.json`;
      fs.rmSync(settings, { force: true });
      if (loadedCopies > 0) {
        write(settings, JSON.stringify(Object.fromEntries(
          Array.from({ length: loadedCopies }, (_, i) => [`check-${i}`, { Stop: [stop] }]),
        )));
      }
      const hooks = list("installed");
      assert.deepEqual(hooks.map(({ sourceFile }) => sourceFile), Array(loadedCopies).fill(settings), where);
      for (const hook of hooks) {
        assert.deepEqual(hook.states.map(({ harness, status }) => [harness, status]), [["antigravity", "on"]], where);
        assert.equal(hook.duplicateStatus.status, loadedCopies === 2 ? "active-duplicate" : "unique", where);
      }
      assert.deepEqual(reported(), loadedCopies === 2 ? ["antigravity"] : [], where);
    }
  }
});

// An approved pack hook can duplicate one of the six events Packdeck writes for Antigravity (docs/plugin-parts.md).
// Antigravity ignores files in hooks/ and event names with underscores; of the snake-case names below it runs only stop.
test("bounded check: the Hooks list and packdeck hooks mark a pack's hook as active in Antigravity only for events and settings it loads (19 events, two hooks.json layouts and hooks/, with and without a plugin copy and sibling agents)", (t) => {
  const supported = new Set(antigravitySupported);
  const events: { event: string; snake: string; agyEvent?: string; matcher?: string; agyMatcher?: string }[] = [
    { event: "PreToolUse", snake: "pre_tool_use", matcher: "Bash", agyMatcher: "run_command" },
    { event: "PostToolUse", snake: "post_tool_use", matcher: "Read", agyMatcher: "view_file|read_file" },
    { event: "SessionStart", snake: "session_start" },
    { event: "Stop", snake: "stop" },
    { event: "UserPromptSubmit", snake: "user_prompt_submit" },
    { event: "SessionEnd", snake: "session_end" },
    { event: "PreCompact", snake: "pre_compact" },
    { event: "PostCompact", snake: "post_compact" },
    { event: "SubagentStart", snake: "subagent_start" },
    { event: "SubagentStop", snake: "subagent_stop" },
    { event: "PermissionRequest", snake: "permission_request" },
    { event: "Notification", snake: "notification" },
    { event: "PostToolUseFailure", snake: "post_tool_use_failure" },
    { event: "PreInvocation", snake: "pre_invocation" },
    { event: "PostInvocation", snake: "post_invocation" },
    // Display aliases for PreToolUse/PostToolUse whose raw event Packdeck rejects for Antigravity.
    { event: "BeforeTool", snake: "before_tool" },
    { event: "AfterTool", snake: "after_tool" },
    // Case variant whose normalized event equals pretooluse while Packdeck rejects it for Antigravity.
    { event: "Pretooluse", snake: "pre_tool_use", agyEvent: "PreToolUse" },
    { event: "CustomEvent", snake: "custom_event" },
  ];
  const { home, homes, panel, plugin, add, allowAll, profileOn, list } = open(t);
  add("guard", events.map(({ event, matcher }) => ({ event, ...(matcher ? { matcher } : {}), command: `echo evt-${event}` })));
  allowAll();
  profileOn();

  const packByEvent = new Map<string, string>();
  const eventById = new Map<string, string>();
  for (const hook of list("library")) {
    packByEvent.set(hook.rawEvent!, hook.id);
    eventById.set(hook.id, hook.rawEvent!);
  }
  assert.equal(packByEvent.size, events.length);

  // Independently confirm generated Antigravity hooks.json carries exactly the six supported events.
  const writtenAgy = Object.keys(JSON.parse(fs.readFileSync(path.join(plugin, "hooks.json"), "utf8"))).map((id) => eventById.get(id)!).sort();
  assert.deepEqual(writtenAgy, [...supported].sort());

  const agyCopy = path.join(homes.gemini, "plugins", "pd-work");
  const agyHooksFile = path.join(homes.gemini, "hooks.json");
  const agyDirFile = path.join(homes.gemini, "hooks", "own.json");
  const clearAgySettings = () => {
    fs.rmSync(agyHooksFile, { force: true });
    fs.rmSync(agyDirFile, { force: true });
  };
  const writeAgyLayout = (layout: "standard" | "named-group-snake" | "hooks-dir") => {
    clearAgySettings();
    if (layout === "named-group-snake") {
      const group: Record<string, unknown> = { enabled: true };
      for (const { event, snake, agyMatcher } of events) {
        const list = (group[snake] ??= []) as unknown[];
        list.push(
          agyMatcher
            ? { matcher: agyMatcher, hooks: [{ type: "command", command: `echo evt-${event}` }] }
            : { type: "command", command: `echo evt-${event}` },
        );
      }
      write(agyHooksFile, JSON.stringify({ "user-group": group }, null, 2));
      return;
    }
    const entries: Record<string, unknown[]> = {};
    for (const { event, agyEvent = event, agyMatcher } of events) {
      const handler = { type: "command", command: `echo evt-${event}` };
      const match = agyMatcher ? { matcher: agyMatcher } : {};
      const flat = layout === "standard" && /^(SessionStart|Stop|PreInvocation|PostInvocation)$/.test(agyEvent);
      (entries[agyEvent] ??= []).push(flat ? { ...match, ...handler } : { ...match, hooks: [handler] });
    }
    write(layout === "standard" ? agyHooksFile : agyDirFile, JSON.stringify({ hooks: entries }, null, 2));
  };

  let checked = 0;
  for (const withCopy of [false, true]) {
    fs.rmSync(agyCopy, { recursive: true, force: true });
    if (withCopy) {
      fs.cpSync(plugin, agyCopy, { recursive: true });
      // Tamper the copy to also hold UserPromptSubmit under its pack id; it must still never pair in Antigravity.
      const copyHooksPath = path.join(agyCopy, "hooks.json");
      const copyHooks = JSON.parse(fs.readFileSync(copyHooksPath, "utf8")) as Record<string, unknown>;
      copyHooks[packByEvent.get("UserPromptSubmit")!] = { UserPromptSubmit: [{ type: "command", command: "echo evt-UserPromptSubmit" }] };
      write(copyHooksPath, JSON.stringify(copyHooks, null, 2));
    }
    for (const layout of ["standard", "named-group-snake", "hooks-dir"] as const) {
      writeAgyLayout(layout);
      const packs = list("library");
      const installed = list("installed");
      if (layout === "hooks-dir") assert.deepEqual(installed, [], layout);
      for (const { event } of events) {
        const where = `${event}, ${layout}, ${withCopy ? "with" : "without"} Antigravity copy`;
        const packHook = packs.find((item) => item.rawEvent === event)!;
        if (layout === "hooks-dir") {
          assert.deepEqual(packHook.duplicateStatus, { status: "unique" }, where);
          checked++;
          continue;
        }
        const ownHook = installed.find((item) => item.command === `echo evt-${event}`)!;
        assert.equal(ownHook.states[0].status, "on", `settings hook state: ${where}`);
        if (layout === "named-group-snake" ? event === "Stop" : supported.has(event)) {
          const expectedStatus = withCopy ? "active-duplicate" : "inactive-duplicate";
          assert.deepEqual(
            [packHook.duplicateStatus.status, packHook.duplicateStatus.harnesses, packHook.duplicateStatus.hookIds],
            [expectedStatus, ["antigravity"], [ownHook.id]],
            `supported pack hook: ${where}`,
          );
          assert.deepEqual(
            [ownHook.duplicateStatus.status, ownHook.duplicateStatus.harnesses],
            withCopy ? ["active-duplicate", ["antigravity"]] : ["unique", undefined],
            `supported settings hook: ${where}`,
          );
        } else {
          assert.deepEqual(
            [packHook.duplicateStatus.status, packHook.duplicateStatus.harnesses, packHook.duplicateStatus.hookIds],
            ["unique", undefined, undefined],
            `unsupported pack hook: ${where}`,
          );
          assert.deepEqual(
            [ownHook.duplicateStatus.status, ownHook.duplicateStatus.harnesses],
            ["unique", undefined],
            `unsupported settings hook: ${where}`,
          );
        }
        checked++;
      }
      if (!withCopy && layout === "standard") {
        const cliEnv = { ...fileOnlyEnv(home), PATH: process.env.PATH };
        const plain = spawnSync(process.execPath, [path.resolve("src/bin.js"), "hooks"], { cwd: home, env: cliEnv, encoding: "utf8" });
        assert.equal(plain.status, 0, plain.stderr);
        const lineOf = (id: string) => plain.stdout.split("\n").find((line) => line.startsWith(`${id}  `))!;
        assert.match(lineOf(packByEvent.get("PreToolUse")!), /\binactive-duplicate\s*$/);
        assert.doesNotMatch(lineOf(packByEvent.get("UserPromptSubmit")!), /\b(?:in)?active-duplicate\b/);
      }
    }
  }

  // A settings hook on the same misspelling must not restore the false match in an agent that ignores it.
  fs.rmSync(agyCopy, { recursive: true, force: true });
  writeAgyLayout("standard");
  const otherSettings = declared(events.map(({ event, matcher }) => ({ event, ...(matcher ? { matcher } : {}), command: `echo evt-${event}` })));
  write(path.join(homes.claude, "settings.json"), otherSettings);
  write(path.join(homes.codex, "hooks.json"), otherSettings);
  for (const profileEnabled of [true, false]) {
    if (!profileEnabled) panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
    const packs = list("library");
    const installed = list("installed");
    for (const { event } of events) {
      const where = `${event}, sibling agents, profile ${profileEnabled ? "on" : "off"}`;
      const packHook = packs.find((item) => item.rawEvent === event)!;
      const agyHook = installed.find((item) => item.rootId === "gemini" && item.command === `echo evt-${event}`)!;
      const claudeHook = installed.find((item) => item.rootId === "claude" && item.command === `echo evt-${event}`)!;
      const codexHook = installed.find((item) => item.rootId === "codex" && item.command === `echo evt-${event}`)!;
      const isSupported = supported.has(event);
      const inCodex = codexSupported.has(event);
      if (event === "Pretooluse") {
        assert.deepEqual(packHook.duplicateStatus, { status: "unique" }, where);
        checked++;
        continue;
      }
      const expectedHookIds = [claudeHook.id, ...(inCodex ? [codexHook.id] : []), ...(isSupported ? [agyHook.id] : [])].sort();
      assert.deepEqual([...(packHook.duplicateStatus.hookIds ?? [])].sort(), expectedHookIds, `hookIds: ${where}`);
      if (!profileEnabled) {
        const expectedHarnesses = ["claude", ...(inCodex ? ["codex"] : []), ...(isSupported ? ["antigravity"] : []), "grok"];
        assert.equal(packHook.duplicateStatus.status, "inactive-duplicate", where);
        assert.deepEqual(packHook.duplicateStatus.harnesses, expectedHarnesses, where);
        if (!isSupported) {
          assert.doesNotMatch(packHook.duplicateStatus.detail ?? "", /\b(?:antigravity|gemini)\b/);
        }
      } else {
        const expectedHarnesses = inCodex ? ["claude", "codex", "grok"] : ["claude", "grok"];
        assert.equal(packHook.duplicateStatus.status, "active-duplicate", where);
        assert.deepEqual(packHook.duplicateStatus.harnesses, expectedHarnesses, where);
        assert.doesNotMatch(packHook.duplicateStatus.detail ?? "", /\b(?:antigravity|gemini)\b/);
      }
      checked++;
    }
  }
  assert.equal(checked, 2 * 3 * events.length + 2 * events.length);
});

// Intent (docs/plugin-parts.md and README.md): only approved hooks on Codex events go in its plugin. The duplicate
// mark must agree with that event list and name the matching settings hook, without dropping other agents' matches.
test("bounded check: a pack's hook is written and marked as a duplicate in Codex exactly on the events Codex has (3 places for the settings hooks, profile on and off)", (t) => {
  // Display aliases and changes of case can look like Codex events without being accepted as those events.
  const events = [...codexSupported, "Notification", "PostToolUseFailure", "PreInvocation", "PostInvocation", "CustomEvent", "BeforeTool", "AfterTool", "Pretooluse"];
  const { homes, panel, plugin, add, allowAll, profileOn, list } = open(t);
  add("guard", events.map((event) => ({ event, command: `echo on-${event}` })));
  const file = path.join(plugin, "hooks", "codex-hooks.json");
  const written = () => fs.existsSync(file) ? Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).hooks).sort() : [];
  profileOn();
  assert.deepEqual(written(), [], "no Codex hooks before approval");
  allowAll();
  assert.deepEqual(written(), [...codexSupported].sort(), "Codex plugin events after approval");
  const settings = declared(events.map((event) => ({ event: event === "Pretooluse" ? "PreToolUse" : event, command: `echo on-${event}` })));
  const claude = path.join(homes.claude, "settings.json"), codex = path.join(homes.codex, "hooks.json"), shared = path.join(homes.userHome!, ".agents", "hooks.json");
  const places: Record<string, { files: string[]; others: Agent[] }> = {
    "Codex's hooks.json": { files: [codex], others: [] },
    "Codex's hooks.json and Claude Code's settings": { files: [claude, codex], others: ["claude", "grok"] },
    "the shared ~/.agents/hooks.json": { files: [shared], others: [] },
  };
  let checked = 0;
  for (const profileEnabled of [true, false]) {
    if (!profileEnabled) panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
    for (const [place, { files, others }] of Object.entries(places)) {
      for (const file of files) write(file, settings);
      const packs = list("library"), own = list("installed");
      assert.equal(own.length, files.filter((file) => file !== shared).length * events.length, place);
      for (const event of events) {
        const where = `${event}, ${place}, profile ${profileEnabled ? "on" : "off"}`;
        const has = files.includes(codex) && codexSupported.has(event);
        const agents = (["claude", "codex", "grok"] as Agent[]).filter((agent) => (agent === "codex" ? has : others.includes(agent) && event !== "Pretooluse"));
        const { status, harnesses, hookIds, detail } = packs.find((hook) => hook.rawEvent === event)!.duplicateStatus;
        const same = own.filter((hook) => hook.command === `echo on-${event}`);
        const named = same.filter((hook) => has || hook.rootId !== "codex");
        assert.deepEqual(
          { status, harnesses, hookIds: hookIds?.toSorted(), namesCodex: /\bcodex\b/.test(detail ?? "") },
          agents.length === 0
            ? { status: "unique", harnesses: undefined, hookIds: undefined, namesCodex: false }
            : { status: profileEnabled ? "active-duplicate" : "inactive-duplicate", harnesses: agents, hookIds: named.map(({ id }) => id).toSorted(), namesCodex: has },
          `the pack's hook: ${where}`,
        );
        for (const hook of same.filter(({ rootId }) => rootId === "codex")) {
          assert.deepEqual([hook.duplicateStatus.status, hook.duplicateStatus.harnesses], profileEnabled && has ? ["active-duplicate", ["codex"]] : ["unique", undefined], `Codex's hook: ${where}`);
        }
        checked++;
      }
      for (const file of files) fs.rmSync(file);
    }
  }
  assert.equal(checked, events.length * 3 * 2);
});

// Intent: packdeck dedupe counts a hook as loaded twice only where the agent loads both copies (README.md, Agents and
// folders). It counted a UserPromptSubmit hook added by hand to an Antigravity plugin copy, which Antigravity never runs.
// Rule: a hook that two places hold for Antigravity is an active duplicate there exactly when Antigravity runs its event
// from both. The Hooks list reads the same copies, so it marks the settings hook in the same cases. The portable events are
// typed from agy plugin validate 1.6.4 and Google's plugin pages of December 2026.
test("bounded check: dedupe and the Hooks list count a hook in two of Antigravity's places exactly when Antigravity runs its event from both (17 events, 14 pairs of places)", (t) => {
  const own = antigravitySupported;
  const portable = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"];
  const events = [...new Set([...own, ...portable, "SessionEnd", "PreCompact", "PostCompact", "SubagentStart", "SubagentStop", "PermissionRequest", "Notification", "PostToolUseFailure", "BeforeTool", "CustomEvent"])];
  const { home, homes, panel, list } = open(t);
  for (const name of ["Work", "Home"]) panel["packdeck.profile.create"]({ name });
  const settingsFile = path.join(homes.gemini, "hooks.json");
  const copyOf = (slug: string) => path.join(homes.gemini, "plugins", slug);
  const hook = { type: "command", command: "echo by-hand" };
  const entry = (event: string, matcher = "run_command") => /^(?:Pre|Post)ToolUse$/.test(event)
    ? { ...(matcher ? { matcher } : {}), hooks: [hook] }
    : hook;
  const groups = (event: string, ...names: string[]) => Object.fromEntries(names.map((name) => [name, { [event]: [entry(event)] }]));
  const settings = (declaration: unknown) => write(settingsFile, JSON.stringify(declaration));
  const copy = (slug: string, declaration: unknown, manifest: Record<string, unknown> = {}) => {
    write(path.join(copyOf(slug), "plugin.json"), JSON.stringify({ name: slug, ...manifest }));
    write(path.join(copyOf(slug), "hooks.json"), JSON.stringify(declaration));
  };
  // Agent Plugins 1.1.0 has a form of its own: one map under "hooks", no matcher, and UserPromptSubmit among its events.
  // Antigravity reads that form only when both files name 1.1.0. Without a $schema in hooks.json it reads its own form.
  const schemaOf = (version: string, file: string) => ({ $schema: `https://agent-plugins.org/schemas/${version}/${file}.schema.json` });
  const portableHooks = (event: string) => ({ hooks: { [event]: [{ command: "echo", args: ["by-hand"] }] } });
  const portableCopy = (slug: string, event: string) => copy(slug, { ...schemaOf("1.1.0", "hooks"), ...portableHooks(event) }, schemaOf("1.1.0", "plugin"));
  const twoCopies = (declaration: unknown, manifest: Record<string, unknown>) => { for (const slug of ["pd-work", "pd-home"]) copy(slug, declaration, manifest); };
  const pairs: Record<string, { runs: string[]; besideSettings?: true; place: (event: string) => void }> = {
    "settings and a copy": { runs: own, besideSettings: true, place: (event) => { settings({ hooks: { [event]: [entry(event)] } }); copy("pd-work", groups(event, "added")); } },
    "a named settings group and a copy": { runs: own, besideSettings: true, place: (event) => { settings(groups(event, "mine")); copy("pd-work", groups(event, "added")); } },
    "two settings groups": { runs: own, place: (event) => settings(groups(event, "mine", "also-mine")) },
    "one copy twice": { runs: own, place: (event) => copy("pd-work", groups(event, "added", "again")) },
    "two copies": { runs: own, place: (event) => twoCopies(groups(event, "added"), {}) },
    "two Agent Plugins copies": { runs: portable, place: (event) => { portableCopy("pd-work", event); portableCopy("pd-home", event); } },
    "one settings map twice": { runs: own, place: (event) => settings({ hooks: { [event]: [entry(event), entry(event)] } }) },
    "two 1.1.0 copies whose hooks.json has no $schema": { runs: own, place: (event) => twoCopies(portableHooks(event), schemaOf("1.1.0", "plugin")) },
    "two 1.1.0 copies with a named group beside the hooks map": { runs: [], place: (event) => twoCopies({ ...schemaOf("1.1.0", "hooks"), hooks: {}, ...groups(event, "added") }, schemaOf("1.1.0", "plugin")) },
    "two 1.0.0 copies with 1.1.0 hooks": { runs: [], place: (event) => twoCopies({ ...schemaOf("1.1.0", "hooks"), ...portableHooks(event) }, schemaOf("1.0.0", "plugin")) },
    "two 1.0.0 copies in Antigravity's own form": { runs: own, place: (event) => twoCopies(groups(event, "added"), schemaOf("1.0.0", "plugin")) },
    "two copies with 1.1.0 hooks and no format in plugin.json": { runs: [], place: (event) => twoCopies({ ...schemaOf("1.1.0", "hooks"), ...portableHooks(event) }, {}) },
    "two Agent Plugins copies whose hooks map says enabled is false": { runs: portable, place: (event) => twoCopies({ ...schemaOf("1.1.0", "hooks"), hooks: { enabled: false, ...portableHooks(event).hooks } }, schemaOf("1.1.0", "plugin")) },
    "settings and an Agent Plugins copy": { runs: own.filter((event) => portable.includes(event)), besideSettings: true, place: (event) => { settings({ hooks: { [event]: [entry(event, "")] } }); portableCopy("pd-work", event); } },
  };
  const placeOnly = (name: string, event: string) => {
    fs.rmSync(settingsFile, { force: true });
    fs.rmSync(path.join(homes.gemini, "plugins"), { recursive: true, force: true });
    pairs[name].place(event);
  };
  let checked = 0, listed = 0;
  for (const [name, { runs, besideSettings }] of Object.entries(pairs)) for (const event of events) {
    placeOnly(name, event);
    const found = panel["packdeck.dedupe"]({}).activeDuplicates.map(({ harness, kind }) => `${harness} ${kind}`);
    assert.deepEqual(found, runs.includes(event) ? ["antigravity hook"] : [], `${event} in ${name}`);
    checked++;
    if (!besideSettings) continue;
    assert.deepEqual(list("installed").map(({ duplicateStatus }) => duplicateStatus.status), [runs.includes(event) ? "active-duplicate" : "unique"], `the Hooks list: ${event} in ${name}`);
    listed++;
  }
  assert.deepEqual([checked, listed], [14 * 17, 3 * 17]);

  // A script reads the exit status, so a hook Antigravity never runs must not fail --check.
  const check = () => spawnSync(process.execPath, [path.resolve("src/bin.js"), "dedupe", "--check"], { cwd: home, env: { ...fileOnlyEnv(home), PATH: process.env.PATH }, encoding: "utf8" });
  for (const [event, status, count] of [["UserPromptSubmit", 0, 0], ["Stop", 1, 1]] as const) {
    placeOnly("settings and a copy", event);
    const { status: exit, stdout, stderr } = check();
    assert.equal(exit, status, `${event}: ${stdout}${stderr}`);
    assert.match(stdout, new RegExp(`^Active duplicates: ${count}$`, "m"));
  }
});

// Intent: Packdeck counts a hook in Antigravity's own hooks.json or in a plugin copy as running only when Antigravity
// accepts the way its event name is written. It counted pre_tool_use, which Antigravity ignores, so it called a guard
// active that never ran, and left a pack's guard out of the plugin for it.
// Rule: a hook there counts as running exactly when Antigravity accepts how its event name is written.
// A session of agy 1.6.4 held each spelling in its settings and in a copy, both in Antigravity's own form, and in an
// Agent Plugins 1.1.0 copy. The first two ran the same ones. Each table lists the spellings by the event they name.
const antigravityRan = {
  PreToolUse: ["PreToolUse", "pretooluse", "PRETOOLUSE", "preToolUse", "Pretooluse", "pReToOlUsE"],
  PostToolUse: ["PostToolUse", "posttooluse", "POSTTOOLUSE", "postToolUse"],
  SessionStart: ["SessionStart", "sessionstart", "SESSIONSTART", "sessionStart"],
  Stop: ["Stop", "stop", "STOP", "sTOP"],
  PreInvocation: ["PreInvocation", "preinvocation", "PREINVOCATION", "preInvocation"],
  PostInvocation: ["PostInvocation", "postinvocation", "POSTINVOCATION", "postInvocation"],
};
const antigravityIgnored = {
  PreToolUse: ["pre_tool_use", "Pre_Tool_Use", "pre-tool-use", "Pre-Tool-Use", "pre tool use", " PreToolUse", "PreToolUse ", "PreToolUse\t", "PreTool_Use"],
  PostToolUse: ["post_tool_use", "post-tool-use"],
  SessionStart: ["session_start", "session-start", " SessionStart"],
  Stop: ["st_op", "s-top", "Stop ", " stop"],
  PreInvocation: ["pre_invocation", "pre-invocation"],
  PostInvocation: ["post_invocation", "post-invocation"],
  UserPromptSubmit: ["UserPromptSubmit", "userpromptsubmit", "user_prompt_submit"],
};
const agentPluginsRan = ["PreToolUse", "PostToolUse", "SessionStart", "Stop", "UserPromptSubmit"];
// Each hook has a command and, in Antigravity's own form, a group of its own, so none replaces or pairs with another's.
const antigravitySpellings = [antigravityRan, antigravityIgnored].flatMap((table) => Object.entries(table).flatMap(([event, spellings]) =>
  spellings.map((spelling) => ({ event, spelling, ran: table === antigravityRan })))).map((item, index) => ({ ...item, word: `case-${index}`, tool: /ToolUse$/.test(item.event) }));
type Spelled = (typeof antigravitySpellings)[number];
// The event name a place gives a hook: as spelled in the table, or the exact one.
type EventName = (item: Spelled) => string;
const asSpelled: EventName = ({ spelling }) => spelling, exactly: EventName = ({ event }) => event;
const antigravityGroups = (name: EventName, matcher: { matcher?: string } = { matcher: "run_command" }) => JSON.stringify(Object.fromEntries(antigravitySpellings.map((item) => {
  const hook = { type: "command", command: `echo ${item.word}` };
  return [`by-hand-${item.word}`, { [name(item)]: [item.tool ? { ...matcher, hooks: [hook] } : hook] }];
})));
// The settings holding each hook twice: under the exact name, and as spelled.
const antigravityTwice = JSON.stringify({ ...JSON.parse(antigravityGroups(exactly)), ...Object.fromEntries(Object.entries(JSON.parse(antigravityGroups(asSpelled))).map(([group, hooks]) => [`${group}-again`, hooks])) });
const spellingsOf = (items: Spelled[]) => items.map(({ spelling }) => spelling).sort();
const rowsOf = <Row extends { command?: string }>(rows: Row[], { word }: Spelled) => rows.filter(({ command }) => command?.endsWith(` ${word}`));
// Beside a plugin copy or a pack's hook, the Hooks list compares only the events Packdeck writes for Antigravity.
const comparedSpellings = antigravitySpellings.filter(({ event }) => antigravitySupported.includes(event));

test("bounded check: dedupe and the Hooks list count a hook in two of Antigravity's places exactly when Antigravity runs its event as each place spells it (51 spellings, 7 pairs of places)", (t) => {
  assert.equal(antigravitySpellings.length, 51);
  const { homes, panel, list } = open(t);
  for (const name of ["Work", "Home"]) panel["packdeck.profile.create"]({ name });
  const settingsFile = path.join(homes.gemini, "hooks.json"), plugins = path.join(homes.gemini, "plugins");
  const copy = (slug: string, hooks: string, manifest = {}) => {
    write(path.join(plugins, slug, "plugin.json"), JSON.stringify({ name: slug, ...manifest }));
    write(path.join(plugins, slug, "hooks.json"), hooks);
  };
  const both = (settings: EventName, inCopy: EventName) => () => { write(settingsFile, antigravityGroups(settings)); copy("pd-work", antigravityGroups(inCopy)); };
  const schemaOf = (file: string) => ({ $schema: `https://agent-plugins.org/schemas/1.1.0/${file}.schema.json` });
  const agentPlugins = (slug: string, name: EventName) => {
    const hooks: Record<string, unknown[]> = {};
    for (const item of antigravitySpellings) (hooks[name(item)] ??= []).push({ command: "echo", args: [item.word] });
    copy(slug, JSON.stringify({ ...schemaOf("hooks"), hooks }), schemaOf("plugin"));
  };
  // The Agent Plugins form has no matcher, so the settings hook beside it has none either.
  const besideAgentPlugins = (settings: EventName, inCopy: EventName) => () => { write(settingsFile, antigravityGroups(settings, {})); agentPlugins("pd-work", inCopy); };
  const pairs: Record<string, { place: () => void; runs: (item: Spelled) => boolean; compared?: Spelled[] }> = {
    "settings as spelled and with the exact name": { place: () => write(settingsFile, antigravityTwice), runs: ({ ran }) => ran, compared: antigravitySpellings },
    "settings as spelled, a copy with the exact name": { place: both(asSpelled, exactly), runs: ({ ran }) => ran },
    "settings with the exact name, a copy as spelled": { place: both(exactly, asSpelled), runs: ({ ran }) => ran },
    "settings and a copy as spelled": { place: both(asSpelled, asSpelled), runs: ({ ran }) => ran },
    "settings as spelled, an Agent Plugins copy with the exact name": { place: besideAgentPlugins(asSpelled, exactly), runs: ({ event, ran }) => ran && agentPluginsRan.includes(event) },
    "settings with the exact name, an Agent Plugins copy as spelled": { place: besideAgentPlugins(exactly, asSpelled), runs: ({ event, spelling }) => event in antigravityRan && agentPluginsRan.includes(spelling) },
    "an Agent Plugins copy as spelled, one with the exact name": { place: () => { agentPlugins("pd-work", asSpelled); agentPlugins("pd-home", exactly); }, runs: ({ spelling }) => agentPluginsRan.includes(spelling) },
  };
  for (const [name, { place, runs, compared = comparedSpellings }] of Object.entries(pairs)) {
    for (const file of [settingsFile, plugins]) fs.rmSync(file, { recursive: true, force: true });
    place();
    const found = panel["packdeck.dedupe"]({}).activeDuplicates.map((item) => `${item.harness} ${item.kind} ${item.name.split(" ").at(-1)}`).sort();
    assert.deepEqual(found, antigravitySpellings.filter(runs).map(({ word }) => `antigravity hook ${word}`).sort(), `dedupe: ${name}`);
    if (!fs.existsSync(settingsFile)) continue;
    const rows = list("installed");
    for (const item of compared) {
      assert.deepEqual([...new Set(rowsOf(rows, item).map(({ duplicateStatus }) => duplicateStatus.status))], [runs(item) ? "active-duplicate" : "unique"], `the Hooks list: ${JSON.stringify(item.spelling)}, ${name}`);
    }
  }
});

// Intent: packdeck hooks and packdeck dedupe agree about a Stop hook held both in ~/.agents/hooks.json and in Antigravity's
// own hooks.json. The Hooks list marked both hooks as loaded twice in Antigravity, and dedupe counted neither.
// Rule: for a hook held in Antigravity's hooks.json, ~/.agents/hooks.json and ~/.agents/hooks, any number of times each, both
// call it a duplicate in Antigravity exactly when Antigravity's own file holds it twice under a name Antigravity runs.
// Google's customization discovery page of December 2026 names ~/.agents for skills only, and sessions of agy 1.6.4 ran
// ~/.agents/hooks.json only where the home folder was the project, one added to it or its git root, and ~/.agents/hooks
// nowhere.
test("bounded check: dedupe and the Hooks list never count a hook in ~/.agents for Antigravity, whichever files hold it (51 spellings, 26 mixes of up to two copies in three files)", (t) => {
  const { homes, panel, list } = open(t);
  const own = path.join(homes.gemini, "hooks.json"), shared = path.join(homes.agents, "hooks.json"), folder = path.join(homes.agents, "hooks", "extra.json");
  // Antigravity takes a hook outside the tool events without a hooks list around it. The shared files have Claude Code's form.
  const holding = (copies: number, flat: boolean) => JSON.stringify({ hooks: Object.fromEntries(antigravitySpellings.map(({ spelling, tool, word }) => {
    const hook = { type: "command", command: `echo ${word}` };
    return [spelling, Array.from({ length: copies }, () => flat && !tool ? hook : { hooks: [hook] })];
  })) });
  let mixes = 0;
  for (const inOwn of [0, 1, 2]) for (const inShared of [0, 1, 2]) for (const inFolder of [0, 1, 2]) {
    if (inOwn + inShared + inFolder === 0) continue;
    const mix = `${inOwn} in Antigravity's file, ${inShared} in ~/.agents/hooks.json, ${inFolder} in ~/.agents/hooks`;
    for (const [file, copies] of [[own, inOwn], [shared, inShared], [folder, inFolder]] as const) {
      if (copies) write(file, holding(copies, file === own));
      else fs.rmSync(file, { force: true });
    }
    const found = panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ harness }) => harness === "antigravity").map(({ name }) => name.split(" ").at(-1)).sort();
    assert.deepEqual(found, antigravitySpellings.filter(({ ran }) => ran && inOwn === 2).map(({ word }) => word).sort(), `dedupe: ${mix}`);
    const rows = list("installed");
    assert.ok(rows.every(({ rootId }) => rootId === "gemini"), mix);
    for (const item of antigravitySpellings) {
      const where = `the Hooks list: ${JSON.stringify(item.spelling)}, ${mix}`;
      const mine = rowsOf(rows, item);
      assert.equal(mine.length, inOwn, where);
      for (const { id, duplicateStatus: { status, harnesses, hookIds } } of mine) {
        const twin = mine.filter((other) => other.id !== id).map((other) => other.id);
        assert.deepEqual([status, harnesses, hookIds], item.ran && inOwn === 2 ? ["active-duplicate", ["antigravity"], twin] : ["unique", undefined, undefined], where);
      }
    }
    mixes++;
  }
  assert.equal(mixes, 26);
});

test("bounded check: a pack's hook is active twice in Antigravity, and is left out of the profile's plugin, exactly when Antigravity runs the event as its settings or the copy spells it (48 spellings)", (t) => {
  assert.equal(comparedSpellings.length, 48);
  const { homes, panel, plugin, add, allowAll, profileOn, list } = open(t);
  add("guard", comparedSpellings.map(({ event, tool, word }) => ({ event, ...(tool ? { matcher: "Bash" } : {}), command: `echo ${word}` })));
  allowAll();
  profileOn();
  // A pack's hook has its id as its group's name in the plugin.
  const byId = new Map(list("library").map(({ id, command }) => [id, comparedSpellings.find(({ word }) => command!.endsWith(` ${word}`))!]));
  const written = () => JSON.parse(fs.readFileSync(path.join(plugin, "hooks.json"), "utf8")) as Record<string, Record<string, unknown>>;
  const spellingsIn = (hooks: object) => spellingsOf(Object.keys(hooks).map((id) => byId.get(id)!));
  const whole = written();
  assert.deepEqual(spellingsIn(whole), spellingsOf(comparedSpellings));
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const places = [
    { where: "the copy", settings: exactly, inCopy: asSpelled, ignored: ["inactive-duplicate", "unique"] },
    { where: "settings", settings: asSpelled, inCopy: exactly, ignored: ["unique", "unique"] },
  ];
  for (const { where, settings, inCopy, ignored } of places) {
    write(path.join(homes.gemini, "hooks.json"), antigravityGroups(settings));
    write(path.join(copy, "hooks.json"), JSON.stringify(Object.fromEntries(Object.entries(whole).map(([id, group]) => [id, { [inCopy(byId.get(id)!)]: Object.values(group)[0] }]))));
    const packs = list("library"), mine = list("installed");
    for (const item of comparedSpellings) {
      assert.deepEqual([packs, mine].flatMap((rows) => rowsOf(rows, item).map(({ duplicateStatus }) => duplicateStatus.status)), item.ran ? ["active-duplicate", "active-duplicate"] : ignored, `${JSON.stringify(item.spelling)} in ${where}: the pack's hook, then the settings hook`);
    }
  }
  panel["packdeck.dedupe"]({ fix: true });
  assert.deepEqual(spellingsIn(written()), spellingsOf(comparedSpellings.filter(({ ran }) => !ran)), "the hooks the plugin keeps beside the settings");

  // The settings hold each hook under the exact name too. The pack's hook then names only the ones Antigravity runs.
  write(path.join(homes.gemini, "hooks.json"), antigravityTwice);
  const packs = list("library"), mine = list("installed");
  for (const item of comparedSpellings) {
    const running = rowsOf(mine, item).filter(({ rawEvent }) => rawEvent === item.event || (item.ran && rawEvent === item.spelling));
    assert.deepEqual([...rowsOf(packs, item)[0].duplicateStatus.hookIds!].sort(), running.map(({ id }) => id).sort(), `the hooks named beside the pack's: ${JSON.stringify(item.spelling)}`);
  }
});

// Intent: two hooks in Codex's own hooks.json are no active duplicate when Codex does not have their event. Packdeck said
// that a Notification hook written there twice runs twice, though Codex runs neither.
// Rule: Codex counts as running a hook in its settings exactly when the name it stands under is, letter for letter, one of
// Codex's events. The installed codex 0.180.0 listed the hooks of a hooks.json for each of these names: two for each event
// it has, and none for any other name.
const codexSpellings = [...codexSupported, "PostToolUseFailure", "Notification", "PreInvocation", "PostInvocation", "TeammateIdle", "TaskCompleted", "BeforeTool", "AfterTool"].flatMap((event) => {
  const snake = event.replace(/(?<!^)([A-Z])/g, "_$1").toLowerCase();
  const names = [event, event.toLowerCase(), event.toUpperCase(), event[0].toLowerCase() + event.slice(1), snake, snake.replaceAll("_", "-"), ` ${event} `];
  return [...new Set(names)].map((spelling) => ({ event, spelling }));
}).map((item, index) => ({ ...item, word: `case-${index}.`, command: `echo case-${index}.` }));

test("bounded check: dedupe and the Hooks list count two hooks in Codex's hooks.json as running twice exactly on the names Codex takes (145 names)", (t) => {
  assert.equal(codexSpellings.length, 145);
  const { homes, panel, list } = open(t);
  const spelled = codexSpellings.map(({ spelling, command }) => ({ event: spelling, command })), exact = codexSpellings.map(({ event, command }) => ({ event, command }));
  const codex = path.join(homes.codex, "hooks.json");
  const taken = codexSpellings.filter(({ spelling }) => codexSupported.has(spelling)).map(({ command }) => command).sort();
  const files = { "the name twice": [...spelled, ...spelled], "the name and the event's own": [...spelled, ...exact] };
  for (const [what, hooks] of Object.entries(files)) {
    write(codex, declared(hooks));
    const found = panel["packdeck.dedupe"]({}).activeDuplicates.map(({ harness, kind, name }) => `${harness} ${kind} ${name.slice(name.indexOf("echo "))}`);
    assert.deepEqual(found.sort(), taken.map((command) => `codex hook ${command}`), `dedupe: ${what}`);
    const marked = list("installed").filter(({ duplicateStatus }) => duplicateStatus.status !== "unique").map(({ command, duplicateStatus: { status, harnesses } }) => `${command} ${status} ${harnesses}`);
    assert.deepEqual(marked.sort(), taken.flatMap((command) => Array(2).fill(`${command} active-duplicate codex`)), `the Hooks list: ${what}`);
  }
});

// Rule: for each of the seven agents, adding personal hooks in ~/.agents/hooks.json or ~/.agents/hooks/ must not change
// the active Hooks list or duplicate results, whether or not the agent's native settings contain the same hook.
test("bounded check: neither shared hook path alters the native hook list or duplicate count for any of the seven agents", (t) => {
  const { homes, panel, list } = open(t);
  const command = "echo same-check";
  const hook = { event: "PreToolUse", command };
  const json = (copies: number) => declared(Array(copies).fill(hook));
  const flat = (copies: number) => JSON.stringify({ version: 1, hooks: { preToolUse: Array(copies).fill({ type: "command", command }) } });
  const toml = (copies: number) => `[[hooks]]\nevent = "PreToolUse"\ncommand = "${command}"\n`.repeat(copies);
  const sharedFile = path.join(homes.agents!, "hooks.json");
  const sharedJson = path.join(homes.agents!, "hooks", "extra.json");
  const sharedScript = path.join(homes.agents!, "hooks", "extra.sh");
  const layouts = [
    { native: path.join(homes.claude, "settings.json"), readers: ["claude"], text: json },
    { native: path.join(homes.claude, "settings.json"), readers: ["claude", "grok"], text: json },
    { native: path.join(homes.codex, "hooks.json"), readers: ["codex"], text: json },
    { native: path.join(homes.grok, "hooks", "native.json"), readers: ["grok"], text: json },
    { native: path.join(homes.cursor!, "hooks.json"), readers: ["cursor"], text: flat },
    { native: path.join(homes.copilot!, "hooks", "native.json"), readers: ["copilot"], text: flat },
    { native: path.join(homes.kimiCode!, "config.toml"), readers: ["kimi"], text: toml },
    { native: path.join(homes.opencode!, "plugins", "guard.ts"), readers: ["opencode"], text: null },
  ];
  const place = (file: string, text: string | null) => {
    if (text === null) fs.rmSync(file, { force: true });
    else write(file, text);
  };
  let checked = 0;
  for (const { native, readers, text } of layouts) {
    write(path.join(homes.grok, "config.toml"), `[compat.claude]\nhooks = ${readers.length > 1}\n[compat.cursor]\nhooks = false\n`);
    for (const nativeCopies of [0, 1, 2]) {
      // OpenCode's plugin code is visible, but the duplicate check cannot count its runtime handlers statically.
      const secondPlugin = path.join(path.dirname(native), "other.ts");
      const plugin = 'export default () => ({ "tool.execute.before": async () => {} });\n';
      place(native, nativeCopies ? text?.(nativeCopies) ?? plugin : null);
      if (!text) place(secondPlugin, nativeCopies === 2 ? plugin.replace("tool.execute.before", "tool.execute.after") : null);
      const files = Array.from({ length: nativeCopies }, (_, index) => !text && index === 1 ? secondPlugin : native);
      const duplicates = nativeCopies === 2 && text ? readers : [];
      for (const inFile of [0, 1, 2]) for (const inDirectory of [0, 1, 2]) for (const script of [false, true]) {
        const label = `${readers.join("+")}: ${nativeCopies} native, ${inFile} in shared file, ${inDirectory} in shared directory, standalone script ${script}`;
        place(sharedFile, inFile ? json(inFile) : null);
        place(sharedJson, inDirectory ? json(inDirectory) : null);
        place(sharedScript, script ? "#!/bin/sh\necho same-check\n" : null);
        const rows = list("installed");
        assert.deepEqual(rows.map(({ sourceFile, harnesses }) => [sourceFile, harnesses]).sort(), files.map((file) => [file, readers]).sort(), label);
        for (const { duplicateStatus } of rows) {
          assert.equal(duplicateStatus.status, duplicates.length ? "active-duplicate" : "unique", label);
          assert.deepEqual(duplicateStatus.harnesses ?? [], duplicates, label);
        }
        const reported = panel["packdeck.dedupe"]({}).activeDuplicates.map(({ harness }) => harness).sort();
        assert.deepEqual(reported, duplicates, label);
        checked++;
      }
      if (!text) place(secondPlugin, null);
    }
    place(native, null);
  }
  assert.equal(checked, 432);
});

// Intent: README.md, Agents and folders: a profile's plugin leaves out a hook the agent already loads, since a hook that
// runs twice is better than one that never runs. A pack's PreToolUse hook was left out beside a pre_tool_use hook, which
// Codex ignores, so neither ran.
// Rule: the Codex plugin leaves out an approved pack hook, and the Hooks list marks it, exactly when Codex takes the name
// its settings give the same hook.
test("bounded check: the Codex plugin leaves out a pack's hook exactly when Codex takes the name its settings give the hook (92 names)", (t) => {
  const items = codexSpellings.filter(({ event }) => codexSupported.has(event));
  assert.equal(items.length, 92);
  const { homes, plugin, add, allowAll, profileOn, list } = open(t);
  write(path.join(homes.codex, "hooks.json"), declared(items.map(({ spelling, command }) => ({ event: spelling, command }))));
  add("guard", items.map(({ event, command }) => ({ event, command })));
  allowAll();
  profileOn();
  const inPlugin = fs.readFileSync(path.join(plugin, "hooks", "codex-hooks.json"), "utf8"), packs = list("library");
  // A pack's hook is listed and written with the full path of its program.
  for (const { event, spelling, word } of items) {
    const { status, harnesses } = packs.find(({ command }) => command!.endsWith(` ${word}`))!.duplicateStatus;
    assert.deepEqual([inPlugin.includes(` ${word}`), status, harnesses], spelling === event ? [false, "inactive-duplicate", ["codex"]] : [true, "unique", undefined], JSON.stringify(spelling));
  }
});

// Intent: a flat hook entry written straight under an event in Codex's hooks.json (without a surrounding { hooks: [...] }
// group) is ignored by Codex 0.180.0 (app-server hooks/list lists 0 hooks for it on all 14 events, and only the grouped
// entry when mixed with a grouped entry). Packdeck counted flat entries as active duplicates and left approved pack hooks
// out of the Codex plugin beside them.
// Rule: Packdeck counts two hooks in Codex's hooks.json as running twice in Codex exactly when both stand inside groups
// with their own hooks list on an event name Codex takes as written. Other agents keep their flat-entry marks.
test("bounded check: dedupe and the Hooks list count two hooks in Codex's hooks.json as running twice only when both stand inside groups on a Codex event, and other agents keep flat marks (14 events, 7 layouts, 3 edge shapes, 2 other-agent files)", (t) => {
  const { homes, panel, list } = open(t);
  const events = [...codexSupported];
  assert.equal(events.length, 14);
  const codex = path.join(homes.codex, "hooks.json");
  const claude = path.join(homes.claude, "settings.json");
  const shared = path.join(homes.agents, "hooks.json");
  const flat = (command: string, extra: Record<string, unknown> = {}) => ({ type: "command", command, ...extra });
  const grouped = (command: string, matcher?: string) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command }] });

  const layouts: Array<{ name: string; entries: (command: string) => unknown[]; twice: boolean }> = [
    { name: "two flat", entries: (cmd) => [flat(cmd), flat(cmd)], twice: false },
    { name: "two flat with matcher", entries: (cmd) => [flat(cmd, { matcher: "Bash" }), flat(cmd, { matcher: "Bash" })], twice: false },
    { name: "two flat without type", entries: (cmd) => [{ command: cmd }, { command: cmd }], twice: false },
    { name: "flat then grouped", entries: (cmd) => [flat(cmd), grouped(cmd)], twice: false },
    { name: "grouped then flat", entries: (cmd) => [grouped(cmd), flat(cmd)], twice: false },
    { name: "two grouped plus flat", entries: (cmd) => [grouped(cmd), flat(cmd), grouped(cmd)], twice: true },
    { name: "two grouped", entries: (cmd) => [grouped(cmd), grouped(cmd)], twice: true },
  ];

  let checked = 0;
  for (const layout of layouts) {
    const hooksObj = Object.fromEntries(events.map((event, idx) => [event, layout.entries(`echo flat-${idx}.`)]));
    write(codex, JSON.stringify({ hooks: hooksObj }));
    const dedupeDups = panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook");
    assert.deepEqual(
      dedupeDups.map(({ harness, name }) => `${harness}:${name.slice(name.indexOf("echo "))}`).sort(),
      layout.twice ? events.map((_, idx) => `codex:echo flat-${idx}.`).sort() : [],
      `dedupe: ${layout.name}`,
    );
    const rows = list("installed");
    for (const [idx, event] of events.entries()) {
      const cmd = `echo flat-${idx}.`;
      const mine = rows.filter((row) => row.rawEvent === event && row.command === cmd);
      const flatRows = mine.filter((row) => row.flatEntry);
      const groupedRows = mine.filter((row) => !row.flatEntry);
      for (const row of flatRows) {
        assert.deepEqual([row.duplicateStatus.status, row.duplicateStatus.harnesses], ["unique", undefined], `flat row: ${layout.name} ${event}`);
      }
      for (const row of groupedRows) {
        if (!layout.twice) {
          assert.deepEqual([row.duplicateStatus.status, row.duplicateStatus.harnesses], ["unique", undefined], `grouped row: ${layout.name} ${event}`);
        } else {
          assert.deepEqual([row.duplicateStatus.status, row.duplicateStatus.harnesses], ["active-duplicate", ["codex"]], `grouped row: ${layout.name} ${event}`);
          for (const flatRow of flatRows) {
            assert.ok(!row.duplicateStatus.hookIds?.includes(flatRow.id), `grouped hookIds must exclude flat row: ${layout.name} ${event}`);
          }
        }
      }
      checked++;
    }
  }
  assert.equal(checked, 14 * 7);

  // Codex 0.180.0 ignores a command beside a hooks array, and refuses the whole file when hooks is null, loading nothing from it.
  write(codex, JSON.stringify({
    hooks: {
      PreToolUse: [
        { command: "echo empty-arr", hooks: [] },
        { command: "echo empty-arr", hooks: [] },
        { command: "echo extra-group", hooks: [{ type: "command", command: "echo inner-only" }] },
        { command: "echo extra-group", hooks: [{ type: "command", command: "echo inner-only" }] },
      ],
    },
  }));
  const edgeDups = panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook");
  assert.deepEqual(edgeDups.map(({ harness, name }) => `${harness}:${name.slice(name.indexOf("echo "))}`), ["codex:echo inner-only"]);
  const edgeRows = list("installed");
  assert.deepEqual(
    edgeRows.filter(({ duplicateStatus }) => duplicateStatus.status !== "unique").map(({ command, duplicateStatus: { harnesses } }) => `${command}:${harnesses}`),
    ["echo inner-only:codex", "echo inner-only:codex"],
  );

  // Kept in a file of its own with no groups: Codex refuses any hooks.json containing hooks: null as a whole.
  write(codex, JSON.stringify({
    hooks: {
      PreToolUse: [
        { command: "echo null-hooks", hooks: null },
        { command: "echo null-hooks", hooks: null },
      ],
    },
  }));
  assert.deepEqual(panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook"), [], "dedupe: hooks: null file alone");
  assert.deepEqual(list("installed").map(({ duplicateStatus: { status } }) => status), ["unique", "unique"], "Hooks list: hooks: null file alone");
  fs.rmSync(codex);

  write(claude, JSON.stringify({ hooks: { PreToolUse: [flat("echo claude-flat"), flat("echo claude-flat")] } }));
  assert.deepEqual(
    panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook").map(({ harness }) => harness).sort(),
    ["claude", "grok"],
    "Claude Code and Grok Build keep flat marks in ~/.claude/settings.json",
  );
  assert.deepEqual(
    list("installed").map(({ duplicateStatus: { status, harnesses } }) => [status, harnesses]),
    [["active-duplicate", ["claude", "grok"]], ["active-duplicate", ["claude", "grok"]]],
    "Hooks list keeps flat marks for Claude Code and Grok Build",
  );
  fs.rmSync(claude);

  write(shared, JSON.stringify({ hooks: { PreToolUse: [flat("echo shared-flat"), flat("echo shared-flat")] } }));
  assert.deepEqual(list("installed"), [], "~/.agents/hooks.json flat entries are not listed");
  assert.deepEqual(panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook"), [], "dedupe ignores ~/.agents/hooks.json flat entries");
});

// Intent: an approved pack hook beside a flat entry in Codex's hooks.json must still reach the generated Codex plugin
// (neither omitted nor put on standby), and neither hook should be marked as a duplicate for Codex.
// Rule: a profile's Codex plugin leaves out an approved pack hook (and the Hooks list marks it for Codex) exactly when
// Codex's hooks.json holds the same hook inside a group with its own hooks list on a Codex event.
test("bounded check: the Codex plugin leaves out a pack's hook only when Codex's hooks.json holds it inside a group, and keeps it plainly beside a flat entry (14 events, 5 shapes plus separate null-hooks file, after-switch, direct script, and Claude Code control)", (t) => {
  const events = [...codexSupported];
  assert.equal(events.length, 14);
  const shapes: Array<{ name: string; matcher?: string; entries: (command: string) => unknown[]; omitted: boolean }> = [
    { name: "flat", entries: (command) => [{ type: "command", command }], omitted: false },
    { name: "flat with matcher", matcher: "Bash", entries: (command) => [{ matcher: "Bash", type: "command", command }], omitted: false },
    { name: "flat without type", entries: (command) => [{ command }], omitted: false },
    { name: "grouped", entries: (command) => [{ hooks: [{ type: "command", command }] }], omitted: true },
    { name: "flat plus grouped", entries: (command) => [{ type: "command", command }, { hooks: [{ type: "command", command }] }], omitted: true },
  ];

  const { homes, plugin, add, allowAll, profileOn, list, reported } = open(t);
  const items = events.flatMap((event, ei) => shapes.map((shape, si) => ({
    event,
    shape,
    word: `shape-${ei}-${si}.`,
    command: `echo shape-${ei}-${si}.`,
  })));
  assert.equal(items.length, 14 * 5);

  const codexHooksObj: Record<string, unknown[]> = {};
  for (const { event, shape, command } of items) {
    (codexHooksObj[event] ??= []).push(...shape.entries(command));
  }
  write(path.join(homes.codex, "hooks.json"), JSON.stringify({ hooks: codexHooksObj }));
  add("guard", items.map(({ event, shape, command }) => ({ event, ...(shape.matcher ? { matcher: shape.matcher } : {}), command })));
  allowAll();
  profileOn();

  const inCodexPlugin = fs.readFileSync(path.join(plugin, "hooks", "codex-hooks.json"), "utf8");
  const packs = list("library");
  const installed = list("installed");
  for (const { event, shape, word, command } of items) {
    const packHook = packs.find((row) => row.command!.endsWith(` ${word}`))!;
    const matchingInstalled = installed.filter((row) => row.rawEvent === event && row.command === command);
    const flatIds = matchingInstalled.filter((row) => row.flatEntry).map((row) => row.id);
    const groupedIds = matchingInstalled.filter((row) => !row.flatEntry).map((row) => row.id);
    assert.deepEqual(
      [inCodexPlugin.includes(` ${word}`), packHook.duplicateStatus.status, packHook.duplicateStatus.harnesses],
      shape.omitted ? [false, "inactive-duplicate", ["codex"]] : [true, "unique", undefined],
      `${event} ${shape.name}`,
    );
    if (shape.omitted) {
      assert.deepEqual(packHook.duplicateStatus.hookIds, groupedIds, `hookIds must name only grouped settings hooks: ${event} ${shape.name}`);
      for (const id of flatIds) assert.ok(!packHook.duplicateStatus.hookIds?.includes(id), `hookIds must exclude flat hook: ${event} ${shape.name}`);
    }
    for (const row of matchingInstalled) {
      assert.deepEqual([row.duplicateStatus.status, row.duplicateStatus.harnesses], ["unique", undefined], `installed row: ${event} ${shape.name}`);
    }
  }
  assert.deepEqual(reported(), [], "no active duplicates when profile switched on beside flat and grouped Codex hooks");

  // Kept in a hooks.json of its own with no groups: Codex refuses any file containing hooks: null as a whole.
  const nullHome = open(t);
  write(path.join(nullHome.homes.codex, "hooks.json"), JSON.stringify({
    hooks: Object.fromEntries(events.map((event, idx) => [event, [{ type: "command", command: `echo null-${idx}.`, hooks: null }]])),
  }));
  nullHome.add("guard", events.map((event, idx) => ({ event, command: `echo null-${idx}.` })));
  nullHome.allowAll();
  nullHome.profileOn();
  const nullPlugin = fs.readFileSync(path.join(nullHome.plugin, "hooks", "codex-hooks.json"), "utf8");
  for (const [idx, event] of events.entries()) {
    assert.ok(nullPlugin.includes(` null-${idx}.`), `pack hook reaches codex-hooks.json beside hooks: null (${event})`);
  }
  assert.deepEqual(nullHome.reported(), [], "no active duplicates beside hooks: null file");
  assert.deepEqual(
    [...new Set([...nullHome.list("library"), ...nullHome.list("installed")].map((row) => row.duplicateStatus.status))],
    ["unique"],
    "Hooks list stays unique beside hooks: null file",
  );

  const afterHome = open(t);
  afterHome.add("guard", [{ event: "PreToolUse", command: "echo after-flat" }]);
  afterHome.allowAll();
  afterHome.profileOn();
  assert.equal(afterHome.held("codex", "after-flat"), 1);
  write(path.join(afterHome.homes.codex, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ type: "command", command: "echo after-flat" }] } }));
  assert.deepEqual(afterHome.reported(), [], "dedupe stays clean when flat entry is added after profile switch-on");
  assert.deepEqual(
    [...afterHome.list("library"), ...afterHome.list("installed")].map((row) => row.duplicateStatus.status),
    ["unique", "unique"],
    "Hooks list stays unique when flat entry is added after profile switch-on",
  );

  if (process.platform !== "win32") {
    const directHome = open(t);
    const script = "#!/usr/bin/env sh\nexit 0\n";
    const ownScript = path.join(directHome.home, "check.sh");
    write(ownScript, script);
    write(path.join(directHome.homes.codex, "hooks.json"), JSON.stringify({
      hooks: { PreToolUse: [{ type: "command", command: `"${ownScript}" --strict` }] },
    }));
    directHome.add("guard", [{ event: "PreToolUse", command: `"${ROOT}/check.sh" --strict` }], { "check.sh": script });
    directHome.allowAll();
    directHome.profileOn();
    const codexText = fs.readFileSync(path.join(directHome.plugin, "hooks", "codex-hooks.json"), "utf8");
    assert.ok(codexText.includes("check.sh"), "pack script hook reaches codex-hooks.json beside flat direct start");
    assert.ok(!codexText.includes("command -v"), "pack script hook runs plainly (not standby) beside flat direct start");
    assert.deepEqual(directHome.reported(), [], "no duplicate beside flat direct start");
    assert.deepEqual(
      [...directHome.list("library"), ...directHome.list("installed")].map((row) => row.duplicateStatus.status),
      ["unique", "unique"],
      "Hooks list stays unique beside flat direct start",
    );
  }

  const claudeHome = open(t);
  write(path.join(claudeHome.homes.claude, "settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ type: "command", command: "echo claude-ctrl" }] } }));
  claudeHome.add("guard", [{ event: "PreToolUse", command: "echo claude-ctrl" }]);
  claudeHome.allowAll();
  claudeHome.profileOn();
  assert.deepEqual([claudeHome.held("claude", "claude-ctrl"), claudeHome.held("codex", "claude-ctrl"), claudeHome.held("grok", "claude-ctrl")], [0, 1, 0], "flat entry in ~/.claude/settings.json still omits pack hook for Claude Code and Grok Build");
  assert.deepEqual(claudeHome.list("library")[0].duplicateStatus.harnesses, ["claude", "grok"]);
  assert.equal(claudeHome.list("library")[0].duplicateStatus.status, "inactive-duplicate");
});

// Intent: Codex 0.180.0 parses ~/.codex/hooks.json in one piece (load_hooks_json); any parse or schema error
// rejects the entire file and loads no hook from it, even beside valid grouped entries. Packdeck read each entry
// independently, so valid sibling groups in a refused file still triggered duplicate warnings and hid pack hooks.
// Rule: Packdeck counts hooks in Codex's hooks.json as loaded in Codex only when Codex 0.180.0 accepts the whole
// file; any whole-file refusal drops duplicate marks for every hook in that file while accepted Codex files,
// ~/.codex/hooks/*.json, and other agents keep their duplicate marks.
test("bounded check: dedupe and the Hooks list count hooks in Codex's hooks.json only when Codex accepts the whole file (14 events, 31 refused shapes, 12 accepted shapes, and other-file/agent controls)", (t) => {
  const { homes, panel, list } = open(t);
  const events = [...codexSupported];
  assert.equal(events.length, 14);
  const codex = path.join(homes.codex, "hooks.json");
  const codexExtra = path.join(homes.codex, "hooks", "extra.json");
  const claude = path.join(homes.claude, "settings.json");
  const group = (command: string, extra: Record<string, unknown> = {}) => ({ hooks: [{ type: "command", command, ...extra }] });
  const all14Pairs = () => Object.fromEntries(events.map((event, idx) => [event, [group(`echo ref-${idx}.`), group(`echo ref-${idx}.`)]]));
  const writeRaw = (file: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };

  const refusedCases: Array<{ name: string; content: string | Buffer }> = [
    { name: "top-level $schema", content: JSON.stringify({ $schema: "https://example.com/hooks.json", hooks: all14Pairs() }) },
    { name: "top-level non-string description", content: JSON.stringify({ description: 123, hooks: all14Pairs() }) },
    { name: "known event null", content: JSON.stringify({ hooks: { ...all14Pairs(), Stop: null } }) },
    { name: "known event object", content: JSON.stringify({ hooks: { ...all14Pairs(), SessionStart: {} } }) },
    { name: "group hooks null", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, { hooks: null }] } }) },
    { name: "group hooks object", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, { hooks: {} }] } }) },
    { name: "non-object group null", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, null] } }) },
    { name: "bad group tuple", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, [123, []]] } }) },
    { name: "non-string matcher", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, { matcher: 123, hooks: [] }] } }) },
    { name: "handler missing type", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, { hooks: [{ command: "echo nt" }] }] } }) },
    { name: "handler type http", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, { hooks: [{ type: "http", url: "https://example.com" }] }] } }) },
    { name: "handler type wrong case", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, { hooks: [{ type: "Command", command: "echo c" }] }] } }) },
    { name: "command handler missing command", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, { hooks: [{ type: "command" }] }] } }) },
    { name: "timeout string", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, group("echo t", { timeout: "10" })] } }) },
    { name: "timeout float literal", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, group("echo t", { timeout: "FLOAT" })] } }).replace('"FLOAT"', "1.0") },
    { name: "timeout exponent literal", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, group("echo t", { timeout: "EXP" })] } }).replace('"EXP"', "1e2") },
    { name: "timeout over u64", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, group("echo t", { timeout: "BIG" })] } }).replace('"BIG"', "18446744073709551616") },
    { name: "async null", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, group("echo a", { async: null })] } }) },
    { name: "includeWorkspaceRoots null", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, group("echo w", { includeWorkspaceRoots: null })] } }) },
    { name: "invalid onFailure string", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, group("echo f", { onFailure: "fail" })] } }) },
    { name: "both commandWindows aliases", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, group("echo w", { commandWindows: "a", command_windows: "b" })] } }) },
    { name: "mcp_tool null input value", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, { hooks: [{ type: "mcp_tool", server: "s", tool: "t", input: { k: null } }] }] } }) },
    { name: "mcp_tool input u64 over i64", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, { hooks: [{ type: "mcp_tool", server: "s", tool: "t", input: { n: "I64OVER" } }] }] } }).replace('"I64OVER"', "9223372036854775808") },
    { name: "duplicate known event key", content: `{"hooks":{"PreToolUse":[],"PreToolUse":${JSON.stringify(all14Pairs().PreToolUse)}}}` },
    { name: "escaped duplicate top key", content: `{"hooks":{},"\\u0068ooks":${JSON.stringify(all14Pairs())}}` },
    { name: "jsonc comment", content: `// note\n${JSON.stringify({ hooks: all14Pairs() })}` },
    { name: "trailing comma", content: `${JSON.stringify({ hooks: all14Pairs() }).slice(0, -2)},}}` },
    { name: "invalid UTF-8 byte", content: Buffer.concat([Buffer.from(`${JSON.stringify({ hooks: all14Pairs() }).slice(0, -2)},"Other":"`), Buffer.from([0xff]), Buffer.from('"}}')]) },
    { name: "unpaired surrogate in handler", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, group("SURR")] } }).replace('"SURR"', '"\\uD800"') },
    { name: "unpaired surrogate in unknown event key", content: JSON.stringify({ hooks: { ...all14Pairs(), BADKEY: 1 } }).replace('"BADKEY"', '"\\uD800"') },
    { name: "handler nesting depth 128", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, group("echo d", { extra: "DEEP" })] } }).replace('"DEEP"', `${"[".repeat(122)}true${"]".repeat(122)}`) },
  ];

  assert.equal(refusedCases.length, 31);
  for (const { name, content } of refusedCases) {
    writeRaw(codex, content);
    assert.deepEqual(
      panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook"),
      [],
      `dedupe must report 0 active duplicates for refused file: ${name}`,
    );
    const rows = list("installed");
    assert.ok(rows.length >= 2, `readable sibling groups remain listed: ${name}`);
    assert.deepEqual(
      rows.filter(({ duplicateStatus }) => duplicateStatus.status !== "unique"),
      [],
      `Hooks list must mark every row unique for refused file: ${name}`,
    );
  }

  // Per-event refusal check: a single invalid entry on each of Codex's 14 events rejects sibling pairs across the file.
  for (const event of events) {
    writeRaw(codex, JSON.stringify({ hooks: { ...all14Pairs(), [event]: [...all14Pairs()[event], { hooks: null }] } }));
    assert.deepEqual(panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook"), [], `dedupe per-event refusal: ${event}`);
    assert.deepEqual(list("installed").filter(({ duplicateStatus }) => duplicateStatus.status !== "unique"), [], `Hooks list per-event refusal: ${event}`);
  }

  const acceptedCases: Array<{ name: string; content: string }> = [
    { name: "plain grouped", content: JSON.stringify({ hooks: all14Pairs() }) },
    { name: "string description", content: JSON.stringify({ description: "Personal hooks", hooks: all14Pairs() }) },
    { name: "null description", content: JSON.stringify({ description: null, hooks: all14Pairs() }) },
    { name: "unknown events with arbitrary values", content: JSON.stringify({ hooks: { ...all14Pairs(), Notification: "ignored", pre_tool_use: [{ hooks: null }] } }) },
    { name: "unpaired surrogate inside unknown event value", content: JSON.stringify({ hooks: { ...all14Pairs(), Notification: "SURR" } }).replace('"SURR"', '"\\uD800"') },
    { name: "flat sibling entry", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, { type: "command", command: "echo flat" }] } }) },
    { name: "empty hooks array and empty tuple", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, { matcher: null, hooks: [] }, []] } }) },
    { name: "prompt and agent siblings", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, { hooks: [{ type: "prompt", prompt: 123 }, { type: "agent" }] }] } }) },
    { name: "valid mcp_tool sibling", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, { hooks: [{ type: "mcp_tool", server: "s", tool: "t", input: { a: 1, b: true, c: "I64MAX" }, timeout: 15, onFailure: "continue" }] }] } }).replace('"I64MAX"', "9223372036854775807") },
    { name: "mcp_tool input overflow float (serde_json arbitrary_precision)", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, { hooks: [{ type: "mcp_tool", server: "s", tool: "t", input: { n: "INF" } }] }] } }).replace('"INF"', "1e999") },
    { name: "valid command optional fields and unit-map onFailure", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, group("echo opt", { command_windows: "echo win", timeout: 10, additionalContextLimit: 500, async: false, includeWorkspaceRoots: true, statusMessage: "Checking", onFailure: { block: {} } })] } }) },
    { name: "handler nesting depth 127", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, group("echo d", { extra: "DEEP" })] } }).replace('"DEEP"', `${"[".repeat(121)}true${"]".repeat(121)}`) },
  ];

  assert.equal(acceptedCases.length, 12);
  for (const { name, content } of acceptedCases) {
    writeRaw(codex, content);
    const dedupeDups = panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook");
    assert.deepEqual(
      dedupeDups.map(({ harness, name: dupName }) => `${harness}:${dupName.slice(dupName.indexOf("echo "))}`).sort(),
      events.map((_, idx) => `codex:echo ref-${idx}.`).sort(),
      `dedupe must keep all 14 active duplicates for accepted file: ${name}`,
    );
    const dupRows = list("installed").filter(({ duplicateStatus }) => duplicateStatus.status === "active-duplicate" && duplicateStatus.harnesses?.includes("codex"));
    assert.equal(dupRows.length, 28, `Hooks list must mark all 28 grouped rows active-duplicate for accepted file: ${name}`);
  }

  // Controls: ~/.codex/hooks/extra.json and ~/.claude/settings.json keep their duplicate marks beside a refused ~/.codex/hooks.json.
  writeRaw(codex, JSON.stringify({ $schema: "https://example.com/hooks.json", hooks: { PreToolUse: [group("echo refused-codex"), group("echo refused-codex")] } }));
  writeRaw(codexExtra, JSON.stringify({ hooks: { PreToolUse: [group("echo extra-codex"), group("echo extra-codex")] } }));
  writeRaw(claude, JSON.stringify({
    $schema: "https://example.com/claude.json",
    env: { FOO: "bar" },
    hooks: { PreToolUse: [group("echo claude-ctrl"), group("echo claude-ctrl"), { hooks: null }, { hooks: [{ type: "http", url: "https://example.com" }] }] },
  }));
  const ctrlDedupe = panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook").map(({ harness }) => harness).sort();
  assert.deepEqual(ctrlDedupe, ["claude", "grok"], "dedupe keeps Claude Code and Grok Build marks while dropping refused ~/.codex/hooks.json");
  const ctrlRows = list("installed");
  assert.deepEqual(
    ctrlRows.filter(({ sourceFile }) => sourceFile === codex).map(({ duplicateStatus: { status } }) => status),
    ["unique", "unique"],
    "refused ~/.codex/hooks.json stays unique",
  );
  assert.deepEqual(
    ctrlRows.filter(({ sourceFile }) => sourceFile === codexExtra).map(({ duplicateStatus: { status, harnesses } }) => [status, harnesses]),
    [["active-duplicate", ["codex"]], ["active-duplicate", ["codex"]]],
    "~/.codex/hooks/extra.json keeps its duplicate marks",
  );
  assert.deepEqual(
    ctrlRows.filter(({ sourceFile, command }) => sourceFile === claude && command === "echo claude-ctrl").map(({ duplicateStatus: { status, harnesses } }) => [status, harnesses]),
    [["active-duplicate", ["claude", "grok"]], ["active-duplicate", ["claude", "grok"]]],
    "~/.claude/settings.json keeps Claude Code and Grok Build marks",
  );
});

// Intent: an approved pack hook beside a ~/.codex/hooks.json that Codex refuses as a whole must still reach the
// generated Codex plugin plainly (neither omitted nor placed on standby), and neither hook may be marked duplicate.
// Rule: a profile's Codex plugin leaves out an approved pack hook only when Codex accepts its hooks.json as a whole
// and that file holds the same hook in a group on a Codex event.
test("bounded check: an approved pack hook reaches the Codex plugin plainly beside any refused Codex hooks.json and is omitted beside an accepted one (14 events, 8 refused shapes, accepted control, after-switch, direct script, and Claude Code control)", (t) => {
  const events = [...codexSupported];
  assert.equal(events.length, 14);
  const group = (command: string, extra: Record<string, unknown> = {}) => ({ hooks: [{ type: "command", command, ...extra }] });
  const packItems = events.map((event, idx) => ({ event, word: `pk-${idx}.`, command: `echo pk-${idx}.` }));
  const all14 = Object.fromEntries(packItems.map(({ event, command }) => [event, [group(command)]]));

  const cases: Array<{ name: string; content: string | Buffer; keptInPlugin: boolean }> = [
    { name: "top-level $schema", content: JSON.stringify({ $schema: "https://example.com/hooks.json", hooks: all14 }), keptInPlugin: true },
    { name: "sibling group hooks null", content: JSON.stringify({ hooks: { ...all14, PreToolUse: [...all14.PreToolUse, { hooks: null }] } }), keptInPlugin: true },
    { name: "sibling known event null", content: JSON.stringify({ hooks: { ...all14, Stop: null } }), keptInPlugin: true },
    { name: "sibling http handler", content: JSON.stringify({ hooks: { ...all14, Stop: [...all14.Stop, { hooks: [{ type: "http", url: "https://example.com" }] }] } }), keptInPlugin: true },
    { name: "sibling bad timeout", content: JSON.stringify({ hooks: { ...all14, PreToolUse: [...all14.PreToolUse, group("echo bad", { timeout: "10" })] } }), keptInPlugin: true },
    { name: "duplicate known event key", content: `{"hooks":{"PreModelRequest":[],"PreModelRequest":${JSON.stringify(all14.PreModelRequest)},${Object.entries(all14).slice(1).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(",")}}}`, keptInPlugin: true },
    { name: "jsonc comment", content: `// comment\n${JSON.stringify({ hooks: all14 })}`, keptInPlugin: true },
    { name: "invalid UTF-8 byte", content: Buffer.concat([Buffer.from(`${JSON.stringify({ hooks: all14 }).slice(0, -2)},"Other":"`), Buffer.from([0xff]), Buffer.from('"}}')]), keptInPlugin: true },
    { name: "accepted valid control", content: JSON.stringify({ description: "valid", hooks: all14 }), keptInPlugin: false },
  ];

  for (const { name, content, keptInPlugin } of cases) {
    const box = open(t);
    fs.writeFileSync(path.join(box.homes.codex, "hooks.json"), content);
    box.add("guard", packItems.map(({ event, command }) => ({ event, command })));
    box.allowAll();
    box.profileOn();
    const codexFile = path.join(box.plugin, "hooks", "codex-hooks.json");
    const codexText = fs.existsSync(codexFile) ? fs.readFileSync(codexFile, "utf8") : "";
    const packs = box.list("library");
    const installed = box.list("installed");
    for (const { event, word } of packItems) {
      assert.equal(codexText.includes(` ${word}`), keptInPlugin, `codex-hooks.json (${name}, ${event})`);
      const packHook = packs.find((row) => row.command!.endsWith(` ${word}`))!;
      assert.deepEqual(
        [packHook.duplicateStatus.status, packHook.duplicateStatus.harnesses],
        keptInPlugin ? ["unique", undefined] : ["inactive-duplicate", ["codex"]],
        `library row (${name}, ${event})`,
      );
    }
    assert.deepEqual(
      installed.filter(({ duplicateStatus }) => duplicateStatus.status !== "unique"),
      [],
      `installed rows stay unique (${name})`,
    );
    assert.deepEqual(box.reported(), [], `dedupe stays clean (${name})`);
  }

  const afterBox = open(t);
  afterBox.add("guard", [{ event: "PreToolUse", command: "echo after-refused" }]);
  afterBox.allowAll();
  afterBox.profileOn();
  assert.equal(afterBox.held("codex", "after-refused"), 1);
  write(path.join(afterBox.homes.codex, "hooks.json"), JSON.stringify({
    $schema: "https://example.com/hooks.json",
    hooks: { PreToolUse: [group("echo after-refused")] },
  }));
  assert.deepEqual(afterBox.reported(), [], "dedupe stays clean when refused Codex hooks.json is added after switch-on");
  assert.deepEqual(
    [...afterBox.list("library"), ...afterBox.list("installed")].map((row) => row.duplicateStatus.status),
    ["unique", "unique"],
    "Hooks list stays unique when refused Codex hooks.json is added after switch-on",
  );

  if (process.platform !== "win32") {
    const directBox = open(t);
    const script = "#!/usr/bin/env sh\nexit 0\n";
    const ownScript = path.join(directBox.home, "check.sh");
    write(ownScript, script);
    write(path.join(directBox.homes.codex, "hooks.json"), JSON.stringify({
      $schema: "https://example.com/hooks.json",
      hooks: { PreToolUse: [group(`"${ownScript}" --strict`)] },
    }));
    directBox.add("guard", [{ event: "PreToolUse", command: `"${ROOT}/check.sh" --strict` }], { "check.sh": script });
    directBox.allowAll();
    directBox.profileOn();
    const codexText = fs.readFileSync(path.join(directBox.plugin, "hooks", "codex-hooks.json"), "utf8");
    assert.ok(codexText.includes("check.sh"), "pack script hook reaches codex-hooks.json beside refused direct start");
    assert.ok(!codexText.includes('p="${PATH}:'), "pack script hook runs plainly (not standby) beside refused direct start");
    assert.deepEqual(directBox.reported(), [], "no duplicate beside refused direct start");
    assert.deepEqual(
      [...directBox.list("library"), ...directBox.list("installed")].map((row) => row.duplicateStatus.status),
      ["unique", "unique"],
      "Hooks list stays unique beside refused direct start",
    );
  }

  const claudeCtrl = open(t);
  write(path.join(claudeCtrl.homes.claude, "settings.json"), JSON.stringify({
    $schema: "https://example.com/claude.json",
    env: { FOO: "bar" },
    hooks: { PreToolUse: [group("echo claude-ref-ctrl"), { hooks: null }] },
  }));
  claudeCtrl.add("guard", [{ event: "PreToolUse", command: "echo claude-ref-ctrl" }]);
  claudeCtrl.allowAll();
  claudeCtrl.profileOn();
  assert.deepEqual(
    [claudeCtrl.held("claude", "claude-ref-ctrl"), claudeCtrl.held("codex", "claude-ref-ctrl"), claudeCtrl.held("grok", "claude-ref-ctrl")],
    [0, 1, 0],
    "extra top-level keys and hooks: null in ~/.claude/settings.json still omit pack hook for Claude Code and Grok Build",
  );
  assert.deepEqual(claudeCtrl.list("library")[0].duplicateStatus.harnesses, ["claude", "grok"]);
  assert.equal(claudeCtrl.list("library")[0].duplicateStatus.status, "inactive-duplicate");
});

// Intent: packdeck dedupe and a profile switch must not say Codex already loads a hook on an event it lacks.
// Even with a matching settings entry, the switch must give the same missing-event reason.
test("bounded check: Codex profile omissions and switch reasons follow the pack's exact event with and without matching settings", (t) => {
  const { homes, plugin, panel, add, allowAll, list } = open(t);
  // The same command on two spellings compares equal after normalization. Put the unsupported one first for
  // PreToolUse and last for PostToolUse: neither may cover the other or hide the missing-event notice.
  const events = ["Pretooluse", ...codexSupported, "Posttooluse", "Notification", "PostToolUseFailure"];
  const hooks = events.map((event) => ({ event, command: "echo audit" }));
  add("guard", hooks);
  allowAll();
  const eventById = new Map(list("library").map((hook) => [hook.id, hook.rawEvent]));
  panel["packdeck.profile.create"]({ name: "Work" });
  panel["packdeck.profile.add"]({ name: "Work", pack: "guard" });
  const settings = hooks.filter(({ event }) => event !== "Pretooluse" && event !== "Posttooluse");
  for (const codex of [true, false]) for (const claude of [false, true]) {
    const where = `Codex settings: ${codex}, Claude Code settings: ${claude}`;
    write(path.join(homes.codex, "hooks.json"), declared(codex ? settings : []));
    write(path.join(homes.claude, "settings.local.json"), declared(claude ? [{ event: "Notification", command: "echo audit" }] : []));
    const { effects } = panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
    const { omissions } = panel["packdeck.dedupe"]({});
    const omitted = omissions.filter((item) => item.harness === "codex").map((item) => eventById.get(item.partId!));
    assert.deepEqual(omitted.sort(), codex ? [...codexSupported].sort() : [], where);
    const notification = omissions.filter((item) => eventById.get(item.partId!) === "Notification");
    assert.deepEqual(notification.map((item) => item.harness).sort(), claude ? ["claude", "grok"] : [], where);
    for (const event of events.filter((name) => !codexSupported.has(name))) {
      assert.ok(effects.some((line) => line.endsWith(`Codex has no ${event} event`)), `${event}: ${where}`);
    }
    assert.equal(effects.filter((line) => line.includes("for codex (codex already")).length, codex ? codexSupported.size : 0, where);
    const written = JSON.parse(fs.readFileSync(path.join(plugin, "hooks", "codex-hooks.json"), "utf8"));
    assert.deepEqual(Object.keys(written.hooks).sort(), codex ? [] : [...codexSupported].sort(), where);
    panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
  }
});

test("bounded check: an unusable PreToolUse spelling does not displace the approved hook in a profile's plugins, in either order", async (t) => {
  for (const spelling of ["Pretooluse", "pre_tool_use"]) for (const events of [[spelling, "PreToolUse"], ["PreToolUse", spelling]]) {
    await t.test(events.join(" then "), (t) => {
      const { homes, panel, plugin, add, list } = open(t);
      const command = "echo audit";
      add("guard", [
        ...events.map((event) => ({ event, matcher: "Bash", command })),
        { matcher: "Read", command },
        { matcher: "Read", command },
      ]);
      for (const hook of list("library")) {
        const approve = () => panel["packdeck.part.allow"]({ id: hook.id, hash: hook.approvalHash! });
        if (hook.rawEvent === "pre_tool_use") assert.throws(approve, /not a plain event name/);
        else approve();
      }
      panel["packdeck.profile.create"]({ name: "Work" });
      panel["packdeck.profile.add"]({ name: "Work", pack: "guard" });
      const { effects } = panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
      const library = list("library");
      const bashHooks = library.filter(({ matcher }) => matcher === "Bash");
      assert.equal(bashHooks.length, 2);
      for (const hook of bashHooks) assert.deepEqual(hook.duplicateStatus, { status: "unique" }, hook.rawEvent);
      const parts = new Map(library.map((hook) => [hook.id, [hook.rawEvent, hook.matcher]]));
      const { omissions, activeDuplicates } = panel["packdeck.dedupe"]({});
      const files = {
        claude: path.join(plugin, "hooks", "hooks.json"),
        grok: path.join(homes.grok, "plugins", "pd-work", "hooks", "hooks.json"),
        codex: path.join(plugin, "hooks", "codex-hooks.json"),
      };
      for (const [agent, file] of Object.entries(files)) {
        const { hooks } = JSON.parse(fs.readFileSync(file, "utf8"));
        assert.deepEqual(Object.keys(hooks), ["PreToolUse"], agent);
        assert.deepEqual(hooks.PreToolUse.map((group: { matcher: string; hooks: unknown[] }) => [group.matcher, group.hooks.length]), [["Bash", 1], ["Read", 1]], agent);
        assert.deepEqual(omissions.filter((item) => item.harness === agent).map((item) => parts.get(item.partId!)), [["PreToolUse", "Read"]], agent);
        assert.equal(activeDuplicates.some((item) => item.harness === agent && item.kind === "hook"), false, agent);
        assert.equal(effects.filter((line) => line.includes(`for ${agent} (${agent} already receives identical hook`)).length, 1, agent);
      }
      for (const name of ["Claude Code", "Grok Build terminal"]) {
        const notice = `${name}: left out the hook on Pretooluse matching Bash from guard; event names are case-sensitive; use PreToolUse`;
        assert.equal(effects.filter((effect) => effect === notice).length, spelling === "Pretooluse" ? 1 : 0, name);
      }
    });
  }
});

// Intent (docs/plugin-parts.md and README.md): for every documented Claude Code or Grok Build hook event, a pack hook
// on a spelling that agent ignores must never displace or mark as duplicate a matching approved hook on an accepted
// spelling in either order, while documented aliases stay accepted and unknown events remain untouched.
test("bounded check: wrong-case spellings of all documented Claude Code and Grok Build events never displace accepted hooks, while documented aliases and unknown events stay intact", async (t) => {
  // Independent event tables from https://code.claude.com/docs/en/hooks (35 events) and
  // xai-org/grok-build xai-grok-hooks/src/event.rs (16 PascalCase names including SubagentEnd).
  const claudeDocumented = new Set([
    "SessionStart", "Setup", "UserPromptSubmit", "UserPromptExpansion", "PreSkillShellCommand",
    "PreToolUse", "PermissionRequest", "PermissionDenied", "PostToolUse", "PostToolUseFailure",
    "PostToolBatch", "Notification", "MessageDisplay", "SubagentStart", "SubagentStop",
    "TaskCreated", "TaskCompleted", "Stop", "StopFailure", "Interrupt", "TeammateIdle",
    "InstructionsLoaded", "ConfigChange", "CwdChanged", "DirectoryAdded", "FileChanged",
    "WorktreeCreate", "WorktreeRemove", "PreCompact", "PostCompact", "PreModelSwitch",
    "PostModelSwitch", "Elicitation", "ElicitationResult", "SessionEnd",
  ]);
  const grokDocumented = new Set([
    "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
    "PermissionDenied", "Stop", "StopFailure", "StopCancelled", "Notification",
    "SubagentStart", "SubagentStop", "SubagentEnd", "PreCompact", "PostCompact", "SessionEnd",
  ]);
  const allDocumented = [...new Set([...claudeDocumented, ...grokDocumented])];
  const wrongCaseOf = (event: string) =>
    /[A-Z]/.test(event.slice(1)) ? event[0] + event.slice(1).toLowerCase() : event.toUpperCase();
  const unknownEvents = ["CustomEvent", "BeforeTool", "AfterTool", "PreInvocation", "PostInvocation"];

  for (const order of ["wrong-first", "exact-first"] as const) {
    await t.test(`all 35 Claude Code and 16 Grok Build events (${order})`, (t) => {
      const { homes, panel, plugin, add, allowAll, list } = open(t);
      const declaredHooks: Hook[] = [];
      for (const event of allDocumented) {
        const wrong = wrongCaseOf(event);
        const command = `echo evt-${event}`;
        const pair = order === "wrong-first" ? [wrong, event] : [event, wrong];
        for (const name of pair) declaredHooks.push({ event: name, command });
      }
      declaredHooks.push(
        { event: "PostToolUse", matcher: "Read", command: "echo control-dup" },
        { event: "PostToolUse", matcher: "Read", command: "echo control-dup" },
      );
      for (const event of unknownEvents) declaredHooks.push({ event, command: `echo unk-${event}` });
      add("guard", declaredHooks);
      allowAll();
      panel["packdeck.profile.create"]({ name: "Work" });
      panel["packdeck.profile.add"]({ name: "Work", pack: "guard" });
      const { effects } = panel["packdeck.profile.switch"]({ name: "Work", enabled: true });

      const claudeWritten = JSON.parse(fs.readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8")).hooks as Record<string, unknown[]>;
      const grokWritten = JSON.parse(fs.readFileSync(path.join(homes.grok, "plugins", "pd-work", "hooks", "hooks.json"), "utf8")).hooks as Record<string, unknown[]>;
      const library = list("library");
      const { omissions, activeDuplicates } = panel["packdeck.dedupe"]({});
      assert.equal(activeDuplicates.some((item) => item.kind === "hook"), false, "zero active hook duplicates");
      assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), [], "activeCopies clean");

      for (const event of allDocumented) {
        const wrong = wrongCaseOf(event);
        const claudeHas = claudeDocumented.has(event);
        const grokHas = grokDocumented.has(event);
        const claudeNotice = `Claude Code: left out the hook on ${wrong} from guard; event names are case-sensitive; use ${event}`;
        const grokNotice = `Grok Build terminal: left out the hook on ${wrong} from guard; event names are case-sensitive; use ${event}`;
        assert.equal(effects.filter((line) => line === claudeNotice).length, claudeHas ? 1 : 0, `Claude notice for ${event}`);
        assert.equal(effects.filter((line) => line === grokNotice).length, grokHas ? 1 : 0, `Grok notice for ${event}`);
        if (claudeHas) {
          assert.ok(Object.hasOwn(claudeWritten, event), `Claude keeps ${event}`);
          assert.equal(Object.hasOwn(claudeWritten, wrong), false, `Claude drops ${wrong}`);
        } else {
          const winner = order === "wrong-first" ? wrong : event;
          assert.ok(Object.hasOwn(claudeWritten, winner), `Claude leaves unknown ${winner} alone`);
        }
        if (grokHas) {
          assert.ok(Object.hasOwn(grokWritten, event), `Grok keeps ${event}`);
          assert.equal(Object.hasOwn(grokWritten, wrong), false, `Grok drops ${wrong}`);
        } else {
          const winner = order === "wrong-first" ? wrong : event;
          assert.ok(Object.hasOwn(grokWritten, winner), `Grok leaves unknown ${winner} alone`);
        }
        const exactRow = library.find((row) => row.rawEvent === event && !row.matcher)!;
        const wrongRow = library.find((row) => row.rawEvent === wrong && !row.matcher)!;
        if (claudeHas) {
          assert.equal(exactRow.duplicateStatus.harnesses?.includes("claude") ?? false, false, `exact ${event} not dup in claude`);
          assert.equal(wrongRow.duplicateStatus.harnesses?.includes("claude") ?? false, false, `wrong ${wrong} not dup in claude`);
        }
        if (grokHas) {
          assert.equal(exactRow.duplicateStatus.harnesses?.includes("grok") ?? false, false, `exact ${event} not dup in grok`);
          assert.equal(wrongRow.duplicateStatus.harnesses?.includes("grok") ?? false, false, `wrong ${wrong} not dup in grok`);
        }
      }

      for (const event of unknownEvents) {
        assert.ok(Object.hasOwn(claudeWritten, event), `Claude keeps unknown ${event}`);
        assert.ok(Object.hasOwn(grokWritten, event), `Grok keeps unknown ${event}`);
        assert.equal(effects.some((line) => line.includes(`hook on ${event}`) && line.includes("case-sensitive")), false, `no case notice for ${event}`);
      }

      // Control genuine duplicate on PostToolUse matching Read is omitted once in Claude and Grok, while no documented
      // event's wrong-case spelling produces a false omission in either declaration order.
      const partEvent = new Map(library.map((row) => [row.id, `${row.rawEvent}:${row.matcher}`]));
      const expectedClaudeOmissions = [
        "PostToolUse:Read",
        ...allDocumented.filter((event) => !claudeDocumented.has(event)).map((event) => `${order === "wrong-first" ? event : wrongCaseOf(event)}:`),
      ].sort();
      const expectedGrokOmissions = [
        "PostToolUse:Read",
        ...allDocumented.filter((event) => !grokDocumented.has(event)).map((event) => `${order === "wrong-first" ? event : wrongCaseOf(event)}:`),
      ].sort();
      assert.deepEqual(
        omissions.filter((item) => item.harness === "claude").map((item) => partEvent.get(item.partId!)).sort(),
        expectedClaudeOmissions,
        "exact Claude omissions (no false documented-event omissions)",
      );
      assert.deepEqual(
        omissions.filter((item) => item.harness === "grok").map((item) => partEvent.get(item.partId!)).sort(),
        expectedGrokOmissions,
        "exact Grok omissions (no false documented-event omissions)",
      );

      // Loadout agrees with the per-agent documented event rules.
      const loadout = computeLoadout(homes, homes.packdeck);
      const claudeLoadout = loadout.agents.find((agent) => agent.harness === "claude")!.entries.filter((entry) => entry.kind === "hook");
      const grokLoadout = loadout.agents.find((agent) => agent.harness === "grok")!.entries.filter((entry) => entry.kind === "hook");
      assert.equal(claudeLoadout.some((entry) => entry.event === "Posttooluse"), false, "Loadout excludes Posttooluse for claude");
      assert.equal(claudeLoadout.some((entry) => entry.event === "Permissionrequest"), false, "Loadout excludes Permissionrequest for claude");
      assert.equal(claudeLoadout.some((entry) => entry.event === "PostToolUse"), true, "Loadout keeps PostToolUse for claude");
      assert.equal(grokLoadout.some((entry) => entry.event === "Posttooluse"), false, "Loadout excludes Posttooluse for grok");
      assert.equal(grokLoadout.some((entry) => entry.event === "Stopcancelled"), false, "Loadout excludes Stopcancelled for grok");
      assert.equal(grokLoadout.some((entry) => entry.event === "Subagentend"), false, "Loadout excludes Subagentend for grok");
      assert.equal(grokLoadout.some((entry) => entry.event === "SubagentEnd"), true, "Loadout keeps SubagentEnd alias for grok");
      assert.equal(grokLoadout.some((entry) => entry.event === "StopCancelled"), true, "Loadout keeps StopCancelled for grok");
    });
  }

  await t.test("Grok settings alias preservation, approval refusals, and skill front-matter hooks", (t) => {
    const { homes, panel, plugin, add, list } = open(t);
    const grokSettings: Record<string, unknown[]> = {
      post_tool_use: [{ matcher: "Edit", hooks: [{ type: "command", command: "echo settings-post" }] }],
      subagent_end: [{ hooks: [{ type: "command", command: "echo settings-subend" }] }],
      stop_cancelled: [{ hooks: [{ type: "command", command: "echo settings-stopcancel" }] }],
    };
    write(path.join(homes.grok, "hooks", "own.json"), JSON.stringify({ hooks: grokSettings }, null, 2));
    write(path.join(homes.claude, "settings.json"), declared([{ event: "PostToolUse", matcher: "Bash", command: "echo skill-post" }]));

    const refusedEvents = ["post_tool_use", "postToolUse", "stop_cancelled", "subagent_end", "subagentEnd", "beforeSubmitPrompt", "afterShellExecution"];
    add("guard", [
      { event: "PostToolUse", matcher: "Edit", command: "echo settings-post" },
      { event: "SubagentEnd", command: "echo settings-subend" },
      { event: "StopCancelled", command: "echo settings-stopcancel" },
      ...refusedEvents.map((event) => ({ event, command: `echo bad-${event}` })),
    ], {
      "skills/ship/SKILL.md": [
        "---",
        "name: ship",
        "description: Ships a release.",
        "hooks:",
        "  Posttooluse:",
        "    - matcher: Bash",
        "      hooks:",
        "        - type: command",
        "          command: echo skill-post",
        "  PostToolUse:",
        "    - matcher: Bash",
        "      hooks:",
        "        - type: command",
        "          command: echo skill-post",
        "---",
        "Ship it.",
        "",
      ].join("\n"),
    });

    for (const hook of list("library")) {
      const approve = () => panel["packdeck.part.allow"]({ id: hook.id, hash: hook.approvalHash! });
      if (refusedEvents.includes(hook.rawEvent ?? "")) assert.throws(approve, /not a plain event name/, hook.rawEvent);
      else approve();
    }
    panel["packdeck.profile.create"]({ name: "Work" });
    panel["packdeck.profile.add"]({ name: "Work", pack: "guard" });
    const { effects } = panel["packdeck.profile.switch"]({ name: "Work", enabled: true });

    const claudeWritten = JSON.parse(fs.readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8")).hooks as Record<string, unknown[]>;
    assert.deepEqual(Object.keys(claudeWritten).sort(), ["PostToolUse", "StopCancelled", "SubagentEnd"]);
    const grokHooksPath = path.join(homes.grok, "plugins", "pd-work", "hooks", "hooks.json");
    assert.equal(fs.existsSync(grokHooksPath), false, "Grok plugin omits hooks.json when every hook is covered by settings aliases");

    const library = list("library");
    for (const event of ["PostToolUse", "SubagentEnd", "StopCancelled"]) {
      const row = library.find((item) => item.rawEvent === event && !item.sourceFile.endsWith("SKILL.md"))!;
      assert.equal(row.duplicateStatus.status, "inactive-duplicate", `${event} omitted by preserved Grok settings alias`);
      assert.deepEqual(row.duplicateStatus.harnesses, ["grok"], `${event} omitted only in Grok`);
    }
    // Skill front-matter hooks: Claude skips Posttooluse and keeps PostToolUse.
    assert.ok(effects.includes("Claude Code: left out the hook on Posttooluse matching Bash in skills/ship/SKILL.md from guard; event names are case-sensitive; use PostToolUse"));
    const publishedSkill = fs.readFileSync(path.join(plugin, "skills", "ship", "SKILL.md"), "utf8");
    assert.match(publishedSkill, /"PostToolUse"/);
    assert.doesNotMatch(publishedSkill, /"Posttooluse"/);
    const skillWrong = library.find((row) => row.sourceFile.endsWith("SKILL.md") && row.rawEvent === "Posttooluse")!;
    const skillExact = library.find((row) => row.sourceFile.endsWith("SKILL.md") && row.rawEvent === "PostToolUse")!;
    assert.deepEqual(skillWrong.duplicateStatus, { status: "unique" }, "skill front-matter Posttooluse is not duplicate");
    assert.equal(skillExact.duplicateStatus.status, "active-duplicate", "skill front-matter PostToolUse still matches Claude settings");
    assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), [], "activeCopies clean");
  });

  await t.test("single-hook asymmetric plugins write hooks/hooks.json only for the agent that accepts the event", (t) => {
    for (const [event, claudeGets, grokGets] of [["Permissionrequest", false, true], ["Stopcancelled", true, false]] as const) {
      const { homes, panel, plugin, add, allowAll, list } = open(t);
      add("guard", [{ event, command: `echo solo-${event}` }]);
      allowAll();
      panel["packdeck.profile.create"]({ name: "Work" });
      panel["packdeck.profile.add"]({ name: "Work", pack: "guard" });
      panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
      const claudeFile = path.join(plugin, "hooks", "hooks.json");
      const grokFile = path.join(homes.grok, "plugins", "pd-work", "hooks", "hooks.json");
      assert.equal(fs.existsSync(claudeFile), claudeGets, `claude hooks.json for ${event}`);
      assert.equal(fs.existsSync(grokFile), grokGets, `grok hooks.json for ${event}`);
      assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), [], `activeCopies clean for ${event}`);
      assert.deepEqual(list("library")[0].duplicateStatus, { status: "unique" }, `unique in library for ${event}`);
    }
  });
});

test("packdeck dedupe --fix leaves a pack's hook out of the plugin whichever way the settings name its program or every tool, and nothing is listed after it", (t) => {
  for (const word of ["bare name", "full path", ...(process.platform === "win32" ? [] : ["linked folder", "~", "$HOME"])]) {
    const { root, home, bin, homes, panel, add, allowAll, profileOn, held, list, reported } = open(t);
    for (const folder of [root, home]) fs.symlinkSync(bin, path.join(folder, "linked"), "junction");
    const file = fs.readdirSync(bin).find((name) => path.parse(name).name === "echo")!;
    add("guard", [{ matcher: "Bash", command: "echo hi" }, { command: "echo every" }, { matcher: "*", command: "echo each" }]);
    allowAll();
    profileOn();
    const settings = path.join(homes.claude, "settings.json"), hooks = () => JSON.parse(fs.readFileSync(settings, "utf8")).hooks;
    const program = word === "bare name" ? "echo" : word === "~" ? `~/linked/${file}` : `"${path.join(word === "full path" ? bin : path.join(word === "$HOME" ? word : root, "linked"), file)}"`;
    settingsOf({ homes }, "claude")([{ matcher: "Bash", command: `${program} hi` }, { matcher: "*", command: `${program} every` }, { command: `${program} each` }]);
    const before = hooks(), marks = () => list("library").map(({ duplicateStatus }) => duplicateStatus.status);
    assert.deepEqual(marks(), Array(3).fill("active-duplicate"), word);
    assert.deepEqual([held("claude", "echo"), held("codex", "echo"), held("grok", "echo"), reported()], [3, 3, 3, ["claude", "claude", "claude", "grok", "grok", "grok"]], word);
    panel["packdeck.dedupe"]({ fix: true });
    assert.deepEqual([held("claude", "echo"), held("codex", "echo"), held("grok", "echo"), reported()], [0, 3, 0, []], `${word}, after --fix`);
    assert.deepEqual(marks(), Array(3).fill("inactive-duplicate"), `${word}, after --fix`);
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

test("dedupe reads only agents inside the installed plugin from Antigravity's preferred manifest", (t) => {
  const { root, homes, panel, add, profileOn } = open(t);
  add("team", [{ command: "echo guard" }]);
  profileOn();
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  const outside = path.join(homes.gemini, "plugins", "private.md");
  const inside = path.join(copy, "review", "reader.md");
  write(outside, "Private.\n");
  write(inside, "Review.\n");
  const agents = ["review/reader.md", "../private.md", outside];
  const link = path.join(copy, "linked.md");
  if (canLinkFiles(t, root)) {
    fs.symlinkSync(outside, link);
    agents.push("linked.md");
  }
  write(path.join(copy, ".antigravity-plugin", "plugin.json"), JSON.stringify({ name: "pd-work", agents }));
  const read = t.mock.method(fs, "readFileSync");
  const openFile = t.mock.method(fs, "openSync");
  for (const fix of [false, true]) {
    for (const spy of [read, openFile]) spy.mock.resetCalls();
    const report = panel["packdeck.dedupe"]({ fix });
    const files = [read, openFile].flatMap((spy) => spy.mock.calls.map(({ arguments: [file] }) => file));
    assert.ok(files.includes(fs.realpathSync(inside)), "an in-plugin entry is read");
    assert.ok(!files.includes(fs.realpathSync(outside)) && !files.includes(link), "no outside agent is read or hashed");
    assert.ok(report.warnings.some((w) => w.harness === "antigravity" && /outside.*plugin/i.test(w.message)));
  }
});

test("dedupe keeps both walks of Antigravity skills and the default agent search inside the plugin", (t) => {
  const { root, homes, panel, add, profileOn } = open(t);
  if (!canLinkFiles(t, root)) return t.skip("This account cannot make file links");
  add("team", [{ command: "echo guard" }]);
  profileOn();
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  const outside = path.join(root, "private");
  const link = (source: string, dest: string, dir = false) => {
    const at = path.join(copy, dest);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(source, at, dir ? "junction" : "file");
  };
  write(path.join(copy, "plugin.json"), JSON.stringify({ skills: [], agents: [] }));
  write(path.join(copy, ".antigravity-plugin", "plugin.json"), JSON.stringify({ skills: ["external", "skills"] }));
  for (const file of ["SKILL.md", "agent.md", "notes.txt"]) write(path.join(outside, file), "Private.\n");
  link(outside, "external", true);
  link(outside, "skills/external", true);
  link(path.join(outside, "SKILL.md"), "skills/hidden/SKILL.md");
  const known = path.join(copy, "text", "SKILL.md");
  write(known, "---\nname: known\n---\nKnown.\n");
  link(known, "skills/known/SKILL.md");
  write(path.join(copy, "skills/mixed/SKILL.md"), "Mixed.\n");
  link(path.join(outside, "notes.txt"), "skills/mixed/notes.txt");
  const agent = path.join(copy, "reviews", "reader.md");
  write(agent, "Review.\n");
  link(outside, "reviews/hidden", true);
  link(path.join(outside, "agent.md"), "reviews/direct.md");
  link(path.join(outside, "agent.md"), "reviews/nested/agent.md");
  if (process.platform !== "win32") {
    fs.mkdirSync(path.join(outside, "sub"));
    write(path.join(outside, "reader.md"), "Private.\n");
    link(path.join(outside, "sub"), "reviews/via", true);
    link("via/../reader.md", "reviews/alias.md");
  }
  const read = t.mock.method(fs, "readFileSync");
  const openFile = t.mock.method(fs, "openSync");
  const list = t.mock.method(fs, "readdirSync");
  for (const target of [outside, path.dirname(agent)]) {
    link(target, "agents", true);
    for (const fix of [false, true]) {
      for (const spy of [list, read, openFile]) spy.mock.resetCalls();
      const report = panel["packdeck.dedupe"]({ fix });
      const accessed = [list, read, openFile].flatMap((spy) => spy.mock.calls.flatMap(({ arguments: [file] }) =>
        typeof file === "string" && (file.startsWith(copy) || file.startsWith(outside)) && fs.existsSync(file) ? [fs.realpathSync.native(file)] : []));
      assert.deepEqual(accessed.filter((file) => file.startsWith(fs.realpathSync(outside))), [], "no outside tree listed or file opened");
      assert.ok(accessed.includes(fs.realpathSync(known)), "in-plugin skill link");
      assert.equal(accessed.includes(fs.realpathSync(agent)), target !== outside, "in-plugin agent folder link");
      assert.ok(report.warnings.some((w) => w.harness === "antigravity" && /outside.*plugin/i.test(w.message)));
    }
    fs.unlinkSync(path.join(copy, "agents"));
  }
});

test("dedupe warns about invalid agent paths without aborting after Apply", (t) => {
  const { homes, panel, add, profileOn } = open(t);
  add("team", [{ command: "echo guard" }]);
  profileOn();
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  write(path.join(copy, ".antigravity-plugin", "plugin.json"), JSON.stringify({ agents: ["bad\0path", "absent.md"] }));
  for (const fix of [false, true]) {
    const report = panel["packdeck.dedupe"]({ fix });
    assert.equal(report.clean, false);
    assert.ok(report.warnings.some((w) => w.path === copy && /invalid path/i.test(w.message)));
    assert.ok(!report.warnings.some((w) => w.path?.endsWith("absent.md")));
  }
});

for (const [owner, part] of [["current", "hooks.json"], ["former", "hooks.json"], ["current", "skill root"]]) test(`dedupe names broken ${part} links in a ${owner} Antigravity copy and opens an outside target only for a current copy's hooks.json`, (t) => {
  const { root, homes, plugin, panel, add, profileOn } = open(t);
  if (!canLinkFiles(t, root)) return t.skip("This account cannot make file links");
  add("team", [{ command: "echo guard" }]);
  profileOn();
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  const hooks = part === "hooks.json";
  const followed = hooks && owner === "current";
  if (owner === "former") {
    fs.cpSync(plugin, copy, { recursive: true });
    fs.rmSync(path.join(copy, "hooks.json"), { force: true });
    panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
    panel["packdeck.profile.rename"]({ name: "Work", nextName: "Daily" });
  }
  const link = path.join(copy, hooks ? part : "skills/declared");
  const outside = path.join(root, "outside");
  const inside = path.join(copy, "held", "target");
  write(path.join(copy, "plugin.json"), JSON.stringify({ name: "pd-work", skills: hooks ? [] : ["skills\\declared"] }));
  fs.mkdirSync(path.dirname(link), { recursive: true });
  for (const target of [inside, outside]) write(hooks ? target : path.join(target, "SKILL.md"), "{}\n");
  const scan = () => panel["packdeck.dedupe"]({});
  assert.equal(scan().clean, true, "an absent optional path is not an error");
  const read = t.mock.method(fs, "readFileSync");
  const openFile = t.mock.method(fs, "openSync");
  const list = t.mock.method(fs, "readdirSync");
  const pointTo = (target: string) => fs.symlinkSync(target, link, hooks ? "file" : "dir");
  const check = (code: string, reason: RegExp) => {
    const report = scan();
    assert.equal(report.zeroActiveDuplicates, true);
    assert.equal(report.clean, false);
    // A rejected skill root keeps the spelling of its manifest.
    const warning = report.warnings.find((item) => [link, path.resolve(copy, "skills\\declared")].includes(item.path!) && item.harness === "antigravity");
    assert.ok(warning, link);
    assert.equal(warning.code, code);
    assert.match(warning.message, reason);
  };
  for (const [target, code, reason] of [
    [outside, "unreadable-path", /outside/],
    [path.join(copy, "absent"), "broken-symlink", /broken symbolic link/],
    [link, "unreadable-path", /could not be read/],
  ] as const) {
    pointTo(target);
    if (target === outside && followed) assert.equal(scan().clean, true, "a sound outside target needs no warning");
    else check(code, reason);
    if (target === outside) {
      const touched = (hooks ? [read, openFile] : [list]).flatMap((spy) => spy.mock.calls.map(({ arguments: [file] }) => file));
      assert.equal(touched.some((file) => file === outside || file === link), followed, "outside target opened");
    }
    fs.unlinkSync(link);
  }
  pointTo(inside);
  if (!readsEverything && !passesThrough) closed([path.dirname(inside)], () => check("unreadable-path", /EACCES/));
  assert.equal(scan().clean, true, "the in-plugin target is readable again");
});

test("dedupe distinguishes absent agents from dangling links and loops in both plugin manifests", (t) => {
  const { root, homes, plugin, panel, add, profileOn } = open(t);
  if (!canLinkFiles(t, root)) return t.skip("This account cannot make file links");
  add("team", [{ command: "echo guard" }]);
  profileOn();
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  for (const [folder, manifest] of [[plugin, ".claude-plugin"], [copy, ".antigravity-plugin"]]) {
    write(path.join(folder, manifest, "plugin.json"), JSON.stringify({ agents: ["absent.md", "dangling.md", "loop.md"] }));
    fs.symlinkSync("absent.md", path.join(folder, "dangling.md"), "file");
    fs.symlinkSync("loop.md", path.join(folder, "loop.md"), "file");
  }
  const report = panel["packdeck.dedupe"]({});
  for (const folder of [plugin, copy]) {
    const warning = (file: string) => report.warnings.find((w) => w.path === path.join(folder, file));
    assert.equal(warning("absent.md"), undefined);
    assert.equal(warning("dangling.md")?.code, "broken-symlink");
    assert.equal(warning("loop.md")?.code, "unreadable-path");
  }
  assert.equal(report.clean, false);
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

test("packdeck dedupe --verify-grok pairs a plugin's hooks with a settings hook that names the installed program and with a hook file of the person's own that runs the same script, but no two of the person's own hooks that start different programs", (t) => {
  const { root, home, bin, homes, add, allowAll, profileOn } = open(t, "First $& O'Last");
  t.after(scopeHomeFolder(home));
  const script = "exit 0\n", mine = path.join(homes.grok, "hooks", "mine.json");
  add("guard", [{ matcher: "Bash", command: "echo ~/notes" }, { matcher: "Grep", command: `sh "${ROOT}/check.sh" ~/notes` }], { "check.sh": script });
  allowAll();
  profileOn();
  write(path.join(home, "my hooks", "check.sh"), script);
  fs.symlinkSync(bin, path.join(home, "linked"), "junction");
  const plugin = path.join(homes.grok, "plugins", "pd-work"), said = path.join(root, "inspect.json"), grok = path.join(root, process.platform === "win32" ? "grok.cmd" : "grok.sh");
  write(grok, inspectStandIn(said));
  const full = (file: string) => `'${home.replaceAll("\\", "/").replaceAll("'", "'\\''")}/${file}'`, short = (file: string) => `"$HOME/${file}"`;
  for (const [program, own] of [["echo", full], ...(process.platform === "win32" ? [] : [["~/linked/echo", short]])] as [string, typeof full][]) {
    write(mine, declared([{ matcher: "Grep", command: `sh ${own("my hooks/check.sh")} ${own("notes")}` }]));
    write(said, JSON.stringify({
      hooks: [
        { event: "pre_tool_use", matcher: "Bash", hookType: "command", target: `${program} ${own("notes")}`, source: { type: "user", path: homes.claude } },
        { event: "(plugin)", matcher: null, hookType: "file", target: path.join(plugin, "hooks", "hooks.json"), source: { type: "plugin", plugin_name: "pd-work" } },
        { event: "(file)", matcher: null, hookType: "file", target: mine, source: { type: "user", path: homes.grok } },
        // Two installed programs with the same bytes.
        ...["echo", "true"].map((name) => ({ event: "pre_tool_use", matcher: "Edit", hookType: "command", target: `"${installed(bin, name)}" hi`, source: { type: "user", path: homes.claude } })),
      ],
      plugins: [{ name: "pd-work", enabled: true, path: plugin }],
    }));
    const pairs = () => verifyGrokInspect(homes, { grokBin: grok }).duplicateHooks.map(({ matcher, sources }) => [matcher, sources]);
    const grep = ["Grep", ["plugin:pd-work", `file:${mine}`]];
    assert.deepEqual(pairs(), [["Bash", [`user:${homes.claude}`, "plugin:pd-work"]], grep], program);
    if (program.startsWith("~/")) {
      // A directory in Grok's report must inherit the same settings as a filename, but not affect Grok's own hooks.
      write(path.join(homes.claude, "settings.local.json"), JSON.stringify({ env: { HOME: path.join(home, "elsewhere") } }));
      assert.deepEqual(pairs(), [grep]);
    }
  }
});

// Intent of the three tests below, the user's answer to how this should work: a hook that the settings and a pack both start
// directly runs exactly once in every case, so the pack's copy runs only where env cannot find the program its first line
// names, and no copy that differs in any way is ever kept from running.
const DIRECT = { skip: process.platform === "win32" && "needs macOS or Linux, where the system reads a script's first line" };
// Packdeck leaves a path in double quotes that holds a $, as open's own home does, to the shell and has nothing stand by for it.
const SPACED = "First Last";
const pluginOf = ({ homes, plugin }: Pick<ReturnType<typeof open>, "homes" | "plugin">, agent: "claude" | "codex" | "grok", slug = "pd-work") => {
  const folder = path.join(agent === "grok" ? path.join(homes.grok, "plugins") : path.dirname(plugin), slug);
  const file = path.join(folder, "hooks", agent === "codex" ? "codex-hooks.json" : "hooks.json");
  const groups = JSON.parse(fs.readFileSync(file, "utf8")).hooks as Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
  return { folder, file, command: (matcher?: string, event = "PreToolUse") => groups[event].find((group) => group.matcher === matcher)!.hooks[0].command };
};

test("bounded check: a hook that an agent's settings and a pack both start directly runs exactly once, whichever program env finds for its first line, or none (3 agents, 12 searches, 11 hooks)", DIRECT, async (t) => {
  const opened = open(t, SPACED);
  const { root, home, homes, add, allowAll, profileOn } = opened;
  t.after(scopeHomeFolder(home));
  const at = (folder: string) => path.join(root, folder);
  // Names some shells take for something else: a function's name may hold no dash or dot, and test is a shell's own.
  const names = ["checker", "ts-node", "python3.12", "test"], full = path.join(at("other"), "checker");
  // Each program notes, in one write, the path it was started by, the script it was given and that script's arguments.
  for (const name of names) {
    for (const folder of ["bin", "other"]) write(path.join(at(folder), name), `#!/bin/sh\nline=$(printf '%s|' "$0" "$@")\nprintf '%s\\n' "$line" >> "$RUNS"\n`);
    write(path.join(at("locked"), name), "#!/bin/sh\n");
    fs.chmodSync(path.join(at("locked"), name), 0o644);
    fs.mkdirSync(path.join(at("folder"), name), { recursive: true });
  }
  const scripts = Object.fromEntries([...names, full].map((name, index) => [`check${index}`, `#!/usr/bin/env ${name}\n`]));
  for (const [file, text] of Object.entries(scripts)) write(path.join(homes.userHome!, file), text);
  const loose = ' --branch "release 1"', notes = " ~/notes";
  const given: Record<string, string[]> = { "": [], [loose]: ["--branch", "release 1"], [notes]: [path.join(home, "notes")] };
  const hooks = [
    ...[(file: string) => `"${file}"`, () => "~/check0", () => '"$HOME/check0"'].flatMap((spell) => ["", loose].map((words) => ({ name: names[0], file: "check0", spell, words }))),
    { name: names[0], file: "check0", spell: () => "~/check0", words: notes },
    ...[...names.slice(1), full].map((name, index) => ({ name, file: `check${index + 1}`, spell: (file: string) => `"${file}"`, words: loose })),
  ].map((hook) => ({ ...hook, own: path.join(homes.userHome!, hook.file) }));
  add("guard", hooks.map(({ file, words }, index) => ({ matcher: `Tool${index}`, command: `"${ROOT}/${file}"${words}` })), scripts);
  allowAll();
  for (const file of [path.join(homes.claude, "settings.json"), path.join(homes.codex, "hooks.json")]) write(file, declared(hooks.map(({ spell, own, words }, index) => ({ matcher: `Tool${index}`, command: `${spell(own)}${words}` }))));
  profileOn();
  // The hook runs in a folder that holds a folder of each name unless a search says otherwise.
  const searches: Record<string, { search: string[]; from?: string; shellFunction?: true; copy: "settings" | "pack"; program: string }> = {
    "the program Packdeck found": { search: [at("bin")], copy: "settings", program: "bin" },
    "another program of that name": { search: [at("other")], copy: "settings", program: "other" },
    "no program": { search: [], copy: "pack", program: "bin" },
    "a file that cannot run": { search: [at("locked")], copy: "pack", program: "bin" },
    "a file that cannot run before a program": { search: [at("locked"), at("other")], copy: "settings", program: "other" },
    "a folder": { search: [at("folder")], copy: "pack", program: "bin" },
    "a folder before a program": { search: [at("folder"), at("other")], copy: "settings", program: "other" },
    "an empty entry, for a folder with a program": { search: [""], from: "other", copy: "settings", program: "other" },
    "an empty entry, for a folder with a folder of that name": { search: [""], copy: "pack", program: "bin" },
    "a relative entry": { search: ["../other"], copy: "settings", program: "other" },
    "a shell function alone": { search: [], shellFunction: true, copy: "pack", program: "bin" },
    "a shell function and a program": { search: [at("other")], shellFunction: true, copy: "settings", program: "other" },
  };
  let checked = 0;
  for (const agent of ["claude", "codex", "grok"] as const) {
    const { folder, command } = pluginOf(opened, agent);
    for (const [label, { search, from = "folder", shellFunction, copy, program }] of Object.entries(searches)) {
      await Promise.all(hooks.map(async ({ name, own, spell, words }, index) => {
        const runs = path.join(root, `runs${index}.txt`);
        fs.writeFileSync(runs, "");
        const env = { PATH: [at("empty"), ...search].join(path.delimiter), HOME: homes.userHome, RUNS: runs, CLAUDE_PLUGIN_ROOT: folder, PLUGIN_ROOT: folder, ...(shellFunction ? { [`BASH_FUNC_${name}%%`]: "() { :; }" } : {}) };
        await Promise.all([`${spell(own)}${words}`, command(`Tool${index}`)].map((line) => once(spawn("/bin/sh", ["-c", line], { cwd: at(from), env, stdio: "ignore" }), "close")));
        const ran = fs.readFileSync(runs, "utf8").split("\n").filter(Boolean).map((line) => line.split("|").slice(0, -1));
        const started = ran.map(([by, script, ...rest]) => [path.basename(path.dirname(path.resolve(at(from), by))), script === own ? "settings" : script.startsWith(folder + path.sep) ? "pack" : script, rest]);
        // env starts a program named by its full path wherever PATH leads.
        assert.deepEqual(started, [[...(name === full ? ["other", "settings"] : [program, copy]), given[words]]], `${agent}, ${label}: ${name} for ${spell(own)}${words}`);
        checked++;
      }));
    }
  }
  assert.equal(checked, 3 * 12 * 11);
});

test("a pack's hook asks for its program first only beside a settings hook that starts the same script and leaves nothing open", DIRECT, (t) => {
  const opened = open(t, SPACED);
  const { bin, homes, panel, add, allowAll, profileOn } = opened;
  writeExecutableStandIn(bin, "checker");
  const text = "#!/usr/bin/env checker\nexit\n", own = path.join(homes.claude, "own");
  type Case = { text?: string; pack?: string; every?: true; ownText?: string; mode?: number; event?: string; matcher?: unknown; command?: (file: string) => string; fields?: object; alone?: true; asks?: true };
  const cases: Record<string, Case> = {
    "the same hook": { asks: true },
    "the same hook for every tool": { every: true, asks: true },
    "the same hook with a time limit and a status message": { fields: { timeout: 5, statusMessage: "Checking" }, asks: true },
    "another program's first line": { ownText: "#!/usr/bin/env other\nexit\n" },
    "an option in the first line": { ownText: "#!/usr/bin/env -S checker -e\nexit\n" },
    "other bytes": { ownText: `${text}\n` },
    "another argument": { command: (file) => `"${file}" --loose` },
    "no arguments": { command: (file) => `"${file}"` },
    "another event": { event: "PostToolUse" },
    "another matcher": { matcher: "Other" },
    "the program named before the script": { command: (file) => `checker "${file}" --strict` },
    "a script that may not be executed": { mode: 0o644 },
    "a path from the agent's own folder": { command: (file) => `./own/${path.basename(file)} --strict` },
    "a condition": { fields: { if: "Bash(git *)" } },
    "a hook that runs once": { fields: { once: true } },
    "a shell of its own": { fields: { shell: "powershell" } },
    "an environment of its own": { fields: { env: { PATH: "/nowhere" } } },
    // Claude Code, Codex and Grok Build each skip the next four, and Codex starts the fifth without its arguments.
    "no type": { fields: { type: undefined } },
    "a hook outside a group": { alone: true },
    "a time limit in words": { fields: { timeout: "5" } },
    "a matcher that is not text": { event: "Stop", every: true, matcher: 5 },
    "arguments beside the command": { command: (file) => file, fields: { args: ["--strict"] } },
    "a quote left open": { command: (file) => `"${file}" "--strict` },
    "a pattern the shell fills in": { pack: "'*.md'", command: (file) => `"${file}" *.md` },
    "a first line that ends in a carriage return, which the system reads as part of the name": { text: "#!/usr/bin/env checker\r\nexit\n" },
    "a first line longer than every system reads": { text: `#!/usr/bin/env ${" ".repeat(120)}checker\nexit\n` },
  };
  const list = Object.values(cases), matcherOf = (index: number) => (list[index].every ? undefined : `Tool${index}`);
  const packEvent = ({ every, event }: Case) => (every && event ? event : "PreToolUse");
  add("guard", list.map((item, index) => ({ event: packEvent(item), matcher: matcherOf(index), command: `"${ROOT}/check${index}" ${item.pack ?? "--strict"}` })), Object.fromEntries(list.map((item, index) => [`check${index}`, item.text ?? text])));
  allowAll();
  const events: Record<string, unknown[]> = {};
  for (const [index, item] of list.entries()) {
    const file = path.join(own, `check${index}`);
    write(file, item.ownText ?? item.text ?? text);
    fs.chmodSync(file, item.mode ?? 0o755);
    const hook = { type: "command", command: item.command?.(file) ?? `"${file}" --strict`, ...item.fields };
    (events[item.event ?? "PreToolUse"] ??= []).push({ matcher: item.matcher ?? matcherOf(index), ...(item.alone ? hook : { hooks: [hook] }) });
  }
  write(path.join(homes.claude, "settings.json"), JSON.stringify({ hooks: events }));
  // Packdeck started in the agent's own folder, where a relative path in its settings also leads to the script.
  const started = process.cwd();
  process.chdir(homes.claude);
  try {
    profileOn();
  } finally {
    process.chdir(started);
  }
  const asking = (agent: "claude" | "codex" | "grok") => {
    const { command } = pluginOf(opened, agent);
    return Object.keys(cases).filter((_, index) => command(matcherOf(index), packEvent(list[index])).includes('/checker" ] && exit;'));
  };
  const same = Object.keys(cases).filter((name) => cases[name].asks);
  assert.deepEqual([asking("claude"), asking("grok"), asking("codex")], [same, same, []], "Claude Code's settings, which Grok Build reads too");

  // Grok Build's own config, where a key can also be dotted or stand in a table of its own, anywhere after the hook's.
  fs.rmSync(path.join(homes.claude, "settings.json"));
  const line = (index: number) => `command = ${JSON.stringify(`"${path.join(own, `check${index}`)}" --strict`)}`;
  const group = '[[hooks.PreToolUse]]\nmatcher = "Tool0"\n', hook = `[[hooks.PreToolUse.hooks]]\ntype = "command"\n${line(0)}\n`;
  const inline = (extra: string) => `[[hooks.PreToolUse]]\nmatcher = "Tool0"\nhooks = [{ type = "command", ${line(0)}${extra} }] # one hook\n`;
  const stop = '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "true"\n[hooks.Stop.hooks.env]\nPATH = "/nowhere"\n';
  const forms: Record<string, { config: string; asks?: string }> = {
    "a hook in its own table": { config: group + hook, asks: "the same hook" },
    "a hook in its group's list": { config: inline(", timeout = 5"), asks: "the same hook" },
    "another event's tables after the hook": { config: group + hook + stop, asks: "the same hook" },
    "a group with an environment before the hook's": { config: `[[hooks.PreToolUse]]\nmatcher = "Other"\n[hooks.PreToolUse.env]\nPATH = "/nowhere"\n${group}${hook}`, asks: "the same hook" },
    "an environment on one line": { config: `${group}${hook}env = { PATH = "/nowhere" }\n` },
    "an environment in a dotted key": { config: `${group}${hook}env.PATH = "/nowhere"\n` },
    "an environment in a dotted key of a list": { config: inline(', env.PATH = "/nowhere"') },
    "an environment in a table": { config: `${group}${hook}[hooks.PreToolUse.hooks.env]\nPATH = "/nowhere"\n` },
    "a table under it named as a known key": { config: `${group}${hook}[hooks.PreToolUse.hooks.env.timeout]\nPATH = "/nowhere"\n` },
    "a table after another event's": { config: `${group}${hook}${stop}[hooks.PreToolUse.hooks.env]\nPATH = "/nowhere"\n` },
    "the group's environment before the hook": { config: `${group}[hooks.PreToolUse.env]\nPATH = "/nowhere"\n${hook}` },
    "the group's environment after the hook": { config: `${group}${hook}[hooks.PreToolUse.env]\nPATH = "/nowhere"\n` },
    "a value Packdeck cannot read": { config: `${group}${hook}once = 0x1\n` },
    "no type": { config: `${group}[[hooks.PreToolUse.hooks]]\n${line(0)}\n` },
    "a hook that is its own group": { config: `${group}type = "command"\n${line(0)}\n` },
    "a matcher that another table parts from its hook": { config: `[[hooks.PreToolUse]]\nmatcher = "Other"\n[ui]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\n${line(1)}\n` },
  };
  for (const [name, { config, asks }] of Object.entries(forms)) {
    write(path.join(homes.grok, "config.toml"), config);
    panel["packdeck.dedupe"]({ fix: true });
    assert.deepEqual([asking("claude"), asking("grok"), asking("codex")], [[], asks ? [asks] : [], []], `Grok Build's config, ${name}`);
  }
});

test("a hook the settings start directly is listed as running twice until --fix has the pack's copy stand by, and the copy runs by itself again once the settings drop it", DIRECT, (t) => {
  const opened = open(t);
  const { home, homes, panel, add, allowAll, profileOn, list, reported } = opened;
  const text = "#!/usr/bin/env node\n", own = path.join(homes.userHome!, "check"), settings = path.join(homes.claude, "settings.json");
  write(own, text);
  add("guard", [{ matcher: "Bash", command: `"${ROOT}/check"` }], { check: text });
  allowAll();
  profileOn();
  const written = () => (["claude", "codex", "grok"] as const).map((agent) => pluginOf(opened, agent).command("Bash"));
  const marks = () => [...list("library"), ...list("installed")].map(({ approvalStatus, duplicateStatus: { status, harnesses } }) => [approvalStatus, status, harnesses]);
  // What packdeck parts names in an agent's copy that no yes covers.
  const uncovered = () => panel["packdeck.parts"]({}).filter(({ status }) => status === "still-active").map(({ id }) => id);
  const alone = written(), both = ["claude", "grok"], without = fs.readFileSync(settings, "utf8");
  settingsOf({ homes }, "claude")([{ matcher: "Bash", command: "~/check" }]);
  const start = fs.readFileSync(settings, "utf8");
  assert.deepEqual([marks(), reported(), uncovered()], [[["allowed", "active-duplicate", both], [undefined, "active-duplicate", both]], both, []]);
  panel["packdeck.dedupe"]({ fix: true });
  assert.deepEqual([marks(), reported()], [[["allowed", "standby-duplicate", both], [undefined, "unique", undefined]], []]);
  assert.deepEqual([written()[1], fs.readFileSync(settings, "utf8")], [alone[1], start], "Codex's form and the settings stay as they were");
  const run = (command: string) => spawnSync(process.execPath, [path.resolve("src/bin.js"), command], { cwd: home, env: { ...fileOnlyEnv(home), PATH: process.env.PATH }, encoding: "utf8" });
  const said = run("dedupe");
  assert.deepEqual([said.status, /^Hooks standing by: 2$/m.test(said.stdout), [...said.stdout.matchAll(/^ {2}stands by \[(\w+)\/hook\]: Work -> /gm)].map(([, agent]) => agent)], [0, true, both], said.stdout + said.stderr);
  assert.match(run("hooks").stdout, / standby-duplicate$/m);

  // A second profile with the same pack gives each agent two copies, and both run where it does not find the program.
  panel["packdeck.profile.create"]({ name: "Second" });
  panel["packdeck.profile.add"]({ name: "Second", pack: "guard" });
  panel["packdeck.profile.switch"]({ name: "Second", enabled: true });
  assert.deepEqual([reported(), marks()[0]], [["claude", "codex", "grok"], ["allowed", "standby-duplicate", both]]);
  const plugins = ["pd-second", "pd-work"], grok = path.join(home, "grok.sh"), inspected = path.join(home, "inspect.json");
  const inGrok = plugins.map((slug) => ({ slug, ...pluginOf(opened, "grok", slug) }));
  write(grok, inspectStandIn(inspected));
  write(inspected, JSON.stringify({
    hooks: [{ event: "pre_tool_use", matcher: "Bash", hookType: "command", target: own, source: { type: "user", path: homes.claude } }, ...inGrok.map(({ slug, file }) => ({ event: "(plugin)", matcher: null, hookType: "file", target: file, source: { type: "plugin", plugin_name: slug } }))],
    plugins: inGrok.map(({ slug, folder }) => ({ name: slug, enabled: true, path: folder })),
  }));
  assert.deepEqual(verifyGrokInspect(homes, { grokBin: grok }).duplicateHooks.map(({ sources }) => sources), [plugins.map((slug) => `plugin:${slug}`)]);
  // One of the two as a profile written before the settings started the script has it, which runs beside the settings' copy.
  for (const slug of plugins) {
    const { file, command } = pluginOf(opened, "claude", slug), asks = fs.readFileSync(file, "utf8");
    write(file, asks.replace(JSON.stringify(command("Bash")), () => JSON.stringify(alone[0])));
    assert.deepEqual([marks()[0], new Set(reported())], [["allowed", "active-duplicate", ["claude"]], new Set(["claude", "codex", "grok"])], slug);
    write(file, asks);
  }
  panel["packdeck.profile.switch"]({ name: "Second", enabled: false });

  write(settings, without);
  assert.deepEqual([marks(), uncovered()], [[["allowed", "unique", undefined]], []], "a copy that still asks first is the hook that was approved");
  panel["packdeck.dedupe"]({ fix: true });
  assert.deepEqual([written(), marks()], [alone, [["allowed", "unique", undefined]]]);
});

// Codex's copy names its script by the plugin's root and Antigravity's by a path from the plugin's folder. Once the pack no
// longer matches the copy, only the script those words lead to can show that the settings start the same one.
test("a script that asks env for any program is listed as running twice from an agent's old copy after its pack changes or goes away, and only while both start the same thing", DIRECT, (t) => {
  for (const program of ["ruby", "perl", "python3.12"]) {
    const { root, homes, bin, plugin, panel, add, allowAll, profileOn, list } = open(t, SPACED);
    writeExecutableStandIn(bin, program);
    const text = `#!/usr/bin/env ${program}\nexit\n`, own = path.join(homes.userHome!, "check");
    write(own, text);
    add("guard", [{ matcher: "Bash", command: `"${ROOT}/check" --strict` }], { check: text });
    allowAll();
    profileOn();
    const agents = {
      antigravity: { settings: path.join(homes.gemini, "hooks.json"), matcher: "run_command", copy: path.join(homes.gemini, "plugins", "pd-work"), hooks: "hooks.json" },
      codex: { settings: path.join(homes.codex, "hooks.json"), matcher: "Bash", copy: path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work", "local"), hooks: "hooks/codex-hooks.json" },
    };
    for (const { copy } of Object.values(agents)) fs.cpSync(plugin, copy, { recursive: true });
    const [part] = list("library");
    const marked = (agent: keyof typeof agents, command = "~/check --strict") => {
      const { settings, matcher } = agents[agent];
      write(settings, declared([{ matcher, command }]));
      const { status, harnesses } = list("installed")[0].duplicateStatus;
      fs.rmSync(settings);
      return [status, harnesses];
    };
    const twice = (agent: string) => ["active-duplicate", [agent]], once = ["unique", undefined];
    for (const change of ["changed", "deleted"]) {
      if (change === "changed") write(path.join(part.pluginRoot!, "check"), `${text}# later\n`);
      else {
        panel["packdeck.profile.remove"]({ name: "Work", pack: part.packId! });
        panel["packdeck.pack.remove"]({ pack: part.packId! });
      }
      for (const agent of ["antigravity", "codex"] as const) {
        const where = `${program}, ${change}, ${agent}`;
        assert.deepEqual(marked(agent), twice(agent), where);
        assert.deepEqual(marked(agent, "~/check"), once, `${where}, without the argument`);
        write(own, `${text}# mine\n`);
        assert.deepEqual(marked(agent), once, `${where}, another script`);
        write(own, text);
      }
    }

    // What a copy edited by hand would start, or not, each beside the settings hook that matched it as Packdeck wrote it.
    const command = (agent: keyof typeof agents) => path.join(agents[agent].copy, agents[agent].hooks);
    const [script] = /\.\/parts\/\S+/.exec(fs.readFileSync(command("antigravity"), "utf8"))!;
    const outside = path.join(root, "outside"), found = path.join(bin, program), from = (agent: keyof typeof agents, file: string) => path.relative(path.dirname(command(agent)), file);
    write(outside, text);
    const edits: [string, keyof typeof agents, string][] = [
      ["another program than the first line asks for", "antigravity", `${path.join(bin, "echo")} ${script}`],
      ["a script outside the plugin", "antigravity", `${found} ${from("antigravity", outside)}`],
      ["a script that is not there", "antigravity", `${found} ${script}-gone`],
      // Codex runs a hook from the folder it works in, so this path leads nowhere Packdeck can know.
      ["a path from its hooks folder", "codex", `${found} ${from("codex", path.join(agents.codex.copy, script))}`],
    ];
    for (const [name, agent, line] of edits) {
      const file = command(agent), kept = fs.readFileSync(file, "utf8");
      write(file, kept.replace(/"command": ".*"/, () => `"command": ${JSON.stringify(`${line} --strict`)}`));
      assert.deepEqual(marked(agent), once, `${program}, ${name}`);
      write(file, kept);
      assert.deepEqual(marked(agent), twice(agent), `${program}, ${name}, put back`);
    }
  }
});

// A failed Codex install left the plain command running twice while the Hooks list said standby. The installed copy
// decides which command runs, regardless of the one Packdeck offers. Without a cached copy, the offered one counts.
test("bounded check: direct script status follows the copy Codex runs even after removing the pack (3 offered states, 3 installed states, 3 ways to write the argument)", DIRECT, (t) => {
  // The words after the pack's script, then after the settings' own. Packdeck writes the apostrophe the second way.
  for (const [packed, words] of [["", ""], [` --message "it's"`, ` --message "it's"`], [` --message "it's"`, String.raw` --message 'it'\''s'`]]) {
    const { root, homes, bin, plugin, panel, add, allowAll, profileOn, list } = open(t, SPACED);
    const text = "#!/usr/bin/env node\nconsole.log('checked')\n";
    write(path.join(homes.userHome!, "check.mjs"), text);
    add("guard", [{ matcher: "Bash", command: `"${ROOT}/check.mjs"${packed}` }], { "check.mjs": text });
    allowAll();
    profileOn();
    const copies = { plain: path.join(root, "plain"), standby: path.join(root, "standby") };
    fs.cpSync(plugin, copies.plain, { recursive: true });
    const settings = settingsOf({ homes }, "codex");
    settings([{ matcher: "Bash", command: `~/check.mjs${words}` }]);
    panel["packdeck.dedupe"]({ fix: true });
    fs.cpSync(plugin, copies.standby, { recursive: true });
    const installed = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work", "local");
    for (const offered of ["plain", "standby", "gone"] as const) {
      if (offered === "gone") {
        panel["packdeck.profile.remove"]({ name: "Work", pack: "guard" });
        panel["packdeck.pack.remove"]({ pack: "guard" });
      } else {
        fs.rmSync(plugin, { recursive: true });
        fs.cpSync(copies[offered], plugin, { recursive: true });
      }
      for (const held of ["plain", "standby", undefined] as const) {
        fs.rmSync(installed, { recursive: true, force: true });
        if (held) fs.cpSync(copies[held], installed, { recursive: true });
        const { activeDuplicates, standbys } = panel["packdeck.dedupe"]({});
        const pack = list("library")[0]?.duplicateStatus;
        const own = list("installed")[0].duplicateStatus;
        const agents = (items: { harness: string }[]) => items.map(({ harness }) => harness);
        const twice = (held ?? offered) === "plain";
        const packStatus = offered === "gone" ? undefined : twice ? "active-duplicate" : "standby-duplicate";
        const old = held === "plain" && offered !== "plain" ? ["pd-work"] : undefined;
        assert.deepEqual([pack?.status, own.status, agents(activeDuplicates), agents(standbys), pack?.codexCopies, own.codexCopies], [
          packStatus, twice ? "active-duplicate" : "unique", twice ? ["codex"] : [], packStatus === "standby-duplicate" ? ["codex"] : [],
          offered === "gone" ? undefined : old, old,
        ], `offered ${offered}, installed ${held ?? "none"}${words}`);
        if (old && offered !== "gone") {
          assert.match(pack!.detail!, /pd-work/);
          assert.doesNotMatch(pack!.detail!, /\btwice\b|\bOne run\b/i);
          assert.match(own.detail!, /pd-work/);
          assert.doesNotMatch(own.detail!, /\btwice\b|\bOne run\b/i);
        }
      }
    }
    // With the pack gone, the cached script alone must not make a different call a duplicate.
    fs.cpSync(copies.plain, installed, { recursive: true });
    settings([{ matcher: "Bash", command: `~/check.mjs${words} --dry-run` }]);
    assert.deepEqual(panel["packdeck.dedupe"]({}).activeDuplicates, []);
    settings([{ matcher: "Bash", command: `~/check.mjs${words}` }]);
    const file = path.join(installed, "hooks", "codex-hooks.json");
    const original = fs.readFileSync(file, "utf8");
    write(file, original.replace(path.join(bin, "node"), path.join(bin, "sh")));
    assert.deepEqual(panel["packdeck.dedupe"]({}).activeDuplicates, []);
    write(file, original);
    write(path.join(homes.userHome!, "check.mjs"), text.replace("checked", "changed"));
    assert.deepEqual(panel["packdeck.dedupe"]({}).activeDuplicates, []);
  }
});

// docs/plugin-parts.md: Codex follows manifest.hooks or falls back to hooks/hooks.json when hooks is absent; an
// unreadable or redirected manifest cannot be used to blame an old Codex copy, and multiple stale copies are all named.
test("old Codex copy attribution respects manifest hook routes and lists every stale profile", DIRECT, (t) => {
  const { root, homes, plugin, panel, add, allowAll, profileOn, list } = open(t, SPACED);
  const text = "#!/usr/bin/env node\nconsole.log('checked')\n";
  write(path.join(homes.userHome!, "check.mjs"), text);
  add("guard", [{ matcher: "Bash", command: `"${ROOT}/check.mjs"` }], { "check.mjs": text });
  allowAll();
  profileOn();
  const plainCopy = path.join(root, "plain");
  const standbyCopy = path.join(root, "standby");
  fs.cpSync(plugin, plainCopy, { recursive: true });
  settingsOf({ homes }, "codex")([{ matcher: "Bash", command: "~/check.mjs" }]);
  panel["packdeck.dedupe"]({ fix: true });
  fs.cpSync(plugin, standbyCopy, { recursive: true });
  const installed = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work", "local");
  const reset = () => {
    fs.rmSync(installed, { recursive: true, force: true });
    fs.cpSync(plainCopy, installed, { recursive: true });
    fs.rmSync(plugin, { recursive: true, force: true });
    fs.cpSync(standbyCopy, plugin, { recursive: true });
  };
  const statusOf = () => ({ pack: list("library")[0].duplicateStatus, own: list("installed")[0].duplicateStatus });

  reset();
  fs.rmSync(path.join(plugin, "hooks/codex-hooks.json"));
  fs.cpSync(path.join(plainCopy, "hooks/hooks.json"), path.join(plugin, "hooks/hooks.json"));
  const offeredManifestPath = path.join(plugin, ".codex-plugin/plugin.json");
  const offeredManifest = JSON.parse(fs.readFileSync(offeredManifestPath, "utf8"));
  delete offeredManifest.hooks;
  write(offeredManifestPath, JSON.stringify(offeredManifest, null, 2) + "\n");
  assert.deepEqual([statusOf().pack.codexCopies, statusOf().own.codexCopies], [undefined, undefined], "fallback hooks/hooks.json keeps Duplicate load");

  reset();
  write(offeredManifestPath, "{ not json");
  assert.deepEqual([statusOf().pack.codexCopies, statusOf().own.codexCopies], [undefined, undefined], "malformed offered manifest keeps Duplicate load");

  reset();
  fs.cpSync(path.join(plainCopy, "hooks/codex-hooks.json"), path.join(plugin, "hooks/other.json"));
  write(offeredManifestPath, JSON.stringify({ ...offeredManifest, hooks: "./hooks/other.json" }, null, 2) + "\n");
  assert.deepEqual([statusOf().pack.codexCopies, statusOf().own.codexCopies], [undefined, undefined], "redirected offered manifest to plain keeps Duplicate load");
  fs.rmSync(path.join(plugin, "hooks/other.json"));
  assert.deepEqual([statusOf().pack.codexCopies, statusOf().own.codexCopies], [undefined, undefined], "redirected offered manifest to missing file keeps Duplicate load");

  reset();
  write(path.join(installed, ".codex-plugin/plugin.json"), "{ broken");
  assert.deepEqual([statusOf().pack.codexCopies, statusOf().own.codexCopies], [undefined, undefined], "malformed installed manifest keeps Duplicate load");

  reset();
  panel["packdeck.profile.create"]({ name: "Other" });
  panel["packdeck.profile.add"]({ name: "Other", pack: "guard" });
  panel["packdeck.profile.switch"]({ name: "Other", enabled: true });
  const otherInstalled = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-other", "local");
  fs.cpSync(plainCopy, otherInstalled, { recursive: true });
  const otherManifest = JSON.parse(fs.readFileSync(path.join(otherInstalled, ".codex-plugin/plugin.json"), "utf8"));
  write(path.join(otherInstalled, ".codex-plugin/plugin.json"), JSON.stringify({ ...otherManifest, name: "pd-other" }, null, 2) + "\n");
  const multi = statusOf();
  assert.deepEqual(multi.pack.codexCopies, ["pd-work", "pd-other"]);
  assert.deepEqual(multi.own.codexCopies, ["pd-work", "pd-other"]);
  assert.match(multi.pack.detail!, /pd-work, pd-other/);
  assert.doesNotMatch(multi.pack.detail!, /\btwice\b|\bOne run\b/i);
  assert.match(multi.own.detail!, /pd-work, pd-other/);
  assert.doesNotMatch(multi.own.detail!, /\btwice\b|\bOne run\b/i);
});

// Intent: packdeck dedupe --check and Home said nothing runs twice while packdeck hooks marked the hook, because the report
// looked for a script the settings start directly only beside the copy installed in Codex. Rule: for each agent, the report
// counts one active duplicate exactly when the agent's settings start directly the script its plugin copy starts through
// the program the first line gives, with the same arguments, on the same event and matcher. It names --fix exactly where
// --fix ends the pair, which it cannot for a pack that names the program itself, nor in Antigravity.
test("bounded check: packdeck dedupe counts one duplicate for each agent whose settings start directly the script its plugin copy starts through a program (4 agents, 6 ways a pack starts its script, 4 states of the pack, 14 settings)", DIRECT, (t) => {
  type Case = { event?: string; matcher?: string; command?: string; fields?: object; twice?: true; uncertain?: true; inGrok?: true };
  const same: Case = { twice: true };
  const cases: Record<string, Case> = {
    "the same hook": same,
    "the same hook, in Grok Build's own config instead of Claude Code's settings": { twice: true, inGrok: true },
    "the same hook on SessionStart": { event: "SessionStart", twice: true },
    "the same hook on every start of the session": { event: "SessionStart", matcher: "*", twice: true },
    "a time limit and a status message": { fields: { timeout: 5, statusMessage: "Checking" }, twice: true },
    // The pack's copy does not stand by for a hook that may stay silent, so --fix writes it again as it is.
    "a condition": { fields: { if: "Bash(git *)" }, twice: true, uncertain: true },
    "a start in the background": { fields: { async: true }, twice: true, uncertain: true },
    "another argument": { command: "~/check --loose" },
    "no arguments": { command: "~/check" },
    "one argument more": { command: "~/check --strict --force" },
    "another script": { command: "~/other --strict" },
    "another event": { event: "PostToolUse" },
    "another matcher": { matcher: "Read" },
    "another program named before the script": { command: "zsh ~/check --strict" },
  };
  // Whether the copy starts the script as a direct start does, and whether the pack leaves the program to the first line.
  const forms = (bin: string): Record<string, { starts: string; line: string; same?: true; asks?: true }> => ({
    "a program env finds": { starts: "", line: "#!/usr/bin/env checker", same: true, asks: true },
    "that program, named by the pack": { starts: "checker ", line: "#!/usr/bin/env checker", same: true },
    "an interpreter, named by the pack": { starts: "node ", line: "#!/usr/bin/env node", same: true },
    "an interpreter the first line gives by full path": { starts: "node ", line: `#!${path.join(bin, "node")}`, same: true },
    "another interpreter than the first line's": { starts: "sh ", line: "#!/usr/bin/env node" },
    "an interpreter the first line gives an option": { starts: "node ", line: "#!/usr/bin/env -S node --no-warnings" },
  });
  let checked = 0;
  for (const name of Object.keys(forms(""))) {
    const opened = open(t, SPACED), { root, homes, bin, plugin, panel, add, allowAll, profileOn, list } = opened;
    writeExecutableStandIn(bin, "checker");
    const form = forms(bin)[name], text = `${form.line}\nexit\n`, command = `${form.starts}"${ROOT}/check" --strict`;
    write(path.join(homes.userHome!, "check"), text);
    write(path.join(homes.userHome!, "other"), `${text}# mine\n`);
    add("guard", [{ matcher: "Bash", command }, { event: "SessionStart", command }], { check: text });
    allowAll();
    profileOn();
    const [part] = list("library"), old = path.join(root, "old"), inCodex = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work", "local"), inAntigravity = path.join(homes.gemini, "plugins", "pd-work");
    const install = (from: string, copy: string) => {
      fs.rmSync(copy, { recursive: true, force: true });
      fs.cpSync(from, copy, { recursive: true });
    };
    for (const copy of [old, inAntigravity]) install(plugin, copy);
    const files = { claude: path.join(homes.claude, "settings.json"), codex: path.join(homes.codex, "hooks.json"), antigravity: path.join(homes.gemini, "hooks.json") };
    const config = path.join(homes.grok, "config.toml");
    const settings = (hook: Case | null) => {
      for (const [owner, file] of Object.entries(files)) {
        const { hooks: _, ...kept } = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
        const event = hook?.event ?? "PreToolUse", matcher = hook?.matcher ?? (event === "SessionStart" ? undefined : "Bash");
        const entry = { type: "command", command: hook?.command ?? "~/check --strict", ...hook?.fields };
        // Antigravity names its own tools, and lists a session's hooks outside a group.
        const group = { ...(matcher ? { matcher: owner === "antigravity" ? antigravityMatcher(matcher) ?? matcher : matcher } : {}), hooks: [entry] };
        write(file, JSON.stringify({ ...kept, ...(!hook || (hook.inGrok && owner === "claude") ? {} : { hooks: { [event]: [owner === "antigravity" && event === "SessionStart" ? entry : group] } }) }));
      }
      const own = "\n[[hooks.PreToolUse]]\n", kept = fs.readFileSync(config, "utf8").split(own)[0];
      write(config, `${kept}${hook?.inGrok ? `${own}matcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "~/check --strict"\n` : ""}`);
    };
    // Each agent the report names, with whether it sends the person to --fix.
    const said = () => panel["packdeck.dedupe"]({}).activeDuplicates.map(({ harness, detail }) => [harness, detail.includes("--fix")]).sort();
    for (const state of ["approved", "changed", "approved again", "removed"] as const) {
      install(old, inCodex);
      if (state === "changed") write(path.join(part.pluginRoot!, "check"), `${text}# later\n`);
      if (state === "approved again") allowAll();
      if (state === "removed") {
        panel["packdeck.profile.remove"]({ name: "Work", pack: "guard" });
        panel["packdeck.pack.remove"]({ pack: "guard" });
      }
      for (const [which, hook] of Object.entries(cases)) {
        settings(hook);
        // A yes to the changed script and a removed pack each write the plugins again, while Codex and Antigravity keep
        // the copy that starts the old script.
        const holding = ["antigravity", ...(hook.inGrok ? [] : ["claude"]), "codex", "grok"].filter((agent) => state === "approved" || state === "changed" || agent === "antigravity" || agent === "codex");
        const ends = state !== "approved" || (form.asks === true && !hook.uncertain);
        assert.deepEqual(said(), hook.twice && form.same ? holding.map((agent) => [agent, agent !== "antigravity" && ends]) : [], `${name}, ${state}, ${which}`);
        checked++;
      }
      if (!form.same) continue;
      settings(same);
      panel["packdeck.dedupe"]({ fix: true });
      if (state !== "removed") install(plugin, inCodex);
      else fs.rmSync(inCodex, { recursive: true });
      assert.deepEqual(said(), state === "approved" && !form.asks ? [["antigravity", false], ["claude", false], ["codex", false], ["grok", false]] : [["antigravity", false]], `${name}, ${state}, after --fix`);
      settings(null);
      panel["packdeck.dedupe"]({ fix: true });
    }
  }
  assert.equal(checked, 6 * 4 * 14);
});

// Intent: the report names a hook a pack's skill declares beside the same start in Claude Code's settings, as the Hooks
// list does, also when the settings start directly the script the skill's copy starts through its program.
test("a script a pack's skill starts through a program is listed for Claude Code alone beside settings that start it directly, and stays after --fix", DIRECT, (t) => {
  const { homes, bin, panel, add, allowAll, profileOn, list } = open(t, SPACED);
  writeExecutableStandIn(bin, "checker");
  const text = "#!/usr/bin/env checker\nexit\n";
  write(path.join(homes.userHome!, "check"), text);
  add("release", [], { "skills/ship/check": text, "skills/ship/SKILL.md": `---\nname: ship\ndescription: Ships a release.\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: '"${ROOT}/skills/ship/check" --strict'\n---\nShip it.\n` });
  allowAll();
  profileOn();
  const listed = () => panel["packdeck.dedupe"]({}).activeDuplicates.map(({ harness, detail }) => [harness, /^Skill ship .* runs twice while the skill is in use; Packdeck leaves both in place$/.test(detail)]);
  const settings = settingsOf({ homes }, "claude");
  settings([{ matcher: "Bash", command: "~/check --loose" }]);
  assert.deepEqual(listed(), []);
  settings([{ matcher: "Bash", command: "~/check --strict" }]);
  assert.deepEqual([listed(), list("library")[0].duplicateStatus.harnesses], [[["claude", true]], ["claude"]]);
  panel["packdeck.dedupe"]({ fix: true });
  assert.deepEqual(listed(), [["claude", true]]);
});

// Intent: the report names --fix exactly where --fix ends the pair, also for the copy Codex keeps from before a pack was
// updated: what is written next decides, not the old copy. It said both stay where the update starts the same script
// through another program, or moves it so that the new copy stands by.
test("after a pack is updated, packdeck dedupe names --fix for the copy Codex kept exactly where the new copy no longer runs beside the settings hook", DIRECT, (t) => {
  const updates: Record<string, { command: string; moved?: true; condition?: true; ends: boolean }> = {
    "another program than the first line's": { command: `sh "${ROOT}/check" --strict`, ends: true },
    "the script in another folder": { command: `"${ROOT}/scripts/check" --strict`, moved: true, ends: true },
    // The new copy does not stand by for a hook that may stay silent.
    "the script in another folder, beside a hook with a condition": { command: `"${ROOT}/scripts/check" --strict`, moved: true, condition: true, ends: false },
    "the first line's program, named by the pack": { command: `node "${ROOT}/check" --strict`, ends: false },
    "another argument": { command: `"${ROOT}/check" --loose`, ends: true },
  };
  for (const [name, { command, moved, condition, ends }] of Object.entries(updates)) {
    const { homes, plugin, panel, add, allowAll, profileOn, list } = open(t, SPACED), text = "#!/usr/bin/env node\nexit\n";
    const inCodex = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work", "local");
    const install = () => {
      fs.rmSync(inCodex, { recursive: true, force: true });
      fs.cpSync(plugin, inCodex, { recursive: true });
    };
    write(path.join(homes.userHome!, "check"), text);
    add("guard", [{ matcher: "Bash", command: `"${ROOT}/check" --strict` }], { check: text });
    allowAll();
    profileOn();
    install();
    // Written after the copy, which would stand by for it otherwise.
    write(path.join(homes.codex, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "~/check --strict", ...(condition ? { if: "Bash(git *)" } : {}) }] }] } }));
    const files = list("library")[0].pluginRoot!;
    write(path.join(files, "hooks", "hooks.json"), declared([{ matcher: "Bash", command }]));
    if (moved) write(path.join(files, "scripts", "check"), text);
    allowAll();
    const said = () => panel["packdeck.dedupe"]({}).activeDuplicates.map(({ harness, detail }) => [harness, /; run packdeck dedupe --fix/.test(detail), /; Packdeck leaves both in place$/.test(detail)]);
    assert.deepEqual(said(), [["codex", ends, !ends]], `${name}, before --fix`);
    panel["packdeck.dedupe"]({ fix: true });
    install();
    assert.deepEqual(said(), ends ? [] : [["codex", false, true]], `${name}, after --fix`);
  }
});

// Intent: once a pack changed, the report still said Packdeck leaves both in place for a hook the pack's skill had declared,
// although --fix writes the plugin without it. Rule: for each hook a skill in Claude Code's plugin copy declares beside the
// same start elsewhere, the report names --fix exactly when --fix ends that duplicate, and otherwise says both stay.
test("bounded check: packdeck dedupe names --fix for a hook a pack's skill declares exactly when --fix ends the duplicate (4 ways to run it twice, 15 states of the pack)", (t) => {
  type Declared = { event?: string; matcher?: string; command: string }[];
  const text = "#!/usr/bin/env node\nprocess.exit(0);\n", posix = process.platform !== "win32";
  // own is the start in Claude Code's settings; without it the pack's own hooks.json holds the other copy.
  const forms: Record<string, { file: string; command: string; own?: (file: string) => string }> = {
    "a script in the skill's folder": { file: "skills/ship/check.mjs", command: `node "${ROOT}/skills/ship/check.mjs" --strict`, own: (file) => `node ${file} --strict` },
    // On Windows no first line is read, so there the settings name the program.
    "a script beside the skills": { file: "check.mjs", command: posix ? `"${ROOT}/check.mjs" --strict` : `node "${ROOT}/check.mjs" --strict`, own: (file) => `${posix ? "" : "node "}${file} --strict` },
    "a script the pack's own hooks.json starts too": { file: "check.mjs", command: `node "${ROOT}/check.mjs" --strict` },
    "an installed program given a file of the pack": { file: "check.mjs", command: `echo "${ROOT}/check.mjs"` },
  };
  const stays = "ship pretooluse stays", ends = "ship pretooluse ends";
  let checked = 0;
  for (const [form, { file, command, own }] of Object.entries(forms)) {
    const { homes, home, panel, add, allowAll, profileOn, list } = open(t);
    const skill = (name: string, hooks: Declared) => `---\nname: ${name}\ndescription: Ships a release.\n${hooks.length ? `hooks: ${JSON.stringify(JSON.parse(declared(hooks)).hooks)}\n` : ""}---\nShip it.\n`;
    const twice = [{ event: "Stop", command }, { command }], inFolder = file.startsWith("skills/ship/");
    const pack = { [file]: text, "tools/check.mjs": text, "hooks/hooks.json": declared(own ? [] : twice), "skills/ship/SKILL.md": skill("ship", [{ command }]), "skills/tag/SKILL.md": skill("tag", []) };
    add("release", own ? [] : twice, pack);
    allowAll();
    profileOn();
    if (own) {
      write(path.join(home, "check.mjs"), text);
      const start = own(posix ? "~/check.mjs" : `"${path.join(home, "check.mjs")}"`);
      settingsOf({ homes }, "claude")(twice.map((hook) => ({ ...hook, command: start })));
    }
    const chosen = path.join(homes.packdeck, "profiles.json"), wholePack = fs.readFileSync(chosen, "utf8");
    const files = list("library")[0].pluginRoot!, mine = path.join(homes.claude, "skills", "ship");
    const put = (parts: Record<string, string>) => { for (const [name, value] of Object.entries(parts)) write(path.join(files, name), value); };
    const ship = (hooks: Declared) => put({ "skills/ship/SKILL.md": skill("ship", hooks) });
    const allow = () => { for (const { id, approvalHash, approvalStatus } of list("library")) if (approvalStatus !== "allowed") panel["packdeck.part.allow"]({ id, hash: approvalHash! }); };
    const fix = () => panel["packdeck.dedupe"]({ fix: true });
    const moved = [{ command: command.replace(file, "tools/check.mjs") }];
    // Each hook keeps its yes while another is allowed, unless its script shares a folder with the file that changed.
    const states: Record<string, { change: () => void; said: string[] }> = {
      "unchanged": { change: () => {}, said: [stays] },
      "no matcher, once * with spaces around it": { change: () => { ship([{ matcher: " * ", command }]); allow(); put(pack); }, said: [stays] },
      // The two paths hold one script, while a program is given another file.
      "the script's other copy in the pack, allowed before": { change: () => { ship(moved); allow(); put(pack); fix(); ship(moved); }, said: [command.startsWith("echo") ? ends : stays] },
      "another script": { change: () => put({ [file]: `${text}// later\n` }), said: [ends] },
      "another argument": { change: () => ship([{ command: `${command} --later` }]), said: [ends] },
      "another tool": { change: () => ship([{ matcher: "Read", command }]), said: [ends] },
      "no hook": { change: () => ship([]), said: [ends] },
      "one hook left of three": { change: () => { ship([...twice, { command }]); allow(); put(pack); }, said: inFolder ? [ends, ends, "ship stop ends"] : [ends, stays, "ship stop ends"] },
      // The skill that loses the hook is reported first, so it must not take the place of the one that keeps it.
      "the hook in another skill": { change: () => { put({ "skills/tag/SKILL.md": skill("tag", [{ command }]) }); allow(); ship([]); }, said: [ends, inFolder ? "tag pretooluse ends" : "tag pretooluse stays"] },
      "another name in the skill's text": { change: () => put({ "skills/ship/SKILL.md": skill("send", [{ command }]) }), said: [inFolder ? ends : stays] },
      "front matter that cannot be read": { change: () => put({ "skills/ship/SKILL.md": pack["skills/ship/SKILL.md"].replace("name: ship", "name: &a ship\n<<: *a") }), said: [ends] },
      "no such skill": { change: () => fs.rmSync(path.join(files, "skills", "ship", "SKILL.md")), said: [ends] },
      "a skill Claude Code has itself": { change: () => fs.cpSync(path.join(files, "skills", "ship"), mine, { recursive: true }), said: [ends] },
      // Packdeck writes a skill's hooks only for a profile that holds the whole pack.
      "a profile holding the skill and its hook but not the pack": { change: () => {
        const [profile] = JSON.parse(wholePack), { packId } = list("library")[0];
        const members = [{ packId, skillName: "ship" }, ...list("library").map(({ id }) => ({ packId, kind: "hook", memberId: id }))];
        fs.writeFileSync(chosen, JSON.stringify([{ ...profile, members }]));
      }, said: [ends] },
      "no other copy after the change": { change: () => (own ? ship([]) : put({ "hooks/hooks.json": declared([]) })), said: [ends] },
    };
    const said = () => panel["packdeck.dedupe"]({}).activeDuplicates.filter(({ kind }) => kind === "hook").map(({ harness, detail }) => {
      const [, name, still, event, end] = /^Skill (\w+) in published plugin pd-work (still )?declares hook (\w+):.*, so it runs twice while the skill is in use; (.*)$/.exec(detail) ?? [];
      return harness === "claude" && !still && end === "Packdeck leaves both in place" ? `${name} ${event} stays` : still && end === "run packdeck dedupe --fix to regenerate" ? `${name} ${event} ends` : detail;
    }).sort();
    for (const [state, { change, said: expected }] of Object.entries(states)) {
      change();
      const at = `${form}, ${state}`;
      assert.deepEqual(said(), [...expected].sort(), at);
      fix();
      // What --fix cannot end is still reported, under the name the skill then has.
      const left = expected.filter((line) => line.endsWith("stays"));
      assert.deepEqual(said(), state === "another name in the skill's text" ? left.map((line) => line.replace("ship", "send")) : left, `${at}, after --fix`);
      fs.rmSync(mine, { recursive: true, force: true });
      put(pack);
      fs.writeFileSync(chosen, wholePack);
      allow();
      fix();
      checked++;
    }
  }
  assert.equal(checked, 60);
});

// Rule: packdeck hooks, packdeck dedupe and Loadout count hooks in an installed Antigravity copy only when Antigravity
// loads that copy under Third-party plugins manifest and config.json rules (docs/plugin-parts.md, Antigravity copies).
test("bounded check: packdeck hooks, packdeck dedupe and Loadout count an Antigravity copy only when its manifest and config.json load it (160 combinations)", (t) => {
  const { homes, panel, plugin, add, allowAll, profileOn, list } = open(t);
  add("guard", [{ matcher: "Bash", command: "echo guard" }]);
  allowAll();
  profileOn();
  const [part] = list("library");
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const original = JSON.parse(fs.readFileSync(path.join(copy, "hooks.json"), "utf8"));
  const [hookId] = Object.keys(original);
  const command: string = original[hookId].PreToolUse[0].hooks[0].command;
  const program = path.basename(command.split(" ")[0]);
  const oneHookBytes = Buffer.byteLength(`PreToolUse [run_command] ${program}`);
  write(path.join(homes.gemini, "hooks.json"), declared([{ matcher: "run_command", command }]));

  const manifests = [
    "missing", "broken", "folder", "wrong-type", "unsupported-schema",
    "starts-off", "sound", "preferred-valid", "preferred-broken", "unknown-oversized",
  ] as const;
  const settings: Array<{ label: string; value?: unknown; plugins?: Record<string, unknown> }> = [
    { label: "absent" },
    { label: "empty", value: {} },
    { label: "enabled-null", value: { enabled: null } },
    { label: "true", value: true },
    { label: "enabled-true", value: { enabled: true } },
    { label: "false", value: false },
    { label: "enabled-false", value: { enabled: false } },
    { label: "refused-sibling", plugins: { "pd-work": { enabled: false }, "team-lint": false } },
  ];
  const configFile = path.join(homes.gemini, "config.json");
  const rootManifest = path.join(copy, "plugin.json");
  const preferredDir = path.join(copy, ".antigravity-plugin");
  let checked = 0;

  for (const approval of ["approved", "withdrawn"] as const) {
    if (approval === "withdrawn") {
      panel["packdeck.part.deny"]({ id: part.id });
      panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
    }
    for (const kind of manifests) {
      fs.rmSync(rootManifest, { recursive: true, force: true });
      fs.rmSync(preferredDir, { recursive: true, force: true });
      if (kind === "broken") write(rootManifest, "{");
      else if (kind === "folder") fs.mkdirSync(rootManifest, { recursive: true });
      else if (kind === "wrong-type") write(rootManifest, JSON.stringify({ version: 1 }));
      else if (kind === "unsupported-schema") write(rootManifest, JSON.stringify({ $schema: "https://agent-plugins.org/schemas/2.0.0/plugin.schema.json" }));
      else if (kind === "starts-off") write(rootManifest, JSON.stringify({ name: "pd-work", disabled: true }));
      else if (kind === "sound") write(rootManifest, JSON.stringify({ name: "pd-work" }));
      else if (kind === "preferred-valid") {
        write(rootManifest, "{");
        write(path.join(preferredDir, "PLUGIN.JSON"), '\uFEFF{ /* valid */ "name": "pd-work", }\n');
      } else if (kind === "preferred-broken") {
        write(rootManifest, JSON.stringify({ name: "pd-work" }));
        write(path.join(preferredDir, "PLUGIN.JSON"), "{");
      } else if (kind === "unknown-oversized") {
        write(rootManifest, JSON.stringify({ name: "pd-work" }));
        write(path.join(preferredDir, "PLUGIN.JSON"), `{}${" ".repeat(256 * 1024)}`);
      }
      for (const setting of settings) {
        if (setting.plugins !== undefined) write(configFile, JSON.stringify({ plugins: setting.plugins }));
        else if (setting.value === undefined) fs.rmSync(configFile, { force: true });
        else write(configFile, JSON.stringify({ plugins: { "pd-work": setting.value } }));
        const where = `${approval}:${kind}:${setting.label}`;
        // Antigravity accepts only an object setting; a refused entry anywhere makes it ignore all config.json plugins.
        const configOff = setting.plugins === undefined && typeof setting.value === "object" && setting.value !== null && (setting.value as { enabled?: unknown }).enabled === false;
        const configObjectOn = setting.plugins === undefined && typeof setting.value === "object" && setting.value !== null && (setting.value as { enabled?: unknown }).enabled === true;
        const loads = !configOff && ((kind === "sound" || kind === "preferred-valid") || (kind === "starts-off" && configObjectOn));
        const unknown = !configOff && kind === "unknown-oversized";

        const native = scanNativePlugins(homes, homes.packdeck).plugins.find((p) => p.id === "antigravity:pd-work")!;
        assert.equal(native.state, unknown ? "unknown" : loads ? "on" : "off", `native-plugins ${where}`);

        const listed = panel["packdeck.hooks.list"]({});
        const dupKinds = listed.filter((h) => h.duplicateStatus.status === "active-duplicate").map((h) => h.sourceKind).sort();
        assert.deepEqual(dupKinds, loads ? ["installed", "library"] : [], `hooks ${where}`);
        if (approval === "withdrawn") {
          const lib = listed.find((h) => h.sourceKind === "library")!;
          assert.equal(lib.states.find((s) => s.harness === "antigravity")?.status, "still-active", `still-active ${where}`);
        }

        const dedupe = panel["packdeck.dedupe"]({});
        const dedupeHarnesses = dedupe.activeDuplicates.filter((d) => d.kind === "hook").map((d) => d.harness);
        assert.deepEqual(dedupeHarnesses, loads ? ["antigravity"] : [], `dedupe ${where}`);
        const unusable = configOff ? undefined : kind === "broken" || kind === "folder" ? rootManifest
          : kind === "preferred-broken" || unknown ? path.join(preferredDir, "PLUGIN.JSON") : undefined;
        assert.deepEqual(dedupe.warnings.filter((w) => w.path?.startsWith(copy)).map((w) => w.path), unusable ? [unusable] : [], `dedupe warning ${where}`);

        const loadout = computeLoadout(homes, homes.packdeck);
        const agy = loadout.agents.find((a) => a.harness === "antigravity")!;
        const expectedCount = loads ? 2 : 1;
        assert.equal(agy.totals.loaded, expectedCount, `loadout loaded ${where}`);
        assert.equal(agy.totals.duplicate, Number(loads), `loadout duplicate ${where}`);
        assert.equal(agy.totals.configOnlyBytes, expectedCount * oneHookBytes, `loadout configOnlyBytes ${where}`);
        assert.equal(agy.totals.totalFileBytes, expectedCount * oneHookBytes, `loadout totalFileBytes ${where}`);
        if (unknown) assert.ok(loadout.warnings.some((w) => w.path === path.join(preferredDir, "PLUGIN.JSON")), `loadout warning ${where}`);
        checked++;
      }
    }
  }
  assert.equal(checked, 160);
});

// Rule: an earlier Antigravity plugin folder that loads under the same name suppresses pd-work across hooks, dedupe and
// Loadout, including after profile rename or deletion, while a preferred manifest supplies Agent Plugins 1.1.0 schema
// and unreadable manifests do not count as loaded.
test("bounded check: earlier same-name Antigravity folders, renamed/deleted profiles, preferred portable schemas and unreadable manifests agree across hooks, dedupe and Loadout", (t) => {
  const competitors = [
    "none",
    "loads-same-name",
    "starts-off-same-name",
    "config-off-same-name",
    "broken-same-name",
    "loads-other-name",
    "unknown-oversized-same-name",
  ] as const;
  let checked = 0;

  for (const profileState of ["current", "renamed", "deleted"] as const) {
    const { homes, panel, plugin, add, allowAll, profileOn } = open(t);
    add("guard", [{ matcher: "Bash", command: "echo guard" }]);
    allowAll();
    profileOn();
    const copy = path.join(homes.gemini, "plugins", "pd-work");
    fs.cpSync(plugin, copy, { recursive: true });
    const original = JSON.parse(fs.readFileSync(path.join(copy, "hooks.json"), "utf8"));
    const [hookId] = Object.keys(original);
    const command: string = original[hookId].PreToolUse[0].hooks[0].command;
    write(path.join(homes.gemini, "hooks.json"), declared([{ matcher: "run_command", command }]));
    if (profileState !== "current") {
      panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
      if (profileState === "renamed") panel["packdeck.profile.rename"]({ name: "Work", nextName: "Daily" });
      else panel["packdeck.profile.delete"]({ name: "Work" });
    }
    // In Antigravity's URL-escaped load order, "pd-work-1.0/" sorts before "pd-work/".
    const earlier = path.join(homes.gemini, "plugins", "pd-work-1.0");
    const configFile = path.join(homes.gemini, "config.json");
    for (const competitor of competitors) {
      fs.rmSync(earlier, { recursive: true, force: true });
      fs.rmSync(configFile, { force: true });
      if (competitor === "loads-same-name") write(path.join(earlier, "plugin.json"), JSON.stringify({ name: "pd-work" }));
      else if (competitor === "starts-off-same-name") write(path.join(earlier, "plugin.json"), JSON.stringify({ name: "pd-work", disabled: true }));
      else if (competitor === "config-off-same-name") {
        write(path.join(earlier, "plugin.json"), JSON.stringify({ name: "pd-work" }));
        write(configFile, JSON.stringify({ plugins: { "pd-work-1.0": { enabled: false } } }));
      } else if (competitor === "broken-same-name") write(path.join(earlier, "plugin.json"), "{");
      else if (competitor === "loads-other-name") write(path.join(earlier, "plugin.json"), JSON.stringify({ name: "other" }));
      else if (competitor === "unknown-oversized-same-name") {
        write(path.join(earlier, "plugin.json"), JSON.stringify({ name: "pd-work" }));
        write(path.join(earlier, ".antigravity-plugin", "plugin.json"), `{}${" ".repeat(256 * 1024)}`);
      }

      const loads = competitor !== "loads-same-name";
      const where = `${profileState}:${competitor}`;
      const native = scanNativePlugins(homes, homes.packdeck).plugins.find((p) => p.id === "antigravity:pd-work")!;
      assert.equal(native.state, loads ? "on" : "off", `native-plugins ${where}`);
      const dupKinds = panel["packdeck.hooks.list"]({}).filter((h) => h.duplicateStatus.status === "active-duplicate").map((h) => h.sourceKind).sort();
      assert.deepEqual(dupKinds, loads ? ["installed", "library"] : [], `hooks ${where}`);
      const dedupeHarnesses = panel["packdeck.dedupe"]({}).activeDuplicates.filter((d) => d.kind === "hook").map((d) => d.harness);
      assert.deepEqual(dedupeHarnesses, loads ? ["antigravity"] : [], `dedupe ${where}`);
      const agy = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
      assert.equal(agy.totals.loaded, loads ? 2 : 1, `loadout loaded ${where}`);
      assert.equal(agy.totals.duplicate, Number(loads), `loadout duplicate ${where}`);
      checked++;
    }
  }
  assert.equal(checked, 21);

  const { root, homes, panel, plugin, add, allowAll, profileOn } = open(t);
  add("guard", [{ matcher: "Bash", command: "echo guard" }]);
  allowAll();
  profileOn();
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const original = JSON.parse(fs.readFileSync(path.join(copy, "hooks.json"), "utf8"));
  const [hookId] = Object.keys(original);
  const command: string = original[hookId].PreToolUse[0].hooks[0].command;
  write(path.join(homes.gemini, "hooks.json"), declared([{ matcher: "run_command", command }]));

  const schema = "https://agent-plugins.org/schemas/1.1.0/";
  write(path.join(copy, "plugin.json"), "{");
  write(path.join(copy, ".antigravity-plugin", "PLUGIN.JSON"), `\uFEFF{ /* 1.1.0 */ "name": "pd-work", "$schema": "${schema}plugin.schema.json", }\n`);
  write(path.join(copy, "hooks.json"), JSON.stringify({
    $schema: `${schema}hooks.schema.json`,
    hooks: {
      PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command }] }],
    },
  }));
  const dedupePortable = panel["packdeck.dedupe"]({});
  assert.deepEqual(dedupePortable.activeDuplicates.filter((d) => d.kind === "hook").map((d) => d.harness), ["antigravity"]);
  assert.equal(dedupePortable.warnings.some((w) => w.path === path.join(copy, "plugin.json")), false, "ignored root plugin.json must not emit a warning");
  assert.deepEqual(
    panel["packdeck.hooks.list"]({ sourceKind: "installed" }).filter((h) => h.duplicateStatus.status === "active-duplicate").map((h) => h.sourceKind),
    ["installed"],
  );
  const agyPortable = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.deepEqual(
    agyPortable.entries.filter((e) => e.sourceLabel === "gemini/plugins/pd-work/hooks.json" && e.activeOnSession).map((e) => e.event).sort(),
    ["PreToolUse", "UserPromptSubmit"],
  );

  write(path.join(copy, "hooks.json"), JSON.stringify(original));
  write(path.join(copy, "plugin.json"), JSON.stringify({ name: "pd-work" }));
  fs.rmSync(path.join(copy, ".antigravity-plugin"), { recursive: true, force: true });

  if (!readsEverything && !passesThrough) {
    const preferred = path.join(copy, ".antigravity-plugin");
    fs.mkdirSync(preferred, { recursive: true });
    closed([preferred], () => {
      assert.equal(scanNativePlugins(homes, homes.packdeck).plugins.find((p) => p.id === "antigravity:pd-work")?.state, "unknown");
      assert.deepEqual(panel["packdeck.hooks.list"]({}).filter((h) => h.duplicateStatus.status === "active-duplicate"), []);
      assert.throws(() => panel["packdeck.dedupe"]({}), (error: Error) => error.message.startsWith(`Packdeck could not open ${preferred} (EACCES), so it cannot check what Antigravity loads from there.`));
      const loadoutClosed = computeLoadout(homes, homes.packdeck);
      assert.equal(loadoutClosed.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 1);
      assert.deepEqual(loadoutClosed.warnings.filter((w) => w.path?.startsWith(copy)).map((w) => w.path), [preferred]);
    });
    fs.rmSync(preferred, { recursive: true, force: true });
  }

  if (canLinkFiles(t, root)) {
    const outside = path.join(root, "outside-manifest.json");
    write(outside, JSON.stringify({ name: "pd-work" }));
    const linked = path.join(copy, ".antigravity-plugin", "plugin.json");
    fs.mkdirSync(path.dirname(linked), { recursive: true });
    fs.symlinkSync(outside, linked);
    assert.equal(scanNativePlugins(homes, homes.packdeck).plugins.find((p) => p.id === "antigravity:pd-work")?.state, "unknown");
    assert.deepEqual(panel["packdeck.hooks.list"]({}).filter((h) => h.duplicateStatus.status === "active-duplicate"), []);
    const dedupeLinked = panel["packdeck.dedupe"]({});
    assert.deepEqual(dedupeLinked.activeDuplicates.filter((d) => d.kind === "hook"), []);
    assert.ok(dedupeLinked.warnings.some((w) => w.path === linked));
    const loadoutLinked = computeLoadout(homes, homes.packdeck);
    assert.equal(loadoutLinked.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 1);
    assert.ok(loadoutLinked.warnings.some((w) => w.path === linked));
  }
});

test("Antigravity discovery counts plugin candidates, not ordinary files, and reports a cutoff for current and former copies", (t) => {
  const { homes, panel, plugin, add, allowAll, profileOn, reported } = open(t);
  add("guard", [{ matcher: "Bash", command: "echo guard" }]);
  allowAll();
  profileOn();
  const plugins = path.join(homes.gemini, "plugins");
  const copy = path.join(plugins, "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  write(path.join(homes.gemini, "hooks.json"), declared([{ matcher: "run_command", command: "echo guard" }]));
  for (let i = 0; i < 500; i++) write(path.join(plugins, `a${i}.txt`), "");
  assert.deepEqual(reported(), ["antigravity"], "ordinary files do not hide a loaded duplicate");
  for (let i = 0; i < 499; i++) fs.mkdirSync(path.join(plugins, `b${i}`));
  assert.deepEqual(reported(), ["antigravity"], "the 500th folder is inspected");
  assert.ok(!scanNativePlugins(homes, homes.packdeck).incomplete);
  fs.mkdirSync(path.join(plugins, "b499"));
  for (const former of [false, true]) {
    if (former) {
      panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
      panel["packdeck.profile.rename"]({ name: "Work", nextName: "Daily" });
    }
    const native = scanNativePlugins(homes, homes.packdeck);
    assert.ok(native.incomplete && native.warnings.some((w) => w.includes("500")));
    const report = panel["packdeck.dedupe"]({});
    assert.equal(report.clean, false);
    assert.ok(report.warnings.some((w) => w.path === plugins && w.message.includes("500")));
    assert.ok(computeLoadout(homes, homes.packdeck).warnings.some((w) => w.path === plugins && w.message.includes("500")));
  }
});

// Rule: Antigravity config.json enforces the same native size, JSON and boundary checks across CLI, Loadout and snapshot;
// hooks.json with $schema never falls back to ID-keyed groups; skipped outside-symlink copies warn instead of returning clean.
test("shared Antigravity config.json rules, hooks.json schema checks and skipped-copy warnings agree across hooks, dedupe, Loadout and snapshot", (t) => {
  // 1. Shared native config.json decision (300 KiB file, JSONC and outside symlink) in CLI, Loadout and desktop snapshot.
  {
    const { root, homes, panel, plugin, add, allowAll, profileOn } = open(t);
    add("guard", [{ matcher: "Bash", command: "echo guard" }]);
    allowAll();
    profileOn();
    const copy = path.join(homes.gemini, "plugins", "pd-work");
    fs.cpSync(plugin, copy, { recursive: true });
    const original = JSON.parse(fs.readFileSync(path.join(copy, "hooks.json"), "utf8"));
    const [hookId] = Object.keys(original);
    const command: string = original[hookId].PreToolUse[0].hooks[0].command;
    write(path.join(homes.gemini, "hooks.json"), declared([{ matcher: "run_command", command }]));
    const configFile = path.join(homes.gemini, "config.json");
    const bigConfig = `${JSON.stringify({ plugins: { "pd-work": { enabled: true } } })}${" ".repeat(300 * 1024)}`;
    const jsoncConfig = '// comment\n{"plugins":{"pd-work":{"enabled":true}}}\n';

    // agy 1.6.6 starts with default settings when the file is not valid JSON, so the copy follows its own manifest there.
    const configCases: Array<{ name: string; setup: () => void; defaults?: true }> = [
      { name: "oversized-300kib", setup: () => write(configFile, bigConfig) },
      { name: "jsonc", setup: () => write(configFile, jsoncConfig), defaults: true },
    ];
    if (canLinkFiles(t, root)) {
      const outsideConfig = path.join(root, "outside-config.json");
      write(outsideConfig, JSON.stringify({ plugins: { "pd-work": { enabled: true } } }));
      configCases.push({ name: "outside-symlink", setup: () => fs.symlinkSync(outsideConfig, configFile) });
    }

    for (const manifestMode of ["disabled", "sound"] as const) {
      write(path.join(copy, "plugin.json"), JSON.stringify(manifestMode === "disabled" ? { name: "pd-work", disabled: true } : { name: "pd-work" }));
      for (const cfg of configCases) {
        const where = `${manifestMode}:${cfg.name}`;
        const runs = Boolean(cfg.defaults) && manifestMode === "sound";
        const active = runs ? 1 : 0;
        fs.rmSync(configFile, { force: true });
        cfg.setup();
        const native = scanNativePlugins(homes, homes.packdeck).plugins.find((p) => p.id === "antigravity:pd-work")!;
        assert.equal(native.state, "unknown", `native ${where}`);
        assert.equal(panel["packdeck.hooks.list"]({}).some((h) => h.duplicateStatus.status === "active-duplicate"), runs, `hooks ${where}`);
        const dedupe = panel["packdeck.dedupe"]({});
        assert.equal(dedupe.activeDuplicates.filter((d) => d.kind === "hook").length, active, `dedupe dups ${where}`);
        assert.equal(dedupe.clean, Boolean(cfg.defaults) && !runs, `dedupe clean ${where}`);
        assert.equal(dedupe.warnings.some((w) => w.path === copy), !cfg.defaults, `dedupe warning ${where}`);
        const loadout = computeLoadout(homes, homes.packdeck);
        const agy = loadout.agents.find((a) => a.harness === "antigravity")!;
        assert.equal(agy.totals.loaded, 1 + active, `loadout loaded ${where}`);
        assert.equal(agy.totals.duplicate, active, `loadout dup ${where}`);
        assert.ok(loadout.warnings.some((w) => w.path === configFile), `loadout warning ${where}`);
        const snap = panel["packdeck.snapshot"]();
        assert.equal(snap.hooks.some((h) => h.duplicateStatus.status === "active-duplicate"), runs, `snapshot hooks ${where}`);
        assert.equal(snap.dedupe.activeDuplicates.filter((d) => d.kind === "hook").length, active, `snapshot dedupe dups ${where}`);
        assert.equal(snap.dedupe.clean, dedupe.clean, `snapshot dedupe clean ${where}`);
      }
    }
  }

  // 2. Adding $schema to hooks.json disables ID-keyed matching in approved, still-active and audited-copy paths.
  for (const mode of ["approved", "withdrawn-current", "withdrawn-renamed"] as const) {
    const { homes, panel, plugin, add, allowAll, profileOn, list } = open(t);
    add("guard", [{ matcher: "Bash", command: "echo guard" }]);
    allowAll();
    profileOn();
    const [part] = list("library");
    const copy = path.join(homes.gemini, "plugins", "pd-work");
    fs.cpSync(plugin, copy, { recursive: true });
    const original = JSON.parse(fs.readFileSync(path.join(copy, "hooks.json"), "utf8"));
    const [hookId] = Object.keys(original);
    const command: string = original[hookId].PreToolUse[0].hooks[0].command;
    write(path.join(homes.gemini, "hooks.json"), declared([{ matcher: "run_command", command }]));

    if (mode !== "approved") {
      panel["packdeck.part.deny"]({ id: part.id });
      panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
      if (mode === "withdrawn-renamed") panel["packdeck.profile.rename"]({ name: "Work", nextName: "Daily" });
    }

    const schema = "https://agent-plugins.org/schemas/1.1.0/";
    const portableEntry = { PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command }] }] };
    const subcases = [
      {
        name: "schema-without-manifest-schema",
        manifest: { name: "pd-work" },
        hooksFile: { $schema: `${schema}hooks.schema.json`, ...original },
        active: false,
      },
      {
        name: "schema-with-manifest-schema-only-id-group",
        manifest: { name: "pd-work", $schema: `${schema}plugin.schema.json` },
        hooksFile: { $schema: `${schema}hooks.schema.json`, ...original, hooks: {} },
        active: false,
      },
      {
        name: "schema-with-manifest-schema-portable-hooks",
        manifest: { name: "pd-work", $schema: `${schema}plugin.schema.json` },
        hooksFile: { $schema: `${schema}hooks.schema.json`, hooks: portableEntry },
        active: true,
      },
    ];
    for (const sc of subcases) {
      const where = `${mode}:${sc.name}`;
      write(path.join(copy, "plugin.json"), JSON.stringify(sc.manifest));
      write(path.join(copy, "hooks.json"), JSON.stringify(sc.hooksFile));
      const dupKinds = panel["packdeck.hooks.list"]({}).filter((h) => h.duplicateStatus.status === "active-duplicate").map((h) => h.sourceKind).sort();
      assert.deepEqual(dupKinds, sc.active ? ["installed", "library"] : [], `hooks ${where}`);
      const dedupeHarnesses = panel["packdeck.dedupe"]({}).activeDuplicates.filter((d) => d.kind === "hook").map((d) => d.harness);
      assert.deepEqual(dedupeHarnesses, sc.active ? ["antigravity"] : [], `dedupe ${where}`);
      const agy = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
      assert.equal(agy.totals.loaded, sc.active ? 2 : 1, `loadout loaded ${where}`);
      assert.equal(agy.totals.duplicate, Number(sc.active), `loadout dup ${where}`);
    }
  }

  // 3. Outside symlink for plugins/pd-work (current and tied former) or plugins/ itself warns and keeps dedupe non-clean.
  const probe = open(t);
  if (canLinkFiles(t, probe.root)) {
    for (const profileState of ["current", "renamed"] as const) {
      const { root, homes, panel, plugin, add, allowAll, profileOn } = open(t);
      add("guard", [{ matcher: "Bash", command: "echo guard" }]);
      allowAll();
      profileOn();
      const outsideCopy = path.join(root, `outside-copy-${profileState}`);
      fs.cpSync(plugin, outsideCopy, { recursive: true });
      const original = JSON.parse(fs.readFileSync(path.join(outsideCopy, "hooks.json"), "utf8"));
      const [hookId] = Object.keys(original);
      const command: string = original[hookId].PreToolUse[0].hooks[0].command;
      write(path.join(homes.gemini, "hooks.json"), declared([{ matcher: "run_command", command }]));

      const copy = path.join(homes.gemini, "plugins", "pd-work");
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.symlinkSync(outsideCopy, copy, "dir");
      if (profileState === "renamed") {
        panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
        panel["packdeck.profile.rename"]({ name: "Work", nextName: "Daily" });
      }

      assert.deepEqual(panel["packdeck.hooks.list"]({}).filter((h) => h.duplicateStatus.status === "active-duplicate"), [], `hooks ${profileState}`);
      const dedupe = panel["packdeck.dedupe"]({});
      assert.deepEqual(dedupe.activeDuplicates.filter((d) => d.kind === "hook"), [], `dedupe dups ${profileState}`);
      assert.equal(dedupe.clean, false, `dedupe not clean ${profileState}`);
      assert.ok(dedupe.warnings.some((w) => w.path === copy && /symlink outside plugins/i.test(w.message)), `dedupe warning ${profileState}`);
      const loadout = computeLoadout(homes, homes.packdeck);
      assert.equal(loadout.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 1, `loadout loaded ${profileState}`);
      assert.ok(loadout.warnings.some((w) => w.path === copy && /reached through a link/.test(w.message)), `loadout warning ${profileState}`);
    }

    const { root, homes, panel, plugin, add, allowAll, profileOn } = open(t);
    add("guard", [{ matcher: "Bash", command: "echo guard" }]);
    allowAll();
    profileOn();
    const outsidePlugins = path.join(root, "outside-plugins");
    fs.cpSync(plugin, path.join(outsidePlugins, "pd-work"), { recursive: true });
    const pluginsDir = path.join(homes.gemini, "plugins");
    fs.symlinkSync(outsidePlugins, pluginsDir, "dir");
    const dedupeDir = panel["packdeck.dedupe"]({});
    assert.equal(dedupeDir.clean, false, "outside plugins/ symlink keeps dedupe non-clean");
    assert.ok(dedupeDir.warnings.some((w) => w.path === pluginsDir && /symlink outside/i.test(w.message)), "dedupe warns on outside plugins/ symlink");
    const loadoutDir = computeLoadout(homes, homes.packdeck);
    assert.equal(loadoutDir.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
    assert.ok(loadoutDir.warnings.some((w) => w.path === pluginsDir && /reached through a link/.test(w.message)), "loadout warns on outside plugins/ symlink");
  }
});

// Intent: when Antigravity rejects its personal hooks.json as a whole, dedupe must neither flag duplicate hooks
// within that file or against an installed plugin copy nor omit matching approved hooks from a profile's Antigravity copy.
// Rule: across all 64 combinations of Antigravity's 4 lifecycle events, 2 letter-case spellings, same or separate
// groups, enabled or disabled groups, and flat or nested handlers, Antigravity dedupe counts the valid sibling
// PreToolUse guard(s) for active duplicates, installed-copy duplicates, profile omissions and generated hooks.json
// iff the lifecycle entry is flat and the guard's group is enabled, agreeing with packdeck hooks and Loadout while
// leaving Claude Code controls unaffected.
test("bounded check: Antigravity duplicate detection and profile copy omissions ignore a personal hooks.json rejected for a nested lifecycle handler (64 combinations, installed copy, generated hooks.json, Loadout and Claude Code control)", (t) => {
  const { homes, plugin, panel, add, allowAll, profileOn, list } = open(t);
  const handler = (name: string) => ({ type: "command", command: `echo ${name}` });
  add("guard", [{ event: "PreToolUse", matcher: "Bash", command: "echo guard" }]);
  allowAll();
  profileOn();
  const [part] = list("library");
  const agyGenerated = path.join(plugin, "hooks.json");
  const agyInstalled = path.join(homes.gemini, "plugins", "pd-work");
  const own = path.join(homes.gemini, "hooks.json");
  const claudeSettings = path.join(homes.claude, "settings.json");

  let cases = 0;
  for (const event of ["Stop", "SessionStart", "PreInvocation", "PostInvocation"]) {
    for (const spelling of [event, event.toUpperCase()]) {
      for (const namedSeparately of [false, true]) {
        for (const enabled of [false, true]) {
          for (const nested of [false, true]) {
            const label = JSON.stringify({ spelling, namedSeparately, enabled, nested });
            const lifecycle = { [spelling]: [nested ? { hooks: [handler("lifecycle")] } : handler("lifecycle")] };
            const on = !nested && (enabled || namedSeparately);

            // 1. Two valid identical PreToolUse guards inside personal hooks.json (no installed copy).
            fs.rmSync(agyInstalled, { recursive: true, force: true });
            const twoGuards = { PreToolUse: [{ matcher: "run_command", hooks: [handler("guard"), handler("guard")] }] };
            const docTwo = namedSeparately
              ? { lifecycle: { ...lifecycle, enabled }, guard: twoGuards }
              : { hooks: { ...lifecycle, ...twoGuards, ...(enabled ? {} : { enabled: false }) } };
            write(own, JSON.stringify(docTwo));

            const dedupeTwo = panel["packdeck.dedupe"]({});
            const agyDupsTwo = dedupeTwo.activeDuplicates.filter((d) => d.kind === "hook" && d.harness === "antigravity");
            const agyOmissionsTwo = dedupeTwo.omissions.filter((o) => o.kind === "hook" && o.harness === "antigravity");
            assert.equal(agyDupsTwo.length, on ? 1 : 0, `self-duplicate count: ${label}`);
            assert.equal(agyOmissionsTwo.length, on ? 1 : 0, `omission count: ${label}`);
            assert.equal(dedupeTwo.warnings.filter((w) => w.path === own).length, 0, `no spurious warning: ${label}`);

            panel["packdeck.dedupe"]({ fix: true });
            const keptAfterFix = fs.existsSync(agyGenerated)
              && Object.prototype.hasOwnProperty.call(JSON.parse(fs.readFileSync(agyGenerated, "utf8")), part.id);
            assert.equal(keptAfterFix, !on, `generated hooks.json keeps pack guard iff personal guard is inactive: ${label}`);

            // 2. Single PreToolUse guard in personal hooks.json beside an installed Antigravity plugin copy.
            const oneGuard = { PreToolUse: [{ matcher: "run_command", hooks: [handler("guard")] }] };
            const docOne = namedSeparately
              ? { lifecycle: { ...lifecycle, enabled }, guard: oneGuard }
              : { hooks: { ...lifecycle, ...oneGuard, ...(enabled ? {} : { enabled: false }) } };
            write(own, JSON.stringify(docOne));
            fs.cpSync(plugin, agyInstalled, { recursive: true });
            write(path.join(agyInstalled, "hooks.json"), JSON.stringify({
              [part.id]: { PreToolUse: [{ matcher: "run_command", hooks: [handler("guard")] }] },
            }));

            const dedupeCopy = panel["packdeck.dedupe"]({});
            const agyDupsCopy = dedupeCopy.activeDuplicates.filter((d) => d.kind === "hook" && d.harness === "antigravity");
            assert.equal(agyDupsCopy.length, on ? 1 : 0, `installed-copy duplicate count: ${label}`);
            const hookDups = panel["packdeck.hooks.list"]({}).filter((h) => h.duplicateStatus.status === "active-duplicate" && h.duplicateStatus.harnesses?.includes("antigravity"));
            assert.equal(hookDups.length, on ? 2 : 0, `hooks list agreement: ${label}`);
            const agyLoadout = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
            assert.equal(agyLoadout.totals.duplicate, on ? 1 : 0, `Loadout agreement: ${label}`);
            cases++;
          }
        }
      }
    }
  }
  assert.equal(cases, 64);

  // Control: a nested Stop in ~/.claude/settings.json still leaves Claude Code and Grok Build duplicates & omissions intact.
  fs.rmSync(agyInstalled, { recursive: true, force: true });
  fs.rmSync(own, { force: true });
  const existingClaude = fs.existsSync(claudeSettings) ? JSON.parse(fs.readFileSync(claudeSettings, "utf8")) : {};
  write(claudeSettings, JSON.stringify({
    ...existingClaude,
    hooks: {
      Stop: [{ hooks: [handler("stop")] }],
      PreToolUse: [{ matcher: "Bash", hooks: [handler("guard"), handler("guard")] }],
    },
  }));
  const ctrlDedupe = panel["packdeck.dedupe"]({});
  assert.deepEqual(
    ctrlDedupe.omissions.filter((o) => o.kind === "hook").map((o) => o.harness).sort(),
    ["claude", "grok"],
    "nested Stop in ~/.claude/settings.json still omits matching pack hook for Claude Code and Grok Build",
  );
  assert.deepEqual(
    ctrlDedupe.activeDuplicates.filter((d) => d.kind === "hook").map((d) => d.harness).sort(),
    ["claude", "claude", "grok", "grok"],
    "nested Stop in ~/.claude/settings.json still reports Claude Code and Grok Build duplicates",
  );
});

// Intent: every confirmed Antigravity personal hooks.json whole-file rejection format is ignored across duplicate
// detection and profile copy omissions (for all 6 Antigravity events), while every confirmed accepted format still
// participates in duplicate detection and omits matching pack hooks from generated hooks.json.
test("bounded check: Antigravity dedupe and profile hooks.json ignore every confirmed whole-file rejection format and keep every accepted format (17 rejected formats, 8 accepted controls, all 6 Antigravity events)", (t) => {
  const { homes, plugin, panel, add, allowAll, profileOn, list } = open(t);
  const handler = (name: string) => ({ type: "command", command: `echo ${name}` });
  const packEvents: Array<{ event: string; matcher?: string; word: string }> = [
    { event: "PreToolUse", matcher: "Bash", word: "ag-pre" },
    { event: "PostToolUse", matcher: "Read", word: "ag-post" },
    { event: "SessionStart", word: "ag-session" },
    { event: "PreInvocation", word: "ag-preinv" },
    { event: "PostInvocation", word: "ag-postinv" },
    { event: "Stop", word: "ag-stop" },
  ];
  add("guard", packEvents.map(({ event, matcher, word }) => ({ event, ...(matcher ? { matcher } : {}), command: `echo ${word}` })));
  allowAll();
  profileOn();
  const libHooks = list("library");
  assert.equal(libHooks.length, 6);

  const validAll6Group = () => ({
    PreToolUse: [{ matcher: antigravityMatcher("Bash")!, hooks: [handler("ag-pre"), handler("ag-pre")] }],
    PostToolUse: [{ matcher: antigravityMatcher("Read")!, hooks: [handler("ag-post")] }],
    SessionStart: [handler("ag-session")],
    PreInvocation: [handler("ag-preinv")],
    PostInvocation: [handler("ag-postinv")],
    Stop: [handler("ag-stop")],
  });
  const baseObj = (extra: Record<string, unknown>) => JSON.stringify({ guard: validAll6Group(), ...extra });

  const cases: Array<{ name: string; content: string; rejected: boolean; invalidJson?: boolean }> = [
    // Confirmed whole-file rejection formats
    { name: "nested Stop in enabled group", content: baseObj({ bad: { Stop: [{ hooks: [handler("s")] }] } }), rejected: true },
    { name: "nested Stop in disabled group", content: baseObj({ bad: { enabled: false, Stop: [{ hooks: [handler("s")] }] } }), rejected: true },
    { name: "nested SessionStart in top-level hooks", content: JSON.stringify({ hooks: { ...validAll6Group(), SessionStart: [{ hooks: [handler("ag-session")] }] } }), rejected: true },
    { name: "http handler on Stop", content: baseObj({ bad: { Stop: [{ type: "http", url: "https://example.invalid" }] } }), rejected: true },
    { name: "http handler in PreToolUse hooks", content: baseObj({ bad: { PreToolUse: [{ hooks: [{ type: "http", url: "https://example.invalid" }] }] } }), rejected: true },
    { name: "missing command on Stop", content: baseObj({ bad: { Stop: [{ type: "command" }] } }), rejected: true },
    { name: "empty command on Stop", content: baseObj({ bad: { Stop: [{ type: "command", command: "" }] } }), rejected: true },
    { name: "numeric command on Stop", content: baseObj({ bad: { Stop: [{ type: "command", command: 7 }] } }), rejected: true },
    { name: "null command on Stop", content: baseObj({ bad: { Stop: [{ type: "command", command: null }] } }), rejected: true },
    { name: "missing command in PreToolUse hooks", content: baseObj({ bad: { PreToolUse: [{ hooks: [{ type: "command" }] }] } }), rejected: true },
    { name: "missing command in PostToolUse hooks", content: baseObj({ bad: { PostToolUse: [{ hooks: [{ type: "command", command: "" }] }] } }), rejected: true },
    { name: "top-level event array", content: baseObj({ Stop: [handler("ungrouped")] }), rejected: true },
    { name: "non-boolean enabled", content: baseObj({ bad: { enabled: "no", Stop: [handler("s")] } }), rejected: true },
    { name: "line comment JSONC", content: `// comment\n${JSON.stringify({ guard: validAll6Group() })}`, rejected: true, invalidJson: true },
    { name: "trailing comma JSONC", content: `${JSON.stringify({ guard: validAll6Group() }).slice(0, -1)},}`, rejected: true, invalidJson: true },
    { name: "broken JSON", content: "{", rejected: true, invalidJson: true },
    { name: "top-level JSON array", content: JSON.stringify([validAll6Group()]), rejected: true },
    // Accepted controls
    { name: "flat Stop control", content: baseObj({ finish: { Stop: [handler("extra-stop")] } }), rejected: false },
    { name: "flat Stop with unused hooks list", content: baseObj({ finish: { Stop: [{ ...handler("extra-stop"), hooks: [handler("unused")] }] } }), rejected: false },
    { name: "blank command on Stop", content: baseObj({ finish: { Stop: [{ type: "command", command: " " }] } }), rejected: false },
    { name: "flat PreToolUse sibling", content: baseObj({ extra: { PreToolUse: [handler("flat-tool")] } }), rejected: false },
    { name: "unknown Notification event", content: baseObj({ extra: { Notification: [{ hooks: [handler("n")] }] } }), rejected: false },
    { name: "snake-case pre_invocation event", content: baseObj({ extra: { pre_invocation: [{ hooks: [handler("sn")] }] } }), rejected: false },
    { name: "disabled valid sibling group", content: baseObj({ off: { enabled: false, Stop: [handler("off-stop")] } }), rejected: false },
    { name: "Go case-insensitive Command with null lowercase command", content: baseObj({ finish: { Stop: [{ type: "command", Command: "echo ok", command: null }] } }), rejected: false },
  ];

  const own = path.join(homes.gemini, "hooks.json");
  const agyGenerated = path.join(plugin, "hooks.json");
  const agyInstalled = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, agyInstalled, { recursive: true });
  const baselineGenerated = fs.readFileSync(agyGenerated, "utf8");
  assert.equal(Object.keys(JSON.parse(baselineGenerated)).length, 6);

  for (const { name, content, rejected, invalidJson } of cases) {
    // Copy baseline installed plugin (all 6 hooks) before each case.
    write(path.join(agyInstalled, "hooks.json"), baselineGenerated);
    write(own, content);

    const dedupe = panel["packdeck.dedupe"]({});
    const agyDups = dedupe.activeDuplicates.filter((d) => d.kind === "hook" && d.harness === "antigravity");
    const agyOmissions = dedupe.omissions.filter((o) => o.kind === "hook" && o.harness === "antigravity");
    const fileWarnings = dedupe.warnings.filter((w) => w.path === own);

    if (rejected) {
      assert.equal(agyDups.length, 0, `zero active duplicates for rejected case: ${name}`);
      assert.equal(agyOmissions.length, 0, `zero omissions for rejected case: ${name}`);
      assert.equal(fileWarnings.length, invalidJson ? 1 : 0, `warning policy for rejected case: ${name}`);
    } else {
      // 1 self-duplicate on PreToolUse + 6 duplicates against the installed Antigravity copy.
      assert.equal(agyDups.length, 7, `expected 7 active duplicates (1 self + 6 installed copy) for accepted case: ${name}`);
      assert.equal(agyOmissions.length, 6, `all 6 Antigravity hooks omitted for accepted case: ${name}`);
      assert.equal(fileWarnings.length, 0, `no warning for accepted case: ${name}`);
    }

    // Remove installed copy and verify dedupe --fix writes or omits generated hooks.json accordingly.
    fs.rmSync(path.join(agyInstalled, "hooks.json"), { force: true });
    panel["packdeck.dedupe"]({ fix: true });
    if (rejected) {
      assert.equal(fs.existsSync(agyGenerated), true, `generated hooks.json kept for rejected case: ${name}`);
      assert.equal(Object.keys(JSON.parse(fs.readFileSync(agyGenerated, "utf8"))).length, 6, `all 6 hooks kept for rejected case: ${name}`);
    } else {
      assert.equal(fs.existsSync(agyGenerated), false, `generated hooks.json omitted when all 6 hooks covered for accepted case: ${name}`);
    }

    // Hooks list agrees: zero Antigravity active/inactive duplicates when rejected.
    const hooksList = panel["packdeck.hooks.list"]({});
    const agyLibDups = hooksList.filter((h) => h.sourceKind === "library" && h.duplicateStatus.harnesses?.includes("antigravity"));
    assert.equal(agyLibDups.length, rejected ? 0 : 6, `library hook duplicate agreement: ${name}`);
  }
});

// Intent: a hook in Claude Code's settings.json or settings.local.json whose event name Claude Code ignores, such as
// Posttooluse, no longer makes Packdeck leave out a pack's approved hook on the accepted spelling or mark it as already
// loaded, and a Grok Build settings hook on a spelling Grok Build ignores does the same for Grok Build; documented
// aliases still count and unknown events stay as they are.
// Rule: for every documented Claude Code or Grok Build hook event, a settings hook in Claude Code's settings.json or
// settings.local.json, Grok Build's ~/.grok/hooks/*.json or ~/.grok/config.toml, or shared ~/.cursor/hooks.json makes
// Packdeck leave out a matching approved pack hook or mark it as already loaded for that agent if and only if that
// agent accepts the written event spelling (including documented Grok Build aliases), while unknown events stay as
// they are.
test("bounded check: ignored settings hook event spellings never hide approved pack hooks or mark duplicates for Claude Code or Grok Build, while documented aliases and unknown events stay intact (35 Claude events, 54 Grok spellings, all settings files, disabled-hooks alignment, standby and after-switch)", async (t) => {
  // Independent tables from https://code.claude.com/docs/en/hooks (35 events) and Grok Build 2.0.15
  // (test/grok-loader-oracle.ts: 54 accepted spellings across 15 canonical events / 16 PascalCase names + Cursor aliases).
  const CLAUDE_DOC = new Set([
    "SessionStart", "Setup", "UserPromptSubmit", "UserPromptExpansion", "PreSkillShellCommand",
    "PreToolUse", "PermissionRequest", "PermissionDenied", "PostToolUse", "PostToolUseFailure",
    "PostToolBatch", "Notification", "MessageDisplay", "SubagentStart", "SubagentStop",
    "TaskCreated", "TaskCompleted", "Stop", "StopFailure", "Interrupt", "TeammateIdle",
    "InstructionsLoaded", "ConfigChange", "CwdChanged", "DirectoryAdded", "FileChanged",
    "WorktreeCreate", "WorktreeRemove", "PreCompact", "PostCompact", "PreModelSwitch",
    "PostModelSwitch", "Elicitation", "ElicitationResult", "SessionEnd",
  ]);
  const GROK_CORE_SPELLINGS: ReadonlyArray<readonly [pascal: string, accepted: readonly string[]]> = [
    ["SessionStart", ["session_start", "SessionStart", "sessionStart"]],
    ["UserPromptSubmit", ["user_prompt_submit", "UserPromptSubmit"]],
    ["PreToolUse", ["pre_tool_use", "PreToolUse", "preToolUse"]],
    ["PostToolUse", ["post_tool_use", "PostToolUse", "postToolUse"]],
    ["PostToolUseFailure", ["post_tool_use_failure", "PostToolUseFailure", "postToolUseFailure"]],
    ["Stop", ["stop", "Stop"]],
    ["StopFailure", ["stop_failure", "StopFailure", "stopFailure"]],
    ["StopCancelled", ["stop_cancelled", "StopCancelled", "stopCancelled"]],
    ["Notification", ["notification", "Notification"]],
    ["PermissionDenied", ["permission_denied", "PermissionDenied", "permissionDenied"]],
    ["SubagentStart", ["subagent_start", "SubagentStart", "subagentStart"]],
    ["SubagentStop", ["subagent_stop", "SubagentStop", "subagentStop"]],
    ["SubagentEnd", ["subagent_end", "SubagentEnd", "subagentEnd"]],
    ["PreCompact", ["pre_compact", "PreCompact", "preCompact"]],
    ["PostCompact", ["post_compact", "PostCompact", "postCompact"]],
    ["SessionEnd", ["session_end", "SessionEnd", "sessionEnd"]],
  ];
  const GROK_CURSOR_ALIASES = [
    "beforeSubmitPrompt",
    "beforeShellExecution", "beforeMCPExecution", "beforeReadFile",
    "afterShellExecution", "afterMCPExecution", "afterFileEdit", "afterAgentResponse", "afterAgentThought",
  ] as const;
  const GROK_ACCEPTED = new Set([
    ...GROK_CORE_SPELLINGS.flatMap(([, accepted]) => accepted),
    ...GROK_CURSOR_ALIASES,
  ]);
  assert.equal(CLAUDE_DOC.size, 35);
  assert.equal(GROK_ACCEPTED.size, 54);

  const wrongCaseOf = (event: string) =>
    /[A-Z]/.test(event.slice(1)) ? event[0] + event.slice(1).toLowerCase() : event.toUpperCase();
  const snakeOf = (event: string) => event.replace(/(?<!^)([A-Z])/g, "_$1").toLowerCase();
  const kebabOf = (event: string) => {
    const snake = snakeOf(event);
    return snake.includes("_") ? snake.replaceAll("_", "-") : `${snake.slice(0, 2)}-${snake.slice(2)}`;
  };
  const unknownEvents = ["CustomEvent", "BeforeTool", "AfterTool", "PreInvocation", "PostInvocation"];

  for (const fileName of ["settings.json", "settings.local.json"] as const) {
    await t.test(`Claude Code ${fileName}: all 35 documented events ignored vs exact, shared Grok alias asymmetry, and unknown events`, (t) => {
      const box = open(t);
      const settingsPath = path.join(box.homes.claude, fileName);
      const allClaude = [...CLAUDE_DOC];
      const packHooks: Hook[] = [
        ...allClaude.map((event) => ({ event, matcher: "Wrong", command: `echo w-${event}` })),
        ...allClaude.map((event) => ({ event, matcher: "Snake", command: `echo s-${event}` })),
        ...allClaude.map((event) => ({ event, matcher: "Kebab", command: `echo k-${event}` })),
        ...allClaude.map((event) => ({ event, matcher: "Pad", command: `echo p-${event}` })),
        ...unknownEvents.map((event) => ({ event, matcher: "Unk", command: `echo u-${event}` })),
        // Cross-agent boundary: documented in Grok only (unknown in Claude).
        { event: "StopCancelled", matcher: "CrossGrok", command: "echo cross-stopcancelled" },
        { event: "SubagentEnd", matcher: "CrossGrok", command: "echo cross-subagentend" },
      ];
      box.add("guard", packHooks);
      box.allowAll();

      // 1. Write ignored Claude spellings (wrong-case, snake_case, kebab-case, padded) plus two identical
      // ignored settings entries (to check self-duplicate suppression) and cross-agent unknown controls.
      const ignoredSettings: Hook[] = [
        ...allClaude.map((event) => ({ event: wrongCaseOf(event), matcher: "Wrong", command: `echo w-${event}` })),
        ...allClaude.map((event) => ({ event: snakeOf(event), matcher: "Snake", command: `echo s-${event}` })),
        ...allClaude.map((event) => ({ event: kebabOf(event), matcher: "Kebab", command: `echo k-${event}` })),
        ...allClaude.map((event) => ({ event: ` ${event} `, matcher: "Pad", command: `echo p-${event}` })),
        { event: "Posttooluse", matcher: "Self", command: "echo self-ignored" },
        { event: "Posttooluse", matcher: "Self", command: "echo self-ignored" },
        ...unknownEvents.map((event) => ({ event, matcher: "Unk", command: `echo u-${event}` })),
        { event: "Stopcancelled", matcher: "CrossGrok", command: "echo cross-stopcancelled" },
        { event: "Subagentend", matcher: "CrossGrok", command: "echo cross-subagentend" },
      ];
      write(settingsPath, declared(ignoredSettings));
      box.profileOn();

      const claudePlugin = JSON.parse(fs.readFileSync(path.join(box.plugin, "hooks", "hooks.json"), "utf8")).hooks as Record<string, Array<{ matcher?: string }>>;
      const grokPluginPath = path.join(box.homes.grok, "plugins", "pd-work", "hooks", "hooks.json");
      const grokPlugin = JSON.parse(fs.readFileSync(grokPluginPath, "utf8")).hooks as Record<string, Array<{ matcher?: string }>>;
      const hasMatcher = (hooksMap: Record<string, Array<{ matcher?: string }>>, event: string, matcher: string) =>
        (hooksMap[event] ?? []).some((group) => group.matcher === matcher);

      const dedupe = box.panel["packdeck.dedupe"]({});
      assert.deepEqual(
        dedupe.activeDuplicates.filter((d) => d.kind === "hook"),
        [],
        `zero active hook duplicates for ignored spellings in ${fileName}`,
      );

      const libRows = box.list("library");
      const instRows = box.list("installed");
      for (const row of instRows.filter((r) => r.matcher === "Self")) {
        assert.deepEqual(row.duplicateStatus, { status: "unique" }, `two Posttooluse entries do not self-duplicate (${fileName})`);
      }

      for (const event of allClaude) {
        for (const matcher of ["Wrong", "Snake", "Kebab", "Pad"] as const) {
          assert.equal(hasMatcher(claudePlugin, event, matcher), true, `Claude keeps ${event}:${matcher} (${fileName})`);
          const row = libRows.find((r) => r.rawEvent === event && r.matcher === matcher)!;
          assert.equal(row.duplicateStatus.harnesses?.includes("claude") ?? false, false, `Claude never marks ${event}:${matcher} duplicate (${fileName})`);
        }
        // Grok Build reads ~/.claude/settings*.json too: snake_case of a Grok event IS a documented Grok alias,
        // while wrong-case / kebab / padded of a Grok event is ignored by Grok.
        const grokTakesSnake = GROK_ACCEPTED.has(snakeOf(event));
        const grokDocumented = GROK_ACCEPTED.has(event);
        const grokOmitsSnake = grokTakesSnake || !grokDocumented;
        assert.equal(hasMatcher(grokPlugin, event, "Snake"), !grokOmitsSnake, `Grok Snake ${event} (${fileName})`);
        const snakeRow = libRows.find((r) => r.rawEvent === event && r.matcher === "Snake")!;
        assert.equal(snakeRow.duplicateStatus.harnesses?.includes("grok") ?? false, grokOmitsSnake, `Grok Snake dup status ${event} (${fileName})`);
        if (grokDocumented) {
          for (const matcher of ["Wrong", "Kebab", "Pad"] as const) {
            assert.equal(hasMatcher(grokPlugin, event, matcher), true, `Grok keeps ${event}:${matcher} (${fileName})`);
            const row = libRows.find((r) => r.rawEvent === event && r.matcher === matcher)!;
            assert.equal(row.duplicateStatus.harnesses?.includes("grok") ?? false, false, `Grok ignores ${event}:${matcher} (${fileName})`);
          }
        } else {
          // Events documented in Claude only (e.g. PermissionRequest) are unknown to Grok and stay untouched there.
          assert.equal(hasMatcher(grokPlugin, event, "Wrong"), false, `Grok leaves unknown ${event} alone (${fileName})`);
        }
      }

      // Unknown events stay as they are in both Claude and Grok.
      for (const event of unknownEvents) {
        assert.equal(hasMatcher(claudePlugin, event, "Unk"), false, `Claude still omits unknown ${event} (${fileName})`);
        assert.equal(hasMatcher(grokPlugin, event, "Unk"), false, `Grok still omits unknown ${event} (${fileName})`);
        const row = libRows.find((r) => r.rawEvent === event && r.matcher === "Unk")!;
        assert.deepEqual(row.duplicateStatus.harnesses?.slice().sort(), ["claude", "grok"]);
      }

      // Cross-agent boundary: Stopcancelled / Subagentend are unknown to Claude (so Claude still treats them as matching
      // StopCancelled / SubagentEnd) while Grok ignores them (so Grok keeps the approved pack hooks).
      for (const event of ["StopCancelled", "SubagentEnd"] as const) {
        assert.equal(hasMatcher(claudePlugin, event, "CrossGrok"), false, `Claude leaves unknown ${event} alone (${fileName})`);
        assert.equal(hasMatcher(grokPlugin, event, "CrossGrok"), true, `Grok ignores wrong-case ${event} (${fileName})`);
        const row = libRows.find((r) => r.rawEvent === event && r.matcher === "CrossGrok")!;
        assert.deepEqual(row.duplicateStatus.harnesses, ["claude"], `only Claude omits ${event} (${fileName})`);
      }

      // 2. Exact control: exact PascalCase spellings in settings still omit all 35 Claude pack hooks and self-duplicate.
      const exactSettings: Hook[] = [
        ...allClaude.map((event) => ({ event, matcher: "Wrong", command: `echo w-${event}` })),
        { event: "PostToolUse", matcher: "Self", command: "echo self-exact" },
        { event: "PostToolUse", matcher: "Self", command: "echo self-exact" },
      ];
      write(settingsPath, declared(exactSettings));
      box.panel["packdeck.dedupe"]({ fix: true });
      const exactClaude = JSON.parse(fs.readFileSync(path.join(box.plugin, "hooks", "hooks.json"), "utf8")).hooks as Record<string, Array<{ matcher?: string }>>;
      for (const event of allClaude) {
        assert.equal(hasMatcher(exactClaude, event, "Wrong"), false, `exact ${event} still omits for Claude (${fileName})`);
      }
      const exactDups = box.panel["packdeck.dedupe"]({}).activeDuplicates.filter((d) => d.kind === "hook" && d.harness === "claude");
      assert.equal(exactDups.length, 1, `two exact PostToolUse settings hooks still self-duplicate in Claude (${fileName})`);
    });
  }

  await t.test("Grok Build ~/.grok/hooks/*.json, ~/.grok/config.toml, and ~/.cursor/hooks.json: all 54 accepted spellings, ignored spellings, disabled-hooks alignment, and hookIds isolation", (t) => {
    const box = open(t);
    const grokJson = path.join(box.homes.grok, "hooks", "own.json");
    const grokToml = path.join(box.homes.grok, "config.toml");
    const cursorJson = path.join(box.homes.cursor, "hooks.json");

    // Pack holds one hook per accepted Grok core spelling (45) + unknown controls (5) + Cursor-test hook.
    const coreCases = GROK_CORE_SPELLINGS.flatMap(([pascal, accepted]) =>
      accepted.map((spelling, idx) => ({ pascal, spelling, matcher: `G${pascal}${idx}`, command: `echo g-${spelling}` })),
    );
    assert.equal(coreCases.length, 45);
    const ignoredGrokSpellings = [
      ["PostToolUse", "Posttooluse"],
      ["PostToolUse", "POST_TOOL_USE"],
      ["PostToolUse", "post-tool-use"],
      ["PostToolUse", " PostToolUse "],
      ["PostToolUse", " post_tool_use "],
      ["UserPromptSubmit", "userPromptSubmit"],
      ["Stop", "STOP"],
      ["StopCancelled", "Stopcancelled"],
      ["SubagentEnd", "Subagentend"],
      ["SubagentStop", "Subagentstop"],
      ["Notification", "NOTIFICATION"],
      ["PermissionDenied", "Permissiondenied"],
    ] as const;

    box.add("guard", [
      ...coreCases.map(({ pascal, matcher, command }) => ({ event: pascal, matcher, command })),
      ...ignoredGrokSpellings.map(([pascal], idx) => ({ event: pascal, matcher: `Ign${idx}`, command: `echo ign-${idx}` })),
      ...unknownEvents.map((event) => ({ event, matcher: "Unk", command: `echo u-${event}` })),
      { event: "PostToolUse", matcher: "CursorIgn", command: "echo cursor-ign" },
      { event: "PostToolUse", matcher: "CursorOk", command: "echo cursor-ok" },
      { event: "PostToolUse", matcher: "DisOff", command: "echo grok-disabled-zero" },
      { event: "PostToolUse", matcher: "DisOn", command: "echo grok-enabled-one" },
      { event: "PreToolUse", matcher: "TomlDisOff", command: "echo toml-disabled-zero" },
      { event: "PreToolUse", matcher: "TomlDisOn", command: "echo toml-enabled-one" },
    ]);
    box.allowAll();

    // 1. Test ~/.grok/hooks/own.json with all 45 accepted core spellings, all 9 Cursor aliases (paired twice for
    // self-duplicate check), ignored spellings (including wrong-case Cursor aliases), unknown events, AND
    // disabled-hooks alignment when an ignored event precedes disabled valid group 0 and enabled valid group 1.
    const jsonHooks: Record<string, unknown[]> = {};
    const pushGroup = (event: string, matcher: string | undefined, command: string) => {
      (jsonHooks[event] ??= []).push({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command }] });
    };
    // Put ignored Posttooluse FIRST in the file before valid PostToolUse groups!
    pushGroup("Posttooluse", "DisOff", "echo grok-disabled-zero");
    for (const [, spelling] of ignoredGrokSpellings) {
      const idx = ignoredGrokSpellings.findIndex(([, s]) => s === spelling);
      pushGroup(spelling, `Ign${idx}`, `echo ign-${idx}`);
    }
    for (const { spelling, matcher, command } of coreCases) pushGroup(spelling, matcher, command);
    for (const alias of GROK_CURSOR_ALIASES) {
      pushGroup(alias, `Alias${alias}`, `echo alias-${alias}`);
      pushGroup(alias, `Alias${alias}`, `echo alias-${alias}`);
      const wrongAlias = alias[0].toUpperCase() + alias.slice(1);
      pushGroup(wrongAlias, `BadAlias${alias}`, `echo bad-alias-${alias}`);
      pushGroup(wrongAlias, `BadAlias${alias}`, `echo bad-alias-${alias}`);
    }
    for (const event of unknownEvents) pushGroup(event, "Unk", `echo u-${event}`);
    write(grokJson, JSON.stringify({ hooks: jsonHooks }, null, 2));

    // Separate file for disabled-hooks alignment: ignored Posttooluse precedes valid PostToolUse group 0
    // (disabled in ~/.grok/disabled-hooks) and valid PostToolUse group 1 (enabled).
    write(path.join(box.homes.grok, "hooks", "dis.json"), JSON.stringify({
      hooks: {
        Posttooluse: [{ matcher: "DisOff", hooks: [{ type: "command", command: "echo grok-disabled-zero" }] }],
        PostToolUse: [
          { matcher: "DisOff", hooks: [{ type: "command", command: "echo grok-disabled-zero" }] },
          { matcher: "DisOn", hooks: [{ type: "command", command: "echo grok-enabled-one" }] },
        ],
      },
    }, null, 2));

    // 2. Test ~/.grok/config.toml with ignored event before disabled valid group 0 and enabled valid group 1.
    write(grokToml, [
      "[[hooks.Pretooluse]]",
      'matcher = "TomlDisOff"',
      "[[hooks.Pretooluse.hooks]]",
      'type = "command"',
      'command = "echo toml-disabled-zero"',
      "",
      "[[hooks.PreToolUse]]",
      'matcher = "TomlDisOff"',
      "[[hooks.PreToolUse.hooks]]",
      'type = "command"',
      'command = "echo toml-disabled-zero"',
      "",
      "[[hooks.PreToolUse]]",
      'matcher = "TomlDisOn"',
      "[[hooks.PreToolUse.hooks]]",
      'type = "command"',
      'command = "echo toml-enabled-one"',
      "",
    ].join("\n"));

    // Disable only group 0 in dis.json and group 0 in config.toml.
    write(path.join(box.homes.grok, "disabled-hooks"), [
      "global/dis:post_tool_use[0].hooks[0]",
      "user:pre_tool_use[0].hooks[0]",
      "",
    ].join("\n"));

    // 3. Test shared ~/.cursor/hooks.json with two identical ignored Posttooluse entries (so Cursor marks them
    // active-duplicate in Cursor, exposing any Reading/hookIds leak to the library pack row) and accepted post_tool_use.
    write(cursorJson, declared([
      { event: "Posttooluse", matcher: "CursorIgn", command: "echo cursor-ign" },
      { event: "Posttooluse", matcher: "CursorIgn", command: "echo cursor-ign" },
      { event: "post_tool_use", matcher: "CursorOk", command: "echo cursor-ok" },
    ]));

    box.profileOn();
    const grokPlugin = JSON.parse(fs.readFileSync(path.join(box.homes.grok, "plugins", "pd-work", "hooks", "hooks.json"), "utf8")).hooks as Record<string, Array<{ matcher?: string }>>;
    const hasGrok = (event: string, matcher: string) => (grokPlugin[event] ?? []).some((g) => g.matcher === matcher);

    // Every one of the 45 accepted core spellings omitted its pack hook in Grok.
    for (const { pascal, spelling, matcher } of coreCases) {
      assert.equal(hasGrok(pascal, matcher), false, `accepted Grok spelling ${spelling} omits ${pascal}`);
    }
    // Every ignored Grok spelling kept its pack hook in Grok.
    for (let idx = 0; idx < ignoredGrokSpellings.length; idx += 1) {
      const [pascal, spelling] = ignoredGrokSpellings[idx];
      assert.equal(hasGrok(pascal, `Ign${idx}`), true, `ignored Grok spelling ${JSON.stringify(spelling)} keeps ${pascal}`);
    }
    // Unknown events stayed untouched (still omitted).
    for (const event of unknownEvents) {
      assert.equal(hasGrok(event, "Unk"), false, `unknown ${event} stays untouched in Grok`);
    }
    // disabled-hooks alignment: disabled group 0 keeps pack hook, enabled group 1 omits pack hook (both JSON and TOML).
    assert.equal(hasGrok("PostToolUse", "DisOff"), true, "disabled valid JSON group keeps pack hook despite preceding ignored Posttooluse");
    assert.equal(hasGrok("PostToolUse", "DisOn"), false, "enabled valid JSON group still omits pack hook despite preceding ignored Posttooluse");
    assert.equal(hasGrok("PreToolUse", "TomlDisOff"), true, "disabled valid TOML group keeps pack hook despite preceding ignored Pretooluse");
    assert.equal(hasGrok("PreToolUse", "TomlDisOn"), false, "enabled valid TOML group still omits pack hook despite preceding ignored Pretooluse");

    // Shared ~/.cursor/hooks.json: ignored Posttooluse keeps pack hook & isolates hookIds; accepted post_tool_use omits it.
    assert.equal(hasGrok("PostToolUse", "CursorIgn"), true, "ignored Posttooluse in ~/.cursor/hooks.json keeps Grok pack hook");
    assert.equal(hasGrok("PostToolUse", "CursorOk"), false, "accepted post_tool_use in ~/.cursor/hooks.json omits Grok pack hook");

    const libRows = box.list("library");
    const instRows = box.list("installed");
    const cursorIgnPack = libRows.find((r) => r.matcher === "CursorIgn")!;
    const cursorIgnInsts = instRows.filter((r) => r.matcher === "CursorIgn");
    assert.equal(cursorIgnInsts.length, 2);
    assert.deepEqual(cursorIgnPack.duplicateStatus, { status: "unique" }, "pack row beside ~/.cursor/hooks.json Posttooluse stays unique");
    for (const cursorIgnInst of cursorIgnInsts) {
      assert.equal(cursorIgnInst.duplicateStatus.harnesses?.includes("grok") ?? false, false, "cursor Posttooluse row not dup in grok");
      assert.equal(cursorIgnInst.duplicateStatus.hookIds?.includes(cursorIgnPack.id) ?? false, false, "cursor Posttooluse hookIds does not include pack row");
    }
    const cursorOkPack = libRows.find((r) => r.matcher === "CursorOk")!;
    assert.deepEqual([cursorOkPack.duplicateStatus.status, cursorOkPack.duplicateStatus.harnesses], ["inactive-duplicate", ["grok"]]);

    // All 9 Cursor aliases still self-duplicate in Grok, while all 9 wrong-case Cursor aliases do NOT!
    const grokActiveDups = box.panel["packdeck.dedupe"]({}).activeDuplicates.filter((d) => d.kind === "hook" && d.harness === "grok");
    assert.equal(grokActiveDups.length, GROK_CURSOR_ALIASES.length, "exactly the 9 accepted Cursor aliases self-duplicate in Grok");
    for (const alias of GROK_CURSOR_ALIASES) {
      const okRows = instRows.filter((r) => r.matcher === `Alias${alias}`);
      assert.equal(okRows.length, 2);
      assert.ok(okRows.every((r) => r.duplicateStatus.status === "active-duplicate" && r.duplicateStatus.harnesses?.includes("grok")), `accepted Cursor alias ${alias} active-duplicate`);
      const badRows = instRows.filter((r) => r.matcher === `BadAlias${alias}`);
      assert.equal(badRows.length, 2);
      assert.ok(badRows.every((r) => r.duplicateStatus.status === "unique"), `wrong-case Cursor alias ${alias} stays unique`);
    }

    // Verify ignored TOML hooks in ~/.grok/config.toml never self-duplicate either.
    write(grokToml, [
      "[[hooks.Posttooluse]]",
      'matcher = "TomlSelf"',
      "[[hooks.Posttooluse.hooks]]",
      'type = "command"',
      'command = "echo toml-self-ignored"',
      "",
      "[[hooks.Posttooluse]]",
      'matcher = "TomlSelf"',
      "[[hooks.Posttooluse.hooks]]",
      'type = "command"',
      'command = "echo toml-self-ignored"',
      "",
    ].join("\n"));
    const tomlSelfRows = box.list("installed").filter((r) => r.matcher === "TomlSelf");
    assert.equal(tomlSelfRows.length, 2);
    assert.ok(tomlSelfRows.every((r) => r.duplicateStatus.status === "unique"), "ignored TOML hooks never self-duplicate");
  });

  await t.test("after-switch-on settings additions and direct-script standby (non-Windows)", (t) => {
    const after = open(t);
    after.add("guard", [
      { event: "PostToolUse", matcher: "ClaudeJson", command: "echo after-cj" },
      { event: "Stop", matcher: "ClaudeLocal", command: "echo after-cl" },
      { event: "PostToolUse", matcher: "GrokJson", command: "echo after-gj" },
      { event: "SubagentEnd", matcher: "GrokToml", command: "echo after-gt" },
      { event: "PostToolUse", matcher: "CursorJson", command: "echo after-cur" },
    ]);
    after.allowAll();
    after.profileOn();
    write(path.join(after.homes.claude, "settings.json"), declared([{ event: "Posttooluse", matcher: "ClaudeJson", command: "echo after-cj" }]));
    write(path.join(after.homes.claude, "settings.local.json"), declared([{ event: "STOP", matcher: "ClaudeLocal", command: "echo after-cl" }]));
    write(path.join(after.homes.grok, "hooks", "own.json"), declared([{ event: "POST_TOOL_USE", matcher: "GrokJson", command: "echo after-gj" }]));
    write(path.join(after.homes.grok, "config.toml"), [
      "[[hooks.Subagentend]]",
      'matcher = "GrokToml"',
      "[[hooks.Subagentend.hooks]]",
      'type = "command"',
      'command = "echo after-gt"',
      "",
    ].join("\n"));
    write(path.join(after.homes.cursor, "hooks.json"), declared([{ event: "Posttooluse", matcher: "CursorJson", command: "echo after-cur" }]));

    assert.deepEqual(after.reported(), [], "dedupe stays clean after adding ignored spellings across all 5 files");
    for (const row of [...after.list("library"), ...after.list("installed")]) {
      assert.deepEqual(row.duplicateStatus, { status: "unique" }, `row stays unique after switch-on: ${row.sourceKind}:${row.matcher}`);
    }

    if (process.platform !== "win32") {
      const direct = open(t);
      const script = "#!/usr/bin/env sh\nexit 0\n";
      const ownScript = path.join(direct.home, "check.sh");
      write(ownScript, script);
      write(path.join(direct.homes.claude, "settings.json"), declared([{ event: "Posttooluse", command: `"${ownScript}" --strict` }]));
      write(path.join(direct.homes.grok, "hooks", "own.json"), declared([{ event: "POST_TOOL_USE", command: `"${ownScript}" --strict` }]));
      direct.add("guard", [{ event: "PostToolUse", command: `"${ROOT}/check.sh" --strict` }], { "check.sh": script });
      direct.allowAll();
      direct.profileOn();
      for (const [label, file] of [
        ["claude", path.join(direct.plugin, "hooks", "hooks.json")],
        ["grok", path.join(direct.homes.grok, "plugins", "pd-work", "hooks", "hooks.json")],
      ] as const) {
        const text = fs.readFileSync(file, "utf8");
        assert.ok(text.includes("check.sh"), `pack script reaches ${label} plugin beside ignored direct start`);
        assert.ok(!text.includes('p="${PATH}:'), `pack script runs plainly (not standby) in ${label} beside ignored direct start`);
      }
      assert.deepEqual(direct.reported(), [], "no duplicate beside ignored direct start");
      assert.ok([...direct.list("library"), ...direct.list("installed")].every((r) => r.duplicateStatus.status === "unique"));
    }
  });
});
