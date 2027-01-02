// Intent: a fixed bug - packdeck hooks off <id> --harness grok took a hook out of Claude Code's settings, so Claude Code lost a hook
// although only Grok Build was named. Given --harness, hooks on and off must switch the hook for that agent only, or stop,
// say why and change nothing.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { leavingOut } from "../src/closed-folders.ts";
import { openEngine } from "../src/engine.ts";
import { loadStashedHooks } from "../src/hooks.ts";
import { homesFromEnv } from "../src/paths.ts";
import { commandHome, withEveryReader } from "./command-home.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const command = (name: string) => ({ type: "command", command: `echo ${name}` });
const json = (hooks: Record<string, unknown>) => `${JSON.stringify({ hooks }, null, 2)}\n`;
const bash = (...names: string[]) => json({ PreToolUse: [{ matcher: "Bash", hooks: names.map(command) }] });
const script = (name: string) => `#!/bin/sh\necho ${name}\n`;
const plugin = "export default function () {}\n";
const piPackage = (file: string) => `${JSON.stringify({ pi: { extensions: [file] } }, null, 2)}\n`;
const subagent = (name: string) => `---\nname: ${name}\ndescription: Subagent ${name}.\n---\nDo ${name}.\n`;

// A hook in every settings file and folder Packdeck can switch one in, one neighbor included.
const FILES = {
  ".claude/settings.json": bash("guard", "log"),
  ".claude/settings.local.json": bash("local"),
  ".codex/hooks.json": bash("codex"),
  ".codex/hooks/check.sh": script("check"),
  ".grok/hooks/lint.json": bash("lint"),
  ".grok/hooks/tidy.sh": script("tidy"),
  ".gemini/config/hooks.json": `${JSON.stringify({ style: { PreToolUse: [{ matcher: "*", hooks: [command("style")] }] } }, null, 2)}\n`,
  ".copilot/hooks.json": bash("copilot"),
  ".copilot/hooks/scan.sh": script("scan"),
  ".kimi/config.toml": '[[hooks]]\nevent = "PreToolUse"\ncommand = "echo kimi"\n',
  ".kimi/hooks/fmt.sh": script("fmt"),
  ".config/opencode/opencode.json": bash("opencode"),
  ".config/opencode/plugins/notify.ts": plugin,
  ".pi/agent/extensions/status.ts": plugin,
  ".pi/agent/settings.json": '{\n  "extensions": []\n}\n',
  ".cursor/hooks.json": bash("desktop"),
  ".cursor/hooks/audit.sh": script("audit"),
};

// Where each agent looks for its own hooks, and its own list of the ones it leaves out.
const OPENS: Record<string, string[]> = {
  claude: [".claude/settings.json", ".claude/settings.local.json"],
  codex: [".codex/hooks.json", ".codex/hooks"],
  grok: [".grok/requirements.toml", ".grok/hooks", ".grok/disabled-hooks"],
  antigravity: [".gemini/config/hooks.json"],
  copilot: [".copilot/hooks.json", ".copilot/hooks"],
  kimi: [".kimi/config.toml", ".kimi/hooks"],
  opencode: [".config/opencode/opencode.json", ".config/opencode/plugins"],
  pi: [".pi/agent/extensions", ".pi/agent/settings.json"],
  cursor: [".cursor/hooks.json", ".cursor/hooks"],
};
const GROK_ALSO = [...OPENS.claude, ...OPENS.cursor];

interface Layout {
  files?: Record<string, string>;
  // Each link and what it leads to, made in place of anything there.
  links?: Record<string, string>;
  grokReadsOnlyItsOwn?: true;
  // An empty ~/.grok with writes on record may be a missing drive, so hook switches must leave it alone.
  grokEmptied?: true;
  // What comes only once every hook is off, so no saved record knows of it: Grok Build and the links, or its settings.
  later?: "Grok Build" | "its settings";
  // Runs under macOS's rules for file names, which Windows shares.
  ignoresCase?: true;
  // Who reads each hook that several agents read or did. A pattern is why Packdeck never writes that file.
  readers: Record<string, string | RegExp>;
  cases: { refused: number; switched: number; notListed: number };
}

