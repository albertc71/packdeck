// Commands in the Library and Loadout: only verified profile deliveries count, and a shared name alone is not an active duplicate.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { buildMatrixRows, filterMatrixRows, matrixColumns } from "../desktop/src/panel/coverage-matrix.ts";
import { commandIsOn, furtherStateLabels } from "../desktop/src/panel/hub-shared.ts";
import { commandEntry, NO_FILTERS, shownEntries } from "../desktop/src/panel/library-model.ts";
import { computeBlindSpots } from "../src/blind-spots.ts";
import { openEngine } from "../src/engine.ts";
import { agentName, HARNESSES } from "../src/harness-registry.ts";
import { auditSettingsReader } from "../src/harness-state.ts";
import { computeLoadout } from "../src/loadout.ts";
import { defaultHomes, pluginSlug } from "../src/paths.ts";
import { COMMANDS_RECORD } from "../src/plugin-parts.ts";
import { loadEntityQuarantine } from "../src/store.ts";
import { computeTriggerTest } from "../src/trigger-test.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));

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
    // The Library must not light up both native targets for the only surviving copy, which can be a Codex skill.
    const entry = commandEntry(library, [], {});
    assert.equal(entry.on, active.length > 0, where);
    const native = active.filter((agent) => agent !== "codex");
    assert.deepEqual(furtherStateLabels(library), [native.length ? "Loads twice" : "Duplicate name"], where);
    if (entry.on) assert.deepEqual(entry.agents, active, where);
    const matrix = buildMatrixRows({ commands: list, catalog: [], hooks: [], mcpServers: [], subagents: [], skillDuplicates: new Map(), labels: {} });
    for (const agent of ["claude", "grok"] as const) {
      const delivered = active.includes(agent);
      assert.equal(commandIsOn(library, agent), delivered, where);
      const shown = (status: string, onlyOn = false) => shownEntries([entry], { query: "", filters: { ...NO_FILTERS, agent, status }, onlyOn }).length === 1;
      assert.equal(shown("on"), delivered, where);
      assert.equal(shown("all", true), delivered, where);
      assert.equal(shown("off"), !delivered, where);
      if (native.length) assert.equal(shown("duplicate"), delivered, where);
      const cells = matrix.flatMap((row) => row.cells[agent] ?? []);
      assert.deepEqual(cells.map((cell) => cell.label).sort(), delivered ? ["Loads twice", "Loads twice"] : ["On", "Read-only"], where);
      assert.equal(cells.filter((cell) => cell.canToggle).length, 1, where);
    }
    const filtered = filterMatrixRows(matrix, matrixColumns(HARNESSES, matrix, true), { kind: "command", status: "shadowed", search: "" });
    assert.deepEqual(filtered.map((r) => r.id).sort(), native.length ? [library.id, ...native.map((a) => `${a}:command:draft-notes.md`)].sort() : [], where);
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
  fs.writeFileSync(path.join(homes.grok, "config.toml"), '[plugins]\nenabled = ["pd-notes"]\n');
  assert.deepEqual(engine.readCommand(installed.id).command.activeHarnesses, ["claude", "codex", "grok"], "Meeting inherits Claude until import");
  fs.appendFileSync(path.join(homes.grok, "config.toml"), "[claude_compat]\nimported = true\n");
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

