// Intent, from the Loadout report: two project hooks that start the same program with different separate arguments
// must stay distinct active hooks, and the same hook in personal and project settings must be marked as running twice.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { openEngine } from "../src/engine.ts";
import { computeLoadout, formatLoadoutText } from "../src/loadout.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

const ARG_LISTS: string[][] = [
  [],
  ["a.js"],
  ["b.js"],
  ["A.js"],
  ["a.js", ""],
  ["a.js", "b.js"],
  ["b.js", "a.js"],
  ["a.js b.js"],
  ["a.js  b.js"],
  ["a.js", "--check"],
  ["a.js", "--fix"],
  ["--token=s3cret"],
];

const COMMANDS: Array<{ hook: Record<string, unknown>; key: string | string[] }> = [
  ...ARG_LISTS.map((args) => ({ hook: { type: "command", command: "node", args }, key: ["node", ...args] })),
  { hook: { type: "command", command: "node" }, key: ["node"] },
  { hook: { type: "command", command: "node a.js" }, key: ["node", "a.js"] },
  { hook: { type: "command", command: 'node "a.js"' }, key: ["node", "a.js"] },
  { hook: { type: "command", command: "node 'a.js b.js'" }, key: ["node", "a.js b.js"] },
  { hook: { type: "command", command: "node 'a.js  b.js'" }, key: ["node", "a.js  b.js"] },
  { hook: { type: "command", command: "grep 'a  b' x" }, key: ["grep", "a  b", "x"] },
  { hook: { type: "command", command: "grep 'a b' x" }, key: ["grep", "a b", "x"] },
  { hook: { type: "command", command: '"$CLAUDE_PROJECT_DIR"/check.sh -A' }, key: 'shell:"$CLAUDE_PROJECT_DIR"/check.sh -A' },
  { hook: { type: "command", command: '"$CLAUDE_PROJECT_DIR"/check.sh -a' }, key: 'shell:"$CLAUDE_PROJECT_DIR"/check.sh -a' },
  { hook: { type: "command", command: "${CLAUDE_PROJECT_DIR}/check.sh", args: ["-a"] }, key: ["${CLAUDE_PROJECT_DIR}/check.sh", "-a"] },
  { hook: { type: "command", command: "/opt/team tools/guard.sh", args: ["a.js"] }, key: ["/opt/team tools/guard.sh", "a.js"] },
  { hook: { type: "command", command: "/opt/team tools/guard.sh", args: ["b.js"] }, key: ["/opt/team tools/guard.sh", "b.js"] },
  { hook: { type: "command", command: "/opt/team", args: ["tools/guard.sh", "a.js"] }, key: ["/opt/team", "tools/guard.sh", "a.js"] },
  // sh gives the script the names that match a pattern without quotes. A line that holds the script in a variable names no
  // file Packdeck can open, so its words are all there is to compare. sh removes a backslash outside quotes and one of two in
  // double quotes, and keeps those in single quotes. On Windows Packdeck does not know the project's shell.
  ...(process.platform === "win32" ? [] : ([["'*.ts'", "'*.ts'"], ['"*.ts"', "'*.ts'"], ["*.ts", "*.ts"], ["'~lee/a'", "'~lee/a'"], ["~lee/a", "~lee/a"], ["'{a,b}'", "'{a,b}'"], ["{a,b}", "{a,b}"],
    ["\\*.ts", "'*.ts'"], ["\\.ts", ".ts"], ["'\\.ts'", "\\.ts"], ['"\\\\.ts"', "\\.ts"], ["'\\\\.ts'", "\\\\.ts"]] as const).map(([words, given]) => (
    { hook: { type: "command", command: `"$CLAUDE_PROJECT_DIR"/check.sh ${words}` }, key: `shell:"$CLAUDE_PROJECT_DIR"/check.sh ${given}` }))),
  ...(process.platform === "win32" ? [] : ["grep '\\.ts'", 'grep "\\\\.ts"', "grep \\\\.ts"].map((command) => ({ hook: { type: "command", command }, key: ["grep", "\\.ts"] }))),
];

