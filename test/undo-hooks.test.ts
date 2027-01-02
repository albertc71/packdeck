import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

type Journal = { takeovers: unknown[]; files: Record<string, { entries: { pointer: string; wrote?: string }[] }> };

const posix = { skip: process.platform === "win32" && "Direct env scripts use POSIX executable lookup" };

function work(t: TestContext, direct: boolean) {
  const root = scratchFolder(t, "packdeck-undo-hooks-");
  const homes = defaultHomes(root);
  const bin = path.join(root, "bin");
  for (const dir of [bin, homes.claude, homes.codex, homes.grok]) fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync("/bin/sh", path.join(bin, "sh"));
  const pack = path.join(root, "guard");
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o755 });
  };
  const declared = (script: string) => JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `${direct ? "" : "sh "}"${script}"` }] }] } });
  const body = '#!/usr/bin/env sh\nprintf "%s\\n" "$0"\n';
  const own = path.join(root, "check.sh");
  write(own, body);
  write(path.join(pack, "check.sh"), body);
  write(path.join(pack, ".claude-plugin/plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
  write(path.join(pack, "hooks/hooks.json"), declared("${CLAUDE_PLUGIN_ROOT}/check.sh"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const added = engine.add(pack);
  const [hook] = engine.hooks({ sourceKind: "library" });
  engine.allowPart(hook.id, hook.approvalHash!);
  for (const name of ["Work", "Other"]) {
    engine.createProfile(name);
    engine.addToProfile(name, added.id);
  }
  const first = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
  const agents = {
    claude: { plugin: path.join(homes.packdeck, "generated/marketplace/plugins/pd-work"), file: "hooks/hooks.json", settings: path.join(homes.claude, "settings.local.json") },
    codex: { plugin: path.join(homes.packdeck, "generated/marketplace/plugins/pd-work"), file: "hooks/codex-hooks.json", settings: path.join(homes.codex, "hooks.json") },
    grok: { plugin: path.join(homes.grok, "plugins/pd-work"), file: "hooks/hooks.json", settings: path.join(homes.grok, "hooks/mine.json") },
  };
  return { root, homes, engine, agents, first, own, bin, mine: declared(own), declared, write };
}

function commandsIn(file: string): string[] {
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")).hooks.PreToolUse ?? []).flatMap((group: { hooks: { command: string }[] }) => group.hooks.map((hook) => hook.command)) : [];
}

function runHooks(root: string, bin: string, plugin: string, found: boolean, commands: string[], own: string): string[] {
  const env = { ...fileOnlyEnv(root), PATH: found ? bin : path.join(root, "empty"), PLUGIN_ROOT: plugin, CLAUDE_PLUGIN_ROOT: plugin };
  return commands.flatMap((command) => {
    const call = spawnSync("/bin/sh", ["-c", command], { env, encoding: "utf8" });
    assert.equal(call.status, !found && command.includes(own) ? 127 : 0, call.stderr);
    return call.stdout.split("\n").filter(Boolean);
  });
}

// History and Undo: adding a matching hook outside the set must not bring back two runs. When the script starts
// through env, the pack still has to cover a missing interpreter (README, Agents and folders).
test("Undo follows the current settings hook in each agent, even for an unchanged Grok Build publication", posix, (t) => {
  for (const direct of [true, false]) for (const turnOff of [true, false]) for (const codex of [true, false]) for (const grok of [true, false]) {
    const { root, engine, agents: { codex: codexAgent, grok: grokAgent }, first, own, bin, mine, write } = work(t, direct);
    const context = JSON.stringify({ direct, turnOff, codex, grok });
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: turnOff ? "profile:Work" : "profile:Other", enabled: !turnOff }] });
    if (codex) write(codexAgent.settings, mine);
    if (grok) write(grokAgent.settings, mine);
    engine.plugins.undo(set.id);
    for (const [name, { plugin, file, settings }] of Object.entries({ codex: codexAgent, grok: grokAgent })) {
      const added = name === "codex" ? codex : grok;
      assert.equal(fs.existsSync(settings) && fs.readFileSync(settings, "utf8"), added && mine, `${name} settings ${context}`);
      const pack = commandsIn(path.join(plugin, file));
      assert.equal(pack.length, added && !direct ? 0 : 1, `${name} pack commands ${context}`);
      for (const found of direct ? [true, false] : [true]) {
        const runs = runHooks(root, bin, plugin, found, [...commandsIn(settings), ...pack], own);
        assert.equal(runs.length, 1, `${name} with program ${found} ${context}: ${runs}`);
        if (added && found) assert.equal(runs[0], own);
        else assert.ok(runs[0].startsWith(plugin + path.sep), runs[0]);
      }
    }
    engine.plugins.undo(first.id);
    assert.equal(fs.existsSync(grokAgent.plugin), false, `The earlier Undo still owns the refreshed folder ${context}`);
  }
});

