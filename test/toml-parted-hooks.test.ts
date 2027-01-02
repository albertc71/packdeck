// Intent: a hook in Grok Build's or Codex's config.toml keeps its group's matcher and place when another table
// stands between the group and the hook, and Codex inline config.toml hooks appear read-only alongside hooks.json
// without switches, automatic deduplication, or exposing unrelated settings.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { previewHookGuardrails, verifyHookGuardrails } from "../src/hook-runner.ts";
import { hookReads, loadStashedHooks } from "../src/hooks.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { loadTags, saveTags } from "../src/store.ts";
import * as tomlEdit from "../src/toml-edit.ts";
import { parseTomlHooks } from "../src/toml-edit.ts";
import { scopeExecutableSearch, writeExecutableStandIn } from "./executable-stand-in.ts";
import { scratchFolder } from "./scratch-folder.ts";

function write(file: string, text: string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, mode !== undefined ? { mode } : undefined);
}

let restoreSearch = () => {};

function openEnv(t: TestContext, prefix = "packdeck-toml-parted-") {
  const root = scratchFolder(t, prefix);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  for (const name of ["sh", "node", "echo"]) writeExecutableStandIn(bin, name);
  restoreSearch();
  restoreSearch = scopeExecutableSearch(bin);
  t.after(restoreSearch);
  const homes = defaultHomes(home);
  for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(dir, { recursive: true });
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: entityAllowRoots(homes),
    registerWithCli: false,
  });
  const panel = createPanelRequests(engine);
  return { root, home, bin, homes, engine, panel };
}

function* interleavings<T>(streams: readonly (readonly T[])[]): Generator<T[]> {
  const active = streams.map((stream, index) => ({ index, stream })).filter(({ stream }) => stream.length > 0);
  if (active.length === 0) {
    yield [];
    return;
  }
  for (const { index, stream } of active) {
    const next = streams.map((s, i) => (i === index ? s.slice(1) : s));
    for (const rest of interleavings(next)) yield [stream[0]!, ...rest];
  }
}

// Formal Rule 1 (bounded check, 168 interleavings):
// For every TOML hook file interleaving two event group sequences (PreToolUse with two groups and sibling hooks,
// PostToolUse with one group and hook) with an unrelated table, each nested hook keeps the matcher, enforced flag,
// groupIndex, hookIndex, and group-key map of the most recent [[hooks.<Event>]] group for its event.
// Only groups whose header and children form one uninterrupted run can be removed safely.
test("bounded check: parseTomlHooks preserves group matcher, enforced, indices, and grouped keys across all 168 interleavings of two events and an unrelated table", () => {
  const preStream = [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\nenforced = true\n',
    '[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "npm run audit"\n',
    '[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "npm run test"\n',
    '[[hooks.PreToolUse]]\nmatcher = "Edit"\n',
    '[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "npm run check"\n',
  ];
  const postStream = [
    '[[hooks.PostToolUse]]\nmatcher = "Write"\n',
    '[[hooks.PostToolUse.hooks]]\ntype = "command"\ncommand = "npm run lint"\n',
  ];
  const unrelatedStream = ['[ui]\ntheme = "dark"\n'];

  const expected = new Map([
    ["npm run audit", { event: "PreToolUse", matcher: "Bash", enforced: true, groupIndex: 0, hookIndex: 0 }],
    ["npm run test", { event: "PreToolUse", matcher: "Bash", enforced: true, groupIndex: 0, hookIndex: 1 }],
    ["npm run check", { event: "PreToolUse", matcher: "Edit", enforced: undefined, groupIndex: 1, hookIndex: 0 }],
    ["npm run lint", { event: "PostToolUse", matcher: "Write", enforced: undefined, groupIndex: 0, hookIndex: 0 }],
  ]);

  let count = 0;
  for (const sequence of interleavings([preStream, postStream, unrelatedStream])) {
    count += 1;
    const text = sequence.join("\n");
    const contiguous = new Map([
      ["Bash", sequence.indexOf(preStream[2]) === sequence.indexOf(preStream[0]) + 2],
      ["Edit", sequence.indexOf(preStream[4]) === sequence.indexOf(preStream[3]) + 1],
      ["Write", sequence.indexOf(postStream[1]) === sequence.indexOf(postStream[0]) + 1],
    ]);
    const parsed = parseTomlHooks(text);
    assert.equal(parsed.length, 4, `case #${count}`);
    for (const [cmd, want] of expected) {
      const actual = parsed.find((item) => item.command === cmd);
      assert.ok(actual, `missing ${cmd} in case #${count}`);
      assert.deepEqual(
        {
          event: actual.event,
          matcher: actual.matcher,
          enforced: actual.enforced,
          groupIndex: actual.groupIndex,
          hookIndex: actual.hookIndex,
        },
        want,
        `${cmd} in case #${count}`,
      );
      assert.equal(actual.canSpliceBlock, contiguous.get(want.matcher), `splice safety for ${cmd} in case #${count}`);
      assert.ok(actual.grouped, `grouped missing for ${cmd} in case #${count}`);
      assert.equal(actual.grouped.group.get("matcher"), want.matcher, `grouped.group matcher for ${cmd} in case #${count}`);
      assert.equal(actual.grouped.hook.get("command"), cmd, `grouped.hook command for ${cmd} in case #${count}`);
    }
  }
  assert.equal(count, 168);
});

test("bounded check: subtables under hooks.<Event> and hooks.<Event>.hooks bind to their TOML owner across intervening tables (23 placements)", () => {
  const base = [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
    "[ui]\n",
    '[[hooks.PreToolUse.hooks]]\ntype = "http"\nurl = "https://example.test/a"\n',
    '[[hooks.PostToolUse]]\nmatcher = "Write"\n',
    '[[hooks.PostToolUse.hooks]]\ntype = "http"\nurl = "https://example.test/p"\n',
    "[tui]\n",
    '[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "npm run second"\n',
    '[[hooks.PreToolUse]]\nmatcher = "Edit"\n',
    '[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "npm run third"\n',
  ];

  let cases = 0;
  // Place [hooks.PreToolUse.env] at every valid spot after G0 (index 1..9); slots 1..7 belong to G0, slots 8..9 to G1.
  for (let at = 1; at <= base.length; at += 1) {
    cases += 1;
    const parts = [...base.slice(0, at), '[hooks.PreToolUse.env]\nFOO = "1"\n', ...base.slice(at)];
    const parsed = parseTomlHooks(parts.join("\n"));
    const first = parsed.find((item) => item.url === "https://example.test/a")!;
    const second = parsed.find((item) => item.command === "npm run second")!;
    const third = parsed.find((item) => item.command === "npm run third")!;
    const post = parsed.find((item) => item.url === "https://example.test/p")!;
    const inG0 = at <= 7;
    assert.equal(first.grouped!.group.has("env"), inG0, `group env at ${at}: first`);
    assert.equal(second.grouped!.group.has("env"), inG0, `group env at ${at}: second`);
    assert.equal(third.grouped!.group.has("env"), !inG0, `group env at ${at}: third`);
    assert.equal(post.grouped!.group.has("env"), false, `group env at ${at}: post`);
  }

  // Place [hooks.PreToolUse.hooks.env] at every spot after H0a (index 3..9); slots 3..6 bind to H0a, slot 7 to H0b,
  // slot 8 sits on G1 before H1a (recorded on G1's group map), and slot 9 binds to H1a.
  for (let at = 3; at <= base.length; at += 1) {
    cases += 1;
    const parts = [...base.slice(0, at), '[hooks.PreToolUse.hooks.env]\nBAR = "2"\n', ...base.slice(at)];
    const parsed = parseTomlHooks(parts.join("\n"));
    const first = parsed.find((item) => item.url === "https://example.test/a")!;
    const second = parsed.find((item) => item.command === "npm run second")!;
    const third = parsed.find((item) => item.command === "npm run third")!;
    const post = parsed.find((item) => item.url === "https://example.test/p")!;
    assert.equal(first.grouped!.hook.has("env"), at <= 6, `hook env at ${at}: first`);
    assert.equal(second.grouped!.hook.has("env"), at === 7, `hook env at ${at}: second`);
    assert.equal(third.grouped!.group.has("hooks.env"), at === 8, `hook env at ${at}: third group`);
    assert.equal(third.grouped!.hook.has("env"), at === 9, `hook env at ${at}: third`);
    assert.equal(post.grouped!.hook.has("env"), false, `hook env at ${at}: post`);
  }

  // Place [hooks.PreToolUse.hooks.headers] after H0a across intervening [ui]/PostToolUse/[tui] (slots 3..6), after H0b (slot 7),
  // before H1a on G1 (slot 8, no nested hook yet), and after H1a (slot 9).
  for (let at = 3; at <= base.length; at += 1) {
    cases += 1;
    const parts = [...base.slice(0, at), '[hooks.PreToolUse.hooks.headers]\nX-Hook = "yes"\n', ...base.slice(at)];
    const parsed = parseTomlHooks(parts.join("\n"));
    const first = parsed.find((item) => item.url === "https://example.test/a")!;
    const second = parsed.find((item) => item.command === "npm run second")!;
    const third = parsed.find((item) => item.command === "npm run third")!;
    const post = parsed.find((item) => item.url === "https://example.test/p")!;
    assert.deepEqual(first.headers, at <= 6 ? { "X-Hook": "yes" } : undefined, `headers at ${at}: first`);
    assert.deepEqual(second.headers, at === 7 ? { "X-Hook": "yes" } : undefined, `headers at ${at}: second`);
    assert.deepEqual(third.headers, at === 9 ? { "X-Hook": "yes" } : undefined, `headers at ${at}: third`);
    assert.equal(post.headers, undefined, `headers at ${at}: post`);
  }
  assert.equal(cases, 9 + 7 + 7);
});