// Grok Build's user plugin selectors: a name overrides Claude inheritance, a full ID does not, and disables win.
test("Grok command delivery follows the terminal's selectors before and after Claude import", (t) => {
  const { homes, grok, slug, engine, current } = notes(t);
  const id = `user/${createHash("sha256").update(fs.realpathSync.native(grok)).digest("hex").slice(0, 8)}/${slug}`;
  const file = path.join(homes.grok, "config.toml");
  const claude = path.join(homes.claude, "settings.json");
  const config = JSON.parse(fs.readFileSync(claude, "utf8"));
  const library = () => engine.commands().find((c) => c.sourceKind === "library")!;
  for (const imported of [true, false]) for (const fallback of [true, false, undefined]) {
    config.enabledPlugins = { [`${slug}@packdeck`]: fallback };
    fs.writeFileSync(claude, JSON.stringify(config));
    for (const enable of [[], [slug], [id]]) for (const disable of [[], [slug], [id]]) {
      const where = JSON.stringify({ imported, fallback, enable, disable });
      fs.writeFileSync(file, `claude_compat.imported = ${imported}\n[plugins]\nenabled = ${JSON.stringify(enable)}\ndisabled = ${JSON.stringify(disable)}\n`);
      const on = !disable.length && (enable.includes(slug) || (!imported && fallback !== undefined ? fallback : enable.includes(id)));
      assert.equal(library().activeHarnesses?.includes("grok") ?? false, on, where);
      assert.equal(current().includes("grok:Notes:draft-notes"), on, where);
    }
  }
  fs.writeFileSync(file, `[plugins.${slug}]\nenabled = true\n`);
  assert.ok(!library().activeHarnesses?.includes("grok"));
  fs.writeFileSync(file, `[plugins]\nenabled = ["${slug}"]\n[plugins.${slug}]\nenabled = false\n`);
  assert.ok(library().activeHarnesses?.includes("grok"));
  fs.writeFileSync(file, `[plugins]\nenabled = ["${slug}"]\ndisabled = [`);
  assert.ok(!library().activeHarnesses?.includes("grok"));
  assert.match(library().states[0].detail!, /unverified.*Grok/);
  // A variable's value in Grok's terminal is unknown, so it can neither confirm this plugin nor rule it out. A selector
  // that already settles the plugin needs no variable, and Grok skips entries that are not text.
  for (const [lists, expected] of [
    [`enabled = ["${slug}"]\ndisabled = ["$OTHER"]`, "unverified"],
    [`enabled = ["${id}"]\ndisabled = ["\${OTHER}"]`, "unverified"],
    [`enabled = ["$OTHER"]`, "unverified"],
    [`enabled = ["${slug}", "$OTHER"]`, "on"],
    [`enabled = ["${slug}"]\ndisabled = ["$OTHER", "${slug}"]`, "off"],
    [`enabled = ["${slug}"]\ndisabled = [false]`, "on"],
  ]) {
    fs.writeFileSync(file, `claude_compat.imported = true\n[plugins]\n${lists}\n`);
    assert.equal(library().activeHarnesses?.includes("grok") ?? false, expected === "on", lists);
    assert.equal(/unverified.*Grok/.test(library().states[0].detail ?? ""), expected === "unverified", lists);
    assert.equal(engine.nativePlugins().plugins.some((p) => p.agent === "grok" && p.state === "on"), expected === "on", lists);
  }
});

// The Plugins tab's rule: Grok loads the first folder that gives a plugin its name, and a folder by the first path to it.
test("a profile's commands do not count on Grok while an earlier folder supplies its plugin", (t) => {
  const { homes, engine, grok, slug, current } = notes(t);
  const plugins = path.join(homes.grok, "plugins");
  const active = () => {
    const agents = engine.commands().find((c) => c.sourceKind === "library")!.activeHarnesses;
    assert.deepEqual(current(), agents!.map((agent) => `${agent}:Notes:draft-notes`));
    return agents;
  };
  const link = path.join(plugins, "a-link");
  fs.symlinkSync(grok, link, "junction");
  assert.deepEqual(active(), ["claude", "codex", "grok"], "a link beside it loads the same folder");
  fs.unlinkSync(link);
  const backup = path.join(plugins, "z-notes");
  fs.cpSync(grok, backup, { recursive: true });
  assert.deepEqual(active(), ["claude", "codex", "grok"], "a later copy loses its name");
  const earlier = path.join(plugins, "backup-notes");
  fs.renameSync(backup, earlier);
  assert.deepEqual(active(), ["claude", "codex"]);
  assert.equal(engine.nativePlugins().plugins.find((p) => p.agent === "grok" && p.pluginId === slug)!.state, "off");
  engine.off("Notes");
  const gains = () => engine.loadout().agents.filter((a) => a.profileImpacts.some((p) => p.deltaLoadedCount > 0)).map((a) => a.harness).sort();
  assert.deepEqual(gains(), ["claude", "codex"]);
  assert.ok(engine.loadout().warnings.some((w) => w.message === "Could not preview the commands in Notes"));
  fs.rmSync(earlier, { recursive: true });
  assert.deepEqual(gains(), ["claude", "codex", "grok"]);
});

