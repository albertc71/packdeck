import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { changedSkills, installedStates, libraryStates } from "../src/skill-batch-undo.ts";
import { openEngine } from "../src/engine.ts";
import { loadStashedMcp } from "../src/mcp.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";
import {
  agentUndoItem,
  commandUndoItem,
  hookUndoItem,
  mcpUndoItem,
  batchEntityUndo,
  resolveEntityUndo,
} from "../desktop/src/panel/undo-model.ts";

// Intent: extending the quiet desktop Undo toast to hooks, MCP servers, subagents, commands, and batch switches must flip
// back only items that actually changed state and must never silently re-approve a library hook or MCP server without a
// SHA-256 yes (VISION.md).

test("bounded check: entity Undo covers only changed, non-library, toggleable items across all combinations", (t) => {
  const { engine, homes } = library(t);
  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] } }));
  fs.writeFileSync(path.join(homes.codex, "config.toml"), '[mcp_servers.notes]\ncommand = "node"\nargs = ["notes.js"]\n');
  for (const folder of ["agents", "commands"]) {
    fs.mkdirSync(path.join(homes.claude, folder), { recursive: true });
    fs.writeFileSync(path.join(homes.claude, folder, "review.md"), "---\nname: review\ndescription: Review the changes.\n---\nRead the diff.\n");
  }
  const own = { sourceKind: "installed" as const };
  const [hookRow] = engine.hooks(own), [agentRow] = engine.agents(own), [server] = engine.mcpServers(own), [command] = engine.commands(own);
  const eligibleStates = (states: typeof hookRow.states, canToggle: boolean, on: boolean) =>
    states.map((state) => ({ ...state, canToggle, status: on ? "on" as const : "off-packdeck" as const }));
  let cases = 0;
  for (const sourceKind of ["installed", "library", "policy"] as const) {
    for (const enforced of [false, true]) {
      for (const canToggle of [false, true]) {
        for (const on of [false, true]) {
          for (const nextEnabled of [false, true]) {
            const hook = { ...hookRow, sourceKind, enforced, states: eligibleStates(hookRow.states, canToggle, on) };
            const planned = hookUndoItem(hook, nextEnabled, "claude");
            const eligible = sourceKind !== "library" && !enforced && canToggle && on !== nextEnabled;
            assert.equal(planned !== null, eligible, `hook ${sourceKind} enforced=${enforced} toggle=${canToggle} on=${on} -> ${nextEnabled}`);
            if (planned) {
              assert.deepEqual(planned, { kind: "hook", id: hookRow.id, enabled: on, harness: "claude" });
              assert.deepEqual(resolveEntityUndo(planned, { changed: false }), []);
              assert.deepEqual(resolveEntityUndo(planned, { changed: true, undoKeys: { [hook.id]: hook.sha256 } }), [{ ...planned, expect: hook.sha256 }]);
              assert.deepEqual(resolveEntityUndo(planned, { errors: [{ id: hookRow.id, error: "failed" }] }), []);
              assert.deepEqual(resolveEntityUndo(planned, { errors: ["unknown failure"] }), []);
            }
            cases += 1;
          }
        }
      }
    }
  }

  for (const sourceKind of ["installed", "library"] as const) {
    for (const canToggle of [false, true]) {
      for (const on of [false, true]) {
        for (const nextEnabled of [false, true]) {
          const agent = { ...agentRow, sourceKind, states: eligibleStates(agentRow.states, canToggle, on) };
          const agentPlanned = agentUndoItem(agent, nextEnabled, "claude");
          const agentEligible = sourceKind !== "library" && canToggle && on !== nextEnabled;
          assert.equal(agentPlanned !== null, agentEligible, `agent ${sourceKind} toggle=${canToggle} on=${on} -> ${nextEnabled}`);
          if (agentPlanned) assert.deepEqual(agentPlanned, { kind: "agent", id: agentRow.id, enabled: on, harness: "claude" });

          const mcp = { ...server, sourceKind, enabled: on, states: eligibleStates(server.states, canToggle, on) };
          const mcpPlanned = mcpUndoItem(mcp, nextEnabled, "codex");
          const mcpEligible = sourceKind !== "library" && canToggle && on !== nextEnabled;
          assert.equal(mcpPlanned !== null, mcpEligible, `mcp ${sourceKind} toggle=${canToggle} on=${on} -> ${nextEnabled}`);
          if (mcpPlanned) {
            assert.deepEqual(mcpPlanned, { kind: "mcp", id: server.id, enabled: on, harness: "codex" });
            assert.deepEqual(batchEntityUndo("mcp", [{ id: server.id, enabled: nextEnabled, harness: "codex" }], { results: [{ changed: false, mcp: { id: server.id, sourceKind } }] }), []);
            assert.deepEqual(batchEntityUndo("mcp", [{ id: server.id, enabled: nextEnabled, harness: "codex" }], { results: [{ changed: true, mcp: { id: server.id, sourceKind: "library" } }] }), []);
            assert.deepEqual(batchEntityUndo("mcp", [{ id: server.id, enabled: nextEnabled, harness: "codex" }], { results: [{ changed: true, mcp }], undoKeys: { [server.id]: mcp.sha256 } }), [{ ...mcpPlanned, expect: mcp.sha256 }]);
          }
          cases += 2;
        }
      }
    }
  }

  for (const sourceKind of ["installed", "library"] as const) {
    for (const canToggle of [false, true]) {
      for (const on of [false, true]) {
        for (const nextEnabled of [false, true]) {
          for (const isSymlink of [false, true]) {
            const cmd = { ...command, sourceKind, quarantined: !on, isSymlink, states: eligibleStates(command.states, canToggle, on) };
            const planned = commandUndoItem(cmd, nextEnabled);
            const eligible = sourceKind === "installed" && !(isSymlink && on) && canToggle && on !== nextEnabled;
            assert.equal(planned !== null, eligible, `command ${sourceKind} toggle=${canToggle} on=${on} link=${isSymlink} -> ${nextEnabled}`);
            if (planned) {
              assert.deepEqual(planned, { kind: "command", id: command.id, enabled: on });
              assert.deepEqual(batchEntityUndo("command", [{ id: command.id, enabled: nextEnabled }], { results: [{ changed: true, command: cmd }], undoKeys: { [command.id]: cmd.sha256 } }), [{ ...planned, expect: cmd.sha256 }]);
              assert.deepEqual(batchEntityUndo("command", [{ id: command.id, enabled: nextEnabled }], { results: [{ changed: false, command: { id: command.id, sourceKind } }] }), []);
            }
            cases += 1;
          }
        }
      }
    }
  }
  assert.equal(cases, 112);
});