const GROK_TOO = { "claude guard": "claude and grok", "claude log": "claude and grok", "claude local": "claude and grok", "cursor desktop": "cursor and grok", "cursor audit.sh": "cursor and grok" };
const CODEX_FOLDER = { "codex codex": "codex and copilot", "codex check.sh": "codex and copilot" };
const FOLDER_LINKS = { ".copilot": ".codex", ".pi/agent/extensions": ".config/opencode/plugins" };
const LAYOUTS: Record<string, Layout> = {
  "Grok Build reads other agents' settings": {
    files: { ".agents/hooks.json": bash("shared"), ".agents/hooks/every.sh": script("every") },
    readers: GROK_TOO,
    cases: { refused: 40, switched: 48, notListed: 34 },
  },
  "Grok Build's folder is empty while Packdeck has it on record": {
    files: {
      ".grok/agents/helper.md": subagent("helper"),
      ".cursor/hooks/extra.json": bash("extra"),
      ".agents/hooks.json": bash("shared"),
      ".agents/hooks/every.sh": script("every"),
    },
    grokEmptied: true,
    readers: { ...GROK_TOO, "cursor extra": "cursor and grok" },
    cases: { refused: 16, switched: 40, notListed: 40 },
  },
  "Grok Build is set to read only its own": {
    files: { ".grok/config.toml": "[compat.claude]\nhooks = false\n\n[compat.cursor]\nhooks = false\n" },
    grokReadsOnlyItsOwn: true,
    readers: {},
    cases: { refused: 0, switched: 68, notListed: 34 },
  },
  "an agent's folder is a link to another's": {
    links: FOLDER_LINKS,
    readers: { ...GROK_TOO, ...CODEX_FOLDER, "copilot codex": "codex and copilot", "copilot check.sh": "codex and copilot", "opencode notify.ts": "pi and opencode" },
    cases: { refused: 56, switched: 26, notListed: 31 },
  },
  "one file is a link to another agent's": {
    files: { ".config/opencode/plugins/bundle/index.ts": plugin },
    links: { ".copilot/hooks.json": ".codex/hooks.json", ".copilot/hooks/borrowed.sh": ".codex/hooks/check.sh", ".grok/hooks/extra.sh": ".kimi/hooks/fmt.sh", ".codex/hooks/bundle.js": ".config/opencode/plugins/bundle/index.ts" },
    readers: { ...GROK_TOO, ...CODEX_FOLDER, "copilot codex": / is a link, and Packdeck writes no agent settings through a link/, "kimi fmt.sh": "grok and kimi", "opencode bundle": "codex and opencode" },
    cases: { refused: 58, switched: 38, notListed: 38 },
  },
  "a link further in leads to another agent's hook": {
    files: {
      ".codex/hooks/gate.js": plugin,
      ".config/opencode/plugins/kit/index.ts": plugin,
      ".config/opencode/plugins/pack/index.ts": plugin,
      ".config/opencode/plugins/pack/package.json": piPackage("./main.ts"),
      "src/far/index.ts": plugin,
      ".pi/agent/extensions/named/package.json": piPackage("./lib/index.ts"),
      ".pi/agent/extensions/listed/main.ts": plugin,
    },
    links: {
      ".grok/requirements.toml": ".kimi/config.toml",
      ".pi/agent/extensions/bundle/index.ts": ".config/opencode/plugins/notify.ts",
      ".pi/agent/extensions/named/lib": ".config/opencode/plugins/kit",
      ".pi/agent/extensions/listed/package.json": ".config/opencode/plugins/pack/package.json",
      ".config/opencode/plugins/far": "src/far",
      ".pi/agent/extensions/far.ts": ".config/opencode/plugins/far/index.ts",
      ".config/opencode/plugins/alias/index.js": ".codex/hooks/gate.js",
    },
    readers: { ...GROK_TOO, "grok kimi": / is a link, and Packdeck writes no agent settings through a link/, "kimi kimi": "grok and kimi", "opencode notify.ts": "pi and opencode", "opencode kit": "pi and opencode", "opencode pack": "pi and opencode", "opencode far": "pi and opencode", "codex gate.js": "codex and opencode" },
    cases: { refused: 64, switched: 50, notListed: 47 },
  },
  "a link spells a switched-off hook's name in other letters": {
    links: { ".copilot/hooks/borrowed.sh": ".codex/hooks/CHECK.sh" },
    later: "Grok Build",
    ignoresCase: true,
    readers: { ...GROK_TOO, "codex check.sh": "codex and copilot" },
    cases: { refused: 12, switched: 18, notListed: 15 },
  },
  "Grok Build and the links came once every hook was off": {
    links: FOLDER_LINKS,
    later: "Grok Build",
    readers: { ...GROK_TOO, ...CODEX_FOLDER, "copilot copilot": "codex and copilot", "copilot scan.sh": "codex and copilot", "opencode notify.ts": "pi and opencode" },
    cases: { refused: 20, switched: 8, notListed: 14 },
  },
  "Grok Build stopped reading other agents' settings once every hook was off": {
    files: { ".grok/config.toml": "[compat.claude]\nhooks = false\n\n[compat.cursor]\nhooks = false\n" },
    grokReadsOnlyItsOwn: true,
    later: "its settings",
    readers: { "claude guard": "claude", "claude log": "claude", "claude local": "claude", "cursor desktop": "cursor", "cursor audit.sh": "cursor" },
    cases: { refused: 10, switched: 30, notListed: 15 },
  },
};