// The Commands guide: a profile's copy counts only where it is loaded. A switch preview must name Grok exactly when the
// switch then delivers there, whatever earlier folders and settings Packdeck can check.
test("a switch preview names Grok only when the switch then delivers a copy Packdeck can check", (t) => {
  const { homes, engine, current } = notes(t);
  const plugins = path.join(homes.grok, "plugins");
  const config = path.join(homes.grok, "config.toml");
  const earlier = path.join(plugins, "backup-notes");
  const manifest = (text: string) => { fs.mkdirSync(earlier); fs.writeFileSync(path.join(earlier, "plugin.json"), text); };
  const entries = (count: number) => { for (let i = 0; i < count; i++) fs.writeFileSync(path.join(plugins, `a${i}`), ""); };
  const cases: [string, boolean, () => void][] = [
    ["no earlier folder", true, () => {}],
    ["a manifest Grok rejects", true, () => manifest('{"name":"pd-notes","commands":5}')],
    ["a manifest too large to check", false, () => manifest(`{"name":"pd-notes","description":"${"x".repeat(256 * 1024)}"}`)],
    ["a link out of the plugins folder", false, () => fs.symlinkSync(path.join(homes.userHome!, "notes"), earlier, "junction")],
    // Packdeck reads the first 500 entries.
    ["499 earlier entries", true, () => entries(499)],
    ["500 earlier entries", false, () => entries(500)],
    ["settings too large to check", false, () => fs.appendFileSync(config, `\n# ${"x".repeat(512 * 1024)}\n`)],
  ];
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    cases.push(["a closed folder", false, () => { manifest('{"name":"minutes"}'); fs.chmodSync(earlier, 0); }]);
  }
  const settings = fs.readFileSync(config, "utf8");
  for (const [kind, delivers, arrange] of cases) {
    engine.off("Notes");
    fs.rmSync(plugins, { recursive: true, force: true });
    fs.mkdirSync(plugins);
    arrange();
    const { agents, warnings } = engine.loadout();
    const gains = agents.filter((a) => a.profileImpacts.some((p) => p.deltaLoadedCount > 0)).map((a) => a.harness);
    assert.equal(gains.includes("grok"), delivers, kind);
    assert.equal(warnings.some((w) => w.message === "Could not preview the commands in Notes"), !delivers, kind);
    engine.on("Notes");
    assert.equal(current().includes("grok:Notes:draft-notes"), delivers, kind);
    if (kind === "a closed folder") fs.chmodSync(earlier, 0o755);
    if (kind.startsWith("settings")) fs.writeFileSync(config, settings);
  }
});

test("a switch preview leaves out a Grok plugins folder Packdeck cannot list", { skip: process.platform === "win32" || process.getuid?.() === 0 }, (t) => {
  const { homes, engine } = notes(t);
  const plugins = path.join(homes.grok, "plugins");
  engine.off("Notes");
  fs.mkdirSync(plugins, { recursive: true });
  fs.chmodSync(plugins, 0o111);
  const { agents, warnings } = engine.loadout();
  assert.deepEqual(agents.filter((a) => a.profileImpacts.some((p) => p.deltaLoadedCount > 0)).map((a) => a.harness).sort(), ["claude", "codex"]);
  assert.ok(warnings.some((w) => w.message === "Could not preview the commands in Notes"));
});

test("Codex command activity uses its installed version before the marketplace and checks the selected skill", (t) => {
  const { homes, engine, slug, market, current } = notes(t);
  const cache = path.join(homes.codex, "plugins/cache/packdeck", slug);
  const local = path.join(cache, "local");
  const hasCommand = () => current().includes("codex:Notes:draft-notes");
  const library = engine.commands().find((c) => c.sourceKind === "library")!;
  const recipients = () => engine.readCommand(library.id).command.activeHarnesses;
  engine.removeFromProfile("Notes", library.packId);
  fs.cpSync(market, local, { recursive: true });
  engine.addToProfile("Notes", library.packId);
  const other = path.join(cache, JSON.parse(fs.readFileSync(path.join(market, ".codex-plugin/plugin.json"), "utf8")).version);
  fs.cpSync(market, other, { recursive: true });
  assert.deepEqual(recipients(), ["claude", "grok"]);
  assert.equal(hasCommand(), false);
  fs.rmSync(local, { recursive: true });
  assert.equal(hasCommand(), true);
  const skill = "command-skills/draft-notes/SKILL.md";
  fs.unlinkSync(path.join(market, skill));
  assert.deepEqual(recipients(), ["claude", "codex", "grok"]);
  fs.writeFileSync(path.join(other, skill), "Edited translation\n");
  assert.equal(hasCommand(), false);
  assert.deepEqual(recipients(), ["claude", "grok"]);
});

