import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";

const fixture = fileURLToPath(new URL("fixtures/matt/skills/tdd/", import.meta.url));

test("a Grok-only skill is switched off in Grok's config.toml without moving its folder", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-skill-"));
  const homes = defaultHomes(root);
  try {
    const folder = path.join(homes.grok, "skills", "tdd");
    fs.mkdirSync(path.dirname(folder), { recursive: true });
    fs.cpSync(fixture, folder, { recursive: true });
    const before = fs.readFileSync(path.join(folder, "SKILL.md"), "utf8");
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    engine.scan();
    engine.skillSwitch("tdd", false, "installed:grok");
    assert.equal(fs.readFileSync(path.join(folder, "SKILL.md"), "utf8"), before);
    assert.equal(fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8"), '[skills]\ndisabled = ["tdd"]\n');
    engine.restore();
    assert.equal(fs.existsSync(path.join(homes.grok, "config.toml")), false);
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

test("a skill name shared by Grok's and Claude's folders is switched in both settings, moving no folder", () => {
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
    engine.skillSwitch("tdd", false, "installed:claude", { harness: "claude" });
    engine.skillSwitch("tdd", false, "installed:grok", { harness: "grok" });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides, { tdd: "off" });
    assert.match(fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8"), /disabled = \["tdd"\]/);
    assert.ok(fs.existsSync(path.join(homes.grok, "skills", "tdd", "SKILL.md")));
    assert.ok(fs.existsSync(path.join(homes.claude, "skills", "tdd", "SKILL.md")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