// README, Agents and folders: Claude Code's settings.local.json also reaches Grok Build by default. Adding a matching
// direct start there without one in Codex must still put hooks/hooks.json on standby on Undo for both switch cases.
test("Undo guards shared hooks/hooks.json when a matching direct start is added in Claude Code settings", posix, (t) => {
  for (const turnOff of [true, false]) {
    const { root, engine, agents: { claude, grok }, first, own, bin, mine, write } = work(t, true);
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: turnOff ? "profile:Work" : "profile:Other", enabled: !turnOff }] });
    write(claude.settings, mine);
    engine.plugins.undo(set.id);
    assert.equal(fs.readFileSync(claude.settings, "utf8"), mine);
    for (const [name, { plugin, file }] of Object.entries({ claude, grok })) {
      const pack = commandsIn(path.join(plugin, file));
      assert.equal(pack.length, 1, `${name} pack commands (turnOff=${turnOff})`);
      for (const found of [true, false]) {
        const runs = runHooks(root, bin, plugin, found, [...commandsIn(claude.settings), ...pack], own);
        assert.equal(runs.length, 1, `${name} with program ${found} (turnOff=${turnOff}): ${runs}`);
        if (found) assert.equal(runs[0], own);
        else assert.ok(runs[0].startsWith(plugin + path.sep), runs[0]);
      }
    }
    engine.plugins.undo(first.id);
    assert.equal(fs.existsSync(grok.plugin), false, `earlier Undo removes refreshed Grok folder (turnOff=${turnOff})`);
  }
});

