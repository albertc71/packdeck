// Intent: When Antigravity's config.json holds a plugin entry value agy refuses or a repeated key, switching a profile on
// or off warns that Antigravity ignores the settings Packdeck wrote and names the entry or key to correct, without
// altering it or the copy.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { grokCustodyOf } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { loadState, saveState } from "../src/store.ts";
import { scratchFolder } from "./scratch-folder.ts";

const WROTE = "Antigravity ignores the plugin settings Packdeck wrote to config.json.";
const NEUTRAL = "Antigravity ignores the plugin settings in config.json.";

function setup(t: TestContext, extraPlugins: Record<string, unknown>, ownCopy = true) {
  const root = fs.realpathSync.native(scratchFolder(t, "packdeck-agy-switch-notice-"));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.gemini, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(fileURLToPath(new URL("fixtures/matt/", import.meta.url)));
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });
  const { key, custody } = grokCustodyOf(homes.packdeck, copy);
  assert.ok(custody);
  if (ownCopy) saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [key]: custody } });
  const config = path.join(homes.gemini, "config.json");
  const setPlugins = (plugins: Record<string, unknown>) => fs.writeFileSync(config, JSON.stringify({ plugins }));
  const readPlugins = () => (JSON.parse(fs.readFileSync(config, "utf8")) as { plugins: Record<string, unknown> }).plugins;
  setPlugins({ ...readPlugins(), ...extraPlugins });
  return { homes, engine, copy, custody, config, setPlugins, readPlugins };
}

test("switching a profile off, on, and off again warns and names the invalid entry without altering it or the copy", (t) => {
  const { homes, engine, copy, custody, setPlugins, readPlugins } = setup(t, { "team-lint": false });
  const wroteNotice = `${WROTE} Under plugins, correct the invalid value for "team-lint".`;
  const neutralNotice = `${NEUTRAL} Under plugins, correct the invalid value for "team-lint".`;

  const off = engine.off("Work");
  assert.ok(off.effects.includes(wroteNotice), off.effects.join("\n"));
  assert.deepEqual(readPlugins(), { "pd-work": { enabled: false }, "team-lint": false });
  assert.deepEqual(grokCustodyOf(homes.packdeck, copy).custody, custody);

  const repeatedOff = engine.off("Work");
  assert.ok(repeatedOff.effects.includes(neutralNotice), repeatedOff.effects.join("\n"));

  const on = engine.on("Work");
  assert.ok(on.effects.includes(wroteNotice), on.effects.join("\n"));
  assert.deepEqual(readPlugins(), { "pd-work": { enabled: true }, "team-lint": false });
  assert.deepEqual(grokCustodyOf(homes.packdeck, copy).custody, custody);

  setPlugins({ ...readPlugins(), "team-lint": { enabled: false } });
  const fixed = engine.off("Work");
  assert.ok(!fixed.effects.some((line) => line.startsWith("Antigravity ignores")), fixed.effects.join("\n"));
  assert.deepEqual(readPlugins(), { "pd-work": { enabled: false }, "team-lint": { enabled: false } });
});

test("useProfile and allProfilesOff emit the warning with the refused entry name", (t) => {
  const { engine, readPlugins } = setup(t, { "team-lint": "off" });
  const wroteNotice = `${WROTE} Under plugins, correct the invalid value for "team-lint".`;
  const neutralNotice = `${NEUTRAL} Under plugins, correct the invalid value for "team-lint".`;

  engine.createProfile("Other");
  const used = engine.useProfile("Other");
  assert.ok(used.report.effects.includes(wroteNotice), used.report.effects.join("\n"));
  assert.deepEqual(readPlugins(), { "pd-work": { enabled: false }, "pd-other": { enabled: true }, "team-lint": "off" });

  const allOff = engine.allProfilesOff();
  assert.ok(allOff.effects.includes(wroteNotice), allOff.effects.join("\n"));
  assert.deepEqual(readPlugins(), { "pd-work": { enabled: false }, "pd-other": { enabled: false }, "team-lint": "off" });

  const repeatedAllOff = engine.allProfilesOff();
  assert.ok(repeatedAllOff.effects.includes(neutralNotice), repeatedAllOff.effects.join("\n"));
});

