// Intent: homesFromEnv in src/paths.ts, accountsHomeFromEnv in src/accounts.ts,
// commandLimit in src/store.ts, and PACKDECK_REGISTER_CLI in src/engine.ts look up environment
// variables case-insensitively on Windows when given a plain copied env object, while staying
// case-sensitive on POSIX.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { accountsHomeFromEnv, openAccounts } from "../src/accounts.ts";
import { commandRunner, engineFromEnv, envOptions } from "../src/engine.ts";
import { defaultHomes, homesFromEnv } from "../src/paths.ts";
import { commandLimit, PackdeckError } from "../src/store.ts";
import type { Homes } from "../src/types.ts";
import { standInPath, stripAgentEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

const toolkit = fileURLToPath(new URL("fixtures/toolkit/", import.meta.url));
const noopWorker = async () => {
  throw new Error("worker should not run in windows-env-lookup tests");
};

const PLATFORMS: readonly NodeJS.Platform[] = ["win32", "linux", "darwin"];

// Always begins with an uppercase ASCII letter so mixedCase(name) sorts strictly before name.toLowerCase().
function mixedCase(name: string): string {
  return [...name].map((ch, i) => (i % 2 === 0 ? ch.toUpperCase() : ch.toLowerCase())).join("");
}

interface CasingCase {
  label: string;
  entries: (upper: string, primary: string, secondary: string) => NodeJS.ProcessEnv;
  win32: (primary: string, secondary: string) => string | undefined;
  posix: (primary: string, secondary: string) => string | undefined;
}

const CASING_CASES: readonly CasingCase[] = [
  { label: "absent", entries: () => ({}), win32: () => undefined, posix: () => undefined },
  { label: "upper-set", entries: (u, p) => ({ [u]: p }), win32: (p) => p, posix: (p) => p },
  { label: "upper-empty", entries: (u) => ({ [u]: "" }), win32: () => "", posix: () => "" },
  { label: "upper-undefined", entries: (u) => ({ [u]: undefined }), win32: () => undefined, posix: () => undefined },
  { label: "lower-set", entries: (u, p) => ({ [u.toLowerCase()]: p }), win32: (p) => p, posix: () => undefined },
  { label: "lower-empty", entries: (u) => ({ [u.toLowerCase()]: "" }), win32: () => "", posix: () => undefined },
  { label: "mixed-set", entries: (u, p) => ({ [mixedCase(u)]: p }), win32: (p) => p, posix: () => undefined },
  { label: "upper-empty-lower-set", entries: (u, p) => ({ [u]: "", [u.toLowerCase()]: p }), win32: () => "", posix: () => "" },
  { label: "upper-undefined-lower-set", entries: (u, p) => ({ [u]: undefined, [u.toLowerCase()]: p }), win32: (p) => p, posix: () => undefined },
  { label: "lower-and-mixed-set", entries: (u, p, s) => ({ [u.toLowerCase()]: p, [mixedCase(u)]: s }), win32: (_p, s) => s, posix: () => undefined },
  { label: "lower-then-upper-set", entries: (u, p, s) => ({ [u.toLowerCase()]: p, [u]: s }), win32: (_p, s) => s, posix: (_p, s) => s },
];

const SIMPLE_CASING_CASES = [
  CASING_CASES[0],
  CASING_CASES[1],
  CASING_CASES[4],
  CASING_CASES[6],
  CASING_CASES[7],
  CASING_CASES[8],
];

function skillRootPath(homes: Homes, id: string): string {
  const found = homes.skillRoots.find((root) => root.id === id);
  assert.ok(found, `missing skill root ${id}`);
  return found.path;
}

function writePosixStandIns(root: string, names: readonly string[]): { bin: string; readCalls: (name: string) => { args: string[]; env: Record<string, string> }[] } {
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
  return { bin, readCalls };
}

function writePosixSleepStandIn(root: string, name: string, sleepMs: number): string {
  const bin = path.join(root, `bin-${name}`);
  fs.mkdirSync(bin, { recursive: true });
  const script = path.join(root, `${name}.cjs`);
  fs.writeFileSync(script, `setTimeout(() => { process.stdout.write("done\\n"); }, ${sleepMs});\n`);
  fs.writeFileSync(
    path.join(bin, name),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
    { mode: 0o755 },
  );
  return bin;
}

// Bounded check for Formal Rule 1 (homesFromEnv):
// - 3 platforms x 32 env vars x 11 casing/collision/empty/undefined states = 1,056 single-var cases
// - 3 platforms x 5 precedence pairs x 6 primary states x 5 secondary states = 450 pair-precedence cases
// - 3 platforms x 11 casing states for PACKDECK_GROK_SYSTEM_DIR against mocked login-home default = 33 grokSystem cases
// - 3 platforms x 10 derived skill roots x 4 home states x 4 skill-override states = 480 derived-skill cases
// Total: 2,019 cases on the real homesFromEnv implementation.
test("bounded check: homesFromEnv resolves all 32 env vars case-insensitively on Windows only, preserves precedence and immutability across 2,019 cases", (t) => {
  const root = scratchFolder(t, "packdeck-homes-env-bounded-");
  const mockedLoginHome = path.join(root, "login-home");
  const nonLoginFallback = path.join(root, "fallback-home");
  fs.mkdirSync(mockedLoginHome, { recursive: true });
  fs.mkdirSync(nonLoginFallback, { recursive: true });
  t.mock.method(os, "homedir", () => mockedLoginHome);
  const base = defaultHomes(nonLoginFallback);
  let cases = 0;

  interface SingleVarSpec {
    envVar: string;
    mode: "or" | "nullish" | "gemini-cli-fallback" | "grok-system";
    read: (homes: Homes) => string | undefined;
    fallback: (baseHomes: Homes) => string | undefined;
    derivedRootId?: string;
  }

  const SINGLE_SPECS: readonly SingleVarSpec[] = [
    { envVar: "PACKDECK_HOME", mode: "nullish", read: (h) => h.packdeck, fallback: (b) => b.packdeck },
    { envVar: "PACKDECK_CLAUDE_HOME", mode: "or", read: (h) => h.claude, fallback: (b) => b.claude, derivedRootId: "claude" },
    { envVar: "CLAUDE_CONFIG_DIR", mode: "or", read: (h) => h.claude, fallback: (b) => b.claude, derivedRootId: "claude" },
    { envVar: "PACKDECK_CODEX_HOME", mode: "or", read: (h) => h.codex, fallback: (b) => b.codex, derivedRootId: "codex" },
    { envVar: "CODEX_HOME", mode: "or", read: (h) => h.codex, fallback: (b) => b.codex, derivedRootId: "codex" },
    { envVar: "PACKDECK_GROK_HOME", mode: "or", read: (h) => h.grok, fallback: (b) => b.grok, derivedRootId: "grok" },
    { envVar: "GROK_HOME", mode: "or", read: (h) => h.grok, fallback: (b) => b.grok, derivedRootId: "grok" },
    { envVar: "PACKDECK_PI_HOME", mode: "or", read: (h) => h.pi, fallback: (b) => b.pi, derivedRootId: "pi" },
    { envVar: "PI_CODING_AGENT_DIR", mode: "or", read: (h) => h.pi, fallback: (b) => b.pi, derivedRootId: "pi" },
    { envVar: "PACKDECK_COPILOT_HOME", mode: "or", read: (h) => h.copilot, fallback: (b) => b.copilot, derivedRootId: "copilot" },
    { envVar: "PACKDECK_KIMI_HOME", mode: "or", read: (h) => h.kimi, fallback: (b) => b.kimi, derivedRootId: "kimi" },
    { envVar: "PACKDECK_KIMI_CODE_HOME", mode: "or", read: (h) => h.kimiCode, fallback: (b) => b.kimiCode, derivedRootId: "kimi-code" },
    { envVar: "PACKDECK_OPENCODE_HOME", mode: "or", read: (h) => h.opencode, fallback: (b) => b.opencode, derivedRootId: "opencode" },
    { envVar: "PACKDECK_CURSOR_HOME", mode: "or", read: (h) => h.cursor, fallback: (b) => b.cursor, derivedRootId: "cursor" },
    { envVar: "PACKDECK_AGENTS_HOME", mode: "or", read: (h) => h.agents, fallback: (b) => b.agents, derivedRootId: "agents" },
    { envVar: "PACKDECK_GROK_SYSTEM_DIR", mode: "grok-system", read: (h) => h.grokSystem, fallback: (b) => b.grokSystem },
    { envVar: "PACKDECK_GEMINI_HOME", mode: "nullish", read: (h) => h.gemini, fallback: (b) => b.gemini },
    { envVar: "PACKDECK_GEMINI_CLI_HOME", mode: "nullish", read: (h) => h.geminiCli, fallback: (b) => b.geminiCli },
    { envVar: "GEMINI_CLI_HOME", mode: "gemini-cli-fallback", read: (h) => h.geminiCli, fallback: (b) => b.geminiCli },
    { envVar: "PACKDECK_CLAUDE_SKILLS", mode: "nullish", read: (h) => skillRootPath(h, "claude"), fallback: (b) => skillRootPath(b, "claude") },
    { envVar: "PACKDECK_AGENTS_SKILLS", mode: "nullish", read: (h) => skillRootPath(h, "agents"), fallback: (b) => skillRootPath(b, "agents") },
    { envVar: "PACKDECK_GROK_SKILLS", mode: "nullish", read: (h) => skillRootPath(h, "grok"), fallback: (b) => skillRootPath(b, "grok") },
    { envVar: "PACKDECK_CODEX_SKILLS", mode: "nullish", read: (h) => skillRootPath(h, "codex"), fallback: (b) => skillRootPath(b, "codex") },
    { envVar: "PACKDECK_GEMINI_SKILLS", mode: "nullish", read: (h) => skillRootPath(h, "gemini"), fallback: (b) => skillRootPath(b, "gemini") },
    { envVar: "PACKDECK_CURSOR_SKILLS", mode: "nullish", read: (h) => skillRootPath(h, "cursor"), fallback: (b) => skillRootPath(b, "cursor") },
    { envVar: "PACKDECK_CURSOR_SYSTEM_SKILLS", mode: "nullish", read: (h) => skillRootPath(h, "cursor-system"), fallback: (b) => skillRootPath(b, "cursor-system") },
    { envVar: "PACKDECK_PI_SKILLS", mode: "nullish", read: (h) => skillRootPath(h, "pi"), fallback: (b) => skillRootPath(b, "pi") },
    { envVar: "PACKDECK_COPILOT_SKILLS", mode: "nullish", read: (h) => skillRootPath(h, "copilot"), fallback: (b) => skillRootPath(b, "copilot") },
    { envVar: "PACKDECK_KIMI_SKILLS", mode: "nullish", read: (h) => skillRootPath(h, "kimi"), fallback: (b) => skillRootPath(b, "kimi") },
    { envVar: "PACKDECK_KIMI_CODE_SKILLS", mode: "nullish", read: (h) => skillRootPath(h, "kimi-code"), fallback: (b) => skillRootPath(b, "kimi-code") },
    { envVar: "PACKDECK_CONFIG_AGENTS_SKILLS", mode: "nullish", read: (h) => skillRootPath(h, "config-agents"), fallback: (b) => skillRootPath(b, "config-agents") },
    { envVar: "PACKDECK_OPENCODE_SKILLS", mode: "nullish", read: (h) => skillRootPath(h, "opencode"), fallback: (b) => skillRootPath(b, "opencode") },
  ];
  assert.equal(SINGLE_SPECS.length, 32);

  for (const platform of PLATFORMS) {
    for (const spec of SINGLE_SPECS) {
      const p1 = path.join(root, "p1", spec.envVar.toLowerCase());
      const p2 = path.join(root, "p2", spec.envVar.toLowerCase());
      for (const cs of CASING_CASES) {
        cases += 1;
        const label = `${platform}/${spec.envVar}/${cs.label}`;
        const input: NodeJS.ProcessEnv = { UNRELATED: "kept", ...cs.entries(spec.envVar, p1, p2) };
        const snapshot = { ...input };
        const actual = homesFromEnv(input, nonLoginFallback, platform);

        assert.deepEqual(input, snapshot, `${label}: input env must not be mutated`);
        const resolvedVar = platform === "win32" ? cs.win32(p1, p2) : cs.posix(p1, p2);
        const fallbackValue = spec.fallback(base);

        let expected: string | undefined;
        if (spec.mode === "or") {
          expected = resolvedVar || fallbackValue;
        } else if (spec.mode === "nullish") {
          expected = resolvedVar ?? fallbackValue;
        } else if (spec.mode === "gemini-cli-fallback") {
          expected = path.join(resolvedVar || nonLoginFallback, ".gemini");
        } else {
          const raw = resolvedVar !== undefined ? resolvedVar : fallbackValue;
          expected = raw ? raw : undefined;
        }

        assert.equal(spec.read(actual), expected, `${label}: field mismatch`);
        if (spec.derivedRootId) {
          assert.equal(skillRootPath(actual, spec.derivedRootId), path.join(expected!, "skills"), `${label}: derived skill root mismatch`);
        }
      }
    }
  }

  const PRECEDENCE_PAIRS = [
    { primary: "PACKDECK_CLAUDE_HOME", secondary: "CLAUDE_CONFIG_DIR", mode: "or" as const, read: (h: Homes) => h.claude, fallback: base.claude },
    { primary: "PACKDECK_CODEX_HOME", secondary: "CODEX_HOME", mode: "or" as const, read: (h: Homes) => h.codex, fallback: base.codex },
    { primary: "PACKDECK_GROK_HOME", secondary: "GROK_HOME", mode: "or" as const, read: (h: Homes) => h.grok, fallback: base.grok },
    { primary: "PACKDECK_PI_HOME", secondary: "PI_CODING_AGENT_DIR", mode: "or" as const, read: (h: Homes) => h.pi!, fallback: base.pi! },
    { primary: "PACKDECK_GEMINI_CLI_HOME", secondary: "GEMINI_CLI_HOME", mode: "gemini-cli" as const, read: (h: Homes) => h.geminiCli!, fallback: base.geminiCli! },
  ];
  const SECONDARY_CASES = SIMPLE_CASING_CASES.slice(0, 5);

  for (const platform of PLATFORMS) {
    for (const pair of PRECEDENCE_PAIRS) {
      const pVal = path.join(root, "primary", pair.primary.toLowerCase());
      const sVal = path.join(root, "secondary", pair.secondary.toLowerCase());
      for (const pc of SIMPLE_CASING_CASES) {
        for (const sc of SECONDARY_CASES) {
          cases += 1;
          const label = `${platform}/${pair.primary}+${pair.secondary}/${pc.label}/${sc.label}`;
          const input: NodeJS.ProcessEnv = {
            ...pc.entries(pair.primary, pVal, `${pVal}-alt`),
            ...sc.entries(pair.secondary, sVal, `${sVal}-alt`),
          };
          const snapshot = { ...input };
          const actual = homesFromEnv(input, nonLoginFallback, platform);
          assert.deepEqual(input, snapshot, `${label}: input env must not be mutated`);

          const pv = platform === "win32" ? pc.win32(pVal, `${pVal}-alt`) : pc.posix(pVal, `${pVal}-alt`);
          const sv = platform === "win32" ? sc.win32(sVal, `${sVal}-alt`) : sc.posix(sVal, `${sVal}-alt`);
          const expected = pair.mode === "or"
            ? (pv || sv || pair.fallback)
            : (pv ?? path.join(sv || nonLoginFallback, ".gemini"));
          assert.equal(pair.read(actual), expected, `${label}: precedence mismatch`);
        }
      }
    }
  }

  // PACKDECK_GROK_SYSTEM_DIR against mocked login home where POSIX defaultHomes sets grokSystem to /etc/grok.
  const loginGrokDefault = process.platform !== "win32" ? "/etc/grok" : undefined;
  for (const platform of PLATFORMS) {
    const p1 = path.join(root, "grok-sys-1");
    const p2 = path.join(root, "grok-sys-2");
    for (const cs of CASING_CASES) {
      cases += 1;
      const label = `${platform}/grokSystem-loginHome/${cs.label}`;
      const input: NodeJS.ProcessEnv = cs.entries("PACKDECK_GROK_SYSTEM_DIR", p1, p2);
      const actual = homesFromEnv(input, mockedLoginHome, platform);
      const resolvedVar = platform === "win32" ? cs.win32(p1, p2) : cs.posix(p1, p2);
      const raw = resolvedVar !== undefined ? resolvedVar : loginGrokDefault;
      assert.equal(actual.grokSystem, raw ? raw : undefined, `${label}: grokSystem override mismatch`);
    }
  }

  const DERIVED_PAIRS = [
    { id: "claude", homeVar: "PACKDECK_CLAUDE_HOME", skillsVar: "PACKDECK_CLAUDE_SKILLS" },
    { id: "codex", homeVar: "PACKDECK_CODEX_HOME", skillsVar: "PACKDECK_CODEX_SKILLS" },
    { id: "grok", homeVar: "PACKDECK_GROK_HOME", skillsVar: "PACKDECK_GROK_SKILLS" },
    { id: "pi", homeVar: "PACKDECK_PI_HOME", skillsVar: "PACKDECK_PI_SKILLS" },
    { id: "copilot", homeVar: "PACKDECK_COPILOT_HOME", skillsVar: "PACKDECK_COPILOT_SKILLS" },
    { id: "kimi", homeVar: "PACKDECK_KIMI_HOME", skillsVar: "PACKDECK_KIMI_SKILLS" },
    { id: "kimi-code", homeVar: "PACKDECK_KIMI_CODE_HOME", skillsVar: "PACKDECK_KIMI_CODE_SKILLS" },
    { id: "opencode", homeVar: "PACKDECK_OPENCODE_HOME", skillsVar: "PACKDECK_OPENCODE_SKILLS" },
    { id: "cursor", homeVar: "PACKDECK_CURSOR_HOME", skillsVar: "PACKDECK_CURSOR_SKILLS" },
    { id: "agents", homeVar: "PACKDECK_AGENTS_HOME", skillsVar: "PACKDECK_AGENTS_SKILLS" },
  ];
  const FOUR_CASES = [CASING_CASES[0], CASING_CASES[1], CASING_CASES[4], CASING_CASES[6]];
  for (const platform of PLATFORMS) {
    for (const pair of DERIVED_PAIRS) {
      const hVal = path.join(root, "derived-home", pair.id);
      const sVal = path.join(root, "explicit-skills", pair.id);
      for (const hc of FOUR_CASES) {
        for (const sc of FOUR_CASES) {
          cases += 1;
          const label = `${platform}/derived-${pair.id}/${hc.label}/${sc.label}`;
          const input: NodeJS.ProcessEnv = {
            ...hc.entries(pair.homeVar, hVal, `${hVal}-alt`),
            ...sc.entries(pair.skillsVar, sVal, `${sVal}-alt`),
          };
          const actual = homesFromEnv(input, nonLoginFallback, platform);
          const hv = platform === "win32" ? hc.win32(hVal, `${hVal}-alt`) : hc.posix(hVal, `${hVal}-alt`);
          const sv = platform === "win32" ? sc.win32(sVal, `${sVal}-alt`) : sc.posix(sVal, `${sVal}-alt`);
          const expected = sv ?? (hv ? path.join(hv, "skills") : skillRootPath(base, pair.id));
          assert.equal(skillRootPath(actual, pair.id), expected, `${label}: skill root mismatch`);
        }
      }
    }
  }

  assert.equal(cases, 2019);
});

// Bounded check for Formal Rule 2 (accountsHomeFromEnv, commandLimit, and PACKDECK_REGISTER_CLI in envOptions):
// - accountsHomeFromEnv: 3 platforms x 13 PACKDECK_ACCOUNTS_HOME states x 7 fallback env states = 273 cases
// - commandLimit: 3 platforms x (11 valid/empty/collision states + 8 invalid values x 7 casing states) = 201 cases
// - envOptions PACKDECK_REGISTER_CLI + accountsHome forwarding: 3 platforms x 14 register states x 4 accounts states = 168 cases
// Total: 642 cases on the real functions.
test("bounded check: accountsHomeFromEnv, commandLimit, and envOptions PACKDECK_REGISTER_CLI enforce Windows case-insensitive lookup and POSIX case sensitivity across 642 cases", (t) => {
  const root = scratchFolder(t, "packdeck-env-rules-bounded-");
  t.mock.method(os, "homedir", () => root);
  let cases = 0;

  const defaultAccountsFor = (platform: NodeJS.Platform): string =>
    platform === "win32"
      ? path.join(root, "AppData", "Local", "Packdeck", "accounts")
      : platform === "darwin"
        ? path.join(root, "Library", "Application Support", "Packdeck", "accounts")
        : path.join(root, ".local", "state", "packdeck", "accounts");

  const accA = path.join(root, "acc-a");
  const accB = path.join(root, "acc-b");
  const ACCOUNT_CASES: readonly {
    label: string;
    entries: NodeJS.ProcessEnv;
    win32: string | "throw" | undefined;
    posix: string | "throw" | undefined;
  }[] = [
    { label: "absent", entries: {}, win32: undefined, posix: undefined },
    { label: "upper-set", entries: { PACKDECK_ACCOUNTS_HOME: accA }, win32: accA, posix: accA },
    { label: "lower-set", entries: { packdeck_accounts_home: accA }, win32: accA, posix: undefined },
    { label: "mixed-set", entries: { Packdeck_Accounts_Home: accA }, win32: accA, posix: undefined },
    { label: "upper-empty", entries: { PACKDECK_ACCOUNTS_HOME: "" }, win32: "throw", posix: "throw" },
    { label: "lower-empty", entries: { packdeck_accounts_home: "" }, win32: "throw", posix: undefined },
    { label: "mixed-empty", entries: { Packdeck_Accounts_Home: "" }, win32: "throw", posix: undefined },
    { label: "upper-spaces", entries: { PACKDECK_ACCOUNTS_HOME: "   " }, win32: "throw", posix: "throw" },
    { label: "lower-spaces", entries: { packdeck_accounts_home: " \t " }, win32: "throw", posix: undefined },
    { label: "upper-empty-lower-set", entries: { PACKDECK_ACCOUNTS_HOME: "", packdeck_accounts_home: accA }, win32: "throw", posix: "throw" },
    { label: "upper-undefined-lower-set", entries: { PACKDECK_ACCOUNTS_HOME: undefined, packdeck_accounts_home: accA }, win32: accA, posix: undefined },
    { label: "lower-and-mixed-set", entries: { packdeck_accounts_home: accA, Packdeck_Accounts_Home: accB }, win32: accB, posix: undefined },
    { label: "lower-then-upper-set", entries: { packdeck_accounts_home: accA, PACKDECK_ACCOUNTS_HOME: accB }, win32: accB, posix: accB },
  ];

  const localA = path.join(root, "local-a");
  const localB = path.join(root, "local-b");
  const xdgA = path.join(root, "xdg-a");
  const xdgB = path.join(root, "xdg-b");
  const FALLBACK_CASES: readonly {
    label: string;
    entries: NodeJS.ProcessEnv;
    winLocal: string | undefined;
    linuxXdg: string | undefined;
  }[] = [
    { label: "none", entries: {}, winLocal: undefined, linuxXdg: undefined },
    { label: "upper", entries: { LOCALAPPDATA: localA, XDG_STATE_HOME: xdgA }, winLocal: localA, linuxXdg: xdgA },
    { label: "lower", entries: { localappdata: localA, xdg_state_home: xdgA }, winLocal: localA, linuxXdg: undefined },
    { label: "mixed", entries: { LocalAppData: localA, Xdg_State_Home: xdgA }, winLocal: localA, linuxXdg: undefined },
    { label: "upper-empty-lower-set", entries: { LOCALAPPDATA: "", localappdata: localA, XDG_STATE_HOME: "", xdg_state_home: xdgA }, winLocal: undefined, linuxXdg: undefined },
    { label: "upper-undefined-lower-set", entries: { LOCALAPPDATA: undefined, localappdata: localA, XDG_STATE_HOME: undefined, xdg_state_home: xdgA }, winLocal: localA, linuxXdg: undefined },
    { label: "lower-and-mixed", entries: { localappdata: localA, LocalAppData: localB, xdg_state_home: xdgA, Xdg_State_Home: xdgB }, winLocal: localB, linuxXdg: undefined },
  ];

  for (const platform of PLATFORMS) {
    for (const ac of ACCOUNT_CASES) {
      for (const fb of FALLBACK_CASES) {
        cases += 1;
        const label = `accounts/${platform}/${ac.label}/${fb.label}`;
        const input: NodeJS.ProcessEnv = { ...fb.entries, ...ac.entries };
        const snapshot = { ...input };
        const expectedOverride = platform === "win32" ? ac.win32 : ac.posix;

        if (expectedOverride === "throw") {
          assert.throws(
            () => accountsHomeFromEnv(input, platform, root),
            (err) => err instanceof PackdeckError && /PACKDECK_ACCOUNTS_HOME is set but empty/.test(err.message),
            label,
          );
          assert.deepEqual(input, snapshot, `${label}: input mutated`);
          continue;
        }

        const actual = accountsHomeFromEnv(input, platform, root);
        assert.deepEqual(input, snapshot, `${label}: input mutated`);
        const expected = expectedOverride !== undefined
          ? path.resolve(expectedOverride)
          : platform === "win32"
            ? path.join(fb.winLocal || path.join(root, "AppData", "Local"), "Packdeck", "accounts")
            : platform === "darwin"
              ? path.join(root, "Library", "Application Support", "Packdeck", "accounts")
              : path.join(fb.linuxXdg || path.join(root, ".local", "state"), "packdeck", "accounts");
        assert.equal(actual, expected, label);
      }
    }
  }

  for (const platform of PLATFORMS) {
    for (const cs of CASING_CASES) {
      cases += 1;
      const label = `limit-valid/${platform}/${cs.label}`;
      const input: NodeJS.ProcessEnv = cs.entries("PACKDECK_COMMAND_TIMEOUT_MS", "2500", "4500");
      const snapshot = { ...input };
      const actual = commandLimit(input, platform);
      assert.deepEqual(input, snapshot, `${label}: input mutated`);
      const resolved = platform === "win32" ? cs.win32("2500", "4500") : cs.posix("2500", "4500");
      const expectedTimeout = resolved === undefined || resolved === "" ? 300_000 : Number(resolved);
      assert.deepEqual(actual, { timeout: expectedTimeout, killSignal: "SIGKILL" }, label);
    }

    const INVALID_VALUES = ["0", "-5", "1.5", "abc", "10s", " 100", "1e3", "99999999999999999999"];
    for (const bad of INVALID_VALUES) {
      const invalidCases: readonly {
        label: string;
        entries: NodeJS.ProcessEnv;
        win32: number | "throw";
        posix: number | "throw";
      }[] = [
        { label: "upper", entries: { PACKDECK_COMMAND_TIMEOUT_MS: bad }, win32: "throw", posix: "throw" },
        { label: "lower", entries: { packdeck_command_timeout_ms: bad }, win32: "throw", posix: 300_000 },
        { label: "mixed", entries: { Packdeck_Command_Timeout_Ms: bad }, win32: "throw", posix: 300_000 },
        { label: "upper-empty-lower-bad", entries: { PACKDECK_COMMAND_TIMEOUT_MS: "", packdeck_command_timeout_ms: bad }, win32: 300_000, posix: 300_000 },
        { label: "upper-undefined-lower-bad", entries: { PACKDECK_COMMAND_TIMEOUT_MS: undefined, packdeck_command_timeout_ms: bad }, win32: "throw", posix: 300_000 },
        { label: "lower-valid-mixed-bad", entries: { packdeck_command_timeout_ms: "2500", Packdeck_Command_Timeout_Ms: bad }, win32: "throw", posix: 300_000 },
        { label: "upper-valid-lower-bad", entries: { packdeck_command_timeout_ms: bad, PACKDECK_COMMAND_TIMEOUT_MS: "2500" }, win32: 2500, posix: 2500 },
      ];
      for (const ic of invalidCases) {
        cases += 1;
        const label = `limit-invalid/${platform}/${bad}/${ic.label}`;
        const snapshot = { ...ic.entries };
        const expected = platform === "win32" ? ic.win32 : ic.posix;
        if (expected === "throw") {
          assert.throws(
            () => commandLimit(ic.entries, platform),
            (err) => err instanceof PackdeckError && /PACKDECK_COMMAND_TIMEOUT_MS/.test(err.message),
            label,
          );
        } else {
          assert.deepEqual(commandLimit(ic.entries, platform), { timeout: expected, killSignal: "SIGKILL" }, label);
        }
        assert.deepEqual(ic.entries, snapshot, `${label}: input mutated`);
      }
    }
  }

  const homes = defaultHomes(root);
  const REGISTER_CASES: readonly {
    label: string;
    entries: NodeJS.ProcessEnv;
    win32Register: boolean;
    posixRegister: boolean;
  }[] = [
    { label: "absent", entries: {}, win32Register: true, posixRegister: true },
    { label: "upper-0", entries: { PACKDECK_REGISTER_CLI: "0" }, win32Register: false, posixRegister: false },
    { label: "lower-0", entries: { packdeck_register_cli: "0" }, win32Register: false, posixRegister: true },
    { label: "mixed-0", entries: { Packdeck_Register_Cli: "0" }, win32Register: false, posixRegister: true },
    { label: "upper-1", entries: { PACKDECK_REGISTER_CLI: "1" }, win32Register: true, posixRegister: true },
    { label: "lower-1", entries: { packdeck_register_cli: "1" }, win32Register: true, posixRegister: true },
    { label: "mixed-1", entries: { Packdeck_Register_Cli: "1" }, win32Register: true, posixRegister: true },
    { label: "upper-empty", entries: { PACKDECK_REGISTER_CLI: "" }, win32Register: true, posixRegister: true },
    { label: "lower-empty", entries: { packdeck_register_cli: "" }, win32Register: true, posixRegister: true },
    { label: "upper-1-lower-0", entries: { PACKDECK_REGISTER_CLI: "1", packdeck_register_cli: "0" }, win32Register: true, posixRegister: true },
    { label: "upper-0-lower-1", entries: { PACKDECK_REGISTER_CLI: "0", packdeck_register_cli: "1" }, win32Register: false, posixRegister: false },
    { label: "upper-undefined-lower-0", entries: { PACKDECK_REGISTER_CLI: undefined, packdeck_register_cli: "0" }, win32Register: false, posixRegister: true },
    { label: "lower-1-mixed-0", entries: { packdeck_register_cli: "1", Packdeck_Register_Cli: "0" }, win32Register: false, posixRegister: true },
    { label: "lower-0-mixed-1", entries: { packdeck_register_cli: "0", Packdeck_Register_Cli: "1" }, win32Register: true, posixRegister: true },
  ];
  const ENV_ACCOUNTS_CASES: readonly {
    label: string;
    entries: NodeJS.ProcessEnv;
    expected: (platform: NodeJS.Platform) => string;
  }[] = [
    {
      label: "lower-accounts-override",
      entries: { packdeck_accounts_home: accA },
      expected: (p) => (p === "win32" ? path.resolve(accA) : defaultAccountsFor(p)),
    },
    {
      label: "mixed-localappdata",
      entries: { LocalAppData: localA },
      expected: (p) => (p === "win32" ? path.join(localA, "Packdeck", "accounts") : defaultAccountsFor(p)),
    },
    {
      label: "upper-accounts-override",
      entries: { PACKDECK_ACCOUNTS_HOME: accB },
      expected: () => path.resolve(accB),
    },
    {
      label: "none",
      entries: {},
      expected: (p) => defaultAccountsFor(p),
    },
  ];

  for (const platform of PLATFORMS) {
    for (const rc of REGISTER_CASES) {
      for (const ec of ENV_ACCOUNTS_CASES) {
        cases += 1;
        const label = `envOptions/${platform}/${rc.label}/${ec.label}`;
        const input: NodeJS.ProcessEnv = { PATH: "/standin/bin", ...rc.entries, ...ec.entries };
        const snapshot = { ...input };
        const opts = envOptions(input, homes, { singleSkillSwitch: "off" }, undefined, noopWorker, platform);

        assert.deepEqual(input, snapshot, `${label}: input mutated`);
        const expectedRegister = platform === "win32" ? rc.win32Register : rc.posixRegister;
        assert.equal(opts.registerWithCli, expectedRegister, `${label}: registerWithCli mismatch`);
        assert.equal(Boolean(opts.runner), expectedRegister, `${label}: runner presence mismatch`);
        assert.equal(opts.accountsHome, ec.expected(platform), `${label}: accountsHome platform forwarding mismatch`);
      }
    }
  }

  assert.equal(cases, 642);
});

test("live s1 & s4: engineFromEnv with copied lowercase Windows env uses custom homes, accounts folder, and packdeck_register_cli end-to-end", { skip: process.platform === "win32" && "POSIX shell stand-ins" }, (t) => {
  const root = scratchFolder(t, "packdeck-win-env-e2e-");
  const fallbackHome = path.join(root, "fallback-home");
  const fallbackClaude = path.join(fallbackHome, ".claude");
  const fallbackCodex = path.join(fallbackHome, ".codex");
  fs.mkdirSync(fallbackClaude, { recursive: true });
  fs.mkdirSync(fallbackCodex, { recursive: true });
  t.mock.method(os, "homedir", () => fallbackHome);

  const customPackdeck = path.join(root, "custom-packdeck");
  const customClaude = path.join(root, "custom-claude");
  const customCodex = path.join(root, "custom-codex");
  const customGemini = path.join(root, "custom-gemini");
  const customGrok = path.join(root, "custom-grok");
  const customAccounts = path.join(root, "custom-accounts");
  fs.mkdirSync(customClaude, { recursive: true });
  fs.mkdirSync(customCodex, { recursive: true });

  const { bin, readCalls } = writePosixStandIns(root, ["claude", "codex"]);
  const baseEnv: NodeJS.ProcessEnv = {
    ...stripAgentEnv(process.env),
    HOME: fallbackHome,
    USERPROFILE: fallbackHome,
    PATH: standInPath(bin),
  };

  // Pre-created empty fallback .claude and .codex catch any regression that falls back from custom lowercase homes.
  openAccounts(customAccounts, customPackdeck).save({
    route: "grok",
    access: "tok-e2e",
    refresh: "ref-e2e",
    expires: Date.now() + 60_000,
    label: "win-e2e@example.test",
    connectedAt: Date.now(),
  });
  const winCopiedEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    packdeck_home: customPackdeck,
    Packdeck_Claude_Home: customClaude,
    packdeck_codex_home: customCodex,
    packdeck_gemini_home: customGemini,
    packdeck_grok_home: customGrok,
    packdeck_grok_system_dir: "",
    packdeck_accounts_home: customAccounts,
    packdeck_register_cli: "1",
  };
  const winEngine = engineFromEnv(winCopiedEnv, undefined, noopWorker, "win32");
  assert.deepEqual(
    winEngine.accounts().map((account) => ({ route: account.route, label: account.label })),
    [{ route: "grok", label: "win-e2e@example.test" }],
    "win32 engine must read accounts from lowercase packdeck_accounts_home",
  );
  const pack = winEngine.add(toolkit);
  winEngine.createProfile("Work");
  winEngine.addToProfile("Work", pack.id);
  const winReport = winEngine.on("Work");

  assert.ok(winReport.commands.length > 0, "win32 engine with packdeck_register_cli=1 must invoke agent CLIs");
  assert.ok(fs.existsSync(path.join(customPackdeck, "profiles.json")), "profiles must be written inside custom packdeck_home");
  assert.ok(fs.readdirSync(customClaude).length > 0, "custom Claude home must receive switch files");
  assert.ok(fs.readdirSync(customCodex).length > 0, "custom Codex home must receive switch files");
  assert.equal(fs.existsSync(path.join(fallbackHome, ".packdeck")), false, "fallback ~/.packdeck must stay untouched");
  assert.deepEqual(fs.readdirSync(fallbackClaude), [], "fallback ~/.claude must stay empty");
  assert.deepEqual(fs.readdirSync(fallbackCodex), [], "fallback ~/.codex must stay empty");

  const claudeWinCalls = readCalls("claude");
  const codexWinCalls = readCalls("codex");
  assert.ok(claudeWinCalls.length >= 1, "stand-in claude must be invoked");
  assert.ok(codexWinCalls.length >= 1, "stand-in codex must be invoked");
  for (const call of claudeWinCalls) {
    assert.equal(call.env.CLAUDE_CONFIG_DIR, path.resolve(customClaude));
  }
  for (const call of codexWinCalls) {
    assert.equal(call.env.CODEX_HOME, fs.realpathSync.native(customCodex));
  }

  const claudeCountBefore = claudeWinCalls.length;
  const codexCountBefore = codexWinCalls.length;
  const winNoCliEngine = engineFromEnv({ ...winCopiedEnv, packdeck_register_cli: "0" }, undefined, noopWorker, "win32");
  const noCliReport = winNoCliEngine.off("Work");
  assert.deepEqual(noCliReport.commands, []);
  assert.equal(readCalls("claude").length, claudeCountBefore);
  assert.equal(readCalls("codex").length, codexCountBefore);

  // Settings-unread proxy must also forward platform so recovery after damaged settings.json keeps custom lowercase homes.
  const brokenPackdeck = path.join(root, "broken-packdeck");
  fs.mkdirSync(brokenPackdeck, { recursive: true });
  const settingsFile = path.join(brokenPackdeck, "settings.json");
  fs.writeFileSync(settingsFile, "{broken");
  const unreadEngine = engineFromEnv({ ...winCopiedEnv, packdeck_home: brokenPackdeck, packdeck_register_cli: "0" }, undefined, noopWorker, "win32");
  assert.throws(() => unreadEngine.status());
  fs.writeFileSync(settingsFile, JSON.stringify({ singleSkillSwitch: "on" }) + "\n");
  assert.equal(unreadEngine.status().singleSkillSwitch, "on");

  const linuxEngine = engineFromEnv(
    {
      ...baseEnv,
      PACKDECK_GROK_SYSTEM_DIR: "",
      packdeck_home: path.join(root, "ignored-packdeck"),
      packdeck_claude_home: path.join(root, "ignored-claude"),
      packdeck_codex_home: path.join(root, "ignored-codex"),
      packdeck_accounts_home: customAccounts,
      packdeck_register_cli: "0",
    },
    undefined,
    noopWorker,
    "linux",
  );
  assert.deepEqual(linuxEngine.accounts(), [], "linux must ignore lowercase packdeck_accounts_home");
  const linuxPack = linuxEngine.add(toolkit);
  linuxEngine.createProfile("Posix");
  linuxEngine.addToProfile("Posix", linuxPack.id);
  const linuxReport = linuxEngine.on("Posix");
  assert.ok(linuxReport.commands.length > 0, "linux must ignore lowercase packdeck_register_cli=0");
  assert.ok(fs.existsSync(path.join(fallbackHome, ".packdeck", "profiles.json")), "linux must ignore lowercase packdeck_home");
  assert.ok(fs.readdirSync(fallbackClaude).length > 0, "linux must write into fallback ~/.claude");
  assert.equal(fs.existsSync(path.join(root, "ignored-packdeck")), false);
  assert.ok(readCalls("claude").length > claudeCountBefore);
  assert.ok(readCalls("codex").length > codexCountBefore);
});