test("Grok Build parted config.toml hooks keep their IDs but only a contiguous group can be stashed and restored", (t) => {
  const { homes, engine } = openEnv(t);
  const configFile = path.join(homes.grok, "config.toml");
  const disabledFile = path.join(homes.grok, "disabled-hooks");
  const savedDisabled = "# personal choices\nuser:pre_tool_use[0].hooks[1]\n";
  write(disabledFile, savedDisabled);

  const a = '[[hooks.PreToolUse]]\nmatcher = "Bash"\n';
  const h1 = '[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "npm run audit"\n';
  const h2 = '[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "npm run test"\n';
  const b = '[[hooks.PreToolUse]]\nmatcher = "Edit"\n';
  const h3 = '[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "npm run check"\n';
  const pg = '[[hooks.PostToolUse]]\nmatcher = "Write"\n';
  const ph = '[[hooks.PostToolUse.hooks]]\ntype = "command"\ncommand = "npm run lint"\n';

  const adjacentText = [a, h1, h2, b, h3, pg, ph, "[ui]\n", "[tui]\n"].join("\n");
  const parted = [a, "[ui]\n", h1, pg, h2, ph, "[tui]\n", ""].join("\n");
  const apartText = parted + [b, h3].join("\n");

  // Moving tables changes whether a group can be spliced, not its identity or which command is off.
  const summary = () => engine.hooks({ harness: "grok" })
    .map(({ id, event, matcher, groupIndex, hookIndex, command, states, sha256 }) => ({
      id, event, matcher, groupIndex, hookIndex, command, status: states[0].status, sha256,
    }))
    .sort((x, y) => (x.command ?? "").localeCompare(y.command ?? ""));

  write(configFile, adjacentText);
  const adjacent = summary();
  write(configFile, apartText);
  const apart = summary();
  assert.deepEqual(apart, adjacent);
  assert.equal(new Set(apart.map((row) => row.id)).size, 4);
  assert.deepEqual(
    apart.map((row) => [row.command, row.matcher, row.groupIndex, row.hookIndex, row.status]),
    [
      ["npm run audit", "Bash", 0, 0, "on"],
      ["npm run check", "Edit", 1, 0, "on"],
      ["npm run lint", "Write", 0, 0, "on"],
      ["npm run test", "Bash", 0, 1, "off-external"],
    ],
  );

  const [audit, check] = apart;
  assert.equal(engine.readHook(audit.id).content, apartText);
  assert.throws(() => engine.toggleHook(audit.id, false), /cannot splice safely/);
  assert.equal(fs.readFileSync(configFile, "utf8"), apartText);
  assert.equal(fs.readFileSync(disabledFile, "utf8"), savedDisabled);
  assert.deepEqual(loadStashedHooks(homes.packdeck), []);
  assert.deepEqual(summary(), apart);

  engine.toggleHook(check.id, false);
  assert.equal(fs.readFileSync(configFile, "utf8"), parted);
  assert.equal(fs.readFileSync(disabledFile, "utf8"), savedDisabled);
  assert.deepEqual(loadStashedHooks(homes.packdeck).map((entry) => entry.id), [check.id]);
  assert.deepEqual(summary().filter((row) => row.id !== check.id), apart.filter((row) => row.id !== check.id));
  engine.toggleHook(check.id, true);
  assert.equal(fs.readFileSync(configFile, "utf8"), apartText);
  assert.equal(fs.readFileSync(disabledFile, "utf8"), savedDisabled);
  assert.deepEqual(loadStashedHooks(homes.packdeck), []);
  assert.deepEqual(summary(), apart);
});