test("multiple refused entries escape zero-width, direction, C1 control, quote, newline, and long names", (t) => {
  const { engine, setPlugins, readPlugins } = setup(t, { "team-a": false, "team-b": { enabled: "no" } });
  const two = engine.off("Work");
  assert.ok(
    two.effects.includes(`${WROTE} Under plugins, correct the invalid values for "team-a" and "team-b".`),
    two.effects.join("\n"),
  );

  setPlugins({
    "pd-work": readPlugins()["pd-work"],
    "team\u200b-lint": false,
    "dir\u202ename": "off",
    "c1\u009bctrl": 0,
  });
  const invisible = engine.on("Work");
  assert.ok(
    invisible.effects.includes(`${WROTE} Under plugins, correct the invalid values for "team\\u{200b}-lint", "dir\\u{202e}name", and "c1\\u{9b}ctrl".`),
    invisible.effects.join("\n"),
  );

  const long = "x".repeat(120);
  setPlugins({ "pd-work": readPlugins()["pd-work"], "team-a": false, 'b"c\nd': 0, [long]: [], "team-e": null });
  const four = engine.off("Work");
  const expected = `${WROTE} Under plugins, correct the invalid values for "team-a", ${JSON.stringify('b"c\nd')}, ${JSON.stringify(`${"x".repeat(100)}…`)}, and 1 more.`;
  assert.ok(four.effects.includes(expected), four.effects.join("\n"));
});

test("a repeated key that makes Antigravity ignore plugin settings is named on every switch until one copy is left", (t) => {
  const { engine, config } = setup(t, {});
  const lint = '"team-lint":{"enabled":true}';
  const work = '"pd-work":{"enabled":true}';
  const one = (key: string) => `Keep only one copy of the repeated key ${key}.`;
  const cases: Array<[text: string, fixes: string]> = [
    [`{"plugins":{${work},${lint},${lint}}}`, one('"team-lint"')],
    [`{"plugins":{${work},${lint},"\\u0074eam-lint":{"enabled":false}}}`, one('"team-lint"')],
    [`{"plugins":{${work},${work}}}`, one('"pd-work"')],
    [`{"plugins":{${work},"team-lint":{"enabled":true,"enabled":false}}}`, one('"enabled" in "team-lint"')],
    [`{"plugins":{${work}},"plugins":{${lint}}}`, one('"plugins"')],
    [`{"userSettings":{},"userSettings":{},"plugins":{${work}}}`, one('"userSettings"')],
    [`{"userSettings":{"permissionPreset":"ask","permissionPreset":"ask"},"plugins":{${work}}}`, one('"userSettings.permissionPreset"')],
    [`{"plugins":{${work},"team-lint":false},"plugins":{${lint}}}`, `Under plugins, correct the invalid value for "team-lint". ${one('"plugins"')}`],
    [`{"plugins":{${work},"team-a":false,${lint},${lint}}}`, `Under plugins, correct the invalid value for "team-a". ${one('"team-lint"')}`],
    [`{"plugins":{${work},${lint},${lint},"team\u200b-lint":{},"team\u200b-lint":{},"c":{"enabled":true,"enabled":true},"d":{},"d":{}},"plugins":{}}`,
      'Keep only one copy of each repeated key: "plugins", "team-lint", "team\\u{200b}-lint", and 2 more.'],
  ];
  for (const [text, fixes] of cases) {
    fs.writeFileSync(config, text);
    const off = engine.off("Work");
    assert.ok(off.effects.includes(`${WROTE} ${fixes}`), `${text}\n${off.effects.join("\n")}`);
    assert.equal(fs.readFileSync(config, "utf8"), text.replace(work, '"pd-work":{"enabled":false}'));
    const repeatedOff = engine.off("Work");
    assert.ok(repeatedOff.effects.includes(`${NEUTRAL} ${fixes}`), `${text}\n${repeatedOff.effects.join("\n")}`);
    const on = engine.on("Work");
    assert.ok(on.effects.includes(`${WROTE} ${fixes}`), `${text}\n${on.effects.join("\n")}`);
    assert.equal(fs.readFileSync(config, "utf8"), text);
  }

  for (const text of [
    `{"plugins":{${work},${lint}}}`,
    `{"note":1,"note":2,"plugins":{${work},"team-lint":{"enabled":true,"note":1,"note":2}}}`,
    `{"userSettings":{"note":1,"note":2},"plugins":{${work}}}`,
  ]) {
    fs.writeFileSync(config, text);
    for (const report of [engine.off("Work"), engine.on("Work")]) {
      assert.ok(!report.effects.some((line) => line.startsWith("Antigravity ignores")), `${text}\n${report.effects.join("\n")}`);
    }
  }
});

