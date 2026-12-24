import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { accountsHomeFromEnv } from "../src/accounts.ts";
import { engineFromEnv } from "../src/engine.ts";
import { homesFromEnv } from "../src/paths.ts";
import { fileOnlyEnv, standInPath, stripAgentEnv, useStandInPath, watcherTools } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Root switch tests must never fall through to an installed agent, even when the temporary volume forbids execution.
test("profile and pack tests use only their own agent commands or none", { skip: process.platform === "win32" && "POSIX executable search" }, (t) => {
  const root = scratchFolder(t, "packdeck-agent-lookup-");
  const host = path.join(root, "installed");
  fs.mkdirSync(host);
  const record = '#!/bin/sh\nprintf "%s\\n" "$*" >> "$0.log"\n';
  const agents = ["claude", "codex", "agy"];
  for (const agent of agents) fs.writeFileSync(path.join(host, agent), record, { mode: 0o755 });
  useStandInPath(t, host, ...watcherTools);
  const states = ["missing", "not-executable", "ready"] as const;
  let home = root;
  t.mock.method(os, "homedir", () => home);
  for (const claude of states) for (const codex of states) for (const register of [false, true]) {
    const label = `${claude}-${codex}-${register}`;
    home = path.join(root, label);
    const bin = path.join(home, "bin");
    fs.mkdirSync(bin, { recursive: true });
    // Claude Code and Codex folders exist here so profile switches attempt their stand-in commands.
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    for (const [agent, state] of Object.entries({ claude, codex, agy: "ready" })) {
      if (state !== "missing") fs.writeFileSync(path.join(bin, agent), record, { mode: state === "ready" ? 0o755 : 0o644 });
    }
    const engine = engineFromEnv(register ? { HOME: home, PATH: standInPath(bin) } : fileOnlyEnv(home));
    const pack = engine.add(path.join(import.meta.dirname, "fixtures", "matt"));
    engine.createProfile("Work");
    engine.addToProfile("Work", pack.id);
    const reports = [engine.on("Work"), engine.packSwitch(pack.id, false), engine.packSwitch(pack.id, true), engine.off("Work")];
    for (const report of reports) assert.equal(report.commands.length > 0, register, label);
    for (const agent of agents) assert.equal(fs.existsSync(path.join(host, `${agent}.log`)), false, `${label}: installed ${agent}`);
    assert.equal(fs.existsSync(path.join(bin, "claude.log")), register && claude === "ready", label);
    assert.equal(fs.existsSync(path.join(bin, "codex.log")), register && codex === "ready", label);
    assert.equal(fs.existsSync(path.join(bin, "agy.log")), false, label);
  }
});

// Intent (PACK-966, PACK-969): tests, desktop journeys, and recording scripts must never read or write a person's
// real agent settings when the starting shell names those folders, in any letter case.
const OVERRIDE_KEYS = [
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CODEX_HOME",
  "GROK_HOME",
  "PI_CODING_AGENT_DIR",
  "GEMINI_CLI_HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "LOCALAPPDATA",
  "APPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "PACKDECK_HOME",
  "PACKDECK_ACCOUNTS_HOME",
  "PACKDECK_CLAUDE_HOME",
  "PACKDECK_CODEX_HOME",
  "PACKDECK_GROK_HOME",
  "PACKDECK_PI_HOME",
  "PACKDECK_GEMINI_HOME",
  "PACKDECK_GEMINI_CLI_HOME",
  "PACKDECK_COPILOT_HOME",
  "PACKDECK_KIMI_HOME",
  "PACKDECK_KIMI_CODE_HOME",
  "PACKDECK_OPENCODE_HOME",
  "PACKDECK_CURSOR_HOME",
  "PACKDECK_AGENTS_HOME",
  "PACKDECK_GROK_SYSTEM_DIR",
  "PACKDECK_WIN_PATH_FILE",
  "PACKDECK_CLAUDE_SKILLS",
  "PACKDECK_AGENTS_SKILLS",
  "PACKDECK_GROK_SKILLS",
  "PACKDECK_CODEX_SKILLS",
  "PACKDECK_GEMINI_SKILLS",
  "PACKDECK_CURSOR_SKILLS",
  "PACKDECK_CURSOR_SYSTEM_SKILLS",
  "PACKDECK_PI_SKILLS",
  "PACKDECK_COPILOT_SKILLS",
  "PACKDECK_KIMI_SKILLS",
  "PACKDECK_KIMI_CODE_SKILLS",
  "PACKDECK_CONFIG_AGENTS_SKILLS",
  "PACKDECK_OPENCODE_SKILLS",
];

function mixedCase(name: string): string {
  return [...name].map((ch, i) => (i % 2 ? ch.toLowerCase() : ch.toUpperCase())).join("");
}

