import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv } from "../src/paths.ts";
import {
  buildHarnessArgv,
  buildNativeTerminalSpawnPlan,
  buildTerminalLaunchPreview,
  computeLaunchPreviewHash,
  defaultTestPrompt,
  detectHarnessClis,
  detectNativeTerminals,
  executeTerminalLaunch,
  formatShellCommand,
  normalizeTerminalHarnessId,
  pickDefaultTerminalHarness,
  TERMINAL_HARNESS_IDS,
  type NativeTerminalInfo,
  type TerminalSpawnFn,
} from "../src/terminal-launch.ts";
import { nodeLaunchLines } from "./hook-stand-ins.ts";
import { assertLaunch, launchFolder, macos, makeCli, makeExecutable, standInTerminal, windows, windowsLaunchScript } from "./terminal-stand-ins.ts";
import { plainFolder } from "./scratch-folder.ts";

function makeTempDir(t: test.TestContext, prefix = "packdeck-term-"): string {
  const dir = plainFolder(prefix);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setupFixtureEnv(t: test.TestContext, detectedClis: string[] = ["grok", "claude", "codex", "agy", "pi"]) {
  const root = launchFolder(t, "packdeck-term-");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  for (const bin of detectedClis) {
    makeCli(binDir, bin);
  }
  const launchLog = path.join(root, "terminal-launch.json");
  const terminalEnv = standInTerminal(binDir, launchLog);

  const claudeHome = path.join(root, ".claude");
  const codexHome = path.join(root, ".codex");
  const geminiHome = path.join(root, ".gemini", "config");
  const grokHome = path.join(root, ".grok");
  const piHome = path.join(root, ".pi", "agent");
  const agentsHome = path.join(root, ".agents");
  const packdeckHome = path.join(root, ".packdeck");
  const workspace = path.join(root, "workspace");

  for (const dir of [claudeHome, codexHome, geminiHome, grokHome, piHome, agentsHome, packdeckHome, workspace]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(claudeHome, "settings.json"), JSON.stringify({ enabledPlugins: {} }));
  fs.writeFileSync(path.join(codexHome, "config.toml"), "");
  fs.writeFileSync(path.join(geminiHome, "config.json"), "{}");
  fs.writeFileSync(path.join(geminiHome, "skills.json"), JSON.stringify({ disabledSkills: [] }));
  fs.writeFileSync(path.join(grokHome, "config.toml"), "[skills]\ndisabled = []\n");
  fs.writeFileSync(path.join(piHome, "settings.json"), JSON.stringify({ skills: [] }));

  const writeSkill = (dir: string, name: string, desc: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n`, "utf8");
  };
  writeSkill(path.join(claudeHome, "skills", "ub-mode"), "ub-mode", "Ultra brief.");
  writeSkill(path.join(grokHome, "skills", "shared-name"), "shared-name", "Grok shared.");
  writeSkill(path.join(codexHome, "skills", "shared-name"), "shared-name", "Codex shared.");

  fs.mkdirSync(path.join(claudeHome, "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeHome, "agents", "code-reviewer.md"),
    "---\nname: code-reviewer\ndescription: Reviews PRs.\nmodel: claude-sonnet-4-5\ntools:\n  - Read\n---\n\nReview code.\n",
    "utf8",
  );
  fs.mkdirSync(path.join(grokHome, "personas"), { recursive: true });
  fs.writeFileSync(
    path.join(grokHome, "personas", "strict-reviewer.toml"),
    'name = "strict-reviewer"\ndescription = "Strict review persona."\nmodel = "grok-code"\n',
    "utf8",
  );

  const env: NodeJS.ProcessEnv = {
    HOME: root,
    PATH: binDir,
    PACKDECK_CLI_SYSTEM_DIRS: "",
    ...terminalEnv,
    PACKDECK_HOME: packdeckHome,
    PACKDECK_CLAUDE_HOME: claudeHome,
    PACKDECK_CODEX_HOME: codexHome,
    PACKDECK_GEMINI_HOME: geminiHome,
    PACKDECK_GROK_HOME: grokHome,
    PACKDECK_PI_HOME: piHome,
    PACKDECK_CLAUDE_SKILLS: path.join(claudeHome, "skills"),
    PACKDECK_AGENTS_SKILLS: path.join(agentsHome, "skills"),
    PACKDECK_GROK_SKILLS: path.join(grokHome, "skills"),
    PACKDECK_CODEX_SKILLS: path.join(codexHome, "skills"),
    PACKDECK_GEMINI_SKILLS: path.join(geminiHome, "skills"),
    PACKDECK_PI_SKILLS: path.join(piHome, "skills"),
    PACKDECK_CURSOR_SKILLS: path.join(root, "cursor-skills"),
    PACKDECK_CURSOR_SYSTEM_SKILLS: path.join(root, "cursor-sys-skills"),
    PACKDECK_COPILOT_SKILLS: path.join(root, "copilot-skills"),
    PACKDECK_KIMI_SKILLS: path.join(root, "kimi-skills"),
    PACKDECK_KIMI_CODE_SKILLS: path.join(root, "kimi-code-skills"),
    PACKDECK_CONFIG_AGENTS_SKILLS: path.join(root, "config-agents-skills"),
    PACKDECK_OPENCODE_SKILLS: path.join(root, "opencode-skills"),
  };

  const homes = homesFromEnv(env);
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    crewEnv: env,
  });

  return { root, binDir, workspace, launchLog, env, engine };
}

test("normalizeTerminalHarnessId covers all 8 Infinitary CLIs including agy alias", () => {
  assert.equal(normalizeTerminalHarnessId("grok"), "grok");
  assert.equal(normalizeTerminalHarnessId("CLAUDE"), "claude");
  assert.equal(normalizeTerminalHarnessId("codex"), "codex");
  assert.equal(normalizeTerminalHarnessId("agy"), "antigravity");
  assert.equal(normalizeTerminalHarnessId("antigravity"), "antigravity");
  assert.equal(normalizeTerminalHarnessId("pi"), "pi");
  assert.equal(normalizeTerminalHarnessId("copilot"), "copilot");
  assert.equal(normalizeTerminalHarnessId("kimi"), "kimi");
  assert.equal(normalizeTerminalHarnessId("opencode"), "opencode");
  assert.equal(normalizeTerminalHarnessId("cursor"), null);
  assert.equal(normalizeTerminalHarnessId(""), null);
});

test("detectHarnessClis finds binaries on PATH, ignores relative entries, and handles Windows LocalAppData agy", (t) => {
  const root = makeTempDir(t);
  const binDir = path.join(root, "bin");
  const claude = makeCli(binDir, "claude");
  makeCli(binDir, "agy");
  makeCli(binDir, "grok");

  const hostFound = detectHarnessClis({
    platform: process.platform,
    env: { HOME: root, PATH: [".", "relative/path", binDir].join(path.delimiter), PACKDECK_CLI_SYSTEM_DIRS: "" },
  });
  assert.equal(hostFound.length, TERMINAL_HARNESS_IDS.length);
  const byId = Object.fromEntries(hostFound.map((h) => [h.id, h]));
  assert.equal(byId.claude.detected, true);
  assert.equal(byId.claude.binaryPath, claude);
  assert.equal(byId.antigravity.detected, true);
  assert.equal(byId.antigravity.binary, "agy");
  assert.equal(byId.grok.detected, true);
  assert.equal(byId.copilot.detected, false);
  assert.equal(byId.kimi.detected, false);
  assert.equal(byId.opencode.detected, false);

  // Windows detection with case-insensitive Path, PATHEXT, and %LOCALAPPDATA%\agy\bin
  const winFiles = new Set([
    "C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe",
    "C:\\tools\\codex.cmd",
    "C:\\tools\\opencode.exe",
  ]);
  const winFound = detectHarnessClis({
    platform: "win32",
    env: {
      Path: '"C:\\tools";relative\\bin',
      LocalAppData: "C:\\Users\\dev\\AppData\\Local",
      PATHEXT: ".EXE;.CMD",
    },
    isExecutable: (p) => winFiles.has(p),
  });
  const winById = Object.fromEntries(winFound.map((h) => [h.id, h]));
  assert.equal(winById.antigravity.detected, true);
  assert.equal(winById.antigravity.binaryPath, "C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe");
  assert.equal(winById.codex.detected, true);
  assert.equal(winById.opencode.detected, true);
  assert.equal(winById.claude.detected, false);
});

// Intent: on macOS and Linux, Test in terminal finds agents in ~/.local/bin or Homebrew's
// folders even when the app starts with a short PATH, while respecting explicit PATH precedence.
test("detectHarnessClis checks ~/.local/bin and Homebrew folders on macOS and Linux under a short PATH", (t) => {
  if (!windows) {
    const root = makeTempDir(t, "packdeck-local-bin-");
    const home = path.join(root, "home");
    const localBin = path.join(home, ".local", "bin");
    const customBin = path.join(root, "custom-bin");
    const agyLocal = makeCli(localBin, "agy");
    const claudeLocal = makeCli(localBin, "claude");
    const claudePath = makeCli(customBin, "claude");
    // Non-executable file and directory with a binary's name must never count as detected.
    fs.writeFileSync(path.join(localBin, "grok"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    fs.mkdirSync(path.join(localBin, "pi"), { recursive: true });

    const found = detectHarnessClis({
      platform: process.platform,
      env: { HOME: home, PATH: customBin, PACKDECK_CLI_SYSTEM_DIRS: "" },
    });
    const byId = Object.fromEntries(found.map((h) => [h.id, h]));
    assert.equal(byId.antigravity.detected, true);
    assert.equal(byId.antigravity.binaryPath, agyLocal);
    assert.equal(byId.claude.detected, true);
    assert.equal(byId.claude.binaryPath, claudePath, "explicit PATH must take precedence over ~/.local/bin");
    assert.notEqual(byId.claude.binaryPath, claudeLocal);
    assert.equal(byId.grok.detected, false);
    assert.equal(byId.pi.detected, false);
  }

  // macOS: checks PATH, then ~/.local/bin, /opt/homebrew/bin, /usr/local/bin (never Linuxbrew).
  const macFiles = new Set([
    "/Users/dev/.local/bin/agy",
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/codex",
    "/home/linuxbrew/.linuxbrew/bin/grok",
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/claude",
  ]);
  const macFound = Object.fromEntries(
    detectHarnessClis({
      platform: "darwin",
      env: { HOME: "/Users/dev", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      isExecutable: (p) => macFiles.has(p),
    }).map((h) => [h.id, h]),
  );
  assert.equal(macFound.antigravity.binaryPath, "/Users/dev/.local/bin/agy");
  assert.equal(macFound.claude.binaryPath, "/opt/homebrew/bin/claude");
  assert.equal(macFound.codex.binaryPath, "/usr/local/bin/codex");
  assert.equal(macFound.grok.detected, false, "macOS must not probe Linuxbrew");

  // Linux: checks PATH, then ~/.local/bin, /opt/homebrew/bin, /home/linuxbrew/.linuxbrew/bin, /usr/local/bin.
  const linuxFiles = new Set([
    "/home/dev/.local/bin/agy",
    "/opt/homebrew/bin/pi",
    "/home/linuxbrew/.linuxbrew/bin/grok",
    "/usr/local/bin/codex",
    "/usr/local/bin/grok",
    "/custom/bin/codex",
  ]);
  const linuxFound = Object.fromEntries(
    detectHarnessClis({
      platform: "linux",
      env: { HOME: "/home/dev", PATH: "relative/dir:/custom/bin" },
      isExecutable: (p) => linuxFiles.has(p),
    }).map((h) => [h.id, h]),
  );
  assert.equal(linuxFound.antigravity.binaryPath, "/home/dev/.local/bin/agy");
  assert.equal(linuxFound.pi.binaryPath, "/opt/homebrew/bin/pi");
  assert.equal(linuxFound.grok.binaryPath, "/home/linuxbrew/.linuxbrew/bin/grok");
  assert.equal(linuxFound.codex.binaryPath, "/custom/bin/codex");

  // Empty or relative HOME never falls back to host os.homedir() or CWD.
  const probed: string[] = [];
  detectHarnessClis({
    platform: "darwin",
    env: { HOME: "", PATH: "" },
    isExecutable: (p) => { probed.push(p); return false; },
  });
  assert.ok(probed.every((p) => p.startsWith("/opt/homebrew/bin/") || p.startsWith("/usr/local/bin/")));
});

test("PowerShell quoting escapes Unicode curly quote delimiters and quotes bare --", () => {
  const cmdDash = formatShellCommand(buildHarnessArgv("claude", "--dangerously-skip-permissions"), "win32");
  assert.equal(cmdDash, "claude '--' --dangerously-skip-permissions");

  // Unicode curly single quote (U+2019) forces double-quoted fallback; curly double quotes escape via $([char]...)
  const nasty = "O\u2019Brien said \u201chi $env:SECRET\u201d `calc`";
  const cmdUnicode = formatShellCommand(["claude", nasty], "win32");
  assert.ok(!/[\r\n\0]/.test(cmdUnicode));
  assert.ok(cmdUnicode.includes("$([char]8220)"));
  assert.ok(cmdUnicode.includes("$([char]8221)"));
  assert.ok(cmdUnicode.includes("`$env:SECRET"));
  assert.ok(cmdUnicode.includes("``calc``"));
});

test("buildHarnessArgv generates accurate flags for all 8 harnesses and guards leading dashes", () => {
  assert.deepEqual(buildHarnessArgv("claude", "hello"), ["claude", "hello"]);
  assert.deepEqual(buildHarnessArgv("codex", "hello"), ["codex", "hello"]);
  assert.deepEqual(buildHarnessArgv("grok", "hello"), ["grok", "hello"]);
  assert.deepEqual(buildHarnessArgv("pi", "hello"), ["pi", "hello"]);
  assert.deepEqual(buildHarnessArgv("antigravity", "hello"), ["agy", "-i", "hello"]);
  assert.deepEqual(buildHarnessArgv("copilot", "hello"), ["copilot", "-i", "hello"]);
  assert.deepEqual(buildHarnessArgv("kimi", "hello"), ["kimi", "--prompt", "hello"]);
  assert.deepEqual(buildHarnessArgv("opencode", "hello"), ["opencode", "--prompt", "hello"]);
  // Leading dash prompt on positional harnesses inserts "--"
  assert.deepEqual(buildHarnessArgv("claude", "--dangerously-skip-permissions"), ["claude", "--", "--dangerously-skip-permissions"]);
  // Empty prompt launches plain interactive CLI
  assert.deepEqual(buildHarnessArgv("antigravity", "   "), ["agy"]);
  assert.deepEqual(buildHarnessArgv("kimi", ""), ["kimi"]);
});

test("pickDefaultTerminalHarness prefers detected entity harness, then any detected, then entity harness, then claude", () => {
  const all = detectHarnessClis({
    platform: "linux",
    env: { PATH: "/nonexistent" },
    isExecutable: (p) => p.endsWith("/grok") || p.endsWith("/pi"),
  });
  assert.equal(pickDefaultTerminalHarness(["codex", "grok"], all), "grok");
  assert.equal(pickDefaultTerminalHarness(["copilot"], all), "grok");

  const none = detectHarnessClis({ platform: "linux", env: { HOME: "", PATH: "" }, isExecutable: () => false });
  assert.equal(pickDefaultTerminalHarness(["kimi", "opencode"], none), "kimi");
  assert.equal(pickDefaultTerminalHarness(["cursor"], none), "claude");
});

test("detectNativeTerminals and buildNativeTerminalSpawnPlan cover Windows, macOS, and Linux safely", () => {
  // Windows: Windows Terminal + pwsh + powershell
  const winExec = new Set([
    "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe",
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  ]);
  const winTerms = detectNativeTerminals({
    platform: "win32",
    env: {
      Path: '"C:\\Program Files\\PowerShell\\7"',
      LocalAppData: "C:\\Users\\dev\\AppData\\Local",
      SystemRoot: "C:\\Windows",
    },
    isExecutable: (p) => winExec.has(p),
  });
  assert.deepEqual(winTerms.map((t) => t.id), ["windows-terminal", "pwsh", "powershell"]);

  const winCwd = "C:\\Users\\dev\\O\u2019Brien; $(calc)";
  const winCmd = formatShellCommand(buildHarnessArgv("antigravity", "Test skill; 'quote' & $env:SECRET"), "win32");
  const wtPlan = buildNativeTerminalSpawnPlan(winTerms[0], winCwd, winCmd, { platform: "win32", terminals: winTerms });
  assert.equal(wtPlan.executable, winTerms[0].executable);
  assert.equal(wtPlan.args[0], "-d");
  assert.equal(wtPlan.args[1], winCwd);
  assert.equal(wtPlan.args[2], winTerms[1].executable);
  assert.equal(wtPlan.args[3], "-NoExit");
  assert.equal(wtPlan.args[4], "-EncodedCommand");
  assert.equal(wtPlan.windowsHide, false);
  const decodedWt = Buffer.from(wtPlan.args[5], "base64").toString("utf16le");
  assert.ok(decodedWt.startsWith('Set-Location -LiteralPath "C:\\Users\\dev\\O\u2019Brien; `$(calc)"\n'));
  assert.ok(decodedWt.endsWith(`\n${winCmd}`));

  // Standalone PowerShell uses a hidden Start-Process bootstrap so the new window gets real console stdio (not NUL)
  const psPlan = buildNativeTerminalSpawnPlan(winTerms[1], winCwd, winCmd, { platform: "win32", terminals: winTerms });
  assert.equal(psPlan.executable, winTerms[1].executable);
  assert.deepEqual(psPlan.args.slice(0, 4), ["-NoProfile", "-WindowStyle", "Hidden", "-EncodedCommand"]);
  assert.equal(psPlan.detached, true);
  assert.equal(psPlan.windowsHide, true);
  const decodedOuter = Buffer.from(psPlan.args[4], "base64").toString("utf16le");
  assert.match(decodedOuter, /^Start-Process -FilePath /);
  assert.ok(decodedOuter.includes(wtPlan.args[5]), "outer Start-Process must forward the exact inner EncodedCommand");

  // macOS: iTerm2 + Terminal.app via osascript `on run argv`
  const macTerms = detectNativeTerminals({
    platform: "darwin",
    env: { HOME: "/Users/dev" },
    existsSync: (p) => p === "/Applications/iTerm.app" || p === "/System/Applications/Utilities/Terminal.app",
    isExecutable: (p) => p === "/usr/bin/osascript",
  });
  assert.deepEqual(macTerms.map((t) => t.id), ["iterm2", "apple-terminal"]);

  const nastyCwd = '/Users/dev/quote" & $(id)';
  const nastyCmd = `claude 'test "quoted" \\ $(whoami)'`;
  const itermPlan = buildNativeTerminalSpawnPlan(macTerms[0], nastyCwd, nastyCmd, { platform: "darwin" });
  assert.equal(itermPlan.executable, "/usr/bin/osascript");
  const dashIdx = itermPlan.args.indexOf("--");
  assert.ok(dashIdx > 0);
  // AppleScript source args must never contain cwd or command text
  for (const scriptArg of itermPlan.args.slice(0, dashIdx)) {
    assert.ok(!scriptArg.includes(nastyCwd));
    assert.ok(!scriptArg.includes(nastyCmd));
  }
  assert.equal(itermPlan.args[dashIdx + 1], `cd -- '/Users/dev/quote" & $(id)' && ${nastyCmd}`);

  const appleTermPlan = buildNativeTerminalSpawnPlan(macTerms[1], nastyCwd, "line1\nline2", { platform: "darwin" });
  assert.ok(appleTermPlan.args.some((a) => a.includes('tell application "Terminal"')));
  assert.match(appleTermPlan.args.at(-1)!, /eval \$'line1\\nline2'/);

  // Linux: xdg-terminal-exec + foot + ghostty + $TERMINAL dedupe + fish SHELL safety
  const linuxExec = new Set(["/usr/bin/xdg-terminal-exec", "/usr/bin/foot", "/usr/bin/ghostty", "/bin/bash", "/usr/bin/fish"]);
  const linuxTerms = detectNativeTerminals({
    platform: "linux",
    env: { PATH: "/usr/bin", TERMINAL: "/usr/bin/foot", SHELL: "/usr/bin/fish" },
    isExecutable: (p) => linuxExec.has(p),
    realpathSync: (p) => p,
  });
  assert.deepEqual(linuxTerms.map((t) => t.id), ["env-terminal", "xdg-terminal-exec", "ghostty"]);
  const footPlan = buildNativeTerminalSpawnPlan(linuxTerms[0], "/tmp/work dir", "claude 'hi'", {
    platform: "linux",
    env: { SHELL: "/usr/bin/fish" },
    isExecutable: (p) => linuxExec.has(p),
  });
  assert.equal(footPlan.executable, "/usr/bin/foot");
  assert.deepEqual(footPlan.args.slice(0, 4), ["--working-directory", "/tmp/work dir", "/bin/bash", "-c"]);
  assert.equal(footPlan.args.at(-3), "/tmp/work dir");
  assert.equal(footPlan.args.at(-2), "claude 'hi'");
  assert.equal(footPlan.args.at(-1), "/usr/bin/fish");

  const xdgPlan = buildNativeTerminalSpawnPlan(linuxTerms[1], "/tmp/work dir", "claude 'hi'", {
    platform: "linux",
    env: { SHELL: "/bin/bash" },
    isExecutable: (p) => linuxExec.has(p),
  });
  assert.equal(xdgPlan.args[0], "--dir=/tmp/work dir");
  assert.equal(xdgPlan.args[1], "--");

  // Terminator uses --working-directory + -x argv; Tilix uses GLib-safe quoting with no bash $'...'
  const terminatorInfo: NativeTerminalInfo = { id: "terminator", label: "Terminator", short: "Terminator", executable: "/usr/bin/terminator", platform: "linux" };
  const termPlan = buildNativeTerminalSpawnPlan(terminatorInfo, "/tmp/work dir", "claude 'hi'", {
    platform: "linux",
    env: { SHELL: "/bin/bash" },
    isExecutable: (p) => p === "/bin/bash",
  });
  assert.deepEqual(termPlan.args.slice(0, 3), ["--working-directory", "/tmp/work dir", "-x"]);

  const tilixInfo: NativeTerminalInfo = { id: "tilix", label: "Tilix", short: "Tilix", executable: "/usr/bin/tilix", platform: "linux" };
  const tilixPlan = buildNativeTerminalSpawnPlan(tilixInfo, "/tmp/work dir", "claude 'line1'\n'line2'", {
    platform: "linux",
    env: { SHELL: "/bin/bash" },
    isExecutable: (p) => p === "/bin/bash",
  });
  assert.deepEqual(tilixPlan.args.slice(0, 3), ["-w", "/tmp/work dir", "-e"]);
  assert.ok(!tilixPlan.args[3].includes("$'"), "tilix -e must not emit bash ANSI-C $'...' unsupported by GLib g_shell_parse_argv");
});

test("executeTerminalLaunch handles spawn success with unref and surfaces spawn error cleanly", async (t) => {
  const workspace = makeTempDir(t, "packdeck-ws-");
  const term: NativeTerminalInfo = {
    id: "xdg-terminal-exec",
    label: "Default terminal (xdg-terminal-exec)",
    short: "Default terminal",
    executable: "/usr/bin/xdg-terminal-exec",
    platform: "linux",
  };

  let unrefCalled = false;
  let spawns = 0;
  let capturedExe = "";
  let capturedArgs: string[] = [];
  let capturedCwd: unknown;
  const okSpawn: TerminalSpawnFn = (exe, args, options) => {
    spawns += 1;
    capturedExe = exe;
    capturedArgs = args;
    capturedCwd = options.cwd;
    const emitter = new EventEmitter();
    queueMicrotask(() => emitter.emit("spawn"));
    return Object.assign(emitter, {
      pid: 42424,
      unref: () => { unrefCalled = true; },
    });
  };

  const baseOpts = {
    platform: "linux" as const,
    env: { HOME: "/home/dev", PATH: "/usr/bin", SHELL: "/bin/bash" },
    isExecutable: (p: string) => p === "/usr/bin/claude" || p === term.executable || p === "/bin/bash",
    realpathSync: (p: string) => p,
    targetInfo: { kind: "skill" as const, id: "installed:claude:ub-mode", name: "ub-mode", harnesses: ["claude"] },
    harness: "claude",
    cwd: workspace,
  };

  const preview = buildTerminalLaunchPreview(baseOpts);
  assert.equal(preview.canLaunch, true);
  assert.equal(preview.previewHash.length, 64);

  const result = await executeTerminalLaunch({
    ...baseOpts,
    confirmed: true,
    previewHash: preview.previewHash,
    spawnFn: okSpawn,
  });
  assert.equal(result.launched, true);
  assert.equal(result.pid, 42424);
  assert.equal(spawns, 1, "one launch started more than one terminal");
  assert.equal(unrefCalled, true);
  assert.equal(capturedExe, term.executable);
  assert.ok(capturedArgs.includes(preview.command));

  // On Windows the launch opens Windows Terminal running PowerShell, which reads the previewed command in the folder.
  const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const windowsTerminal = "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe";
  const windowsOpts = {
    ...baseOpts,
    platform: "win32" as const,
    env: { Path: "C:\\Users\\dev\\.local\\bin", LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local", SystemRoot: "C:\\Windows" },
    isExecutable: (p: string) => ["C:\\Users\\dev\\.local\\bin\\claude.exe", windowsTerminal, powershell].includes(p),
  };
  const windowsPreview = buildTerminalLaunchPreview(windowsOpts);
  spawns = 0;
  const windowsResult = await executeTerminalLaunch({
    ...windowsOpts,
    confirmed: true,
    previewHash: windowsPreview.previewHash,
    spawnFn: okSpawn,
  });
  assert.equal(windowsResult.terminal.id, "windows-terminal");
  assert.equal(spawns, 1, "one Windows launch started more than one terminal");
  assert.equal(capturedExe, windowsTerminal);
  assert.equal(capturedCwd, workspace);
  assert.deepEqual(capturedArgs.slice(0, -1), ["-d", workspace, powershell, "-NoExit", "-EncodedCommand"]);
  assert.deepEqual(windowsLaunchScript(capturedArgs.at(-1)!), { cwd: workspace, command: windowsPreview.command });

  // Spawn ENOENT error rejects cleanly as PackdeckError without crashing
  const failSpawn: TerminalSpawnFn = () => {
    const emitter = new EventEmitter();
    queueMicrotask(() => emitter.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })));
    return emitter;
  };
  await assert.rejects(
    () => executeTerminalLaunch({
      ...baseOpts,
      confirmed: true,
      previewHash: preview.previewHash,
      spawnFn: failSpawn,
    }),
    /Could not launch Default terminal/,
  );

  // Intent: launching a POSIX agent found in ~/.local/bin or Homebrew under a short PATH
  // appends its bin directory to the spawned terminal's PATH without introducing empty CWD entries.
  let capturedEnv: NodeJS.ProcessEnv | undefined;
  const envCapturingSpawn: TerminalSpawnFn = (_exe, _args, options) => {
    capturedEnv = options.env;
    const emitter = new EventEmitter();
    queueMicrotask(() => emitter.emit("spawn"));
    return Object.assign(emitter, { pid: 51515, unref: () => undefined });
  };
  const fallbackOpts = {
    platform: "linux" as const,
    env: { HOME: "/home/dev", PATH: "/usr/bin:/bin:", SHELL: "/bin/bash" },
    isExecutable: (p: string) => p === "/home/dev/.local/bin/agy" || p === term.executable || p === "/bin/bash",
    realpathSync: (p: string) => p,
    targetInfo: { kind: "skill" as const, id: "installed:claude:ub-mode", name: "ub-mode", harnesses: ["antigravity"] },
    harness: "agy",
    cwd: workspace,
  };
  const fallbackPreview = buildTerminalLaunchPreview(fallbackOpts);
  assert.equal(fallbackPreview.canLaunch, true);
  assert.equal(fallbackPreview.harness.binaryPath, "/home/dev/.local/bin/agy");
  await executeTerminalLaunch({
    ...fallbackOpts,
    confirmed: true,
    previewHash: fallbackPreview.previewHash,
    spawnFn: envCapturingSpawn,
  });
  assert.equal(capturedEnv?.PATH, "/usr/bin:/bin:/home/dev/.local/bin");
});

