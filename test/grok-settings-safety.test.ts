import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { agentName } from "../src/harness-registry.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";

const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));
const original = "# keep this Grok comment\r\n[plugins]\r\npaths = ['/user/skills'] # keep this path\r\n";

test("Grok settings are edited in place, keeping the person's layout and CRLF, and restore returns every byte", () => {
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
    // The desktop panel reads this line by its agent name and prefix (report in desktop/src/panel/model.ts).
    assert.match(report.effects.join("\n"), new RegExp(`^${agentName("grok")}: start a new session`, "m"));
    assert.equal(fs.readFileSync(config, "utf8"), original.replace("[plugins]\r\n", '[plugins]\r\nenabled = ["pd-daily-mix"]\r\n'));
    engine.off("Daily mix");
    engine.skillSwitch(skill, false, pack.id);
    engine.setSingleSkillSwitch(true);
    engine.restore();
    assert.equal(fs.readFileSync(config, "utf8"), original);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Grok settings protection rejects another agent sharing its settings file", () => {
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

test("Grok settings protection refuses hard-linked agent settings on apply and restore", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-hardlink-"));
  const homes = defaultHomes(root);
  try {
    fs.mkdirSync(homes.codex, { recursive: true });
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    engine.createProfile("Daily mix");
    engine.on("Daily mix");
    const codex = path.join(homes.codex, "config.toml");
    const grok = path.join(homes.grok, "config.toml");
    fs.mkdirSync(homes.grok, { recursive: true });
    fs.linkSync(codex, grok);
    const before = fs.readFileSync(grok, "utf8");
    assert.throws(() => engine.off("Daily mix"), /Grok.*settings.*protected/i);
    assert.equal(fs.readFileSync(grok, "utf8"), before);
    assert.throws(() => engine.restore(), /Grok.*settings.*protected/i);
    assert.equal(fs.readFileSync(grok, "utf8"), before);
    assert.equal(engine.status().profiles[0].on, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Grok settings protection rejects an unresolved settings-directory link", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-grok-dangling-"));
  const homes = defaultHomes(root);
  try {
    const codexSkills = path.join(root, "codex-skills");
    fs.mkdirSync(codexSkills, { recursive: true });
    homes.skillRoots.find((item) => item.id === "codex")!.path = codexSkills;
    fs.symlinkSync(homes.grok, homes.codex, process.platform === "win32" ? "junction" : "dir");
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    engine.createProfile("Daily mix");
    assert.throws(() => engine.on("Daily mix"), /Grok.*settings.*protected/i);
    assert.equal(fs.existsSync(path.join(homes.grok, "config.toml")), false);
    assert.equal(engine.status().profiles[0].on, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
