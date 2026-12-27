// Intent: a settings hook that explicitly names an interpreter but has an unclosed single or double quote must never
// displace a valid pack hook for the same script on macOS or Linux, while valid closed-quote equivalents still match
// and saved hook ids, approvals, settings and explicit args arrays keep their behavior.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { comparableHookIdentity, sameContent, writtenHookIdentity } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { readHookHome } from "../src/hook-home.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { scratchFolder } from "./scratch-folder.ts";

const POSIX = { skip: process.platform === "win32" && "needs macOS or Linux, whose POSIX shell validates quotes" };
const ROOT = "${CLAUDE_PLUGIN_ROOT}";
const SCRIPT = 'console.log("guard checked: " + JSON.stringify(process.argv.slice(2)));\n';

let restoreSearch = () => {};

function write(file: string, text: string, mode = 0o644): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
}

function declared(hooks: Array<{ matcher?: string; command: string; args?: string[] }>): string {
  return JSON.stringify({
    hooks: {
      PreToolUse: hooks.map(({ matcher = "Bash", command, args }) => ({
        matcher,
        hooks: [{ type: "command", command, ...(args ? { args } : {}) }],
      })),
    },
  });
}

function openWorkspace(t: TestContext, homeName = "work") {
  const root = scratchFolder(t, "packdeck-interpreter-quotes-");
  const home = path.join(root, homeName);
  const bin = path.join(root, "bin");
  for (const name of ["sh", "bash", "node", "python3"]) writeExecutableStandIn(bin, name);
  // Real node is needed to execute check.mjs in sh -c assertions; link node to the running Node binary.
  fs.rmSync(path.join(bin, "node"));
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  restoreSearch();
  restoreSearch = scopeExecutableSearch(bin);
  t.after(restoreSearch);
  const homes = defaultHomes(home);
  for (const agent of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(agent, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const panel = createPanelRequests(engine);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  return {
    root,
    home,
    bin,
    homes,
    engine,
    panel,
    plugin,
    add(hooks: Array<{ matcher?: string; command: string }>, files: Record<string, string>) {
      const pack = path.join(root, "guard");
      write(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
      write(path.join(pack, "hooks", "hooks.json"), declared(hooks));
      for (const [rel, text] of Object.entries(files)) write(path.join(pack, rel), text, rel.endsWith(".sh") ? 0o755 : 0o644);
      panel["packdeck.add"]({ source: pack, folders: [] });
      for (const { id, approvalHash } of panel["packdeck.hooks.list"]({ sourceKind: "library" })) {
        panel["packdeck.part.allow"]({ id, hash: approvalHash! });
      }
      panel["packdeck.profile.create"]({ name: "Work" });
      panel["packdeck.profile.add"]({ name: "Work", pack: "guard" });
    },
    commandsIn(file: string): string[] {
      if (!fs.existsSync(file)) return [];
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { hooks?: { PreToolUse?: Array<{ hooks?: Array<{ command?: string }> }> } };
      return (parsed.hooks?.PreToolUse ?? []).flatMap((group) => (group.hooks ?? []).map((hook) => hook.command ?? ""));
    },
  };
}

// Formal verification (bounded check).
// Rule: on macOS and Linux, a settings hook command naming an interpreter and a readable script with an unclosed
// single or double quote never matches a valid pack hook for that script, while a closed-quote command with the same
// literal arguments still matches. /bin/sh -nc and /bin/sh -c are the oracle, not the parser under test.
test("bounded check: every interpreter command rejected by sh for an unclosed quote never matches any valid pack hook for the same script (781 quote/escape strings plus comment, path and home-folder cases)", POSIX, (t) => {
  const { bin, home, homes } = openWorkspace(t, "First O'Last");
  const nodeProgram = path.join(fs.realpathSync(bin), "node");
  const script = path.join(home, "check.mjs");
  write(script, SCRIPT);
  const scriptBytes = fs.readFileSync(script);
  const hookHome = readHookHome(homes).everywhere;

  const chars = ["'", '"', "\\", "a", " "];
  const suffixes = [""];
  for (let from = 0, len = 1; len <= 4; len += 1) {
    for (const to = suffixes.length; from < to; from += 1) {
      for (const ch of chars) suffixes.push(suffixes[from] + ch);
    }
  }
  assert.equal(suffixes.length, 1 + 5 + 25 + 125 + 625);

  const quotedScript = `'${script.replaceAll("'", `'\\''`)}'`;
  const commands = suffixes.map((suffix) => `node ${quotedScript} ${suffix}`);
  const checked = spawnSync(
    "/bin/sh",
    ["-c", 'for cmd do /bin/sh -nc "$cmd" >/dev/null 2>&1; printf "%d\\n" "$?"; done', "sh", ...commands],
    { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" },
  );
  assert.equal(checked.status, 0, checked.stderr);
  const syntaxCodes = checked.stdout.trim().split("\n").map(Number);
  assert.equal(syntaxCodes.length, commands.length);

  const wordsRun = spawnSync(
    "/bin/sh",
    ["-c", String.raw`for s do (eval "set -- $s" && if [ "$#" -gt 0 ]; then printf '%s\0' "$@"; fi) 2>/dev/null; printf '\1'; done`, "sh", ...suffixes],
    { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8" },
  );
  assert.equal(wordsRun.status, 0, wordsRun.stderr);
  const shArgvs = wordsRun.stdout.split("\u0001").slice(0, -1).map((out) => (out.length === 0 ? [] : out.split("\0").slice(0, -1)));
  assert.equal(shArgvs.length, suffixes.length);

  // Build every valid pack hook identity reachable from sh-accepted argument vectors plus stripped-quote shapes.
  const argvSet = new Map<string, string[]>();
  for (const argv of [[], ["hi"], ["a"], ["aa"], ["a\\"], ["\\a"], ["a", "a"], ["a a"], ["a'a"], ['a"a'], ["a\\a"], ...shArgvs]) {
    argvSet.set(JSON.stringify(argv), argv);
  }
  const packIdentities = (anyLauncher: boolean) =>
    [...argvSet.values()].map((argv) =>
      comparableHookIdentity(
        "PreToolUse",
        "Bash",
        "command",
        `node ${quotedScript}${argv.map((arg) => ` '${arg.replaceAll("'", `'\\''`)}'`).join("")}`,
        null,
        scriptBytes,
        argv.join(" "),
        argv,
        null,
        anyLauncher ? null : [nodeProgram],
      ),
    );
  const emitPack = packIdentities(false);
  const listPack = packIdentities(true);

  let rejectedBySh = 0;
  let validLiteralMatches = 0;
  for (let i = 0; i < commands.length; i += 1) {
    const command = commands[i];
    const suffix = suffixes[i];
    const emitId = writtenHookIdentity({ event: "PreToolUse", matcher: "Bash", hookType: "command", target: command, argv: null }, home, { home: hookHome });
    const listId = writtenHookIdentity({ event: "PreToolUse", matcher: "Bash", hookType: "command", target: command, argv: null }, home, { anyLauncher: true, home: hookHome });
    if (syntaxCodes[i] !== 0) {
      rejectedBySh += 1;
      for (const pack of emitPack) assert.equal(sameContent(emitId, pack), false, `emission matched unclosed command ${JSON.stringify(command)}`);
      for (const pack of listPack) assert.equal(sameContent(listId, pack), false, `list matched unclosed command ${JSON.stringify(command)}`);
    } else if (!suffix.includes("\\")) {
      const expectedArgv = shArgvs[i];
      const expectedPack = comparableHookIdentity(
        "PreToolUse",
        "Bash",
        "command",
        `node ${quotedScript}${expectedArgv.map((arg) => ` '${arg.replaceAll("'", `'\\''`)}'`).join("")}`,
        null,
        scriptBytes,
        expectedArgv.join(" "),
        expectedArgv,
        null,
        [nodeProgram],
      );
      assert.equal(sameContent(emitId, expectedPack), true, `valid command ${JSON.stringify(command)} must still match argv ${JSON.stringify(expectedArgv)}`);
      validLiteralMatches += 1;
    }
  }
  assert.ok(rejectedBySh > 300, `expected >300 sh-rejected unclosed quote cases, got ${rejectedBySh}`);
  assert.ok(validLiteralMatches > 100, `expected >100 valid closed-quote matches, got ${validLiteralMatches}`);

  // Extra edge cases beyond the 4-char suffix alphabet: unclosed quotes around interpreter/script, comments, newlines,
  // apostrophe sequences, home-folder paths, and escaped closing quotes.
  const plainScript = path.join(home, "plain.mjs");
  write(plainScript, SCRIPT);
  const plainBytes = fs.readFileSync(plainScript);
  const packFor = (argv: string[], anyLauncher: boolean) =>
    comparableHookIdentity(
      "PreToolUse",
      "Bash",
      "command",
      `node '${plainScript.replaceAll("'", `'\\''`)}'${argv.map((arg) => ` '${arg.replaceAll("'", `'\\''`)}'`).join("")}`,
      null,
      plainBytes,
      argv.join(" "),
      argv,
      null,
      anyLauncher ? null : [nodeProgram],
    );
  const emitControls = [["hi"], [], ["hi\\"], ["hi", "#", "dont\nhi"]].map((argv) => packFor(argv, false));
  const listControls = [["hi"], [], ["hi\\"], ["hi", "#", "dont\nhi"]].map((argv) => packFor(argv, true));

  const unclosedCases = [
    `node ~/plain.mjs "hi`,
    `node ~/plain.mjs 'hi`,
    `node "$HOME/plain.mjs" "hi`,
    `node "$HOME/plain.mjs`,
    `node '~/plain.mjs`,
    `"node ~/plain.mjs hi`,
    `'node ~/plain.mjs hi`,
    `node "${plainScript}`,
    `node ~/plain.mjs hi"`,
    `node ~/plain.mjs hi'`,
    `node ~/plain.mjs "hi\\"`,
    `node ~/plain.mjs "hi\\\\\\"`,
    `node ~/plain.mjs \\"hi"`,
    `node ~/plain.mjs \\'hi'`,
    `node ~/plain.mjs 'it'\\''s`,
    `node ~/plain.mjs "hi" "`,
    `node ~/plain.mjs hi # don't\n'hi`,
    `node ~/plain.mjs hi#"`,
  ];
  const extraChecked = spawnSync(
    "/bin/sh",
    ["-c", 'for cmd do /bin/sh -nc "$cmd" >/dev/null 2>&1; printf "%d\\n" "$?"; done', "sh", ...unclosedCases],
    { env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8" },
  );
  assert.equal(extraChecked.status, 0, extraChecked.stderr);
  const extraCodes = extraChecked.stdout.trim().split("\n").map(Number);
  assert.equal(extraCodes.length, unclosedCases.length);
  for (let i = 0; i < unclosedCases.length; i += 1) {
    assert.notEqual(extraCodes[i], 0, `expected sh -nc to reject ${JSON.stringify(unclosedCases[i])}`);
    const cmd = unclosedCases[i];
    const emitId = writtenHookIdentity({ event: "PreToolUse", matcher: "Bash", hookType: "command", target: cmd, argv: null }, home, { home: hookHome });
    const listId = writtenHookIdentity({ event: "PreToolUse", matcher: "Bash", hookType: "command", target: cmd, argv: null }, home, { anyLauncher: true, home: hookHome });
    for (const pack of emitControls) assert.equal(sameContent(emitId, pack), false, `emission matched ${JSON.stringify(cmd)}`);
    for (const pack of listControls) assert.equal(sameContent(listId, pack), false, `list matched ${JSON.stringify(cmd)}`);
  }
  // Two different broken quote forms must not collide with each other either.
  const dqId = writtenHookIdentity({ event: "PreToolUse", matcher: "Bash", hookType: "command", target: `node ~/plain.mjs "hi`, argv: null }, home, { home: hookHome });
  const sqId = writtenHookIdentity({ event: "PreToolUse", matcher: "Bash", hookType: "command", target: `node ~/plain.mjs 'hi`, argv: null }, home, { home: hookHome });
  assert.equal(sameContent(dqId, sqId), false, "different unclosed quote forms must not share a digest");

  // Valid closed-quote controls with ~ and $HOME still match, including single-quoted trailing backslash.
  for (const [cmd, expected] of [
    [`node ~/plain.mjs "hi"`, packFor(["hi"], false)],
    [`node "$HOME/plain.mjs" 'hi'`, packFor(["hi"], false)],
    [`node ~/plain.mjs 'hi\\'`, packFor(["hi\\"], false)],
  ] as const) {
    const emitId = writtenHookIdentity({ event: "PreToolUse", matcher: "Bash", hookType: "command", target: cmd, argv: null }, home, { home: hookHome });
    assert.equal(sameContent(emitId, expected), true, `valid control ${JSON.stringify(cmd)} must still match`);
  }

  // A valid command with an apostrophe inside a # comment must still match its other home-folder spelling.
  const tildeComment = `node ~/plain.mjs hi # don't skip`;
  const fullComment = `node '${plainScript.replaceAll("'", `'\\''`)}' hi # don't skip`;
  for (const cmd of [tildeComment, fullComment]) {
    assert.equal(spawnSync("/bin/sh", ["-nc", cmd], { env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8" }).status, 0, `expected sh -nc to accept ${JSON.stringify(cmd)}`);
  }
  for (const anyLauncher of [false, true]) {
    const left = writtenHookIdentity({ event: "PreToolUse", matcher: "Bash", hookType: "command", target: tildeComment, argv: null }, home, { anyLauncher, home: hookHome });
    const right = writtenHookIdentity({ event: "PreToolUse", matcher: "Bash", hookType: "command", target: fullComment, argv: null }, home, { anyLauncher, home: hookHome });
    assert.equal(sameContent(left, right), true, `comment apostrophe spellings must still match (anyLauncher=${anyLauncher})`);
  }
});

test("applying a profile beside an unclosed-quote settings hook keeps and runs the approved pack hook across Claude, Codex and Grok, while closed quotes still displace it and rebuild restores it", POSIX, (t) => {
  for (const [agent, openQuote, closeQuote] of [
    ["claude", '"hi', '"hi"'],
    ["codex", "'hi", "'hi'"],
    ["grok", '"hi', '"hi"'],
  ] as const) {
    const s = openWorkspace(t, `home-${agent}`);
    const installedScript = path.join(s.home, "check.mjs");
    write(installedScript, SCRIPT);
    s.add([{ matcher: "Bash", command: `node "${ROOT}/check.mjs" hi` }], { "check.mjs": SCRIPT });
    const approvalsFile = path.join(s.homes.packdeck, "approvals.json");
    const approvalsBefore = fs.readFileSync(approvalsFile, "utf8");
    const packPart = s.panel["packdeck.hooks.list"]({ sourceKind: "library" })[0];

    const settingsFile =
      agent === "claude"
        ? path.join(s.homes.claude, "settings.json")
        : agent === "codex"
          ? path.join(s.homes.codex, "hooks.json")
          : path.join(s.homes.grok, "config.toml");
    const writeSettings = (arg: string) => {
      const command = `node ${installedScript} ${arg}`;
      let body: string;
      if (agent === "grok") {
        const prefix = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, "utf8").split(/(?:^|\n)# test-hook\n/)[0].trimEnd() : "";
        body = `${prefix ? `${prefix}\n\n` : ""}# test-hook\n[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = ${JSON.stringify(command)} }]\n`;
      } else {
        const existing = fs.existsSync(settingsFile) ? (JSON.parse(fs.readFileSync(settingsFile, "utf8")) as Record<string, unknown>) : {};
        body = `${JSON.stringify({ ...existing, ...JSON.parse(declared([{ matcher: "Bash", command }])) }, null, 2)}\n`;
      }
      write(settingsFile, body);
      return { command, body };
    };

    const pluginFile =
      agent === "claude"
        ? path.join(s.plugin, "hooks", "hooks.json")
        : agent === "codex"
          ? path.join(s.plugin, "hooks", "codex-hooks.json")
          : path.join(s.homes.grok, "plugins", "pd-work", "hooks", "hooks.json");
    const pluginFolder = agent === "grok" ? path.join(s.homes.grok, "plugins", "pd-work") : s.plugin;

    // Profile on first, then add malformed settings hook: neither hooks.list nor dedupe may flag active-duplicate.
    s.panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
    const broken = writeSettings(openQuote);
    assert.notEqual(spawnSync("/bin/sh", ["-nc", broken.command], { encoding: "utf8" }).status, 0);
    assert.equal(s.panel["packdeck.hooks.list"]({ sourceKind: "library" })[0].duplicateStatus.status, "unique", `${agent}: added malformed hook must not flag active-duplicate`);
    assert.equal(s.panel["packdeck.dedupe"]({}).activeDuplicates.length, 0);

    // Re-apply profile beside malformed settings hook: working pack hook stays and runs cleanly.
    s.panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
    s.panel["packdeck.profile.switch"]({ name: "Work", enabled: true });

    const kept = s.commandsIn(pluginFile);
    assert.equal(kept.length, 1, `${agent}: unclosed quote must keep pack hook`);
    const ran = spawnSync("/bin/sh", ["-c", kept[0]], {
      env: { HOME: s.home, PATH: `${s.bin}:/usr/bin:/bin`, CLAUDE_PLUGIN_ROOT: pluginFolder, PLUGIN_ROOT: pluginFolder, GROK_PLUGIN_ROOT: pluginFolder },
      encoding: "utf8",
    });
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout.trim(), 'guard checked: ["hi"]');
    if (agent === "claude") {
      // Grok reads Claude settings too, so Grok's plugin must also keep the pack hook.
      assert.equal(s.commandsIn(path.join(s.homes.grok, "plugins", "pd-work", "hooks", "hooks.json")).length, 1);
    }

    const listBroken = s.panel["packdeck.hooks.list"]({});
    const packBroken = listBroken.find((hook) => hook.id === packPart.id)!;
    const ownBroken = listBroken.find((hook) => hook.sourceKind === "installed")!;
    assert.equal(packBroken.duplicateStatus.status, "unique", `${agent}: pack hook must not be marked duplicate`);
    assert.equal(ownBroken.duplicateStatus.status, "unique", `${agent}: settings hook must stay unique`);
    const savedId = ownBroken.id;
    assert.equal(s.panel["packdeck.dedupe"]({}).activeDuplicates.length, 0);
    assert.equal(s.panel["packdeck.dedupe"]({}).omissions.length, 0);
    const settingsBeforeDedupe = fs.readFileSync(settingsFile, "utf8");
    assert.ok(settingsBeforeDedupe.includes(JSON.stringify(broken.command)), `${agent}: settings hook command must stay intact`);
    s.panel["packdeck.dedupe"]({ fix: true });
    assert.equal(s.commandsIn(pluginFile).length, 1, `${agent}: dedupe --fix must keep pack hook`);
    assert.equal(fs.readFileSync(settingsFile, "utf8"), settingsBeforeDedupe);
    assert.equal(fs.readFileSync(approvalsFile, "utf8"), approvalsBefore);

    // Closing the quote restores valid displacement.
    s.panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
    const valid = writeSettings(closeQuote);
    assert.equal(spawnSync("/bin/sh", ["-nc", valid.command], { encoding: "utf8" }).status, 0);
    s.panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
    assert.equal(s.commandsIn(pluginFile).length, 0, `${agent}: closed quote must still displace pack hook`);
    const packClosed = s.panel["packdeck.hooks.list"]({ sourceKind: "library" })[0];
    assert.equal(packClosed.duplicateStatus.status, "inactive-duplicate", `${agent}: closed quote marks inactive-duplicate`);
    assert.equal(s.panel["packdeck.hooks.list"]({ sourceKind: "installed" })[0].id, savedId, "saved settings hook id must not change");

    // Breaking the quote again and rebuilding restores the working pack hook without editing settings or approvals.
    const beforeBreak = fs.readFileSync(settingsFile, "utf8");
    const brokenAgainBody = beforeBreak.replace(JSON.stringify(valid.command), JSON.stringify(broken.command));
    assert.notEqual(brokenAgainBody, beforeBreak, `${agent}: expected valid command in settings file`);
    write(settingsFile, brokenAgainBody);
    s.panel["packdeck.dedupe"]({ fix: true });
    const restored = s.commandsIn(pluginFile);
    assert.equal(restored.length, 1, `${agent}: rebuild after breaking quote must restore pack hook`);
    const rerun = spawnSync("/bin/sh", ["-c", restored[0]], {
      env: { HOME: s.home, PATH: `${s.bin}:/usr/bin:/bin`, CLAUDE_PLUGIN_ROOT: pluginFolder, PLUGIN_ROOT: pluginFolder, GROK_PLUGIN_ROOT: pluginFolder },
      encoding: "utf8",
    });
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.equal(rerun.stdout.trim(), 'guard checked: ["hi"]');
    assert.equal(fs.readFileSync(settingsFile, "utf8"), brokenAgainBody);
    assert.equal(fs.readFileSync(approvalsFile, "utf8"), approvalsBefore);
  }
});

test("explicit args arrays carrying a literal quote character still match, while direct-start and interpreter hooks with unclosed shell quotes stay distinct", POSIX, (t) => {
  const s = openWorkspace(t, "explicit-args");
  const installedScript = path.join(s.home, "check.mjs");
  const directScript = path.join(s.home, "direct.sh");
  const directBody = "#!/bin/sh\necho ok\n";
  write(installedScript, SCRIPT);
  write(directScript, directBody, 0o755);

  s.add(
    [
      { matcher: "Read", command: `node "${ROOT}/check.mjs" '"hi'` },
      { matcher: "Write", command: `"${ROOT}/direct.sh" hi` },
    ],
    { "check.mjs": SCRIPT, "direct.sh": directBody },
  );
  write(
    path.join(s.homes.claude, "settings.json"),
    declared([
      { matcher: "Read", command: "node", args: [installedScript, '"hi'] },
      { matcher: "Write", command: `${directScript} "hi` },
    ]),
  );
  s.panel["packdeck.profile.switch"]({ name: "Work", enabled: true });

  const claudePlugin = path.join(s.plugin, "hooks", "hooks.json");
  const kept = s.commandsIn(claudePlugin);
  // Read (explicit args) is displaced; Write (direct script with unclosed quote) stays.
  assert.equal(kept.length, 1);
  assert.match(kept[0], /direct\.sh/);
  const byMatcher = Object.fromEntries(s.panel["packdeck.hooks.list"]({ sourceKind: "library" }).map((hook) => [hook.matcher, hook.duplicateStatus.status]));
  assert.deepEqual(byMatcher, { Read: "inactive-duplicate", Write: "unique" });
});