test("engine and panel IPC preview, validate hash, refuse absent CLI, handle whole-pack library agents, and launch detached stand-in terminal", async (t) => {
  const { root, workspace, launchLog, engine } = setupFixtureEnv(t, ["grok", "claude", "codex", "agy", "pi"]);
  const handlers = createPanelRequests(engine);

  const envInfo = engine.terminalEnvironment();
  assert.equal(envInfo.harnesses.length, 8);
  assert.equal(envInfo.harnesses.find((h) => h.id === "antigravity")?.detected, true);
  assert.equal(envInfo.harnesses.find((h) => h.id === "copilot")?.detected, false);
  if (macos) {
    assert.ok(envInfo.defaultTerminalId === "iterm2" || envInfo.defaultTerminalId === "apple-terminal");
  } else {
    assert.equal(envInfo.defaultTerminalId, windows ? "windows-terminal" : "packdeck-terminal");
  }

  // Async rejection (never synchronous throw) when target does not exist
  const badPromise = engine.launchTerminalTest({ target: { kind: "agent", id: "missing:agent" }, confirmed: true, previewHash: "0".repeat(64) });
  assert.ok(badPromise instanceof Promise);
  await assert.rejects(() => badPromise, /no agent found/);

  // Library pack with an agent added as whole-pack member to an active profile has no false inactive hint
  const libPackDir = path.join(root, "lib-pack");
  fs.mkdirSync(path.join(libPackDir, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(libPackDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "lib-pack", version: "1.0.0" }));
  fs.mkdirSync(path.join(libPackDir, "skills", "lib-skill"), { recursive: true });
  fs.writeFileSync(path.join(libPackDir, "skills", "lib-skill", "SKILL.md"), "---\nname: lib-skill\ndescription: Lib.\n---\n");
  fs.mkdirSync(path.join(libPackDir, "agents"), { recursive: true });
  fs.writeFileSync(path.join(libPackDir, "agents", "lib-agent.md"), "---\nname: lib-agent\ndescription: Lib agent.\n---\nPrompt.\n");
  const added = engine.add(libPackDir, []);
  const libAgent = engine.agents().find((a) => a.packId === added.id && a.name === "lib-agent");
  assert.ok(libAgent);
  const inactiveLibPreview = engine.previewTerminalLaunch({ target: { kind: "agent", id: libAgent.id }, harness: "claude", cwd: workspace });
  assert.match(inactiveLibPreview.target.inactiveHint ?? "", /not in an active profile/);
  engine.createProfile("ActiveWhole");
  engine.addToProfile("ActiveWhole", added.id);
  engine.on("ActiveWhole");
  const libAgentPreview = engine.previewTerminalLaunch({ target: { kind: "agent", id: libAgent.id }, harness: "claude", cwd: workspace });
  assert.equal(libAgentPreview.target.inactiveHint, null, "whole-pack active profile should mark library agent active");

  // Preview for skill defaults to detected claude CLI
  const preview = handlers["packdeck.terminal.preview"]({
    target: { kind: "skill", packId: "installed:claude", name: "ub-mode", relativePath: "ub-mode" },
    cwd: workspace,
  });
  assert.equal(preview.harness.id, "claude");
  assert.equal(preview.canLaunch, true);
  assert.match(preview.prompt, /Test the "ub-mode" skill/);
  assert.match(preview.command, /^claude /);

  // Absent CLI (copilot) disables launch and explains Copy fallback
  const absentPreview = handlers["packdeck.terminal.preview"]({
    target: { kind: "skill", packId: "installed:claude", name: "ub-mode", relativePath: "ub-mode" },
    harness: "copilot",
    cwd: workspace,
  });
  assert.equal(absentPreview.harness.detected, false);
  assert.equal(absentPreview.canLaunch, false);
  assert.match(absentPreview.launchUnavailableReason ?? "", /not found on PATH/);
  assert.match(absentPreview.command, /^copilot -i /);

  // Missing or mismatched previewHash is refused by IPC
  await assert.rejects(
    async () => handlers["packdeck.terminal.launch"]({
      target: { kind: "skill", packId: "installed:claude", name: "ub-mode", relativePath: "ub-mode" },
      harness: "claude",
      cwd: workspace,
      previewHash: "not-a-hash",
    }),
    /64-character previewHash/,
  );

  // Edited command with fresh previewHash launches stand-in terminal detached.
  // On macOS Packdeck invokes osascript for iTerm2 or Terminal.app (ignoring PACKDECK_TERMINAL), so stop before
  // launching to avoid opening the host terminal with the user's login shell and real agy.
  const editedPreview = handlers["packdeck.terminal.preview"]({
    target: { kind: "skill", packId: "installed:claude", name: "ub-mode", relativePath: "ub-mode" },
    harness: "agy",
    cwd: workspace,
    command: "agy -i 'Custom test prompt'",
  });
  assert.equal(editedPreview.harness.id, "antigravity");
  assert.equal(editedPreview.commandCustomized, true);
  assert.equal(editedPreview.canLaunch, true);

  if (!macos) {
    const launchResult = await handlers["packdeck.terminal.launch"]({
      target: { kind: "skill", packId: "installed:claude", name: "ub-mode", relativePath: "ub-mode" },
      harness: "agy",
      cwd: workspace,
      command: "agy -i 'Custom test prompt'",
      previewHash: editedPreview.previewHash,
    });
    assert.equal(launchResult.launched, true);
    assert.equal(launchResult.binary, "agy");

    await assertLaunch(launchLog, launchResult.pid, workspace, "agy -i 'Custom test prompt'");
  }
});

