import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";

const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));
const original = "# keep this Grok comment\r\n[plugins]\r\npaths = ['/user/skills'] # keep this path\r\n";

test("captain's protection choice leaves Grok settings untouched during profile and skill switches", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-protected-"));
  const homes = defaultHomes(root);
  const config = path.join(homes.grok, "config.toml");
  try {
    fs.mkdirSync(homes.grok, { recursive: true });
    fs.writeFileSync(config, original);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const pack = engine.add(matt);
    const skill = pack.skills[0].name;
    engine.createProfile("Daily mix");
    engine.addToProfile("Daily mix", pack.id, skill);
    const report = engine.on("Daily mix");
    assert.match(report.effects.join("\n"), /Grok.*unavailable/i);
    assert.equal(fs.readFileSync(config, "utf8"), original);
    engine.off("Daily mix");
    engine.skillSwitch(skill, false, pack.id);
    engine.setSingleSkillSwitch(true);
    engine.restore();
    assert.equal(fs.readFileSync(config, "utf8"), original);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("captain's protection choice rejects another agent sharing Grok's settings file", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-shared-config-"));
  const homes = defaultHomes(root);
  homes.codex = homes.grok;
  const config = path.join(homes.grok, "config.toml");
  try {
    fs.mkdirSync(homes.grok, { recursive: true });
    fs.writeFileSync(config, original);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    engine.createProfile("Daily mix");
    assert.throws(() => engine.on("Daily mix"), /Grok.*settings.*protected/i);
    assert.equal(fs.readFileSync(config, "utf8"), original);
    assert.equal(engine.status().profiles[0].on, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
