import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { closed, passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles, contents } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// The engine can keep its own scan results. Only the agent files and their link targets must stay untouched.
function agentTree(home: string) {
  return contents(home).filter((name) => !/^\.packdeck[\\/]/.test(name));
}

function expectReadError(message: string, file: string): void {
  assert.equal(message.split(file).length - 1, 1, message);
  assert.ok(message.includes(`${path.basename(file)} could not be read:`), message);
  assert.doesNotMatch(message, /was not written/i);
}

// Library's failed-read regression and VISION.md, “Failures are named, never guessed”: a failed read names the
// file and leaves it alone. A paused editor still has to account for plugins the agent loads independently.
test("bounded check: Library and its readers name unreadable settings and plugin lists without changing them", { skip: readsEverything }, (t) => {
  const root = scratchFolder(t, "packdeck-library-unread-");
  const links = canLinkFiles(t, root);
  const files = [
    ["claude", ".claude/plugins/installed_plugins.json", "plugins"],
    ["claude", ".claude/settings.json", "both"],
    ["codex", ".codex/config.toml", "both"],
    ["antigravity", ".gemini/config/config.json", "plugins"],
    ["antigravity", ".gemini/config/skills.json", "skills"],
    ["grok", ".grok/config.toml", "skills"],
    ["pi", ".pi/agent/settings.json", "skills"],
  ] as const;
  for (const [agent, relative, readers] of files) {
    const json = relative.endsWith(".json");
    const problems = ["denied", "folder"];
    if (links) problems.push("link");
    if (json) problems.push("invalid JSON", "null");
    if (!json) problems.push("invalid header");
    if (agent === "grok") problems.push("invalid array");
    for (const problem of problems) {
      const badHeader = problem === "invalid header";
      for (const paused of readers !== "skills" || badHeader ? [false, true] : [false]) {
        const label = `${agent}-${path.basename(relative)}-${problem}-${paused ? "paused" : "active"}`;
        const home = path.join(root, label);
        const homes = defaultHomes(home);
        const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
        if (paused) {
          engine.plugins.apply({ operations: [{ op: "switch", id: `agent:${agent}`, enabled: false }] });
          assert.ok(engine.plugins.off().includes(`agent:${agent}`), label);
        }
        const file = path.join(home, relative);
        const target = problem === "link" ? path.join(home, "dotfiles", path.basename(file)) : file;
        if (problem === "folder") fs.mkdirSync(file, { recursive: true });
        else if (problem === "invalid JSON") write(file, '{"token": previewKey}');
        else if (problem === "null") write(file, "null\n");
        else if (badHeader) write(file, '[plugins."lint\\q@team"]\nenabled = true\n');
        else if (problem === "invalid array") write(file, '[skills]\ndisabled = ["lint\\q"]\n');
        else {
          write(target, json ? "{}\n" : "");
          if (problem === "link") {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.symlinkSync(target, file);
          }
        }
        const before = agentTree(home);
        const reopen = problem === "denied" || problem === "link" ? denyRead(target) : undefined;
        try {
          const requests = createPanelRequests(engine);
          const check = (action: () => unknown) => assert.throws(action, (error: Error) => {
            expectReadError(error.message, file);
            return true;
          }, label);
          requests["packdeck.scan"]();
          const snapshot = requests["packdeck.snapshot"]();
          expectReadError(snapshot.settingsError ?? "", file);
          assert.ok(!JSON.stringify(snapshot).includes("previewKey"), "A parser excerpt must not reveal settings in any part of the snapshot");
          // Inventory can ignore malformed plugin fields that only plugin discovery needs.
          const blocked = problem === "denied" || problem === "link" || problem === "folder";
          if (!paused && readers !== "plugins" && (blocked || agent === "grok")) check(() => engine.installed());
          if (badHeader) check(() => engine.agents());
          if (badHeader && agent === "grok") check(() => engine.hooks());
          if (readers !== "skills" || badHeader) {
            check(() => engine.mcpSnapshot());
            check(() => engine.parts());
            if (!paused && readers !== "skills") check(() => engine.skillsKeptByPlugins());
          }
          if (!paused && agent === "grok") check(() => engine.grokSkillsOff());
          if (agent === "antigravity" && readers === "skills") {
            if (blocked) check(() => engine.antigravityExcludes());
            else assert.deepEqual(engine.antigravityExcludes(), [], "This reader tolerates malformed JSON, unlike a failed file read");
          }
        } finally {
          reopen?.();
        }
        assert.deepEqual(agentTree(home), before, label);
      }
    }
  }
});

