// Rule: Every Antigravity config.json starting with at most one UTF-8 byte order mark and valid JSON object (or blank
// JSON whitespace) supports switching profiles on and off, takeover/release, change-set apply/undo, and restore while
// keeping the exact leading byte order mark iff it was originally present and leaving unrelated bytes intact; two
// leading marks, whitespace before a mark, and a leading mark before JSON content in other JSON settings files are
// refused without writing, while mark-only or no-break-space-only Claude Code settings.json files still switch on and
// off and Restore returns their exact bytes.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { grokCustodyOf } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { parseAntigravityConfig } from "../src/harness-state.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { loadState, saveState } from "../src/store.ts";
import { scratchFolder } from "./scratch-folder.ts";

const BOM = "\uFEFF";
const BOM_BYTES = Buffer.from([0xef, 0xbb, 0xbf]);
const WROTE = "Antigravity ignores the plugin settings Packdeck wrote to config.json.";
const NEUTRAL = "Antigravity ignores the plugin settings in config.json.";
const MATT = fileURLToPath(new URL("fixtures/matt/", import.meta.url));
const PSTACK = fileURLToPath(new URL("fixtures/pstack/", import.meta.url));

function hasBomBytes(bytes: Buffer): boolean {
  return bytes.length >= 3 && bytes.subarray(0, 3).equals(BOM_BYTES);
}

function assertBomAndJson(file: string, expectBom: boolean, label: string): Record<string, unknown> {
  const bytes = fs.readFileSync(file);
  assert.equal(hasBomBytes(bytes), expectBom, `${label}: expected BOM=${expectBom}, got ${bytes.subarray(0, 6).toString("hex")}`);
  const text = bytes.toString("utf8");
  const parsed = parseAntigravityConfig(text);
  assert.ok(parsed, `${label}: config.json must stay valid for parseAntigravityConfig`);
  return parsed.settings;
}

function setupLibrary(t: TestContext, name: string, initialConfig: string | null) {
  const root = fs.realpathSync.native(scratchFolder(t, `packdeck-agy-bom-${name}-`));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.gemini, { recursive: true });
  fs.mkdirSync(homes.claude, { recursive: true });
  const config = path.join(homes.gemini, "config.json");
  if (initialConfig !== null) fs.writeFileSync(config, initialConfig);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(MATT);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.createProfile("Other");
  return { root, homes, config, engine, pack };
}

interface StartingForm {
  name: string;
  body: string;
  crlf?: boolean;
  expectNotice?: string;
  expectTheme?: string;
  expectTeamLint?: unknown;
  expectRepeated?: boolean;
}

const STARTING_FORMS: StartingForm[] = [
  { name: "blank", body: "" },
  { name: "blank-crlf", body: "  \r\n" },
  { name: "empty-object", body: "{}" },
  { name: "empty-object-lf", body: "{}\n" },
  { name: "empty-object-spaced-crlf", body: " {}\r\n", crlf: true },
  { name: "other-pref-lf", body: '{"theme": "dark"}\n', expectTheme: "dark" },
  {
    name: "other-pref-empty-plugins-crlf",
    body: '{\r\n  "theme": "dark",\r\n  "plugins": {}\r\n}\r\n',
    crlf: true,
    expectTheme: "dark",
  },
  {
    name: "existing-valid",
    body: '{"plugins":{"pd-work":{"enabled":true},"team-lint":{"enabled":true}}}\n',
    expectTeamLint: { enabled: true },
  },
  {
    name: "existing-invalid-entry",
    body: '{"plugins":{"pd-work":{"enabled":true},"team-lint":false}}\n',
    expectTeamLint: false,
    expectNotice: 'Under plugins, correct the invalid value for "team-lint".',
  },
  {
    name: "existing-repeated-key",
    body: '{"plugins":{"pd-work":{"enabled":true},"team-lint":{"enabled":true},"team-lint":{"enabled":true}}}\n',
    expectTeamLint: { enabled: true },
    expectRepeated: true,
    expectNotice: 'Keep only one copy of the repeated key "team-lint".',
  },
];