test("command duplicates count separate deliveries from one source and never count a backup twice", (t) => {
  const { engine, homes, command } = notes(t);
  fs.unlinkSync(path.join(homes.claude, command));
  fs.unlinkSync(path.join(homes.grok, command));
  const library = () => engine.commands().find((c) => c.sourceKind === "library")!;
  engine.createProfile("Release");
  engine.addToProfile("Release", library().packId);
  engine.on("Release");
  assert.deepEqual(library().duplicateStatus.harnesses, ["claude", "codex", "grok"]);
  engine.off("Release");
  assert.equal(library().duplicateStatus.status, "unique");
  engine.off("Notes");
  const file = path.join(homes.grok, "commands", "minutes.md");
  fs.writeFileSync(file, "List the meeting decisions.\n");
  const id = "grok:command:minutes.md";
  engine.createProfile("Minutes");
  engine.addToProfile("Minutes", "installed:grok", undefined, undefined, { kind: "command", memberId: id });
  engine.on("Minutes");
  assert.deepEqual(engine.readCommand(id).command.duplicateStatus.harnesses, ["grok"]);
  engine.toggleCommand(id, false);
  assert.equal(engine.readCommand(id).command.duplicateStatus.status, "unique");
  fs.writeFileSync(file, "Summarize actions for the team.\n");
  const copies = engine.commands().filter((c) => c.name === "minutes");
  assert.equal(copies.length, 2);
  assert.equal(copies.filter((c) => c.activeInProfiles?.includes("Minutes")).length, 1);
  for (const row of copies) assert.deepEqual(row.duplicateStatus.harnesses, ["grok"]);
});

test("the command preview accounts for a namesake profile skill omitted for Codex", (t) => {
  const { homes, engine, current } = notes(t);
  engine.off("Notes");
  const extra = path.join(homes.userHome!, "writing");
  for (const base of [extra, homes.codex]) {
    const folder = path.join(base, "skills", "draft-notes");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), "---\nname: draft-notes\ndescription: Draft release notes.\n---\nWrite a summary.\n");
  }
  engine.addToProfile("Notes", engine.add(extra).id);
  const codex = () => engine.loadout().agents.find((a) => a.harness === "codex")!;
  const preview = codex().profileImpacts.find((p) => p.name === "Notes")!;
  assert.equal(preview.deltaLoadedCount, 1);
  engine.on("Notes");
  assert.ok(current().includes("codex:Notes:draft-notes"));
  assert.equal(codex().totals.loaded, preview.projectedLoadedCount);
  assert.equal(codex().totals.descriptionBytes, preview.projectedDescriptionBytes);
});

// A command edited while the rest of the inventory is being scanned must not be returned with the old digest.
test("a command read never pairs new content with an earlier digest", (t) => {
  const { engine, homes, command } = notes(t);
  const other = fs.readFileSync(path.join(homes.grok, command));
  const read = fs.readFileSync;
  let edited = false;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    const bytes = read(...args);
    if (!edited && Buffer.isBuffer(bytes) && bytes.equals(other)) {
      fs.writeFileSync(path.join(homes.claude, command), "Summarize the next meeting.\n");
      edited = true;
    }
    return bytes;
  });
  assert.throws(() => engine.readCommand("claude:command:draft-notes.md"), /changed while it was being read/);
  assert.ok(edited);
});

// The installed version described in the README can outlive the pack's membership after a failed reinstall.
test("Codex keeps the selected installation's command when the last member leaves the profile", (t) => {
  const { homes, engine, slug, market, current } = notes(t);
  const library = engine.commands().find((c) => c.sourceKind === "library")!;
  const installed = path.join(homes.codex, "plugins/cache/packdeck", slug, "local");
  fs.cpSync(market, installed, { recursive: true });
  engine.removeFromProfile("Notes", library.packId);
  assert.ok(!fs.existsSync(path.join(market, COMMANDS_RECORD)));
  assert.deepEqual(engine.readCommand(library.id).command.activeHarnesses, ["codex"]);
  assert.deepEqual(current(), ["codex:Notes:draft-notes"]);
  fs.rmSync(installed, { recursive: true });
  assert.deepEqual(current(), []);
});

