// Intent: commandRunner and envOptions in src/engine.ts look up PACKDECK_CLAUDE_HOME and
// PACKDECK_CODEX_HOME case-insensitively on Windows (staying case-sensitive on POSIX), strip differently cased
// CLAUDE_CONFIG_DIR and CODEX_HOME before overriding them (including the explicit Codex home argument), fall back
// to the supplied env instead of process.env for other commands, and strip CLAUDE_SECURESTORAGE_CONFIG_DIR
// case-insensitively for claude plugin commands with a custom Claude home, matching claudeEnv in src/claude-code.ts.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { commandEnv, commandRunner, engineFromEnv, envOptions } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { launcherEnv } from "../src/windows-job.ts";
import { standInPath, stripAgentEnv, useStandInPath, watcherTools } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

const toolkit = fileURLToPath(new URL("fixtures/toolkit/", import.meta.url));
const noopWorker = async () => {
  throw new Error("worker should not run in command-runner-env tests");
};

const PLATFORMS: readonly NodeJS.Platform[] = ["win32", "linux", "darwin"];

interface OverrideCase {
  label: string;
  entries: (upper: string, lower: string, mixed: string, custom: string) => NodeJS.ProcessEnv;
  activeOnWin32: boolean;
  activeOnPosix: boolean;
}

const OVERRIDE_CASES: readonly OverrideCase[] = [
  { label: "absent", entries: () => ({}), activeOnWin32: false, activeOnPosix: false },
  { label: "upper-set", entries: (u, _l, _m, c) => ({ [u]: c }), activeOnWin32: true, activeOnPosix: true },
  { label: "upper-empty", entries: (u) => ({ [u]: "" }), activeOnWin32: false, activeOnPosix: false },
  { label: "upper-undefined", entries: (u) => ({ [u]: undefined }), activeOnWin32: false, activeOnPosix: false },
  { label: "lower-set", entries: (_u, l, _m, c) => ({ [l]: c }), activeOnWin32: true, activeOnPosix: false },
  { label: "mixed-set", entries: (_u, _l, m, c) => ({ [m]: c }), activeOnWin32: true, activeOnPosix: false },
  { label: "upper-empty-and-lower-set", entries: (u, l, _m, c) => ({ [u]: "", [l]: c }), activeOnWin32: false, activeOnPosix: false },
  { label: "upper-undefined-and-lower-set", entries: (u, l, _m, c) => ({ [u]: undefined, [l]: c }), activeOnWin32: true, activeOnPosix: false },
  { label: "lower-and-mixed-set", entries: (_u, l, m, c) => ({ [l]: `${c}-lower`, [m]: `${c}-mixed` }), activeOnWin32: true, activeOnPosix: false },
];

const NATIVE_CASES: readonly { label: string; entries: (upper: string, lower: string, mixed: string, canary: string) => NodeJS.ProcessEnv }[] = [
  { label: "none", entries: () => ({}) },
  { label: "upper", entries: (u, _l, _m, c) => ({ [u]: `${c}-upper` }) },
  { label: "lower", entries: (_u, l, _m, c) => ({ [l]: `${c}-lower` }) },
  { label: "mixed", entries: (_u, _l, m, c) => ({ [m]: `${c}-mixed` }) },
  { label: "all-three", entries: (u, l, m, c) => ({ [u]: `${c}-upper`, [l]: `${c}-lower`, [m]: `${c}-mixed` }) },
];

const SECURE_CASES: readonly { label: string; entries: (canary: string) => NodeJS.ProcessEnv }[] = [
  { label: "none", entries: () => ({}) },
  { label: "upper", entries: (c) => ({ CLAUDE_SECURESTORAGE_CONFIG_DIR: `${c}-upper` }) },
  { label: "lower", entries: (c) => ({ claude_securestorage_config_dir: `${c}-lower` }) },
  { label: "mixed", entries: (c) => ({ Claude_SecureStorage_Config_Dir: `${c}-mixed` }) },
  {
    label: "all-three",
    entries: (c) => ({
      CLAUDE_SECURESTORAGE_CONFIG_DIR: `${c}-upper`,
      claude_securestorage_config_dir: `${c}-lower`,
      Claude_SecureStorage_Config_Dir: `${c}-mixed`,
    }),
  },
];