test("fixing the only refused entry during the switch, foreign copies, and unchanged reconciliations emit no warning", (t) => {
  const own = setup(t, { "pd-work": false });
  const cleared = own.engine.off("Work");
  assert.ok(!cleared.effects.some((line) => line.startsWith("Antigravity ignores")), cleared.effects.join("\n"));
  assert.deepEqual(own.readPlugins(), { "pd-work": { enabled: false } });

  fs.writeFileSync(own.config, '{"plugins":{"pd-work":{"enabled":false},"team-lint":{},"team-lint":{}}}');
  const beside = own.engine.skillSwitch("tdd", true);
  assert.ok(!beside.effects.some((line) => line.startsWith("Antigravity ignores")), beside.effects.join("\n"));

  own.setPlugins({ "pd-work": { enabled: false }, "team-lint": false });
  const skill = own.engine.skillSwitch("tdd", false);
  assert.ok(!skill.effects.some((line) => line.startsWith("Antigravity ignores")), skill.effects.join("\n"));
  assert.deepEqual(own.readPlugins(), { "pd-work": { enabled: false }, "team-lint": false });

  const foreign = setup(t, { "team-lint": false }, false);
  const untouched = foreign.engine.off("Work");
  assert.ok(untouched.effects.some((line) => line.includes("is not the one Packdeck installed")), untouched.effects.join("\n"));
  assert.ok(!untouched.effects.some((line) => line.startsWith("Antigravity ignores")), untouched.effects.join("\n"));
  assert.deepEqual(foreign.readPlugins(), { "pd-work": { enabled: true }, "team-lint": false });

  // Creating an off profile over an existing matching entry and running unrelated unchanged reconciliations leaves
  // config.json untouched and must not claim Packdeck wrote it.
  const root = fs.realpathSync.native(scratchFolder(t, "packdeck-agy-reconcile-"));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.gemini, { recursive: true });
  const config = path.join(homes.gemini, "config.json");
  const initial = JSON.stringify({ plugins: { "pd-work": { enabled: false }, "team-lint": false } });
  fs.writeFileSync(config, initial);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.createProfile("Work");
  const grokDedupe = engine.setGrokDedupeMode("disable-compat");
  assert.ok(!grokDedupe.effects.some((line) => line.startsWith("Antigravity ignores")), grokDedupe.effects.join("\n"));
  assert.equal(fs.readFileSync(config, "utf8"), initial);
  const deduped = engine.dedupe({ fix: true });
  assert.ok(!deduped.applied?.effects.some((line) => line.startsWith("Antigravity ignores")), deduped.applied?.effects.join("\n"));
  assert.equal(fs.readFileSync(config, "utf8"), initial);
  const single = engine.setSingleSkillSwitch(true);
  assert.ok(!single.effects.some((line) => line.startsWith("Antigravity ignores")), single.effects.join("\n"));
  assert.equal(fs.readFileSync(config, "utf8"), initial);
  const repeated = engine.off("Work");
  assert.ok(repeated.effects.includes(`${NEUTRAL} Under plugins, correct the invalid value for "team-lint".`), repeated.effects.join("\n"));
  assert.equal(fs.readFileSync(config, "utf8"), initial);
});
