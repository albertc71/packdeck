import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import type { Homes } from "../src/types.ts";
import { scratchFolder } from "./scratch-folder.ts";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function fixture(t: TestContext, beforeWrite: (file: string, homes: Homes) => void) {
  const root = scratchFolder(t, "packdeck-rollback-");
  const homes: Homes = {
    packdeck: path.join(root, ".packdeck"), claude: path.join(root, ".claude"),
    codex: path.join(root, ".codex"), gemini: path.join(root, ".gemini"),
    grok: path.join(root, ".grok"), skillRoots: [],
  };
  for (const [dir, name, source] of [
    [homes.claude, "settings.json", "claude-settings.json"],
    [homes.codex, "config.toml", "codex-config.toml"],
    [homes.gemini, "config.json", "gemini-config.json"],
    [homes.gemini, "skills.json", "gemini-skills.json"],
    [homes.grok, "config.toml", "grok-config.toml"],
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(fixtures, "settings", source), path.join(dir, name));
  }
  let armed = false;
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false, beforeWrite: (file) => { if (armed) beforeWrite(file, homes); } });
  engine.add(path.join(fixtures, "pstack"));
  engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily mix");
  engine.addToProfile("Daily mix", "pstack", "blast-radius");
  engine.on("Daily mix");
  return { homes, engine, arm: () => { armed = true; } };
}

test("a rollback conflict reports both failures and preserves an outside edit", (t) => {
  const f = fixture(t, (file, homes) => {
    if (file !== path.join(homes.codex, "config.toml")) return;
    fs.appendFileSync(path.join(homes.claude, "settings.json"), "\n");
    fs.appendFileSync(file, "\n# external edit\n");
  });
  f.arm();
  assert.throws(() => f.engine.setSingleSkillSwitch(true), (error: Error) => {
    assert.match(error.message, /config\.toml changed while Packdeck was reading/);
    assert.match(error.message, /settings\.json changed before rollback/);
    return true;
  });
  assert.ok(fs.readFileSync(path.join(f.homes.claude, "settings.json"), "utf8").endsWith("\n\n"));
});

test("a failed profile member change restores the generated plugin", (t) => {
  const f = fixture(t, (file, homes) => {
    if (file === path.join(homes.codex, "config.toml")) fs.appendFileSync(file, "\n# external edit\n");
  });
  const skills = path.join(f.homes.packdeck, "generated", "marketplace", "plugins", "pd-daily-mix", "skills");
  const before = fs.readdirSync(skills).sort();
  f.arm();
  assert.throws(() => f.engine.addToProfile("Daily mix", "matt", "grill-with-docs"), /config\.toml changed while Packdeck was reading/);
  assert.deepEqual(fs.readdirSync(skills).sort(), before);
  assert.equal(f.engine.status().profiles[0].members.length, 1);
});