interface Listed { id: string; command?: string; sourceFile: string; states: Array<{ harness: string; status: string }> }

// "claude guard" for Claude Code's hook that echoes guard, "codex check.sh" for a script in Codex's folder.
const nameOf = ({ id, command: line, sourceFile }: Listed) => `${id.split(":")[0]} ${/^echo (\w+)$/.exec(line ?? "")?.[1] ?? path.basename(sourceFile)}`;

function setup(t: TestContext, { files = {}, links = {}, grokReadsOnlyItsOwn, grokEmptied, later, ignoresCase }: Partial<Layout>) {
  if (ignoresCase && process.platform === "linux") {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    t.after(() => { Object.defineProperty(process, "platform", real); });
    Object.defineProperty(process, "platform", { ...real, value: "darwin" });
  }
  const { home, write, packdeck } = commandHome(t, "packdeck-hook-shared-");
  const at = (file: string) => path.join(home, file);
  const all = Object.entries({ ...FILES, ...files });
  const isGrok = ([file]: [string, string]) => file.startsWith(".grok/");
  const link = () => {
    for (const [from, to] of Object.entries(links)) {
      fs.rmSync(at(from), { recursive: true, force: true });
      fs.mkdirSync(path.dirname(at(from)), { recursive: true });
      fs.symlinkSync(at(to), at(from), path.extname(to) ? "file" : "junction");
    }
  };
  for (const [file, text] of all.filter((entry) => !later || !isGrok(entry))) write(file, text);
  if (later === "Grok Build") fs.rmSync(at(".grok"), { recursive: true });
  if (!later) link();
  const arrive = () => {
    for (const [file, text] of all.filter(isGrok)) write(file, text);
    link();
  };
  const emptyGrok = async () => {
    const { status, stderr } = await packdeck("agents", "off", "grok:agent:agents/helper.md", "--harness", "grok");
    assert.equal(status, 0, stderr);
    for (const entry of fs.readdirSync(at(".grok"))) fs.rmSync(path.join(at(".grok"), entry), { recursive: true, force: true });
  };
  // What an agent finds where it looks, through every link. An empty list of hooks left out is as good as none.
  const look = (file: string): unknown => {
    const info = fs.statSync(file, { throwIfNoEntry: false });
    if (info?.isDirectory()) return Object.fromEntries(fs.readdirSync(file).sort().map((name) => [name, look(path.join(file, name))]));
    return info ? fs.readFileSync(file, "utf8").trim() || null : null;
  };
  const seen = () => Object.fromEntries(Object.entries(OPENS).map(([agent, own]) => {
    const places = [...own, ...(agent === "grok" && !grokReadsOnlyItsOwn ? GROK_ALSO : [])];
    return [agent, places.map((file) => look(at(file)))];
  }));
  const hooks = async (): Promise<Listed[]> => {
    const listed: Listed[] = JSON.parse((await packdeck("hooks", "--json")).stdout);
    return grokEmptied ? withEveryReader(home, "hooks", listed) : listed;
  };
  const ok = async (...words: string[]) => {
    const { status, stderr } = await packdeck("hooks", ...words);
    assert.equal(status, 0, `${words.join(" ")}: ${stderr}`);
  };
  return { home, at, write, packdeck, hooks, ok, arrive, emptyGrok, seen };
}

