// Intent: when a library pack's plugin.json, hooks/hooks.json, .mcp.json, or a command or subagent file cannot be read,
// packdeck hooks, packdeck mcp, packdeck commands, packdeck agents, the desktop app's Hooks, MCP, Commands and Subagents
// tabs, and packdeck parts must name that file with the reason instead of saying nothing was found, keep listing every
// readable item that does not need an unreadable file, and leave unaffected lists clean. VISION.md: "Failures are named,
// never guessed."
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { hubTabShown, unreadPackFilesForTab, unreadPackTitle } from "../desktop/src/panel/hub-shared.ts";
import type { HubTab } from "../desktop/src/panel/panel-state.tsx";
import { LIMITS } from "../src/checks.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, packFilesRoot } from "../src/paths.ts";
import type { PartKind } from "../src/plugin-parts.ts";
import { denyList, denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { panelWindow, tick, waitForDom } from "./panel-setup.ts";
import { scratchFolder } from "./scratch-folder.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(REPO_ROOT, "src", "bin.js");

const SQL = "---\nname: sql-tuning\ndescription: Finds slow queries\n---\n\nRead the query plan first.\n";
const DEPLOY = "---\ndescription: Deploys the branch to staging\n---\n\nDeploy the branch.\n";
const TESTER = "---\nname: tester\ndescription: Runs the tests a change needs\n---\n\nRun the tests.\n";
const GUARD = JSON.stringify({
  hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/scripts/guard.js" }] }],
  },
});
const NOTES = { notes: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/notes.js"] } };
const SCRIPTS = { "scripts/guard.js": "process.exit(0);\n", "scripts/notes.js": "process.stdin.resume();\n" };
const EVERY_KIND = "commands, subagents, hooks and tool servers";

const EVERY_PART: Record<string, string> = {
  ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack" }),
  "skills/sql-tuning/SKILL.md": SQL,
  "commands/deploy.md": DEPLOY,
  "agents/tester.md": TESTER,
  "hooks/hooks.json": GUARD,
  ".mcp.json": JSON.stringify({ mcpServers: NOTES }),
  ...SCRIPTS,
};

const SECOND_PACK: Record<string, string> = {
  ".claude-plugin/plugin.json": JSON.stringify({ name: "helper-pack" }),
  "skills/lint-docs/SKILL.md": "---\nname: lint-docs\ndescription: Checks prose links\n---\n\nCheck links.\n",
  "commands/lint.md": "---\ndescription: Runs the doc linter\n---\n\nRun lint.\n",
  "agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews diffs\n---\n\nCheck diffs.\n",
  "hooks/hooks.json": JSON.stringify({
    hooks: {
      PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/scripts/lint.js" }] }],
    },
  }),
  ".mcp.json": JSON.stringify({ mcpServers: { docs: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/docs.js"] } } }),
  "scripts/lint.js": "process.exit(0);\n",
  "scripts/docs.js": "process.stdin.resume();\n",
};

function writeTree(folder: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(folder, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, "utf8");
  }
}

function makeEnv(root: string): NodeJS.ProcessEnv {
  const homes = defaultHomes(root);
  return {
    PATH: process.env.PATH ?? "",
    HOME: root,
    USERPROFILE: root,
    PACKDECK_HOME: homes.packdeck,
    PACKDECK_CLAUDE_HOME: homes.claude,
    PACKDECK_CODEX_HOME: homes.codex,
    PACKDECK_GEMINI_HOME: homes.gemini,
    PACKDECK_GEMINI_CLI_HOME: homes.geminiCli,
    PACKDECK_GROK_HOME: homes.grok,
    PACKDECK_GROK_SYSTEM_DIR: path.join(root, "grok-system"),
    PACKDECK_PI_HOME: homes.pi,
    PACKDECK_COPILOT_HOME: homes.copilot,
    PACKDECK_KIMI_HOME: homes.kimi,
    PACKDECK_KIMI_CODE_HOME: homes.kimiCode,
    PACKDECK_OPENCODE_HOME: homes.opencode,
    PACKDECK_CURSOR_HOME: homes.cursor,
    PACKDECK_AGENTS_HOME: homes.agents,
    PACKDECK_REGISTER_CLI: "0",
  };
}

function setupLibrary(t: TestContext, files: Record<string, string>, extraPacks: Record<string, Record<string, string>> = {}) {
  const root = scratchFolder(t, "packdeck-unread-lists-");
  const homes = defaultHomes(root);
  for (const folder of [homes.packdeck, homes.claude, homes.codex]) fs.mkdirSync(folder, { recursive: true });
  writeTree(path.join(root, "team-pack"), files);
  for (const [name, packFiles] of Object.entries(extraPacks)) writeTree(path.join(root, name), packFiles);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(path.join(root, "team-pack"));
  for (const name of Object.keys(extraPacks)) engine.add(path.join(root, name));
  return {
    root,
    homes,
    env: makeEnv(root),
    engine,
    pack,
    at: (file: string, packId = pack.id) => path.join(packFilesRoot(homes.packdeck, packId), file),
    snapshot: () => createPanelRequests(engine)["packdeck.snapshot"](),
  };
}

type CliRun = { status: number | string; stdout: string; stderr: string };
const runCli = (env: NodeJS.ProcessEnv, args: string[]): Promise<CliRun> =>
  new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env, encoding: "utf8" }, (error, stdout, stderr) => resolve({ status: error ? error.code ?? "killed" : 0, stdout, stderr }));
  });

// Checks that only read one library can share it, four at a time.
async function together(checks: Array<() => Promise<void>>): Promise<void> {
  const waiting = [...checks];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let check = waiting.shift(); check; check = waiting.shift()) await check();
  }));
}

type PartsRow = { kind: string; packId?: string; file?: string; folder?: string; reason?: string };
const stripCode = (text: string) => text.replace(/ \((?:EACCES|EPERM)\)/, "");
const unreadRows = (rows: PartsRow[]) =>
  rows
    .filter((row) => row.kind === "unread" || row.kind === "unsearched")
    .map((row) => ({ ...row, reason: stripCode(row.reason ?? "") }))
    .sort((a, b) => (a.file ?? a.folder ?? "").localeCompare(b.file ?? b.folder ?? "") || a.reason.localeCompare(b.reason));

