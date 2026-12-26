// Formal verification checks for Packdeck's "Test in terminal" launch gate and cross-platform
// command/wrapper quoting invariants:
//   Rule 1 (bounded check): terminal launch is allowed if and only if confirmation, exact
//     preview-hash match, detected CLI, detected native terminal, valid existing workspace dir,
//     and non-empty NUL-free command all hold, and every single-field mutation changes the hash.
//   Rule 2 (seeded property test): generated commands stay single-line; POSIX quoting and macOS
//     osascript command lines round-trip both cwd and argv byte-for-byte through the real POSIX
//     shell (/bin/bash when present, else /bin/sh) without expansion or injection; Windows
//     PowerShell -EncodedCommand payloads (wt.exe and standalone Start-Process wrapper) decode
//     and parse back to the exact cwd and argv under an independent PowerShell literal lexer;
//     and macOS osascript never interpolates cwd or command into AppleScript source.

//   Rule 3 (bounded check): on macOS and Linux, harness CLI detection ignores relative PATH and
//     HOME entries, prefers an executable on PATH in PATH order, and otherwise returns the first
//     executable found across ~/.local/bin and that platform's Homebrew/local bin folders (never
//     probing Linuxbrew on macOS or POSIX fallback folders on Windows).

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
  detectHarnessClis,
  evaluateTerminalLaunchGate,
  executeTerminalLaunch,
  formatShellCommand,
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
  "\u2018",
  "\u2019",
  "\u201a",
  "\u201b",
  "\u201c",
  "\u201d",
  "\u201e",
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
  "--",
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