const PAIRS = COMMANDS.flatMap((left, i) =>
  COMMANDS.map((right, j) => ({ left, right, matcher: `Tool_${i}_${j}` })),
);
const HIDDEN = /a\.js\b|b\.js\b|A\.js\b|--check|--fix|--token|s3cret|team tools|a  b/;

for (const together of [true, false]) {
  const where = together ? "both in the project" : "one personal and one in the project";
  test(`bounded check: Loadout marks a repeated command hook if and only if the program and argument list match identically (${where}, ${PAIRS.length} ordered pairs)`, (t) => {
    const home = scratchFolder(t, "packdeck-loadout-hook-args-");
    const homes = defaultHomes(home);
    const workspaceDir = path.join(home, "project");
    const write = (dir: string) => {
      const PreToolUse = PAIRS.map(({ left, right, matcher }) => ({
        matcher,
        hooks: together ? [left.hook, right.hook] : [dir === home ? right.hook : left.hook],
      }));
      fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".claude", "settings.json"), JSON.stringify({ hooks: { PreToolUse } }));
    };
    write(workspaceDir);
    if (!together) write(home);

    const report = computeLoadout(homes, homes.packdeck, { workspaceDir });
    const claude = report.agents.find((agent) => agent.harness === "claude")!;
    const hooks = claude.entries.filter((entry) => entry.kind === "hook");
    let expectedDuplicates = 0;

    for (const { left, right, matcher } of PAIRS) {
      const pair = hooks.filter((entry) => entry.matcher === matcher);
      const repeat = isDeepStrictEqual(left.key, right.key);
      if (repeat) expectedDuplicates += 1;
      const label = JSON.stringify([left.hook, right.hook]);
      assert.deepEqual(pair.map((entry) => entry.resolution).sort(), ["active", repeat ? "duplicate" : "active"], label);
      if (repeat) {
        const first = pair.find((entry) => entry.resolution === "active")!;
        const second = pair.find((entry) => entry.resolution === "duplicate")!;
        assert.equal(first.scope, "workspace", label);
        assert.equal(second.scope, together ? "workspace" : "installed", label);
        assert.equal(second.winnerId, first.id, label);
        assert.equal(second.activeOnSession, true, label);
        assert.match(second.winnerReason!, /runs twice/, label);
      }
    }

    assert.equal(claude.totals.duplicate, expectedDuplicates);
    assert.equal(claude.totals.byKind.hook.loaded, PAIRS.length * 2);
    assert.doesNotMatch(JSON.stringify(report), HIDDEN);
    assert.doesNotMatch(formatLoadoutText(report), HIDDEN);
  });
}

