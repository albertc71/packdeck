import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import type { Homes } from "../src/types.ts";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

for (const [operation, blockedAgent] of [["setting", "codex"], ["setting", "gemini"], ["restore", "codex"], ["restore", "grok"]] as const) test(`a failed ${blockedAgent} write during ${operation} leaves every agent consistent with the saved control`, { skip: process.platform !== "win32" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-settings-"));
  const homes: Homes = {
    packdeck: path.join(root, ".packdeck"),
    claude: path.join(root, ".claude"),
    codex: path.join(root, ".codex"),
    gemini: path.join(root, ".gemini"),
    grok: path.join(root, ".grok"),
    skillRoots: [],
  };
  const files = [
    [homes.claude, "settings.json", "claude-settings.json"],
    [homes.codex, "config.toml", "codex-config.toml"],
    [homes.gemini, "config.json", "gemini-config.json"],
    [homes.gemini, "skills.json", "gemini-skills.json"],
    [homes.grok, "config.toml", "grok-config.toml"],
  ];
  try {
    for (const [dir, name, fixture] of files) {
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(path.join(fixtures, "settings", fixture), path.join(dir, name));
    }
    const gemini = path.join(homes.gemini, "config.json");
    const geminiSettings = JSON.parse(fs.readFileSync(gemini, "utf8"));
    geminiSettings.plugins.pstack = { enabled: true };
    fs.writeFileSync(gemini, JSON.stringify(geminiSettings, null, 2) + "\n");
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    engine.add(path.join(fixtures, "pstack"));
    engine.createProfile("Daily mix");
    engine.addToProfile("Daily mix", "pstack", "blast-radius");
    engine.on("Daily mix");
    const journal = path.join(homes.packdeck, "state.json");
    const beforeJournal = fs.readFileSync(journal, "utf8");
    const before = files.map(([dir, name]) => fs.readFileSync(path.join(dir, name), "utf8"));
    const blocked = path.join(homes[blockedAgent], blockedAgent === "gemini" ? "config.json" : "config.toml");
    fs.chmodSync(blocked, 0o444);
    try {
      assert.throws(() => operation === "setting" ? engine.setSingleSkillSwitch(true) : engine.restore(), /EPERM/);
    } finally {
      fs.chmodSync(blocked, 0o644);
    }
    assert.equal(engine.status().singleSkillSwitch, "off");
    assert.equal(engine.status().profiles[0].on, true);
    assert.equal(fs.readFileSync(journal, "utf8"), beforeJournal);
    assert.deepEqual(files.map(([dir, name]) => fs.readFileSync(path.join(dir, name), "utf8")), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