test("bounded check: all 20 prefix × starting config.json forms preserve leading BOM across snapshot, switches, notices, and restore", (t) => {
  let checked = 0;
  for (const [prefixName, prefix] of [["plain", ""], ["bom", BOM]] as const) {
    const expectBom = prefix === BOM;
    for (const form of STARTING_FORMS) {
      const label = `${prefixName}/${form.name}`;
      const original = `${prefix}${form.body}`;
      const { homes, config, engine } = setupLibrary(t, `${prefixName}-${form.name}`, original);
      const panel = createPanelRequests(engine);

      const snap = panel["packdeck.snapshot"]();
      assert.equal(snap.settingsError, undefined, `${label}: snapshot must not report settingsError`);

      const on = engine.on("Work");
      let settings = assertBomAndJson(config, expectBom, `${label} after on`);
      let plugins = settings.plugins as Record<string, unknown>;
      assert.deepEqual(plugins["pd-work"], { enabled: true }, `${label} after on`);
      if (form.expectTheme) assert.equal(settings.theme, form.expectTheme, `${label} theme after on`);
      if (form.expectTeamLint !== undefined) assert.deepEqual(plugins["team-lint"], form.expectTeamLint, `${label} team-lint after on`);
      if (form.expectNotice) {
        assert.ok(on.effects.includes(`${WROTE} ${form.expectNotice}`), `${label} on notice:\n${on.effects.join("\n")}`);
      } else {
        assert.ok(!on.effects.some((line) => line.startsWith("Antigravity ignores")), `${label} unexpected on notice`);
      }

      const off = engine.off("Work");
      settings = assertBomAndJson(config, expectBom, `${label} after off`);
      plugins = settings.plugins as Record<string, unknown>;
      assert.deepEqual(plugins["pd-work"], { enabled: false }, `${label} after off`);
      if (form.expectNotice) {
        assert.ok(off.effects.includes(`${WROTE} ${form.expectNotice}`), `${label} off notice:\n${off.effects.join("\n")}`);
      }
      if (form.crlf) {
        assert.doesNotMatch(fs.readFileSync(config, "utf8").replaceAll("\r\n", ""), /[\r\n]/, `${label}: CRLF preserved`);
      }
      if (form.expectRepeated) {
        assert.equal(fs.readFileSync(config, "utf8").split('"team-lint":').length, 3, `${label}: repeated key preserved`);
      }

      const repeatOff = engine.off("Work");
      assertBomAndJson(config, expectBom, `${label} after repeated off`);
      if (form.expectNotice) {
        assert.ok(repeatOff.effects.includes(`${NEUTRAL} ${form.expectNotice}`), `${label} repeat off notice:\n${repeatOff.effects.join("\n")}`);
      }

      const used = engine.useProfile("Other");
      settings = assertBomAndJson(config, expectBom, `${label} after useProfile`);
      plugins = settings.plugins as Record<string, unknown>;
      assert.deepEqual(plugins["pd-work"], { enabled: false }, `${label} after useProfile`);
      assert.deepEqual(plugins["pd-other"], { enabled: true }, `${label} after useProfile`);
      if (form.expectNotice) {
        assert.ok(used.report.effects.includes(`${WROTE} ${form.expectNotice}`), `${label} useProfile notice:\n${used.report.effects.join("\n")}`);
      }

      const allOff = engine.allProfilesOff();
      settings = assertBomAndJson(config, expectBom, `${label} after allProfilesOff`);
      plugins = settings.plugins as Record<string, unknown>;
      assert.deepEqual(plugins["pd-work"], { enabled: false }, `${label} after allProfilesOff`);
      assert.deepEqual(plugins["pd-other"], { enabled: false }, `${label} after allProfilesOff`);
      if (form.expectNotice) {
        assert.ok(allOff.effects.includes(`${WROTE} ${form.expectNotice}`), `${label} allProfilesOff notice:\n${allOff.effects.join("\n")}`);
      }

      const restoredNotices = engine.restore();
      assert.ok(!restoredNotices.some((line) => line.includes("not valid JSON")), `${label} restore notices: ${restoredNotices.join("\n")}`);
      assert.deepEqual(fs.readFileSync(config), Buffer.from(original), `${label}: restore returns exact original bytes`);
      assert.equal(loadState(homes.packdeck).files[config], undefined, `${label}: journal cleared`);
      checked++;
    }
  }
  assert.equal(checked, 20);
});