function linkOutside(place: string, outside: string): string {
  const moved = path.join(outside, `${path.basename(place)}-${fs.readdirSync(outside).length}`);
  const kind = fs.statSync(place).isDirectory() ? "junction" : "file";
  fs.renameSync(place, moved);
  fs.symlinkSync(moved, place, kind);
  return moved;
}

// Bounded check of one rule on the real engine and panel snapshot: whichever combination of a library pack's plugin.json,
// hooks/hooks.json, .mcp.json, command file and subagent file cannot be read, the parts list (whole library, whole-pack
// profile, and single-part profiles), the hook, MCP, command and subagent listings, and the app's snapshot and tab
// visibility each name every unreadable file that affects them, keep showing every readable item that does not need an
// unreadable file, keep every affected tab visible even at count 0, and name nothing for an unaffected list or a profile
// whose own picked items are all shown. All 2^5 = 32 subsets are tried.
test("bounded check: whichever combination of a pack's manifest, hooks, MCP, command and subagent files cannot be read, parts, listings, and app tabs name every affected file and keep readable items", { skip: readsEverything }, (t) => {
  const { engine, pack, at, snapshot } = setupLibrary(t, EVERY_PART);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id);
  const picks = [
    ["command", "deploy"],
    ["agent", "tester"],
    ["hook", "hook on PreToolUse matching Bash"],
    ["mcp", "notes"],
  ] as const;
  for (const [kind, memberName] of picks) {
    engine.createProfile(`One ${kind}`);
    engine.addToProfile(`One ${kind}`, pack.id, undefined, undefined, { kind, memberName });
  }
  engine.createProfile("Reader");
  engine.addToProfile("Reader", pack.id, "sql-tuning");

  const manifest = ".claude-plugin/plugin.json";
  const hooksFile = "hooks/hooks.json";
  const mcpFile = ".mcp.json";
  const commandFile = "commands/deploy.md";
  const agentFile = "agents/tester.md";
  const files = [manifest, hooksFile, mcpFile, commandFile, agentFile] as const;

  const specs: Array<{
    kind: PartKind;
    member: "command" | "agent" | "hook" | "mcp";
    tab: HubTab;
    words: string;
    own: string;
    partRow: { kind: "unread"; packId: string; file: string; reason: string };
  }> = [
    {
      kind: "command",
      member: "command",
      tab: "commands",
      words: "commands",
      own: commandFile,
      partRow: { kind: "unread", packId: "team-pack", file: commandFile, reason: `the command deploy.md cannot be shown; Packdeck could not read ${commandFile}` },
    },
    {
      kind: "agent",
      member: "agent",
      tab: "agents",
      words: "subagents",
      own: agentFile,
      partRow: { kind: "unread", packId: "team-pack", file: agentFile, reason: `the subagent tester.md cannot be shown; Packdeck could not read ${agentFile}` },
    },
    {
      kind: "hook",
      member: "hook",
      tab: "hooks",
      words: "hooks",
      own: hooksFile,
      partRow: { kind: "unread", packId: "team-pack", file: hooksFile, reason: `any hooks declared in ${hooksFile} cannot be shown; Packdeck could not read ${hooksFile}` },
    },
    {
      kind: "server",
      member: "mcp",
      tab: "mcp",
      words: "tool servers",
      own: mcpFile,
      partRow: { kind: "unread", packId: "team-pack", file: mcpFile, reason: `any tool servers declared in ${mcpFile} cannot be shown; Packdeck could not read ${mcpFile}` },
    },
  ];

  const shownKinds = (rows: PartsRow[]) =>
    rows.map((row) => row.kind).filter((kind) => kind === "command" || kind === "agent" || kind === "hook" || kind === "server").sort();

  let tried = 0;
  for (let mask = 0; mask < 1 << files.length; mask += 1) {
    const closed = files.filter((_, bit) => (mask & (1 << bit)) !== 0);
    const label = `closed: ${closed.join(", ") || "none"}`;
    const reopen = closed.map((file) => denyRead(at(file)));
    try {
      const readableKinds = specs
        .filter(({ own }) => !closed.includes(manifest) && !closed.includes(own))
        .map(({ kind }) => kind)
        .sort();

      const wholeExpectedUnread = [
        ...(closed.includes(manifest)
          ? [{ kind: "unread", packId: "team-pack", file: manifest, reason: `any ${EVERY_KIND} that need ${manifest} cannot be shown; Packdeck could not read ${manifest}` }]
          : []),
        ...specs.filter(({ own }) => closed.includes(own)).map(({ partRow }) => partRow),
      ].sort((a, b) => a.file.localeCompare(b.file) || a.reason.localeCompare(b.reason));

      for (const profile of [undefined, "Daily"] as const) {
        const rows = engine.parts(profile) as PartsRow[];
        assert.deepEqual(shownKinds(rows), readableKinds, `parts(${profile ?? "all"}) shown, ${label}`);
        assert.deepEqual(unreadRows(rows), wholeExpectedUnread, `parts(${profile ?? "all"}) unread, ${label}`);
      }

      for (const spec of specs) {
        const rows = engine.parts(`One ${spec.member}`) as PartsRow[];
        const readable = readableKinds.includes(spec.kind);
        assert.deepEqual(shownKinds(rows), readable ? [spec.kind] : [], `One ${spec.member} shown, ${label}`);
        const expectedProfileUnread = [
          ...(closed.includes(manifest)
            ? [{ kind: "unread", packId: "team-pack", file: manifest, reason: `any ${spec.words} that need ${manifest} cannot be shown; Packdeck could not read ${manifest}` }]
            : []),
          ...(closed.includes(spec.own) ? [spec.partRow] : []),
        ].sort((a, b) => a.file.localeCompare(b.file) || a.reason.localeCompare(b.reason));
        assert.deepEqual(unreadRows(rows), expectedProfileUnread, `One ${spec.member} unread, ${label}`);
      }

      assert.deepEqual(engine.parts("Reader"), [], `Reader, ${label}`);

      const snap = snapshot();
      const listsByKind: Record<PartKind, { engineCount: number; snapCount: number; tab: HubTab; own: string }> = {
        command: { engineCount: engine.commands().length, snapCount: snap.commands.length, tab: "commands", own: commandFile },
        agent: { engineCount: engine.agents().length, snapCount: snap.subagents.length, tab: "agents", own: agentFile },
        hook: { engineCount: engine.hooks().length, snapCount: snap.hooks.length, tab: "hooks", own: hooksFile },
        server: { engineCount: engine.mcpServers().length, snapCount: snap.mcpServers.length, tab: "mcp", own: mcpFile },
      };

      for (const [kind, info] of Object.entries(listsByKind) as Array<[PartKind, (typeof listsByKind)[PartKind]]>) {
        const expectedCount = readableKinds.includes(kind) ? 1 : 0;
        const expectedFiles = [
          ...(closed.includes(manifest) ? [manifest] : []),
          ...(closed.includes(info.own) ? [info.own] : []),
        ].sort();
        assert.equal(info.engineCount, expectedCount, `engine ${kind} count, ${label}`);
        assert.equal(info.snapCount, expectedCount, `snapshot ${kind} count, ${label}`);
        assert.deepEqual(
          engine.unreadPackFiles({ kind }).map((item) => item.file).sort(),
          expectedFiles,
          `engine.unreadPackFiles(${kind}), ${label}`,
        );
        const tabUnread = unreadPackFilesForTab(snap.unreadPackFiles, info.tab);
        assert.deepEqual(
          tabUnread.map((item) => item.file).sort(),
          expectedFiles,
          `unreadPackFilesForTab(${info.tab}), ${label}`,
        );
        // Every affected tab has either a readable item or a pack file failure to report, so it must stay visible.
        assert.equal(hubTabShown(info.tab, info.snapCount, "skills", tabUnread.length > 0), true, `hubTabShown(${info.tab}), ${label}`);
      }
      tried += 1;
    } finally {
      for (const allow of reopen) allow();
    }
  }
  assert.equal(tried, 32);
  assert.deepEqual(snapshot().unreadPackFiles, []);
  t.diagnostic(`${tried} subsets checked`);
});