test("library Bash hook stands by for a parted Grok Build direct-script hook's true matcher and stays plain when its group has an env subtable", { skip: process.platform === "win32" && "direct shebang standby is POSIX-only" }, (t) => {
  const { root, homes, panel } = openEnv(t);
  const scriptText = "#!/usr/bin/env node\nprocess.exit(0);\n";
  const packDir = path.join(root, "guard");
  write(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
  write(
    path.join(packDir, "hooks", "hooks.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: '"${CLAUDE_PLUGIN_ROOT}/check.mjs"' }] },
          { hooks: [{ type: "command", command: '"${CLAUDE_PLUGIN_ROOT}/check.mjs"' }] },
        ],
      },
    }),
  );
  write(path.join(packDir, "check.mjs"), scriptText, 0o755);
  const ownScript = path.join(homes.userHome!, "check.mjs");
  write(ownScript, scriptText, 0o755);

  panel["packdeck.add"]({ source: packDir, folders: [] });
  for (const { id, approvalHash } of panel["packdeck.hooks.list"]({ sourceKind: "library" })) {
    panel["packdeck.part.allow"]({ id, hash: approvalHash! });
  }
  panel["packdeck.profile.create"]({ name: "Work" });
  panel["packdeck.profile.add"]({ name: "Work", pack: "guard" });

  // The library's Bash hook stands by behind Grok's parted Bash hook, never behind *.
  write(
    path.join(homes.grok, "config.toml"),
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n\n[ui]\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(`"${ownScript}"`)}\n`,
  );
  // Same parted hook in Codex config.toml is read-only and must not cause automatic deduplication or standby for Codex.
  write(
    path.join(homes.codex, "config.toml"),
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n\n[ui]\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(`"${ownScript}"`)}\n`,
  );
  panel["packdeck.profile.switch"]({ name: "Work", enabled: true });

  const libHooks = panel["packdeck.hooks.list"]({ sourceKind: "library" });
  const bashHook = libHooks.find((h) => h.matcher === "Bash")!;
  const anyHook = libHooks.find((h) => h.matcher === "")!;
  assert.equal(bashHook.duplicateStatus.status, "standby-duplicate");
  assert.deepEqual(bashHook.duplicateStatus.harnesses, ["grok"]);
  assert.equal(anyHook.duplicateStatus.status, "unique");

  // Adding [hooks.PreToolUse.env] between the group and hook keeps Grok's pack copy plain (alwaysRuns false).
  write(
    path.join(homes.grok, "config.toml"),
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[hooks.PreToolUse.env]\nPATH = "/nowhere"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(`"${ownScript}"`)}\n`,
  );
  panel["packdeck.dedupe"]({ fix: true });
  const grokPlugin = JSON.parse(fs.readFileSync(path.join(homes.grok, "plugins", "pd-work", "hooks", "hooks.json"), "utf8"));
  const bashCmd = grokPlugin.hooks.PreToolUse.find((g: { matcher?: string }) => g.matcher === "Bash").hooks[0].command as string;
  assert.equal(bashCmd.includes("&& exit;"), false);
});

// Formal Rule 2 (bounded check, 4 declaration shapes x 2 switch directions):
// Every [[hooks.<Event>]] hook in Codex's config.toml beside hooks.json and unrelated settings is listed as read-only
// without affecting hooks.json or deduplication, returns only that hook's declaration (with its own leading comments
// and without neighboring table comments) on readHook, and refuses both switch directions while keeping config.toml
// and hooks.json byte-for-byte unchanged.
test("bounded check: Codex config.toml [[hooks.<Event>]] hooks stay read-only, isolated on read, and separate from hooks.json across all 4 TOML declaration shapes", (t) => {
  const { homes, engine } = openEnv(t);
  const configFile = path.join(homes.codex, "config.toml");
  const jsonFile = path.join(homes.codex, "hooks.json");
  const localScript = path.join(homes.codex, "checks", "codex-guard.mjs");
  write(localScript, "process.exit(0);\n");

  const jsonText = `${JSON.stringify({
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: "npm run start" }] }],
    },
  }, null, 2)}\n`;
  write(jsonFile, jsonText);

  const unrelatedPrefix = 'model = "gpt-5"\n\n[mcp_servers.secret]\ncommand = "secret-mcp"\n[mcp_servers.secret.env]\nAPI_KEY = "do-not-expose"\n\n';
  const kimiEntry = '[[hooks]]\nevent = "PreToolUse"\nmatcher = "Bash"\ncommand = "echo kimi-ignored"\n\n';

  const shapes: Array<{
    name: string;
    toml: string;
    expected: Array<{
      command: string;
      event: string;
      matcher: string;
      groupIndex: number;
      hookIndex: number;
      require?: RegExp[];
      forbid: RegExp;
    }>;
  }> = [
    {
      name: "nested parted across [ui], [tui], and PostToolUse with comments",
      toml: [
        unrelatedPrefix,
        kimiEntry,
        '# Audit Bash group\n[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
        '# Unrelated UI comment\n# [mcp_servers.disabled]\n# SECRET_TOKEN = "do-not-expose-comment"\n[ui]\ntheme = "dark"\n',
        '# Run audit check\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "npm run audit:codex"\n',
        '# Comment above PostToolUse\n[[hooks.PostToolUse]]\nmatcher = "Write"\n',
        '[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "npm run test:codex"\n',
        '[[hooks.PreToolUse]]\nmatcher = "Edit"\n',
        '[[hooks.PostToolUse.hooks]]\ntype = "command"\ncommand = "npm run lint:codex"\n',
        '# Comment above tui\n[tui]\ncompact = true\n',
        '[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "npm run check:codex"\n',
      ].join("\n"),
      expected: [
        {
          command: "npm run audit:codex",
          event: "PreToolUse",
          matcher: "Bash",
          groupIndex: 0,
          hookIndex: 0,
          require: [/# Audit Bash group/, /# Run audit check/],
          forbid: /\[ui\]|\[tui\]|mcp_servers|do-not-expose|Unrelated UI comment|Comment above PostToolUse|Comment above tui|npm run test:codex|npm run lint:codex|npm run check:codex/,
        },
        {
          command: "npm run test:codex",
          event: "PreToolUse",
          matcher: "Bash",
          groupIndex: 0,
          hookIndex: 1,
          require: [/# Audit Bash group/],
          forbid: /\[ui\]|\[tui\]|mcp_servers|do-not-expose|Unrelated UI comment|Comment above PostToolUse|Comment above tui|npm run audit:codex|npm run lint:codex|npm run check:codex/,
        },
        {
          command: "npm run check:codex",
          event: "PreToolUse",
          matcher: "Edit",
          groupIndex: 1,
          hookIndex: 0,
          forbid: /\[ui\]|\[tui\]|mcp_servers|do-not-expose|Unrelated UI comment|Comment above tui|npm run audit:codex|npm run lint:codex/,
        },
        {
          command: "npm run lint:codex",
          event: "PostToolUse",
          matcher: "Write",
          groupIndex: 0,
          hookIndex: 0,
          require: [/# Comment above PostToolUse/],
          forbid: /\[ui\]|\[tui\]|mcp_servers|do-not-expose|Unrelated UI comment|Comment above tui|npm run audit:codex|npm run check:codex/,
        },
      ],
    },
    {
      name: "nested adjacent with local script",
      toml: [
        unrelatedPrefix,
        '[[hooks.PreToolUse]]\nmatcher = "Read"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "node checks/codex-guard.mjs"\n',
        '# Trailing neighbor comment\n[ui]\ntheme = "light"\n',
      ].join("\n"),
      expected: [
        { command: "node checks/codex-guard.mjs", event: "PreToolUse", matcher: "Read", groupIndex: 0, hookIndex: 0, forbid: /\[ui\]|mcp_servers|do-not-expose|Trailing neighbor comment/ },
      ],
    },
    {
      name: "inline multi-entry hooks array",
      toml: [
        unrelatedPrefix,
        '# Inline Bash hooks\n[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [\n  { type = "command", command = "npm run inline-one" },\n  { type = "command", command = "npm run inline-two" },\n]\n',
        '# Comment above ui\n[ui]\ntheme = "dark"\n',
      ].join("\n"),
      expected: [
        { command: "npm run inline-one", event: "PreToolUse", matcher: "Bash", groupIndex: 0, hookIndex: 0, require: [/# Inline Bash hooks/], forbid: /\[ui\]|mcp_servers|do-not-expose|Comment above ui|npm run inline-two/ },
        { command: "npm run inline-two", event: "PreToolUse", matcher: "Bash", groupIndex: 0, hookIndex: 1, require: [/# Inline Bash hooks/], forbid: /\[ui\]|mcp_servers|do-not-expose|Comment above ui|npm run inline-one/ },
      ],
    },
    {
      name: "direct command on [[hooks.<Event>]]",
      toml: [
        unrelatedPrefix,
        '[[hooks.Stop]]\nmatcher = "Done"\ntype = "command"\ncommand = "npm run finish"\n',
        '# Comment above ui\n[ui]\ntheme = "dark"\n',
      ].join("\n"),
      expected: [
        { command: "npm run finish", event: "Stop", matcher: "Done", groupIndex: 0, hookIndex: 0, forbid: /\[ui\]|mcp_servers|do-not-expose|Comment above ui/ },
      ],
    },
  ];

  for (const shape of shapes) {
    write(configFile, shape.toml);
    const allCodex = engine.hooks({ harness: "codex" });
    assert.equal(allCodex.some((h) => h.command === "echo kimi-ignored"), false, `${shape.name}: ignores Kimi [[hooks]]`);
    const jsonRow = allCodex.find((h) => h.relativePath === "hooks.json");
    assert.ok(jsonRow, `${shape.name}: keeps hooks.json row`);
    assert.equal(jsonRow.command, "npm run start");
    assert.equal(jsonRow.states[0].canToggle, true);
    assert.equal(jsonRow.duplicateStatus.status, "unique");

    const tomlRows = allCodex.filter((h) => h.relativePath === "config.toml");
    assert.equal(tomlRows.length, shape.expected.length, shape.name);
    for (const want of shape.expected) {
      const row = tomlRows.find((h) => h.command === want.command);
      assert.ok(row, `${shape.name}: missing ${want.command}`);
      assert.deepEqual(
        [row.event, row.matcher, row.groupIndex, row.hookIndex, row.storage, row.sourceKind],
        [want.event, want.matcher, want.groupIndex, want.hookIndex, "inline-toml", "installed"],
        `${shape.name}: ${want.command}`,
      );
      assert.equal(row.states[0].status, "read-only");
      assert.equal(row.states[0].canToggle, false);
      assert.equal(row.states[0].mode, "read-only");
      assert.equal(row.states[0].detail, "Defined in config.toml; edit it there");
      assert.equal(row.duplicateStatus.status, "unique");

      const read = engine.readHook(row.id);
      assert.ok(read.content.includes(want.command), `${shape.name}: readHook includes command`);
      assert.ok(read.content.includes(`matcher = "${want.matcher}"`), `${shape.name}: readHook includes matcher`);
      for (const pattern of want.require ?? []) {
        assert.match(read.content, pattern, `${shape.name}: readHook includes own leading comment`);
      }
      assert.doesNotMatch(read.content, want.forbid, `${shape.name}: readHook hides unrelated settings, neighbor comments, and siblings`);
      if (want.command === "node checks/codex-guard.mjs") {
        assert.equal(read.scriptPath, fs.realpathSync(localScript));
        assert.ok(hookReads(homes, homes.packdeck).scripts.includes(localScript));
      }

      for (const nextEnabled of [false, true]) {
        assert.throws(() => engine.toggleHook(row.id, nextEnabled), /config\.toml.*edit it there/i, `${shape.name}: toggle ${nextEnabled}`);
        assert.equal(fs.readFileSync(configFile, "utf8"), shape.toml);
        assert.equal(fs.readFileSync(jsonFile, "utf8"), jsonText);
      }
    }
  }

  // If config.toml changes to another command at the same index after scan, extraction returns null instead of another hook.
  assert.equal(typeof tomlEdit.extractTomlHookDeclaration, "function");
  const stale = tomlEdit.extractTomlHookDeclaration(
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "npm run different"\n',
    { event: "PreToolUse", groupIndex: 0, hookIndex: 0, command: "npm run original" },
  );
  assert.equal(stale, null);
});

test("Codex config.toml read-only hooks count as loaded in Loadout and profile capture while ignored events and unreadable Grok disabled-hooks stay excluded", (t) => {
  const { homes, engine } = openEnv(t);
  write(
    path.join(homes.codex, "config.toml"),
    [
      '[[hooks.PreToolUse]]\nmatcher = "Read"\n\n[ui]\ntheme = "dark"\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "npm run docs"\n',
      '[[hooks.Notification]]\n[[hooks.Notification.hooks]]\ntype = "command"\ncommand = "npm run notify"\n',
    ].join("\n"),
  );
  write(
    path.join(homes.gemini, "hooks.json"),
    JSON.stringify({
      guard: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "npm run prompt-check" }] }],
      },
    }),
  );
  write(
    path.join(homes.grok, "config.toml"),
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "npm run grok-toml"\n',
  );
  write(
    path.join(homes.grok, "hooks", "local.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "npm run grok-json" }] }],
      },
    }),
  );
  // A directory at disabled-hooks makes it unreadable on every platform, yielding unknown read-only status for Grok.
  fs.mkdirSync(path.join(homes.grok, "disabled-hooks"), { recursive: true });

  const loadout = engine.loadout();
  const codexAgent = loadout.agents.find((agent) => agent.harness === "codex");
  assert.ok(codexAgent, "Codex agent present in loadout");
  const codexEntries = codexAgent.entries.filter((entry) => entry.kind === "hook" && entry.sourceLabel === "codex/config.toml");
  const loadoutHook = codexEntries.find((entry) => entry.event === "PreToolUse");
  assert.ok(loadoutHook, "Codex config.toml PreToolUse hook listed in loadout");
  assert.equal(loadoutHook.resolution, "active");
  assert.equal(loadoutHook.matcher, "Read");
  const ignoredCodexHook = codexEntries.find((entry) => entry.event === "Notification");
  assert.ok(ignoredCodexHook, "Codex config.toml Notification hook listed in loadout");
  assert.equal(ignoredCodexHook.resolution, "disabled");
  assert.equal(ignoredCodexHook.statusDetail, "Codex ignores Notification in settings");

  const antigravityAgent = loadout.agents.find((agent) => agent.harness === "antigravity");
  const ignoredHook = antigravityAgent?.entries.find((entry) => entry.kind === "hook" && entry.sourceLabel === "gemini/hooks.json");
  assert.ok(ignoredHook, "Antigravity UserPromptSubmit hook listed in loadout");
  assert.equal(ignoredHook.resolution, "disabled");
  assert.equal(ignoredHook.statusDetail, "Antigravity ignores UserPromptSubmit in settings");

  const grokAgent = loadout.agents.find((agent) => agent.harness === "grok");
  const grokToml = grokAgent?.entries.find((entry) => entry.kind === "hook" && entry.sourceLabel === "grok/config.toml");
  const grokJson = grokAgent?.entries.find((entry) => entry.kind === "hook" && entry.sourceLabel === "grok/hooks/local.json");
  assert.ok(grokToml && grokJson, "Grok hooks listed in loadout");
  assert.equal(grokToml.resolution, "disabled");
  assert.equal(grokJson.resolution, "disabled");

  const capture = engine.previewCurrentStateProfile();
  const omittedHook = capture.omitted.find(
    (entry) => entry.reason === "installed-hook" && entry.kind === "hook" && entry.name === "PreToolUse:Read:npm run docs",
  );
  assert.ok(omittedHook, "Codex config.toml hook named in current-state profile capture omitted list");
  assert.equal(
    capture.omitted.some((entry) => entry.name.includes("npm run grok-toml") || entry.name.includes("npm run grok-json")),
    false,
    "Grok hooks with unreadable disabled-hooks stay out of known local installed hooks",
  );
});

test("readHook omits scriptContent when a Codex config.toml hook points to config.toml itself, a symlink, or a hard link while keeping separate scripts", (t) => {
  const { homes, engine } = openEnv(t);
  const configFile = path.join(homes.codex, "config.toml");
  const separateScript = path.join(homes.codex, "helper.mjs");
  write(separateScript, "export const ok = true;\n");
  const secretLine = 'API_KEY = "do-not-expose"';
  const lines = [
    `[mcp_servers.secret.env]\n${secretLine}\n`,
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "node ./config.toml"\n',
    '[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "node ./helper.mjs"\n',
  ];
  let expectedCount = 2;
  if (process.platform !== "win32") {
    const linkFile = path.join(homes.codex, "alias.mjs");
    const hardLinkFile = path.join(homes.codex, "hardlink.mjs");
    fs.mkdirSync(homes.codex, { recursive: true });
    fs.writeFileSync(configFile, "");
    fs.symlinkSync(configFile, linkFile);
    fs.linkSync(configFile, hardLinkFile);
    lines.push('[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "node ./alias.mjs"\n');
    lines.push('[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "node ./hardlink.mjs"\n');
    expectedCount = 4;
  }
  write(configFile, lines.join("\n"));

  const tomlHooks = engine.hooks({ harness: "codex" }).filter((h) => h.relativePath === "config.toml");
  assert.equal(tomlHooks.length, expectedCount);
  for (const hook of tomlHooks) {
    const read = engine.readHook(hook.id);
    assert.doesNotMatch(read.content, /do-not-expose/);
    if (hook.command === "node ./helper.mjs") {
      assert.equal(read.scriptPath, fs.realpathSync(separateScript));
      assert.equal(read.scriptContent, "export const ok = true;\n");
    } else {
      assert.equal(read.scriptPath, undefined, hook.command);
      assert.equal(read.scriptContent, undefined, hook.command);
    }
  }
});

test("parseTomlHooks shares groupSpans across children while extractTomlHookDeclaration preserves file order", () => {
  const subCount = 200;
  const childCount = 200;
  const parts = ['[[hooks.PreToolUse]]\nmatcher = "Bash"\n'];
  for (let i = 0; i < subCount / 2; i += 1) {
    parts.push(`[hooks.PreToolUse.meta_${i}]\nvalue = "${i}"\n`);
  }
  for (let i = 0; i < childCount; i += 1) {
    parts.push(`[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo c-${i}"\n`);
  }
  for (let i = subCount / 2; i < subCount; i += 1) {
    parts.push(`[hooks.PreToolUse.meta_${i}]\nvalue = "${i}"\n`);
  }
  const text = parts.join("\n");
  const parsed = tomlEdit.parseTomlHooks(text);
  assert.equal(parsed.length, childCount);
  assert.ok(parsed[0].groupSpans);
  assert.equal(parsed[0].groupSpans.length, subCount + 1);
  for (const hook of parsed) {
    assert.equal(hook.groupSpans, parsed[0].groupSpans);
    assert.equal(hook.declarationSpans.length, 1);
  }
  const extracted = tomlEdit.extractTomlHookDeclaration(text, {
    event: "PreToolUse",
    groupIndex: 0,
    hookIndex: 1,
    command: "echo c-1",
  });
  assert.ok(extracted);
  const beforePos = extracted.indexOf("[hooks.PreToolUse.meta_0]");
  const childPos = extracted.indexOf('command = "echo c-1"');
  const afterPos = extracted.indexOf(`[hooks.PreToolUse.meta_${subCount - 1}]`);
  assert.ok(beforePos > 0 && beforePos < childPos && childPos < afterPos);
  assert.equal(extracted.includes('command = "echo c-0"'), false);
});

