// Intent: a hook in Grok Build's or Codex's config.toml keeps its group's matcher and place when another table
// stands between the group and the hook, and Codex inline config.toml hooks appear read-only alongside hooks.json
// without switches, automatic deduplication, or exposing unrelated settings.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { canonicalHookIdentity } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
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

function openEnv(t: TestContext) {
  const root = scratchFolder(t, "packdeck-toml-parted-");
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

test("Codex config.toml read-only hooks count as loaded in Loadout and profile capture while ignored Antigravity events and unreadable Grok disabled-hooks stay excluded", (t) => {
  const { homes, engine } = openEnv(t);
  write(
    path.join(homes.codex, "config.toml"),
    '[[hooks.PreToolUse]]\nmatcher = "Read"\n\n[ui]\ntheme = "dark"\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "npm run docs"\n',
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
  const loadoutHook = codexAgent.entries.find((entry) => entry.kind === "hook" && entry.sourceLabel === "codex/config.toml");
  assert.ok(loadoutHook, "Codex config.toml hook listed in loadout");
  assert.equal(loadoutHook.resolution, "active");
  assert.equal(loadoutHook.matcher, "Read");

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

test("readHook omits scriptContent when a Codex config.toml hook points to config.toml itself or a symlink to it", (t) => {
  const { homes, engine } = openEnv(t);
  const configFile = path.join(homes.codex, "config.toml");
  const secretLine = 'API_KEY = "do-not-expose"';
  const lines = [
    `[mcp_servers.secret.env]\n${secretLine}\n`,
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "node ./config.toml"\n',
  ];
  if (process.platform !== "win32") {
    const linkFile = path.join(homes.codex, "alias.mjs");
    fs.mkdirSync(homes.codex, { recursive: true });
    fs.writeFileSync(configFile, "");
    fs.symlinkSync(configFile, linkFile);
    lines.push('[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "node ./alias.mjs"\n');
  }
  write(configFile, lines.join("\n"));

  const tomlHooks = engine.hooks({ harness: "codex" }).filter((h) => h.relativePath === "config.toml");
  assert.equal(tomlHooks.length, process.platform !== "win32" ? 2 : 1);
  for (const hook of tomlHooks) {
    const read = engine.readHook(hook.id);
    assert.equal(read.scriptPath, undefined);
    assert.equal(read.scriptContent, undefined);
    assert.doesNotMatch(read.content, /do-not-expose/);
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

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function legacyGrokTagKey(relPath: string, rawEvent: string, matcher: string, command: string, index: number): string {
  const base = sha256(JSON.stringify(["grok", relPath, undefined, rawEvent, matcher, undefined, "command", command, null, undefined]));
  return `hook:settings:${base}:${index}`;
}

function legacyGrokGuardrailKey(sourceFile: string, rawEvent: string, matcher: string, command: string, groupIndex: number, hookIndex: number): string {
  const grokName = `config.toml:${rawEvent}[${groupIndex}].hooks[${hookIndex}]`;
  return sha256(JSON.stringify([
    "grok", sourceFile, undefined, undefined, rawEvent, matcher, groupIndex, hookIndex, grokName, "command", command, command.split(" "),
  ]));
}

test("restoring a parted Grok matcher reserves displaced IDs, keeps unchanged hook IDs and tag slots, and refuses displaced switches", (t) => {
  const { homes, engine } = openEnv(t);
  const configFile = path.join(homes.grok, "config.toml");
  const scriptFile = path.join(homes.grok, "check.mjs");
  write(scriptFile, "process.exit(0);\n");
  const command = `node ${scriptFile}`;
  const scriptBytes = fs.readFileSync(scriptFile);
  const shortHash = (matcher: string) =>
    canonicalHookIdentity("PreToolUse", matcher, "command", command, null, scriptBytes, "").sha256.slice(0, 8);
  const idEmpty0 = `grok:config.toml:PreToolUse:${shortHash("")}`;
  const idEmpty1 = `${idEmpty0}:1`;
  const idEmpty2 = `${idEmpty0}:2`;
  const idBash0 = `grok:config.toml:PreToolUse:${shortHash("Bash")}`;
  const idBash1 = `${idBash0}:1`;
  const tagEmpty0 = legacyGrokTagKey("config.toml", "PreToolUse", "", command, 0);
  const tagEmpty1 = legacyGrokTagKey("config.toml", "PreToolUse", "", command, 1);
  const tagBash0 = legacyGrokTagKey("config.toml", "PreToolUse", "Bash", command, 0);
  const tagBash1 = legacyGrokTagKey("config.toml", "PreToolUse", "Bash", command, 1);

  // Case 1: parted Bash before contiguous empty matcher.
  const partedBeforeEmpty = [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
    '[ui]\ntheme = "dark"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\n`,
    `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\n`,
  ].join("\n");
  write(configFile, partedBeforeEmpty);

  const hooks1 = engine.hooks({ harness: "grok" });
  assert.deepEqual(hooks1.map((h) => [h.matcher, h.id, h.tagKey]), [
    ["Bash", idBash0, tagBash0],
    ["", idEmpty1, tagEmpty1],
  ]);
  assert.equal(hooks1.some((h) => h.id === idEmpty0), false);

  // Displaced ID is refused by single switch, multi switch, batch toggle, and read without editing config.toml.
  assert.throws(() => engine.toggleHook(idEmpty0, false), new RegExp(`changed ID to ${idBash0}`));
  assert.throws(() => engine.switchNamedHooks([idEmpty0, idEmpty1], false), new RegExp(`changed ID to ${idBash0}`));
  assert.throws(() => engine.toggleHooksMany([{ id: idEmpty0, enabled: false }, { id: idEmpty1, enabled: false }]), new RegExp(`changed ID to ${idBash0}`));
  assert.throws(() => engine.readHook(idEmpty0), new RegExp(`changed ID to ${idBash0}`));
  assert.equal(fs.readFileSync(configFile, "utf8"), partedBeforeEmpty);
  assert.deepEqual(loadStashedHooks(homes.packdeck), []);

  // Contiguous hook keeps its original ID and still switches off and back on byte-for-byte.
  engine.toggleHook(idEmpty1, false);
  assert.equal(engine.hooks({ harness: "grok" }).find((h) => h.id === idEmpty1)?.stashed, true);
  engine.toggleHook(idEmpty1, true);
  assert.equal(fs.readFileSync(configFile, "utf8"), partedBeforeEmpty);

  // Case 2: contiguous empty, parted Bash, contiguous empty — unchanged hooks keep slots 0 and 2 while slot 1 stays reserved.
  write(configFile, [
    `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\n`,
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[ui]\ntheme = "dark"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\n`,
    `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\n`,
  ].join("\n"));
  assert.deepEqual(engine.hooks({ harness: "grok" }).map((h) => [h.matcher, h.id, h.tagKey]), [
    ["", idEmpty0, tagEmpty0],
    ["Bash", idBash0, tagBash0],
    ["", idEmpty2, legacyGrokTagKey("config.toml", "PreToolUse", "", command, 2)],
  ]);

  // Case 3: parted Bash before contiguous Bash — contiguous Bash keeps idBash0 and tagBash0.
  write(configFile, [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[ui]\ntheme = "dark"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\n`,
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\n`,
  ].join("\n"));
  assert.deepEqual(engine.hooks({ harness: "grok" }).map((h) => [h.matcher, h.id, h.tagKey]), [
    ["Bash", idBash1, tagBash1],
    ["Bash", idBash0, tagBash0],
  ]);
  assert.throws(() => engine.toggleHook(idEmpty0, false), new RegExp(`changed ID to ${idBash1}`));
});

test("legacy Grok tags and guardrails recover unambiguously for parted hooks without moving onto unchanged siblings", (t) => {
  const { homes, engine } = openEnv(t);
  const configFile = path.join(homes.grok, "config.toml");
  const scriptFile = path.join(homes.grok, "check.mjs");
  write(scriptFile, "process.exit(0);\n");
  const command = `node ${scriptFile}`;
  const scriptBytes = fs.readFileSync(scriptFile);
  const shortHash = (matcher: string) =>
    canonicalHookIdentity("PreToolUse", matcher, "command", command, null, scriptBytes, "").sha256.slice(0, 8);
  const idEmpty0 = `grok:config.toml:PreToolUse:${shortHash("")}`;
  const idEmpty1 = `${idEmpty0}:1`;
  const idBash0 = `grok:config.toml:PreToolUse:${shortHash("Bash")}`;
  const tagEmpty0 = legacyGrokTagKey("config.toml", "PreToolUse", "", command, 0);
  const tagEmpty1 = legacyGrokTagKey("config.toml", "PreToolUse", "", command, 1);
  const tagEmpty5 = legacyGrokTagKey("config.toml", "PreToolUse", "", command, 5);
  const tagBash0 = legacyGrokTagKey("config.toml", "PreToolUse", "Bash", command, 0);

  write(configFile, [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n',
    '[ui]\ntheme = "dark"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\n`,
    `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\n`,
  ].join("\n"));

  saveTags(homes.packdeck, {
    [`hook:${idEmpty0}`]: ["via-id"],
    [tagEmpty0]: ["bash-parted"],
    [tagEmpty1]: ["unfiltered"],
    [tagEmpty5]: ["unmatched"],
  });
  const bound = engine.bindSettingsHookTags(engine.hooks({ harness: "grok" }), loadTags(homes.packdeck));
  assert.deepEqual(bound[tagBash0]?.sort(), ["bash-parted", "via-id"]);
  assert.deepEqual(bound[tagEmpty1], ["unfiltered"]);
  assert.deepEqual(bound[tagEmpty5], ["unmatched"]);
  assert.equal(bound[`hook:${idEmpty0}`], undefined);
  assert.equal(bound[tagEmpty0], undefined);

  // Clearing the recovered tag stays cleared (no resurrection from old keys).
  const cleared = engine.setTags(tagBash0, []).allTags;
  assert.equal(cleared[tagBash0], undefined);
  assert.equal(cleared[tagEmpty0], undefined);

  // setTags through either displaced key routes to the recovered hook's tagKey.
  assert.equal(engine.setTags(tagEmpty0, ["retagged"]).key, tagBash0);
  assert.equal(engine.setTags(`hook:${idEmpty0}`, ["from-old-id"]).key, tagBash0);

  // Guardrails saved under pre-fix matcher "" keys recover uniquely for each hook.
  const caseAId = "11111111-1111-4111-8111-111111111111";
  const caseBId = "22222222-2222-4222-8222-222222222222";
  const caseA = {
    id: caseAId,
    hookId: idEmpty0,
    hookKey: legacyGrokGuardrailKey(configFile, "PreToolUse", "", command, 0, 0),
    name: "blocks-rm",
    expect: "deny",
    dialect: "grok",
    event: "PreToolUse",
    stdinJson: "{}",
  };
  const caseB = {
    id: caseBId,
    hookId: idEmpty1,
    hookKey: legacyGrokGuardrailKey(configFile, "PreToolUse", "", command, 1, 0),
    name: "allows-ls",
    expect: "allow",
    dialect: "grok",
    event: "PreToolUse",
    stdinJson: "{}",
  };
  write(path.join(homes.packdeck, "hook-guardrails.json"), JSON.stringify({ version: 1, cases: [caseA, caseB] }, null, 2));

  assert.deepEqual(engine.hookGuardrails(idBash0).map((c) => c.id), [caseAId]);
  assert.deepEqual(engine.hookGuardrails(idEmpty1).map((c) => c.id), [caseBId]);
  assert.deepEqual(engine.hookGuardrails(idEmpty0).map((c) => c.id), [caseAId]);
  assert.equal(engine.previewHookGuardrails(idBash0).cases[0].fixture.id, caseAId);
  assert.throws(() => engine.saveHookGuardrail(idBash0, { name: "blocks-rm", expect: "deny" }), /already exists/);
  engine.removeHookGuardrail(idBash0, caseAId);
  assert.deepEqual(engine.hookGuardrails(idBash0), []);
  assert.deepEqual(engine.hookGuardrails(idEmpty1).map((c) => c.id), [caseBId]);
  // Once case-a is removed, the displaced ID no longer has an unambiguous match and refuses instead of reading case-b.
  assert.throws(() => engine.hookGuardrails(idEmpty0), new RegExp(`changed ID`));
});

test("legacy Grok ID and tag recovery stay clear of a colliding stashed hook", (t) => {
  const { homes, engine } = openEnv(t);
  const configFile = path.join(homes.grok, "config.toml");
  const scriptFile = path.join(homes.grok, "check.mjs");
  write(scriptFile, "process.exit(0);\n");
  const command = `node ${scriptFile}`;
  const scriptBytes = fs.readFileSync(scriptFile);
  const shortHash = (matcher: string) =>
    canonicalHookIdentity("PreToolUse", matcher, "command", command, null, scriptBytes, "").sha256.slice(0, 8);
  const idEmpty0 = `grok:config.toml:PreToolUse:${shortHash("")}`;
  const idBash0 = `grok:config.toml:PreToolUse:${shortHash("Bash")}`;
  const tagEmpty0 = legacyGrokTagKey("config.toml", "PreToolUse", "", command, 0);
  const tagEmpty1 = legacyGrokTagKey("config.toml", "PreToolUse", "", command, 1);
  const tagBash0 = legacyGrokTagKey("config.toml", "PreToolUse", "Bash", command, 0);

  // Stash an existing contiguous hook with idEmpty0 first, then add a parted Bash hook running the same command.
  write(configFile, `[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\n`);
  engine.toggleHook(idEmpty0, false);
  write(configFile, [
    '[[hooks.PreToolUse]]\nmatcher = "Bash"\n[ui]\ntheme = "dark"\n',
    `[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\n`,
  ].join("\n"));

  const hooks = engine.hooks({ harness: "grok" });
  const stashed = hooks.find((h) => h.stashed)!;
  const parted = hooks.find((h) => !h.stashed)!;
  assert.equal(stashed.id, idEmpty0);
  assert.equal(stashed.tagKey, tagEmpty0);
  assert.equal(parted.id, idBash0);
  assert.equal(parted.tagKey, tagBash0);

  saveTags(homes.packdeck, {
    [tagEmpty0]: ["stashed-tag"],
    [tagEmpty1]: ["parted-tag"],
  });
  const bound = engine.bindSettingsHookTags(hooks, loadTags(homes.packdeck));
  assert.deepEqual(bound[tagEmpty0], ["stashed-tag"]);
  assert.deepEqual(bound[tagBash0], ["parted-tag"]);
  assert.equal(bound[tagEmpty1], undefined);
});