// VISION.md, “Failures are named, never guessed”: the same file diagnosis must survive failures in
// compatibility checks, managed hook policy and agent detection, not just the main settings reader.
test("bounded check: Library names failed compatibility, hook policy and Gemini CLI settings reads", { skip: readsEverything }, (t) => {
  const root = scratchFolder(t, "packdeck-library-policy-");
  const cases: Array<{ file: string; text: string; reader: "dedupe" | "hooks" | "installed" }> = [];
  for (const section of ["compat.claude", "compat.cursor"]) {
    for (const key of ["skills", "agents", "hooks"]) {
      cases.push({ file: ".grok/config.toml", text: `[${section}]\n${key} = [\n`, reader: "dedupe" });
    }
  }
  const header = '[hooks."lint\\q"]\n';
  for (const dir of [".grok", "system"]) {
    for (const file of ["managed_config.toml", "requirements.toml"]) {
      cases.push({ file: `${dir}/${file}`, text: header, reader: "hooks" });
    }
  }
  // A true flag ends policy discovery early. The signature or hook reader must then diagnose the bad header.
  for (const file of [".grok/requirements.toml", "system/managed_config.toml"]) {
    cases.push({ file, text: `allow_managed_hooks_only = true\n${header}`, reader: "hooks" });
  }
  for (const dir of [".kimi", ".kimi-code"]) cases.push({ file: `${dir}/config.toml`, text: header, reader: "hooks" });
  if (!passesThrough && canLinkFiles(t, root)) {
    for (const name of ["settings.json", "GEMINI.md"]) cases.push({ file: `.gemini/${name}`, text: "{}\n", reader: "installed" });
  }
  for (const [index, item] of cases.entries()) {
    const home = path.join(root, String(index));
    const homes = { ...defaultHomes(home), grokSystem: path.join(home, "system") };
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
    if (item.reader === "dedupe") engine.setGrokDedupeMode("disable-compat");
    const file = path.join(home, item.file);
    write(path.join(homes.grok, "hooks/verify.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "npm run verify" }] }] } }));
    const folder = path.join(home, "dotfiles");
    if (item.reader === "installed") {
      const target = path.join(folder, path.basename(file));
      write(target, item.text);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.symlinkSync(target, file);
    } else write(file, item.text);
    const before = agentTree(home);
    const reopen = item.reader === "installed" ? denyRead(folder) : undefined;
    try {
      const requests = createPanelRequests(engine);
      const named = (error: Error) => {
        expectReadError(error.message, file);
        return true;
      };
      const snapshot = requests["packdeck.snapshot"]();
      expectReadError(snapshot.settingsError ?? "", file);
      const hook = snapshot.hooks.find((h) => h.command === "npm run verify");
      assert.ok(hook, "A readable hook remains in the list");
      if (item.file.endsWith("requirements.toml") || item.file.endsWith("managed_config.toml")) {
        assert.equal(hook.states[0].status, item.text.startsWith("allow_managed_hooks_only") ? "off-external" : "read-only");
        assert.equal(hook.states[0].canToggle, false);
      }
      requests["packdeck.scan"]();
      expectReadError(requests["packdeck.snapshot"]().settingsError ?? "", file);
      assert.throws(() => engine[item.reader](), named);
    } finally {
      reopen?.();
    }
    assert.deepEqual(agentTree(home), before, item.file);
  }
});

// A failed lookup behind a settings link must not be treated as a first run with no settings.
test("bounded check: Library distinguishes denied settings lookups from absent files", { skip: readsEverything || passesThrough }, (t) => {
  const home = scratchFolder(t, "packdeck-library-linked-");
  if (!canLinkFiles(t, home)) return t.skip("Needs file links");
  const homes = defaultHomes(home);
  const requests = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false }));
  const read = requests["packdeck.snapshot"];
  write(path.join(homes.codex, "skills/review/SKILL.md"), "---\nname: review\ndescription: Check a patch.\n---\n");
  assert.equal(read().settingsError, undefined);
  const folder = path.join(home, "dotfiles");
  const files = [".claude/plugins/installed_plugins.json", ".claude/settings.json", ".codex/config.toml", ".pi/agent/settings.json",
    ".gemini/config/config.json", ".gemini/config/skills.json", ".grok/config.toml"].map((relative) => {
    const file = path.join(home, relative);
    const target = path.join(folder, relative);
    write(target, relative.endsWith(".json") ? "{}" : 'model = "gpt-5"\n');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.symlinkSync(target, file);
    return file;
  });
  const before = agentTree(home);
  closed([folder], () => {
    const snapshot = read();
    for (const file of files) expectReadError(snapshot.settingsError ?? "", file);
    assert.equal(snapshot.installed[0].states.find((s) => s.harness === "codex")?.canToggle, false);
  });
  assert.equal(read().settingsError, undefined);
  closed([homes.claude], () => {
    const snapshot = read();
    assert.ok(snapshot.unopenedFolders.some((folder) => folder.path === homes.claude));
    assert.equal(snapshot.settingsError, undefined, "the closed home is already named");
  });
  assert.deepEqual(agentTree(home), before);
});