test("Codex command reporting compares effective TOML values", (t) => {
  const { homes, engine, current } = notes(t);
  const file = path.join(homes.codex, "config.toml");
  const original = fs.readFileSync(file, "utf8");
  for (const [source, on] of [["'local'", true], ["'remote'", false]] as const) {
    fs.writeFileSync(file, original.replace('"local"', source));
    assert.equal(engine.commands().find((c) => c.sourceKind === "library")!.activeHarnesses?.includes("codex"), on);
    assert.equal(current().includes("codex:Notes:draft-notes"), on);
  }
});

test("one cached translation cannot verify a different command that lost its skill", (t) => {
  const { homes, engine, slug, market, current } = notes(t);
  const other = path.join(homes.grok, "commands", "minutes.md");
  fs.writeFileSync(other, "Summarize the meeting decisions.\n");
  engine.addToProfile("Notes", "installed:grok", undefined, undefined, { kind: "command", memberId: "grok:command:minutes.md" });
  const folder = path.join(homes.codex, "plugins/cache/packdeck", slug, "local");
  fs.cpSync(market, folder, { recursive: true });
  const index = path.join(folder, COMMANDS_RECORD);
  const { commands } = JSON.parse(fs.readFileSync(index, "utf8"));
  const draft = commands.find((row: { file: string }) => row.file === "commands/draft-notes.md");
  const minutes = commands.find((row: { file: string }) => row.file === "commands/minutes.md");
  fs.unlinkSync(path.join(folder, draft.skillFile));
  draft.skillFile = minutes.skillFile;
  draft.skillSha256 = minutes.skillSha256;
  fs.writeFileSync(index, JSON.stringify({ commands }));
  const row = engine.readCommand(draft.id).command;
  assert.deepEqual(row.activeHarnesses, ["claude", "grok"]);
  assert.match(row.states[0].detail!, /unverified.*Codex/);
  assert.deepEqual(current().filter((c) => c.startsWith("codex:")), ["codex:Notes:minutes"]);
});

test("two command paths that flatten to one skill cannot both claim the cached translation", (t) => {
  const { homes, engine, market, slug, current } = notes(t);
  const id = "grok:command:draft/notes.md";
  fs.mkdirSync(path.join(homes.grok, "commands/draft"));
  fs.writeFileSync(path.join(homes.grok, "commands/draft/notes.md"), "Draft the meeting notes.\n");
  engine.addToProfile("Notes", "installed:grok", undefined, undefined, { kind: "command", memberId: id });
  const folder = path.join(homes.codex, "plugins/cache/packdeck", slug, "local");
  fs.cpSync(market, folder, { recursive: true });
  const index = path.join(folder, COMMANDS_RECORD);
  const { commands } = JSON.parse(fs.readFileSync(index, "utf8"));
  const [flat, nested] = commands;
  assert.deepEqual(current().filter((c) => c.startsWith("codex:")), ["codex:Notes:draft-notes"]);
  nested.skillFile = flat.skillFile;
  nested.skillSha256 = flat.skillSha256;
  fs.writeFileSync(index, JSON.stringify({ commands }));
  assert.deepEqual(current().filter((c) => c.startsWith("codex:")), []);
  for (const { id } of commands) assert.match(engine.readCommand(id).command.states[0].detail!, /unverified.*Codex/);
});

test("a missing Codex command index warns only when the installation has command outputs", (t) => {
  const { homes, engine, slug, market } = notes(t);
  const folder = path.join(homes.codex, "plugins/cache/packdeck", slug, "local");
  const warned = () => engine.loadout().warnings.some((w) => /command publication for Notes on Codex/.test(w.message));
  fs.cpSync(market, folder, { recursive: true });
  fs.unlinkSync(path.join(folder, COMMANDS_RECORD));
  assert.ok(warned());
  fs.rmSync(folder, { recursive: true });
  const skill = path.join(homes.userHome!, "writing/skills/outline");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: outline\ndescription: Outline an article.\n---\nList the main points.\n");
  engine.addToProfile("Notes", engine.add(path.join(homes.userHome!, "writing")).id);
  engine.removeFromProfile("Notes", "notes");
  fs.cpSync(market, folder, { recursive: true });
  assert.ok(!fs.existsSync(path.join(folder, COMMANDS_RECORD)));
  assert.equal(warned(), false);
});

