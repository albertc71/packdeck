// The one list of what a rebuild reads, against a real rebuild and the real file system.
// Intent source: PACK-609. Packdeck refreshes only for the paths a rebuild reads; a test traces the files a rebuild
// opens and fails when one is not on the list; a change to each listed file still appears without Refresh.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createLiveWatcher, readsForWatchEnv, type LiveWatcherOptions } from "../desktop/src/file-watcher.ts";
import { createLastRead } from "../desktop/src/last-read.ts";
import { comparableHookIdentity } from "../src/dedupe.ts";
import { engineFromEnv } from "../src/engine.ts";
import { createPanelRequests, createSnapshotMemory } from "../src/panel-requests.ts";
import { MANIFESTS } from "../src/plugin-parts.ts";
import { claudeServersDigest, type RebuildReads } from "../src/rebuild-reads.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const pack = path.join(import.meta.dirname, "fixtures", "matt");
const SKILL = "---\nname: release-notes\ndescription: Write release notes from reviewed changes.\n---\nGroup changes by what readers notice.\n";
const AGENT = "---\nname: reviewer\ndescription: Reviews a change\n---\nCheck the diff.\n";

function put(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// The engine and the watcher both find the person's own folder through the system, as the app's engine process does.
function liveIn(t: TestContext, home: string) {
  const own = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = home;
  t.after(() => {
    for (const [name, value] of Object.entries(own)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

const deepseek = {
  id: "agent:deepseek", kind: "agent", origin: "manifest", enabled: true, settings: {},
  manifest: {
    id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session",
    skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }],
    hooks: [{ path: "~/.deepseek/hooks", switch: "quarantine" }],
    agents: [{ path: "~/.deepseek/agents", switch: "quarantine" }],
  },
};

// Each home by the name its environment variable has, and where it is without one.
const HOMES: Record<string, string> = {
  PACKDECK_HOME: ".packdeck", PACKDECK_CLAUDE_HOME: ".claude", PACKDECK_CODEX_HOME: ".codex", PACKDECK_GEMINI_HOME: ".gemini/config",
  PACKDECK_GEMINI_CLI_HOME: ".gemini", PACKDECK_GROK_HOME: ".grok", PACKDECK_PI_HOME: ".pi/agent", PACKDECK_COPILOT_HOME: ".copilot",
  PACKDECK_KIMI_HOME: ".kimi", PACKDECK_KIMI_CODE_HOME: ".kimi-code", PACKDECK_OPENCODE_HOME: ".config/opencode", PACKDECK_CURSOR_HOME: ".cursor",
  PACKDECK_AGENTS_HOME: ".agents",
};

// The settings files a hook can be written in, by the home that holds them. Copilot, Cursor and the rest share Claude
// Code's form.
const HOOKS_JSON: Array<[home: string, file: string]> = [
  ["PACKDECK_CLAUDE_HOME", "settings.json"], ["PACKDECK_CLAUDE_HOME", "settings.local.json"], ["PACKDECK_CODEX_HOME", "hooks.json"],
  ["PACKDECK_GEMINI_HOME", "hooks.json"], ["PACKDECK_COPILOT_HOME", "hooks.json"], ["PACKDECK_CURSOR_HOME", "hooks.json"],
  ["PACKDECK_OPENCODE_HOME", "opencode.json"], ["PACKDECK_GROK_HOME", "hooks/guard.json"],
];
const HOOKS_TOML: Array<[home: string, file: string]> = [
  ["PACKDECK_GROK_HOME", "config.toml"], ["PACKDECK_GROK_HOME", "managed_config.toml"], ["PACKDECK_GROK_HOME", "requirements.toml"],
  ["PACKDECK_KIMI_HOME", "config.toml"], ["PACKDECK_KIMI_CODE_HOME", "config.toml"],
];

// Hooks as people write them, in every agent's settings: a script beside the settings, in the agent's hooks folder, deeper
// in it, in a folder of the person's own, one not made yet, a script and a program named through the home folder, and a
// script in a folder with an apostrophe in its name.
function putHooks(home: string, homeOf: (name: string) => string) {
  const scriptsOf = (at: string, name: string) => {
    const scripts = [
      path.join(at, `guard-${name}.mjs`), path.join(at, "hooks", `guard-${name}.mjs`), path.join(at, "hooks", "checks", `guard-${name}.mjs`),
      path.join(home, "my scripts", `guard-${name}.mjs`),
    ];
    for (const script of scripts) put(script, "process.exit(0);\n");
    return [...scripts, path.join(at, `not-made-${name}.mjs`)];
  };
  // In one file only: each also makes the watcher follow a folder called ~ or $HOME beside the settings.
  for (const script of ["checks/tilde.mjs", "my scripts/variable.mjs", "it's mine/written.mjs"]) put(path.join(home, script), "process.exit(0);\n");
  const sharedScript = path.join(homeOf("PACKDECK_AGENTS_HOME"), "hooks", "called-by-settings.mjs");
  put(sharedScript, "process.exit(0);\n");
  const homeNamed = ["node ~/checks/tilde.mjs", 'node "$HOME/my scripts/variable.mjs" --strict', "~/own-tools/node --check", `node '${path.join(home, "it's mine", "written.mjs").replaceAll("'", "'\\''")}'`, `node "${sharedScript}"`]
    .map((command) => ({ type: "command", command }));
  for (const [at, file] of HOOKS_JSON) {
    const folder = homeOf(at);
    const scripts = scriptsOf(folder, `${at}-${path.basename(file)}`);
    const argued = path.join(home, "my scripts", `argued-${at}-${path.basename(file)}.mjs`);
    put(argued, "process.exit(0);\n");
    put(path.join(folder, file), JSON.stringify({ hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: scripts.map((script) => ({ type: "command", command: `node "${script}" --strict` })) }],
      Stop: [{ hooks: [
        { type: "command", command: "node", args: [argued] }, { type: "command", command: "echo done" },
        { type: "command", command: `"${path.join(home, "tools", "node")}" "${scripts[1]}"` },
        ...(file === "settings.json" ? homeNamed : []),
      ] }],
    } }));
  }
  for (const [at, file] of HOOKS_TOML) {
    const folder = homeOf(at);
    put(path.join(folder, file), scriptsOf(folder, `${at}-${file}`)
      .map((script) => `[[hooks]]\nevent = "PreToolUse"\nmatcher = "Bash"\ncommand = 'node "${script}"'\n`).join("\n"));
  }
}

type Layout = { moved: boolean; signature: boolean; settings: boolean };
const LAYOUTS: Record<string, Layout> = {
  "every agent in its usual folder, with Grok Build's signed requirements": { moved: false, signature: true, settings: true },
  "every home moved by the environment, own and added agents' folders, the crew reader on and no signature": { moved: true, signature: false, settings: true },
};
// A file can be read only because another is missing, as GEMINI.md is to find Gemini CLI.
const TRACED: Record<string, Layout> = { ...LAYOUTS, "every home moved, and none of the agents' files": { moved: true, signature: false, settings: false } };