// Policy lookup may stop early on a confirmed restriction, but the hook list still reads user requirements.
test("bounded check: Library reports skipped policy files without guessing hook activity", { skip: readsEverything }, (t) => {
  for (const managed of [false, true]) for (const problem of ["denied", "folder", "too large"]) {
    const home = scratchFolder(t, "packdeck-library-requirements-");
    const homes = defaultHomes(home);
    const read = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false }))["packdeck.snapshot"];
    const file = path.join(homes.grok, "requirements.toml");
    write(path.join(homes.grok, "config.toml"), `allow_managed_hooks_only = ${managed}\n`);
    const hook = { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "npm run check" }] }] } };
    for (const name of ["build", "review"]) write(path.join(homes.grok, `hooks/${name}.json`), JSON.stringify(hook));
    if (problem === "folder") fs.mkdirSync(file);
    else write(file, problem === "denied" ? "signed = true\n" : "# Local requirements\n".repeat(60_000));
    const before = agentTree(home);
    closed(problem === "denied" ? [file] : [], () => {
      const snapshot = read();
      expectReadError(snapshot.settingsError ?? "", file);
      assert.deepEqual(snapshot.hooks.map((row) => row.states[0].status), Array(2).fill(managed ? "off-external" : "read-only"));
      assert.ok(!snapshot.dedupe.activeDuplicates.some((d) => d.harness === "grok" && d.kind === "hook"));
    });
    assert.deepEqual(agentTree(home), before);
  }
});

