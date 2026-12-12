import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { loadState, loadSwitches } from "../src/store.ts";
import { assignmentValue, skillsConfigValue } from "../src/toml-edit.ts";

test("Windows Codex restore keeps the user's existing quoted skill entry", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-skill-restore-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = { ...defaultHomes(root), packdeck: path.join(root, "Reader's Packdeck") };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(fileURLToPath(new URL("fixtures/pstack/", import.meta.url)));
  const skill = pack.skills.find((item) => item.name === "tdd");
  assert.ok(skill);
  const skillConfig = `[[skills.config]]\r\npath = ${JSON.stringify(path.join(skill.directory, "SKILL.md"))}\r\n`;
  const fixture = fs.readFileSync(new URL("fixtures/settings/codex-config.toml", import.meta.url), "utf8");
  const before = `${fixture.replace(/\r?\n/g, "\r\n")}\r\n${skillConfig}enabled = true\r\n\r\n`;
  const config = path.join(homes.codex, "config.toml");
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.writeFileSync(config, before);

  engine.skillSwitch("tdd", false, pack.id);
  assert.ok(fs.readFileSync(config, "utf8").includes(`${skillConfig}enabled = false\r\n`));
  engine.restore();
  assert.equal(fs.readFileSync(config, "utf8"), before);
});

test("an unverified Codex skill entry does not block profile reconciliation or unrelated Restore entries", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-skill-restore-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(fileURLToPath(new URL("fixtures/pstack/", import.meta.url)));
  const skillMd = path.join(pack.skills.find((skill) => skill.name === "tdd")!.directory, "SKILL.md");
  const config = path.join(homes.codex, "config.toml");
  const entry = (file: string, enabled: boolean) => `[[skills.config]]\npath = ${JSON.stringify(file)}\nenabled = ${enabled}\n`;
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, entry(skillMd, true));
  engine.createProfile("Review tools");
  engine.addToProfile("Review tools", pack.id);
  engine.skillSwitch("tdd", false, pack.id);
  const ambiguous = entry(skillMd, false) + entry(`${path.dirname(skillMd)}${path.sep}.${path.sep}SKILL.md`, true);
  fs.writeFileSync(config, fs.readFileSync(config, "utf8").replace(entry(skillMd, false), ambiguous));
  assert.ok(fs.readFileSync(config, "utf8").includes(ambiguous));
  const skillEntry = () => Object.values(loadState(homes.packdeck).files).flatMap((journal) => journal.entries).find((change) => change.pointer === `skill:${skillMd}`);
  const recorded = skillEntry();
  assert.equal(recorded?.before, "true");
  const report = engine.on("Review tools");
  assert.ok(report.effects.some((text) => text.includes("did not change the Codex setting") && text.includes(skillMd)));
  assert.equal(assignmentValue(fs.readFileSync(config, "utf8"), '[plugins."pd-review-tools@packdeck"]', "enabled"), "true");
  assert.ok(fs.readFileSync(config, "utf8").includes(ambiguous));
  assert.ok(engine.restore().some((text) => text.includes("did not change the Codex setting") && text.includes(skillMd)));
  const restored = fs.readFileSync(config, "utf8");
  assert.ok(restored.includes(ambiguous));
  assert.doesNotMatch(restored, /pd-review-tools@packdeck/);
  assert.deepEqual(skillEntry(), recorded);
  fs.writeFileSync(config, restored.replace(ambiguous, entry(skillMd, false)));
  engine.restore();
  assert.equal(skillsConfigValue(fs.readFileSync(config, "utf8"), skillMd), "true");
  assert.equal(skillEntry(), undefined);
});

test("explicit library switches refuse an unverified Codex target without saving a different switch state", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-skill-restore-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(fileURLToPath(new URL("fixtures/pstack/", import.meta.url)));
  const directory = pack.skills.find((skill) => skill.name === "tdd")!.directory;
  const config = path.join(homes.codex, "config.toml");
  const entry = (file: string, enabled: boolean) => `[[skills.config]]\npath = ${JSON.stringify(file)}\nenabled = ${enabled}\n`;
  const exact = path.join(directory, "SKILL.md");
  const alternate = `${directory}${path.sep}.${path.sep}SKILL.md`;
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, entry(exact, true));
  engine.skillSwitch("tdd", false, pack.id);
  const ambiguous = fs.readFileSync(config, "utf8") + "\n" + entry(alternate, true);
  fs.writeFileSync(config, ambiguous);
  const baseline = loadSwitches(homes.packdeck);
  assert.ok(baseline.some((item) => item.packId === pack.id && item.name === "tdd" && !item.enabled));
  for (const move of [() => engine.skillSwitch("tdd", true, pack.id), () => engine.packSwitch(pack.id, true), () => engine.allPacksOff()]) {
    assert.throws(move, /more than one Codex setting names this skill file/);
    assert.deepEqual(loadSwitches(homes.packdeck), baseline);
    assert.equal(fs.readFileSync(config, "utf8"), ambiguous);
  }
});
