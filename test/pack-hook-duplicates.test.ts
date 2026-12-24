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
import { shellVariables } from "../src/hook-home.ts";
import { defaultHomes, entityAllowRoots, homesFromEnv } from "../src/paths.ts";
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
  let checked = 0, same = 0;
  for (const name of ["plain", "First $& O'Last"]) {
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

// Intent: on Windows a pack's hook is left out of Claude Code's plugin only when the settings' copy of it will start, since a
// hook that runs twice is better than one that never runs. Rule: it is left out exactly when the hook's shell is known to
// start the script: Git Bash when it is installed and nothing names another home folder, or PowerShell when the hook asks
// for it. Grok Build reads the same settings in a shell of its own.
test("bounded check: on Windows a pack's hook is left out for Claude Code alone, and only where the shell its settings hook gets starts that script (16 setups, 4 shell settings, 12 commands)", (t) => {
  const at = ".claude/hooks/check.mjs", back = at.replaceAll("/", "\\"), script = 'console.log(["ran", ...process.argv.slice(2)].join(" "));\n';
  // Whether Git Bash starts the script, then whether Windows PowerShell does, in a home whose name holds a space.
  const commands: [command: string, bash: boolean, powershell: boolean, words?: string][] = [
    [`node ~/${at}`, true, false], [`node "$HOME/${at}"`, true, true], [`node "\${HOME}/${at}"`, true, true], [`node "$HOME"/${at}`, true, false],
    [`node $HOME/${at}`, false, true], [`"node" "$HOME/${at}"`, true, false], [`node "~/${at}"`, false, false], [`node '~/${at}'`, false, false],
    [`node '$HOME/${at}'`, false, false], [`node ~/${back}`, false, false], [`node "$HOME\\${back}"`, false, true],
    [`node "$HOME/${at}"`, true, false, " --strict @all"],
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
  const setups: { name: string; env?: Record<string, string>; settings?: Record<string, string>; local?: Record<string, string>; bash?: false; powershell?: false }[] = [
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
      return env;
    });
    // Off Windows these are files whose names hold backslashes.
    for (const file of [`${home}/${at}`, `${home}/${back}`, `${home}\\${back}`]) write(file, script);
    if (process.platform === "win32" && setup === setups[0]) {
      const real = computerPath.split(path.delimiter).map((folder) => path.join(folder, "..", "bin", "bash.exe")).find((file) => fs.existsSync(file));
      assert.ok(real, "this check asks the Git Bash of the Git for Windows on PATH");
      const env = { ...process.env, ...own(home), HOME: home, USERPROFILE: home, PATH: [path.dirname(process.execPath), computerPath].join(path.delimiter) };
      const ran = (program: string, args: string[], words: string) => spawnSync(program, args, { cwd: homes.claude, env, encoding: "utf8" }).stdout.trim() === `ran${words}`;
      for (const [command, inBash, inPowerShell, words = " --strict"] of commands) {
        // Git Bash may open a quoted path with backslashes too, which Packdeck does not count on.
        if (!command.startsWith('node "$HOME\\')) assert.equal(ran(real, ["-c", `${command}${words}`], words), inBash, `Git Bash: ${command}`);
        assert.equal(ran("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `${command}${words}`], words), inPowerShell, `Windows PowerShell: ${command}`);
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
  // Git Bash starts the script from 6 of the 12 commands and is known in 4 setups, for 2 of the shell settings.
  // PowerShell starts it from 4 and is known in 12 setups.
  assert.deepEqual([setups.length * entries.length, left], [16 * 4 * 12, 4 * 2 * 6 + 12 * 4]);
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
  const { root, home, bin, homes, add, allowAll, profileOn } = open(t);
  const script = "exit 0\n", own = path.join(home, "my hooks", "check.sh"), mine = path.join(homes.grok, "hooks", "mine.json");
  add("guard", [{ matcher: "Bash", command: "echo hi" }, { matcher: "Grep", command: `sh "${ROOT}/check.sh"` }], { "check.sh": script });
  allowAll();
  profileOn();
  write(own, script);
  fs.symlinkSync(bin, path.join(home, "linked"), "junction");
  const plugin = path.join(homes.grok, "plugins", "pd-work"), said = path.join(root, "inspect.json"), grok = path.join(root, process.platform === "win32" ? "grok.cmd" : "grok.sh");
  write(grok, process.platform === "win32" ? `@echo off\r\ntype "${said}"\r\n` : `#!/bin/sh\nwhile IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < '${said}'\n`);
  for (const [program, folder] of [["echo", home], ...(process.platform === "win32" ? [] : [["~/linked/echo", "$HOME"]])]) {
    write(mine, declared([{ matcher: "Grep", command: `sh "${folder}/my hooks/check.sh"` }]));
    write(said, JSON.stringify({
      hooks: [
        { event: "pre_tool_use", matcher: "Bash", hookType: "command", target: `${program} hi`, source: { type: "user", path: homes.claude } },
        { event: "(plugin)", matcher: null, hookType: "file", target: path.join(plugin, "hooks", "hooks.json"), source: { type: "plugin", plugin_name: "pd-work" } },
        { event: "(file)", matcher: null, hookType: "file", target: mine, source: { type: "user", path: homes.grok } },
        // Two installed programs with the same bytes.
        ...["echo", "true"].map((name) => ({ event: "pre_tool_use", matcher: "Edit", hookType: "command", target: `"${installed(bin, name)}" hi`, source: { type: "user", path: homes.claude } })),
      ],
      plugins: [{ name: "pd-work", enabled: true, path: plugin }],
    }));
    assert.deepEqual(verifyGrokInspect(homes, { grokBin: grok }).duplicateHooks.map(({ matcher, sources }) => [matcher, sources]), [["Bash", [`user:${homes.claude}`, "plugin:pd-work"]], ["Grep", ["plugin:pd-work", `file:${mine}`]]], program);
  }
});