function library(t: import("node:test").TestContext) {
  const root = scratchFolder(t, "packdeck-batch-undo-");
  const homes = defaultHomes(root);
  for (const folder of [path.join(homes.claude, "agents"), homes.codex, path.join(homes.copilot!, "skills", "review-pr")]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  const fixtures = path.join(import.meta.dirname, "fixtures");
  fs.copyFileSync(path.join(fixtures, "toolkit", "skills", "review-pr", "SKILL.md"), path.join(homes.copilot!, "skills", "review-pr", "SKILL.md"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const pack = engine.add(path.join(fixtures, "toolkit"));
  return { engine, pack, homes };
}

test("bounded check: batch entity Undo skips unchanged, library, and failed items", (t) => {
  const { engine, homes } = library(t);
  const settings = path.join(homes.claude, "settings.json");
  const cmds = ["echo prepare", "echo build", "echo deploy"];
  fs.writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: cmds.map((command) => ({ type: "command", command })) }] } }, null, 2) + "\n");
  const targets = cmds.map((command) => ({ id: engine.hooks().find((hook) => hook.command === command)!.id, enabled: false, harness: "claude" }));
  // Every subset already switched by another client, including none and all. Each removal from a matcher
  // changes the positions seen by the next, so compare the whole settings file after Undo.
  for (let mask = 0; mask < 8; mask++) {
    const off = targets.filter((_, i) => mask & (1 << i));
    const on = targets.filter((_, i) => !(mask & (1 << i)));
    if (off.length) engine.toggleHooksMany(off);
    const before = fs.readFileSync(settings, "utf8");
    const back = batchEntityUndo("hook", targets, engine.toggleHooksMany(targets));
    assert.deepEqual(back.map(({ expect, ...item }) => item), on.toReversed().map((target) => ({ ...target, kind: "hook", enabled: true })));
    if (back.length) engine.toggleHooksMany(back);
    assert.equal(fs.readFileSync(settings, "utf8"), before);
    if (off.length) engine.toggleHooksMany(off.toReversed().map((item) => ({ ...item, enabled: true })));
  }
  for (const name of ["planner", "writer"]) {
    fs.writeFileSync(path.join(homes.claude, "agents", name + ".md"), "---\nname: " + name + "\ndescription: Plans a release.\n---\nBody.\n");
  }
  const agents = ["planner", "writer"].map((name) => ({ id: engine.agents().find((agent) => agent.name === name)!.id, enabled: false, harness: "claude" }));
  engine.toggleAgent(agents[0].id, false, "claude");
  const back = batchEntityUndo("agent", agents, engine.toggleAgentsMany(agents));
  assert.deepEqual(back.map(({ expect, ...item }) => item), [{ ...agents[1], enabled: true, kind: "agent" }]);
  engine.toggleAgentsMany(back);
  assert.deepEqual(agents.map(({ id }) => engine.agents().find((item) => item.id === id)?.quarantined), [true, false]);
  const hook = engine.hooks().find((row) => row.sourceKind === "library" && row.approvalStatus === "needs-yes")!;
  engine.allowPart(hook.id, hook.approvalHash!);
  const deny = [{ id: hook.id, enabled: false }];
  assert.deepEqual(batchEntityUndo("hook", deny, engine.toggleHooksMany(deny)), []);
  const missing = [{ id: "codex:config.toml:notes", enabled: false }];
  const failed = engine.toggleMcpServersMany(missing);
  assert.equal(failed.errors.length, 1);
  assert.deepEqual(batchEntityUndo("mcp", missing, failed), []);
});