// Bounded check of the rule: every hook of each layout, for each agent it is listed for and one it is not, off and on, as
// the only id and in a list after a hook that agent alone reads.
for (const [title, layout] of Object.entries(LAYOUTS)) {
  const linksFiles = Object.keys(layout.links ?? {}).some((link) => path.extname(link));
  test(`--harness never switches a hook for an agent it does not name: ${title}`, async (t) => {
    if (linksFiles && !canLinkFiles(t, scratchFolder(t, "packdeck-link-probe-"))) return;
    const { at, packdeck, hooks, ok, arrive, emptyGrok, seen } = setup(t, layout);
    const counts = { refused: 0, switched: 0, notListed: 0 };
    if (layout.grokEmptied) await emptyGrok();
    if (layout.later) {
      await ok("off", ...(await hooks()).map(({ id }) => id));
      arrive();
    }
    for (const action of layout.later ? ["on"] : ["off", "on"]) {
      const listed = (await hooks()).filter((hook) => (hook.states[0].status === "on") === (action === "off"));
      const readersOf = (hook: Listed) => layout.readers[nameOf(hook)];
      const aloneFor = (agent: string) => listed.find((hook) => !readersOf(hook) && hook.states[0].harness === agent)?.id;
      const start = seen();
      for (const hook of listed) {
        const agents = hook.states.map(({ harness }) => harness);
        const readers = readersOf(hook);
        if (!readers) assert.equal(agents.length, 1, nameOf(hook));
        // Last to first, since a switch that goes through writes a new record without an agent that stopped reading the file.
        for (const agent of [Object.keys(OPENS).find((other) => !agents.includes(other))!, ...agents.toReversed()]) {
          const first = aloneFor(agent) ?? hook.id;
          for (const ids of agents.includes(agent) ? [[hook.id], [first, hook.id]] : [[hook.id]]) {
            const words = [action, ...ids, "--harness", agent];
            const { status, stdout, stderr } = await packdeck("hooks", ...words);
            const now = seen();
            const context = `${nameOf(hook)}: ${words.join(" ")}: ${stderr}`;
            for (const other of Object.keys(OPENS)) if (other !== agent) assert.deepEqual(now[other], start[other], `${other} ${context}`);
            const nothing = ids.length > 1 ? "nothing was switched" : "nothing was changed";
            if (!agents.includes(agent)) {
              assert.equal(stderr, `hook ${hook.id} does not apply to harness ${agent}`, context);
              counts.notListed += 1;
            } else if (layout.grokEmptied && agent === "grok" && !hook.id.startsWith("agents:")) {
              const empty = `Packdeck found ${at(".grok")} empty`;
              const expected = ids.length > 1
                ? `${[...new Set(ids)].map((id) => `${id} cannot be switched for grok: ${empty}`).join("; ")}; nothing was switched`
                : `${empty}, so it cannot switch hooks for Grok Build terminal`;
              assert.equal(stderr, expected, context);
              counts.notListed += 1;
            } else if (typeof readers === "string" && readers !== agent) {
              const expected = layout.grokEmptied && readers === `${agent} and grok`
                ? `hook ${hook.id} comes from ${hook.sourceFile}, which Grok Build terminal may also read (Packdeck found ${at(".grok")} empty), so it cannot be switched for ${agent} alone; ${nothing}`
                : `hook ${hook.id} comes from ${hook.sourceFile}, which ${readers} ${readers.includes(" ") ? "read" : "reads"}, so it cannot be switched for ${agent} alone; ${nothing}`;
              assert.equal(stderr, expected, context);
              counts.refused += 1;
              if (agent === agents[0]) await ok(action === "off" ? "on" : "off", ...ids, "--harness", agent);
            } else if (typeof readers === "object") {
              assert.match(stderr, readers, context);
              counts.refused += 1;
            } else {
              assert.equal(status, 0, context);
              assert.notDeepEqual(now[agent], start[agent], context);
              await ok(action === "off" ? "on" : "off", ...ids);
              assert.deepEqual(seen(), start, context);
              counts.switched += 1;
              continue;
            }
            assert.deepEqual([status, stdout, now], [4, "", start], context);
          }
        }
      }
      // Without --harness each still goes off for every agent that reads it, except Grok Build compatibility JSON files
      // while ~/.grok is emptied (where ~/.grok/disabled-hooks cannot be read). A link is left leading nowhere, so switching
      // its target on again brings the hook to the link's agent too.
      const grokCompatFiles = new Set([at(".claude/settings.json"), at(".claude/settings.local.json"), at(".cursor/hooks.json")]);
      const refusedCompat = new Set<string>();
      while (action === "off") {
        const on = (await hooks()).find((hook) => hook.states[0].status === "on" && !refusedCompat.has(hook.id) && !fs.lstatSync(hook.sourceFile).isSymbolicLink());
        if (!on) break;
        if (layout.grokEmptied && grokCompatFiles.has(on.sourceFile)) {
          const before = seen();
          const { status, stdout, stderr } = await packdeck("hooks", "off", on.id);
          assert.equal(status, 1, `${on.id}: ${stderr}`);
          assert.equal(stdout, "");
          assert.equal(
            stderr,
            `${at(".grok/disabled-hooks")} could not be read (Packdeck found ${at(".grok")} empty), so Packdeck cannot check whether editing ${on.sourceFile} would shift a disabled hook`,
          );
          assert.deepEqual(seen(), before);
          refusedCompat.add(on.id);
          continue;
        }
        await ok("off", on.id);
      }
      if (layout.grokEmptied && action === "off") assert.equal(refusedCompat.size, 4);
    }
    if (layout.grokEmptied) assert.deepEqual(fs.readdirSync(at(".grok")), []);
    assert.deepEqual(counts, layout.cases);
  });
}