test("takeover discovery, takeover release, and plugins check/apply/undo work and keep leading BOM", (t) => {
  for (const [prefixName, prefix] of [["plain", ""], ["bom", BOM]] as const) {
    const expectBom = prefix === BOM;
    const initial = `${prefix}{"plugins":{"pstack":{"enabled":true,"note":"kept"}}}\n`;
    const root = fs.realpathSync.native(scratchFolder(t, `packdeck-agy-bom-takeover-${prefixName}-`));
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.gemini, { recursive: true });
    const config = path.join(homes.gemini, "config.json");
    fs.writeFileSync(config, initial);

    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const pack = engine.add(PSTACK);
    engine.createProfile("Work");
    engine.addToProfile("Work", pack.id, "blast-radius");
    engine.setSingleSkillSwitch(true);
    engine.on("Work");
    let plugins = assertBomAndJson(config, expectBom, `${prefixName} after takeover on`).plugins as Record<string, unknown>;
    assert.deepEqual(plugins.pstack, { enabled: false });
    assert.deepEqual(plugins["pd-work"], { enabled: true });

    // Turning singleSkillSwitch off triggers releasePlugins for pstack.
    engine.setSingleSkillSwitch(false);
    plugins = assertBomAndJson(config, expectBom, `${prefixName} after releasePlugins`).plugins as Record<string, unknown>;
    assert.deepEqual(plugins.pstack, { enabled: true, note: "kept" });

    const checked = engine.plugins.check({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] });
    assert.equal(checked.ok, true, `${prefixName}: plugins.check ok`);
    const applied = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] }, checked.digest);
    plugins = assertBomAndJson(config, expectBom, `${prefixName} after plugins.apply`).plugins as Record<string, unknown>;
    assert.deepEqual(plugins["pd-work"], { enabled: false });

    engine.plugins.undo(applied.id);
    plugins = assertBomAndJson(config, expectBom, `${prefixName} after plugins.undo`).plugins as Record<string, unknown>;
    assert.deepEqual(plugins["pd-work"], { enabled: true });

    const applied2 = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] });
    const copy = path.join(homes.gemini, "plugins", "pd-work");
    fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });
    // Unrecorded copy is treated as foreign during undo, so safeUndoAgentSettings writes pd-work back to false on the snapshot.
    const undoneForeign = engine.plugins.undo(applied2.id);
    assert.ok(undoneForeign.effects.some((line) => line.includes("is not the one Packdeck installed")), undoneForeign.effects.join("\n"));
    plugins = assertBomAndJson(config, expectBom, `${prefixName} after foreign undo`).plugins as Record<string, unknown>;
    assert.deepEqual(plugins["pd-work"], { enabled: false });

    const { key, custody } = grokCustodyOf(homes.packdeck, copy);
    assert.ok(custody);
    saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [key]: custody } });
    engine.restore();
    assert.deepEqual(fs.readFileSync(config), Buffer.from(initial), `${prefixName}: restore restores exact original`);
  }
});