// Pre-fix ID hashes and tag bases for `node ./check.mjs` running `process.exit(0);\n` in grok/config.toml.
const RECOVERY_COMMAND = "node ./check.mjs";
const RECOVERY_SCRIPT = "process.exit(0);\n";
const RECOVERY_ID_EMPTY_0 = "grok:config.toml:PreToolUse:b0647fb6";
const RECOVERY_ID_EMPTY_1 = `${RECOVERY_ID_EMPTY_0}:1`;
const RECOVERY_ID_EMPTY_2 = `${RECOVERY_ID_EMPTY_0}:2`;
const RECOVERY_ID_BASH_0 = "grok:config.toml:PreToolUse:829392d0";
const RECOVERY_ID_BASH_1 = `${RECOVERY_ID_BASH_0}:1`;
const RECOVERY_TAG_EMPTY_BASE = "0c7193f496a22a25a751f4b8ce0175cf2eee6e649a5c2424055de10db3d930c1";
const RECOVERY_TAG_BASH_BASE = "ccd330dc59014b8faf2cd7b4fbd71d5258d90f501fe07e5df462c34bd2b06992";
const recoveryTagEmpty = (index: number) => `hook:settings:${RECOVERY_TAG_EMPTY_BASE}:${index}`;
const recoveryTagBash = (index: number) => `hook:settings:${RECOVERY_TAG_BASH_BASE}:${index}`;

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function legacyGrokGuardrailKey(sourceFile: string, rawEvent: string, matcher: string, command: string, groupIndex: number, hookIndex: number): string {
  const grokName = `config.toml:${rawEvent}[${groupIndex}].hooks[${hookIndex}]`;
  return sha256(JSON.stringify([
    "grok", sourceFile, undefined, undefined, rawEvent, matcher, groupIndex, hookIndex, grokName, "command", command, command.split(" "),
  ]));
}

test("restoring a parted Grok matcher reserves displaced IDs, keeps unchanged hook IDs and tag slots, and refuses displaced switches", (t) => {
  const { homes, engine } = openEnv(t, "packdeck-toml parted-");
  const configFile = path.join(homes.grok, "config.toml");
  write(path.join(homes.grok, "check.mjs"), RECOVERY_SCRIPT);

  const partedBeforeEmpty = [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
    '[ui]\ntheme = "dark"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
    `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
  ].join("\n");
  write(configFile, partedBeforeEmpty);

  const hooks1 = engine.hooks({ harness: "grok" });
  assert.deepEqual(hooks1.map((h) => [h.matcher, h.id, h.tagKey]), [
    ["Bash", RECOVERY_ID_BASH_0, recoveryTagBash(0)],
    ["", RECOVERY_ID_EMPTY_1, recoveryTagEmpty(1)],
  ]);
  assert.equal(hooks1.some((h) => h.id === RECOVERY_ID_EMPTY_0), false);

  assert.throws(() => engine.toggleHook(RECOVERY_ID_EMPTY_0, false), new RegExp(`changed ID to ${RECOVERY_ID_BASH_0}`));
  assert.throws(() => engine.switchNamedHooks([RECOVERY_ID_EMPTY_0, RECOVERY_ID_EMPTY_1], false), new RegExp(`changed ID to ${RECOVERY_ID_BASH_0}`));
  assert.throws(() => engine.toggleHooksMany([{ id: RECOVERY_ID_EMPTY_0, enabled: false }, { id: RECOVERY_ID_EMPTY_1, enabled: false }]), new RegExp(`changed ID to ${RECOVERY_ID_BASH_0}`));
  assert.throws(() => engine.readHook(RECOVERY_ID_EMPTY_0), new RegExp(`changed ID to ${RECOVERY_ID_BASH_0}`));
  assert.equal(fs.readFileSync(configFile, "utf8"), partedBeforeEmpty);
  assert.deepEqual(loadStashedHooks(homes.packdeck), []);

  engine.toggleHook(RECOVERY_ID_EMPTY_1, false);
  assert.equal(engine.hooks({ harness: "grok" }).find((h) => h.id === RECOVERY_ID_EMPTY_1)?.stashed, true);
  engine.toggleHook(RECOVERY_ID_EMPTY_1, true);
  assert.equal(fs.readFileSync(configFile, "utf8"), partedBeforeEmpty);

  // Unchanged hooks keep slots 0 and 2 while the parted group's displaced slot 1 stays reserved.
  write(configFile, [
    `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[ui]\ntheme = "dark"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
    `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
  ].join("\n"));
  assert.deepEqual(engine.hooks({ harness: "grok" }).map((h) => [h.matcher, h.id, h.tagKey]), [
    ["", RECOVERY_ID_EMPTY_0, recoveryTagEmpty(0)],
    ["Bash", RECOVERY_ID_BASH_0, recoveryTagBash(0)],
    ["", RECOVERY_ID_EMPTY_2, recoveryTagEmpty(2)],
  ]);

  // Contiguous Bash keeps slot 0 while the parted Bash group moves to slot 1.
  write(configFile, [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[ui]\ntheme = "dark"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
  ].join("\n"));
  assert.deepEqual(engine.hooks({ harness: "grok" }).map((h) => [h.matcher, h.id, h.tagKey]), [
    ["Bash", RECOVERY_ID_BASH_1, recoveryTagBash(1)],
    ["Bash", RECOVERY_ID_BASH_0, recoveryTagBash(0)],
  ]);
  assert.throws(() => engine.toggleHook(RECOVERY_ID_EMPTY_0, false), new RegExp(`changed ID to ${RECOVERY_ID_BASH_1}`));
});

test("legacy Grok tags and guardrails recover unambiguously for parted hooks without moving onto unchanged siblings", (t) => {
  const { homes, engine } = openEnv(t, "packdeck-toml parted-");
  const configFile = path.join(homes.grok, "config.toml");
  write(path.join(homes.grok, "check.mjs"), RECOVERY_SCRIPT);

  write(configFile, [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
    '[ui]\ntheme = "dark"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
    `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
  ].join("\n"));

  saveTags(homes.packdeck, {
    [`hook:${RECOVERY_ID_EMPTY_0}`]: ["via-id"],
    [recoveryTagEmpty(0)]: ["bash-parted"],
    [recoveryTagEmpty(1)]: ["unfiltered"],
    [recoveryTagEmpty(5)]: ["unmatched"],
  });
  const bound = engine.bindSettingsHookTags(engine.hooks({ harness: "grok" }), loadTags(homes.packdeck));
  assert.deepEqual(bound[recoveryTagBash(0)]?.sort(), ["bash-parted", "via-id"]);
  assert.deepEqual(bound[recoveryTagEmpty(1)], ["unfiltered"]);
  assert.deepEqual(bound[recoveryTagEmpty(5)], ["unmatched"]);
  assert.equal(bound[`hook:${RECOVERY_ID_EMPTY_0}`], undefined);
  assert.equal(bound[recoveryTagEmpty(0)], undefined);

  const cleared = engine.setTags(recoveryTagBash(0), []).allTags;
  assert.equal(cleared[recoveryTagBash(0)], undefined);
  assert.equal(cleared[recoveryTagEmpty(0)], undefined);

  assert.equal(engine.setTags(recoveryTagEmpty(0), ["retagged"]).key, recoveryTagBash(0));
  assert.equal(engine.setTags(`hook:${RECOVERY_ID_EMPTY_0}`, ["from-old-id"]).key, recoveryTagBash(0));

  const caseAId = "11111111-1111-4111-8111-111111111111";
  const caseBId = "22222222-2222-4222-8222-222222222222";
  const caseA = {
    id: caseAId,
    hookId: RECOVERY_ID_EMPTY_0,
    hookKey: legacyGrokGuardrailKey(configFile, "PreToolUse", "", RECOVERY_COMMAND, 0, 0),
    name: "blocks-rm",
    expect: "deny",
    dialect: "grok",
    event: "PreToolUse",
    stdinJson: "{}",
  };
  const caseB = {
    id: caseBId,
    hookId: RECOVERY_ID_EMPTY_1,
    hookKey: legacyGrokGuardrailKey(configFile, "PreToolUse", "", RECOVERY_COMMAND, 1, 0),
    name: "allows-ls",
    expect: "allow",
    dialect: "grok",
    event: "PreToolUse",
    stdinJson: "{}",
  };
  write(path.join(homes.packdeck, "hook-guardrails.json"), JSON.stringify({ version: 1, cases: [caseA, caseB] }, null, 2));

  assert.deepEqual(engine.hookGuardrails(RECOVERY_ID_BASH_0).map((c) => c.id), [caseAId]);
  assert.deepEqual(engine.hookGuardrails(RECOVERY_ID_EMPTY_1).map((c) => c.id), [caseBId]);
  assert.deepEqual(engine.hookGuardrails(RECOVERY_ID_EMPTY_0).map((c) => c.id), [caseAId]);
  assert.equal(engine.previewHookGuardrails(RECOVERY_ID_BASH_0).cases[0].fixture.id, caseAId);
  assert.throws(() => engine.saveHookGuardrail(RECOVERY_ID_BASH_0, { name: "blocks-rm", expect: "deny" }), /already exists/);
  engine.removeHookGuardrail(RECOVERY_ID_BASH_0, caseAId);
  assert.deepEqual(engine.hookGuardrails(RECOVERY_ID_BASH_0), []);
  assert.deepEqual(engine.hookGuardrails(RECOVERY_ID_EMPTY_1).map((c) => c.id), [caseBId]);
  // Once case-a is removed, the displaced ID no longer has an unambiguous match and refuses instead of reading case-b.
  assert.throws(() => engine.hookGuardrails(RECOVERY_ID_EMPTY_0), new RegExp(`changed ID`));
});