test("hooks switched off before ~/.grok is emptied still refuse --harness on for Claude Code, Cursor and Grok Build", async (t) => {
  const { at, packdeck, hooks, ok, emptyGrok, seen } = setup(t, {
    files: { ".grok/agents/helper.md": subagent("helper"), ".cursor/hooks/extra.json": bash("extra") },
  });
  const targets = (await hooks()).filter((hook) => hook.id.startsWith("claude:") || hook.id.startsWith("cursor:"));
  assert.equal(targets.length, 6);
  for (const hook of targets) await ok("off", hook.id);
  await emptyGrok();
  const start = seen();
  const empty = `Packdeck found ${at(".grok")} empty`;
  for (const hook of targets) {
    const owner = hook.id.startsWith("claude:") ? "claude" : "cursor";
    for (const agent of [owner, "grok"]) {
      for (const ids of [[hook.id], [hook.id, hook.id]]) {
        const { status, stdout, stderr } = await packdeck("hooks", "on", ...ids, "--harness", agent);
        const nothing = ids.length > 1 ? "nothing was switched" : "nothing was changed";
        const expected = agent === "grok"
          ? (ids.length > 1
              ? `${hook.id} cannot be switched for grok: ${empty}; nothing was switched`
              : `${empty}, so it cannot switch hooks for Grok Build terminal`)
          : `hook ${hook.id} comes from ${hook.sourceFile}, which Grok Build terminal may also read (${empty}), so it cannot be switched for ${agent} alone; ${nothing}`;
        assert.equal(stderr, expected);
        assert.deepEqual([status, stdout, seen()], [4, "", start]);
      }
    }
  }
  assert.deepEqual(fs.readdirSync(at(".grok")), []);
});

