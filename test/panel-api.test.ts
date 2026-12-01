import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelApi } from "../src/panel-api.ts";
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
  return createPanelApi(openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }));
}

test("approved panel plan mixes profiles and reads the chosen skill through the engine", (t) => {
  const api = setup(t);
  const requests = createPanelRequests(api);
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
  assert.throws(() => api.addToProfile("Daily mix", "pstack", "tdd"), /already holds a skill named tdd/);
});

test("approved plan removes a pack only after removing its profile members", (t) => {
  const api = setup(t);
  api.add(path.join(fixtures, "matt"));
  api.createProfile("Daily mix");
  api.addToProfile("Daily mix", "matt", "tdd");
  assert.throws(() => api.removePack("matt"), /remove matt from profile Daily mix first/);
  api.removeFromProfile("Daily mix", "matt", "tdd");
  api.removePack("matt");
  assert.deepEqual(api.snapshot().packs, []);
  assert.equal(fs.existsSync(path.join(fixtures, "matt", "skills", "tdd", "SKILL.md")), true);
});

test("approved plan restore shows profiles off and releases individual skill switches", (t) => {
  const api = setup(t);
  api.add(path.join(fixtures, "matt"));
  api.createProfile("Daily mix");
  api.addToProfile("Daily mix", "matt", "tdd");
  api.profileSwitch("Daily mix", true);
  api.skillSwitch("tdd", false, "matt");
  const restored = api.restore();
  assert.ok(restored.effects.includes("Codex: start a new session"));
  assert.equal(api.snapshot().profiles[0].on, false);
  assert.deepEqual(api.snapshot().switches, []);
});