test("legacy Grok ID, tag, and guardrail recovery stay clear of a colliding stashed hook and refuse ambiguity", async (t) => {
  const { homes, engine } = openEnv(t, "packdeck-toml parted-");
  const configFile = path.join(homes.grok, "config.toml");
  write(path.join(homes.grok, "check.mjs"), RECOVERY_SCRIPT);

  write(configFile, `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`);
  engine.toggleHook(RECOVERY_ID_EMPTY_0, false);
  write(configFile, [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[ui]\ntheme = "dark"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
  ].join("\n"));

  const hooks = engine.hooks({ harness: "grok" });
  const stashed = hooks.find((h) => h.stashed)!;
  const parted = hooks.find((h) => !h.stashed)!;
  assert.equal(stashed.id, RECOVERY_ID_EMPTY_0);
  assert.equal(stashed.tagKey, recoveryTagEmpty(0));
  assert.equal(parted.id, RECOVERY_ID_BASH_0);
  assert.equal(parted.tagKey, recoveryTagBash(0));

  saveTags(homes.packdeck, {
    [recoveryTagEmpty(0)]: ["stashed-tag"],
    [recoveryTagEmpty(1)]: ["parted-tag"],
  });
  const bound = engine.bindSettingsHookTags(hooks, loadTags(homes.packdeck));
  assert.deepEqual(bound[recoveryTagEmpty(0)], ["stashed-tag"]);
  assert.deepEqual(bound[recoveryTagBash(0)], ["parted-tag"]);
  assert.equal(bound[recoveryTagEmpty(1)], undefined);

  const collidingKey = legacyGrokGuardrailKey(configFile, "PreToolUse", "", RECOVERY_COMMAND, 0, 0);
  const caseId = "33333333-3333-4333-8333-333333333333";
  const ambiguousStore = JSON.stringify({
    version: 1,
    cases: [{
      id: caseId,
      // Neither the stashed hook's ID nor the parted hook's current/legacy ID matches this older saved ID.
      hookId: "grok:config.toml:PreToolUse:00000000",
      hookKey: collidingKey,
      name: "ambiguous-case",
      expect: "allow",
      dialect: "grok",
      event: "PreToolUse",
      stdinJson: "{}",
    }],
  }, null, 2);
  const guardrailsFile = path.join(homes.packdeck, "hook-guardrails.json");
  write(guardrailsFile, ambiguousStore);

  for (const id of [RECOVERY_ID_EMPTY_0, RECOVERY_ID_BASH_0]) {
    assert.throws(() => engine.hookGuardrails(id), /more than one hook declaration/);
    assert.throws(() => engine.previewHookGuardrails(id), /more than one hook declaration/);
    assert.throws(() => engine.saveHookGuardrail(id, { name: "new-case", expect: "allow" }), /more than one hook declaration/);
    assert.throws(() => engine.removeHookGuardrail(id, caseId), /more than one hook declaration/);
  }
  for (const id of [RECOVERY_ID_EMPTY_0, RECOVERY_ID_BASH_0]) {
    await assert.rejects(() => verifyHookGuardrails(homes, homes.packdeck, id, "a".repeat(64)), /more than one hook declaration/);
  }
  assert.equal(fs.readFileSync(guardrailsFile, "utf8"), ambiguousStore);

  for (const [savedId, owner, other] of [
    [RECOVERY_ID_EMPTY_0, RECOVERY_ID_EMPTY_0, RECOVERY_ID_BASH_0],
    [RECOVERY_ID_BASH_0, RECOVERY_ID_BASH_0, RECOVERY_ID_EMPTY_0],
  ] as const) {
    write(guardrailsFile, JSON.stringify({
      version: 1,
      cases: [{
        id: caseId,
        hookId: savedId,
        hookKey: collidingKey,
        name: "decisive-case",
        expect: "allow",
        dialect: "grok",
        event: "PreToolUse",
        stdinJson: "{}",
      }],
    }, null, 2));
    assert.deepEqual(engine.hookGuardrails(owner).map((c) => c.id), [caseId]);
    assert.deepEqual(engine.hookGuardrails(other), []);
  }
});

test("interleaved PostToolUse child does not invent a legacy lost matcher or swap Grok PreToolUse IDs", (t) => {
  const { homes, engine } = openEnv(t, "packdeck-toml parted-");
  const configFile = path.join(homes.grok, "config.toml");
  write(path.join(homes.grok, "check.mjs"), RECOVERY_SCRIPT);
  write(configFile, [
    "[[hooks.PostToolUse]]\n",
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
    '[[hooks.PostToolUse.hooks]]\ntype = "command"\ncommand = "echo post"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\ntimeout = 11\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\ntimeout = 22\n`,
  ].join("\n"));

  const preHooks = engine.hooks({ harness: "grok" }).filter((h) => h.event === "PreToolUse");
  assert.deepEqual(preHooks.map((h) => [h.id, h.tagKey, h.timeout]), [
    [RECOVERY_ID_BASH_0, recoveryTagBash(0), 11],
    [RECOVERY_ID_BASH_1, recoveryTagBash(1), 22],
  ]);
  assert.throws(() => engine.toggleHook(RECOVERY_ID_BASH_0, false), /cannot splice safely/);
  assert.equal(engine.hooks({ harness: "grok" }).find((h) => h.id === RECOVERY_ID_BASH_1)?.stashed, undefined);
  const toggled = engine.toggleHook(RECOVERY_ID_BASH_1, false);
  assert.equal(toggled.hook.timeout, 22);
  assert.equal(engine.hooks({ harness: "grok" }).find((h) => h.id === RECOVERY_ID_BASH_0)?.stashed, undefined);
});

test("interleaved prompt child with subtable does not invent a legacy lost matcher or swap Grok PreToolUse IDs", (t) => {
  const { homes, engine } = openEnv(t, "packdeck-toml parted-");
  const configFile = path.join(homes.grok, "config.toml");
  write(path.join(homes.grok, "check.mjs"), RECOVERY_SCRIPT);
  write(configFile, [
    "[[hooks.PostToolUse]]\n",
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
    '[[hooks.PostToolUse.hooks]]\ntype = "command"\ncommand = "echo post"\n',
    '[[hooks.PreToolUse.hooks]]\ntype = "prompt"\nprompt = "review"\n',
    '[hooks.PreToolUse.hooks.env]\nFOO = "1"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\ntimeout = 11\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\ntimeout = 22\n`,
  ].join("\n"));

  const preHooks = engine.hooks({ harness: "grok" }).filter((h) => h.event === "PreToolUse");
  assert.deepEqual(preHooks.map((h) => [h.id, h.tagKey, h.timeout]), [
    [RECOVERY_ID_BASH_0, recoveryTagBash(0), 11],
    [RECOVERY_ID_BASH_1, recoveryTagBash(1), 22],
  ]);
});