test("a saved command with gated front matter still belongs to its backup when its path is recreated", (t) => {
  const { engine, homes } = notes(t);
  const id = "grok:command:minutes.md";
  const file = path.join(homes.grok, "commands/minutes.md");
  fs.writeFileSync(file, "---\ndescription: Summarize minutes.\nmcpServers: [notes]\n---\nList the attendees.\n");
  engine.addToProfile("Notes", "installed:grok", undefined, undefined, { kind: "command", memberId: id });
  engine.toggleCommand(id, false);
  fs.writeFileSync(file, "Collect the next steps.\n");
  const backup = engine.readCommand(`${id}#quarantined`).command;
  assert.deepEqual(backup.activeInProfiles, ["Notes"]);
  assert.equal(engine.readCommand(id).command.activeInProfiles, undefined);
  assert.deepEqual(backup.duplicateStatus.harnesses, ["grok"]);
  const moved = loadEntityQuarantine(homes.packdeck).find((entry) => entry.id === id)!;
  const damaged = { ...moved, sha256: 3 }, record = path.join(homes.packdeck, "disabled/entities.json");
  for (const rows of [[damaged, moved], [moved, damaged]]) {
    fs.writeFileSync(record, JSON.stringify(rows));
    assert.deepEqual(engine.readCommand(`${id}#quarantined`).command.activeInProfiles, ["Notes"]);
    assert.doesNotMatch(engine.readCommand(id).command.states[0].detail!, /unverified/);
  }
  fs.writeFileSync(record, JSON.stringify([moved]));
  fs.writeFileSync(moved.quarantinePath, "Changed backup.\n");
  const replacement = engine.readCommand(id).command;
  assert.equal(replacement.activeInProfiles, undefined);
  assert.match(replacement.states[0].detail!, /unverified/);
});

test("duplicates use the name each agent receives after the profile makes a portable filename", { skip: process.platform === "win32" }, (t) => {
  const { engine, homes, current } = notes(t);
  const id = "grok:command:ops:push.md";
  fs.writeFileSync(path.join(homes.grok, "commands/ops:push.md"), "Review release changes.\n");
  engine.addToProfile("Notes", "installed:grok", undefined, undefined, { kind: "command", memberId: id });
  assert.ok(current().includes("grok:Notes:ops-push"));
  assert.equal(engine.readCommand(id).command.duplicateStatus.status, "unique");
  fs.writeFileSync(path.join(homes.grok, "commands/ops-push.md"), "Check release notes.\n");
  for (const source of [id, "grok:command:ops-push.md"]) {
    const { duplicateStatus } = engine.readCommand(source).command;
    assert.deepEqual(duplicateStatus.harnesses, ["grok"]);
    assert.match(duplicateStatus.detail!, /\/ops-push/);
  }
});

test("the duplicate filter includes a quarantined command and profile-only recipients without new switches", (t) => {
  const { engine } = notes(t);
  const id = "grok:command:draft-notes.md";
  engine.createProfile("Meeting");
  engine.addToProfile("Meeting", "installed:grok", undefined, undefined, { kind: "command", memberId: id });
  engine.on("Meeting");
  engine.toggleCommand(id, false);
  const rows = buildMatrixRows({ commands: engine.commands(), catalog: [], hooks: [], mcpServers: [], subagents: [], skillDuplicates: new Map(), labels: {} });
  const saved = rows.find((r) => r.id === id)!;
  const columns = matrixColumns(HARNESSES, rows, true);
  for (const agent of ["grok", "claude", "codex", "antigravity"]) {
    const filtered = filterMatrixRows(rows, columns.filter((c) => c.id === agent), { kind: "command", status: "shadowed", search: "" });
    assert.equal(filtered.includes(saved), agent !== "antigravity", agent);
  }
  assert.equal(saved.cells.grok.state, "quarantined");
  assert.equal(saved.cells.grok.nextEnabled, true);
  assert.equal(saved.cells.claude.canToggle, false);
  assert.equal(saved.cells.codex.canToggle, false);
});