// VISION.md: deciding which copies load needs positive evidence, not defaults from an unreadable configuration.
test("bounded check: Library makes no shadowing or repair claims from an unreadable Grok configuration", { skip: readsEverything }, (t) => {
  const home = scratchFolder(t, "packdeck-library-shadow-");
  const homes = defaultHomes(home);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  const read = createPanelRequests(engine)["packdeck.snapshot"];
  engine.setGrokDedupeMode("disable-compat");
  for (const root of [homes.claude, homes.grok]) {
    write(path.join(root, "agents/planner.md"), "---\nname: planner\ndescription: Plan a release.\n---\nRead the release notes.\n");
    write(path.join(root, "skills/review/SKILL.md"), "---\nname: review\ndescription: Review the release notes.\n---\n");
  }
  write(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "pd-leaked@packdeck": true, "pd-foreign@packdeck": true } }));
  fs.mkdirSync(path.join(homes.grok, "plugins/pd-foreign"), { recursive: true });
  const file = path.join(homes.grok, "config.toml");
  write(file, '[plugins]\ndisabled = ["pd-leaked"]\n[subagents.toggle]\nplanner = false\n');
  const before = agentTree(home);
  closed([file], () => {
    const { subagents, dedupe } = read();
    assert.equal(subagents.length, 2);
    assert.ok(subagents.every((agent) => agent.duplicateStatus.status === "unique"), "No agent shadows an unverified copy");
    assert.ok(![...dedupe.activeDuplicates, ...dedupe.shadowed].some((d) => d.harness === "grok"));
    assert.ok(!dedupe.grokFallbacks.some((item) => item.leaked));
    assert.ok(dedupe.warnings.some((w) => w.code === "grok-foreign-plugin"));
    assert.ok(!dedupe.warnings.some((w) => w.code === "claude-fallback-plugin" || w.code === "grok-compat-drift"));
  });
  assert.deepEqual(agentTree(home), before);
  write(file, "");
  const { subagents, dedupe } = read();
  assert.ok(subagents.some((agent) => agent.duplicateStatus.status === "shadowed"));
  assert.ok(dedupe.grokFallbacks.some((item) => item.slug === "pd-leaked" && item.leaked));
  assert.ok(dedupe.warnings.some((w) => w.code === "grok-compat-drift"));
});

// System policy lives outside the agent homes, so a named closed agent home cannot explain its absence.
test("bounded check: Library names inaccessible system policy before inferring hook activity", { skip: readsEverything || passesThrough }, (t) => {
  const home = scratchFolder(t, "packdeck-system-policy-");
  const homes = { ...defaultHomes(home), grokSystem: path.join(home, "system") };
  const read = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false }))["packdeck.snapshot"];
  write(path.join(homes.grok, "hooks/verify.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "npm run verify" }] }] } }));
  const requirements = path.join(homes.grokSystem, "requirements.toml");
  const managed = path.join(homes.grokSystem, "managed_config.toml");
  write(requirements, "allow_managed_hooks_only = true\n");
  write(managed, "# Managed hooks\n");
  const before = agentTree(home);
  closed([homes.grokSystem], () => {
    const snapshot = read();
    for (const file of [requirements, managed]) expectReadError(snapshot.settingsError ?? "", file);
    assert.equal(snapshot.hooks[0].states[0].status, "read-only");
  });
  assert.equal(read().hooks[0].states[0].status, "off-external");
  assert.deepEqual(agentTree(home), before);
});

// An installed Claude plugin can be explicitly disabled in either settings file. Only known leaks warrant repair.
test("bounded check: Library keeps independent Grok findings when Claude overrides cannot be read", { skip: readsEverything }, (t) => {
  const home = scratchFolder(t, "packdeck-claude-overrides-");
  const homes = defaultHomes(home);
  const read = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false }))["packdeck.snapshot"];
  write(path.join(homes.grok, "config.toml"), '[plugins]\nenabled = ["pd-other"]\ndisabled = ["pd-other"]\n');
  write(path.join(homes.claude, "plugins/installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "pd-review@packdeck": [{ scope: "user" }], "pd-other@packdeck": [{ scope: "user" }] } }));
  const settings = ["settings.json", "settings.local.json"].map((name) => path.join(homes.claude, name));
  for (const file of settings) {
    write(settings[0], JSON.stringify({ enabledPlugins: { "pd-review@packdeck": true } }));
    write(file, JSON.stringify({ enabledPlugins: { "pd-review@packdeck": false } }));
    const before = agentTree(home);
    closed([file], () => {
      const snapshot = read();
      expectReadError(snapshot.settingsError ?? "", file);
      assert.deepEqual(snapshot.dedupe.grokFallbacks.filter((entry) => entry.leaked).map((entry) => entry.slug), ["pd-other"]);
      assert.ok(!snapshot.dedupe.warnings.some((w) => w.code === "claude-fallback-plugin" && w.message.includes("pd-review")));
    });
    assert.deepEqual(agentTree(home), before);
  }
});