// Regression: a library skill can declare a hook even without a plugin manifest. VISION.md requires naming read
// failures, and docs/plugin-parts.md says agents run skill hooks but not tool servers from the same front matter.
test("bounded check: unreadable library skills are named as possible hook sources in hooks, the Hooks tab and parts", async (t) => {
  const sql = "plugins/db/skills/sql-tuning/SKILL.md";
  const watch = "skills/watch-tests/SKILL.md";
  const files: Record<string, string> = {
    "plugins/db/.claude-plugin/plugin.json": JSON.stringify({ name: "database" }),
    "plugins/db/scripts/guard.js": SCRIPTS["scripts/guard.js"],
    [sql]: SQL.replace("\n---\n", `\nhooks: ${JSON.stringify(JSON.parse(GUARD).hooks)}\n---\n`),
    [watch]: fs.readFileSync(path.join(REPO_ROOT, "test/fixtures/embedded", watch), "utf8"),
  };
  const { root, engine, at, snapshot, env, pack } = setupLibrary(t, files);
  engine.createProfile("Guard");
  engine.addToProfile("Guard", pack.id, undefined, undefined, { kind: "hook", memberName: "hook on PreToolUse matching Bash in skills/sql-tuning/SKILL.md" });
  const modes = ["readable"];
  if (!readsEverything) modes.push("closed", "unlisted parent");
  modes.push("oversized", "linked folder");
  if (canLinkFiles(t, root)) modes.push("linked");
  for (const db of modes) for (const tests of modes) {
    const label = `database: ${db}, watch-tests: ${tests}`;
    const events: string[] = [];
    const readable: string[] = [];
    const warnings: Array<{ file: string; reason: string }> = [];
    const restore: Array<() => void> = [];
    try {
      for (const [file, event, mode] of [[sql, "PreToolUse", db], [watch, "PostToolUse", tests]]) {
        if (mode === "readable") {
          events.push(event);
          readable.push(file);
          continue;
        }
        let why = "";
        if (mode === "closed" || mode === "unlisted parent") {
          restore.push(denyRead(at(file)));
          // The skill remains reachable by name even when listing its parent fails. No manifest need be there to warn about.
          if (mode === "unlisted parent") restore.push(denyList(path.dirname(path.dirname(at(file)))));
        } else if (mode === "oversized") {
          fs.truncateSync(at(file), LIMITS.fileBytes + 1);
          restore.push(() => fs.writeFileSync(at(file), files[file]));
          why = " (it is larger than 5 MB)";
        } else {
          const folder = mode === "linked folder";
          const place = folder ? path.dirname(at(file)) : at(file);
          const moved = linkOutside(place, root);
          restore.push(() => { fs.unlinkSync(place); fs.renameSync(moved, place); });
          why = ` (${folder ? `its folder ${path.posix.dirname(file)}` : "it"} is a link, which Packdeck does not follow)`;
        }
        warnings.push({ file, reason: `any hooks declared in ${file} cannot be shown; Packdeck could not read ${file}${why}` });
      }
      const cli = await runCli(env, ["hooks", "--json"]);
      assert.equal(cli.status, 0, cli.stderr);
      assert.deepEqual(JSON.parse(cli.stdout).map((hook) => hook.event).sort(), events.sort(), label);
      assert.deepEqual(cli.stderr.trim().split(/\r?\n/).filter(Boolean).map(stripCode), warnings.map(({ reason }) => `warning: ${pack.id}: ${reason}`), label);
      const snap = snapshot();
      assert.deepEqual(snap.hooks.map((hook) => hook.event).sort(), events, label);
      assert.deepEqual(unreadPackFilesForTab(snap.unreadPackFiles, "hooks").map((item) => item.file), warnings.map(({ file }) => file), label);
      assert.deepEqual(unreadPackFilesForTab(snap.unreadPackFiles, "mcp"), [], label);
      const rows = engine.parts();
      assert.deepEqual(rows.flatMap((row) => row.kind === "hook" ? [path.posix.join(row.root, row.config)] : []).sort(), readable, label);
      assert.deepEqual(unreadRows(rows), warnings.map((item) => ({ kind: "unread", packId: pack.id, ...item })), label);
      const picked = unreadRows(engine.parts("Guard"));
      if (db === "readable") assert.deepEqual(picked, [], label);
      else assert.ok(picked.some((row) => row.file === sql), label);
    } finally {
      for (const reset of restore) reset();
    }
  }
  assert.deepEqual(snapshot().unreadPackFiles, []);
  t.diagnostic(`${modes.length ** 2} combinations of ${modes.join(", ")}`);
});