// A command-only profile contributes exactly one projected item on each agent that can receive the generated plugin.
test("command switch preview respects existing plugins, protected folders and full-ID disables", (t) => {
  for (const claude of [false, true]) for (const codex of [false, true]) for (const grok of ["available", "disabled", "protected"]) {
    const { homes, engine, slug, grok: folder, current } = notes(t);
    const id = `user/${createHash("sha256").update(fs.realpathSync.native(folder)).digest("hex").slice(0, 8)}/${slug}`;
    engine.off("Notes");
    if (claude) fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "notes@local": true } }));
    if (codex) fs.appendFileSync(path.join(homes.codex, "config.toml"), '\n[plugins."notes@local"]\nenabled = true\n');
    if (grok === "protected") fs.mkdirSync(folder, { recursive: true });
    if (grok === "disabled") fs.writeFileSync(path.join(homes.grok, "config.toml"), `[plugins]\ndisabled = ["${id}"]\n`);
    const expected: string[] = [];
    if (!claude) expected.push("claude");
    if (!codex) expected.push("codex");
    if (grok === "available") expected.push("grok");
    const preview = engine.loadout().agents.filter((a) => a.profileImpacts.some((p) => p.name === "Notes" && p.deltaLoadedCount > 0));
    const where = JSON.stringify({ claude, codex, grok });
    assert.deepEqual(preview.map((a) => a.harness).sort(), expected, where);
    engine.on("Notes");
    assert.deepEqual(current(), expected.map((a) => `${a}:Notes:draft-notes`), where);
  }
});

// An installed index may outlive the profile membership, but its source must still explain the published filename.
test("a cached command cannot transfer its delivery to an unrelated installed or library source ID", (t) => {
  const { engine, homes, slug, market, current } = notes(t);
  const pack = path.join(homes.userHome!, "meetings");
  fs.mkdirSync(path.join(pack, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(pack, ".claude-plugin/plugin.json"), JSON.stringify({ name: "meetings", commands: ["./templates/"] }));
  fs.mkdirSync(path.join(pack, "templates"));
  fs.writeFileSync(path.join(pack, "templates/minutes.md"), "Record the attendees.\n");
  fs.writeFileSync(path.join(homes.grok, "commands/minutes.md"), "List open questions.\n");
  engine.addToProfile("Notes", engine.add(pack).id);
  const minutes = engine.commands().filter((c) => c.name === "minutes");
  assert.equal(minutes.length, 2);
  const folder = path.join(homes.codex, "plugins/cache/packdeck", slug, "local");
  fs.cpSync(market, folder, { recursive: true });
  const index = path.join(folder, COMMANDS_RECORD);
  const { commands } = JSON.parse(fs.readFileSync(index, "utf8"));
  const draft = commands.find((row: { file: string }) => row.file === "commands/draft-notes.md");
  assert.deepEqual(current().filter((c) => c.startsWith("codex:")), ["codex:Notes:draft-notes", "codex:Notes:minutes"]);
  for (const { id } of minutes) {
    fs.writeFileSync(index, JSON.stringify({ commands: [{ ...draft, id }] }));
    const row = engine.readCommand(id).command;
    assert.ok(!row.activeHarnesses?.includes("codex"), id);
    assert.match(row.states[0].detail!, /unverified.*Codex/, id);
    assert.deepEqual(current().filter((c) => c.startsWith("codex:")), [], id);
  }
});

// A Loadout scan checks each protected Grok tree once, regardless of how many switches it previews.
test("Grok switch previews share one folder check per Loadout read", (t) => {
  const { engine, grok } = notes(t);
  engine.off("Notes");
  for (const name of ["Meeting", "Release"]) {
    engine.createProfile(name);
    engine.addToProfile(name, "notes");
  }
  fs.mkdirSync(grok, { recursive: true });
  const foreign = path.join(fs.realpathSync.native(grok), "README.md");
  fs.writeFileSync(foreign, "Personal meeting notes.\n");
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
    if (args[0] === foreign) reads++;
    return read(...args);
  });
  const projected = () => engine.loadout().agents.find((a) => a.harness === "grok")!.profileImpacts
    .filter((p) => p.deltaLoadedCount > 0).map((p) => p.name).sort();
  assert.deepEqual(projected(), ["Meeting", "Release"]);
  assert.equal(reads, 1);
  fs.rmSync(grok, { recursive: true });
  assert.deepEqual(projected(), ["Meeting", "Notes", "Release"]);
});