test("stripAgentEnv removes every agent, Packdeck folder/skill, and OS override in any case while keeping test controls", (t) => {
  const root = scratchFolder(t, "packdeck-strip-env-");
  const canary = path.join(root, "canary");
  const scratch = path.join(root, "scratch");
  const sibling = path.join(root, "scratch-sibling");
  const kept: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    HOME: scratch,
    DISPLAY: "/tmp/test-display/X0",
    XAUTHORITY: path.join(root, "auth"),
    XDG_RUNTIME_DIR: path.join(root, "runtime"),
    XDG_SESSION_TYPE: "x11",
    PACKDECK_REGISTER_CLI: "0",
    PACKDECK_TEST_DISPLAY: "/tmp/test-display/X0",
    PACKDECK_TEST_SESSION_BUS: "disabled:",
    PACKDECK_TEST_CONCURRENCY: "2",
    PACKDECK_TEST_NO_BIRTH_TIME_DIR: path.join(root, "nobirthtime"),
    PACKDECK_DESKTOP_EXE: path.join(root, "Packdeck"),
    PACKDECK_DESKTOP_SHOTS: path.join(root, "shots"),
    PACKDECK_OFFLINE_CHECK: "1",
    PACKDECK_ROOT_FAILURES: "1",
    PACKDECK_TIMEOUT_BACKPORT: "1",
    PACKDECK_UNISOLATED_MAC_HOST: "1",
    PACKDECK_COMMAND_TIMEOUT_MS: "5000",
    CLAUDE_STAND_IN: "signed-in",
  };
  const dirty: NodeJS.ProcessEnv = { ...kept };
  for (const key of OVERRIDE_KEYS) {
    dirty[key] = canary;
    dirty[key.toLowerCase()] = canary;
    dirty[mixedCase(key)] = canary;
  }
  const snapshot = { ...dirty };
  const cleaned = stripAgentEnv(dirty);
  assert.deepEqual(dirty, snapshot, "stripAgentEnv must not mutate its input");
  assert.deepEqual(cleaned, kept);

  const homes = homesFromEnv(cleaned, scratch);
  for (const value of [homes.packdeck, homes.claude, homes.codex, homes.grok, homes.pi, homes.gemini, homes.geminiCli, homes.copilot, homes.kimi, homes.kimiCode, homes.opencode, homes.cursor, homes.agents, ...homes.skillRoots.map((entry) => entry.path)]) {
    assert.ok(!value.startsWith(canary), `resolved into canary: ${value}`);
  }
  assert.ok(!accountsHomeFromEnv(cleaned, process.platform, scratch).startsWith(canary));

  // keepPackdeckInside preserves only non-empty PACKDECK_HOME / PACKDECK_*_{HOME,SKILLS} strictly inside the folder.
  const inside = path.join(scratch, "claude");
  const selective = stripAgentEnv({
    ...kept,
    PACKDECK_HOME: scratch,
    PACKDECK_CLAUDE_HOME: inside,
    PACKDECK_CODEX_HOME: sibling,
    PACKDECK_GROK_HOME: path.join(scratch, "..", "escape"),
    PACKDECK_PI_HOME: "",
    PACKDECK_COPILOT_SKILLS: path.join(scratch, "skills", "copilot"),
    PACKDECK_GROK_SYSTEM_DIR: inside,
    PACKDECK_WIN_PATH_FILE: path.join(scratch, "win-path"),
    CLAUDE_CONFIG_DIR: inside,
  }, scratch);
  assert.deepEqual(selective, {
    ...kept,
    PACKDECK_HOME: scratch,
    PACKDECK_CLAUDE_HOME: inside,
    PACKDECK_COPILOT_SKILLS: path.join(scratch, "skills", "copilot"),
  });

  // fileOnlyEnv keeps its strict allowlist even when overrides are present in process.env.
  assert.deepEqual(Object.keys(fileOnlyEnv(scratch)).sort(), ["HOME", "PACKDECK_REGISTER_CLI", "PATH", "SystemRoot", "USERPROFILE"]);
});

test("demo-library createDemoHome drops inherited agent and OS overrides and disables grokSystem", (t) => {
  const root = scratchFolder(t, "packdeck-demo-env-");
  const canary = path.join(root, "canary");
  const demoRoot = path.join(root, "demo");
  fs.mkdirSync(demoRoot);
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: canary, TMPDIR: root };
  for (const key of OVERRIDE_KEYS) env[key] = canary;
  const demoLibrary = path.resolve(import.meta.dirname, "../desktop/scripts/media/demo-library.mjs");
  const result = spawnSync(process.execPath, [
    "-e",
    `import(${JSON.stringify(pathToFileURL(demoLibrary).href)}).then(({ createDemoHome }) => console.log(JSON.stringify(createDemoHome(${JSON.stringify(demoRoot)}))));`,
  ], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const produced = JSON.parse(result.stdout) as Record<string, string>;
  assert.equal(produced.HOME, path.join(demoRoot, "home"));
  assert.equal(produced.USERPROFILE, path.join(demoRoot, "home"));
  assert.equal(produced.PACKDECK_GROK_SYSTEM_DIR, "");
  for (const [key, value] of Object.entries(produced)) {
    if (key === "TMPDIR") continue;
    assert.ok(!value.startsWith(canary), `${key} leaked canary value ${value}`);
  }
});