test("withdrawn-part undo hold and deferred restoreIfUnchanged retry work on BOM-prefixed config.json", (t) => {
  {
    const root = fs.realpathSync.native(scratchFolder(t, "packdeck-agy-bom-withdrawn-"));
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.gemini, { recursive: true });
    const config = path.join(homes.gemini, "config.json");
    const initial = `${BOM}{"theme":"dark"}\n`;
    fs.writeFileSync(config, initial);
    const packDir = path.join(root, "guard-pack");
    fs.mkdirSync(path.join(packDir, ".claude-plugin"), { recursive: true });
    fs.mkdirSync(path.join(packDir, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard-pack", version: "1.0.0" }));
    fs.writeFileSync(path.join(packDir, "hooks", "hooks.json"), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/guard.mjs"' }] }] },
    }));
    fs.writeFileSync(path.join(packDir, "guard.mjs"), "process.exit(0);\n", { mode: 0o755 });

    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const panel = createPanelRequests(engine);
    panel["packdeck.add"]({ source: packDir, folders: [] });
    const [part] = panel["packdeck.hooks.list"]({ sourceKind: "library" });
    panel["packdeck.part.allow"]({ id: part.id, hash: part.approvalHash! });
    panel["packdeck.profile.create"]({ name: "Work" });
    panel["packdeck.profile.add"]({ name: "Work", pack: part.packId! });
    panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
    const copy = path.join(homes.gemini, "plugins", "pd-work");
    fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });
    const { key, custody } = grokCustodyOf(homes.packdeck, copy);
    assert.ok(custody);
    saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [key]: custody } });
    panel["packdeck.part.deny"]({ id: part.id });

    const offSet = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] });
    assertBomAndJson(config, true, "withdrawn after off");
    const undone = engine.plugins.undo(offSet.id);
    assert.ok(undone.effects.some((line) => line.includes("still holds withdrawn parts")), undone.effects.join("\n"));
    const plugins = assertBomAndJson(config, true, "withdrawn after undo").plugins as Record<string, unknown>;
    assert.deepEqual(plugins["pd-work"], { enabled: false });
  }

  for (const edited of [false, true]) {
    const root = fs.realpathSync.native(scratchFolder(t, `packdeck-agy-bom-retry-${edited ? "edited" : "clean"}-`));
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.gemini, { recursive: true });
    const config = path.join(homes.gemini, "config.json");
    const original = `${BOM}{"plugins":{"pd-work":{"enabled":false,"note":"original"}}}\n`;
    fs.writeFileSync(config, original);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const pack = engine.add(MATT);
    engine.createProfile("Work");
    engine.addToProfile("Work", pack.id);
    engine.on("Work");
    const copy = path.join(homes.gemini, "plugins", "pd-work");
    fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });
    const { key, custody } = grokCustodyOf(homes.packdeck, copy);
    assert.ok(custody);
    saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [key]: custody } });

    const read = fs.readFileSync;
    const block = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
      if (args[0] === path.join(copy, "plugin.json")) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      return read(...args);
    });
    engine.restore();
    block.mock.restore();
    assert.equal(loadState(homes.packdeck).files[config]?.entries[0]?.restoreIfUnchanged, true);

    const later = `${BOM}{"plugins":{"pd-work":{"enabled":true,"note":"mine"}}}\n`;
    if (edited) fs.writeFileSync(config, later);
    engine.restore();
    assert.equal(fs.readFileSync(config, "utf8"), edited ? later : original);
    assert.equal(loadState(homes.packdeck).files[config], undefined);
  }
});