test("bounded check: batch skill Undo skips already-matching and mixed-state skills across all combinations", (t) => {
  const { engine, pack } = library(t);
  const installed = engine.installed().find((row) => row.packId === "installed:copilot")!;
  const { packId, name } = pack.skills[0];
  const item = { packId, name };
  const entry = { packId: installed.packId, relativePath: installed.relativePath };
  const readers = ["claude", "codex"];
  const states = (mask: number) => installedStates([{ ...installed, states: readers.map((harness, i) => ({
    harness, mode: "config" as const, status: mask & (1 << i) ? "on" as const : "off-packdeck" as const, canToggle: true,
  })) }]);
  const saved = (mask: number) => libraryStates([pack], readers.flatMap((harness, i) => mask & (1 << i) ? [] : [{ ...item, harness, enabled: false }]), ["grok", "antigravity"]);
  // Every combination of two readers before and after the write, including one skipped or already at the target.
  for (let before = 0; before < 4; before++) {
    for (let after = 0; after < 4; after++) {
      for (const enabled of [false, true]) {
        const changed = enabled ? before === 0 && after === 3 : before === 3 && after === 0;
        assert.deepEqual(changedSkills([entry], () => enabled, states(before), states(after)), changed ? [entry] : []);
        assert.deepEqual(changedSkills([item], () => enabled, saved(before), saved(after)), changed ? [item] : []);
      }
    }
  }
  engine.skillSwitchMany([{ ...item, harness: "codex", enabled: false }]);
  assert.deepEqual(engine.skillSwitchMany([{ ...item, enabled: false }], true).changedSkills, []);
  const moved = engine.toggleInstalledMany({ items: [entry, { ...entry, relativePath: "gone" }], enabled: false }, true).changedSkills;
  assert.deepEqual(moved.map(({ expect, ...item }) => item), [entry]);
  assert.deepEqual(engine.toggleInstalledMany({ items: [entry], enabled: false }, true).changedSkills, []);
});