test("system allow_managed_hooks_only still applies beside emptied ~/.grok, while a left-out stand-in ~/.grok cannot hide Grok Build", async (t) => {
  const { home, at, write, packdeck, hooks, ok, emptyGrok, seen } = setup(t, {
    files: { ".grok/agents/helper.md": subagent("helper"), ".cursor/hooks/extra.json": bash("extra") },
  });
  process.env.PACKDECK_GROK_SYSTEM_DIR = at("etc-grok");
  write("etc-grok/requirements.toml", "allow_managed_hooks_only = true\n");
  await emptyGrok();
  const start = seen();
  const grokCompatFiles = new Set([at(".claude/settings.json"), at(".claude/settings.local.json"), at(".cursor/hooks.json")]);
  const targets = (await hooks()).filter((item) => item.id.startsWith("claude:") || item.id.startsWith("cursor:"));
  assert.equal(targets.length, 6);
  for (const hook of targets) {
    const owner = hook.id.startsWith("claude:") ? "claude" : "cursor";
    if (grokCompatFiles.has(hook.sourceFile)) {
      // System allow_managed_hooks_only clears the --harness shared-reader refusal, and the compat disabled-hooks guard still stops edits while ~/.grok is emptied.
      const { status, stdout, stderr } = await packdeck("hooks", "off", hook.id, "--harness", owner);
      assert.equal(status, 1, `${hook.id}: ${stderr}`);
      assert.equal(stdout, "");
      assert.equal(
        stderr,
        `${at(".grok/disabled-hooks")} could not be read (Packdeck found ${at(".grok")} empty), so Packdeck cannot check whether editing ${hook.sourceFile} would shift a disabled hook`,
      );
      assert.deepEqual(seen(), start);
      continue;
    }
    await ok("off", hook.id, "--harness", owner);
    assert.notDeepEqual(seen()[owner], start[owner]);
    await ok("on", hook.id, "--harness", owner);
  }
  assert.deepEqual(seen(), start);
  assert.deepEqual(fs.readdirSync(at(".grok")), []);

  // Without system policy, a left-out ~/.grok (e.g. replaced or closed) whose stand-in config disables compat or sets
  // allow_managed_hooks_only still counts as a reader of Claude Code and Cursor hooks, while scanHooks keeps
  // allow_managed_hooks_only in force for the replacement folder's own config.toml and hooks/*.json hooks.
  fs.rmSync(at("etc-grok"), { recursive: true, force: true });
  const standInConfig = '[compat.claude]\nhooks = false\n\n[compat.cursor]\nhooks = false\n\n[[hooks]]\nevent = "PreToolUse"\ncommand = "echo own-toml"\n';
  const standInJson = bash("own-json");
  write(".grok/managed_config.toml", "allow_managed_hooks_only = true\n");
  write(".grok/config.toml", standInConfig);
  write(".grok/hooks/own.json", standInJson);
  const homes = homesFromEnv(process.env, home);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  const leftOut = [{ path: homes.grok, error: Object.assign(new Error("replaced"), { code: "ENOENT" }), record: "waiting" }];
  const allHooks = engine.hooks();
  const claudeHook = allHooks.find((item) => item.id.startsWith("claude:"))!;
  const cursorHook = allHooks.find((item) => item.id.startsWith("cursor:"))!;
  const suppressedOwn = allHooks.filter((item) => item.id.startsWith("grok:") && (item.command === "echo own-toml" || item.command === "echo own-json"));
  assert.equal(suppressedOwn.length, 2);
  const beforeStandIn = seen();
  const replaced = `Packdeck still has to put back what a stopped change wrote in ${homes.grok}, and that folder is gone or is another one now`;
  for (const [hook, owner] of [[claudeHook, "claude"], [cursorHook, "cursor"]] as const) {
    leavingOut(leftOut, () => {
      assert.throws(
        () => engine.toggleHook(hook.id, false, owner, undefined, "named"),
        (error: Error) => error.message === `hook ${hook.id} comes from ${hook.sourceFile}, which Grok Build terminal may also read (${replaced}), so it cannot be switched for ${owner} alone; nothing was changed`,
      );
      assert.throws(
        () => engine.switchNamedHooks([hook.id], false, owner),
        (error: Error) => error.message === `hook ${hook.id} comes from ${hook.sourceFile}, which Grok Build terminal may also read (${replaced}), so it cannot be switched for ${owner} alone; nothing was switched`,
      );
    });
  }
  const scannedWhileLeftOut = leavingOut(leftOut, () => engine.hooks());
  for (const hook of suppressedOwn) {
    const shown = scannedWhileLeftOut.find((item) => item.id === hook.id);
    assert.ok(shown && shown.states.every((state) => !state.canToggle && /Suppressed by allow_managed_hooks_only/.test(state.detail ?? "")));
    leavingOut(leftOut, () => {
      assert.throws(() => engine.toggleHook(hook.id, false), /still has to put back what a stopped change wrote/);
      assert.throws(() => engine.switchNamedHooks([hook.id], false), /still has to put back what a stopped change wrote.*nothing was switched$/);
    });
  }
  assert.equal(fs.readFileSync(at(".grok/config.toml"), "utf8"), standInConfig);
  assert.equal(fs.readFileSync(at(".grok/hooks/own.json"), "utf8"), standInJson);
  assert.deepEqual(loadStashedHooks(homes.packdeck), []);
  assert.deepEqual(seen(), beforeStandIn);
});

test("another definite reader still governs beside emptied ~/.grok without blaming ~/.grok", async (t) => {
  const { at, packdeck, hooks, emptyGrok, seen } = setup(t, {
    files: { ".grok/agents/helper.md": subagent("helper"), ".cursor/hooks/extra.json": bash("extra") },
    links: { ".codex/hooks": ".cursor/hooks" },
  });
  await emptyGrok();
  const start = seen();
  const shared = (await hooks()).filter((item) => item.id.startsWith("cursor:") && (item.sourceFile.endsWith("audit.sh") || item.sourceFile.endsWith("extra.json")));
  assert.equal(shared.length, 2);
  for (const hook of shared) {
    for (const ids of [[hook.id], [hook.id, hook.id]]) {
      const { status, stdout, stderr } = await packdeck("hooks", "off", ...ids, "--harness", "cursor");
      const nothing = ids.length > 1 ? "nothing was switched" : "nothing was changed";
      assert.equal(stderr, `hook ${hook.id} comes from ${hook.sourceFile}, which codex and cursor read, so it cannot be switched for cursor alone; ${nothing}`);
      assert.deepEqual([status, stdout, seen()], [4, "", start]);
    }
  }
  assert.deepEqual(fs.readdirSync(at(".grok")), []);
});