// A moved copy is still on only when the same agent can be shown to load a second copy.
test("bounded check: Library does not count a settings-locked copy as loading elsewhere", { skip: readsEverything }, (t) => {
  const home = scratchFolder(t, "packdeck-library-moved-");
  const homes = defaultHomes(home);
  for (const root of [".agents", ".codex"]) write(path.join(home, root, "skills/review/SKILL.md"), "---\nname: review\ndescription: Review a patch.\n---\n");
  fs.mkdirSync(path.join(home, ".cursor"));
  const config = path.join(homes.codex, "config.toml");
  write(config, 'model = "gpt-5"\n');
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  engine.scan();
  const read = createPanelRequests(engine)["packdeck.snapshot"];
  const doubled = () => {
    const { activeDuplicates, shadowed } = read().dedupe;
    return [...activeDuplicates, ...shadowed].filter((entry) => entry.name === "review").map((entry) => entry.harness);
  };
  assert.ok(doubled().includes("codex"));
  closed([config], () => {
    const agents = doubled();
    assert.ok(!agents.includes("codex") && agents.includes("cursor"), "A second reader still sees both copies");
  });
  engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "review", harness: "cursor", enabled: false });
  const moved = () => read().installed.find((row) => row.quarantined)?.states.find((state) => state.harness === "codex")?.status;
  const before = agentTree(home);
  closed([config], () => assert.equal(moved(), "quarantined"));
  assert.equal(moved(), "on-elsewhere");
  assert.deepEqual(agentTree(home), before);
  write(config, '[plugins."lint\\q@team"]\nenabled = true\n');
  assert.equal(moved(), "quarantined", "An undecodable header also leaves the other copy unverified");
});