// VISION.md: Undo must reverse the write, not a switch that happens to have the same label or id.
test("Undo of a returned subagent moves it back even when Grok requested the return", (t) => {
  const { engine, homes } = library(t);
  const file = path.join(homes.claude, "agents", "release.md");
  fs.mkdirSync(homes.grok, { recursive: true });
  const settings = path.join(homes.grok, "config.toml");
  const original = "# My Grok settings\n";
  fs.writeFileSync(settings, original);
  fs.writeFileSync(file, "---\nname: release\ndescription: Release the build.\n---\nRead the changelog.\n");
  const id = engine.agents().find((row) => row.sourceFile === file)!.id;
  engine.toggleAgent(id, false, "claude");
  const items = [{ id, enabled: true, harness: "grok" }];
  for (const batch of [false, true]) {
    const planned = agentUndoItem(engine.agents().find((row) => row.id === id), true, "grok")!;
    const back = batch ? batchEntityUndo("agent", items, engine.toggleAgentsMany(items)) : resolveEntityUndo(planned, engine.toggleAgent(id, true, "grok"));
    assert.ok(fs.existsSync(file));
    engine.toggleAgentsMany(back);
    assert.ok(!fs.existsSync(file));
    assert.equal(fs.readFileSync(settings, "utf8"), original);
  }
});

test("Undo of a hook put back from Grok Build takes it out again after Grok Build stops reading the file", (t) => {
  const { engine, homes } = library(t);
  fs.mkdirSync(homes.grok, { recursive: true });
  const settings = path.join(homes.claude, "settings.json");
  const config = path.join(homes.grok, "config.toml");
  fs.writeFileSync(settings, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] } }));
  const { id } = engine.hooks().find((row) => row.command === "echo done")!;
  const items = [{ id, enabled: true, harness: "grok" }];
  for (const batch of [false, true]) {
    fs.writeFileSync(config, "");
    engine.toggleHook(id, false, "grok");
    const without = fs.readFileSync(settings, "utf8");
    assert.doesNotMatch(without, /echo done/);
    fs.writeFileSync(config, "[compat.claude]\nhooks = false\n");
    const planned = hookUndoItem(engine.hooks().find((row) => row.id === id), true, "grok")!;
    const back = batch ? batchEntityUndo("hook", items, engine.toggleHooksMany(items)) : resolveEntityUndo(planned, engine.toggleHook(id, true, "grok"));
    assert.match(fs.readFileSync(settings, "utf8"), /echo done/);
    assert.deepEqual(back.map(({ harness }) => harness), ["claude"]);
    engine.toggleHooksMany(back);
    assert.equal(fs.readFileSync(settings, "utf8"), without);
    engine.toggleHook(id, true);
  }
});

test("Undo ignores retired MCP stashes in all three formats and reverses JSON removals newest first", (t) => {
  const { engine, homes } = library(t);
  const json = '{\r\n  "mcpServers": {\r\n    "notes" : { "command" : "node", "args": ["notes.js"] },\r\n    "build": {"command":"node","args":["build.js"]}\r\n  }\r\n}\r\n';
  const settings = path.join(homes.claude, "settings.json");
  for (const [file, original] of [
    [path.join(homes.codex, "config.toml"), '[mcp_servers.notes]\ncommand = "node"\nargs = ["notes.js"]\n'],
    [path.join(homes.opencode!, "opencode.jsonc"), '{"mcp":{"notes":{"type":"local","command":["node","notes.js"]}}}\n'],
    [settings, json],
  ]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, original);
    const id = engine.mcpServers().find((row) => row.sourceFile === file && row.name === "notes")!.id;
    for (const batch of [false, true]) {
      const disabled = engine.toggleMcpServer(id, false);
      const planned = mcpUndoItem(disabled.mcp, true)!;
      assert.ok(planned);
      fs.writeFileSync(file, original);
      const targets = [{ id, enabled: true }];
      const back = batch ? batchEntityUndo("mcp", targets, engine.toggleMcpServersMany(targets)) : resolveEntityUndo(planned, engine.toggleMcpServer(id, true));
      assert.deepEqual(back, [], file);
      assert.ok(!loadStashedMcp(homes.packdeck).some((entry) => entry.id === id), "the stale record was retired");
      assert.equal(fs.readFileSync(file, "utf8"), original);
    }
  }
  const items = engine.mcpServers().filter((row) => row.sourceFile === settings).map(({ id }) => ({ id, enabled: false }));
  assert.equal(items.length, 2);
  const back = batchEntityUndo("mcp", items, engine.toggleMcpServersMany(items));
  assert.equal(back.length, 2);
  assert.deepEqual(engine.toggleMcpServersMany(back).errors, []);
  assert.equal(fs.readFileSync(settings, "utf8"), json);
});

