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
    codex: { plugin: path.join(homes.packdeck, "generated/marketplace/plugins/pd-work"), file: "hooks/codex-hooks.json", settings: path.join(homes.codex, "hooks.json") },
    grok: { plugin: path.join(homes.grok, "plugins/pd-work"), file: "hooks/hooks.json", settings: path.join(homes.grok, "hooks/mine.json") },
  };
  return { root, engine, agents, first, own, bin, mine: declared(own), write };
}

// History and Undo: adding a matching hook outside the set must not bring back two runs. When the script starts
// through env, the pack still has to cover a missing interpreter (README, Agents and folders).
test("Undo follows the current settings hook in each agent, even for an unchanged Grok Build publication", posix, (t) => {
  for (const direct of [true, false]) for (const turnOff of [true, false]) for (const codex of [true, false]) for (const grok of [true, false]) {
    const { root, engine, agents, first, own, bin, mine, write } = work(t, direct);
    const context = JSON.stringify({ direct, turnOff, codex, grok });
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: turnOff ? "profile:Work" : "profile:Other", enabled: !turnOff }] });
    if (codex) write(agents.codex.settings, mine);
    if (grok) write(agents.grok.settings, mine);
    engine.plugins.undo(set.id);
    const commands = (file: string): string[] => fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")).hooks.PreToolUse ?? []).flatMap(group => group.hooks.map(hook => hook.command)) : [];
    for (const [name, { plugin, file, settings }] of Object.entries(agents)) {
      const added = name === "codex" ? codex : grok;
      assert.equal(fs.existsSync(settings) && fs.readFileSync(settings, "utf8"), added && mine, `${name} settings ${context}`);
      const pack = commands(path.join(plugin, file));
      assert.equal(pack.length, added && !direct ? 0 : 1, `${name} pack commands ${context}`);
      for (const found of direct ? [true, false] : [true]) {
        const env = { ...fileOnlyEnv(root), PATH: found ? bin : path.join(root, "empty"), PLUGIN_ROOT: plugin, CLAUDE_PLUGIN_ROOT: plugin };
        const runs = [...commands(settings), ...pack].flatMap(command => {
          const call = spawnSync("/bin/sh", ["-c", command], { env, encoding: "utf8" });
          assert.equal(call.status, !found && command.includes(own) ? 127 : 0, call.stderr);
          return call.stdout.split("\n").filter(Boolean);
        });
        assert.equal(runs.length, 1, `${name} with program ${found} ${context}: ${runs}`);
        if (added && found) assert.equal(runs[0], own);
        else assert.ok(runs[0].startsWith(plugin + path.sep), runs[0]);
      }
    }
    engine.plugins.undo(first.id);
    assert.equal(fs.existsSync(agents.grok.plugin), false, `The earlier Undo still owns the refreshed folder ${context}`);
  }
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