// Intent: real CLI lists (hooks, mcp, commands, agents, parts) must suppress "No ... found." while an unread pack file
// affects them, warn on stderr in plain and --json modes without breaking JSON stdout, respect source/harness/agent-kind
// filters, keep listing items from another readable pack, and clear once the files can be read again.
test("CLI hooks, mcp, commands, agents and parts name unreadable pack files on stderr, respect filters, and keep listing readable packs", { skip: readsEverything }, async (t) => {
  const { env, at } = setupLibrary(t, EVERY_PART);

  const checkCase = async (
    file: string,
    affected: Array<{ cmd: string; emptyLine: string; skipArgs?: string[][]; keepArgs?: string[][] }>,
    unaffected: Array<{ cmd: string; expectStdout: RegExp }>,
  ) => {
    const names = new RegExp(`warning: team-pack: .*${file.replaceAll(".", "\\.")}`);
    const reopen = denyRead(at(file));
    try {
      await together([
        ...affected.flatMap(({ cmd, emptyLine, skipArgs = [], keepArgs = [] }) => [
          ...[[], ...keepArgs].map((extra) => async () => {
            const where = `${file} -> ${[cmd, ...extra].join(" ")}`;
            const plain = await runCli(env, [cmd, ...extra]);
            assert.equal(plain.status, 0, `${where}: ${plain.stderr}`);
            assert.equal(plain.stdout, "", `${where} must not print ${emptyLine}`);
            assert.match(plain.stderr, names, `${where} warns`);
          }),
          async () => {
            const asJson = await runCli(env, [cmd, "--json"]);
            assert.equal(asJson.status, 0, `${file} -> ${cmd} --json: ${asJson.stderr}`);
            assert.deepEqual(JSON.parse(asJson.stdout), [], `${file} -> ${cmd} --json stdout stays valid JSON`);
            assert.match(asJson.stderr, names, `${file} -> ${cmd} --json warns`);
          },
          ...skipArgs.map((extra) => async () => {
            const where = `${file} -> ${[cmd, ...extra].join(" ")}`;
            const skipped = await runCli(env, [cmd, ...extra]);
            assert.equal(skipped.status, 0, `${where}: ${skipped.stderr}`);
            assert.equal(skipped.stdout.trim(), emptyLine, `${where} stdout`);
            assert.equal(skipped.stderr, "", `${where} must not warn`);
          }),
        ]),
        ...unaffected.map(({ cmd, expectStdout }) => async () => {
          const other = await runCli(env, [cmd]);
          assert.equal(other.status, 0, `${file} -> unaffected ${cmd}: ${other.stderr}`);
          assert.match(other.stdout, expectStdout, `${file} -> unaffected ${cmd} lists readable item`);
          assert.equal(other.stderr, "", `${file} -> unaffected ${cmd} must not warn`);
        }),
      ]);
    } finally {
      reopen();
    }
  };

  await checkCase(
    "hooks/hooks.json",
    [{
      cmd: "hooks",
      emptyLine: "No hooks found.",
      skipArgs: [["--source", "installed"], ["--source", "policy"], ["--harness", "pi"]],
      keepArgs: [["--source", "library"], ["--harness", "claude"]],
    }],
    [
      { cmd: "mcp", expectStdout: /^server-[0-9a-f]+\s+\[stdio\]/ },
      { cmd: "commands", expectStdout: /\/deploy/ },
      { cmd: "agents", expectStdout: /tester/ },
    ],
  );

  await checkCase(
    ".mcp.json",
    [{
      cmd: "mcp",
      emptyLine: "No MCP servers found.",
      skipArgs: [["--source", "installed"], ["--harness", "antigravity"], ["--harness", "pi"]],
      keepArgs: [["--source", "library"], ["--harness", "codex"]],
    }],
    [
      { cmd: "hooks", expectStdout: /PreToolUse/ },
      { cmd: "commands", expectStdout: /\/deploy/ },
      { cmd: "agents", expectStdout: /tester/ },
    ],
  );

  await checkCase(
    "commands/deploy.md",
    [{
      cmd: "commands",
      emptyLine: "No slash commands found.",
      skipArgs: [["--source", "installed"], ["--harness", "codex"]],
      keepArgs: [["--source", "library"], ["--harness", "claude"]],
    }],
    [
      { cmd: "hooks", expectStdout: /PreToolUse/ },
      { cmd: "mcp", expectStdout: /^server-[0-9a-f]+\s+\[stdio\]/ },
      { cmd: "agents", expectStdout: /tester/ },
    ],
  );

  await checkCase(
    "agents/tester.md",
    [{
      cmd: "agents",
      emptyLine: "No agents found.",
      skipArgs: [["--source", "installed"], ["--kind", "persona"], ["--kind", "subagent"], ["--harness", "codex"]],
      keepArgs: [["--source", "library"], ["--kind", "agent"], ["--harness", "claude"]],
    }],
    [
      { cmd: "hooks", expectStdout: /PreToolUse/ },
      { cmd: "mcp", expectStdout: /^server-[0-9a-f]+\s+\[stdio\]/ },
      { cmd: "commands", expectStdout: /\/deploy/ },
    ],
  );

  await checkCase(
    ".claude-plugin/plugin.json",
    [
      { cmd: "hooks", emptyLine: "No hooks found." },
      { cmd: "mcp", emptyLine: "No MCP servers found." },
      { cmd: "commands", emptyLine: "No slash commands found." },
      { cmd: "agents", emptyLine: "No agents found." },
    ],
    [],
  );

  // packdeck parts --json names unreadable command and subagent files directly.
  for (const [file, pattern] of [
    ["commands/deploy.md", /the command deploy\.md cannot be shown; Packdeck could not read commands\/deploy\.md/],
    ["agents/tester.md", /the subagent tester\.md cannot be shown; Packdeck could not read agents\/tester\.md/],
  ] as const) {
    const reopen = denyRead(at(file));
    try {
      const res = await runCli(env, ["parts", "--json"]);
      assert.equal(res.status, 0, res.stderr);
      const rows = JSON.parse(res.stdout) as PartsRow[];
      const match = rows.find((row) => row.kind === "unread" && row.file === file);
      assert.ok(match, `parts --json must include unread row for ${file}`);
      assert.match(match.reason ?? "", pattern);
    } finally {
      reopen();
    }
  }

  // With a second readable pack alongside closed files in team-pack, CLI lists show helper-pack on stdout and warn on stderr.
  const both = setupLibrary(t, EVERY_PART, { "helper-pack": SECOND_PACK });
  const reopenAll = [".claude-plugin/plugin.json"].map((file) => denyRead(both.at(file)));
  try {
    await together(([
      ["hooks", /PostToolUse\(Write\)/, undefined],
      ["mcp", /^server-[0-9a-f]+\s+\[stdio\]/, "docs"],
      ["commands", /\/lint/, "lint"],
      ["agents", /reviewer/, "reviewer"],
    ] as const).map(([cmd, expectedItem, jsonName]) => async () => {
      const res = await runCli(both.env, [cmd]);
      assert.equal(res.status, 0, `${cmd}: ${res.stderr}`);
      assert.match(res.stdout, expectedItem, `${cmd} lists readable second pack`);
      assert.match(res.stderr, /warning: team-pack: .*\.claude-plugin\/plugin\.json/, `${cmd} names closed pack file on stderr`);
      const asJson = await runCli(both.env, [cmd, "--json"]);
      assert.equal(asJson.status, 0, `${cmd} --json: ${asJson.stderr}`);
      const parsed = JSON.parse(asJson.stdout) as Array<{ packId: string; name?: string }>;
      assert.equal(parsed.length, 1, `${cmd} --json returns the one readable pack's item`);
      assert.equal(parsed[0].packId, "helper-pack");
      if (jsonName) assert.equal(parsed[0].name, jsonName);
      assert.match(asJson.stderr, /warning: team-pack: .*\.claude-plugin\/plugin\.json/, `${cmd} --json warns on stderr`);
    }));
  } finally {
    for (const allow of reopenAll) allow();
  }
  await together(["hooks", "mcp", "commands", "agents"].map((cmd) => async () => {
    const restored = await runCli(both.env, [cmd]);
    assert.equal(restored.status, 0, `${cmd}: ${restored.stderr}`);
    assert.equal(restored.stderr, "", `${cmd} clears warning once readable`);
  }));
});