test("Undo refuses changed files and readers before moving any member of a batch", (t) => {
  const { engine, homes, pack } = library(t);
  const folder = path.join(homes.claude, "commands");
  fs.mkdirSync(folder, { recursive: true });
  const names = ["publish", "review"];
  for (const name of names) fs.writeFileSync(path.join(folder, name + ".md"), "---\ndescription: Prepare a release.\n---\nRead the changes.\n");
  const targets = engine.commands({ sourceKind: "installed" }).map(({ id }) => ({ id, enabled: true }));
  assert.equal(targets.length, 2);
  engine.toggleCommandsMany(targets.map(({ id }) => ({ id, enabled: false })));
  const back = batchEntityUndo("command", targets, engine.toggleCommandsMany(targets));
  const file = engine.commands().find((row) => row.id === back[1].id)!.sourceFile;
  const replacement = "---\ndescription: Publish only after review.\n---\nCheck changes.\n";
  fs.writeFileSync(file, replacement);
  assert.throws(() => engine.toggleCommandsMany(back), /Cannot undo .*command.*changed/);
  assert.equal(fs.readFileSync(file, "utf8"), replacement);
  assert.equal(fs.readdirSync(folder).length, 2);
  const settings = path.join(homes.claude, "settings.json");
  const hooks = (timeout: number) => JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done", timeout }] }] } });
  fs.writeFileSync(settings, hooks(10));
  const hook = engine.hooks().find((row) => row.command === "echo done")!;
  const disabled = engine.toggleHook(hook.id, false);
  const reverse = resolveEntityUndo(hookUndoItem(disabled.hook, true)!, engine.toggleHook(hook.id, true));
  fs.writeFileSync(settings, hooks(30));
  assert.throws(() => engine.toggleHooksMany(reverse), /Cannot undo .*changed/);
  assert.equal(fs.readFileSync(settings, "utf8"), hooks(30));
  const config = path.join(homes.codex, "config.toml");
  fs.writeFileSync(config, '[mcp_servers.notes]\ncommand = "node"\nargs = ["notes.js"]\n');
  const server = engine.mcpServers().find((row) => row.sourceFile === config)!;
  const undo = resolveEntityUndo(mcpUndoItem(server, false)!, engine.toggleMcpServer(server.id, false));
  fs.symlinkSync(homes.codex, homes.grok, "junction");
  assert.throws(() => engine.toggleMcpServersMany(undo), /Cannot undo .*notes.*readers changed/);
  assert.match(fs.readFileSync(config, "utf8"), /enabled = false/);
  fs.unlinkSync(homes.grok);
  const skill = engine.installed().find((row) => row.packId === "installed:copilot")!;
  const installed = [{ packId: skill.packId, relativePath: skill.relativePath }];
  engine.toggleInstalledMany({ items: installed, enabled: false }, true);
  const returned = engine.toggleInstalledMany({ items: installed, enabled: true }, true).changedSkills;
  const edited = path.join(skill.directory, "SKILL.md");
  fs.appendFileSync(edited, "\nCheck approvals.\n");
  assert.throws(() => engine.toggleInstalledMany({ items: returned, enabled: false }, true), /Cannot undo .*review-pr.*skill/);
  assert.ok(fs.existsSync(edited));
  const { packId, name, directory } = pack.skills[0];
  const off = engine.skillSwitchMany([{ packId, name, enabled: false }], true).changedSkills;
  assert.ok(directory.startsWith(homes.packdeck + path.sep));
  fs.appendFileSync(path.join(directory, "SKILL.md"), "\nCheck approvals.\n");
  assert.throws(() => engine.skillSwitchMany(off.map((item) => ({ ...item, enabled: true })), true), /Cannot undo .*skill/);
});
