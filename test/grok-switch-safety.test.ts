import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";

const fixture = fileURLToPath(new URL("fixtures/matt/skills/tdd/", import.meta.url));

test("Grok-only existing skills cannot report a successful switch", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-skill-"));
  const homes = defaultHomes(root);
  try {
    const folder = path.join(homes.grok, "skills", "tdd");
    fs.mkdirSync(path.dirname(folder), { recursive: true });
    fs.cpSync(fixture, folder, { recursive: true });
    const before = fs.readFileSync(path.join(folder, "SKILL.md"), "utf8");
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    engine.scan();
    assert.throws(() => engine.skillSwitch("tdd", false, "installed:grok"), /Grok.*unavailable/i);
    assert.deepEqual(engine.status().switches, []);
    assert.equal(fs.readFileSync(path.join(folder, "SKILL.md"), "utf8"), before);
    assert.equal(fs.existsSync(path.join(homes.claude, "settings.json")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a linked agent home cannot bypass Grok settings protection", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-link-"));
  const homes = defaultHomes(root);
  try {
    fs.mkdirSync(homes.grok, { recursive: true });
    const config = path.join(homes.grok, "config.toml");
    const before = "# keep Grok settings\n[cli]\ninstaller = 'internal'\n";
    fs.writeFileSync(config, before);
    fs.symlinkSync(homes.grok, homes.codex, process.platform === "win32" ? "junction" : "dir");
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    engine.createProfile("Daily mix");
    assert.throws(() => engine.on("Daily mix"), /Grok.*settings.*protected/i);
    assert.equal(fs.readFileSync(config, "utf8"), before);
    assert.equal(engine.status().profiles[0].on, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("shared Grok skill names explain how to select the supported copy", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-shared-skill-"));
  const homes = defaultHomes(root);
  try {
    for (const home of [homes.grok, homes.claude]) {
      const folder = path.join(home, "skills", "tdd");
      fs.mkdirSync(path.dirname(folder), { recursive: true });
      fs.cpSync(fixture, folder, { recursive: true });
    }
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    engine.scan();
    assert.throws(() => engine.skillSwitch("tdd", false), /Grok.*unavailable.*--pack/i);
    assert.deepEqual(engine.status().switches, []);
    engine.skillSwitch("tdd", false, "installed:claude");
    assert.equal(engine.status().switches[0].packId, "installed:claude");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