// Library recovery: one or more failed reads must not hide independent files or reuse the last scan.
test("bounded check: Library retains readable inventory for every combination of five failed settings reads", { skip: readsEverything }, (t) => {
  const home = scratchFolder(t, "packdeck-library-rows-");
  const homes = defaultHomes(home);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  const requests = createPanelRequests(engine);
  const files = [
    [".claude/plugins/installed_plugins.json", '{"version":2,"plugins":{}}'],
    [".claude/settings.json", '{"skillOverrides":{"workbench":"off"}}'],
    [".codex/config.toml", 'model = "gpt-5"\n'],
    [".pi/agent/settings.json", "{}"],
    [".grok/config.toml", "[subagents.toggle]\nplanner = false\n"],
  ].map(([relative, text]) => {
    const file = path.join(home, relative);
    write(file, text);
    return file;
  });
  write(path.join(homes.claude, "skills/workbench/SKILL.md"), "---\nname: workbench\ndescription: Collect the notes for a code review.\n---\n");
  write(path.join(homes.codex, "skills/release-notes/SKILL.md"), "---\nname: release-notes\ndescription: Draft release notes from merged changes.\n---\n");
  write(path.join(homes.codex, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "npm run check-command" }] }] } }));
  write(path.join(homes.grok, "hooks/build.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "npm run build" }] }] } }));
  write(path.join(home, ".pi/agent/extensions/notes.ts"), "export default function notes(pi) { pi.registerCommand('notes', { handler: async () => {} }); }\n");
  write(path.join(homes.claude, "commands/ship.md"), "List each merged change.\n");
  write(path.join(homes.claude, "agents/planner.md"), "---\nname: planner\ndescription: Plan a feature.\n---\nName the checks.\n");
  write(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "docs-server" } } }));
  const before = agentTree(home);
  for (let mask = (1 << files.length) - 1; mask >= 0; mask--) {
    const failed = files.filter((_, index) => mask & (1 << index));
    const restore: Array<() => void> = [];
    try {
      for (const file of failed) restore.push(denyRead(file));
      const snapshot = requests["packdeck.snapshot"]();
      const errors = snapshot.settingsError?.split("\n") ?? [];
      assert.equal(errors.length, failed.length, `mask ${mask}: ${errors.join("; ")}`);
      for (const file of failed) expectReadError(errors.find((line) => line.includes(file)) ?? "", file);
      const { installed, hooks, commands, subagents, mcpServers } = snapshot;
      assert.deepEqual(installed.map((s) => s.name).sort(), ["release-notes", "workbench"]);
      assert.ok(hooks.some((h) => h.command === "npm run check-command"));
      assert.ok(commands.some((c) => c.name === "ship"));
      const build = hooks.find((hook) => hook.command === "npm run build")?.states[0];
      assert.equal(build?.status, failed.includes(files[4]) ? "read-only" : "on");
      const planner = subagents.find((a) => a.name === "planner")?.states.find((st) => st.harness === "grok");
      assert.equal(planner?.status, failed.includes(files[4]) ? "read-only" : "off-external");
      const extension = hooks.find((hook) => hook.sourceFile.endsWith("notes.ts"))?.states[0];
      assert.equal(extension?.status, failed.includes(files[3]) ? "read-only" : "on");
      assert.ok(mcpServers.some((m) => m.name === "docs"));
      for (const [name, agent, file, status] of [["workbench", "claude", files[1], "off-external"], ["release-notes", "codex", files[2], "on"]]) {
        const state = installed.find((item) => item.name === name)?.states.find((entry) => entry.harness === agent);
        assert.equal(state?.status, failed.includes(file) ? "read-only" : status);
        assert.equal(state?.canToggle, !failed.includes(file));
        if (failed.includes(file)) assert.ok(!snapshot.skillsLoaded[agent]?.includes(name));
      }
    } finally {
      for (const reopen of restore) reopen();
    }
    assert.deepEqual(agentTree(home), before);
  }
});

// VISION.md, “One engine serves both front ends”: the command must carry the same diagnosis, not just a failing exit.
test("installed and parts name failed settings and plugin reads", { skip: readsEverything }, (t) => {
  const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));
  for (const [command, relative, text] of [
    ["parts", ".claude/plugins/installed_plugins.json", '{"version":2,"plugins":{}}'],
    ["installed", ".codex/config.toml", ""],
    ["parts", ".claude/settings.json", "{ broken json"],
  ]) {
    const home = scratchFolder(t, "packdeck-cli-read-");
    const file = path.join(home, relative);
    write(file, text);
    const before = agentTree(home);
    const reopen = relative.endsWith("settings.json") ? undefined : denyRead(file);
    try {
      const cli = spawnSync(process.execPath, [bin, command], { env: fileOnlyEnv(home), encoding: "utf8" });
      assert.ifError(cli.error);
      assert.ok(cli.status !== null && cli.status !== 0);
      expectReadError(cli.stderr, file);
    } finally {
      reopen?.();
    }
    assert.deepEqual(agentTree(home), before);
  }
});

// A switch can edit settings.json, but Claude Code owns installed_plugins.json even during a switch.
test("profile checks report a read failure for Claude Code’s own plugin list", { skip: readsEverything }, (t) => {
  const home = scratchFolder(t, "packdeck-settings-check-");
  const homes = defaultHomes(home);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  engine.createProfile("Daily");
  const catalog = path.join(homes.claude, "plugins", "installed_plugins.json");
  write(catalog, '{"version":2,"plugins":{}}\n');
  const before = agentTree(home);
  const reopen = denyRead(catalog);
  try {
    const unread = engine.plugins.check({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
    assert.equal(unread.ok, false);
    expectReadError(unread.refusals[0].text, catalog);
  } finally {
    reopen();
  }
  assert.deepEqual(agentTree(home), before);
});