// Intent: the same rule across other pack layouts (sub-plugins, closed command/subagent folders, packs without skills,
// custom frontmatter subagent names, broken JSON, linked configs, and portable plugin.json beside another manifest).
test("other pack shapes, closed folders, custom subagent names, broken JSON and linked configs are named in unreadPackFiles and parts", (t) => {
  // Broken JSON, non-object JSON, linked config, and portable plugin.json beside .claude-plugin/plugin.json run even as root.
  {
    const portable = JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json", name: "team-pack" });
    const portableMcp = JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
      mcpServers: { notes: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/scripts/notes.js"] } },
    });
    const { root, engine, at } = setupLibrary(t, {
      ...EVERY_PART,
      "plugin.json": portable,
      "mcp.json": portableMcp,
    });
    fs.writeFileSync(at("hooks/hooks.json"), "{broken");
    fs.writeFileSync(at(".mcp.json"), "[]");
    fs.writeFileSync(at("plugin.json"), "{broken");
    assert.deepEqual(
      engine.unreadPackFiles({ kind: "hook" }).map(({ file, code }) => [file, code]),
      [["hooks/hooks.json", "its JSON is broken"]],
    );
    assert.deepEqual(
      engine.unreadPackFiles({ kind: "server" }).map(({ file, code }) => [file, code]),
      [[".mcp.json", "its JSON is not an object"], ["plugin.json", "its JSON is broken"]],
    );
    assert.deepEqual(engine.unreadPackFiles({ kind: "command" }), []);
    assert.deepEqual(engine.unreadPackFiles({ kind: "agent" }), []);

    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    if (canLinkFiles(t, outside)) {
      fs.writeFileSync(at("hooks/hooks.json"), GUARD);
      linkOutside(at("hooks/hooks.json"), outside);
      assert.deepEqual(
        engine.unreadPackFiles({ kind: "hook" }).map(({ file, code }) => [file, code]),
        [["hooks/hooks.json", "it is a link, which Packdeck does not follow"]],
      );
    }
  }

  if (readsEverything) return;

  // Sub-plugin paths: plugins/db/commands/deploy.md and plugins/db/agents/tester.md.
  {
    const subFiles = Object.fromEntries(Object.entries(EVERY_PART).map(([k, v]) => [`plugins/db/${k}`, v]));
    const { engine, at } = setupLibrary(t, subFiles);
    const reopen = [denyRead(at("plugins/db/commands/deploy.md")), denyRead(at("plugins/db/agents/tester.md"))];
    try {
      assert.deepEqual(engine.unreadPackFiles({ kind: "command" }).map((i) => i.file), ["plugins/db/commands/deploy.md"]);
      assert.deepEqual(engine.unreadPackFiles({ kind: "agent" }).map((i) => i.file), ["plugins/db/agents/tester.md"]);
      assert.deepEqual(engine.unreadPackFiles({ kind: "hook" }), []);
      assert.deepEqual(engine.unreadPackFiles({ kind: "server" }), []);
      assert.deepEqual(
        unreadRows(engine.parts() as PartsRow[]).map((r) => [r.file, r.reason]),
        [
          ["plugins/db/agents/tester.md", "the subagent tester.md cannot be shown; Packdeck could not read plugins/db/agents/tester.md"],
          ["plugins/db/commands/deploy.md", "the command deploy.md cannot be shown; Packdeck could not read plugins/db/commands/deploy.md"],
        ],
      );
    } finally {
      for (const allow of reopen) allow();
    }
  }

  // Custom frontmatter subagent name: agents/review.md declares name: code-reviewer.
  {
    const { engine, pack, at } = setupLibrary(t, {
      ...EVERY_PART,
      "agents/review.md": "---\nname: code-reviewer\ndescription: Reviews diffs\n---\n\nCheck diffs.\n",
    });
    engine.createProfile("Reviewer");
    engine.addToProfile("Reviewer", pack.id, undefined, undefined, { kind: "agent", memberName: "code-reviewer" });
    // When review.md is readable and a sibling tester.md is closed, Reviewer already shows code-reviewer so tester.md is not named.
    const reopenTester = denyRead(at("agents/tester.md"));
    try {
      assert.deepEqual(unreadRows(engine.parts("Reviewer") as PartsRow[]), []);
    } finally {
      reopenTester();
    }
    // When review.md itself is closed, Packdeck cannot read its frontmatter name, so Reviewer names review.md.
    const reopenReview = denyRead(at("agents/review.md"));
    try {
      assert.deepEqual(
        unreadRows(engine.parts("Reviewer") as PartsRow[]).map((r) => r.file),
        ["agents/review.md"],
      );
    } finally {
      reopenReview();
    }
    // Under a closed manifest that file is still known to be the one picked, so its closed sibling is not named beside it.
    const reopen = [".claude-plugin/plugin.json", "agents/review.md", "agents/tester.md"].map((file) => denyRead(at(file)));
    try {
      assert.deepEqual(
        unreadRows(engine.parts("Reviewer") as PartsRow[]).map((r) => r.file),
        [".claude-plugin/plugin.json", "agents/review.md"],
      );
    } finally {
      for (const allow of reopen) allow();
    }
  }

  // Closed commands/ and agents/ folders, and a skill-less pack with closed .claude-plugin folder.
  // Skipped on Windows where denying folder listing still lets files inside be opened.
  if (process.platform !== "win32") {
    {
      const { engine, pack, at } = setupLibrary(t, EVERY_PART);
      engine.createProfile("One command");
      engine.addToProfile("One command", pack.id, undefined, undefined, { kind: "command", memberName: "deploy" });
      engine.createProfile("One hook");
      engine.addToProfile("One hook", pack.id, undefined, undefined, { kind: "hook", memberName: "hook on PreToolUse matching Bash" });

      const reopenCommands = denyRead(at("commands"));
      try {
        assert.deepEqual(
          engine.unreadPackFiles({ kind: "command" }).map(({ file, is, unlisted }) => ({ file, is, unlisted })),
          [{ file: "commands", is: "part-folder", unlisted: true }],
        );
        assert.deepEqual(engine.unreadPackFiles({ kind: "agent" }), []);
        assert.deepEqual(engine.unreadPackFiles({ kind: "hook" }), []);
        assert.deepEqual(engine.unreadPackFiles({ kind: "server" }), []);
        assert.deepEqual(unreadRows(engine.parts() as PartsRow[]).map((r) => [r.kind, r.folder]), [["unsearched", "commands"]]);
        assert.deepEqual(unreadRows(engine.parts("One command") as PartsRow[]).map((r) => [r.kind, r.folder]), [["unsearched", "commands"]]);
        assert.deepEqual(unreadRows(engine.parts("One hook") as PartsRow[]), []);
        const reopenManifest = denyRead(at(".claude-plugin/plugin.json"));
        try {
          assert.deepEqual(engine.unreadPackFiles({ kind: "command" }).map((i) => i.file), [".claude-plugin/plugin.json", "commands"]);
          assert.equal(unreadPackTitle(engine.unreadPackFiles({ kind: "command" })), "2 pack files or folders could not be read");
          assert.deepEqual(engine.unreadPackFiles({ kind: "agent" }).map((i) => i.file), [".claude-plugin/plugin.json"]);
        } finally {
          reopenManifest();
        }
      } finally {
        reopenCommands();
      }
    }

    // A profile's one command or subagent is known by its own file, so a closed folder beside that file is no reason it is
    // missing.
    {
      const { engine, pack, at } = setupLibrary(t, { ...EVERY_PART, "commands/db/migrate.md": DEPLOY, "agents/db/migrator.md": "---\nname: migrator\ndescription: Writes database migrations\n---\n\nWrite the migration.\n" });
      engine.createProfile("One command");
      engine.addToProfile("One command", pack.id, undefined, undefined, { kind: "command", memberName: "deploy" });
      engine.createProfile("One agent");
      engine.addToProfile("One agent", pack.id, undefined, undefined, { kind: "agent", memberName: "tester" });
      const reopen = ["commands/deploy.md", "commands/db", "agents/tester.md", "agents/db"].map((place) => denyRead(at(place)));
      try {
        assert.deepEqual(unreadRows(engine.parts() as PartsRow[]).map((r) => r.file ?? r.folder), ["agents/db", "agents/tester.md", "commands/db", "commands/deploy.md"]);
        assert.deepEqual(unreadRows(engine.parts("One command") as PartsRow[]).map((r) => r.file ?? r.folder), ["commands/deploy.md"]);
        assert.deepEqual(unreadRows(engine.parts("One agent") as PartsRow[]).map((r) => r.file ?? r.folder), ["agents/tester.md"]);
      } finally {
        for (const allow of reopen) allow();
      }
      // With both files gone, the closed folder may hold a subagent of that name, but not a command saved by its own path.
      for (const file of ["commands/deploy.md", "agents/tester.md"]) fs.rmSync(at(file));
      const reopenFolders = ["commands/db", "agents/db"].map((place) => denyRead(at(place)));
      try {
        assert.deepEqual(unreadRows(engine.parts("One command") as PartsRow[]), []);
        assert.deepEqual(unreadRows(engine.parts("One agent") as PartsRow[]).map((r) => r.folder), ["agents/db"]);
      } finally {
        for (const allow of reopenFolders) allow();
      }
    }

    {
      const { "skills/sql-tuning/SKILL.md": _, ...withoutSkills } = EVERY_PART;
      const { engine, at } = setupLibrary(t, withoutSkills);
      const reopenManifestDir = denyRead(at(".claude-plugin"));
      try {
        for (const kind of ["hook", "server", "command", "agent"] as const) {
          assert.deepEqual(
            engine.unreadPackFiles({ kind }).map(({ file, is, unlisted }) => ({ file, is, unlisted })),
            [{ file: ".claude-plugin", is: "folder", unlisted: true }],
            `skill-less pack closed .claude-plugin -> ${kind}`,
          );
        }
      } finally {
        reopenManifestDir();
      }
    }
  }
});