test("Loadout preserves hook argument identity across local project settings, Cursor hooks, Grok TOML, mixed-case type, non-string args, wildcard matcher, and disabled personal hooks", (t) => {
  const home = scratchFolder(t, "packdeck-loadout-hook-args-extra-");
  const homes = defaultHomes(home);
  const workspaceDir = path.join(home, "project");
  for (const dir of [
    homes.packdeck,
    path.join(home, ".claude"),
    path.join(home, ".grok"),
    path.join(workspaceDir, ".claude"),
    path.join(workspaceDir, ".cursor"),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fs.writeFileSync(
    path.join(home, ".claude", "settings.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Stashed", hooks: [{ type: "command", command: "node", args: ["stashed.js"] }] },
          { hooks: [{ type: "command", command: "node", args: ["any-tool.js"] }] },
        ],
      },
    }),
  );
  fs.writeFileSync(
    path.join(home, ".grok", "config.toml"),
    '[[hooks]]\nevent = "PreToolUse"\nmatcher = "Write"\ncommand = "node"\nargs = ["guard.js"]\n',
  );
  fs.writeFileSync(
    path.join(workspaceDir, ".claude", "settings.local.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "LocalDiff", hooks: [{ type: "command", command: "node", args: ["a.js"] }] },
          { matcher: "LocalSame", hooks: [{ type: "Command", command: "node", args: ["shared.js"] }] },
        ],
      },
    }),
  );
  fs.writeFileSync(
    path.join(workspaceDir, ".claude", "settings.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "LocalDiff", hooks: [{ type: "command", command: "node", args: ["b.js"] }] },
          { matcher: "LocalSame", hooks: [{ type: "command", command: "node", args: ["shared.js", 42] }] },
          { matcher: "Write", hooks: [{ type: "command", command: "node", args: ["guard.js"] }] },
          { matcher: "Stashed", hooks: [{ type: "command", command: "node", args: ["stashed.js"] }] },
          { matcher: "*", hooks: [{ type: "command", command: "node", args: ["any-tool.js"] }] },
        ],
      },
    }),
  );
  fs.writeFileSync(
    path.join(workspaceDir, ".cursor", "hooks.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", command: "node", args: ["a.js"] },
          { matcher: "Bash", command: "node", args: ["b.js"] },
        ],
      },
    }),
  );

  const requests = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false }));
  const stashedHook = requests["packdeck.hooks.list"]().find((h) => h.matcher === "Stashed")!;
  requests["packdeck.hooks.toggle"]({ id: stashedHook.id, enabled: false });

  const report = requests["packdeck.loadout"]({ workspaceDir });
  const hooksOf = (harness: string) =>
    report.agents.find((agent) => agent.harness === harness)!.entries.filter((entry) => entry.kind === "hook");

  const claudeHooks = hooksOf("claude");
  assert.deepEqual(
    claudeHooks.filter((e) => e.matcher === "LocalDiff").map((e) => e.resolution),
    ["active", "active"],
  );
  const localSame = claudeHooks.filter((e) => e.matcher === "LocalSame");
  assert.equal(localSame.find((e) => e.sourceLabel === ".claude/settings.local.json")?.resolution, "active");
  const localSameDup = localSame.find((e) => e.sourceLabel === ".claude/settings.json")!;
  assert.equal(localSameDup.resolution, "duplicate");
  assert.match(localSameDup.winnerReason!, /\.claude\/settings\.local\.json \(runs twice\)/);

  const stashedEntries = claudeHooks.filter((e) => e.matcher === "Stashed");
  assert.equal(stashedEntries.find((e) => e.scope === "workspace")?.resolution, "active");
  assert.equal(stashedEntries.find((e) => e.scope === "installed")?.resolution, "disabled");

  const wildcardEntries = claudeHooks.filter((e) => !e.matcher || e.matcher === "*");
  assert.equal(wildcardEntries.find((e) => e.scope === "workspace")?.resolution, "active");
  const wildcardPersonal = wildcardEntries.find((e) => e.scope === "installed")!;
  assert.equal(wildcardPersonal.resolution, "duplicate");
  assert.match(wildcardPersonal.winnerReason!, /\.claude\/settings\.json \(runs twice\)/);

  const cursorHooks = hooksOf("cursor");
  assert.deepEqual(cursorHooks.map((e) => e.resolution), ["active", "active"]);

  const grokWrite = hooksOf("grok").filter((e) => e.matcher === "Write");
  assert.equal(grokWrite.find((e) => e.scope === "workspace")?.resolution, "active");
  const grokPersonal = grokWrite.find((e) => e.scope === "installed")!;
  assert.equal(grokPersonal.resolution, "duplicate");
  assert.match(grokPersonal.winnerReason!, /\.claude\/settings\.json \(runs twice\)/);

  assert.doesNotMatch(JSON.stringify(report) + formatLoadoutText(report), /stashed\.js|shared\.js|guard\.js|any-tool\.js|a\.js|b\.js/);
});