test("packdeck launch-cmd CLI previews skills/agents, lists harnesses, enforces hash, and launches", async (t) => {
  const { workspace, launchLog, env } = setupFixtureEnv(t, ["grok", "claude", "agy"]);
  const bin = path.resolve("src/bin.js");
  const runCli = (cliArgs: string[]) =>
    execFileSync(process.execPath, [bin, ...cliArgs], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  // 1. --list-harnesses --json
  const listed = JSON.parse(runCli(["launch-cmd", "--list-harnesses", "--json"]));
  assert.equal(listed.harnesses.length, 8);
  assert.equal(listed.harnesses.find((h: { id: string }) => h.id === "grok").detected, true);
  assert.equal(listed.harnesses.find((h: { id: string }) => h.id === "opencode").detected, false);

  // 2. Skill preview with --harness agy alias
  const skillPreview = JSON.parse(
    runCli(["launch-cmd", "--skill", "ub-mode", "--harness", "agy", "--cwd", workspace, "--json"]),
  );
  assert.equal(skillPreview.target.kind, "skill");
  assert.equal(skillPreview.target.name, "ub-mode");
  assert.equal(skillPreview.harness.id, "antigravity");
  assert.equal(skillPreview.harness.binary, "agy");
  assert.equal(skillPreview.canLaunch, true);
  assert.equal(fs.existsSync(launchLog), false, "preview must never launch anything");

  // 3. Agent persona preview
  const personaPreview = JSON.parse(
    runCli(["launch-cmd", "--agent", "strict-reviewer", "--cwd", workspace, "--json"]),
  );
  assert.equal(personaPreview.target.kind, "agent");
  assert.equal(personaPreview.target.agentKind, "persona");
  assert.match(personaPreview.prompt, /persona/);
  assert.equal(personaPreview.harness.id, "grok");

  // 4. Ambiguous skill name fails clearly unless --pack is provided
  assert.throws(
    () => runCli(["launch-cmd", "--skill", "shared-name", "--cwd", workspace]),
    /multiple skills match "shared-name"/,
  );
  const disambiguated = JSON.parse(
    runCli(["launch-cmd", "--skill", "shared-name", "--pack", "installed:grok", "--cwd", workspace, "--json"]),
  );
  assert.equal(disambiguated.target.packId, "installed:grok");

  // 5. --launch without --preview-hash is refused
  assert.throws(
    () => runCli(["launch-cmd", "--skill", "ub-mode", "--harness", "agy", "--cwd", workspace, "--launch"]),
    /requires --preview-hash/,
  );

  // 6. --launch with exact --preview-hash launches detached stand-in terminal (skipped on macOS so tests never
  // open iTerm2 or Terminal.app through osascript under the user's login shell).
  if (!macos) {
    const launched = JSON.parse(
      runCli([
        "launch-cmd",
        "--skill",
        "ub-mode",
        "--harness",
        "agy",
        "--cwd",
        workspace,
        "--launch",
        "--preview-hash",
        skillPreview.previewHash,
        "--json",
      ]),
    );
    assert.equal(launched.launched, true);
    assert.equal(launched.binary, "agy");

    await assertLaunch(launchLog, launched.pid, workspace, skillPreview.command);
  }

  // 7. Sanitization of control chars in defaultTestPrompt
  const cleanPrompt = defaultTestPrompt({ kind: "skill", name: "evil\nname\twith\r\0chars" });
  assert.ok(!/[\r\n\t\0]/.test(cleanPrompt));
  assert.ok(cleanPrompt.includes("evil name with chars"));
});

// Intent: packdeck launch-cmd finds agents in ~/.local/bin and Homebrew fallback folders
// under a short PATH and launches them cleanly on Linux/macOS.
test("packdeck launch-cmd finds and launches ~/.local/bin and fallback-dir agents under a short PATH", { skip: windows && "POSIX fallback folders" }, async (t) => {
  const { root, workspace, env } = setupFixtureEnv(t, []);
  const home = path.join(root, "short-home");
  const localBin = path.join(home, ".local", "bin");
  const brewBin = path.join(root, "fake-homebrew", "bin");
  const shortBin = path.join(root, "short-path");
  const termBin = path.join(root, "term-bin");
  const agentRanLog = path.join(root, "agent-ran.txt");
  const termLog = path.join(root, "short-launch.json");
  for (const d of [localBin, brewBin, shortBin, termBin]) fs.mkdirSync(d, { recursive: true });

  const agyPath = makeExecutable(
    localBin,
    "agy",
    `#!/bin/sh\nprintf '%s|%s\\n' "$PWD" "$*" > ${JSON.stringify(agentRanLog)}\nexit 0\n`,
  );
  const grokPath = makeExecutable(brewBin, "grok");
  const fakeTerminal = makeExecutable(
    termBin,
    "fake-terminal",
    `${nodeLaunchLines}import { spawnSync } from "node:child_process";
import fs from "node:fs";
const argv = process.argv.slice(2);
const ran = spawnSync(argv[1], ["-c", 'cd -- "$1" && eval "$2"', "_", argv[5], argv[6]], { env: process.env, encoding: "utf8" });
const tmp = ${JSON.stringify(`${termLog}.tmp`)};
fs.writeFileSync(tmp, JSON.stringify({ envPath: process.env.PATH, status: ran.status, stderr: ran.stderr }));
fs.renameSync(tmp, ${JSON.stringify(termLog)});
`,
  );

  const shortEnv: NodeJS.ProcessEnv = {
    ...env,
    HOME: home,
    PATH: shortBin,
    PACKDECK_CLI_SYSTEM_DIRS: brewBin,
    PACKDECK_TERMINAL: fakeTerminal,
  };
  const bin = path.resolve("src/bin.js");
  const runCli = (cliArgs: string[]) =>
    execFileSync(process.execPath, [bin, ...cliArgs], { env: shortEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  const listed = JSON.parse(runCli(["launch-cmd", "--list-harnesses", "--json"]));
  const byId = Object.fromEntries(listed.harnesses.map((h: { id: string }) => [h.id, h]));
  assert.equal(byId.antigravity.detected, true);
  assert.equal(byId.antigravity.binaryPath, agyPath);
  assert.equal(byId.grok.detected, true);
  assert.equal(byId.grok.binaryPath, grokPath);
  assert.equal(byId.copilot.detected, false);

  const preview = JSON.parse(
    runCli(["launch-cmd", "--skill", "ub-mode", "--harness", "agy", "--cwd", workspace, "--prompt", "short path check", "--json"]),
  );
  assert.equal(preview.canLaunch, true);
  assert.equal(preview.harness.binaryPath, agyPath);
  assert.equal(preview.command, "agy -i 'short path check'");

  if (!macos) {
    const launched = JSON.parse(
      runCli([
        "launch-cmd",
        "--skill", "ub-mode",
        "--harness", "agy",
        "--cwd", workspace,
        "--prompt", "short path check",
        "--launch",
        "--preview-hash", preview.previewHash,
        "--json",
      ]),
    );
    assert.equal(launched.launched, true);
    for (let i = 0; i < 200 && !fs.existsSync(termLog); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(fs.existsSync(termLog), true, "stand-in terminal should record launch");
    const rec = JSON.parse(fs.readFileSync(termLog, "utf8"));
    assert.equal(rec.status, 0, `expected agy command to run cleanly, stderr: ${rec.stderr}`);
    assert.ok(rec.envPath.split(":").includes(localBin));
    assert.equal(fs.readFileSync(agentRanLog, "utf8").trim(), `${workspace}|-i short path check`);
  }
});

test("computeLaunchPreviewHash changes whenever any bound launch field changes", () => {
  const base = { harness: "claude" as const, command: "claude 'hi'", cwd: "/tmp/a", terminalId: "foot" };
  const h0 = computeLaunchPreviewHash(base);
  assert.notEqual(computeLaunchPreviewHash({ ...base, harness: "grok" }), h0);
  assert.notEqual(computeLaunchPreviewHash({ ...base, command: "claude 'bye'" }), h0);
  assert.notEqual(computeLaunchPreviewHash({ ...base, cwd: "/tmp/b" }), h0);
  assert.notEqual(computeLaunchPreviewHash({ ...base, terminalId: "kitty" }), h0);
  assert.notEqual(computeLaunchPreviewHash({ ...base, terminalId: null }), h0);
});
