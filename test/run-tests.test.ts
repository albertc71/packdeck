import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseConcurrency, selectTestArgs, testRunnerEnv } from "./run-tests.mjs";
import { scratchFolder } from "./scratch-folder.ts";

test("the runner runs four files at once unless PACKDECK_TEST_CONCURRENCY overrides it", () => {
  assert.equal(parseConcurrency(undefined), 4);
  assert.equal(parseConcurrency("1"), 1);
  assert.equal(parseConcurrency("12"), 12);
  for (const value of ["", "0", "-1", "1.5", "2e1", " 2", "2 ", "2x", "Infinity", "9007199254740992"]) {
    assert.throws(() => parseConcurrency(value), /PACKDECK_TEST_CONCURRENCY/, JSON.stringify(value));
  }
});

// Intent (PACK-966, PACK-969): the root test runner accepts named test files so one file can run inside the same
// cleaned environment as the full suite.
test("selectTestArgs treats only arguments before the first flag as named test files", (t) => {
  const dir = scratchFolder(t, "packdeck-select-");
  fs.writeFileSync(path.join(dir, "a.test.ts"), "");
  fs.writeFileSync(path.join(dir, "b.test.ts"), "");
  assert.deepEqual(selectTestArgs([], dir, dir), { flags: [], files: [path.join(dir, "a.test.ts"), path.join(dir, "b.test.ts")] });
  assert.deepEqual(selectTestArgs(["--test-coverage-exclude", "**/*.test.ts"], dir, dir), {
    flags: ["--test-coverage-exclude", "**/*.test.ts"],
    files: [path.join(dir, "a.test.ts"), path.join(dir, "b.test.ts")],
  });
  assert.deepEqual(selectTestArgs(["test/a.test.ts", "--test-name-pattern", "foo"], dir, dir), {
    flags: ["--test-name-pattern", "foo"],
    files: ["test/a.test.ts"],
  });
});

// Intent (PACK-1501): prioritize the slowest tail files ahead of relative test/... entries from the repo root
// without dropping or duplicating any test file.
test("selectTestArgs puts slow priority files first from repo root and keeps every test file once", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const testDir = path.join(repoRoot, "test");
  const expectedNames = fs.readdirSync(testDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => entry.name)
    .sort();
  const priority = [
    "agent-removal-set-formal.test.ts",
    "closed-folder-switches.test.ts",
    "command-timeout.test.ts",
    "fetch-any-link.test.ts",
    "folder-closes-mid-set.test.ts",
    "folder-closes-mid-switch.test.ts",
    "gone-skill.test.ts",
    "panel-interactions.test.ts",
    "plugin-parts.test.ts",
    "same-name-skill.test.ts",
    "skill-switch-presence-formal.test.ts",
    "staged-transactions.test.ts",
    "unopened-folder.test.ts",
    "unreadable-pack-settings.test.ts",
    "unreadable-skill.test.ts",
  ];
  const { flags, files } = selectTestArgs([], testDir, repoRoot);
  assert.deepEqual(flags, []);
  assert.deepEqual(files.map((file) => path.basename(file)).sort(), expectedNames);
  assert.equal(new Set(files).size, expectedNames.length);
  assert.deepEqual(files.slice(0, priority.length), priority.map((name) => path.join(testDir, name)));
  assert.ok(files.slice(priority.length).every((file) => file.startsWith(`test${path.sep}`)));
  assert.deepEqual(selectTestArgs(["--test-name-pattern", "foo"], testDir, repoRoot), {
    flags: ["--test-name-pattern", "foo"],
    files,
  });
  assert.deepEqual(selectTestArgs(["test/unreadable-skill.test.ts", "--test-name-pattern", "foo"], testDir, repoRoot), {
    flags: ["--test-name-pattern", "foo"],
    files: ["test/unreadable-skill.test.ts"],
  });

  const outside = selectTestArgs([], testDir, testDir);
  assert.deepEqual(outside.files, expectedNames.map((name) => path.join(testDir, name)));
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
    PACKDECK_CLI_SYSTEM_DIRS: "/canary/cli-system",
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
  const winHome = "C:\\Trial\\scratch-home";
  const win = testRunnerEnv(dirty, winHome, undefined, "win32");
  assert.equal(win.HOME, winHome);
  assert.equal(win.USERPROFILE, winHome);
  assert.equal(win.HOMEDRIVE, "C:");
  assert.equal(win.HOMEPATH, "\\Trial\\scratch-home");
  assert.equal(win.LOCALAPPDATA, "C:\\Trial\\scratch-home\\AppData\\Local");
  assert.equal(win.APPDATA, "C:\\Trial\\scratch-home\\AppData\\Roaming");
  assert.equal(win.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(win.NODE_COMPILE_CACHE, undefined);
});

