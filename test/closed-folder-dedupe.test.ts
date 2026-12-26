// Intent: a closed agent or subagent folder blocked the duplicate report, its script check and the Grok setting.
// VISION.md requires Packdeck to leave unreadable files alone and name them, and to put its changes back exactly.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileOnlyEnv } from "./agent-env.ts";
import { agentFolders, closed, passesThrough } from "./agent-folders.ts";
import { readsEverything } from "./deny-read.ts";

const skip = readsEverything || passesThrough;
const reviewer = "---\nname: reviewer\ndescription: Reviews changes before release\n---\n\nCheck the release notes.\n";

test("the duplicate report and Grok setting work outside every subset of three closed agent homes and a subagent folder", { skip }, (t) => {
  const { homes, engine, write, skill } = agentFolders(t);
  const nested = path.join(homes.codex, "agents", "reviewer");
  const folders = [homes.claude, nested, homes.grok, homes.cursor!];
  write(".codex/agents/reviewer/agent.md", reviewer);
  skill(".codex/skills/house-style", "Checks a change against the team's writing style");
  const config = path.join(homes.grok, "config.toml");
  const original = "[cli]\ninstaller = 'internal'\n";
  write(".grok/config.toml", original);
  const read = () => fs.readFileSync(config, "utf8");
  for (let mask = 0; mask < 1 << folders.length; mask++) {
    const shut = folders.filter((_, index) => mask & (1 << index));
    const wanted = [...shut].sort();
    closed(shut, () => {
      const report = engine.dedupe();
      // Both copies stay open. The Grok Build desktop app loads every copy of a skill, while other agents load the first.
      // With that app's own folder closed, the report leaves the app out.
      assert.deepEqual(report.activeDuplicates.map(({ harness, name }) => [harness, name]), shut.includes(homes.cursor!) ? [] : [["cursor", "house-style"]]);
      assert.deepEqual(report.warnings.map(({ path }) => path).sort(), wanted);
      const { effects } = engine.setGrokDedupeMode("disable-compat");
      assert.equal(engine.grokDedupeMode(), "disable-compat");
      for (const folder of folders) assert.equal(effects.join("\n").split(folder).length - 1, Number(shut.includes(folder)), folder);
    });
    assert.equal(fs.readFileSync(path.join(nested, "agent.md"), "utf8"), reviewer);
    if (shut.includes(homes.grok)) assert.equal(read(), original);
    else assert.match(read(), /\[compat\.claude\]/);
    engine.setGrokDedupeMode("smart-omission");
    assert.equal(read(), original);
  }
});

test("Grok can miss a mode change while closed and undo its earlier edits once it opens", { skip }, (t) => {
  const { homes, engine, write } = agentFolders(t);
  const original = "[compat.claude]\nskills = true # keep this\n";
  write(".grok/config.toml", original);
  const read = () => fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8");
  engine.setGrokDedupeMode("disable-compat");
  const disabled = read();
  assert.match(disabled, /skills = false/);
  closed([homes.grok], () => {
    const { effects } = engine.setGrokDedupeMode("smart-omission");
    assert.equal(effects.filter((line) => line.includes(homes.grok)).length, 1);
    assert.equal(engine.grokDedupeMode(), "smart-omission");
  });
  assert.equal(read(), disabled);
  engine.dedupe({ fix: true });
  assert.equal(read(), original);
});

test("dedupe and --check distinguish an incomplete scan from an active duplicate, and the setting names the same omission", { skip }, (t) => {
  const { home, homes, write, skill } = agentFolders(t);
  const folder = path.join(homes.claude, "agents", "reviewer");
  write(".claude/agents/reviewer/agent.md", reviewer);
  const env = { ...fileOnlyEnv(home), PACKDECK_GROK_SYSTEM_DIR: "" };
  const bin = path.join(import.meta.dirname, "../src/bin.js");
  const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { env, encoding: "utf8" });
  closed([folder], () => {
    const partial = run("dedupe", "--check", "--json");
    assert.equal(partial.status, 0, partial.stderr);
    const report = JSON.parse(partial.stdout);
    assert.equal(report.clean, false);
    assert.equal(report.zeroActiveDuplicates, true);
    assert.equal(report.warnings[0].path, folder);
    assert.equal(report.warnings[0].code, "unreadable-path");
    skill(".codex/skills/house-style", "Checks the team's writing style");
    for (const flags of [[], ["--check"]]) {
      const duplicate = run("dedupe", ...flags);
      assert.equal(duplicate.status, 1);
      assert.match(duplicate.stdout, /duplicate .*house-style/);
      assert.equal(duplicate.stdout.split(folder).length, 2);
    }
    const saved = run("setting", "grok-dedupe", "disable-compat", "--json");
    assert.equal(saved.status, 0, saved.stderr);
    assert.deepEqual(JSON.parse(saved.stdout), { grokDedupeMode: "disable-compat" });
    assert.equal(saved.stderr.split(folder).length, 2);
  });
});