test("switching off the only separator between a Grok header and child is refused while a second separator still allows it", (t) => {
  const { homes, engine } = openEnv(t, "packdeck-toml parted-");
  const configFile = path.join(homes.grok, "config.toml");
  write(path.join(homes.grok, "check.mjs"), RECOVERY_SCRIPT);
  const singleSeparator = [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
    '[[hooks.PostToolUse]]\ntype = "command"\ncommand = "echo post"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\ntimeout = 11\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\ntimeout = 22\n`,
  ].join("\n");
  write(configFile, singleSeparator);

  const initial = engine.hooks({ harness: "grok" });
  const postHook = initial.find((h) => h.event === "PostToolUse")!;
  const partedPre = initial.find((h) => h.event === "PreToolUse" && h.timeout === 11)!;
  const contiguousPre = initial.find((h) => h.event === "PreToolUse" && h.timeout === 22)!;
  assert.equal(partedPre.id, RECOVERY_ID_BASH_1);
  assert.equal(contiguousPre.id, RECOVERY_ID_BASH_0);
  const caseId = "44444444-4444-4444-8444-444444444444";
  write(path.join(homes.packdeck, "hook-guardrails.json"), JSON.stringify({
    version: 1,
    cases: [{
      id: caseId,
      hookId: RECOVERY_ID_EMPTY_0,
      hookKey: legacyGrokGuardrailKey(configFile, "PreToolUse", "", RECOVERY_COMMAND, 0, 0),
      name: "parted-case",
      expect: "allow",
      dialect: "grok",
      event: "PreToolUse",
      stdinJson: "{}",
    }],
  }, null, 2));

  assert.throws(() => engine.toggleHook(postHook.id, false), /rejoin the separated Grok Build PreToolUse \(Bash\) hook/);
  assert.throws(() => engine.toggleHooksMany([{ id: postHook.id, enabled: false }, { id: RECOVERY_ID_BASH_0, enabled: false }]), /rejoin the separated Grok Build PreToolUse \(Bash\) hook/);
  assert.throws(() => engine.switchNamedHooks([postHook.id, RECOVERY_ID_BASH_0], false), /rejoin the separated Grok Build PreToolUse \(Bash\) hook/);
  assert.equal(fs.readFileSync(configFile, "utf8"), singleSeparator);
  assert.deepEqual(loadStashedHooks(homes.packdeck), []);
  assert.deepEqual(engine.hookGuardrails(RECOVERY_ID_BASH_1).map((c) => c.id), [caseId]);

  engine.toggleHook(RECOVERY_ID_BASH_0, false);
  const afterOff = engine.hooks({ harness: "grok" });
  assert.equal(afterOff.find((h) => h.id === RECOVERY_ID_BASH_0)?.stashed, true);
  assert.equal(afterOff.find((h) => h.id === RECOVERY_ID_BASH_1)?.timeout, 11);
  assert.deepEqual(engine.hookGuardrails(RECOVERY_ID_BASH_1).map((c) => c.id), [caseId]);
  engine.toggleHook(RECOVERY_ID_BASH_0, true);
  assert.equal(fs.readFileSync(configFile, "utf8"), singleSeparator);

  // Exact stashed-recovered-hook order: Bash header, PostToolUse separator, parted Bash child, unfiltered group.
  const unfilteredEnv = openEnv(t, "packdeck-toml parted-");
  const unfilteredCfg = path.join(unfilteredEnv.homes.grok, "config.toml");
  write(path.join(unfilteredEnv.homes.grok, "check.mjs"), RECOVERY_SCRIPT);
  const unfilteredToml = [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
    '[[hooks.PostToolUse]]\ntype = "command"\ncommand = "echo post"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\ntimeout = 11\n`,
    `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\ntimeout = 22\n`,
  ].join("\n");
  write(unfilteredCfg, unfilteredToml);
  const unfilteredHooks = unfilteredEnv.engine.hooks({ harness: "grok" });
  const unfilteredPost = unfilteredHooks.find((h) => h.event === "PostToolUse")!;
  assert.equal(unfilteredHooks.find((h) => h.timeout === 11)?.id, RECOVERY_ID_BASH_0);
  assert.equal(unfilteredHooks.find((h) => h.timeout === 22)?.id, RECOVERY_ID_EMPTY_1);
  assert.throws(() => unfilteredEnv.engine.toggleHook(unfilteredPost.id, false), /rejoin the separated Grok Build PreToolUse \(Bash\) hook/);
  assert.throws(() => unfilteredEnv.engine.toggleHook(RECOVERY_ID_EMPTY_0, false), /changed ID to grok:config\.toml:PreToolUse:829392d0 after its group matcher was restored/);
  assert.equal(fs.readFileSync(unfilteredCfg, "utf8"), unfilteredToml);
  assert.deepEqual(loadStashedHooks(unfilteredEnv.homes.packdeck), []);

  // When [ui] still separates the header and child, switching off PostToolUse leaves the group parted and is allowed.
  const twoSeparators = [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
    '[[hooks.PostToolUse]]\ntype = "command"\ncommand = "echo post"\n',
    '[ui]\ntheme = "dark"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\ntimeout = 11\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\ntimeout = 22\n`,
  ].join("\n");
  write(configFile, twoSeparators);
  const postTwo = engine.hooks({ harness: "grok" }).find((h) => h.event === "PostToolUse")!;
  engine.toggleHook(postTwo.id, false);
  assert.equal(engine.hooks({ harness: "grok" }).find((h) => h.id === RECOVERY_ID_BASH_1)?.timeout, 11);
  assert.deepEqual(engine.hookGuardrails(RECOVERY_ID_BASH_1).map((c) => c.id), [caseId]);

  // Naming two separating hooks in one command removes the first in memory, then refuses the second before any write.
  const dualHookSepEnv = openEnv(t, "packdeck-toml parted-");
  const dualHookCfg = path.join(dualHookSepEnv.homes.grok, "config.toml");
  write(path.join(dualHookSepEnv.homes.grok, "check.mjs"), RECOVERY_SCRIPT);
  const dualHookToml = [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
    '[[hooks.PostToolUse]]\ntype = "command"\ncommand = "echo post"\n',
    '[[hooks.Notification]]\ntype = "command"\ncommand = "echo notify"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\ntimeout = 11\n`,
  ].join("\n");
  write(dualHookCfg, dualHookToml);
  const dualHooks = dualHookSepEnv.engine.hooks({ harness: "grok" });
  const dualPost = dualHooks.find((h) => h.event === "PostToolUse")!;
  const dualNotify = dualHooks.find((h) => h.event === "Notification")!;
  assert.throws(
    () => dualHookSepEnv.engine.switchNamedHooks([dualPost.id, dualNotify.id], false),
    /rejoin the separated Grok Build PreToolUse \(Bash\) hook/,
  );
  assert.equal(fs.readFileSync(dualHookCfg, "utf8"), dualHookToml);
  assert.deepEqual(loadStashedHooks(dualHookSepEnv.homes.packdeck), []);
});