test("live s2: accountsHomeFromEnv resolves lowercase override and LocalAppData on win32 for real openAccounts store", (t) => {
  const root = scratchFolder(t, "packdeck-win-accounts-live-");
  const library = path.join(root, "library");
  const customAccounts = path.join(root, "custom-accounts");
  const localAppData = path.join(root, "local-appdata");
  fs.mkdirSync(library, { recursive: true });

  const resolvedOverride = accountsHomeFromEnv({ packdeck_accounts_home: customAccounts }, "win32", root);
  assert.equal(resolvedOverride, path.resolve(customAccounts));
  const store1 = openAccounts(resolvedOverride, library);
  store1.save({ route: "grok", access: "tok-a", refresh: "ref-a", expires: Date.now() + 60_000, connectedAt: Date.now() });
  assert.equal(store1.read("grok")?.access, "tok-a");
  assert.ok(fs.existsSync(path.join(customAccounts, "grok.json")));

  const resolvedLocal = accountsHomeFromEnv({ LocalAppData: localAppData }, "win32", root);
  assert.equal(resolvedLocal, path.join(localAppData, "Packdeck", "accounts"));
  const store2 = openAccounts(resolvedLocal, library);
  store2.save({ route: "grok", access: "tok-b", refresh: "ref-b", expires: Date.now() + 60_000, connectedAt: Date.now() });
  assert.equal(store2.read("grok")?.access, "tok-b");
  assert.ok(fs.existsSync(path.join(localAppData, "Packdeck", "accounts", "grok.json")));
});

