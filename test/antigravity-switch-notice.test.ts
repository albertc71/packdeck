// Intent: When Antigravity's config.json holds a plugin entry value agy refuses, switching a profile on or off warns
// that Antigravity ignores the settings Packdeck wrote and names the entry to correct, without altering it or the copy.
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

const IGNORED = "Antigravity ignores the plugin settings Packdeck wrote to config.json.";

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
  const expected = `${IGNORED} Under plugins, correct the invalid value for "team-lint".`;

  const off = engine.off("Work");
  assert.ok(off.effects.includes(expected), off.effects.join("\n"));
  assert.deepEqual(readPlugins(), { "pd-work": { enabled: false }, "team-lint": false });
  assert.deepEqual(grokCustodyOf(homes.packdeck, copy).custody, custody);

  const repeatedOff = engine.off("Work");
  assert.ok(repeatedOff.effects.includes(expected), repeatedOff.effects.join("\n"));

  const on = engine.on("Work");
  assert.ok(on.effects.includes(expected), on.effects.join("\n"));
  assert.deepEqual(readPlugins(), { "pd-work": { enabled: true }, "team-lint": false });
  assert.deepEqual(grokCustodyOf(homes.packdeck, copy).custody, custody);

  setPlugins({ ...readPlugins(), "team-lint": { enabled: false } });
  const fixed = engine.off("Work");
  assert.ok(!fixed.effects.some((line) => line.includes(IGNORED)), fixed.effects.join("\n"));
  assert.deepEqual(readPlugins(), { "pd-work": { enabled: false }, "team-lint": { enabled: false } });
});

test("useProfile and allProfilesOff emit the warning with the refused entry name", (t) => {
  const { engine, readPlugins } = setup(t, { "team-lint": "off" });
  const expected = `${IGNORED} Under plugins, correct the invalid value for "team-lint".`;

  engine.createProfile("Other");
  const used = engine.useProfile("Other");
  assert.ok(used.report.effects.includes(expected), used.report.effects.join("\n"));
  assert.deepEqual(readPlugins(), { "pd-work": { enabled: false }, "pd-other": { enabled: true }, "team-lint": "off" });

  const allOff = engine.allProfilesOff();
  assert.ok(allOff.effects.includes(expected), allOff.effects.join("\n"));
  assert.deepEqual(readPlugins(), { "pd-work": { enabled: false }, "pd-other": { enabled: false }, "team-lint": "off" });
});

test("multiple refused entries list up to three escaped names and count the rest", (t) => {
  const { engine, setPlugins, readPlugins } = setup(t, { "team-a": false, "team-b": { enabled: "no" } });
  const two = engine.off("Work");
  assert.ok(
    two.effects.includes(`${IGNORED} Under plugins, correct the invalid values for "team-a" and "team-b".`),
    two.effects.join("\n"),
  );

  const long = "x".repeat(120);
  setPlugins({ "pd-work": readPlugins()["pd-work"], "team-a": false, 'b"c\nd': 0, [long]: [], "team-e": null });
  const four = engine.on("Work");
  const expected = `${IGNORED} Under plugins, correct the invalid values for "team-a", ${JSON.stringify('b"c\nd')}, ${JSON.stringify(`${"x".repeat(100)}…`)}, and 1 more.`;
  assert.ok(four.effects.includes(expected), four.effects.join("\n"));
});

test("fixing the only refused entry during the switch, leaving a foreign copy untouched, or switching a skill emits no warning", (t) => {
  const own = setup(t, { "pd-work": false });
  const cleared = own.engine.off("Work");
  assert.ok(!cleared.effects.some((line) => line.includes(IGNORED)), cleared.effects.join("\n"));
  assert.deepEqual(own.readPlugins(), { "pd-work": { enabled: false } });

  own.setPlugins({ "pd-work": { enabled: false }, "team-lint": false });
  const skill = own.engine.skillSwitch("tdd", false);
  assert.ok(!skill.effects.some((line) => line.includes(IGNORED)), skill.effects.join("\n"));
  assert.deepEqual(own.readPlugins(), { "pd-work": { enabled: false }, "team-lint": false });

  const foreign = setup(t, { "team-lint": false }, false);
  const untouched = foreign.engine.off("Work");
  assert.ok(untouched.effects.some((line) => line.includes("is not the one Packdeck installed")), untouched.effects.join("\n"));
  assert.ok(!untouched.effects.some((line) => line.includes(IGNORED)), untouched.effects.join("\n"));
  assert.deepEqual(foreign.readPlugins(), { "pd-work": { enabled: true }, "team-lint": false });
});