// README: both audits name what they cannot read and still report the rest. A profile that is off must not stall them on
// Codex settings, or lose what its switch would give each agent. Antigravity has no installed copy of the profile.
test("both audits preview an off profile's commands beside Codex settings they cannot use", (t) => {
  const { homes, engine } = notes(t);
  engine.off("Notes");
  const writing = path.join(homes.userHome!, "writing");
  for (const base of [writing, homes.codex]) {
    const folder = path.join(base, "skills", "draft-notes");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), "---\nname: draft-notes\ndescription: Draft release notes.\n---\nWrite a summary.\n");
  }
  engine.addToProfile("Notes", engine.add(writing).id);
  const place = path.join(homes.userHome!, "codex-settings");
  fs.renameSync(homes.codex, place);
  fs.symlinkSync(place, homes.codex, "junction");
  const config = path.join(homes.codex, "config.toml");
  // Only a reader without the audits' size limit sees this switch, and then predicts the skill instead of the command.
  const oversized = `[[skills.config]]\npath = ${JSON.stringify(path.join(homes.codex, "skills/draft-notes/SKILL.md"))}\nenabled = false\n# ${"x".repeat(1024 * 1024)}\n`;
  const cases: [string, () => void][] = [
    ["directory", () => fs.mkdirSync(config)],
    ["malformed header", () => fs.writeFileSync(config, '["\\q"]\n')],
    ["oversized", () => fs.writeFileSync(config, oversized)],
  ];
  if (process.platform !== "win32") {
    if (process.getuid?.() !== 0) cases.push(["unreadable", () => fs.writeFileSync(config, "", { mode: 0 })]);
    cases.push(["named pipe", () => assert.equal(spawnSync("mkfifo", [config]).status, 0)]);
  }
  for (const [kind, write] of cases) {
    fs.rmSync(config, { recursive: true, force: true });
    write();
    // A regression blocks on the pipe in a synchronous read, so the commands meet it first in processes with a deadline.
    if (kind === "named pipe") {
      const env = fileOnlyEnv(homes.userHome!);
      for (const command of [["blind-spots"], ["trigger", "test", "draft the release notes"]]) {
        const result = spawnSync(process.execPath, [bin, ...command], { env, encoding: "utf8", timeout: 30_000 });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
      }
    }
    const audits = [
      computeBlindSpots(homes, homes.packdeck).warnings.map((warning) => warning.message),
      computeTriggerTest(homes, homes.packdeck, "draft the release notes").warnings,
    ];
    for (const warnings of audits) {
      assert.ok(warnings.some((warning) => /Could not (?:read|parse) config\.toml/.test(warning)), kind);
      assert.deepEqual(warnings.filter((warning) => warning.includes("Could not preview")), [], kind);
    }
    const { agents } = computeLoadout(homes, homes.packdeck, { readSettings: auditSettingsReader(homes) });
    const gains = agents.flatMap((a) => a.profileImpacts.filter((p) => p.deltaLoadedCount > 0).map((p) => `${a.harness}:${p.name}:${p.deltaLoadedCount}`));
    assert.deepEqual(gains.sort(), ["claude:Notes:2", "codex:Notes:1", "grok:Notes:2"], kind);
  }
});

// A switch writes settings and copies through a link at an agent's own folder, such as one a dotfile manager makes, so
// those copies count as delivered.
test("commands published through a linked agent folder still count", (t) => {
  const { homes, engine, current } = notes(t);
  const agents = ["claude", "codex", "grok"] as const;
  const delivered = agents.map((agent) => `${agent}:Notes:draft-notes`);
  for (const folder of agents.map((agent) => homes[agent])) {
    engine.off("Notes");
    fs.renameSync(folder, `${folder}-dotfiles`);
    fs.symlinkSync(`${folder}-dotfiles`, folder, "junction");
    const gains = engine.loadout().agents.filter((a) => a.profileImpacts.some((p) => p.deltaLoadedCount > 0));
    assert.deepEqual(gains.map((a) => a.harness).sort(), agents, folder);
    engine.on("Notes");
    assert.deepEqual(current(), delivered, folder);
    assert.deepEqual(engine.commands().find((c) => c.sourceKind === "library")!.activeHarnesses, agents, folder);
  }
  // Grok takes a name its own settings do not list from Claude Code's.
  fs.writeFileSync(path.join(homes.grok, "config.toml"), "");
  assert.deepEqual(current(), delivered);
  const elsewhere = scratchFolder(t, "packdeck-dotfiles-");
  fs.cpSync(fs.realpathSync(homes.claude), path.join(elsewhere, "claude"), { recursive: true });
  fs.unlinkSync(homes.claude);
  fs.symlinkSync(path.join(elsewhere, "claude"), homes.claude, "junction");
  assert.deepEqual(current(), delivered, "Claude Code's folder leads outside the home folder");
});
