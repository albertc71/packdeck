import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
function setup(t: import("node:test").TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-panel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = {
    packdeck: path.join(root, "packdeck"), claude: path.join(root, "claude"),
    codex: path.join(root, "codex"), gemini: path.join(root, "gemini"),
    grok: path.join(root, "grok"), skillRoots: [],
  };
  for (const [home, file, fixture] of [
    [homes.claude, "settings.json", "claude-settings.json"],
    [homes.codex, "config.toml", "codex-config.toml"],
    [homes.gemini, "config.json", "gemini-config.json"],
    [homes.gemini, "skills.json", "gemini-skills.json"],
    [homes.grok, "config.toml", "grok-config.toml"],
  ]) {
    fs.mkdirSync(home, { recursive: true });
    fs.copyFileSync(path.join(fixtures, "settings", fixture), path.join(home, file));
  }
  const requests = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }));
  return { requests, homes };
}

test("approved panel plan mixes profiles and reads the chosen skill through the engine", (t) => {
  const { requests } = setup(t);
  requests["packdeck.add"]({ source: path.join(fixtures, "matt"), folders: [] });
  requests["packdeck.add"]({ source: path.join(fixtures, "pstack"), folders: [] });
  requests["packdeck.profile.create"]({ name: "Daily mix" });
  requests["packdeck.profile.add"]({ name: "Daily mix", pack: "matt", skill: "tdd" });
  requests["packdeck.profile.add"]({ name: "Daily mix", pack: "pstack", skill: "blast-radius" });
  assert.deepEqual(requests["packdeck.snapshot"]().profiles[0].members, [
    { packId: "matt", skillName: "tdd" },
    { packId: "pstack", skillName: "blast-radius" },
  ]);
  assert.ok(requests["packdeck.read"]({ pack: "matt", skill: "tdd" }).files.includes("SKILL.md"));
  assert.equal(requests["packdeck.read"]({ pack: "matt", skill: "tdd", file: "SKILL.md" }).text, fs.readFileSync(path.join(fixtures, "matt", "skills", "tdd", "SKILL.md"), "utf8"));
  assert.throws(() => requests["packdeck.profile.add"]({ name: "Daily mix", pack: "pstack", skill: "tdd" }), /already holds a skill named tdd/);
});

test("sidebar whole-pack addition returns a JSON-compatible profile member", (t) => {
  const { requests } = setup(t);
  requests["packdeck.add"]({ source: path.join(fixtures, "pstack"), folders: [] });
  requests["packdeck.profile.create"]({ name: "Daily mix" });
  const result = requests["packdeck.profile.add"]({ name: "Daily mix", pack: "pstack" });
  assert.deepEqual(result.profile.members, [{ packId: "pstack" }]);
  assert.deepEqual(requests["packdeck.snapshot"]().profiles[0].members, [{ packId: "pstack" }]);
});

test("approved plan removes a pack only after removing its profile members", (t) => {
  const { requests } = setup(t);
  requests["packdeck.add"]({ source: path.join(fixtures, "matt"), folders: [] });
  requests["packdeck.profile.create"]({ name: "Daily mix" });
  requests["packdeck.profile.add"]({ name: "Daily mix", pack: "matt", skill: "tdd" });
  assert.throws(() => requests["packdeck.pack.remove"]({ pack: "matt" }), /remove matt from profile Daily mix first/);
  requests["packdeck.profile.remove"]({ name: "Daily mix", pack: "matt", skill: "tdd" });
  requests["packdeck.pack.remove"]({ pack: "matt" });
  assert.deepEqual(requests["packdeck.snapshot"]().packs, []);
  assert.equal(fs.existsSync(path.join(fixtures, "matt", "skills", "tdd", "SKILL.md")), true);
});

test("approved plan restore shows profiles off and releases individual skill switches", (t) => {
  const { requests } = setup(t);
  requests["packdeck.add"]({ source: path.join(fixtures, "matt"), folders: [] });
  requests["packdeck.profile.create"]({ name: "Daily mix" });
  requests["packdeck.profile.add"]({ name: "Daily mix", pack: "matt", skill: "tdd" });
  requests["packdeck.profile.switch"]({ name: "Daily mix", enabled: true });
  requests["packdeck.skill.switch"]({ name: "tdd", enabled: false, pack: "matt" });
  const restored = requests["packdeck.restore"]();
  assert.ok(restored.effects.includes("Codex: start a new session"));
  assert.equal(requests["packdeck.snapshot"]().profiles[0].on, false);
  assert.deepEqual(requests["packdeck.snapshot"]().switches, []);
});

test("approved pack removal refuses a pack with a saved skill switch", (t) => {
  const { requests } = setup(t);
  requests["packdeck.add"]({ source: path.join(fixtures, "matt"), folders: [] });
  requests["packdeck.skill.switch"]({ name: "tdd", enabled: false, pack: "matt" });
  assert.throws(() => requests["packdeck.pack.remove"]({ pack: "matt" }), /restore settings before removing matt/);
  assert.equal(requests["packdeck.snapshot"]().packs[0].id, "matt");
  requests["packdeck.restore"]();
  requests["packdeck.pack.remove"]({ pack: "matt" });
  assert.deepEqual(requests["packdeck.snapshot"]().packs, []);
});

test("approved profile removal releases an installed plugin only after its last profile member", (t) => {
  const { requests, homes } = setup(t);
  requests["packdeck.add"]({ source: path.join(fixtures, "pstack"), folders: [] });
  for (const name of ["First", "Second"]) {
    requests["packdeck.profile.create"]({ name });
    requests["packdeck.profile.add"]({ name, pack: "pstack" });
  }
  requests["packdeck.profile.switch"]({ name: "First", enabled: true });
  requests["packdeck.profile.switch"]({ name: "First", enabled: false });
  const enabled = () => JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).enabledPlugins["pstack@cursor-plugins"];
  assert.equal(enabled(), false);
  requests["packdeck.profile.remove"]({ name: "First", pack: "pstack" });
  assert.equal(enabled(), false);
  requests["packdeck.profile.remove"]({ name: "Second", pack: "pstack" });
  assert.equal(enabled(), true);
  assert.match(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), /\[plugins\."pstack@pstack-claude"\]\r?\nenabled = true/);
});
