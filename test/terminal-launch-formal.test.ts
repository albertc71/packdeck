// Formal verification checks for Packdeck's "Test in terminal" launch gate and cross-platform
// command/wrapper quoting invariants:
//   Rule 1 (bounded check): terminal launch is allowed if and only if confirmation, exact
//     preview-hash match, detected CLI, detected native terminal, valid existing workspace dir,
//     and non-empty NUL-free command all hold, and every single-field mutation changes the hash.
//   Rule 2 (seeded property test): generated commands stay single-line and POSIX quoting
//     round-trips arbitrary prompt bytes through /bin/sh without expansion or injection;
//     Windows PowerShell EncodedCommand decodes verbatim; macOS osascript argv never
//     interpolates cwd or command into AppleScript source.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildHarnessArgv,
  buildNativeTerminalSpawnPlan,
  buildTerminalLaunchPreview,
  computeLaunchPreviewHash,
  evaluateTerminalLaunchGate,
  executeTerminalLaunch,
  formatShellCommand,
  quotePosixArg,
  TERMINAL_HARNESS_IDS,
  type NativeTerminalInfo,
  type TerminalHarnessId,
  type TerminalSpawnFn,
} from "../src/terminal-launch.ts";

// Deterministic PRNG (Mulberry32) for fixed-seed property testing without external packages.
function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NASTY_FRAGMENTS = [
  "'",
  '"',
  "`",
  "\\",
  "$HOME",
  "$(id)",
  "${PATH}",
  "`whoami`",
  ";",
  "|",
  "&&",
  "||",
  ">",
  "<",
  "\n",
  "\r",
  "\t",
  " ",
  "  ",
  "--flag",
  "-x",
  "~root",
  "O'Brien",
  "café",
  "日本語",
  "a=b",
  "foo*bar?",
  "[a-z]",
  "{1,2}",
  "#comment",
  "!bang",
  "()",
  "''",
  '""',
];

function randomNastyString(next: () => number, minParts = 0, maxParts = 8): string {
  const count = minParts + Math.floor(next() * (maxParts - minParts + 1));
  let out = "";
  for (let i = 0; i < count; i += 1) {
    out += NASTY_FRAGMENTS[Math.floor(next() * NASTY_FRAGMENTS.length)];
  }
  return out;
}