// Rule: Switching any hook either is refused and changes nothing, or leaves every other hook's ID, tag slot, and saved
// guardrails in place without showing one hook's guardrails under another, and never lets an old ID act on another hook.
// Unchecked: switching hooks back on in any order but the reverse, or after a hand edit of config.toml.
test("bounded check: no 1- or 2-switch sequence redirects Grok IDs, tag slots, or saved guardrails", (t) => {
  type SepKind = "none" | "post" | "post-and-ui" | "post-interleaved";
  type PromptKind = "none" | "prompt" | "prompt-env";
  type LaterKind = "matching" | "unfiltered" | "both";
  const seps: SepKind[] = ["none", "post", "post-and-ui", "post-interleaved"];
  const prompts: PromptKind[] = ["none", "prompt", "prompt-env"];
  const laters: LaterKind[] = ["matching", "unfiltered", "both"];

  const idFromBase = (base: string, slot: number) => (slot === 0 ? base : `${base}:${slot}`);
  const buildFixture = (sep: SepKind, prompt: PromptKind, later: LaterKind) => {
    const blocks: string[] = [];
    if (sep === "post-interleaved") blocks.push("[[hooks.PostToolUse]]\n");
    blocks.push('[[hooks.PreToolUse]]\nmatcher = "Bash"\n');
    if (sep === "post") blocks.push('[[hooks.PostToolUse]]\ntype = "command"\ncommand = "echo post"\n');
    if (sep === "post-and-ui") {
      blocks.push('[[hooks.PostToolUse]]\ntype = "command"\ncommand = "echo post"\n');
      blocks.push('[ui]\ntheme = "dark"\n');
    }
    if (sep === "post-interleaved") {
      blocks.push('[[hooks.PostToolUse.hooks]]\ntype = "command"\ncommand = "echo post"\n');
    }
    if (prompt !== "none") blocks.push('[[hooks.PreToolUse.hooks]]\ntype = "prompt"\nprompt = "review"\n');
    if (prompt === "prompt-env") blocks.push('[hooks.PreToolUse.hooks.env]\nFOO = "1"\n');
    blocks.push(`[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\ntimeout = 11\n`);

    const specs: Array<{ timeout: number; trueMatcher: string; legacyMatcher: string }> = [
      {
        timeout: 11,
        trueMatcher: "Bash",
        legacyMatcher: sep === "none" || sep === "post-interleaved" ? "Bash" : "",
      },
    ];
    if (later === "matching" || later === "both") {
      blocks.push(`[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\ntimeout = 22\n`);
      specs.push({ timeout: 22, trueMatcher: "Bash", legacyMatcher: "Bash" });
    }
    if (later === "unfiltered" || later === "both") {
      const timeout = later === "both" ? 33 : 22;
      blocks.push(`[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\ntimeout = ${timeout}\n`);
      specs.push({ timeout, trueMatcher: "", legacyMatcher: "" });
    }

    // Independent expected IDs from pre-fix main's matcher carry-through and reserved displaced IDs.
    const oldCounts = new Map<string, number>();
    const expectedOldIdByTimeout: Record<number, string> = {};
    const expectedLegacyMatcherByTimeout: Record<number, string> = {};
    const reserved = new Set<string>();
    for (const s of specs) {
      const oldBase = s.legacyMatcher === "Bash" ? RECOVERY_ID_BASH_0 : RECOVERY_ID_EMPTY_0;
      const slot = oldCounts.get(oldBase) ?? 0;
      oldCounts.set(oldBase, slot + 1);
      const oldId = idFromBase(oldBase, slot);
      expectedOldIdByTimeout[s.timeout] = oldId;
      expectedLegacyMatcherByTimeout[s.timeout] = s.legacyMatcher;
      if (s.legacyMatcher !== s.trueMatcher) reserved.add(oldId);
    }
    const usedIds = new Set<string>(reserved);
    const expectedCurrentIdByTimeout: Record<number, string> = {};
    for (const s of specs) {
      if (s.legacyMatcher === s.trueMatcher) {
        const id = expectedOldIdByTimeout[s.timeout];
        expectedCurrentIdByTimeout[s.timeout] = id;
        usedIds.add(id);
      }
    }
    for (const s of specs) {
      if (s.legacyMatcher === s.trueMatcher) continue;
      const curBase = s.trueMatcher === "Bash" ? RECOVERY_ID_BASH_0 : RECOVERY_ID_EMPTY_0;
      let slot = 0;
      while (usedIds.has(idFromBase(curBase, slot))) slot += 1;
      const id = idFromBase(curBase, slot);
      expectedCurrentIdByTimeout[s.timeout] = id;
      usedIds.add(id);
    }

    const expectedRefused: Record<string, RegExp> = {};
    if (sep !== "none") expectedRefused["PreToolUse:11"] = /cannot splice safely/;
    if (sep === "post") expectedRefused["PostToolUse:sep"] = /rejoin the separated Grok Build PreToolUse \(Bash\) hook/;
    if (sep === "post-interleaved") expectedRefused["PostToolUse:sep"] = /cannot splice safely/;

    return {
      name: `sep=${sep},prompt=${prompt},later=${later}`,
      toml: blocks.join("\n"),
      expectedOldIdByTimeout,
      expectedCurrentIdByTimeout,
      expectedLegacyMatcherByTimeout,
      displacedOldId: sep === "post" || sep === "post-and-ui" ? expectedOldIdByTimeout[11] : undefined,
      expectedRefused,
    };
  };

  const fixtures = seps.flatMap((sep) => prompts.flatMap((prompt) => laters.map((later) => buildFixture(sep, prompt, later))));
  const failures: string[] = [];
  for (const fx of fixtures) {
    const env = openEnv(t, "packdeck-toml parted-");
    const cfg = path.join(env.homes.grok, "config.toml");
    const guardrailsFile = path.join(env.homes.packdeck, "hook-guardrails.json");
    const tagsFile = path.join(env.homes.packdeck, "tags.json");
    const stashFile = path.join(env.homes.packdeck, "disabled-hooks.json");
    write(path.join(env.homes.grok, "check.mjs"), RECOVERY_SCRIPT);
    write(cfg, fx.toml);
    const initial = env.engine.hooks({ harness: "grok" });
    const initialCasesJson = JSON.stringify({
      version: 1,
      cases: initial
        .filter((h) => h.event === "PreToolUse" && h.timeout !== undefined)
        .map((h, idx) => ({
          id: `10000000-0000-4000-8000-${String(idx).padStart(12, "0")}`,
          hookId: fx.expectedOldIdByTimeout[h.timeout!],
          hookKey: legacyGrokGuardrailKey(cfg, "PreToolUse", fx.expectedLegacyMatcherByTimeout[h.timeout!], RECOVERY_COMMAND, h.groupIndex ?? 0, h.hookIndex ?? 0),
          name: `case-${h.timeout}`,
          expect: "allow",
          dialect: "grok",
          event: "PreToolUse",
          stdinJson: "{}",
        })),
    }, null, 2);
    const initialTags = Object.fromEntries(initial.map((h) => [h.tagKey!, [`t-${h.timeout ?? h.event}`]]));
    const reset = () => {
      write(cfg, fx.toml);
      fs.rmSync(stashFile, { force: true });
      write(guardrailsFile, initialCasesJson);
      saveTags(env.homes.packdeck, initialTags);
    };

    for (const h of initial) {
      if (h.timeout === undefined) continue;
      const wantId = fx.expectedCurrentIdByTimeout[h.timeout];
      if (h.id !== wantId) {
        failures.push(`${fx.name} [initial]: timeout=${h.timeout} got ${h.id}, want ${wantId}`);
      }
    }

    const sequences: number[][] = [];
    for (let i = 0; i < initial.length; i += 1) {
      sequences.push([i]);
      for (let j = 0; j < initial.length; j += 1) if (j !== i) sequences.push([i, j]);
    }
    const beforeByTimeout = new Map(
      initial.filter((h) => h.timeout !== undefined).map((h) => [h.timeout!, { id: h.id, tagKey: h.tagKey!, groupIndex: h.groupIndex, hookIndex: h.hookIndex }]),
    );
    for (const seq of sequences) {
      reset();
      const seqLabel = seq.map((idx) => `${initial[idx].event}:${initial[idx].timeout ?? "sep"}`).join(" -> ");
      const switchedOff: string[] = [];
      for (const idx of seq) {
        const target = initial[idx];
        const targetKey = `${target.event}:${target.timeout ?? "sep"}`;
        const expectedRefusal = fx.expectedRefused[targetKey];
        const cfgBeforeSwitch = fs.readFileSync(cfg, "utf8");
        const stashBeforeSwitch = loadStashedHooks(env.homes.packdeck);
        const tagsBeforeSwitch = fs.readFileSync(tagsFile, "utf8");
        const guardrailsBeforeSwitch = fs.readFileSync(guardrailsFile, "utf8");
        try {
          env.engine.toggleHook(target.id, false);
          switchedOff.push(target.id);
          if (expectedRefusal) {
            failures.push(`${fx.name} [${seqLabel}]: ${targetKey} unexpectedly succeeded`);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!expectedRefusal) {
            failures.push(`${fx.name} [${seqLabel}]: ${targetKey} unexpectedly refused: ${message}`);
          } else if (!expectedRefusal.test(message)) {
            failures.push(`${fx.name} [${seqLabel}]: ${targetKey} refused with unexpected message: ${message}`);
          }
          if (fs.readFileSync(cfg, "utf8") !== cfgBeforeSwitch) {
            failures.push(`${fx.name} [${seqLabel}]: refused ${targetKey} modified config.toml`);
          }
          if (JSON.stringify(loadStashedHooks(env.homes.packdeck)) !== JSON.stringify(stashBeforeSwitch)) {
            failures.push(`${fx.name} [${seqLabel}]: refused ${targetKey} modified disabled-hooks.json`);
          }
          if (fs.readFileSync(tagsFile, "utf8") !== tagsBeforeSwitch) {
            failures.push(`${fx.name} [${seqLabel}]: refused ${targetKey} modified tags.json`);
          }
          if (fs.readFileSync(guardrailsFile, "utf8") !== guardrailsBeforeSwitch) {
            failures.push(`${fx.name} [${seqLabel}]: refused ${targetKey} modified hook-guardrails.json`);
          }
          continue;
        }
        const after = env.engine.hooks({ harness: "grok" });
        for (const [timeout, before] of beforeByTimeout) {
          const found = after.find((h) => h.timeout === timeout);
          if (!found) {
            failures.push(`${fx.name} [${seqLabel}]: timeout=${timeout} vanished`);
            continue;
          }
          if (found.id !== before.id || found.tagKey !== before.tagKey) {
            failures.push(`${fx.name} [${seqLabel}]: timeout=${timeout} shifted ${before.id}/${before.tagKey} -> ${found.id}/${found.tagKey}`);
          }
          const owned = env.engine.hookGuardrails(found.id).map((c) => c.name);
          if (owned.length !== 1 || owned[0] !== `case-${timeout}`) {
            failures.push(`${fx.name} [${seqLabel}]: timeout=${timeout} guardrails mismatch (got ${JSON.stringify(owned)})`);
          }
        }
        if (fx.displacedOldId) {
          const cfgBefore = fs.readFileSync(cfg, "utf8");
          try {
            const switched = env.engine.toggleHook(fx.displacedOldId, false);
            failures.push(`${fx.name} [${seqLabel}]: old ID ${fx.displacedOldId} switched timeout=${switched.hook.timeout}`);
          } catch {
            if (fs.readFileSync(cfg, "utf8") !== cfgBefore) {
              failures.push(`${fx.name} [${seqLabel}]: refused old ID ${fx.displacedOldId} modified config.toml`);
            }
          }
        }
      }
      if (switchedOff.length === 0) continue;
      // Switch back on in reverse order and confirm every hook keeps its ID, tag slot, and guardrail case.
      for (const id of switchedOff.reverse()) {
        try {
          env.engine.toggleHook(id, true);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          failures.push(`${fx.name} [${seqLabel}]: restoring ${id} failed: ${message}`);
        }
      }
      const restored = env.engine.hooks({ harness: "grok" });
      for (const [timeout, before] of beforeByTimeout) {
        const found = restored.find((h) => h.timeout === timeout);
        if (!found || found.id !== before.id || found.tagKey !== before.tagKey || found.stashed) {
          failures.push(`${fx.name} [${seqLabel}]: restore broke timeout=${timeout} (got ${JSON.stringify(found && [found.id, found.tagKey, found.stashed])})`);
          continue;
        }
        const owned = env.engine.hookGuardrails(found.id).map((c) => c.name);
        if (owned.length !== 1 || owned[0] !== `case-${timeout}`) {
          failures.push(`${fx.name} [${seqLabel}]: restore guardrail mismatch for timeout=${timeout} (got ${JSON.stringify(owned)})`);
        }
      }
      const tagsNow = loadTags(env.homes.packdeck);
      for (const [timeout, before] of beforeByTimeout) {
        if (!Array.isArray(tagsNow[before.tagKey]) || tagsNow[before.tagKey][0] !== `t-${timeout}`) {
          failures.push(`${fx.name} [${seqLabel}]: tag slot for timeout=${timeout} changed`);
        }
      }
    }
  }
  assert.deepEqual(failures, []);
});

