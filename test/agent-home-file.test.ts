import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";

// Intent (PACK-439): CLI skill and profile switches, multi-blocker homes, panel snapshot/hooks/agents,
// Plugins change sets, and restore succeed when plain files occupy agent homes, while broken symlinks
// and explicit switches targeting a blocked agent remain refused.

const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));

function runCli(root: string, args: string[]) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: root,
    USERPROFILE: root,
    XDG_CONFIG_HOME: path.join(root, ".config"),
    PACKDECK_HOME: path.join(root, ".packdeck"),
    PACKDECK_GROK_SYSTEM_DIR: "",
    PACKDECK_REGISTER_CLI: "0",
  };
  const res = spawnSync(process.execPath, [bin, ...args], { cwd: root, env, encoding: "utf8" });
  if (res.error) throw res.error;
  return res;
}

test("CLI skill and profile switches succeed with an empty file at ~/.kimi", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-cli-agent-file-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const claudeSettings = path.join(root, ".claude", "settings.json");
  const notesFile = path.join(root, ".claude", "skills", "notes", "SKILL.md");
  const notesText = "---\nname: notes\ndescription: Summarize meeting notes.\n---\n# Notes\n";
  fs.mkdirSync(path.dirname(notesFile), { recursive: true });
  fs.writeFileSync(claudeSettings, '{"permissions":{"defaultMode":"default"}}\n');
  fs.writeFileSync(notesFile, notesText);

  for (const args of [
    ["add", matt],
    ["scan"],
    ["profile", "create", "Daily"],
    ["profile", "add", "Daily", "--pack", "matt", "--skill", "tdd"],
  ]) {
    const setup = runCli(root, args);
    assert.equal(setup.status, 0, setup.stderr + setup.stdout);
  }

  const kimi = path.join(root, ".kimi");
  fs.writeFileSync(kimi, "");
  const before = fs.lstatSync(kimi, { bigint: true });

  for (const args of [
    ["skill", "off", "tdd"],
    ["skill", "off", "notes", "--pack", "installed:claude"],
    ["on", "Daily"],
    ["off", "Daily"],
  ]) {
    const res = runCli(root, args);
    assert.equal(res.status, 0, `packdeck ${args.join(" ")}: ${res.stderr}${res.stdout}`);
  }

  const saved = JSON.parse(fs.readFileSync(claudeSettings, "utf8"));
  assert.equal(saved.skillOverrides?.tdd, "off");
  assert.equal(saved.skillOverrides?.notes, "off");
  assert.equal(saved.enabledPlugins?.["pd-daily@packdeck"], false);
  assert.equal(fs.readFileSync(notesFile, "utf8"), notesText);
  const after = fs.lstatSync(kimi, { bigint: true });
  assert.equal(after.isFile(), true);
  assert.equal(after.ino, before.ino);
  assert.equal(fs.readFileSync(kimi, "utf8"), "");
});

test("multiple blocked agent homes leave every plain file intact across switches, snapshot, plugins apply, and restore", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-multi-agent-file-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(path.join(homes.claude, "skills", "notes"), { recursive: true });
  fs.writeFileSync(path.join(homes.claude, "skills", "notes", "SKILL.md"), "---\nname: notes\ndescription: Notes.\n---\nNotes.\n");
  fs.mkdirSync(path.join(homes.claude, "agents"), { recursive: true });
  fs.writeFileSync(path.join(homes.claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews code.\n---\nReview.\n");
  fs.writeFileSync(
    path.join(homes.claude, "settings.json"),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }) + "\n",
  );

  const blockers = [".kimi", ".kimi-code", ".grok", ".codex", ".gemini", ".pi", ".copilot", ".cursor", ".agents", ".config"];
  for (const name of blockers) fs.writeFileSync(path.join(root, name), `keep:${name}\n`);

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const snap = createPanelRequests(engine)["packdeck.snapshot"]();
  assert.deepEqual(snap.hooks[0].harnesses, ["claude"]);
  assert.deepEqual(snap.subagents[0].harnesses, ["claude"]);
  assert.equal(snap.dedupe.warnings.length, 0);

  const pack = engine.add(matt);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  engine.setGrokDedupeMode("disable-compat");
  engine.on("Daily");
  engine.skillSwitch("tdd", false, pack.id);
  engine.skillSwitch("notes", false, "installed:claude");

  const changeSet = { operations: [{ op: "switch", id: "profile:Daily", enabled: false }] };
  const checked = engine.plugins.check(changeSet);
  assert.equal(checked.ok, true, JSON.stringify(checked.refusals));
  engine.plugins.apply(changeSet, checked.digest);

  const restored = engine.restore();
  assert.ok(!restored.some((line) => /ENOTDIR|cannot check|could not be checked/i.test(line)), restored.join("\n"));

  assert.throws(() => engine.skillSwitch("tdd", false, pack.id, { harness: "grok" }), /Packdeck found no Grok Build folder/);
  assert.throws(() => engine.skillSwitch("tdd", false, pack.id, { harness: "codex" }), /Packdeck found no Codex folder/);

  for (const name of blockers) {
    const file = path.join(root, name);
    assert.equal(fs.lstatSync(file).isFile(), true, name);
    assert.equal(fs.readFileSync(file, "utf8"), `keep:${name}\n`, name);
  }
});

test("a broken symlink at an agent home is still refused rather than skipped as a plain file", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-symlink-home-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.writeFileSync(path.join(homes.claude, "settings.json"), "{}\n");
  const missing = path.join(root, "gone");
  fs.mkdirSync(missing);
  fs.symlinkSync(missing, homes.codex, process.platform === "win32" ? "junction" : "dir");
  fs.rmdirSync(missing);

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(matt);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "tdd");
  assert.throws(() => engine.on("Daily"), /link/);
});