test("Formal Rule 1 (bounded check): launch gate requires every safety condition across all 288 state combinations", async (t) => {
  // Exhaustive Cartesian product over all 6 gate inputs:
  // confirmed (2) x previewHashMatches (2) x cliDetected (2) x terminalDetected (2) x cwdValid (2) x commandState (9) = 288
  const commandCases: Array<{ value: string; valid: boolean }> = [
    { value: "claude 'test'", valid: true },
    { value: "agy -i 'test'", valid: true },
    { value: "", valid: false },
    { value: "   \t  ", valid: false },
    { value: "claude\0bad", valid: false },
    { value: "\0", valid: false },
    { value: "x".repeat(32 * 1024), valid: true },
    { value: "x".repeat(32 * 1024 + 1), valid: false },
    { value: "grok 'ok'", valid: true },
  ];

  let checked = 0;
  let allowedCount = 0;
  for (const confirmed of [false, true]) {
    for (const previewHashMatches of [false, true]) {
      for (const cliDetected of [false, true]) {
        for (const terminalDetected of [false, true]) {
          for (const cwdValid of [false, true]) {
            for (const cmdCase of commandCases) {
              const verdict = evaluateTerminalLaunchGate({
                confirmed,
                previewHashMatches,
                cliDetected,
                terminalDetected,
                cwdValid,
                command: cmdCase.value,
              });
              const expected =
                confirmed &&
                previewHashMatches &&
                cliDetected &&
                terminalDetected &&
                cwdValid &&
                cmdCase.valid;
              assert.equal(
                verdict.allowed,
                expected,
                `gate mismatch at confirmed=${confirmed} hash=${previewHashMatches} cli=${cliDetected} term=${terminalDetected} cwd=${cwdValid} cmdValid=${cmdCase.valid}`,
              );
              if (expected) {
                assert.equal(verdict.reason, null);
                allowedCount += 1;
              } else {
                assert.ok(typeof verdict.reason === "string" && verdict.reason.length > 0);
              }
              checked += 1;
            }
          }
        }
      }
    }
  }
  assert.equal(checked, 288);
  assert.equal(allowedCount, 4); // only the 4 valid command cases with all 5 booleans true

  // Exercise real executeTerminalLaunch across every rejection axis + single-field hash mutations
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-formal-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const validDir = path.join(root, "ws");
  fs.mkdirSync(validDir);
  const notADir = path.join(root, "plain.txt");
  fs.writeFileSync(notADir, "hello");
  const missingDir = path.join(root, "does-not-exist");

  let spawnCount = 0;
  const spySpawn: TerminalSpawnFn = () => {
    spawnCount += 1;
    const em = new EventEmitter();
    queueMicrotask(() => em.emit("spawn"));
    return Object.assign(em, { pid: 9999, unref: () => undefined });
  };

  const makeOpts = (overrides: Record<string, unknown> = {}) => ({
    platform: "linux" as const,
    env: { PATH: "/usr/bin", SHELL: "/bin/bash" },
    isExecutable: (p: string) =>
      p === "/usr/bin/claude" || p === "/usr/bin/grok" || p === "/usr/bin/xdg-terminal-exec" || p === "/usr/bin/foot" || p === "/bin/bash",
    realpathSync: (p: string) => p,
    targetInfo: { kind: "skill" as const, id: "installed:claude:s1", name: "s1", harnesses: ["claude"] },
    harness: "claude",
    cwd: validDir,
    ...overrides,
  });

  const baseline = buildTerminalLaunchPreview(makeOpts());
  assert.equal(baseline.canLaunch, true);

  // Every failure axis must refuse and never spawn
  const badAttempts: Array<Record<string, unknown>> = [
    { confirmed: false, previewHash: baseline.previewHash },
    { confirmed: true, previewHash: undefined },
    { confirmed: true, previewHash: "0".repeat(64) },
    { confirmed: true, previewHash: baseline.previewHash, harness: "grok" }, // hash mismatch after harness change
    { confirmed: true, previewHash: baseline.previewHash, command: "claude 'mutated'" }, // hash mismatch after cmd change
    { confirmed: true, previewHash: baseline.previewHash, terminalId: "foot" }, // hash mismatch after terminal change
    { confirmed: true, previewHash: baseline.previewHash, harness: "copilot" }, // absent CLI
    { confirmed: true, previewHash: baseline.previewHash, cwd: missingDir }, // missing cwd
    { confirmed: true, previewHash: baseline.previewHash, cwd: notADir }, // file as cwd
    {
      confirmed: true,
      previewHash: computeLaunchPreviewHash({ harness: "claude", command: baseline.command, cwd: validDir, terminalId: null }),
      isExecutable: (p: string) => p === "/usr/bin/claude" || p === "/bin/bash", // no native terminal
    },
    {
      confirmed: true,
      previewHash: computeLaunchPreviewHash({ harness: "claude", command: "   ", cwd: validDir, terminalId: "xdg-terminal-exec" }),
      command: "   ",
    },
  ];

  for (const attempt of badAttempts) {
    await assert.rejects(() => executeTerminalLaunch({ ...makeOpts(), ...attempt, spawnFn: spySpawn }));
  }
  assert.equal(spawnCount, 0, "no rejected attempt may ever invoke spawn");

  // Only the exact confirmed + matching previewHash call succeeds
  const ok = await executeTerminalLaunch({
    ...makeOpts(),
    confirmed: true,
    previewHash: baseline.previewHash,
    spawnFn: spySpawn,
  });
  assert.equal(ok.launched, true);
  assert.equal(spawnCount, 1);
});