test("live s3: commandLimit and commandRunner enforce lowercase packdeck_command_timeout_ms on win32 and ignore it on linux", { skip: process.platform === "win32" && "POSIX shell stand-ins" }, (t) => {
  const root = scratchFolder(t, "packdeck-win-limit-live-");
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.packdeck, { recursive: true });
  t.mock.method(os, "homedir", () => root);

  const slowBin = writePosixSleepStandIn(root, "slow", 2_000);
  const quickBin = writePosixSleepStandIn(root, "quick", 50);

  const baseEnv: NodeJS.ProcessEnv = {
    ...stripAgentEnv(process.env),
    HOME: root,
    USERPROFILE: root,
    PACKDECK_GROK_SYSTEM_DIR: "",
  };

  const timedOut = commandRunner(
    { ...baseEnv, PATH: standInPath(slowBin), packdeck_command_timeout_ms: "200" },
    homes,
    "win32",
  ).run("slow", []);
  assert.equal(timedOut.code, 1);
  assert.match(timedOut.stderr, /ETIMEDOUT/);

  assert.throws(
    () => engineFromEnv({ ...baseEnv, Packdeck_Command_Timeout_Ms: "0" }, undefined, noopWorker, "win32"),
    (err) => err instanceof PackdeckError && /PACKDECK_COMMAND_TIMEOUT_MS/.test(err.message),
  );

  // 1 ms would kill any spawned Node stand-in if POSIX mistakenly honored lowercase packdeck_command_timeout_ms.
  const posixResult = commandRunner(
    { ...baseEnv, PATH: standInPath(quickBin), packdeck_command_timeout_ms: "1" },
    homes,
    "linux",
  ).run("quick", []);
  assert.equal(posixResult.code, 0, posixResult.stderr);
  assert.equal(posixResult.stdout.trim(), "done");

  const linuxEngine = engineFromEnv({ ...baseEnv, Packdeck_Command_Timeout_Ms: "0", PACKDECK_HOME: homes.packdeck }, undefined, noopWorker, "linux");
  assert.equal(linuxEngine.status().singleSkillSwitch, "off");
});