// Bounded check of the same rule for what Packdeck leaves unread because it is a link or, as docs/plugin-parts.md says of a
// command or subagent file, "larger than 5 MB": whichever of a pack's command file or commands folder, subagent file or
// agents folder, and manifest folder are links, and whichever of the two files are too large, the Commands and Subagents
// lists, the app's tabs and the parts list name each one that takes a part away, and a profile names only what its own
// picked part may need. All 4 x 4 x 2 = 32 states are tried, or the 18 without linked files where this computer cannot make
// those.
test("bounded check: whichever of a pack's command files, subagent files, their folders and its manifest are links, and whichever of those files are over 5 MB, the lists, app tabs and parts name each that takes a part away", (t) => {
  const { root, engine, pack, at, snapshot } = setupLibrary(t, EVERY_PART);
  for (const [profile, kind, memberName] of [["One command", "command", "deploy"], ["One agent", "agent", "tester"], ["One hook", "hook", "hook on PreToolUse matching Bash"]] as const) {
    engine.createProfile(profile);
    engine.addToProfile(profile, pack.id, undefined, undefined, { kind, memberName });
  }
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  const LINKED = "it is a link, which Packdeck does not follow";
  const TOO_LARGE = "it is larger than 5 MB";
  const manifest = ".claude-plugin/plugin.json";
  const manifestRow = (words: string) => ({
    kind: "unread", packId: "team-pack", file: manifest,
    reason: `any ${words} that need ${manifest} cannot be shown; Packdeck could not read ${manifest} (its folder .claude-plugin is a link, which Packdeck does not follow)`,
  });
  const fileRow = (word: string, file: string, why = LINKED) => ({ kind: "unread", packId: "team-pack", file, reason: `the ${word} ${path.posix.basename(file)} cannot be shown; Packdeck could not read ${file} (${why})` });
  const folderRow = (words: string, folder: string) => ({ kind: "unsearched", packId: "team-pack", folder, reason: `any ${words} in ${folder} cannot be shown; Packdeck could not read ${folder} (${LINKED})` });
  const lists = [
    { kind: "command", tab: "commands", file: "commands/deploy.md", folder: "commands", profile: "One command", rows: { file: fileRow("command", "commands/deploy.md"), large: fileRow("command", "commands/deploy.md", TOO_LARGE), folder: folderRow("commands", "commands") }, manifestRow: manifestRow("commands") },
    { kind: "agent", tab: "agents", file: "agents/tester.md", folder: "agents", profile: "One agent", rows: { file: fileRow("subagent", "agents/tester.md"), large: fileRow("subagent", "agents/tester.md", TOO_LARGE), folder: folderRow("subagents", "agents") }, manifestRow: manifestRow("subagents") },
  ] as const;
  const modes = canLinkFiles(t, outside) ? (["plain", "large", "file", "folder"] as const) : (["plain", "large", "folder"] as const);
  const byPlace = (rows: PartsRow[]) => rows.toSorted((a, b) => (a.file ?? a.folder ?? "").localeCompare(b.file ?? b.folder ?? ""));

  let tried = 0;
  for (const commandMode of modes) for (const agentMode of modes) for (const manifestLinked of [false, true]) {
    const label = `command ${commandMode}, subagent ${agentMode}, manifest ${manifestLinked ? "linked" : "plain"}`;
    const modeOf = { command: commandMode, agent: agentMode };
    const linked = [
      ...lists.flatMap(({ kind, file, folder }) => (modeOf[kind] === "file" ? [file] : modeOf[kind] === "folder" ? [folder] : [])),
      ...(manifestLinked ? [".claude-plugin"] : []),
    ];
    const large = lists.filter(({ kind }) => modeOf[kind] === "large").map(({ file }) => file);
    const moved = linked.map((place) => ({ place: at(place), to: linkOutside(at(place), outside) }));
    try {
      for (const file of large) fs.truncateSync(at(file), LIMITS.fileBytes + 1);
      const own = lists.flatMap(({ kind, rows }) => { const mode = modeOf[kind]; return mode === "plain" ? [] : [{ kind, row: rows[mode] }]; });
      assert.deepEqual(unreadRows(engine.parts() as PartsRow[]), byPlace([...(manifestLinked ? [manifestRow(EVERY_KIND)] : []), ...own.map(({ row }) => row)]), `parts, ${label}`);
      const { unreadPackFiles } = snapshot();
      for (const { kind, tab, file, folder, profile, manifestRow: needing } of lists) {
        const rows = [...(manifestLinked ? [needing] : []), ...own.filter((item) => item.kind === kind).map(({ row }) => row)];
        assert.deepEqual(unreadRows(engine.parts(profile) as PartsRow[]), byPlace(rows), `${profile}, ${label}`);
        const named = [...(manifestLinked ? [manifest] : []), ...(modeOf[kind] === "plain" ? [] : [modeOf[kind] === "folder" ? folder : file])].sort();
        const shown = engine[kind === "command" ? "commands" : "agents"]().length;
        assert.equal(shown, named.length === 0 ? 1 : 0, `${kind} count, ${label}`);
        assert.deepEqual(engine.unreadPackFiles({ kind }).map((item) => item.file), named, `${kind} list, ${label}`);
        const tabFiles = unreadPackFilesForTab(unreadPackFiles, tab);
        assert.deepEqual(tabFiles.map((item) => item.file), named, `${tab} tab, ${label}`);
        if (modeOf[kind] === "folder" && !manifestLinked) assert.equal(unreadPackTitle(tabFiles), "1 pack folder could not be opened", label);
      }
      assert.deepEqual(unreadRows(engine.parts("One hook") as PartsRow[]), manifestLinked ? [manifestRow("hooks")] : [], `One hook, ${label}`);
      tried += 1;
    } finally {
      for (const { place, to } of moved.toReversed()) {
        fs.rmSync(place);
        fs.renameSync(to, place);
      }
      for (const file of large) fs.writeFileSync(at(file), EVERY_PART[file]);
    }
  }
  assert.equal(tried, modes.length === 4 ? 32 : 18);
  assert.deepEqual(snapshot().unreadPackFiles, []);
});