test("run-tests.mjs clears canary overrides, removes its scratch HOME, and fails on writes to default agent folders", (t) => {
  const root = scratchFolder(t, "packdeck-runner-canary-");
  // Mirror the runner layout with one probe test so this check starts a single Node child rather than the whole suite.
  fs.mkdirSync(path.join(root, "test"), { recursive: true });
  fs.mkdirSync(path.join(root, "desktop", "platform"), { recursive: true });
  const runner = path.join(root, "test", "run-tests.mjs");
  fs.copyFileSync(path.resolve(import.meta.dirname, "run-tests.mjs"), runner);
  fs.copyFileSync(path.resolve(import.meta.dirname, "agent-env.ts"), path.join(root, "test", "agent-env.ts"));
  fs.copyFileSync(path.resolve(import.meta.dirname, "../desktop/platform/boundary.mjs"), path.join(root, "desktop", "platform", "boundary.mjs"));
  const record = path.join(root, "child-env.json");
  const probe = path.join(root, "test", "probe.test.ts");
  fs.writeFileSync(probe, `
    import fs from "node:fs";
    import path from "node:path";
    import test from "node:test";
    test("probe", () => {
      fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.env));
      if (process.env.WRITE_DECOY === "1") {
        const dir = path.join(process.env.HOME!, ".claude");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "settings.json"), "{}");
      }
    });
  `);
  const canary = path.join(root, "canary");
  const env = {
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
    PACKDECK_CLI_SYSTEM_DIRS: canary,
    PACKDECK_WIN_PATH_FILE: canary,
    PACKDECK_TEST_CONCURRENCY: "1",
  };
  const result = spawnSync(process.execPath, [runner, probe], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const child = JSON.parse(fs.readFileSync(record, "utf8")) as Record<string, string>;
  assert.notEqual(child.HOME, canary);
  assert.equal(child.HOME, child.USERPROFILE);
  assert.equal(fs.existsSync(child.HOME), false, "disposable HOME is removed when the runner exits");
  for (const key of [
    "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME",
    "PI_CODING_AGENT_DIR", "GEMINI_CLI_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME",
    "XDG_DATA_HOME", "XDG_CACHE_HOME",
    "PACKDECK_HOME", "PACKDECK_ACCOUNTS_HOME", "PACKDECK_COPILOT_SKILLS",
    "PACKDECK_GROK_SYSTEM_DIR", "PACKDECK_CLI_SYSTEM_DIRS", "PACKDECK_WIN_PATH_FILE",
  ]) {
    assert.equal(child[key], undefined, `${key} leaked into child test`);
  }
  if (process.platform === "win32") {
    const drive = path.win32.parse(child.HOME).root.replace(/\\+$/, "");
    assert.equal(child.HOMEDRIVE, drive);
    assert.equal(child.HOMEPATH, child.HOME.slice(drive.length) || "\\");
    assert.equal(child.LOCALAPPDATA, path.win32.join(child.HOME, "AppData", "Local"));
    assert.equal(child.APPDATA, path.win32.join(child.HOME, "AppData", "Roaming"));
  } else {
    assert.equal(child.HOMEDRIVE, undefined);
    assert.equal(child.HOMEPATH, undefined);
    assert.equal(child.LOCALAPPDATA, undefined);
    assert.equal(child.APPDATA, undefined);
  }

  const dirty = spawnSync(process.execPath, [runner, probe], { cwd: root, env: { ...env, WRITE_DECOY: "1" }, encoding: "utf8", timeout: 30_000 });
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /\.claude/);
});