function keysMatching(env: NodeJS.ProcessEnv, upperName: string): string[] {
  return Object.keys(env).filter((key) => key.toUpperCase() === upperName);
}

// Uses /bin/sh + a separate .cjs script so spaces in process.execPath and OS shebang length limits never break
// execution, while keeping PATH empty of system utilities.
function writePosixStandIns(root: string, names: readonly string[]): { bin: string; outDir: string; readCalls: (name: string) => { args: string[]; env: Record<string, string> }[] } {
  const bin = path.join(root, "bin");
  const outDir = path.join(root, "calls");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const recorder = path.join(root, "record-env.cjs");
  fs.writeFileSync(
    recorder,
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "const [name, outDir, ...args] = process.argv.slice(2);",
      "const file = path.join(outDir, `${name}.jsonl`);",
      'fs.appendFileSync(file, JSON.stringify({ args, env: process.env }) + "\\n");',
    ].join("\n") + "\n",
  );
  for (const name of names) {
    fs.writeFileSync(
      path.join(bin, name),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(recorder)} ${JSON.stringify(name)} ${JSON.stringify(outDir)} "$@"\n`,
      { mode: 0o755 },
    );
  }
  const readCalls = (name: string) => {
    const file = path.join(outDir, `${name}.jsonl`);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { args: string[]; env: Record<string, string> });
  };
  return { bin, outDir, readCalls };
}

function makeScratchHomes(t: TestContext, prefix: string) {
  const root = scratchFolder(t, prefix);
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.packdeck, { recursive: true });
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  return { root, homes };
}

// Bounded grid: 3 platforms x 9 override states x 5 native-key states x 5 securestorage states x 4 command modes.
test("bounded check: commandEnv enforces platform lookup, case-insensitive override/securestorage stripping, immutability, and supplied-env fallback across all 2,700 cases", (t) => {
  const { root, homes } = makeScratchHomes(t, "packdeck-cmd-env-bounded-");
  const verifiedCodex = path.join(root, "codex-verified");
  const canaryNative = path.join(root, "canary-native");
  const canarySecure = path.join(root, "canary-secure");
  let cases = 0;

  for (const platform of PLATFORMS) {
    for (const override of OVERRIDE_CASES) {
      for (const nativeState of NATIVE_CASES) {
        for (const secureState of SECURE_CASES) {
          const modes = [
            { command: "claude", home: undefined, overrideUpper: "PACKDECK_CLAUDE_HOME", overrideLower: "packdeck_claude_home", overrideMixed: "Packdeck_Claude_Home", nativeUpper: "CLAUDE_CONFIG_DIR", nativeLower: "claude_config_dir", nativeMixed: "Claude_Config_Dir", target: path.resolve(homes.claude) },
            { command: "codex", home: undefined, overrideUpper: "PACKDECK_CODEX_HOME", overrideLower: "packdeck_codex_home", overrideMixed: "Packdeck_Codex_Home", nativeUpper: "CODEX_HOME", nativeLower: "codex_home", nativeMixed: "Codex_Home", target: path.resolve(homes.codex) },
            { command: "codex", home: verifiedCodex, overrideUpper: "PACKDECK_CODEX_HOME", overrideLower: "packdeck_codex_home", overrideMixed: "Packdeck_Codex_Home", nativeUpper: "CODEX_HOME", nativeLower: "codex_home", nativeMixed: "Codex_Home", target: verifiedCodex },
            { command: "gemini", home: undefined, overrideUpper: "PACKDECK_CLAUDE_HOME", overrideLower: "packdeck_claude_home", overrideMixed: "Packdeck_Claude_Home", nativeUpper: "CLAUDE_CONFIG_DIR", nativeLower: "claude_config_dir", nativeMixed: "Claude_Config_Dir", target: "" },
          ] as const;

          for (const mode of modes) {
            cases += 1;
            const label = `${platform}/${mode.command}${mode.home ? "+home" : ""}/${override.label}/${nativeState.label}/${secureState.label}`;
            const input: NodeJS.ProcessEnv = {
              PATH: "/standin/bin",
              UNRELATED_KEEP: "keep-me",
              ...override.entries(mode.overrideUpper, mode.overrideLower, mode.overrideMixed, mode.command === "codex" ? homes.codex : homes.claude),
              ...nativeState.entries(mode.nativeUpper, mode.nativeLower, mode.nativeMixed, canaryNative),
              ...secureState.entries(canarySecure),
            };
            const snapshot = { ...input };
            const actual = commandEnv(input, homes, mode.command, mode.home, platform);

            assert.deepEqual(input, snapshot, `${label}: input env must not be mutated`);
            assert.equal(actual.PATH, "/standin/bin", `${label}: PATH preserved`);
            assert.equal(actual.UNRELATED_KEEP, "keep-me", `${label}: unrelated key preserved`);

            const active = mode.command === "codex" && Boolean(mode.home)
              ? true
              : mode.command === "claude" || mode.command === "codex"
                ? (platform === "win32" ? override.activeOnWin32 : override.activeOnPosix)
                : false;

            if (!active) {
              assert.deepEqual(actual, snapshot, `${label}: inactive command/override must return supplied env unchanged`);
              continue;
            }

            assert.deepEqual(keysMatching(actual, mode.nativeUpper), [mode.nativeUpper], `${label}: only canonical ${mode.nativeUpper} may remain`);
            assert.equal(actual[mode.nativeUpper], mode.target, `${label}: ${mode.nativeUpper} must match target`);

            if (mode.command === "claude") {
              assert.deepEqual(keysMatching(actual, "CLAUDE_SECURESTORAGE_CONFIG_DIR"), [], `${label}: every CLAUDE_SECURESTORAGE_CONFIG_DIR spelling must be stripped`);
            } else {
              assert.deepEqual(
                keysMatching(actual, "CLAUDE_SECURESTORAGE_CONFIG_DIR").sort(),
                keysMatching(snapshot, "CLAUDE_SECURESTORAGE_CONFIG_DIR").sort(),
                `${label}: non-claude commands must not strip CLAUDE_SECURESTORAGE_CONFIG_DIR`,
              );
            }

            if (platform === "win32") {
              const launched = launcherEnv(actual);
              assert.deepEqual(keysMatching(launched, mode.nativeUpper), [mode.nativeUpper], `${label}: launcherEnv keeps canonical ${mode.nativeUpper}`);
              assert.equal(launched[mode.nativeUpper], mode.target, `${label}: launcherEnv keeps target value`);
              if (mode.command === "claude") {
                assert.deepEqual(keysMatching(launched, "CLAUDE_SECURESTORAGE_CONFIG_DIR"), [], `${label}: launcherEnv has no CLAUDE_SECURESTORAGE_CONFIG_DIR`);
              }
            }
          }
        }
      }
    }
  }
  assert.equal(cases, 2700);
});

// Bounded grid: 3 platforms x 9 PACKDECK_CLAUDE_HOME states x 5 CLAUDE_CONFIG_DIR states.
test("bounded check: envOptions looks up PACKDECK_CLAUDE_HOME case-insensitively on Windows only and strips differently cased CLAUDE_CONFIG_DIR across all 135 cases", (t) => {
  const { root, homes } = makeScratchHomes(t, "packdeck-env-options-bounded-");
  t.mock.method(os, "homedir", () => root);
  const canaryNative = path.join(root, "canary-claude");
  const canarySecure = path.join(root, "canary-secure");
  let cases = 0;

  for (const platform of PLATFORMS) {
    for (const override of OVERRIDE_CASES) {
      for (const nativeState of NATIVE_CASES) {
        cases += 1;
        const label = `${platform}/${override.label}/${nativeState.label}`;
        const input: NodeJS.ProcessEnv = {
          PATH: "/standin/bin",
          UNRELATED_KEEP: "keep-me",
          CLAUDE_SECURESTORAGE_CONFIG_DIR: canarySecure,
          PACKDECK_REGISTER_CLI: "1",
          ...override.entries("PACKDECK_CLAUDE_HOME", "packdeck_claude_home", "Packdeck_Claude_Home", homes.claude),
          ...nativeState.entries("CLAUDE_CONFIG_DIR", "claude_config_dir", "Claude_Config_Dir", canaryNative),
        };
        const snapshot = { ...input };
        const opts = envOptions(input, homes, { singleSkillSwitch: "off" }, undefined, noopWorker, platform);

        assert.deepEqual(input, snapshot, `${label}: input env must not be mutated`);
        assert.ok(opts.claude, `${label}: claude program present`);
        const active = platform === "win32" ? override.activeOnWin32 : override.activeOnPosix;
        if (active) {
          assert.deepEqual(keysMatching(opts.claude.env, "CLAUDE_CONFIG_DIR"), ["CLAUDE_CONFIG_DIR"], `${label}: only canonical CLAUDE_CONFIG_DIR remains`);
          assert.equal(opts.claude.env.CLAUDE_CONFIG_DIR, path.resolve(homes.claude), `${label}: CLAUDE_CONFIG_DIR points at resolved homes.claude`);
          assert.equal(opts.claude.env.UNRELATED_KEEP, "keep-me", `${label}: unrelated key preserved`);
        } else {
          assert.deepEqual(opts.claude.env, snapshot, `${label}: inactive override leaves claude env untouched`);
        }
      }
    }
  }
  assert.equal(cases, 135);
});

test("commandRunner and engineFromEnv strip differently cased CLAUDE_CONFIG_DIR and CLAUDE_SECURESTORAGE_CONFIG_DIR for claude with a custom Claude home and preserve caller env without one", { skip: process.platform === "win32" }, (t) => {
  const { root, homes } = makeScratchHomes(t, "packdeck-cmd-claude-live-");
  const { bin, readCalls } = writePosixStandIns(root, ["claude", "codex"]);
  const canaryConfig = path.join(root, "canary-claude-config");
  const canarySecure = path.join(root, "canary-claude-secure");
  const canaryCodex = path.join(root, "canary-codex-home");
  const baseEnv: NodeJS.ProcessEnv = {
    ...stripAgentEnv(process.env),
    HOME: root,
    USERPROFILE: root,
    PATH: standInPath(bin),
    UNRELATED_MARKER: "kept",
  };

  const customEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    PACKDECK_CLAUDE_HOME: homes.claude,
    claude_config_dir: `${canaryConfig}-lower`,
    Claude_Config_Dir: `${canaryConfig}-mixed`,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: `${canarySecure}-upper`,
    claude_securestorage_config_dir: `${canarySecure}-lower`,
    Claude_SecureStorage_Config_Dir: `${canarySecure}-mixed`,
  };
  const customRun = commandRunner(customEnv, homes).run("claude", ["plugin", "list"]);
  assert.equal(customRun.code, 0, customRun.stderr);

  const defaultEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    CLAUDE_CONFIG_DIR: canaryConfig,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: canarySecure,
  };
  assert.equal(commandRunner(defaultEnv, homes).run("claude", ["plugin", "list"]).code, 0);
  assert.equal(commandRunner({ ...defaultEnv, PACKDECK_CLAUDE_HOME: "" }, homes).run("claude", ["plugin", "list"]).code, 0);

  const calls = readCalls("claude");
  assert.equal(calls.length, 3);
  assert.deepEqual(keysMatching(calls[0].env, "CLAUDE_CONFIG_DIR"), ["CLAUDE_CONFIG_DIR"]);
  assert.equal(calls[0].env.CLAUDE_CONFIG_DIR, path.resolve(homes.claude));
  assert.deepEqual(keysMatching(calls[0].env, "CLAUDE_SECURESTORAGE_CONFIG_DIR"), []);
  assert.equal(calls[0].env.UNRELATED_MARKER, "kept");

  for (const call of [calls[1], calls[2]]) {
    assert.equal(call.env.CLAUDE_CONFIG_DIR, canaryConfig);
    assert.equal(call.env.CLAUDE_SECURESTORAGE_CONFIG_DIR, canarySecure);
  }

  t.mock.method(os, "homedir", () => root);
  const e2eEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    PACKDECK_HOME: homes.packdeck,
    PACKDECK_CLAUDE_HOME: homes.claude,
    PACKDECK_CODEX_HOME: homes.codex,
    PACKDECK_GEMINI_HOME: homes.gemini,
    PACKDECK_GROK_HOME: homes.grok,
    PACKDECK_GROK_SYSTEM_DIR: "",
    PACKDECK_REGISTER_CLI: "1",
    claude_config_dir: `${canaryConfig}-e2e`,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: `${canarySecure}-e2e-upper`,
    claude_securestorage_config_dir: `${canarySecure}-e2e-lower`,
    codex_home: `${canaryCodex}-e2e-lower`,
    Codex_Home: `${canaryCodex}-e2e-mixed`,
  };
  const engine = engineFromEnv(e2eEnv);
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");

  const claudeAfter = readCalls("claude").slice(3);
  const codexAfter = readCalls("codex");
  assert.ok(claudeAfter.length >= 1, "engine.on must invoke claude plugin command");
  assert.ok(codexAfter.length >= 1, "engine.on must invoke codex plugin command");
  for (const call of claudeAfter) {
    assert.deepEqual(keysMatching(call.env, "CLAUDE_CONFIG_DIR"), ["CLAUDE_CONFIG_DIR"]);
    assert.equal(call.env.CLAUDE_CONFIG_DIR, path.resolve(homes.claude));
    assert.deepEqual(keysMatching(call.env, "CLAUDE_SECURESTORAGE_CONFIG_DIR"), []);
  }
  for (const call of codexAfter) {
    assert.deepEqual(keysMatching(call.env, "CODEX_HOME"), ["CODEX_HOME"]);
    assert.equal(call.env.CODEX_HOME, fs.realpathSync.native(homes.codex));
  }
});

test("commandRunner strips differently cased CODEX_HOME before setting CODEX_HOME via PACKDECK_CODEX_HOME or explicit home", (t) => {
  const { root, homes } = makeScratchHomes(t, "packdeck-cmd-codex-live-");
  const verifiedCodex = path.join(root, "codex-verified");
  fs.mkdirSync(verifiedCodex, { recursive: true });
  const canaryCodex = path.join(root, "canary-codex");

  if (process.platform === "win32") {
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin, { recursive: true });
    const out = path.join(root, "codex-env.txt");
    fs.writeFileSync(path.join(bin, "codex.cmd"), `@echo %CODEX_HOME%>"${out}"\r\n`);
    const baseEnv: NodeJS.ProcessEnv = {
      ...stripAgentEnv(process.env),
      HOME: root,
      USERPROFILE: root,
      PATH: standInPath(bin),
      NoDefaultCurrentDirectoryInExePath: "1",
    };
    const r1 = commandRunner({ ...baseEnv, packdeck_codex_home: homes.codex, codex_home: canaryCodex }, homes).run("codex", ["plugin", "list"]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(fs.readFileSync(out, "utf8").trim(), path.resolve(homes.codex));

    const r2 = commandRunner({ ...baseEnv, codex_home: canaryCodex }, homes).run("codex", ["plugin", "list"], verifiedCodex);
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(fs.readFileSync(out, "utf8").trim(), verifiedCodex);
    return;
  }

  const { bin, readCalls } = writePosixStandIns(root, ["codex"]);
  const baseEnv: NodeJS.ProcessEnv = {
    ...stripAgentEnv(process.env),
    HOME: root,
    USERPROFILE: root,
    PATH: standInPath(bin),
    UNRELATED_MARKER: "codex-kept",
  };

  assert.equal(
    commandRunner({ ...baseEnv, PACKDECK_CODEX_HOME: homes.codex, codex_home: `${canaryCodex}-lower`, Codex_Home: `${canaryCodex}-mixed` }, homes).run("codex", ["plugin", "list"]).code,
    0,
  );
  assert.equal(
    commandRunner({ ...baseEnv, CODEX_HOME: `${canaryCodex}-upper`, codex_home: `${canaryCodex}-lower`, Codex_Home: `${canaryCodex}-mixed` }, homes).run("codex", ["plugin", "list"], verifiedCodex).code,
    0,
  );
  assert.equal(
    commandRunner({ ...baseEnv, PACKDECK_CODEX_HOME: homes.codex, codex_home: `${canaryCodex}-lower` }, homes).run("codex", ["plugin", "list"], verifiedCodex).code,
    0,
  );
  assert.equal(commandRunner({ ...baseEnv, CODEX_HOME: canaryCodex }, homes).run("codex", ["plugin", "list"]).code, 0);
  assert.equal(commandRunner({ ...baseEnv, PACKDECK_CODEX_HOME: "", CODEX_HOME: canaryCodex }, homes).run("codex", ["plugin", "list"]).code, 0);

  const calls = readCalls("codex");
  assert.equal(calls.length, 5);
  assert.deepEqual(keysMatching(calls[0].env, "CODEX_HOME"), ["CODEX_HOME"]);
  assert.equal(calls[0].env.CODEX_HOME, path.resolve(homes.codex));
  assert.equal(calls[0].env.UNRELATED_MARKER, "codex-kept");

  for (const call of [calls[1], calls[2]]) {
    assert.deepEqual(keysMatching(call.env, "CODEX_HOME"), ["CODEX_HOME"]);
    assert.equal(call.env.CODEX_HOME, verifiedCodex);
  }
  for (const call of [calls[3], calls[4]]) {
    assert.equal(call.env.CODEX_HOME, canaryCodex);
  }
});

test("commandRunner falls back to supplied env instead of process.env for other commands and still refuses agy", { skip: process.platform === "win32" }, (t) => {
  const { root, homes } = makeScratchHomes(t, "packdeck-cmd-fallback-live-");
  const { bin, readCalls } = writePosixStandIns(root, ["probe", "agy"]);

  const prevCanary = process.env.PACKDECK_TEST_FALLBACK_CANARY;
  process.env.PACKDECK_TEST_FALLBACK_CANARY = "leaked-from-process-env";
  t.after(() => {
    if (prevCanary === undefined) delete process.env.PACKDECK_TEST_FALLBACK_CANARY;
    else process.env.PACKDECK_TEST_FALLBACK_CANARY = prevCanary;
  });

  const suppliedEnv: NodeJS.ProcessEnv = {
    HOME: root,
    USERPROFILE: root,
    PATH: standInPath(bin),
    PACKDECK_SUPPLIED_MARKER: "from-supplied-env",
  };

  // Exercises both a PATH absent from process.env and a PATH shared with process.env.
  const first = commandRunner(suppliedEnv, homes).run("probe", ["--first"]);
  assert.equal(first.code, 0, first.stderr);

  useStandInPath(t, bin, ...watcherTools);
  const second = commandRunner(suppliedEnv, homes).run("probe", ["--second"]);
  assert.equal(second.code, 0, second.stderr);

  const calls = readCalls("probe");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.env.PACKDECK_SUPPLIED_MARKER, "from-supplied-env");
    assert.equal(call.env.PACKDECK_TEST_FALLBACK_CANARY, undefined);
  }

  const refused = commandRunner(suppliedEnv, homes).run("agy", ["plugin", "install", "pd-work"]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /Packdeck did not run agy/);
  assert.deepEqual(readCalls("agy"), []);
});

test("commandRunner and envOptions honor case-insensitive PACKDECK_CLAUDE_HOME and PACKDECK_CODEX_HOME under win32 and stay case-sensitive under linux", { skip: process.platform === "win32" }, (t) => {
  const { root, homes } = makeScratchHomes(t, "packdeck-cmd-win32-live-");
  t.mock.method(os, "homedir", () => root);
  const { bin, readCalls } = writePosixStandIns(root, ["claude", "codex"]);
  const canaryClaude = path.join(root, "canary-claude");
  const canarySecure = path.join(root, "canary-secure");
  const canaryCodex = path.join(root, "canary-codex");
  const baseEnv: NodeJS.ProcessEnv = {
    ...stripAgentEnv(process.env),
    HOME: root,
    USERPROFILE: root,
    PATH: standInPath(bin),
  };

  const winEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    Packdeck_Claude_Home: homes.claude,
    packdeck_codex_home: homes.codex,
    claude_config_dir: canaryClaude,
    Claude_SecureStorage_Config_Dir: canarySecure,
    Codex_Home: canaryCodex,
    PACKDECK_REGISTER_CLI: "1",
  };

  const winOpts = envOptions(winEnv, homes, { singleSkillSwitch: "off" }, undefined, noopWorker, "win32");
  assert.ok(winOpts.claude && winOpts.runner);
  assert.deepEqual(keysMatching(winOpts.claude.env, "CLAUDE_CONFIG_DIR"), ["CLAUDE_CONFIG_DIR"]);
  assert.equal(winOpts.claude.env.CLAUDE_CONFIG_DIR, path.resolve(homes.claude));
  assert.equal(winOpts.runner.run("claude", ["plugin", "list"]).code, 0);
  assert.equal(winOpts.runner.run("codex", ["plugin", "list"]).code, 0);

  const linuxOpts = envOptions(winEnv, homes, { singleSkillSwitch: "off" }, undefined, noopWorker, "linux");
  assert.ok(linuxOpts.claude && linuxOpts.runner);
  assert.equal(linuxOpts.claude.env.claude_config_dir, canaryClaude);
  assert.equal(linuxOpts.claude.env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(linuxOpts.runner.run("claude", ["plugin", "list"]).code, 0);
  assert.equal(linuxOpts.runner.run("codex", ["plugin", "list"]).code, 0);

  const claudeCalls = readCalls("claude");
  const codexCalls = readCalls("codex");
  assert.equal(claudeCalls.length, 2);
  assert.equal(codexCalls.length, 2);

  assert.deepEqual(keysMatching(claudeCalls[0].env, "CLAUDE_CONFIG_DIR"), ["CLAUDE_CONFIG_DIR"]);
  assert.equal(claudeCalls[0].env.CLAUDE_CONFIG_DIR, path.resolve(homes.claude));
  assert.deepEqual(keysMatching(claudeCalls[0].env, "CLAUDE_SECURESTORAGE_CONFIG_DIR"), []);

  assert.deepEqual(keysMatching(codexCalls[0].env, "CODEX_HOME"), ["CODEX_HOME"]);
  assert.equal(codexCalls[0].env.CODEX_HOME, path.resolve(homes.codex));

  assert.equal(claudeCalls[1].env.claude_config_dir, canaryClaude);
  assert.equal(claudeCalls[1].env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(claudeCalls[1].env.Claude_SecureStorage_Config_Dir, canarySecure);
  assert.equal(codexCalls[1].env.Codex_Home, canaryCodex);
  assert.equal(codexCalls[1].env.CODEX_HOME, undefined);
});