// README, Agents and folders: changing a personal hook from an interpreter launch (which omitted the pack hooks file)
// to a direct start of an env script requires Undo to restore the standby fallback for both Codex and Grok Build.
test("Undo restores the standby fallback when a previously omitted hook changes to a direct start", posix, (t) => {
  for (const turnOff of [true, false]) {
    const root = scratchFolder(t, "packdeck-undo-missing-standby-");
    const homes = defaultHomes(root);
    const bin = path.join(root, "bin");
    for (const dir of [bin, homes.claude, homes.codex, homes.grok]) fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync("/bin/sh", path.join(bin, "sh"));
    const pack = path.join(root, "guard");
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, { mode: 0o755 });
    };
    const body = '#!/usr/bin/env sh\nprintf "%s\\n" "$0"\n';
    const own = path.join(root, "check.sh");
    write(own, body);
    write(path.join(pack, "check.sh"), body);
    write(path.join(pack, ".claude-plugin/plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
    const hookJson = (command: string) => JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] } });
    write(path.join(pack, "hooks/hooks.json"), hookJson(`"${"${CLAUDE_PLUGIN_ROOT}"}/check.sh"`));
    const claudeSettings = path.join(homes.claude, "settings.local.json");
    const codexSettings = path.join(homes.codex, "hooks.json");
    const grokSettings = path.join(homes.grok, "hooks/mine.json");
    // Start with an explicit sh launch in every agent so neither hooks/hooks.json nor hooks/codex-hooks.json is written.
    write(claudeSettings, hookJson(`sh "${own}"`));
    write(codexSettings, hookJson(`sh "${own}"`));
    write(grokSettings, hookJson(`sh "${own}"`));
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const added = engine.add(pack);
    const [hook] = engine.hooks({ sourceKind: "library" });
    engine.allowPart(hook.id, hook.approvalHash!);
    for (const name of ["Work", "Other"]) {
      engine.createProfile(name);
      engine.addToProfile(name, added.id);
    }
    const first = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
    const codexPlugin = path.join(homes.packdeck, "generated/marketplace/plugins/pd-work");
    const grokPlugin = path.join(homes.grok, "plugins/pd-work");
    assert.equal(fs.existsSync(path.join(codexPlugin, "hooks/codex-hooks.json")), false, "Codex hooks omitted initially");
    assert.equal(fs.existsSync(path.join(codexPlugin, "hooks/hooks.json")), false, "Claude hooks omitted initially");
    assert.equal(fs.existsSync(path.join(grokPlugin, "hooks/hooks.json")), false, "Grok hooks omitted initially");
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: turnOff ? "profile:Work" : "profile:Other", enabled: !turnOff }] });
    const directMine = hookJson(`"${own}"`);
    write(claudeSettings, directMine);
    write(codexSettings, directMine);
    write(grokSettings, directMine);
    engine.plugins.undo(set.id);
    for (const [name, plugin, file, settings] of [
      ["codex", codexPlugin, "hooks/codex-hooks.json", codexSettings],
      ["grok", grokPlugin, "hooks/hooks.json", grokSettings],
    ] as const) {
      const packCmds = commandsIn(path.join(plugin, file));
      assert.equal(packCmds.length, 1, `${name} standby fallback restored (turnOff=${turnOff})`);
      for (const found of [true, false]) {
        const runs = runHooks(root, bin, plugin, found, [...commandsIn(settings), ...packCmds], own);
        assert.equal(runs.length, 1, `${name} runs once with program ${found} (turnOff=${turnOff}): ${runs}`);
        if (found) assert.equal(runs[0], own);
        else assert.ok(runs[0].startsWith(plugin + path.sep), runs[0]);
      }
    }
    engine.plugins.undo(first.id);
    assert.equal(fs.existsSync(grokPlugin), false, `earlier Undo cleans Grok plugin (turnOff=${turnOff})`);
  }
});

