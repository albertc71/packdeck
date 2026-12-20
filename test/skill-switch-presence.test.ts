import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { HARNESSES, reloadLine } from "../src/harness-registry.ts";
import { defaultHomes } from "../src/paths.ts";

// Intent (skill switches and absent agents): a skill's switches and reload steps cover only agents whose folder Packdeck
// found, so a switch never creates a missing agent's settings. The bounded check in
// skill-switch-presence-formal.test.ts owns the rule for skills already on the computer; these cover a library skill, a
// folder moved for an agent that has since gone, and what counts as found: a file in an agent's place does not, and an
// Agent whose only skill folder is shared does.

const packFixture = fileURLToPath(new URL("fixtures/pstack", import.meta.url));
const skillFixture = fileURLToPath(new URL("fixtures/matt/skills/tdd/", import.meta.url));
const claudeReload = reloadLine(HARNESSES.find((spec) => spec.id === "claude")!);

// A computer with Claude Code alone: its settings file and nothing of any other agent.
function claudeOnly(t: import("node:test").TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-presence-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.writeFileSync(path.join(homes.claude, "settings.json"), "{}\n");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  return { homes, engine };
}

test("a library skill switched off where only Claude Code is found writes Claude Code's settings alone", (t) => {
  const { homes, engine } = claudeOnly(t);
  const pack = engine.add(packFixture);
  const report = engine.skillSwitch("tdd", false, pack.id);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides, { tdd: "off" });
  for (const missing of [homes.codex, homes.gemini, homes.grok]) assert.equal(fs.existsSync(missing), false, `${missing} is not created`);
  assert.deepEqual(report.effects, [claudeReload]);
});

test("a folder moved for an agent that is no longer found switches back on through the command line and the panel", (t) => {
  const { homes, engine } = claudeOnly(t);
  const folder = path.join(homes.skillRoots.find((root) => root.id === "agents")!.path, "tdd");
  fs.cpSync(skillFixture, folder, { recursive: true });
  const moveForKimi = () => {
    fs.mkdirSync(homes.kimi!, { recursive: true });
    engine.skillSwitch("tdd", false, "installed:agents", { harness: "kimi" });
    fs.rmSync(homes.kimi!, { recursive: true });
    assert.equal(fs.existsSync(folder), false, "the folder was moved for Kimi Code CLI");
  };
  const listed = () => engine.installed().find((item) => item.packId === "installed:agents" && item.relativePath === "tdd")!;

  // No agent found here reads the shared folder, so switching it off would move it for nobody.
  assert.deepEqual(listed().states, []);
  assert.throws(() => engine.skillSwitch("tdd", false, "installed:agents"), /no agent Packdeck found on this computer reads tdd/);
  assert.ok(fs.existsSync(folder));

  moveForKimi();
  assert.equal(listed().quarantined, true);
  assert.deepEqual(engine.installed({ status: "off" }).map((item) => item.name), ["tdd"], "the moved folder is listed as off");
  engine.skillSwitch("tdd", true, "installed:agents");
  assert.ok(fs.existsSync(path.join(folder, "SKILL.md")), "the command line put the folder back");

  moveForKimi();
  engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "tdd", enabled: true });
  assert.ok(fs.existsSync(path.join(folder, "SKILL.md")), "the panel's switch put the folder back");
  assert.equal(listed().quarantined, false);
});

test("a file where Kimi Code CLI's folder belongs does not make it found, so a Claude Code folder is not moved for it", (t) => {
  const { homes, engine } = claudeOnly(t);
  const folder = path.join(homes.skillRoots.find((root) => root.id === "claude")!.path, "tdd");
  fs.cpSync(skillFixture, folder, { recursive: true });
  fs.writeFileSync(homes.kimi!, "");
  // A switch by name finds only skills already listed, as the panel and `packdeck installed` list them first.
  engine.installed();

  assert.throws(() => engine.skillSwitch("tdd", false, "installed:claude", { harness: "kimi" }), /Packdeck found no Kimi Code CLI folder on this computer/);
  assert.ok(fs.existsSync(path.join(folder, "SKILL.md")), "the folder Claude Code reads stays");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")), {});
});

test("an Agent added with only a shared skill folder is reported as found", (t) => {
  const { homes, engine } = claudeOnly(t);
  fs.mkdirSync(homes.skillRoots.find((root) => root.id === "agents")!.path, { recursive: true });
  engine.plugins.apply({ operations: [{ op: "add", id: "agent:deepseek", manifest: {
    id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session", skills: [{ path: "~/.agents/skills", switch: "quarantine" }],
  } }] });
  assert.equal(engine.harnesses().find((report) => report.id === "deepseek")?.folderFound, true);
});