test("saveHookGuardrail isolates shifted identical hooks, refuses duplicate current keys after a script edit, and enforces the 16-case limit", (t) => {
  const { homes, engine } = openEnv(t, "packdeck-toml parted-");
  const configFile = path.join(homes.grok, "config.toml");
  const scriptFile = path.join(homes.grok, "check.mjs");
  write(scriptFile, RECOVERY_SCRIPT);
  write(configFile, [
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
  ].join("\n"));

  engine.toggleHook(RECOVERY_ID_BASH_0, false);
  engine.saveHookGuardrail(RECOVERY_ID_BASH_0, { name: "stashed-only", expect: "allow" });
  engine.saveHookGuardrail(RECOVERY_ID_BASH_1, { name: "live-only", expect: "deny" });
  assert.deepEqual(engine.hookGuardrails(RECOVERY_ID_BASH_0).map((c) => c.name), ["stashed-only"]);
  assert.deepEqual(engine.hookGuardrails(RECOVERY_ID_BASH_1).map((c) => c.name), ["live-only"]);

  // Editing the shared script while a distinct declaration sharing the script hash is also stashed alongside one
  // identical copy creates a genuine duplicate current key, which saveHookGuardrail refuses for both copies without
  // modifying the store.
  const dup = openEnv(t, "packdeck-toml parted-");
  const dupConfig = path.join(dup.homes.grok, "config.toml");
  const dupScript = path.join(dup.homes.grok, "check.mjs");
  const dupGuardrails = path.join(dup.homes.packdeck, "hook-guardrails.json");
  const quotedRecoveryCmd = `"node" "./check.mjs"`;
  write(dupScript, RECOVERY_SCRIPT);
  write(dupConfig, [
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(quotedRecoveryCmd)}\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
  ].join("\n"));
  const [dupQuoted, dupCopy0] = dup.engine.hooks({ harness: "grok" });
  dup.engine.toggleHook(dupQuoted.id, false);
  dup.engine.toggleHook(dupCopy0.id, false);
  write(dupScript, RECOVERY_SCRIPT + "// edited while sibling stashed\n");
  const editedLive = dup.engine.hooks({ harness: "grok" }).find((h) => !h.stashed)!;
  assert.throws(() => dup.engine.saveHookGuardrail(dupCopy0.id, { name: "dup-a", expect: "allow" }), /More than one hook shares this declaration key/);
  assert.throws(() => dup.engine.saveHookGuardrail(editedLive.id, { name: "dup-b", expect: "allow" }), /More than one hook shares this declaration key/);
  assert.equal(fs.existsSync(dupGuardrails), false);

  // 16 legacy cases owned by the parted Bash hook still block a 17th case on that hook, while the distinct stashed
  // unfiltered hook has its own v2 key and enforces its own 16-case limit independently.
  const sub = openEnv(t, "packdeck-toml parted-");
  const subConfig = path.join(sub.homes.grok, "config.toml");
  const subGuardrails = path.join(sub.homes.packdeck, "hook-guardrails.json");
  write(path.join(sub.homes.grok, "check.mjs"), RECOVERY_SCRIPT);
  write(subConfig, `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`);
  sub.engine.toggleHook(RECOVERY_ID_EMPTY_0, false);
  write(subConfig, [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[ui]\ntheme = "dark"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
  ].join("\n"));
  const emptyKey = legacyGrokGuardrailKey(subConfig, "PreToolUse", "", RECOVERY_COMMAND, 0, 0);
  const sixteen = Array.from({ length: 16 }, (_, i) => ({
    id: `88888888-8888-4888-8888-${String(i).padStart(12, "0")}`,
    hookId: RECOVERY_ID_BASH_0,
    hookKey: emptyKey,
    name: `case-${i}`,
    expect: "allow",
    dialect: "grok",
    event: "PreToolUse",
    stdinJson: "{}",
  }));
  write(subGuardrails, JSON.stringify({ version: 1, cases: sixteen }, null, 2));
  assert.deepEqual(sub.engine.hookGuardrails(RECOVERY_ID_EMPTY_0), []);
  assert.throws(() => sub.engine.saveHookGuardrail(RECOVERY_ID_BASH_0, { name: "case-16", expect: "allow" }), /up to 16 guardrails/);
  for (let i = 0; i < 16; i += 1) {
    sub.engine.saveHookGuardrail(RECOVERY_ID_EMPTY_0, { name: `empty-${i}`, expect: "allow" });
  }
  assert.throws(() => sub.engine.saveHookGuardrail(RECOVERY_ID_EMPTY_0, { name: "empty-16", expect: "allow" }), /up to 16 guardrails/);
});

test("verifyHookGuardrails stops when a case is added under the current key during a recovered legacy preview", async (t) => {
  const { homes, engine } = openEnv(t, "packdeck-toml parted-");
  const configFile = path.join(homes.grok, "config.toml");
  const guardrailsFile = path.join(homes.packdeck, "hook-guardrails.json");
  const pendingFile = path.join(homes.grok, "pending.json");
  const countFile = path.join(homes.grok, "runs.txt");
  const scriptSource = [
    'import fs from "node:fs";',
    `fs.appendFileSync(${JSON.stringify(countFile)}, "run\\n");`,
    `if (fs.existsSync(${JSON.stringify(pendingFile)})) {`,
    `  fs.writeFileSync(${JSON.stringify(guardrailsFile)}, fs.readFileSync(${JSON.stringify(pendingFile)}, "utf8"));`,
    `  fs.rmSync(${JSON.stringify(pendingFile)});`,
    "}",
    "process.exit(0);\n",
  ].join("\n");
  write(path.join(homes.grok, "check.mjs"), scriptSource);
  write(configFile, [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[ui]\ntheme = "dark"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
  ].join("\n"));

  const [partedHook] = engine.hooks({ harness: "grok" });
  const legacyKey = legacyGrokGuardrailKey(configFile, "PreToolUse", "", RECOVERY_COMMAND, 0, 0);
  const currentKey = legacyGrokGuardrailKey(configFile, "PreToolUse", "Bash", RECOVERY_COMMAND, 0, 0);
  const initialCases = [
    { id: "55555555-5555-4555-8555-555555555555", hookId: RECOVERY_ID_EMPTY_0, hookKey: legacyKey, name: "first", expect: "allow", dialect: "grok", event: "PreToolUse", stdinJson: "{}" },
    { id: "66666666-6666-4666-8666-666666666666", hookId: RECOVERY_ID_EMPTY_0, hookKey: legacyKey, name: "second", expect: "allow", dialect: "grok", event: "PreToolUse", stdinJson: "{}" },
  ];
  write(guardrailsFile, JSON.stringify({ version: 1, cases: initialCases }, null, 2));
  write(pendingFile, JSON.stringify({
    version: 1,
    cases: [
      ...initialCases,
      { id: "77777777-7777-4777-8777-777777777777", hookId: partedHook.id, hookKey: currentKey, name: "added-under-current", expect: "allow", dialect: "grok", event: "PreToolUse", stdinJson: "{}" },
    ],
  }, null, 2));

  const realBin = path.join(homes.packdeck, "real-node");
  fs.mkdirSync(realBin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(realBin, process.platform === "win32" ? "node.exe" : "node"));
  const baseEnv = { PATH: realBin };
  const preview = previewHookGuardrails(homes, homes.packdeck, partedHook.id, baseEnv);
  await assert.rejects(
    () => verifyHookGuardrails(homes, homes.packdeck, partedHook.id, preview.previewHash, undefined, baseEnv),
    /changed since preview/,
  );
  assert.equal(fs.readFileSync(countFile, "utf8").trim().split("\n").length, 1);
});

test("assignSettingsTagKeys allocates distinct slots across identical parted copies, skips non-hook scans, and keeps env-redacted bindings", (t) => {
  const { homes, engine } = openEnv(t);
  const configFile = path.join(homes.grok, "config.toml");
  const count = 400;
  const parts = ['[[hooks.PreToolUse]]\nmatcher = "Bash"\n[ui]\ntheme = "dark"\n'];
  for (let i = 0; i < count; i += 1) {
    parts.push('[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo many"\n[hooks.PreToolUse.hooks.env]\nAPI_KEY = "secret"\n');
  }
  write(configFile, parts.join("\n"));

  const listed = engine.hooks({ harness: "grok" });
  assert.equal(listed.length, count);
  assert.equal(new Set(listed.map((h) => h.tagKey)).size, count);
  assert.equal(listed[0].env?.API_KEY, "[redacted: hook-config env]");

  // Use a separate parted env-redacted hook with a real pre-fix tag slot so both non-hook skipping and WeakMap forwarding fail when broken.
  const sub = openEnv(t, "packdeck-toml parted-");
  const subConfig = path.join(sub.homes.grok, "config.toml");
  write(path.join(sub.homes.grok, "check.mjs"), RECOVERY_SCRIPT);
  write(subConfig, [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[ui]\ntheme = "dark"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(RECOVERY_COMMAND)}\n`,
    '[hooks.PreToolUse.hooks.env]\nAPI_KEY = "secret"\n',
  ].join("\n"));
  const redacted = sub.engine.hooks({ harness: "grok" });
  assert.equal(redacted[0].env?.API_KEY, "[redacted: hook-config env]");

  saveTags(sub.homes.packdeck, { [recoveryTagEmpty(0)]: ["parted-env-tag"] });
  sub.engine.setTags("skill:notes", ["docs"]);
  assert.deepEqual(loadTags(sub.homes.packdeck)[recoveryTagEmpty(0)], ["parted-env-tag"]);
  assert.equal(loadTags(sub.homes.packdeck)[recoveryTagBash(0)], undefined);

  const bound = sub.panel["packdeck.snapshot"]().tags;
  assert.deepEqual(bound[recoveryTagBash(0)], ["parted-env-tag"]);
  assert.equal(bound[recoveryTagEmpty(0)], undefined);
});