test("malformed BOM in Antigravity config.json and BOM before JSON in other settings files are refused, while mark-only Claude settings still switch and restore", (t) => {
  const malformedAgy = [
    `${BOM}${BOM}`,
    `${BOM}${BOM}{}`,
    `${BOM}${BOM}{"plugins":{"pd-work":{"enabled":true}}}`,
    ` ${BOM}{"plugins":{"pd-work":{"enabled":true}}}`,
    `\n${BOM}{"plugins":{"pd-work":{"enabled":true}}}`,
  ];
  for (const [index, bad] of malformedAgy.entries()) {
    const { config, engine } = setupLibrary(t, `malformed-${index}`, bad);
    const before = fs.readFileSync(config);
    assert.throws(() => engine.on("Work"), /config\.json was not written/, JSON.stringify(bad));
    assert.deepEqual(fs.readFileSync(config), before, `config.json untouched for ${JSON.stringify(bad)}`);
    const checked = engine.plugins.check({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
    assert.equal(checked.ok, false, `plugins.check refuses ${JSON.stringify(bad)}`);
    assert.match(checked.refusals.map((r) => r.text).join("\n"), /config\.json was not written/);
    assert.deepEqual(fs.readFileSync(config), before, `config.json untouched after check for ${JSON.stringify(bad)}`);
  }

  for (const [label, blank] of [["bom", BOM], ["nbsp", "\u00A0"]] as const) {
    const { homes, engine } = setupLibrary(t, `claude-blank-${label}`, "{}");
    const claudeSettings = path.join(homes.claude, "settings.json");
    fs.writeFileSync(claudeSettings, blank);
    engine.on("Work");
    assert.equal(JSON.parse(fs.readFileSync(claudeSettings, "utf8")).enabledPlugins["pd-work@packdeck"], true);
    engine.off("Work");
    assert.equal(JSON.parse(fs.readFileSync(claudeSettings, "utf8")).enabledPlugins["pd-work@packdeck"], false);
    engine.restore();
    assert.deepEqual(fs.readFileSync(claudeSettings), Buffer.from(blank), `Claude ${label}-only settings.json restores exact bytes`);
  }

  for (const [agent, blank, tag] of [
    ["claude", "", "empty"],
    ["claude", "  \n", "space"],
    ["claude", BOM, "bom"],
    ["antigravity", "", "empty"],
    ["antigravity", BOM, "bom"],
  ] as const) {
    const { homes, config, engine } = setupLibrary(t, `recreated-blank-${agent}-${tag}`, agent === "antigravity" ? blank : "{}");
    const target = agent === "claude" ? path.join(homes.claude, "settings.json") : config;
    // A sibling file keeps the agent folder from looking like an emptied mountpoint when target is deleted.
    fs.writeFileSync(path.join(path.dirname(target), "keep"), "1");
    if (agent === "claude") fs.writeFileSync(target, blank);
    engine.on("Work");
    // Deleting the file while a profile is on makes the next switch set created while backupFirst's emptyOriginal stays.
    fs.rmSync(target);
    engine.off("Work");
    assert.equal(fs.existsSync(target), true, `${agent} (${tag}): switch recreates deleted settings file`);
    const journal = loadState(homes.packdeck).files[target];
    assert.equal(journal?.created, true, `${agent} (${tag}): recreated file marks journal created`);
    assert.equal(journal?.emptyOriginal, blank, `${agent} (${tag}): journal keeps original blank bytes`);
    engine.restore();
    assert.equal(fs.existsSync(target), true, `${agent} (${tag}): Restore keeps recreated blank file instead of removing it`);
    assert.deepEqual(fs.readFileSync(target), Buffer.from(blank), `${agent} (${tag}): Restore returns exact original blank bytes`);
  }

  {
    const { homes, engine } = setupLibrary(t, "claude-bom", "{}");
    const claudeSettings = path.join(homes.claude, "settings.json");
    const badClaude = `${BOM}{"theme":"dark"}\n`;
    fs.writeFileSync(claudeSettings, badClaude);
    assert.throws(() => engine.on("Work"), /settings\.json was not written/);
    assert.equal(fs.readFileSync(claudeSettings, "utf8"), badClaude);
  }

  {
    const { homes, engine } = setupLibrary(t, "skills-bom", `${BOM}{}\n`);
    const agySkills = path.join(homes.gemini, "skills.json");
    const badSkills = `${BOM}{"exclude":[]}\n`;
    fs.writeFileSync(agySkills, badSkills);
    assert.throws(() => engine.skillSwitch("tdd", false, "matt"), /skills\.json was not written/);
    assert.equal(fs.readFileSync(agySkills, "utf8"), badSkills);
  }
});
