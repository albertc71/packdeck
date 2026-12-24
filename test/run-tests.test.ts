import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { parseConcurrency, testRunnerEnv } from "./run-tests.mjs";

test("the runner runs four files at once unless PACKDECK_TEST_CONCURRENCY overrides it", () => {
  assert.equal(parseConcurrency(undefined), 4);
  assert.equal(parseConcurrency("1"), 1);
  assert.equal(parseConcurrency("12"), 12);
  for (const value of ["", "0", "-1", "1.5", "2e1", " 2", "2 ", "2x", "Infinity", "9007199254740992"]) {
    assert.throws(() => parseConcurrency(value), /PACKDECK_TEST_CONCURRENCY/, JSON.stringify(value));
  }
});

// Intent (PACK-966, PACK-969): the root test runner clears inherited agent, Packdeck folder/skill, and OS overrides
// and gives child tests a disposable HOME and USERPROFILE before spawning any test file.
test("testRunnerEnv clears agent overrides and points home folders at the scratch home", () => {
  const dirty = {
    PATH: "/usr/bin",
    HOME: "/canary/home",
    USERPROFILE: "/canary/profile",
    HOMEDRIVE: "Z:",
    HOMEPATH: "\\canary",
    LOCALAPPDATA: "/canary/local",
    APPDATA: "/canary/roaming",
    CLAUDE_CONFIG_DIR: "/canary/claude",
    claude_config_dir: "/canary/claude-lower",
    CLAUDE_SECURESTORAGE_CONFIG_DIR: "/canary/secure",
    CODEX_HOME: "/canary/codex",
    GROK_HOME: "/canary/grok",
    PI_CODING_AGENT_DIR: "/canary/pi",
    GEMINI_CLI_HOME: "/canary/gemini-cli",
    XDG_CONFIG_HOME: "/canary/xdg-config",
    XDG_STATE_HOME: "/canary/xdg-state",
    XDG_DATA_HOME: "/canary/xdg-data",
    XDG_CACHE_HOME: "/canary/xdg-cache",
    PACKDECK_HOME: "/canary/packdeck",
    PACKDECK_ACCOUNTS_HOME: "/canary/accounts",
    PACKDECK_CLAUDE_HOME: "/canary/pd-claude",
    PACKDECK_COPILOT_SKILLS: "/canary/copilot-skills",
    PACKDECK_GROK_SYSTEM_DIR: "/canary/grok-system",
    PACKDECK_WIN_PATH_FILE: "/canary/win-path",
    PACKDECK_TEST_CONCURRENCY: "2",
    PACKDECK_REGISTER_CLI: "0",
    PACKDECK_TEST_NO_BIRTH_TIME_DIR: "/tmp/no-birth-time",
  };
  const scratch = path.join(os.tmpdir(), "scratch-home");
  const linux = testRunnerEnv(dirty, scratch, "/tmp/cache", "linux");
  assert.deepEqual(linux, {
    PATH: "/usr/bin",
    HOME: scratch,
    USERPROFILE: scratch,
    PACKDECK_TEST_CONCURRENCY: "2",
    PACKDECK_REGISTER_CLI: "0",
    PACKDECK_TEST_NO_BIRTH_TIME_DIR: "/tmp/no-birth-time",
    NODE_COMPILE_CACHE: "/tmp/cache",
  });
  const win = testRunnerEnv(dirty, scratch, undefined, "win32");
  assert.equal(win.HOME, scratch);
  assert.equal(win.USERPROFILE, scratch);
  assert.equal(win.LOCALAPPDATA, path.join(scratch, "AppData", "Local"));
  assert.equal(win.APPDATA, path.join(scratch, "AppData", "Roaming"));
  assert.equal(win.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(win.NODE_COMPILE_CACHE, undefined);
});

test("run-tests.mjs clears canary overrides and gives child tests a disposable HOME removed on exit", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-runner-canary-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const canary = path.join(root, "canary");
  const record = path.join(root, "child-env.json");
  const preload = path.join(root, "preload.mjs");
  const runner = path.resolve(import.meta.dirname, "run-tests.mjs");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import path from "node:path";
    if (!process.argv[1] || path.resolve(process.argv[1]) !== ${JSON.stringify(runner)}) {
      fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.env));
      process.exit(0);
    }
  `);
  const result = spawnSync(process.execPath, [runner], {
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      TMPDIR: root,
      HOME: canary,
      USERPROFILE: canary,
      HOMEDRIVE: "Z:",
      HOMEPATH: "\\canary",
      LOCALAPPDATA: canary,
      APPDATA: canary,
      CLAUDE_CONFIG_DIR: canary,
      CLAUDE_SECURESTORAGE_CONFIG_DIR: canary,
      CODEX_HOME: canary,
      GROK_HOME: canary,
      PI_CODING_AGENT_DIR: canary,
      GEMINI_CLI_HOME: canary,
      XDG_CONFIG_HOME: canary,
      XDG_STATE_HOME: canary,
      XDG_DATA_HOME: canary,
      XDG_CACHE_HOME: canary,
      PACKDECK_HOME: canary,
      PACKDECK_ACCOUNTS_HOME: canary,
      PACKDECK_COPILOT_SKILLS: canary,
      PACKDECK_GROK_SYSTEM_DIR: canary,
      PACKDECK_WIN_PATH_FILE: canary,
      PACKDECK_TEST_CONCURRENCY: "1",
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const child = JSON.parse(fs.readFileSync(record, "utf8")) as Record<string, string>;
  assert.notEqual(child.HOME, canary);
  assert.equal(child.HOME, child.USERPROFILE);
  assert.equal(fs.existsSync(child.HOME), false, "disposable HOME is removed when the runner exits");
  for (const key of [
    "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME",
    "PI_CODING_AGENT_DIR", "GEMINI_CLI_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME",
    "XDG_DATA_HOME", "XDG_CACHE_HOME", "HOMEDRIVE", "HOMEPATH",
    "PACKDECK_HOME", "PACKDECK_ACCOUNTS_HOME", "PACKDECK_COPILOT_SKILLS",
    "PACKDECK_GROK_SYSTEM_DIR", "PACKDECK_WIN_PATH_FILE",
  ]) {
    assert.equal(child[key], undefined, `${key} leaked into child test`);
  }
  if (process.platform === "win32") {
    assert.equal(child.LOCALAPPDATA, path.join(child.HOME, "AppData", "Local"));
    assert.equal(child.APPDATA, path.join(child.HOME, "AppData", "Roaming"));
  } else {
    assert.equal(child.LOCALAPPDATA, undefined);
    assert.equal(child.APPDATA, undefined);
  }
});