// Every agent set up, each with a skill, a hook, an agent, a command and a tool server, and a library profile that is on.
function rich(t: TestContext, { moved, signature, settings }: Layout) {
  const home = scratchFolder(t, "packdeck-reads-");
  liveIn(t, home);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, PACKDECK_REGISTER_CLI: "0",
    PACKDECK_GROK_SYSTEM_DIR: path.join(home, "etc-grok"),
    ...(moved ? Object.fromEntries(Object.keys(HOMES).map((name) => [name, path.join(home, "moved", name)])) : {}),
  };
  const packdeck = env.PACKDECK_HOME ?? path.join(home, ".packdeck");
  fs.mkdirSync(packdeck, { recursive: true });
  if (moved) {
    put(path.join(packdeck, "plugins.json"), JSON.stringify({ version: 1, plugins: [{ id: "agent:infinitary-crew", enabled: true }, deepseek] }));
    for (const kind of ["skills", "hooks", "agents"]) put(path.join(home, ".deepseek", kind, "release-notes", "SKILL.md"), SKILL);
    const own = path.join(home, "work", "team", "own-skills");
    put(path.join(own, "release-notes", "SKILL.md"), SKILL);
    put(path.join(packdeck, "settings.json"), JSON.stringify({ customSkillRoots: [{ id: "own", path: own }] }));
  }

  const list = readsForWatchEnv(env);
  const homeOf = (name: string) => env[name] ?? path.join(home, HOMES[name]);
  if (!settings) {
    for (const folder of [...list.files.map((file) => path.dirname(file)), ...list.folders]) fs.mkdirSync(folder, { recursive: true });
    return { home, env, packdeck, list };
  }
  const text = (file: string) => file.endsWith(".sig") ? "sig" : file.endsWith("disabled-hooks") ? "" : file.endsWith(".toml") ? "model = \"fast\"\n" : "{}";
  for (const file of list.files) {
    if (file.startsWith(packdeck + path.sep) || (!signature && file.endsWith(".sig"))) continue;
    put(file, text(file));
  }
  const claude = env.PACKDECK_CLAUDE_HOME ?? path.join(home, ".claude");
  const kit = path.join(claude, "plugins", "cache", "market", "kit", "1.0");
  put(path.join(kit, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "kit", version: "1.0" }));
  put(path.join(kit, "skills", "tdd", "SKILL.md"), SKILL);
  put(path.join(claude, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "kit@market": [{ scope: "user", installPath: kit, version: "1.0" }] } }));
  put(list.claudeJson, JSON.stringify({ mcpServers: { github: { command: "node" } }, projects: { "/work/api": { mcpServers: {} } } }));
  for (const folder of list.folders) {
    if (folder.startsWith(packdeck + path.sep)) continue;
    put(path.join(folder, "release-notes", "SKILL.md"), SKILL);
    put(path.join(folder, "release-notes", "index.ts"), "export default 1;\n");
    put(path.join(folder, "reviewer.md"), AGENT);
    put(path.join(folder, "guard.json"), JSON.stringify({ hooks: {} }));
    put(path.join(folder, "notify.ts"), "export default 1;\n");
  }
  putHooks(home, homeOf);
  return { home, env, packdeck, list: readsForWatchEnv(env) };
}

const READERS = ["accessSync", "existsSync", "lstatSync", "openSync", "opendirSync", "readFileSync", "readdirSync", "readlinkSync", "realpathSync", "statSync"] as const;

// Runs something with every path the program asks the file system about noted, and apart those it lists the items of, those
// it can only learn the first item of and those whose content it reads.
function traced(run: () => void): { seen: Set<string>; listed: Set<string>; glanced: Set<string>; opened: Set<string> } {
  const seen = new Set<string>();
  const opened = new Set<string>();
  const listed = new Set<string>();
  const glanced = new Set<string>();
  const calls = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  const real = READERS.map((name) => [name, calls[name]] as const);
  for (const [name, call] of real) {
    calls[name] = Object.assign(function (this: unknown, target: unknown, ...rest: unknown[]) {
      if (typeof target === "string") seen.add(path.resolve(target));
      if (typeof target === "string" && name === "readdirSync") listed.add(path.resolve(target));
      if (typeof target === "string" && (name === "readFileSync" || name === "openSync")) opened.add(path.resolve(target));
      const answer = call.call(this, target, ...rest);
      if (typeof target === "string" && name === "opendirSync") {
        const at = path.resolve(target);
        const folder = answer as fs.Dir;
        const next = folder.readSync.bind(folder);
        let asked = false;
        glanced.add(at);
        folder.readSync = () => {
          if (asked) listed.add(at);
          asked = true;
          return next();
        };
      }
      return answer;
    }, call);
  }
  syncBuiltinESMExports();
  try {
    run();
  } finally {
    for (const [name, call] of real) calls[name] = call;
    syncBuiltinESMExports();
  }
  return { seen, listed, glanced, opened };
}

// A folder of PATH is on the list as PATH spells it, which may end in a slash.
const inside = (file: string, folder: string) => path.join(file, path.sep).startsWith(path.join(folder, path.sep));

const lockFolder = (file: string, packdeck: string) =>
  path.dirname(file) === packdeck && /^\.(?:lock-[A-Za-z0-9]{6}|retired-lock-[0-9a-f-]{36}|write-lock)$/.test(path.basename(file));

// Read in every rebuild and never changed by a person or an agent: Packdeck's own program files, and the lock and
// scratch names a rebuild makes for itself.
const ownWork = (file: string, packdeck: string) =>
  inside(file, path.resolve(import.meta.dirname, "..")) ||
  lockFolder(file, packdeck) ||
  (path.basename(file) === "owner.json" && lockFolder(path.dirname(file), packdeck));

// What the panel asks for after a change: the snapshot, the draft list, the tray menu's small answer, and what a screen
// that is open asks for again each time a snapshot arrives.
const REFRESH = [
  "packdeck.snapshot", "packdeck.draft.list", "packdeck.tray.state", "packdeck.instructions.list", "packdeck.nativePlugins.list", "packdeck.mods.list",
  "packdeck.plugins.list", "packdeck.plugins.history", "packdeck.switch.receipts", "packdeck.plugins.staged", "packdeck.loadout",
] as const;