// History and Undo: refreshing an unchanged Grok Build folder on one Undo must propagate through earlier unchanged
// History targets so a second personal edit before an earlier Undo still succeeds without weakening custody checks.
test("successive Undos refresh an unchanged Grok Build folder twice while still refusing an outside edit", posix, (t) => {
  const makeTwoHooks = (tCtx: TestContext) => {
    const root = scratchFolder(tCtx, "packdeck-undo-successive-");
    const homes = defaultHomes(root);
    const bin = path.join(root, "bin");
    for (const dir of [bin, homes.claude, homes.codex, homes.grok]) fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync("/bin/sh", path.join(bin, "sh"));
    const pack = path.join(root, "guard");
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, { mode: 0o755 });
    };
    const ownA = path.join(root, "a.sh");
    const ownB = path.join(root, "b.sh");
    write(ownA, '#!/usr/bin/env sh\nprintf "A:%s\\n" "$0"\n');
    write(ownB, '#!/usr/bin/env sh\nprintf "B:%s\\n" "$0"\n');
    write(path.join(pack, "a.sh"), '#!/usr/bin/env sh\nprintf "A:%s\\n" "$0"\n');
    write(path.join(pack, "b.sh"), '#!/usr/bin/env sh\nprintf "B:%s\\n" "$0"\n');
    write(path.join(pack, ".claude-plugin/plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
    write(path.join(pack, "hooks/hooks.json"), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: `"${"${CLAUDE_PLUGIN_ROOT}"}/a.sh"` }] },
          { matcher: "Edit", hooks: [{ type: "command", command: `"${"${CLAUDE_PLUGIN_ROOT}"}/b.sh"` }] },
        ],
      },
    }));
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const added = engine.add(pack);
    for (const hook of engine.hooks({ sourceKind: "library" })) engine.allowPart(hook.id, hook.approvalHash!);
    for (const name of ["Work", "Other"]) {
      engine.createProfile(name);
      engine.addToProfile(name, added.id);
    }
    const first = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
    const second = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Other", enabled: true }] });
    const third = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Other", enabled: false }] });
    const grokPlugin = path.join(homes.grok, "plugins/pd-work");
    const grokSettings = path.join(homes.grok, "hooks/mine.json");
    return { root, bin, engine, first, second, third, ownA, ownB, grokPlugin, grokSettings, write };
  };

  const { root, bin, engine, first, second, third, ownA, ownB, grokPlugin, grokSettings, write } = makeTwoHooks(t);
  write(grokSettings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `"${ownA}"` }] }] } }));
  engine.plugins.undo(third.id);
  write(grokSettings, JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: `"${ownA}"` }] },
        { matcher: "Edit", hooks: [{ type: "command", command: `"${ownB}"` }] },
      ],
    },
  }));
  engine.plugins.undo(second.id);
  const groups = JSON.parse(fs.readFileSync(path.join(grokPlugin, "hooks/hooks.json"), "utf8")).hooks.PreToolUse as { matcher: string; hooks: { command: string }[] }[];
  for (const [matcher, own] of [["Bash", ownA], ["Edit", ownB]] as const) {
    const packCmd = groups.filter((g) => g.matcher === matcher).flatMap((g) => g.hooks.map((h) => h.command));
    assert.equal(packCmd.length, 1, `one standby hook for ${matcher}`);
    for (const found of [true, false]) {
      const runs = runHooks(root, bin, grokPlugin, found, [`"${own}"`, ...packCmd], own);
      assert.equal(runs.length, 1, `${matcher} with program ${found}: ${runs}`);
    }
  }
  engine.plugins.undo(first.id);
  assert.equal(fs.existsSync(grokPlugin), false, "first Undo removes Work Grok plugin after two refreshes");

  const outside = makeTwoHooks(t);
  outside.write(outside.grokSettings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `"${outside.ownA}"` }] }] } }));
  outside.engine.plugins.undo(outside.third.id);
  fs.writeFileSync(path.join(outside.grokPlugin, "outside.txt"), "edited outside Packdeck\n");
  outside.write(outside.grokSettings, JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: `"${outside.ownA}"` }] },
        { matcher: "Edit", hooks: [{ type: "command", command: `"${outside.ownB}"` }] },
      ],
    },
  }));
  assert.throws(() => outside.engine.plugins.undo(outside.second.id), /no longer the .* plugin folder Packdeck published/);
});