// Intent: the rendered desktop panel keeps Hooks, MCP, Commands and Subagents tabs visible even at count 0 while a
// library pack file cannot be read, renders the amber UnreadPackNotices banner naming the pack, file and reason, never
// says nothing was found, leaves unaffected tabs clean, and clears the notices after Refresh once readable.
test("panel UI keeps affected tabs visible at count 0, renders amber notices naming unread pack files, and clears after Refresh", { skip: readsEverything }, async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const homes = defaultHomes(dir);
  for (const folder of [homes.packdeck, homes.claude, homes.codex]) fs.mkdirSync(folder, { recursive: true });
  writeTree(path.join(dir, "team-pack"), EVERY_PART);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
  const pack = engine.add(path.join(dir, "team-pack"));
  const requests = createPanelRequests(engine);
  const at = (file: string) => path.join(packFilesRoot(homes.packdeck, pack.id), file);

  const closedFiles = ["hooks/hooks.json", ".mcp.json", "commands/deploy.md", "agents/tester.md"] as const;
  const reopen = closedFiles.map((file) => denyRead(at(file)));
  try {
    mount(async (name, input) => await (requests[name] as (arg: unknown) => unknown)(input));
    const doc = dom.window.document;
    await waitForDom(doc, "panel initial render", () => doc.querySelector('#app[aria-busy="false"] #nav [data-focus-key="nav:skills"]'));
    doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:skills"]')!.click();
    await waitForDom(doc, "catalog tabs render", () => doc.querySelector('[data-focus-key="hub-tab:hooks"]'));

    const tabSpecs: Array<{
      tab: "hooks" | "mcp" | "commands" | "agents";
      file: string;
      region: string;
      items?: string;
      emptyHeading: string;
      forbiddenEmpty: string;
    }> = [
      {
        tab: "hooks",
        file: "hooks/hooks.json",
        region: "Pack hook files Packdeck could not read",
        emptyHeading: "Pack hook files could not be read",
        forbiddenEmpty: "No hooks yet",
      },
      {
        tab: "mcp",
        file: ".mcp.json",
        region: "Pack tool server files Packdeck could not read",
        items: "tool servers",
        emptyHeading: "Pack tool server files could not be read",
        forbiddenEmpty: "No tool servers here yet",
      },
      {
        tab: "commands",
        file: "commands/deploy.md",
        region: "Pack command files Packdeck could not read",
        items: "commands",
        emptyHeading: "Pack command files could not be read",
        forbiddenEmpty: "No commands here yet",
      },
      {
        tab: "agents",
        file: "agents/tester.md",
        region: "Pack subagent files Packdeck could not read",
        emptyHeading: "Pack subagent files could not be read",
        forbiddenEmpty: "No subagents here yet",
      },
    ];

    for (const spec of tabSpecs) {
      const btn = doc.querySelector<HTMLButtonElement>(`[data-focus-key="hub-tab:${spec.tab}"]`);
      assert.ok(btn, `tab ${spec.tab} must stay visible at count 0 while ${spec.file} is unreadable`);
      assert.ok(btn.querySelector('[role="img"][aria-label*="could not be read"]'), `tab ${spec.tab} shows unread attention dot`);
      btn.click();
      await waitForDom(doc, `${spec.tab} notice`, () => doc.querySelector(`section[aria-label="${spec.region}"]`));
      const region = doc.querySelector<HTMLElement>(`section[aria-label="${spec.region}"]`)!;
      assert.match(region.textContent ?? "", /1 pack file could not be read\./);
      if ("items" in spec && spec.items) assert.ok(region.textContent?.includes(`Any ${spec.items} from it are missing here.`), `${spec.tab} notice uses Library item wording`);
      assert.ok(region.textContent?.includes("team-pack"), `${spec.tab} notice names pack`);
      assert.ok(region.textContent?.includes(spec.file), `${spec.tab} notice names file`);
      assert.match(region.textContent ?? "", /permission denied, (?:EACCES|EPERM)/);
      assert.equal(region.querySelector("span.font-mono")?.getAttribute("title"), at(spec.file), `${spec.tab} tooltip carries full path`);
      assert.ok(doc.body.textContent?.includes(spec.emptyHeading), `${spec.tab} shows accurate empty heading`);
      assert.equal(doc.body.textContent?.includes(spec.forbiddenEmpty), false, `${spec.tab} must not say ${spec.forbiddenEmpty}`);
    }

    // Reopen every file except hooks/hooks.json, then click Refresh: unaffected tabs clear and show their items while Hooks still warns.
    for (let i = 1; i < reopen.length; i += 1) reopen[i]();
    reopen.splice(1);
    doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
    await tick();
    const rescan = [...doc.querySelectorAll<HTMLButtonElement>("#content button")].find((b) => b.textContent?.trim() === "Refresh");
    assert.ok(rescan, "Refresh button present on unread Hooks empty state");
    rescan.click();
    await waitForDom(doc, "refresh settles after partial reopen", () =>
      doc.querySelector('#app[aria-busy="false"]') &&
      doc.querySelector('[data-focus-key="hub-tab:mcp"]') &&
      !doc.querySelector('[data-focus-key="hub-tab:mcp"] [role="img"][aria-label*="could not be read"]'),
    );
    assert.ok(doc.querySelector('section[aria-label="Pack hook files Packdeck could not read"]'), "Hooks still warns for hooks/hooks.json");

    for (const [tab, region, itemText] of [
      ["mcp", "Pack tool server files Packdeck could not read", "notes"],
      ["commands", "Pack command files Packdeck could not read", "/deploy"],
      ["agents", "Pack subagent files Packdeck could not read", "tester"],
    ] as const) {
      doc.querySelector<HTMLButtonElement>(`[data-focus-key="hub-tab:${tab}"]`)!.click();
      await waitForDom(doc, `${tab} restored item`, () => doc.querySelector("#content")?.textContent?.includes(itemText));
      assert.ok(!doc.querySelector(`section[aria-label="${region}"]`), `${tab} clears notice once readable`);
    }

    // Reopen hooks/hooks.json and click Refresh: Hooks notice disappears and the hook is listed.
    reopen.pop()!();
    doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
    await tick();
    const hookRescan = [...doc.querySelectorAll<HTMLButtonElement>("#content button")].find((b) => b.textContent?.trim() === "Refresh");
    assert.ok(hookRescan);
    hookRescan.click();
    await waitForDom(doc, "hooks restored", () =>
      doc.querySelector('#app[aria-busy="false"]') &&
      !doc.querySelector('section[aria-label="Pack hook files Packdeck could not read"]') &&
      doc.querySelector("#content")?.textContent?.includes("PreToolUse"),
    );
  } finally {
    for (const allow of reopen) allow();
  }
});