test("a refresh reads nothing outside the list, and each file and folder on the list is read in some layout", (t) => {
  const read = new Set<string>();
  const all = new Set<string>();
  for (const [layout, options] of Object.entries(TRACED)) {
    const { home, env, packdeck } = rich(t, options);
    const requests = createPanelRequests(engineFromEnv(env));
    const library = path.join(home, "matt");
    fs.cpSync(pack, library, { recursive: true });
    requests["packdeck.add"]({ source: library, folders: [] });
    requests["packdeck.scan"]();
    requests["packdeck.profile.create"]({ name: "Daily" });
    const added = requests["packdeck.snapshot"]().packs.find(({ id }) => !id.startsWith("installed:"))!;
    requests["packdeck.profile.add"]({ name: "Daily", pack: added.id });
    requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });

    // One hook Packdeck took out of its settings file still shows in the hook list, by its script.
    const off = requests["packdeck.hooks.list"]().find((hook) => hook.command?.includes("guard-PACKDECK_CODEX_HOME"));
    assert.equal(Boolean(off), options.settings);
    if (off) requests["packdeck.hooks.toggle"]({ id: off.id, enabled: false });
    let list!: RebuildReads;
    const setup = traced(() => { list = readsForWatchEnv(env); });
    assert.deepEqual(list.scripts.filter((script) => setup.opened.has(script)), [], "finding the scripts reads none of them; the refresh does");
    const shared = env.PACKDECK_AGENTS_HOME ?? path.join(home, ".agents");
    assert.ok(!list.files.includes(path.join(shared, "hooks.json")) && !list.folders.includes(path.join(shared, "hooks")), layout);
    assert.equal(list.scripts.includes(path.join(shared, "hooks", "called-by-settings.mjs")), options.settings, layout);

    const refreshed = (list: RebuildReads, label: string) => {
      const trace = traced(() => { for (const name of REFRESH) requests[name]({} as never); requests["packdeck.doctor"]({ folders: false }); });
      const { seen, listed, glanced } = trace;
      const whole = [...list.files, ...list.scripts, ...list.folders, ...list.unfollowed.filter((entry) => !entry.itself).map((entry) => entry.path), list.claudeJson];
      const alone = list.unfollowed.filter((entry) => entry.itself).map((entry) => entry.path);
      const emptiness = list.unfollowed.filter((entry) => entry.emptiness).map((entry) => entry.path);
      // A folder on the way to one that is not followed is looked at only to see that it is a folder and no link.
      const way = list.unfollowed.map((entry) => entry.path);
      const missing = [...seen].filter((file) =>
        !whole.some((entry) => inside(file, entry)) &&
        !ownWork(file, packdeck) &&
        (listed.has(file) ? file !== packdeck
          : glanced.has(file) ? !emptiness.some((entry) => entry === file || (inside(entry, file) && !fs.existsSync(entry)))
          : !alone.includes(file) && !way.some((entry) => inside(entry, file))));
      assert.deepEqual(missing.map((file) => path.relative(home, file)).sort(), [], `read by a refresh, and not on the list: ${label}`);
      return trace;
    };
    const { seen } = refreshed(list, layout);

    // The same entry has one name in every layout: where it is when no home is moved.
    const usual = (file: string) => {
      const moved = Object.keys(HOMES).find((name) => inside(file, path.join(home, "moved", name)));
      return path.normalize(moved ? path.join(HOMES[moved], path.relative(path.join(home, "moved", moved), file)) : path.relative(home, file));
    };
    // Scripts are left out: each comes from a hook in the settings, so none can stay on the list unread for good.
    for (const entry of [...list.files, ...list.folders, list.claudeJson]) {
      all.add(usual(entry));
      if (seen.has(entry)) read.add(usual(entry));
    }

    // Whether an agent's folder is empty is asked in every refresh. An agent that is not here must not make that list the
    // person's whole home folder, or one the environment moved every agent to.
    const homeOf = (name: string) => env[name] ?? path.join(home, HOMES[name]);
    const [kimi, grok] = [homeOf("PACKDECK_KIMI_HOME"), homeOf("PACKDECK_GROK_HOME")];
    for (const folder of [kimi, grok, homeOf("PACKDECK_OPENCODE_HOME"), path.join(home, ".config", "agents")]) fs.rmSync(folder, { recursive: true, force: true });
    fs.mkdirSync(grok);
    put(path.join(home, ".config", "htop", "htoprc"), "");
    const { listed, glanced } = refreshed(readsForWatchEnv(env), `${layout}, with one agent's folder empty and two agents gone`);
    assert.ok(glanced.has(grok), "the empty folder was found by looking into it");
    assert.deepEqual([home, path.dirname(kimi)].filter((folder) => listed.has(folder) || glanced.has(folder)), [], `folders that hold more than an agent's own: ${layout}`);
  }
  assert.deepEqual([...all].filter((entry) => !read.has(entry)), [], "on the list, and read in no layout");
});

// A published plugin pins the program it found at switch time, even after the folder leaves PATH (docs/plugin-parts.md).
test("a refresh accounts for the program pinned before PATH changed without following it", (t) => {
  const home = scratchFolder(t, "packdeck-pinned-");
  liveIn(t, home);
  const old = writeExecutableStandIn(path.join(home, "old bin"), "guard");
  const current = writeExecutableStandIn(path.join(home, "new bin"), "guard");
  const source = path.join(home, "checks");
  put(path.join(home, ".claude", "settings.json"), "{}");
  put(path.join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "checks", version: "1.0.0" }));
  put(path.join(source, "hooks", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "guard --strict" }] }] } }));
  const env = () => ({ PATH: process.env.PATH, HOME: home, USERPROFILE: home, PACKDECK_REGISTER_CLI: "0" });
  const search = (program: string) => scopeExecutableSearch([path.dirname(program), process.env.PATH].join(path.delimiter));
  const restore = search(old);
  try {
    const requests = createPanelRequests(engineFromEnv(env()));
    const { id } = requests["packdeck.add"]({ source, folders: [] });
    const [hook] = requests["packdeck.hooks.list"]({ sourceKind: "library" });
    requests["packdeck.part.allow"]({ id: hook.id, hash: hook.approvalHash! });
    requests["packdeck.profile.create"]({ name: "Daily" });
    requests["packdeck.profile.add"]({ name: "Daily", pack: id });
    requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  } finally { restore(); }

  t.after(search(current));
  const memory = createSnapshotMemory();
  const reopened = createPanelRequests(engineFromEnv(env()), { memory });
  const { seen, opened, listed, glanced } = traced(() => {
    for (const name of REFRESH) reopened[name]({} as never);
    reopened["packdeck.doctor"]({ folders: false });
  });
  const lookup = process.platform === "win32" ? old : path.dirname(old);
  assert.ok(seen.has(lookup), lookup);
  assert.ok(!opened.has(old) && !listed.has(path.dirname(old)) && !glanced.has(path.dirname(old)));
  const list = readsForWatchEnv(env(), memory.reads.programLookups);
  assert.deepEqual(list.unfollowed.filter((entry) => inside(entry.path, path.dirname(old))).map(({ path, itself }) => ({ path, itself })), [{ path: lookup, itself: true }]);
  assert.deepEqual([...list.files, ...list.scripts, ...list.markers, ...list.folders].filter((file) => inside(file, path.dirname(old))), []);
});

// A zero timeout rules out the hook before launch inspection. The program is outside the refresh inventory even
// when Loadout previews the profile that would claim it.
test("Loadout leaves a refused pack hook alone without probing its launcher", (t) => {
  const home = scratchFolder(t, "packdeck-refused-hook-");
  liveIn(t, home);
  const launcher = writeExecutableStandIn(path.join(home, "other-tools"), "node");
  const source = path.join(home, "guard");
  put(path.join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
  const hook = { type: "command", command: `"${launcher.replaceAll("\\", "/")}" --check`, timeout: 0 };
  put(path.join(source, "hooks", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [hook] }] } }));
  put(path.join(home, ".claude", "settings.json"), "{}");
  const requests = createPanelRequests(engineFromEnv({ HOME: home, USERPROFILE: home, PACKDECK_REGISTER_CLI: "0" }));
  const { id } = requests["packdeck.add"]({ source, folders: [] });
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: id });

  const { seen } = traced(() => {
    const claude = requests["packdeck.loadout"]().agents.find(({ harness }) => harness === "claude")!;
    assert.deepEqual(claude.entries.filter((entry) => entry.kind === "hook").map((entry) => entry.resolution), ["refused"]);
    assert.equal(claude.profileImpacts.find(({ name }) => name === "Daily")?.addedItems, 0);
  });
  assert.deepEqual([...seen].filter((file) => inside(file, path.dirname(launcher))), []);
});

