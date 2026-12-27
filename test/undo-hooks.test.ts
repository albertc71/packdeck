import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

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