// Independent PowerShell literal-token lexer/evaluator used as an oracle separate from quotePowerShellArg.
// Enforces PowerShell's real delimiter rules: U+2018-U+201B terminate single-quoted strings unless
// escaped, U+201C-U+201E terminate double-quoted strings unless escaped, unescaped $ expands, and bare `--`
// is consumed as end-of-options.
function parsePowerShellCommandTokens(line: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    while (i < n && line[i] === " ") i += 1;
    if (i >= n) break;
    const ch = line[i];
    if (ch === "'") {
      i += 1;
      let val = "";
      let closed = false;
      while (i < n) {
        const c = line[i];
        if (/[\u2018-\u201b]/.test(c)) {
          throw new Error(`Unescaped Unicode single-quote delimiter U+${c.charCodeAt(0).toString(16)} inside single-quoted PowerShell literal`);
        }
        if (c === "'") {
          if (i + 1 < n && line[i + 1] === "'") {
            val += "'";
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        val += c;
        i += 1;
      }
      if (!closed) throw new Error(`Unterminated PowerShell single-quoted literal in: ${line}`);
      tokens.push(val);
    } else if (ch === '"') {
      i += 1;
      let val = "";
      let closed = false;
      while (i < n) {
        const c = line[i];
        if (/[\u201c-\u201e]/.test(c)) {
          throw new Error(`Unescaped Unicode double-quote delimiter U+${c.charCodeAt(0).toString(16)} inside double-quoted PowerShell literal`);
        }
        if (c === "`") {
          if (i + 1 >= n) throw new Error("Dangling backtick in PowerShell double-quoted literal");
          const nxt = line[i + 1];
          if (nxt === "n") val += "\n";
          else if (nxt === "r") val += "\r";
          else if (nxt === "t") val += "\t";
          else val += nxt;
          i += 2;
          continue;
        }
        if (c === "$") {
          const charMatch = /^\$\(\[char\](\d+)\)/.exec(line.slice(i));
          if (!charMatch) {
            throw new Error(`Unescaped $ expansion inside PowerShell double-quoted literal at: ${line.slice(i, i + 20)}`);
          }
          val += String.fromCharCode(Number(charMatch[1]));
          i += charMatch[0].length;
          continue;
        }
        if (c === '"') {
          i += 1;
          closed = true;
          break;
        }
        val += c;
        i += 1;
      }
      if (!closed) throw new Error(`Unterminated PowerShell double-quoted literal in: ${line}`);
      tokens.push(val);
    } else {
      let start = i;
      while (i < n && line[i] !== " ") {
        const c = line[i];
        if (/[;|$`"'&<>(){}#@,\u2018-\u201e]/.test(c)) {
          throw new Error(`Unquoted PowerShell metacharacter ${JSON.stringify(c)} in bare token`);
        }
        i += 1;
      }
      const raw = line.slice(start, i);
      if (raw === "--") {
        throw new Error("Bare unquoted -- is stripped by PowerShell as end-of-options");
      }
      tokens.push(raw);
    }
  }
  return tokens;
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
  assert.equal(allowedCount, 4);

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

  const badAttempts: Array<Record<string, unknown>> = [
    { confirmed: false, previewHash: baseline.previewHash },
    { confirmed: true, previewHash: undefined },
    { confirmed: true, previewHash: "0".repeat(64) },
    { confirmed: true, previewHash: baseline.previewHash, harness: "grok" },
    { confirmed: true, previewHash: baseline.previewHash, command: "claude 'mutated'" },
    { confirmed: true, previewHash: baseline.previewHash, terminalId: "foot" },
    { confirmed: true, previewHash: baseline.previewHash, harness: "copilot" },
    { confirmed: true, previewHash: baseline.previewHash, cwd: missingDir },
    { confirmed: true, previewHash: baseline.previewHash, cwd: notADir },
    {
      confirmed: true,
      previewHash: computeLaunchPreviewHash({ harness: "claude", command: baseline.command, cwd: validDir, terminalId: null }),
      isExecutable: (p: string) => p === "/usr/bin/claude" || p === "/bin/bash",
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

  const ok = await executeTerminalLaunch({
    ...makeOpts(),
    confirmed: true,
    previewHash: baseline.previewHash,
    spawnFn: spySpawn,
  });
  assert.equal(ok.launched, true);
  assert.equal(spawnCount, 1);
});

test("Formal Rule 2 (seeded property test): quoting and cross-platform spawn plans preserve cwd and argv without injection", (t) => {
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

  // Use the same POSIX shell that buildNativeTerminalSpawnPlan uses (/bin/bash when present, else /bin/sh).
  const posixShell = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
  const roundTripCases: Array<{ harness: TerminalHarnessId; argv: string[]; cwd: string; macShellLine: string }> = [];

  for (let i = 0; i < CASES; i += 1) {
    const harness = TERMINAL_HARNESS_IDS[i % TERMINAL_HARNESS_IDS.length];
    const prompt = i === 0
      ? ""
      : i === 1
        ? "--dangerously-skip-permissions"
        : i === 2
          ? "O\u2019Brien \u201cquoted\u201d $env:SECRET"
          : randomNastyString(next, 1, 7);
    const cwd = `/tmp/ws-${i}-${randomNastyString(next, 0, 3).replace(/[\r\n\0/]/g, "_")}`;

    const argv = buildHarnessArgv(harness, prompt);
    const posixCmd = formatShellCommand(argv, "linux");
    const winCmd = formatShellCommand(argv, "win32");

    // Invariant A: generated commands are always single-line with zero literal CR/LF or NUL
    assert.ok(!/[\r\n\0]/.test(posixCmd), `POSIX command contains line break/NUL at case ${i}`);
    assert.ok(!/[\r\n\0]/.test(winCmd), `PowerShell command contains line break/NUL at case ${i}`);

    // Invariant B: independent PowerShell lexer round-trips every winCmd token back to exact argv
    const parsedWinArgv = parsePowerShellCommandTokens(winCmd);
    assert.deepEqual(parsedWinArgv, argv, `PowerShell lexer round-trip mismatch at case ${i} (prompt=${JSON.stringify(prompt)})`);

    // Invariant C: Windows wt.exe and standalone pwsh.exe decode cleanly under independent PowerShell lexer
    const wtPlan = buildNativeTerminalSpawnPlan(winWt, cwd, winCmd, { platform: "win32", terminals: [winWt, winPwsh] });
    const encIdx = wtPlan.args.indexOf("-EncodedCommand");
    assert.ok(encIdx >= 0);
    assert.match(wtPlan.args[encIdx + 1], /^[A-Za-z0-9+/=]+$/);
    const decodedWt = Buffer.from(wtPlan.args[encIdx + 1], "base64").toString("utf16le");
    const [setLocLine, cmdLine, ...extraLines] = decodedWt.split("\n");
    assert.equal(extraLines.length, 0, `unexpected extra line in Windows script at case ${i}`);
    assert.deepEqual(parsePowerShellCommandTokens(setLocLine), ["Set-Location", "-LiteralPath", cwd]);
    assert.deepEqual(parsePowerShellCommandTokens(cmdLine), argv);

    // Standalone pwsh uses hidden Start-Process wrapper forwarding exact psExe, cwd, and inner EncodedCommand
    const psPlan = buildNativeTerminalSpawnPlan(winPwsh, cwd, winCmd, { platform: "win32", terminals: [winWt, winPwsh] });
    assert.equal(psPlan.windowsHide, true);
    const outerEncIdx = psPlan.args.indexOf("-EncodedCommand");
    assert.ok(outerEncIdx >= 0);
    const decodedOuter = Buffer.from(psPlan.args[outerEncIdx + 1], "base64").toString("utf16le");
    const outerMatch = /^Start-Process -FilePath (.+) -WorkingDirectory (.+) -ArgumentList @\('-NoExit', '-EncodedCommand', (.+)\)$/.exec(decodedOuter);
    assert.ok(outerMatch, `unexpected standalone PowerShell launcher at case ${i}: ${decodedOuter}`);
    assert.deepEqual(parsePowerShellCommandTokens(outerMatch[1]), [winPwsh.executable]);
    assert.deepEqual(parsePowerShellCommandTokens(outerMatch[2]), [cwd]);
    assert.deepEqual(parsePowerShellCommandTokens(outerMatch[3]), [wtPlan.args[encIdx + 1]]);

    // Invariant D: macOS osascript passes command strictly after "--", never interpolated into -e source
    let macShellLine = "";
    for (const term of [macIterm, macTerm]) {
      const macPlan = buildNativeTerminalSpawnPlan(term, cwd, posixCmd, { platform: "darwin" });
      const sep = macPlan.args.indexOf("--");
      assert.equal(sep, macPlan.args.length - 2);
      const sourceArgs = macPlan.args.slice(0, sep).join("\n");
      assert.ok(!sourceArgs.includes(cwd), `macOS AppleScript interpolated cwd at case ${i}`);
      assert.ok(!sourceArgs.includes(posixCmd), `macOS AppleScript interpolated command at case ${i}`);
      macShellLine = macPlan.args[sep + 1];
    }

    roundTripCases.push({ harness, argv, cwd, macShellLine });
  }

  // Invariant E: Real POSIX shell evaluates the ENTIRE macOS shell line (both `cd -- <cwd>` and `<posixCmd>`)
  // and verifies byte-for-byte round-trip of both cwd and harness argv without variable expansion or injection.
  if (process.platform === "win32") {
    t.diagnostic("Windows has no POSIX shell, so the macOS shell lines are not run");
    return;
  }
  const harnessNames = new Set(TERMINAL_HARNESS_IDS.map((id) => buildHarnessArgv(id, "")[0]));
  const cdStub = `cd() { printf 'CD\\0'; printf '%s\\0' "$@"; }`;
  const fnDefs = [cdStub, ...[...harnessNames].map((bin) => `${bin}() { printf 'CMD\\0'; printf '%s\\0' "${bin}" "$@"; printf '\\37'; }`)].join("\n");
  const scriptLines = [fnDefs, ...roundTripCases.map((c) => c.macShellLine)];

  const stdout = execFileSync(posixShell, ["-s"], {
    input: scriptLines.join("\n") + "\n",
    encoding: "utf8",
    env: { HOME: "/should-not-expand", PATH: "/usr/bin:/bin" },
    maxBuffer: 32 * 1024 * 1024,
  });
  const records = stdout.split("\x1f");
  assert.equal(records.length - 1, roundTripCases.length);
  for (let i = 0; i < roundTripCases.length; i += 1) {
    const parts = records[i].split("\0").slice(0, -1);
    const cmdIdx = parts.indexOf("CMD");
    assert.ok(cmdIdx > 0, `missing CMD marker at case ${i}`);
    const cdArgs = parts.slice(0, cmdIdx);
    const actualArgv = parts.slice(cmdIdx + 1);
    assert.deepEqual(cdArgs, ["CD", "--", roundTripCases[i].cwd], `POSIX cd cwd round-trip mismatch at case ${i}`);
    assert.deepEqual(actualArgv, roundTripCases[i].argv, `POSIX harness argv round-trip mismatch at case ${i}`);
  }
});

// Intent: exhaustive bounded check of harness CLI lookup precedence and relative-entry rejection.
test("Formal Rule 3 (bounded check): POSIX fallback lookup precedence and relative-entry rejection across all 400 combinations", () => {
  const pathA = "/custom/first";
  const pathB = "/custom/second";
  const homeDir = "/users/alice";
  const localBin = "/users/alice/.local/bin";
  const optHomebrew = "/opt/homebrew/bin";
  const linuxbrew = "/home/linuxbrew/.linuxbrew/bin";
  const usrLocal = "/usr/local/bin";
  const slots = [pathA, pathB, localBin, optHomebrew, linuxbrew, usrLocal] as const;

  let cases = 0;
  for (const platform of ["darwin", "linux"] as const) {
    for (const homeKind of ["absolute", "relative", "empty"] as const) {
      const envHome = homeKind === "absolute" ? homeDir : homeKind === "relative" ? "rel/home" : "";
      for (let mask = 0; mask < (1 << slots.length); mask += 1) {
        const present = new Set<string>();
        for (let bit = 0; bit < slots.length; bit += 1) {
          if (mask & (1 << bit)) present.add(`${slots[bit]}/agy`);
        }
        // Relative entries in PATH/HOME must never match even if the probe callback accepts them.
        present.add("./agy");
        present.add("relative/bin/agy");
        present.add("rel/home/.local/bin/agy");

        const probed: string[] = [];
        const results = detectHarnessClis({
          platform,
          env: {
            HOME: envHome,
            PATH: `.:relative/bin:${pathA}:${pathB}`,
          },
          isExecutable: (filePath) => {
            probed.push(filePath);
            return present.has(filePath);
          },
        });

        for (const p of probed) {
          assert.ok(p.startsWith("/"), `relative path probed on ${platform}: ${p}`);
          if (platform === "darwin") {
            assert.ok(!p.startsWith(`${linuxbrew}/`), `darwin must never probe Linuxbrew: ${p}`);
          }
          if (homeKind !== "absolute") {
            assert.ok(!p.includes(".local/bin/"), `non-absolute HOME (${homeKind}) must not probe .local/bin: ${p}`);
          }
        }

        // Independent oracle derived directly from the rule:
        // PATH[0] > PATH[1] > (~/.local/bin when HOME is absolute) > /opt/homebrew/bin > (Linuxbrew on linux) > /usr/local/bin.
        const oracleOrder = [
          pathA,
          pathB,
          ...(homeKind === "absolute" ? [localBin] : []),
          optHomebrew,
          ...(platform === "linux" ? [linuxbrew] : []),
          usrLocal,
        ];
        const expectedDir = oracleOrder.find((dir) => present.has(`${dir}/agy`)) ?? null;
        const expectedPath = expectedDir ? `${expectedDir}/agy` : null;

        const agy = results.find((h) => h.id === "antigravity")!;
        assert.equal(agy.detected, expectedPath !== null, `detected mismatch platform=${platform} home=${homeKind} mask=${mask}`);
        assert.equal(agy.binaryPath, expectedPath, `path mismatch platform=${platform} home=${homeKind} mask=${mask}`);
        cases += 1;
      }
    }
  }
  assert.equal(cases, 384);

  // Windows: POSIX fallback folders must never be probed across all 16 presence subsets.
  const posixFallbacks = [localBin, optHomebrew, linuxbrew, usrLocal];
  for (let mask = 0; mask < (1 << posixFallbacks.length); mask += 1) {
    const present = new Set<string>();
    for (let bit = 0; bit < posixFallbacks.length; bit += 1) {
      if (mask & (1 << bit)) present.add(`${posixFallbacks[bit]}/agy.exe`);
    }
    const probed: string[] = [];
    const results = detectHarnessClis({
      platform: "win32",
      env: { HOME: homeDir, USERPROFILE: "C:\\Users\\alice", PATH: "C:\\empty" },
      isExecutable: (filePath) => {
        probed.push(filePath);
        return present.has(filePath);
      },
    });
    assert.equal(results.find((h) => h.id === "antigravity")!.detected, false);
    assert.ok(probed.every((p) => !p.includes("/opt/homebrew") && !p.includes("/usr/local") && !p.includes("linuxbrew") && !p.includes(".local/bin")));
    cases += 1;
  }
  assert.equal(cases, 400);
});