// A Windows launcher is checked by name only. Even a local-looking path can reach a disconnected share through a junction.
test("launcher lookups stay off the watch list and Windows comparison stops at a linked folder", (t) => {
  const home = scratchFolder(t, "packdeck-launchers-");
  liveIn(t, home);
  const bash = path.join(home, "Git", "bin", "bash.exe");
  const expanded = path.join(home, "own-tools", "node"), argued = path.join(home, "other tools", "node");
  for (const file of [bash, path.join(home, "Git", "cmd", "git.exe"), expanded, argued]) put(file, "");
  const hooks = [{ type: "command", command: "~/own-tools/node --check" }, { type: "command", command: argued, args: ["--check"] }];
  put(path.join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks }] } }));
  const list = readsForWatchEnv({ HOME: home, USERPROFILE: home, CLAUDE_CODE_GIT_BASH_PATH: bash });
  for (const file of [expanded, argued]) {
    const lookup = process.platform === "win32" ? file : path.dirname(file);
    assert.ok(list.unfollowed.some((entry) => entry.itself && entry.path === lookup), lookup);
    assert.ok(!list.scripts.includes(file));
  }

  const link = path.join(home, "linked");
  fs.symlinkSync(path.dirname(expanded), link, "junction");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const { seen } = traced(() => {
      for (const file of [expanded, path.join(link, "node")]) comparableHookIdentity("Stop", "", "command", `'${file}' --check`);
    });
    assert.ok(seen.has(expanded));
    assert.ok(seen.has(link));
    assert.ok(!seen.has(path.join(link, "node")));
  } finally { Object.defineProperty(process, "platform", platform); }
});

const DEBOUNCE_MS = 20;

// refreshes: as in the app, each report makes the panel read again, after which the watcher looks at its list anew.
function watching(t: TestContext, reads: () => RebuildReads, { refreshes = false, ...options }: { refreshes?: boolean } & Partial<LiveWatcherOptions> = {}) {
  const reported = new Set<string>();
  const watcher = createLiveWatcher({
    reads, debounceMs: DEBOUNCE_MS, ...options,
    onChange: (event) => {
      for (const file of event.paths) reported.add(file);
      if (refreshes) watcher.refresh();
    },
  });
  t.after(() => watcher.dispose());
  const arrive = async (files: string[], label: string) => {
    for (let i = 0; i < 100 && files.some((file) => !reported.has(file)); i++) await delay(20);
    assert.deepEqual(files.filter((file) => !reported.has(file)), [], `${label}: not reported`);
  };
  return { watcher, reported, arrive };
}

// Rule: every way a listed file can change is reported under the path on the list, wherever the file is kept.
// Leave room in a report for the folder and other listed paths when the system omits names.
const AT_ONCE = 8;
// A batch stays in one group, whose targets and folder fit in a single report.
const TARGETS_PER_FOLDER = 56;

for (const [layout, options] of Object.entries(LAYOUTS)) {
  test(`bounded check: each listed file and hook script made, edited, replaced and removed is reported, plain or linked: ${layout}`, async (t) => {
    const { home, list } = rich(t, options);
    const files = [...list.files, ...list.scripts];
    // This test writes and removes every listed path, and a wrong entry on the list can name a file that is not its own.
    assert.deepEqual([...files, ...list.folders].filter((file) => !inside(file, home)), [], "listed outside the test's own folder, so nothing was touched");
    for (const file of files) fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const folder of list.folders) fs.mkdirSync(folder, { recursive: true });
    const elsewhere = path.join(home, "dotfiles");
    let made = 0;
    const ways: Record<string, (file: string) => void> = {
      removed: (file) => fs.rmSync(file, { force: true }),
      made: (file) => fs.writeFileSync(file, "made"),
      edited: (file) => fs.writeFileSync(file, "edited in place"),
      replaced: (file) => { fs.writeFileSync(`${file}.tmp`, "replaced"); fs.renameSync(`${file}.tmp`, file); },
    };
    for (const file of files) if (!fs.existsSync(file)) fs.writeFileSync(file, "{}");
    const { watcher, reported, arrive } = watching(t, () => list);
    watcher.start();
    assert.equal(watcher.isLimited(), false);
    const inBatches = async (run: (file: string) => void, label: string) => {
      for (let i = 0; i < files.length; i += AT_ONCE) {
        const batch = files.slice(i, i + AT_ONCE);
        reported.clear();
        for (const file of batch) run(file);
        await arrive(batch, label);
        await delay(2 * DEBOUNCE_MS);
      }
    };
    for (const [way, change] of Object.entries(ways)) await inBatches(change, way);

    // A person who keeps settings in a dotfiles folder links each one from its usual place.
    if (!canLinkFiles(t, home)) return;
    const targets = new Map<string, string>();
    await inBatches((file) => {
      const target = path.join(elsewhere, `group-${Math.floor(made / TARGETS_PER_FOLDER)}`, `${made++}-${path.basename(file)}`);
      put(target, "kept elsewhere");
      targets.set(file, target);
      fs.rmSync(file);
      fs.symlinkSync(target, file);
    }, "linked");
    watcher.refresh();
    assert.equal(watcher.isLimited(), false, "link targets fit within the watcher limit");
    await delay(4 * DEBOUNCE_MS);
    await inBatches((file) => ways.replaced(targets.get(file)!), "replaced where its link leads");
  });
}

// Rule: wherever the path of a hook's script, or of what a listed link leads to, begins to be missing, making each part of
// it is reported, and so is the file made and edited in it. Every number of missing folders from 1 to 3 is tried for each
// way the path can be named, with the folders made one at a time and all at once.
type Named = (home: string, file: string) => { report: string; command: string };
const linkedScript: Named = (home, file) => {
  const link = path.join(home, "own", "guard.mjs");
  fs.mkdirSync(path.dirname(link));
  fs.symlinkSync(file, link);
  return { report: link, command: `node "${link}"` };
};
const linkedSettings: Named = (home, file) => {
  const link = path.join(home, ".claude", "settings.local.json");
  fs.symlinkSync(file, link);
  return { report: link, command: "echo done" };
};
const linksFile = (name: Named) => name === linkedScript || name === linkedSettings;
const MISSING: Record<string, Named> = {
  "a script": (_home, file) => ({ report: file, command: `node "${file}"` }),
  "what a linked script leads to": linkedScript,
  "a script in a linked folder": (home, file) => {
    const link = path.join(home, "own-checks");
    fs.symlinkSync(path.dirname(file), link, "junction");
    return { report: path.join(link, path.basename(file)), command: `node "${path.join(link, path.basename(file))}"` };
  },
  "what linked settings lead to": linkedSettings,
};
const NO_FILE_LINKS = "this account cannot make file links";
for (const [what, name] of Object.entries(MISSING)) {
  test(`bounded check: ${what} is reported once made under 1 to 3 folders that were not there when watching began`, async (t) => {
    if (linksFile(name) && !canLinkFiles(t, scratchFolder(t, "packdeck-links-"))) return t.skip(NO_FILE_LINKS);
    for (const depth of [1, 2, 3]) {
      for (const atOnce of [false, true]) {
        const home = scratchFolder(t, "packdeck-missing-");
        liveIn(t, home);
        const folders = ["checks", "strict", "rules"].slice(0, depth).map((_, i, all) => path.join(home, "work", ...all.slice(0, i + 1)));
        fs.mkdirSync(path.join(home, "work"));
        fs.mkdirSync(path.join(home, ".claude"));
        const file = path.join(folders.at(-1)!, "guard.mjs");
        const { report, command } = name(home, file);
        put(path.join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } }));
        const { watcher, reported, arrive } = watching(t, () => readsForWatchEnv({ HOME: home, USERPROFILE: home }), { refreshes: true });
        watcher.start();
        const label = `${depth} missing, ${atOnce ? "all at once" : "one at a time"}`;
        // The reports of one step end before the next begins, so none is taken for the next one's.
        const settle = async () => { await delay(8 * DEBOUNCE_MS); reported.clear(); };
        if (atOnce) {
          put(file, "made");
          await arrive([report], `${label}, made`);
        } else {
          for (const folder of folders) {
            fs.mkdirSync(folder);
            await arrive([report], `${label}, ${path.basename(folder)} made`);
            await settle();
          }
          fs.writeFileSync(file, "made");
          await arrive([report], `${label}, made`);
        }
        await settle();
        fs.writeFileSync(file, "edited in place");
        await arrive([report], `${label}, edited`);
        watcher.dispose();
      }
    }
  });
}

