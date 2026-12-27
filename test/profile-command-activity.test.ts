// Commands in the Skills hub and Loadout: only verified profile deliveries count, and a shared name alone is not an active duplicate.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { buildMatrixRows } from "../desktop/src/panel/coverage-matrix.ts";
import { commandIsOn } from "../desktop/src/panel/hub-shared.ts";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
import { defaultHomes, pluginSlug } from "../src/paths.ts";
import { COMMANDS_RECORD } from "../src/plugin-parts.ts";
import { scratchFolder } from "./scratch-folder.ts";

function notes(t: TestContext, name = "draft-notes") {
  const root = scratchFolder(t, "packdeck-command-activity-");
  const homes = defaultHomes(root);
  const pack = path.join(root, "notes");
  const command = `commands/${name}.md`;
  for (const dir of [homes.claude, homes.grok, pack]) fs.mkdirSync(path.join(dir, "commands"), { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.mkdirSync(homes.gemini, { recursive: true });
  fs.mkdirSync(path.join(pack, ".claude-plugin"));
  fs.writeFileSync(path.join(pack, ".claude-plugin/plugin.json"), JSON.stringify({ name: "notes" }));
  fs.writeFileSync(path.join(pack, command), "---\ndescription: Draft release notes.\n---\nSummarize changes since the last release.\n");
  fs.writeFileSync(path.join(homes.claude, command), "Write the minutes of the last meeting.\n");
  fs.writeFileSync(path.join(homes.grok, command), "List next steps from the planning call.\n");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const { id } = engine.add(pack);
  engine.createProfile("Notes");
  engine.addToProfile("Notes", id);
  engine.on("Notes");
  const slug = pluginSlug("Notes");
  const market = path.join(homes.packdeck, "generated/marketplace/plugins", slug);
  const grok = path.join(homes.grok, "plugins", slug);
  const current = () => engine.loadout().agents.flatMap(({ entries, harness }) => entries
    .filter((e) => e.scope === "profile" && e.kind === "command" && e.activeOnSession)
    .map((e) => `${harness}:${e.profileName}:${e.name}`)).sort();
  return { homes, engine, command, market, grok, current, slug };
}

test("a command counts only on its verified agents and warns both sides only on the agents they share", (t) => {
  const { homes, engine, command, market, grok, current, slug } = notes(t);
  const agents = ["claude", "codex", "grok"] as const;
  const files = [path.join(market, command), path.join(market, "command-skills/draft-notes/SKILL.md"), path.join(grok, command)];
  const settings = [path.join(homes.claude, "settings.json"), path.join(homes.codex, "config.toml"), path.join(homes.grok, "config.toml")];
  const copies = files.map((file) => fs.readFileSync(file));
  const enabled = settings.map((file) => fs.readFileSync(file, "utf8"));
  const claudeSettings = JSON.parse(enabled[0]);
  claudeSettings.enabledPlugins[`${slug}@packdeck`] = false;
  const disabled = [JSON.stringify(claudeSettings), enabled[1].replace("enabled = true", "enabled = false"), `[plugins]\ndisabled = ["${slug}"]\n`];
  const states = ["delivered", "disabled", "changed"];
  for (const claude of states) for (const codex of states) for (const terminal of states) {
    const row = [claude, codex, terminal];
    const where = row.join(", ");
    for (const [i, state] of row.entries()) {
      fs.writeFileSync(settings[i], state === "disabled" ? disabled[i] : enabled[i]);
      fs.writeFileSync(files[i], state === "changed" ? "A hand-edited draft.\n" : copies[i]);
    }
    const active = agents.filter((_, i) => row[i] === "delivered");
    const list = engine.commands();
    const library = list.find((c) => c.sourceKind === "library")!;
    const read = engine.readCommand(library.id).command;
    for (const item of [library, read]) {
      assert.deepEqual(item.activeHarnesses ?? [], active, where);
      assert.deepEqual(item.activeInProfiles ?? [], active.length ? ["Notes"] : [], where);
      assert.equal(item.states.some((s) => s.detail?.includes("Publication status unverified")), row.includes("changed"), where);
    }
    assert.equal(commandIsOn(library), active.length > 0, where);
    const matrix = buildMatrixRows({ commands: list, catalog: [], hooks: [], mcpServers: [], subagents: [], skillDuplicates: new Map(), labels: {} });
    for (const agent of ["claude", "grok"] as const) {
      assert.equal(commandIsOn(library, agent), active.includes(agent), where);
      const cells = matrix.flatMap((row) => row.cells[agent] ?? []);
      assert.deepEqual(cells.map((cell) => cell.label).sort(), active.includes(agent) ? ["Duplicate", "Duplicate"] : ["On", "Read"], where);
      assert.equal(cells.filter((cell) => cell.canToggle).length, 1, where);
    }
    assert.equal(list.length, 3);
    for (const item of [...list, read]) {
      const shared = active.filter((agent) => agent !== "codex" && (item === library || item === read || item.rootId === agent));
      assert.equal(item.duplicateStatus.status, shared.length ? "active-duplicate" : "shadowed", `${item.id}: ${where}`);
      assert.deepEqual((item.duplicateStatus.harnesses ?? []).toSorted(), shared, where);
      for (const agent of shared) assert.ok(item.duplicateStatus.detail?.includes(agentName(agent)), where);
    }
    assert.deepEqual(current(), active.map((agent) => `${agent}:Notes:draft-notes`), where);
  }
});

test("a saved command needs its own publication, independently of the marketplace, another profile and a switch preview", (t) => {
  const { homes, engine, grok, market, current } = notes(t);
  const installed = engine.commands().find((c) => c.rootId === "grok")!;
  engine.createProfile("Meeting");
  engine.addToProfile("Meeting", installed.packId, undefined, undefined, { kind: "command", memberId: installed.id });
  engine.off("Notes");
  assert.deepEqual(current(), []);
  const changes = engine.loadout().agents.flatMap(({ harness, profileImpacts }) => profileImpacts
    .filter((p) => p.deltaLoadedCount > 0).map((p) => `${harness}:${p.name}`)).sort();
  assert.deepEqual(changes, ["claude:Meeting", "claude:Notes", "codex:Meeting", "codex:Notes", "grok:Meeting", "grok:Notes"]);
  engine.on("Meeting");
  engine.toggleCommand(installed.id, false);
  engine.on("Notes");
  fs.rmSync(path.join(market, COMMANDS_RECORD));
  const library = () => engine.commands().find((c) => c.sourceKind === "library")!;
  assert.deepEqual(library().activeHarnesses, ["grok"]);
  assert.deepEqual(engine.readCommand(installed.id).command.duplicateStatus.harnesses, ["claude", "grok"], "Meeting still overlaps the standalone Claude file and the separate Notes publication");
  assert.deepEqual(current(), ["claude:Meeting:draft-notes", "codex:Meeting:draft-notes", "grok:Meeting:draft-notes", "grok:Notes:draft-notes"]);
  const duplicate = engine.loadout().agents.find((a) => a.harness === "grok")!.entries.find((e) => e.resolution === "duplicate")!;
  assert.equal(duplicate.name, "draft-notes");
  assert.equal(duplicate.winnerId, undefined);
  assert.equal(duplicate.shadowedBy, undefined);
  const aside = `${grok}.aside`;
  fs.renameSync(grok, aside);
  assert.equal(library().activeInProfiles, undefined);
  fs.cpSync(aside, grok, { recursive: true });
  assert.equal(library().activeHarnesses, undefined, "a plugin put there by hand is not the published folder");
  assert.deepEqual(current(), ["claude:Meeting:draft-notes", "codex:Meeting:draft-notes", "grok:Meeting:draft-notes"]);
  assert.equal(engine.loadout().agents.find((a) => a.harness === "grok")!.profileImpacts.find((p) => p.name === "Meeting")!.projectedLoadedCount, 0);
  fs.writeFileSync(path.join(homes.grok, "config.toml"), "[plugins]\nenabled = [\"pd-notes\"]\n");
  assert.deepEqual(engine.readCommand(installed.id).command.activeHarnesses, ["claude", "codex"]);
});

// The command can be published even when its name cannot be the name of a Codex skill.
test("an untranslated command has only native copies and a linked Grok plugin cannot establish an overlap", (t) => {
  const { engine, market, grok, current } = notes(t, "check_links");
  const library = () => engine.commands().find((c) => c.sourceKind === "library")!;
  assert.deepEqual(library().activeHarnesses, ["claude", "grok"]);
  assert.deepEqual(current(), ["claude:Notes:check_links", "grok:Notes:check_links"]);
  const aside = `${grok}.aside`;
  fs.renameSync(grok, aside);
  fs.symlinkSync(aside, grok, "junction");
  assert.deepEqual(library().duplicateStatus.harnesses, ["claude"]);
  assert.deepEqual(current(), ["claude:Notes:check_links"]);
  fs.unlinkSync(path.join(market, ".claude-plugin/plugin.json"));
  assert.equal(library().activeHarnesses, undefined);
  assert.deepEqual(current(), []);
});