test("Formal Rule 2 (seeded property test): quoting and cross-platform spawn plans preserve arguments without injection", () => {
  const SEED = 0x5041434b; // "PACK"
  const CASES = Number(process.env.PACKDECK_FORMAL_CASES || "200");
  const next = createPrng(SEED);

  const winWt: NativeTerminalInfo = {
    id: "windows-terminal",
    label: "Windows Terminal",
    short: "Windows Terminal",
    executable: "C:\\WindowsApps\\wt.exe",
    platform: "win32",
  };
  const winPwsh: NativeTerminalInfo = {
    id: "pwsh",
    label: "PowerShell 7",
    short: "PowerShell 7",
    executable: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    platform: "win32",
  };
  const macIterm: NativeTerminalInfo = {
    id: "iterm2",
    label: "iTerm2",
    short: "iTerm2",
    executable: "/usr/bin/osascript",
    platform: "darwin",
  };
  const macTerm: NativeTerminalInfo = {
    id: "apple-terminal",
    label: "Terminal.app",
    short: "Terminal",
    executable: "/usr/bin/osascript",
    platform: "darwin",
  };

  // Batch POSIX round-trip checks through real bash (same shell used by buildNativeTerminalSpawnPlan)
  // to verify byte-for-byte argv preservation with zero variable expansion or command substitution.
  const posixShell = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
  const roundTripInputs: Array<{ harness: TerminalHarnessId; prompt: string; cwd: string }> = [];

  for (let i = 0; i < CASES; i += 1) {
    const harness = TERMINAL_HARNESS_IDS[i % TERMINAL_HARNESS_IDS.length];
    const prompt = i === 0 ? "" : i === 1 ? "--dangerously-skip-permissions" : randomNastyString(next, 1, 7);
    const cwd = `/tmp/ws-${i}-${randomNastyString(next, 0, 3).replace(/[\r\n\0/]/g, "_")}`;
    roundTripInputs.push({ harness, prompt, cwd });

    const argv = buildHarnessArgv(harness, prompt);
    const posixCmd = formatShellCommand(argv, "linux");
    const winCmd = formatShellCommand(argv, "win32");

    // Invariant A: generated commands are always single-line with zero literal CR/LF or NUL
    assert.ok(!/[\r\n\0]/.test(posixCmd), `POSIX command contains line break/NUL at case ${i}`);
    assert.ok(!/[\r\n\0]/.test(winCmd), `PowerShell command contains line break/NUL at case ${i}`);

    // Invariant B: Windows wt.exe & pwsh use Base64 UTF-16LE -EncodedCommand preserving exact cwd and command
    const wtPlan = buildNativeTerminalSpawnPlan(winWt, cwd, winCmd, { platform: "win32", terminals: [winWt, winPwsh] });
    const encIdx = wtPlan.args.indexOf("-EncodedCommand");
    assert.ok(encIdx >= 0);
    assert.match(wtPlan.args[encIdx + 1], /^[A-Za-z0-9+/=]+$/);
    const decoded = Buffer.from(wtPlan.args[encIdx + 1], "base64").toString("utf16le");
    assert.equal(decoded, `Set-Location -LiteralPath '${cwd.replace(/'/g, "''")}'\n${winCmd}`);
    // wt.exe args never pass raw user command outside the base64 payload
    for (let a = 0; a < wtPlan.args.length; a += 1) {
      if (a === encIdx + 1) continue;
      if (a === 1) continue; // -d <cwd>
      assert.ok(!wtPlan.args[a].includes(winCmd) || winCmd.length <= 4);
    }

    // Invariant C: macOS osascript passes command strictly after "--", never interpolated into -e source
    for (const term of [macIterm, macTerm]) {
      const macPlan = buildNativeTerminalSpawnPlan(term, cwd, posixCmd, { platform: "darwin" });
      const sep = macPlan.args.indexOf("--");
      assert.equal(sep, macPlan.args.length - 2);
      const sourceArgs = macPlan.args.slice(0, sep).join("\n");
      assert.ok(!sourceArgs.includes(cwd), `macOS AppleScript interpolated cwd at case ${i}`);
      assert.ok(!sourceArgs.includes(posixCmd), `macOS AppleScript interpolated command at case ${i}`);
      assert.equal(macPlan.args[sep + 1], `cd -- ${quotePosixArg(cwd)} && ${posixCmd}`);
    }
  }

  // Invariant D: Real POSIX shell evaluation round-trips every generated argv byte-for-byte
  // Replace binary token with a safe POSIX function call that prints each arg NUL-delimited.
  const harnessNames = new Set(TERMINAL_HARNESS_IDS.map((id) => buildHarnessArgv(id, "")[0]));
  const fnDefs = [...harnessNames].map((bin) => `${bin}() { printf '%s\\0' "${bin}" "$@"; printf '\\37'; }`).join("\n");
  const scriptLines = [fnDefs];
  const expectedArgvs: string[][] = [];
  for (const item of roundTripInputs) {
    const argv = buildHarnessArgv(item.harness, item.prompt);
    expectedArgvs.push(argv);
    scriptLines.push(formatShellCommand(argv, "linux"));
  }
  const stdout = execFileSync(posixShell, ["-s"], {
    input: scriptLines.join("\n") + "\n",
    encoding: "utf8",
    env: { HOME: "/should-not-expand", PATH: "/usr/bin:/bin" },
    maxBuffer: 32 * 1024 * 1024,
  });
  const records = stdout.split("\x1f");
  // Trailing empty element after final record separator
  assert.equal(records.length - 1, expectedArgvs.length);
  for (let i = 0; i < expectedArgvs.length; i += 1) {
    const parts = records[i].split("\0");
    // Trailing empty element after final NUL
    const actualArgv = parts.slice(0, -1);
    assert.deepEqual(actualArgv, expectedArgvs[i], `POSIX shell round-trip mismatch at case ${i} (prompt=${JSON.stringify(roundTripInputs[i].prompt)})`);
  }
});