// Rule: when a linked folder on the way to a hook's script, or to what a listed link leads to, is pointed at another folder
// while the first one stays, that is reported, and so is an edit in the new folder. Every way the path can be named is
// tried with the link first, in the middle and last on the way, and reached through another link.
const RETARGETED: Record<string, Named> = {
  "a script": (_home, file) => ({ report: file, command: `node "${file}"` }),
  "a linked script": linkedScript,
  "linked settings": linkedSettings,
};
for (const [what, name] of Object.entries(RETARGETED)) {
  test(`bounded check: a linked folder on the way to ${what} counts when it is pointed elsewhere, and what is there then is followed`, async (t) => {
    if (linksFile(name) && !canLinkFiles(t, scratchFolder(t, "packdeck-links-"))) return t.skip(NO_FILE_LINKS);
    for (const below of [[], ["checks"], ["checks", "strict"]]) {
      for (const through of [false, true]) {
        const home = scratchFolder(t, "packdeck-retarget-");
        liveIn(t, home);
        const linkTo = (target: string, link: string) => fs.symlinkSync(target, link, "junction");
        const inFolder = (folder: string) => path.join(home, folder, ...below, "guard.mjs");
        for (const folder of ["old", "new"]) put(inFolder(folder), "{}");
        fs.mkdirSync(path.join(home, ".claude"));
        const link = path.join(home, "links", "current");
        fs.mkdirSync(path.dirname(link));
        linkTo(path.join(home, "old"), link);
        if (through) linkTo(link, path.join(home, "own-link"));
        const { report, command } = name(home, path.join(through ? path.join(home, "own-link") : link, ...below, "guard.mjs"));
        put(path.join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } }));
        const { watcher, reported, arrive } = watching(t, () => readsForWatchEnv({ HOME: home, USERPROFILE: home }), { refreshes: true });
        watcher.start();
        const label = `${below.length} folders below the link${through ? ", through another link" : ""}`;
        fs.rmSync(link);
        linkTo(path.join(home, "new"), link);
        await arrive([report], `${label}, pointed elsewhere`);
        await delay(8 * DEBOUNCE_MS);
        reported.clear();
        fs.writeFileSync(inFolder("new"), "{ }");
        await arrive([report], `${label}, edited in the new folder`);
        watcher.dispose();
      }
    }
  });
}

// The open hook's screen finds a relative script beside the plugin that seems to hold the settings, and on Windows beside
// the real settings file, where the hook list looks only beside the settings' own name.
for (const how of ["settings in the hooks folder of a plugin", "settings that are a link"]) {
  test(`the script the open hook's screen shows is reported when edited: ${how}`, async (t) => {
    const home = scratchFolder(t, "packdeck-shown-");
    liveIn(t, home);
    const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, PACKDECK_REGISTER_CLI: "0" };
    const codex = path.join(home, ".codex");
    const hooks = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "node checks/guard.mjs" }] }] } });
    fs.mkdirSync(path.join(home, ".packdeck"), { recursive: true });
    for (const folder of [codex, path.join(codex, "hooks"), path.join(codex, "dotfiles")]) put(path.join(folder, "checks", "guard.mjs"), `// ${path.basename(folder)}\n`);
    if (how.endsWith("link")) {
      if (!canLinkFiles(t, home)) return t.skip(NO_FILE_LINKS);
      put(path.join(codex, "dotfiles", "hooks.json"), hooks);
      fs.symlinkSync(path.join(codex, "dotfiles", "hooks.json"), path.join(codex, "hooks.json"));
    } else {
      put(path.join(codex, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard" }));
      put(path.join(codex, "hooks", "stop.json"), hooks);
    }
    const requests = createPanelRequests(engineFromEnv(env));
    // An edited script gives its hook a new id, so the screen finds the hook again too.
    const shown = () => requests["packdeck.hooks.read"]({ id: requests["packdeck.hooks.list"]().find(({ command }) => command === "node checks/guard.mjs")!.id });
    const script = shown().scriptPath!;
    const { watcher, arrive } = watching(t, () => readsForWatchEnv(env));
    watcher.start();
    fs.writeFileSync(script, "// edited\n");
    assert.equal(shown().scriptContent, "// edited\n");
    await arrive([script], how);
  });
}

// Intent source: PACK-538, the open hook's screen shows the script behind its program's options, and a hook's own script
// whatever its name. As for any script it shows, an edit appears there without Refresh.
test("a script behind its program's options, or named like a program, is reported when edited, and an option's own file and the installed program are not", async (t) => {
  const home = scratchFolder(t, "packdeck-options-");
  liveIn(t, home);
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, PACKDECK_REGISTER_CLI: "0" };
  const codex = path.join(home, ".codex");
  const at = (name: string) => path.join(codex, "checks", name);
  const node = path.join(home, "tools", "node");
  const cases: Array<{ matcher: string; hook: { command: string; args?: string[] }; shows: string }> = [
    { matcher: "Bash", hook: { command: `node --no-warnings "${at("guard.mjs")}"` }, shows: at("guard.mjs") },
    { matcher: "Write", hook: { command: "node --env-file checks/.env checks/beside.mjs" }, shows: at("beside.mjs") },
    { matcher: "Edit", hook: { command: `powershell.exe -NoProfile -File "${at("guard.ps1")}"` }, shows: at("guard.ps1") },
    { matcher: "Read", hook: { command: "node", args: ["--no-warnings", at("my guard.mjs")] }, shows: at("my guard.mjs") },
    { matcher: "Glob", hook: { command: `"${at("python")}" -u "${at("next.mjs")}"` }, shows: at("python") },
    { matcher: "Grep", hook: { command: `"${node}" --no-warnings "${at("strict.mjs")}"` }, shows: at("strict.mjs") },
    // Packdeck reads the home folder, shell comments and semicolons in these on macOS and Linux only.
    ...(process.platform === "win32" ? [] : [
      { matcher: "Task", hook: { command: "node --no-warnings ~/.codex/checks/tilde.mjs" }, shows: at("tilde.mjs") },
      { matcher: "WebFetch", hook: { command: 'node --no-warnings "$HOME/.codex/checks/variable.mjs"' }, shows: at("variable.mjs") },
      { matcher: "NotebookEdit", hook: { command: "sh checks/semi.sh;:" }, shows: at("semi.sh") },
      { matcher: "TodoWrite", hook: { command: `sh "${at("check;#1.sh")}"; :` }, shows: at("check;#1.sh") },
    ]),
  ];
  // The screen shows no script for a home path that a shell other than sh reads, a commented full path, nor a hook that is switched off.
  const inPowerShell = { matcher: "Agent", hook: { shell: "powershell", command: 'node --no-warnings "$HOME/.codex/checks/powershell.mjs"' } };
  const switchedOff = { matcher: "Skill", hook: { command: 'node --no-warnings "$HOME/.codex/checks/off.mjs"' } };
  const commented = process.platform === "win32" ? [] : [{ matcher: "LS", hook: { command: `sh -o # "${at("commented.sh")}"` } }];
  const notShown = [at(".env"), node, at("powershell.mjs"), at("off.mjs"), ...(process.platform === "win32" ? [] : [at("commented.sh")])];
  for (const file of [...cases.map(({ shows }) => shows), at("next.mjs"), ...notShown]) put(file, "first\n");
  put(path.join(codex, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [...cases, inPowerShell, switchedOff, ...commented].map(({ matcher, hook }) => ({ matcher, hooks: [{ type: "command", ...hook }] })) } }));
  fs.mkdirSync(path.join(home, ".packdeck"));
  const requests = createPanelRequests(engineFromEnv(env));
  const idOf = (matcher: string) => requests["packdeck.hooks.list"]().find((hook) => hook.matcher === matcher)!.id;
  const shown = (matcher: string) => requests["packdeck.hooks.read"]({ id: idOf(matcher) });
  requests["packdeck.hooks.toggle"]({ id: idOf(switchedOff.matcher), enabled: false });
  const { watcher, reported, arrive } = watching(t, () => readsForWatchEnv(env));
  watcher.start();
  for (const file of notShown) fs.writeFileSync(file, "edited\n");
  for (const { matcher } of [inPowerShell, switchedOff, ...commented]) assert.equal(shown(matcher).scriptPath, undefined, matcher);
  for (const { matcher, shows } of cases) {
    assert.equal(shown(matcher).scriptPath, fs.realpathSync(shows), matcher);
    fs.writeFileSync(shows, "edited\n");
    assert.equal(shown(matcher).scriptContent, "edited\n", matcher);
  }
  const files = cases.map(({ shows }) => shows);
  await arrive(files, "scripts the screen shows");
  await delay(8 * DEBOUNCE_MS);
  assert.deepEqual([...reported].sort(), [...files].sort());
});