// docs/plugins.md: a set that leaves state.json unchanged during commit can still be followed by a Codex install
// updating codexCopies in state.json. Undo must reconcile that journal view when refreshing an unchanged Grok Build
// folder, propagate updated views through earlier unchanged History entries, and still refuse outside journal edits.
test("Undo refreshes an unchanged Grok Build folder and rebases unchanged journal targets after post-commit Codex installs", posix, async (t) => {
  // With `earlier`, the record of Codex is one an earlier Packdeck left, and the third set is made while ~/.codex is closed.
  const setupCodexJournal = (tCtx: TestContext, earlier = false) => {
    const root = scratchFolder(tCtx, "packdeck-undo-codex-journal-");
    const homes = defaultHomes(root);
    const bin = path.join(root, "bin");
    for (const dir of [bin, homes.claude, homes.codex, homes.grok]) fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync("/bin/sh", path.join(bin, "sh"));
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, { mode: 0o755 });
    };
    write(path.join(homes.codex, "config.toml"), "# codex config\n");
    const ownA = path.join(root, "a.sh");
    const ownB = path.join(root, "b.sh");
    write(ownA, '#!/usr/bin/env sh\nprintf "A:%s\\n" "$0"\n');
    write(ownB, '#!/usr/bin/env sh\nprintf "B:%s\\n" "$0"\n');
    const pack = path.join(root, "guard");
    write(path.join(pack, "a.sh"), '#!/usr/bin/env sh\nprintf "A:%s\\n" "$0"\n');
    write(path.join(pack, "b.sh"), '#!/usr/bin/env sh\nprintf "B:%s\\n" "$0"\n');
    write(path.join(pack, ".claude-plugin/plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
    write(path.join(pack, "hooks/hooks.json"), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: `"${"${CLAUDE_PLUGIN_ROOT}"}/a.sh"` }] },
          { matcher: "Edit", hooks: [{ type: "command", command: `"${"${CLAUDE_PLUGIN_ROOT}"}/b.sh"` }] },
        ],
      },
    }));
    // A pre-existing folder at grok/plugins/pd-other is left alone by Packdeck, so adding skills to Other changes
    // generated/marketplace/plugins/pd-other while leaving state.json unchanged during commit, and post-commit
    // codex plugin add updates codexCopies in state.json immediately after commit.
    write(path.join(homes.grok, "plugins/pd-other/mine.txt"), "user-owned plugin\n");
    const extra = path.join(root, "extra");
    for (const name of ["note-one", "note-two"]) {
      const text = `---\nname: ${name}\ndescription: Helper ${name}.\n---\nUse ${name}.\n`;
      write(path.join(extra, "skills", name, "SKILL.md"), text);
    }
    const runner = {
      run(command: string, args: string[]) {
        if (command !== "codex") return { code: 0, stdout: "", stderr: "" };
        const slug = args[2].split("@")[0];
        const offered = path.join(homes.packdeck, "generated/marketplace/plugins", slug);
        const cache = path.join(homes.codex, "plugins/cache/packdeck", slug);
        if (args[1] === "add") {
          const manifest = JSON.parse(fs.readFileSync(path.join(offered, ".codex-plugin/plugin.json"), "utf8")) as { version: string };
          fs.rmSync(cache, { recursive: true, force: true });
          fs.cpSync(offered, path.join(cache, manifest.version), { recursive: true });
        }
        if (args[1] === "remove") fs.rmSync(cache, { recursive: true, force: true });
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
    const guard = engine.add(pack);
    const extraPack = engine.add(extra);
    for (const hook of engine.hooks({ sourceKind: "library" })) engine.allowPart(hook.id, hook.approvalHash!);
    engine.createProfile("Work");
    engine.addToProfile("Work", guard.id);
    engine.createProfile("Other");
    const first = engine.plugins.apply({
      operations: [
        { op: "switch", id: "profile:Work", enabled: true },
        { op: "switch", id: "profile:Other", enabled: true },
      ],
    });
    const second = engine.plugins.apply({ operations: [{ op: "add-member", profile: "profile:Other", pack: `pack:${extraPack.id}`, skill: "note-one" }] });
    const stateFile = path.join(homes.packdeck, "state.json");
    if (earlier) {
      const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Journal;
      for (const entry of Object.values(state.files).flatMap(({ entries }) => entries)) if (entry.pointer.startsWith("toml-key:")) delete entry.wrote;
      fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n");
    }
    const open = earlier ? denyRead(homes.codex) : () => {};
    let third;
    try { third = engine.plugins.apply({ operations: [{ op: "add-member", profile: "profile:Other", pack: `pack:${extraPack.id}`, skill: "note-two" }] }); } finally { open(); }
    const historyFile = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "plugin-history.json"), "utf8")) as {
      sets: { id: string; targets: { path: string; journal?: boolean; before: string; after?: string; beforeJournal?: string; afterJournal?: string }[] }[];
    };
    for (const setId of [second.id, third.id]) {
      const target = historyFile.sets.find((s) => s.id === setId)!.targets.find((item) => item.journal)!;
      assert.equal(target.before, target.after, `${setId} left state.json unchanged during commit`);
      assert.ok(target.beforeJournal && target.afterJournal, `${setId} recorded journal views for unchanged state.json`);
    }
    const grokPlugin = path.join(homes.grok, "plugins/pd-work");
    const grokSettings = path.join(homes.grok, "hooks/mine.json");
    return { root, bin, engine, first, second, third, ownA, ownB, grokPlugin, grokSettings, stateFile, guardId: guard.id, write };
  };

  const flow = setupCodexJournal(t);
  const stateBeforeThirdUndo = JSON.parse(fs.readFileSync(flow.stateFile, "utf8")) as { files: Record<string, { codexCopies?: Record<string, string> }> };
  assert.ok(Object.values(stateBeforeThirdUndo.files).some((book) => book.codexCopies?.["pd-other@packdeck"]), "post-commit Codex install recorded codexCopies in state.json");
  flow.write(flow.grokSettings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `"${flow.ownA}"` }] }] } }));
  flow.engine.plugins.undo(flow.third.id);
  const afterThirdState = fs.readFileSync(flow.stateFile, "utf8");
  flow.engine.on("Other");
  assert.notEqual(fs.readFileSync(flow.stateFile, "utf8"), afterThirdState, "re-installing Other in Codex updated codexCopies in state.json");
  flow.write(flow.grokSettings, JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: `"${flow.ownA}"` }] },
        { matcher: "Edit", hooks: [{ type: "command", command: `"${flow.ownB}"` }] },
      ],
    },
  }));
  flow.engine.plugins.undo(flow.second.id);
  const groups = JSON.parse(fs.readFileSync(path.join(flow.grokPlugin, "hooks/hooks.json"), "utf8")).hooks.PreToolUse as { matcher: string; hooks: { command: string }[] }[];
  for (const [matcher, own] of [["Bash", flow.ownA], ["Edit", flow.ownB]] as const) {
    const packCmd = groups.filter((g) => g.matcher === matcher).flatMap((g) => g.hooks.map((h) => h.command));
    assert.equal(packCmd.length, 1, `standby hook for ${matcher}`);
    for (const found of [true, false]) {
      const runs = runHooks(flow.root, flow.bin, flow.grokPlugin, found, [`"${own}"`, ...packCmd], own);
      assert.equal(runs.length, 1, `${matcher} with program ${found}: ${runs}`);
    }
  }
  flow.engine.plugins.undo(flow.first.id);
  assert.equal(fs.existsSync(flow.grokPlugin), false, "first Undo removes Work Grok plugin after unchanged-journal refreshes");

  const tampered = setupCodexJournal(t);
  const recorded = fs.readFileSync(tampered.stateFile, "utf8");
  const beforeHooks = fs.readFileSync(path.join(tampered.grokPlugin, "hooks/hooks.json"), "utf8");
  tampered.write(tampered.grokSettings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `"${tampered.ownA}"` }] }] } }));
  const codexKey = (state: Journal) => Object.values(state.files).flatMap(({ entries }) => entries).find((entry) => entry.pointer.startsWith('toml-key:[plugins."'))!;
  for (const outside of [
    (state: Journal) => { state.takeovers.push({ agent: "claude", pluginId: "guard@team", packId: tampered.guardId }); },
    (state: Journal) => { codexKey(state).wrote = "false"; },
    (state: Journal) => { delete codexKey(state).wrote; },
  ]) {
    const state = JSON.parse(recorded) as Journal;
    outside(state);
    fs.writeFileSync(tampered.stateFile, JSON.stringify(state, null, 2) + "\n");
    assert.throws(() => tampered.engine.plugins.undo(tampered.third.id), /state\.json changed after this set/);
    assert.equal(fs.readFileSync(path.join(tampered.grokPlugin, "hooks/hooks.json"), "utf8"), beforeHooks);
  }

  await t.test("a value added to an earlier Packdeck's record of Codex after a set made beside its closed folder", { skip: readsEverything }, (t) => {
    const beside = setupCodexJournal(t, true);
    beside.write(beside.grokSettings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `"${beside.ownA}"` }] }] } }));
    const left = fs.readFileSync(beside.stateFile, "utf8");
    const state = JSON.parse(left) as Journal;
    assert.equal(codexKey(state).wrote, undefined);
    codexKey(state).wrote = "true";
    fs.writeFileSync(beside.stateFile, JSON.stringify(state, null, 2) + "\n");
    assert.throws(() => beside.engine.plugins.undo(beside.third.id), /state\.json changed after this set/);
    fs.writeFileSync(beside.stateFile, left);
    beside.engine.plugins.undo(beside.third.id);
  });

  await t.test("Packdeck's own update of an earlier Codex record lets Undo refresh an unchanged journal and unwind earlier sets, while an outside edit before that update still refuses", { skip: readsEverything }, (t) => {
    for (const update of ["dedupe", "on-other"] as const) {
      const beside = setupCodexJournal(t, true);
      const codexConfig = path.join(beside.root, ".codex/config.toml");
      const configBefore = fs.readFileSync(codexConfig, "utf8");
      assert.equal(codexKey(JSON.parse(fs.readFileSync(beside.stateFile, "utf8")) as Journal).wrote, undefined);
      if (update === "dedupe") beside.engine.dedupe({ fix: true });
      else beside.engine.on("Other");
      assert.equal(fs.readFileSync(codexConfig, "utf8"), configBefore, `${update}: config.toml unchanged`);
      assert.equal(codexKey(JSON.parse(fs.readFileSync(beside.stateFile, "utf8")) as Journal).wrote, "true", `${update}: wrote backfilled`);
      beside.write(beside.grokSettings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `"${beside.ownA}"` }] }] } }));
      const hooksFile = path.join(beside.grokPlugin, "hooks/hooks.json");
      const hooksBefore = fs.readFileSync(hooksFile, "utf8");
      beside.engine.plugins.undo(beside.third.id);
      assert.notEqual(fs.readFileSync(hooksFile, "utf8"), hooksBefore, `${update}: Grok standby hook refreshed`);
      beside.engine.plugins.undo(beside.second.id);
      beside.engine.plugins.undo(beside.first.id);
      assert.equal(fs.existsSync(beside.grokPlugin), false, `${update}: full chain undone`);
    }

    const tamperedBefore = setupCodexJournal(t, true);
    const state = JSON.parse(fs.readFileSync(tamperedBefore.stateFile, "utf8")) as Journal;
    codexKey(state).wrote = "true";
    fs.writeFileSync(tamperedBefore.stateFile, JSON.stringify(state, null, 2) + "\n");
    tamperedBefore.engine.dedupe({ fix: true });
    tamperedBefore.write(tamperedBefore.grokSettings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `"${tamperedBefore.ownA}"` }] }] } }));
    const hooksFile = path.join(tamperedBefore.grokPlugin, "hooks/hooks.json");
    const hooksBefore = fs.readFileSync(hooksFile, "utf8");
    assert.throws(() => tamperedBefore.engine.plugins.undo(tamperedBefore.third.id), /state\.json changed after this set/);
    assert.equal(fs.readFileSync(hooksFile, "utf8"), hooksBefore);
  });
});

// History and Undo: identical contents alone do not make a Grok Build folder Packdeck's to replace.
test("Undo leaves a replacement Grok Build folder alone even after a matching settings edit", posix, (t) => {
  const { engine, agents: { grok }, mine, write } = work(t, true);
  const second = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Other", enabled: true }] });
  fs.renameSync(grok.plugin, `${grok.plugin}-aside`);
  fs.cpSync(`${grok.plugin}-aside`, grok.plugin, { recursive: true });
  const folder = fs.statSync(grok.plugin).ino;
  const hooks = path.join(grok.plugin, grok.file);
  const before = fs.readFileSync(hooks, "utf8");
  write(grok.settings, mine);
  engine.plugins.undo(second.id);
  assert.equal(fs.statSync(grok.plugin).ino, folder);
  assert.equal(fs.readFileSync(hooks, "utf8"), before);
});