// Intent: for a hook written as a command plus separate arguments, Packdeck reads the script the arguments name, spaces
// included, and never opens a path cut at the space. Its command has the arguments joined, so each path the joined text
// could be read as holds a file here, which nothing may look at.
test("bounded check: only the script that a hook's separate arguments name is read, shown and followed, whatever spaces its path holds (5 settings files, on and off, 9 spellings)", (t) => {
  const settings: Record<string, "json" | "groups" | "toml"> = {
    ".claude/settings.json": "json", ".codex/hooks.json": "json", ".gemini/config/hooks.json": "groups", ".grok/config.toml": "toml", ".kimi/config.toml": "toml",
  };
  type Spelling = { script: string; full?: false; command?: "node"; after?: string[] };
  const spellings: Spelling[] = [
    { command: "node", script: "my checks/guard.mjs" },
    { command: "node", script: "my checks/guard.mjs", full: false },
    { command: "node", script: "my  checks/guard.mjs", after: ["--strict"] },
    { command: "node", script: "checks/guard one.mjs", after: ["--rules", "my rules.txt"] },
    { command: "node", script: "my checks/on each stop/guard.mjs" },
    { command: "node", script: "it's my checks/guard.mjs" },
    { script: "my checks/guard.sh" },
    { script: "my checks/guard.sh", after: ["--strict"] },
    // Cut at its space, this one reads as an interpreter with a script beside the settings.
    { script: "bash checks/guard.sh", after: ["--strict"] },
  ];
  let tried = 0;
  for (const [file, form] of Object.entries(settings)) for (const enabled of [true, false]) {
    const home = scratchFolder(t, "packdeck-arguments-");
    liveIn(t, home);
    const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, PACKDECK_REGISTER_CLI: "0" };
    fs.mkdirSync(path.join(home, ".packdeck"));
    const at = path.join(home, file);
    const cuts = new Set<string>();
    const cases = spellings.map(({ script, full, command, after = [] }, index) => {
      const named = `own/${index}/${script}`;
      const written = full === false ? named : path.join(path.dirname(at), named);
      for (const space of written.matchAll(/ +/g)) for (const part of [written.slice(0, space.index), written.slice(space.index + space[0].length)]) {
        const cut = path.resolve(path.dirname(at), part);
        // A space in the temporary folder's own path cuts it outside this home, where the test may write nothing.
        if (inside(cut, home)) cuts.add(cut);
      }
      const words = [...(command ? [command] : []), written, ...after];
      return { matcher: `Tool${index}`, hook: { type: "command", command: words[0], args: words.slice(1) }, script: path.join(path.dirname(at), named) };
    });
    const scripts = cases.map(({ script }) => script);
    for (const script of scripts) put(script, "first\n");
    for (const cut of cuts) put(cut, "not this one\n");
    const PreToolUse = cases.map(({ matcher, hook }) => ({ matcher, hooks: [hook] }));
    put(at, form === "json" ? JSON.stringify({ hooks: { PreToolUse } }) : form === "groups" ? JSON.stringify({ guard: { PreToolUse } })
      : cases.map(({ matcher, hook }) => `[[hooks]]\nevent = "PreToolUse"\nmatcher = "${matcher}"\ncommand = ${JSON.stringify(hook.command)}\nargs = ${JSON.stringify(hook.args)}\n`).join("\n"));
    const requests = createPanelRequests(engineFromEnv(env));
    const list = () => cases.map(({ matcher }) => requests["packdeck.hooks.list"]().find((hook) => hook.matcher === matcher)!);
    if (!enabled) for (const { matcher } of cases) requests["packdeck.hooks.toggle"]({ id: list().find((hook) => hook.matcher === matcher)!.id, enabled: false });
    const label = `${file}, ${enabled ? "on" : "off"}`;

    let hooks!: ReturnType<typeof list>, shown!: (string | undefined)[], reads!: RebuildReads;
    const { seen, opened } = traced(() => {
      hooks = list();
      shown = hooks.map(({ id }) => requests["packdeck.hooks.read"]({ id }).scriptPath);
      requests["packdeck.dedupe"]({});
      reads = readsForWatchEnv(env);
    });
    assert.deepEqual([...cuts].filter((cut) => seen.has(cut)), [], `a cut path looked at: ${label}`);
    assert.deepEqual(scripts.filter((script) => !opened.has(script)), [], `not read: ${label}`);
    // A hook taken out of its settings file shows its declaration alone.
    assert.deepEqual(shown, hooks.map(({ stashed }, index) => (stashed ? undefined : scripts[index])), `shown: ${label}`);
    assert.deepEqual([...reads.scripts].sort(), [...scripts].sort(), `followed: ${label}`);

    const prints = () => list().map(({ sha256 }) => sha256);
    const before = prints();
    for (const cut of cuts) fs.writeFileSync(cut, "edited\n");
    assert.deepEqual(prints(), before, `the fingerprint follows a cut path: ${label}`);
    for (const script of scripts) fs.writeFileSync(script, "edited\n");
    assert.deepEqual(prints().filter((print) => before.includes(print)), [], `the fingerprint misses an edit of the script: ${label}`);
    tried += cases.length;
  }
  assert.equal(tried, 5 * 2 * 9);
});

test("adding and removing the plugin manifest that decides which script the open hook's screen shows is reported, an edit in it is not, and the script then shown is followed", { skip: process.platform === "win32" && "Windows looks beside the settings file whatever manifests are there" }, async (t) => {
  const home = scratchFolder(t, "packdeck-marker-");
  liveIn(t, home);
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, PACKDECK_REGISTER_CLI: "0" };
  const codex = path.join(home, ".codex");
  const beside = path.join(codex, "hooks", "checks", "guard.mjs");
  const inPlugin = path.join(codex, "checks", "guard.mjs");
  for (const script of [beside, inPlugin]) put(script, "process.exit(0);\n");
  put(path.join(codex, "hooks", "stop.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "node checks/guard.mjs" }] }] } }));
  fs.mkdirSync(path.join(home, ".packdeck"));
  const requests = createPanelRequests(engineFromEnv(env));
  const shown = () => requests["packdeck.hooks.read"]({ id: requests["packdeck.hooks.list"]().find(({ command }) => command === "node checks/guard.mjs")!.id }).scriptPath;
  const { watcher, reported, arrive } = watching(t, () => readsForWatchEnv(env), { refreshes: true });
  watcher.start();
  assert.equal(shown(), fs.realpathSync(beside));
  const manifest = path.join(codex, ".claude-plugin", "plugin.json");
  for (const [way, change, script] of [
    ["added", () => put(manifest, JSON.stringify({ name: "guard" })), inPlugin],
    ["removed", () => fs.rmSync(manifest), beside],
  ] as const) {
    change();
    await arrive([manifest], `manifest ${way}`);
    assert.equal(shown(), fs.realpathSync(script), `manifest ${way}`);
    await delay(8 * DEBOUNCE_MS);
    reported.clear();
    fs.writeFileSync(script, `// edited once the manifest was ${way}\n`);
    await arrive([script], `the script shown once the manifest was ${way}`);
    await delay(8 * DEBOUNCE_MS);
    reported.clear();
    if (way === "removed") continue;
    for (const edit of [() => fs.writeFileSync(manifest, "{}"), () => { fs.writeFileSync(`${manifest}.tmp`, "{ }"); fs.renameSync(`${manifest}.tmp`, manifest); }]) edit();
    await delay(8 * DEBOUNCE_MS);
    assert.deepEqual([...reported], [], "only whether the manifest is there is read");
    const lastRead = createLastRead(() => readsForWatchEnv(env));
    assert.equal(traced(() => lastRead.during(() => undefined)).opened.has(manifest), false, "a refresh does not read the manifest");
  }

  // The hook list reads every file in this folder, so there a file of that name counts by its content too.
  const inHooks = path.join(codex, "hooks", "plugin.json");
  for (const [way, text] of [["added", "{}"], ["edited", "{ }"]]) {
    fs.writeFileSync(inHooks, text);
    await arrive([inHooks], `a file in the hooks folder ${way}`);
    await delay(8 * DEBOUNCE_MS);
    reported.clear();
  }
});

// Finding the scripts runs around every refresh.
test("finding the scripts looks around a settings file only for a script named without a full path, and once for all its hooks", (t) => {
  const home = scratchFolder(t, "packdeck-lookups-");
  liveIn(t, home);
  const settings = path.join(home, ".codex", "hooks.json");
  const looked: string[] = [];
  const note = (name: "existsSync" | "realpathSync", counts: (target: string) => boolean) => {
    const real = fs[name] as (...args: unknown[]) => unknown;
    t.mock.method(fs, name, (...args: unknown[]) => {
      if (counts(String(args[0]))) looked.push(path.relative(home, String(args[0])));
      return real(...args);
    });
  };
  note("existsSync", (target) => path.basename(target) === "plugin.json" && target.startsWith(path.dirname(settings)));
  note("realpathSync", (target) => target === settings);
  const lookups = (commands: string[]) => {
    put(settings, JSON.stringify({ hooks: { Stop: [{ hooks: commands.map((command) => ({ type: "command", command })) }] } }));
    looked.length = 0;
    readsForWatchEnv({ HOME: home, USERPROFILE: home });
    return looked.map((file) => file.replaceAll(path.sep, "/"));
  };
  assert.deepEqual(lookups([1, 2, 3].map((n) => `node "${path.join(home, `guard-${n}.mjs`)}"`)), []);
  assert.deepEqual(lookups([1, 2, 3].map((n) => `node checks/guard-${n}.mjs`)), process.platform === "win32"
    ? [".codex/hooks.json"]
    : MANIFESTS.map((name) => `.codex/${name}`));
});

// Looking for the folders to follow runs after every refresh.
for (const parent of ["there", "not made yet", "in a linked folder"]) {
  test(`the folders above hooks' scripts are looked at once, however many scripts share them: ${parent}`, (t) => {
    const home = scratchFolder(t, "packdeck-probes-");
    const real = path.join(home, "work", "checks", "strict");
    if (parent !== "not made yet") fs.mkdirSync(real, { recursive: true });
    if (parent === "in a linked folder") fs.symlinkSync(path.join(home, "work"), path.join(home, "own"), "junction");
    const shared = parent === "in a linked folder" ? path.join(home, "own", "checks", "strict") : real;
    const looked: string[] = [];
    const noting = <T>(what: string, look: (target: string) => T) => (target: string) => {
      if (!path.basename(target).startsWith("guard-")) looked.push(`${what} ${target}`);
      return look(target);
    };
    const readlink = fs.readlinkSync;
    t.mock.method(fs, "readlinkSync", noting("readlink", (target) => readlink(target)));
    const lookups = (scripts: number) => {
      looked.length = 0;
      const watcher = createLiveWatcher({
        reads: () => ({ files: [], scripts: Array.from({ length: scripts }, (_, i) => path.join(shared, `guard-${i}.mjs`)), markers: [], folders: [], unfollowed: [], claudeJson: path.join(home, ".claude.json") }),
        onChange: () => {}, watchDir: () => ({ close() {} }), fileWatch: { watchFile: () => () => {} },
        lstat: noting("lstat", (target) => fs.lstatSync(target, { bigint: true })), realpath: noting("realpath", (target) => fs.realpathSync(target)),
      });
      watcher.start();
      watcher.dispose();
      return [...looked];
    };
    const one = lookups(1);
    assert.ok(one.includes(`lstat ${path.dirname(shared)}`));
    assert.deepEqual(lookups(40), one);
  });
}

test("when too few folders can be watched, what linked settings lead to is followed before any hook's script", async (t) => {
  const home = scratchFolder(t, "packdeck-few-");
  if (!canLinkFiles(t, home)) return t.skip(NO_FILE_LINKS);
  const settings = path.join(home, ".claude", "settings.json");
  const target = path.join(home, "dotfiles", "settings.json");
  put(target, "{}");
  fs.mkdirSync(path.dirname(settings));
  fs.symlinkSync(target, settings);
  const scripts = ["lint", "format"].map((name) => path.join(home, name, "guard.mjs"));
  for (const script of scripts) put(script, "process.exit(0);\n");
  const { watcher, reported, arrive } = watching(t, () => ({ files: [settings], scripts, markers: [], folders: [], unfollowed: [], claudeJson: path.join(home, ".claude.json") }), { maxWatchers: 2 });
  watcher.start();
  assert.equal(watcher.isLimited(), true);
  for (const file of [...scripts, target]) fs.writeFileSync(file, "changed");
  await arrive([settings], "two folders");
  assert.deepEqual([...reported], [settings]);
});

test("what agents write that no rebuild reads is reported as nothing, and an item put in a followed folder is", async (t) => {
  const { home, list } = rich(t, LAYOUTS[Object.keys(LAYOUTS)[0]]);
  const { watcher, reported, arrive } = watching(t, () => list);
  watcher.start();
  const noise = [
    ".codex/state_5.sqlite-wal", ".codex/history.jsonl", ".codex/sessions/2026/12/23/rollout.jsonl", ".codex/config.toml.tmp",
    ".claude/history.jsonl", ".claude/projects/-work-api/1.jsonl", ".claude/todos/1.json",
    ".gemini/projects.json", ".gemini/config/hooks/extra.json", ".grok/sessions/1.json", ".cursor/ide_state.json", ".packdeck/threads/t1/thread.json",
  ].map((file) => path.join(home, file));
  for (const file of noise) { put(file, "1"); put(file, "22"); }
  await delay(300);
  assert.deepEqual([...reported], []);
  const items = list.folders.filter((folder) => fs.existsSync(folder)).map((folder) => path.join(folder, "added-later"));
  for (const item of items) fs.mkdirSync(item);
  await arrive(items, "added");
});

// Intent source: PACK-609's rule above, for the copies of the profiles' plugins that the hook, skill and duplicate lists
// read. The steps are those of codex plugin add, run by hand with Codex 0.180.0: it writes its settings again with the same
// words, works in a folder that is gone at the end, and leaves one new folder in the profile's own.
for (const mac of [false, true]) {
  test(`Codex installing a profile's plugin again refreshes the app, though its settings keep the same words: ${mac ? "each event read once Codex is done, as a Mac can" : "this system's own events"}`, async (t) => {
    const { home, env } = rich(t, LAYOUTS[Object.keys(LAYOUTS)[0]]);
    const requests = createPanelRequests(engineFromEnv(env));
    requests["packdeck.profile.create"]({ name: "Work" });
    requests["packdeck.profile.switch"]({ name: "Work", enabled: true });
    const settings = path.join(home, ".codex", "config.toml");
    const copies = path.join(home, ".codex", "plugins", "cache", "packdeck");
    const work = path.join(copies, ".plugin-install-4yzXxj");
    const [before, after] = ["0.0.0-h8e83d8d85bca", "0.0.0-hc7f71f39f94f"].map((version) => path.join(copies, "pd-work", version));
    put(path.join(before, ".codex-plugin", "plugin.json"), "{}");
    const reads = () => readsForWatchEnv(env);
    const lastRead = createLastRead(reads);
    lastRead.during(() => undefined);
    const listeners = new Map<string, (eventType: string, filename: string) => void>();
    const { watcher, reported, arrive } = watching(t, reads, mac ? {
      watchDir: (dir, listener) => { listeners.set(dir, listener); return { close: () => { listeners.delete(dir); } }; },
      waitForStream: () => true,
    } : {});
    watcher.start();
    put(path.join(work, "pd-work", ".codex-plugin", "plugin.json"), "{\"name\":\"pd-work\"}");
    fs.rmSync(before, { recursive: true });
    fs.renameSync(path.join(work, "pd-work"), after);
    fs.rmSync(work, { recursive: true });
    put(`${settings}.tmp`, fs.readFileSync(settings, "utf8"));
    fs.renameSync(`${settings}.tmp`, settings);
    for (const changed of [work, before, after, work, settings]) listeners.get(path.dirname(changed))?.("rename", path.basename(changed));
    await arrive([settings], "installed again");
    await delay(4 * DEBOUNCE_MS);
    assert.equal(lastRead.stillHolds([settings]), true, "the settings say nothing new");
    assert.equal(lastRead.stillHolds([...reported]), false, "the app refreshes");
  });
}

// macOS and Windows find a file whatever the letter case of its name, and macOS can spell an accent as two characters.
test("an event that spells a listed name in another letter case or accent form is reported under the list's own path", async (t) => {
  const home = scratchFolder(t, "packdeck-names-");
  const list: RebuildReads = {
    files: [path.join(home, "opencode.jsonc"), path.join(home, "R\u00e9glages.json")], scripts: [], markers: [], folders: [], unfollowed: [], claudeJson: path.join(home, ".claude.json"),
  };
  let say = (_name: string) => {};
  const reported: string[] = [];
  const watcher = createLiveWatcher({
    reads: () => list, debounceMs: 0, onChange: (event) => reported.push(...event.paths),
    watchDir: (_dir, listener) => { say = (name) => listener("change", name); return { close() {} }; },
  });
  t.after(() => watcher.dispose());
  watcher.start();
  for (const name of ["OpenCode.JSONC", "Re\u0301glages.json", "opencode.jsonc.bak"]) say(name);
  await delay(20);
  assert.deepEqual(reported, [...list.files].sort());
});

// Rule: .claude.json is reported when, and only when, the tool servers in it that a rebuild shows changed, or it could
// not be read. Every ordered pair of these contents is tried.
test("bounded check: .claude.json counts only by its tool servers, the person's and each project's (all 121 pairs)", async (t) => {
  const file = path.join(scratchFolder(t, "packdeck-claude-json-"), ".claude.json");
  const github = { command: "node", args: ["github.js"] };
  const claude = (extra: object, servers: unknown = { github }, projects: object = { "/work/api": { mcpServers: { db: { command: "psql" } }, history: ["fix login"] } }) =>
    JSON.stringify({ numStartups: 1, ...extra, mcpServers: servers, projects });
  // Those with one group name show the same tool servers.
  const contents: Array<{ group: string; text: string | null; linked?: true }> = [
    { group: "same", text: claude({}) },
    { group: "same", text: claude({ numStartups: 2, tipsHistory: { "new-user": 4 } }) },
    { group: "same", text: claude({}, { github }, { "/work/api": { mcpServers: { db: { command: "psql" } }, history: ["fix login", "add tests"] }, "/work/web": { history: ["start"] } }) },
    { group: "edited", text: claude({}, { github: { ...github, args: ["other.js"] } }) },
    { group: "added", text: claude({}, { github, files: { command: "files" } }) },
    { group: "project", text: claude({}, { github }, { "/work/api": { mcpServers: {} } }) },
    // The list of tool servers leaves out a file this large and a link, so only the marks for differing servers show them.
    { group: "marks only", text: claude({ padding: "x".repeat(2 * 1024 * 1024) }) },
    { group: "marks only", text: claude({ numStartups: 3 }), linked: true },
    { group: "marks only, edited", text: claude({}, { github: { ...github, args: ["other.js"] } }), linked: true },
    { group: "absent", text: null },
    // Half-written: nothing can be said about a change, so it always counts.
    { group: "broken", text: "{\"mcpServers\": {" },
  ];
  const target = path.join(path.dirname(file), "dotfiles.json");
  const tried = canLinkFiles(t, path.dirname(file)) ? contents : contents.filter(({ linked }) => !linked);
  const write = ({ text, linked }: (typeof contents)[number]) => {
    fs.rmSync(file, { force: true });
    if (text !== null) fs.writeFileSync(linked ? target : file, text);
    if (linked) fs.symlinkSync(target, file);
  };
  for (const before of tried) {
    for (const after of tried) {
      write(before);
      let poll = () => {};
      let reports = 0;
      const watcher = createLiveWatcher({
        reads: () => ({ files: [], scripts: [], markers: [], folders: [], unfollowed: [], claudeJson: file }), debounceMs: 0, onChange: () => { reports++; },
        fileWatch: { watchFile: (_file, listener) => { poll = listener; return () => {}; } },
      });
      watcher.start();
      write(after);
      poll();
      await delay(2);
      watcher.dispose();
      assert.equal(reports, before.group === after.group && after.group !== "broken" ? 0 : 1, `${before.group} to ${after.group}`);
    }
  }
  assert.equal(claudeServersDigest(path.dirname(file)), "not a file");
});
