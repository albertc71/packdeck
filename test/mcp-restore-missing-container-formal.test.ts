// Intent: a tool server switched off in a JSON settings file goes back into it with
// `packdeck mcp on` or Restore when the file no longer has an `mcpServers` key, keeping every other
// setting and comment intact, while refusing without modifying the file or dropping the stash when
// `mcpServers` is a non-object, the file is not an editable JSON/JSONC object, or the record fails checks.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { parseJsonOrJsonc } from "../src/hooks.ts";
import { loadStashedMcp } from "../src/mcp.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import type { Homes } from "../src/types.ts";
import { commandHome } from "./command-home.ts";
import { scratchFolder } from "./scratch-folder.ts";

interface JsonStashSource {
  idPrefix: string;
  harness: string;
  strictJsonOnly?: boolean;
  fileOf: (root: string, homes: Homes) => string;
}

// Every JSON settings file whose installed MCP servers Packdeck switches off by stashing.
// Claude Code's settings.json is strict JSON (other Packdeck readers parse it with JSON.parse).
const JSON_STASH_SOURCES: JsonStashSource[] = [
  { idPrefix: "claude-json", harness: "claude", fileOf: (root) => path.join(root, ".claude.json") },
  { idPrefix: "claude-settings", harness: "claude", strictJsonOnly: true, fileOf: (_r, h) => path.join(h.claude, "settings.json") },
  { idPrefix: "cursor", harness: "cursor", fileOf: (_r, h) => path.join(h.cursor!, "mcp.json") },
  { idPrefix: "gemini", harness: "antigravity", fileOf: (_r, h) => path.join(h.gemini, "mcp_config.json") },
  { idPrefix: "gemini-cli", harness: "gemini-cli", fileOf: (_r, h) => path.join(h.geminiCli!, "settings.json") },
  { idPrefix: "copilot", harness: "copilot", fileOf: (_r, h) => path.join(h.copilot!, "mcp-config.json") },
  { idPrefix: "copilot-mcp", harness: "copilot", fileOf: (_r, h) => path.join(h.copilot!, "mcp.json") },
  { idPrefix: "pi", harness: "pi", fileOf: (_r, h) => path.join(h.pi!, "mcp.json") },
  { idPrefix: "pi-settings", harness: "pi", fileOf: (_r, h) => path.join(h.pi!, "settings.json") },
];

const DOCS_ENTRY = {
  command: "docs-mcp-server",
  args: ["--stdio"],
  env: { DOCS_TOKEN: "SECRET_DOCS_TOKEN_TEST" },
};

const SEARCH_ENTRY = {
  type: "http",
  url: "https://mcp.example.test/search",
  headers: { Authorization: "Bearer SECRET_SEARCH_TOKEN_TEST" },
};

interface DriftedShape {
  label: string;
  text: string;
  strictJson: boolean;
  expectedOther: Record<string, unknown>;
  expectedText?: string;
}

const DOCS_MAP_JSON = JSON.stringify({ docs: DOCS_ENTRY });

const DRIFTED_SHAPES: DriftedShape[] = [
  { label: "empty object without newline", text: "{}", strictJson: true, expectedOther: {} },
  { label: "empty object with LF", text: "{}\n", strictJson: true, expectedOther: {} },
  { label: "empty object with CRLF", text: "{}\r\n", strictJson: true, expectedOther: {} },
  { label: "multiline empty object", text: "{\n}\n", strictJson: true, expectedOther: {} },
  { label: "compact object with another key", text: '{"theme":"dark"}', strictJson: true, expectedOther: { theme: "dark" } },
  {
    label: "pretty LF object with nested settings",
    text: '{\n  "theme": "dark",\n  "permissions": {\n    "allow": ["Read"]\n  }\n}\n',
    strictJson: true,
    expectedOther: { theme: "dark", permissions: { allow: ["Read"] } },
  },
  {
    label: "pretty CRLF object",
    text: '{\r\n  "theme": "dark"\r\n}\r\n',
    strictJson: true,
    expectedOther: { theme: "dark" },
  },
  {
    label: "nested projects.*.mcpServers without top-level mcpServers",
    text: '{\n  "projects": {\n    "/repo/app": {\n      "mcpServers": {\n        "localOnly": { "command": "local-mcp" }\n      }\n    }\n  }\n}\n',
    strictJson: true,
    expectedOther: { projects: { "/repo/app": { mcpServers: { localOnly: { command: "local-mcp" } } } } },
  },
  {
    label: "JSONC empty object with comment",
    text: "{\n  // keep this comment\n}\n",
    strictJson: false,
    expectedOther: {},
    expectedText: `{\n  // keep this comment\n"mcpServers": ${DOCS_MAP_JSON}\n}\n`,
  },
  {
    label: "JSONC empty object with block comment",
    text: "{/* keep block */}",
    strictJson: false,
    expectedOther: {},
    expectedText: `{/* keep block */ "mcpServers": ${DOCS_MAP_JSON}\n}`,
  },
  {
    label: "JSONC with leading and trailing comments",
    text: "// lead comment\n{}\n// tail comment\n",
    strictJson: false,
    expectedOther: {},
    expectedText: `// lead comment\n{ "mcpServers": ${DOCS_MAP_JSON} }\n// tail comment\n`,
  },
  {
    label: "JSONC with trailing comma and end-of-line comment",
    text: '{\n  "theme": "dark", // keep this comment\n}\n',
    strictJson: false,
    expectedOther: { theme: "dark" },
    expectedText: `{\n  "theme": "dark", // keep this comment\n  "mcpServers": ${DOCS_MAP_JSON}\n}\n`,
  },
  {
    label: "JSONC without trailing comma and with end-of-line comment",
    text: '{\n  "theme": "dark" // keep this comment\n}\n',
    strictJson: false,
    expectedOther: { theme: "dark" },
    expectedText: `{\n  "theme": "dark", // keep this comment\n  "mcpServers": ${DOCS_MAP_JSON}\n}\n`,
  },
  {
    label: "JSONC without trailing comma and with block comment",
    text: '{\n  "theme": "dark" /* keep note */\n}\n',
    strictJson: false,
    expectedOther: { theme: "dark" },
    expectedText: `{\n  "theme": "dark", /* keep note */\n  "mcpServers": ${DOCS_MAP_JSON}\n}\n`,
  },
];

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function makeEngine(t: TestContext) {
  const root = fs.realpathSync.native(scratchFolder(t, "packdeck-mcp-missing-"));
  const homes = defaultHomes(root);
  for (const dir of [homes.packdeck, homes.claude, homes.codex, homes.gemini, homes.geminiCli!, homes.grok, homes.cursor!, homes.copilot!, homes.pi!, homes.opencode!]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [...new Set([...entityAllowRoots(homes), ...homes.skillRoots.map((r) => r.path)])],
    registerWithCli: false,
  });
  return { root, homes, engine };
}

test("bounded check: all 9 JSON stash files x drifted shapes x 3 restore paths put back the exact entry", (t) => {
  const { root, homes, engine } = makeEngine(t);
  const paths = ["toggleMcpServer", "toggleMcpServersMany", "restore"] as const;
  let checked = 0;

  for (const source of JSON_STASH_SOURCES) {
    const file = source.fileOf(root, homes);
    const id = `${source.idPrefix}:mcp:docs`;
    const initial = `${JSON.stringify({ theme: "initial", mcpServers: { docs: DOCS_ENTRY } }, null, 2)}\n`;
    const shapes = source.strictJsonOnly ? DRIFTED_SHAPES.filter((s) => s.strictJson) : DRIFTED_SHAPES;

    for (const shape of shapes) {
      for (const mode of paths) {
        const label = `${source.idPrefix} / ${shape.label} / ${mode}`;
        writeFile(file, initial);
        assert.equal(engine.toggleMcpServer(id, false).changed, true, `${label}: switch off`);
        assert.equal(loadStashedMcp(homes.packdeck).length, 1, `${label}: stashed`);

        writeFile(file, shape.text);

        if (mode === "toggleMcpServer") {
          const res = engine.toggleMcpServer(id, true);
          assert.equal(res.changed, true, label);
          assert.equal(res.mcp.enabled, true, label);
          assert.equal(res.mcp.stashed, undefined, label);
        } else if (mode === "toggleMcpServersMany") {
          const res = engine.toggleMcpServersMany([{ id, enabled: true }]);
          assert.deepEqual(res.errors, [], label);
          assert.equal(res.results.length, 1, label);
          assert.equal(res.results[0].changed, true, label);
          assert.equal(res.results[0].mcp.enabled, true, label);
        } else {
          const notices = engine.restore(false);
          assert.deepEqual(notices, [], label);
        }

        const after = fs.readFileSync(file, "utf8");
        const parsed = shape.strictJson ? JSON.parse(after) : parseJsonOrJsonc(after)?.value;
        assert.deepEqual(parsed, { ...shape.expectedOther, mcpServers: { docs: DOCS_ENTRY } }, label);
        if (shape.expectedText !== undefined) {
          assert.equal(after, shape.expectedText, `${label}: exact text`);
        }
        assert.deepEqual(loadStashedMcp(homes.packdeck), [], `${label}: stash cleared`);
        const listed = engine.mcpServers().find((s) => s.id === id);
        assert.ok(listed && listed.enabled && !listed.stashed, `${label}: listed as on`);
        fs.rmSync(file, { force: true });
        checked += 1;
      }
    }
  }
  assert.equal(checked, 360);
});

test("restoring beside another server inside mcpServers keeps end-of-line comments on the earlier server's line", (t) => {
  const { homes, engine } = makeEngine(t);
  const cursorFile = path.join(homes.cursor!, "mcp.json");
  const id = "cursor:mcp:docs";
  const initial = `${JSON.stringify({ mcpServers: { keep: { command: "true" }, docs: DOCS_ENTRY } }, null, 2)}\n`;
  const docsJson = JSON.stringify(DOCS_ENTRY);

  for (const [label, drifted, expected] of [
    [
      "trailing comma with // comment",
      '{\n  "mcpServers": {\n    "keep": { "command": "true" }, // keep note\n  }\n}\n',
      `{\n  "mcpServers": {\n    "keep": { "command": "true" }, // keep note\n  "docs": ${docsJson}\n  }\n}\n`,
    ],
    [
      "no trailing comma with // comment",
      '{\n  "mcpServers": {\n    "keep": { "command": "true" } // keep note\n  }\n}\n',
      `{\n  "mcpServers": {\n    "keep": { "command": "true" }, // keep note\n  "docs": ${docsJson}\n  }\n}\n`,
    ],
    [
      "CRLF without trailing comma and with // comment",
      '{\r\n  "mcpServers": {\r\n    "keep": { "command": "true" } // keep note\r\n  }\r\n}\r\n',
      `{\r\n  "mcpServers": {\r\n    "keep": { "command": "true" }, // keep note\r\n  "docs": ${docsJson}\r\n  }\r\n}\r\n`,
    ],
  ] as const) {
    writeFile(cursorFile, initial);
    assert.equal(engine.toggleMcpServer(id, false).changed, true, label);
    writeFile(cursorFile, drifted);
    assert.equal(engine.toggleMcpServer(id, true).changed, true, label);
    assert.equal(fs.readFileSync(cursorFile, "utf8"), expected, label);
  }
});

test("switching a server off after a line ending in a // comment leaves no trailing comma", (t) => {
  const { homes, engine } = makeEngine(t);
  const geminiCli = path.join(homes.geminiCli!, "settings.json");
  const docsId = "gemini-cli:mcp:docs";
  const searchId = "gemini-cli:mcp:search";
  const docsJson = JSON.stringify(DOCS_ENTRY);
  // Strip // comments only (not trailing commas), matching strict JSON readers such as Gemini CLI.
  const parseWithoutLineComments = (raw: string) => JSON.parse(raw.replace(/\/\/[^\r\n]*/g, ""));

  // Sequence without hand edits: docs off, search off, docs on (drifted insert after // comment), docs off again.
  for (const [label, nl] of [["LF", "\n"], ["CRLF", "\r\n"]] as const) {
    const start =
      `{${nl}  "mcpServers": {${nl}` +
      `    "docs": ${docsJson},${nl}` +
      `    "search": ${JSON.stringify(SEARCH_ENTRY)},${nl}` +
      `    "keep": { "command": "true" } // keep note${nl}` +
      `  }${nl}}${nl}`;
    const onlyKeep =
      `{${nl}  "mcpServers": {${nl}` +
      `    "keep": { "command": "true" } // keep note${nl}` +
      `  }${nl}}${nl}`;
    const keepAndDocs =
      `{${nl}  "mcpServers": {${nl}` +
      `    "keep": { "command": "true" }, // keep note${nl}` +
      `  "docs": ${docsJson}${nl}` +
      `  }${nl}}${nl}`;

    writeFile(geminiCli, start);
    assert.equal(engine.toggleMcpServer(docsId, false).changed, true, `${label}: docs off`);
    assert.equal(engine.toggleMcpServer(searchId, false).changed, true, `${label}: search off`);
    assert.equal(fs.readFileSync(geminiCli, "utf8"), onlyKeep, `${label}: only keep remains`);
    assert.equal(engine.toggleMcpServer(docsId, true).changed, true, `${label}: docs on`);
    assert.equal(fs.readFileSync(geminiCli, "utf8"), keepAndDocs, `${label}: docs inserted after comment`);
    assert.equal(engine.toggleMcpServer(docsId, false).changed, true, `${label}: docs off again`);
    const afterOffAgain = fs.readFileSync(geminiCli, "utf8");
    assert.equal(afterOffAgain, onlyKeep, `${label}: no trailing comma left after docs off again`);
    assert.deepEqual(parseWithoutLineComments(afterOffAgain), { mcpServers: { keep: { command: "true" } } }, `${label}: strict JSON after comment strip`);
    // Switching docs on again puts back the exact pre-toggle bytes.
    assert.equal(engine.toggleMcpServer(docsId, true).changed, true, `${label}: docs on second time`);
    assert.equal(fs.readFileSync(geminiCli, "utf8"), keepAndDocs, `${label}: exact bytes on second docs on`);
    assert.deepEqual(engine.restore(false), [], `${label}: restore search`);
    fs.rmSync(geminiCli, { force: true });
  }

  // Hand-written file where the preceding server ends with a comma and a // comment on the same line.
  const handWritten =
    `{\n  "mcpServers": {\n` +
    `    "keep": { "command": "true" }, // keep note\n` +
    `    "docs": ${docsJson}\n` +
    `  }\n}\n`;
  const handAfterOff =
    `{\n  "mcpServers": {\n` +
    `    "keep": { "command": "true" } // keep note\n` +
    `  }\n}\n`;
  writeFile(geminiCli, handWritten);
  assert.equal(engine.toggleMcpServer(docsId, false).changed, true, "hand-written off");
  assert.equal(fs.readFileSync(geminiCli, "utf8"), handAfterOff, "hand-written off leaves no trailing comma");
  assert.deepEqual(parseWithoutLineComments(fs.readFileSync(geminiCli, "utf8")), { mcpServers: { keep: { command: "true" } } });
  assert.equal(engine.toggleMcpServer(docsId, true).changed, true, "hand-written on");
  assert.equal(fs.readFileSync(geminiCli, "utf8"), handWritten, "hand-written on puts back exact bytes");

  // OpenCode drifted enabled-flag removal after a property line ending in a // comment.
  const ocFile = path.join(homes.opencode!, "opencode.jsonc");
  const ocId = "opencode-jsonc:mcp:oc1";
  const ocStart =
    `{\n  "theme": "a",\n  "mcp": {\n` +
    `    "oc1": {\n` +
    `      "type": "local",\n` +
    `      "command": ["echo", "oc1"] // run local\n` +
    `    }\n` +
    `  }\n}\n`;
  writeFile(ocFile, ocStart);
  assert.equal(engine.toggleMcpServer(ocId, false).changed, true, "opencode off");
  const ocDrifted = fs.readFileSync(ocFile, "utf8").replace('"theme": "a"', '"theme": "b"');
  writeFile(ocFile, ocDrifted);
  assert.equal(engine.toggleMcpServer(ocId, true).changed, true, "opencode drifted on");
  const ocExpected =
    `{\n  "theme": "b",\n  "mcp": {\n` +
    `    "oc1": {\n` +
    `      "type": "local",\n` +
    `      "command": ["echo", "oc1"] // run local\n` +
    `    }\n` +
    `  }\n}\n`;
  assert.equal(fs.readFileSync(ocFile, "utf8"), ocExpected, "opencode drifted on leaves no trailing comma");
  assert.deepEqual(parseWithoutLineComments(fs.readFileSync(ocFile, "utf8")), {
    theme: "b",
    mcp: { oc1: { type: "local", command: ["echo", "oc1"] } },
  });
});

test("switching a server off below a // comment keeps trailing text on its own line", (t) => {
  const { homes, engine } = makeEngine(t);
  const cursorFile = path.join(homes.cursor!, "mcp.json");
  const docsId = "cursor:mcp:docs";
  const docsJson = JSON.stringify(DOCS_ENTRY);

  const cases: Array<[string, string, string, Record<string, unknown>]> = [
    [
      "second server with closing brace on same line",
      `{\n  "mcpServers": {\n    "keep": { "command": "true" },\n    // docs server\n    "docs": ${docsJson} }\n}\n`,
      `{\n  "mcpServers": {\n    "keep": { "command": "true" }\n    // docs server\n     }\n}\n`,
      { mcpServers: { keep: { command: "true" } } },
    ],
    [
      "second server with trailing // note on same line",
      `{\n  "mcpServers": {\n    "keep": { "command": "true" },\n    // docs server\n    "docs": ${docsJson} // docs note\n  }\n}\n`,
      `{\n  "mcpServers": {\n    "keep": { "command": "true" }\n    // docs server\n     // docs note\n  }\n}\n`,
      { mcpServers: { keep: { command: "true" } } },
    ],
    [
      "two servers sharing a line below a // comment",
      `{\n  "mcpServers": {\n    // servers\n    "docs": ${docsJson}, "keep": { "command": "true" }\n  }\n}\n`,
      `{\n  "mcpServers": {\n    // servers\n     "keep": { "command": "true" }\n  }\n}\n`,
      { mcpServers: { keep: { command: "true" } } },
    ],
    [
      "only server below a // comment with closing brace on same line",
      `{\n  "mcpServers": {\n    // docs server\n    "docs": ${docsJson} }\n}\n`,
      `{\n  "mcpServers": {\n    // docs server\n     }\n}\n`,
      { mcpServers: {} },
    ],
  ];

  for (const [label, start, expectedOff, expectedParsed] of cases) {
    writeFile(cursorFile, start);
    assert.equal(engine.toggleMcpServer(docsId, false).changed, true, `${label}: off`);
    const afterOff = fs.readFileSync(cursorFile, "utf8");
    assert.equal(afterOff, expectedOff, `${label}: exact text after off`);
    assert.deepEqual(JSON.parse(afterOff.replace(/\/\/[^\r\n]*/g, "")), expectedParsed, `${label}: parsed after off`);
    assert.equal(engine.toggleMcpServer(docsId, true).changed, true, `${label}: on`);
    assert.equal(fs.readFileSync(cursorFile, "utf8"), start, `${label}: exact bytes back after on`);
  }
});

test("two stashed servers in one JSON file return together when mcpServers is absent, and toggle off/on cleanly afterward", (t) => {
  const { root, homes, engine } = makeEngine(t);
  const file = path.join(root, ".claude.json");
  const oauthSecret = "OAUTH_SECRET_KEEP_TEST";
  const initial = `${JSON.stringify({
    oauthAccount: { email: "dev@example.test", accessToken: oauthSecret },
    mcpServers: { docs: DOCS_ENTRY, search: SEARCH_ENTRY },
  }, null, 2)}\n`;
  const dropped = `${JSON.stringify({
    oauthAccount: { email: "dev@example.test", accessToken: oauthSecret },
  }, null, 2)}\n`;
  const docsId = "claude-json:mcp:docs";
  const searchId = "claude-json:mcp:search";

  const modes: Array<[string, () => void]> = [
    ["one-by-one docs then search", () => {
      assert.equal(engine.toggleMcpServer(docsId, true).changed, true);
      assert.equal(engine.toggleMcpServer(searchId, true).changed, true);
    }],
    ["one-by-one search then docs", () => {
      assert.equal(engine.toggleMcpServer(searchId, true).changed, true);
      assert.equal(engine.toggleMcpServer(docsId, true).changed, true);
    }],
    ["many docs then search", () => {
      const res = engine.toggleMcpServersMany([{ id: docsId, enabled: true }, { id: searchId, enabled: true }]);
      assert.deepEqual(res.errors, []);
      assert.equal(res.results.every((r) => r.changed), true);
    }],
    ["many search then docs", () => {
      const res = engine.toggleMcpServersMany([{ id: searchId, enabled: true }, { id: docsId, enabled: true }]);
      assert.deepEqual(res.errors, []);
      assert.equal(res.results.every((r) => r.changed), true);
    }],
    ["restore", () => {
      assert.deepEqual(engine.restore(false), []);
    }],
  ];

  for (const [label, runRestore] of modes) {
    for (const [shapeName, droppedText, expectedOther] of [
      ["pretty with oauthAccount", dropped, { oauthAccount: { email: "dev@example.test", accessToken: oauthSecret } }],
      ["compact empty object", "{}", {}],
    ] as const) {
      const tag = `${label} (${shapeName})`;
      writeFile(file, initial);
      assert.equal(engine.toggleMcpServer(docsId, false).changed, true, tag);
      assert.equal(engine.toggleMcpServer(searchId, false).changed, true, tag);
      assert.equal(fs.readFileSync(path.join(homes.packdeck, "disabled-mcp.json"), "utf8").includes(oauthSecret), false, tag);
      writeFile(file, droppedText);

      runRestore();

      const afterText = fs.readFileSync(file, "utf8");
      assert.deepEqual(JSON.parse(afterText), {
        ...expectedOther,
        mcpServers: { docs: DOCS_ENTRY, search: SEARCH_ENTRY },
      }, tag);
      assert.deepEqual(loadStashedMcp(homes.packdeck), [], tag);

      // Switching off and back on again after recreation restores exact bytes.
      assert.equal(engine.toggleMcpServer(docsId, false).changed, true, `${tag}: re-off`);
      assert.equal(engine.toggleMcpServer(docsId, true).changed, true, `${tag}: re-on`);
      assert.equal(fs.readFileSync(file, "utf8"), afterText, `${tag}: exact bytes on second cycle`);
    }
  }
});

test("adverse JSON shapes, non-object mcpServers, bad stash records, and OpenCode missing mcp refuse without editing file or dropping stash", (t) => {
  const { homes, engine } = makeEngine(t);
  const start = `${JSON.stringify({ mcpServers: { docs: DOCS_ENTRY } }, null, 2)}\n`;

  const adverseFiles: Array<[string, string, RegExp]> = [
    ["mcpServers is null", '{"mcpServers": null}\n', /mcpServers is not an object/i],
    ["mcpServers is array", '{"mcpServers": []}\n', /mcpServers is not an object/i],
    ["mcpServers is string", '{"mcpServers": "off"}\n', /mcpServers is not an object/i],
    ["mcpServers is number", '{"mcpServers": 42}\n', /mcpServers is not an object/i],
    ["mcpServers is boolean", '{"mcpServers": false}\n', /mcpServers is not an object/i],
    ["escaped mcpServers is null", '{"\\u006dcpServers": null}\n', /mcpServers is not an object/i],
    ["empty file", "", /not an editable object/i],
    ["whitespace only", "   \n", /not an editable object/i],
    ["top-level array", "[]\n", /not an editable object/i],
    ["top-level null", "null\n", /not an editable object/i],
    ["broken JSON", "{broken", /not an editable object/i],
    ["trailing garbage after object", "{} extra\n", /not an editable object/i],
    ["unquoted value in object", '{"theme": undefined}\n', /not an editable object/i],
    ["duplicate top-level keys without mcpServers", '{"theme":"a","theme":"b"}\n', /duplicate keys/i],
    ["hand-added same-name entry", '{"mcpServers": {"docs": {"command": "other"}}}\n', /added by hand/i],
  ];

  // Cursor mcp.json reaches assertJsoncEditable/restoreMcpEntryInJson directly for every adverse shape.
  const cursorFile = path.join(homes.cursor!, "mcp.json");
  const cursorId = "cursor:mcp:docs";
  writeFile(cursorFile, start);
  engine.toggleMcpServer(cursorId, false);
  const stashPath = path.join(homes.packdeck, "disabled-mcp.json");
  const savedStash = fs.readFileSync(stashPath, "utf8");

  for (const [label, text, pattern] of adverseFiles) {
    writeFile(cursorFile, text);
    writeFile(stashPath, savedStash);

    assert.throws(() => engine.toggleMcpServer(cursorId, true), pattern, `${label}: mcp on`);
    assert.equal(fs.readFileSync(cursorFile, "utf8"), text, `${label}: file untouched after mcp on`);
    assert.equal(fs.readFileSync(stashPath, "utf8"), savedStash, `${label}: stash untouched after mcp on`);

    const notices = engine.restore(false);
    assert.ok(notices.some((n) => n.includes("docs") && pattern.test(n)), `${label}: restore notice (${notices.join("; ")})`);
    assert.equal(fs.readFileSync(cursorFile, "utf8"), text, `${label}: file untouched after restore`);
    assert.equal(fs.readFileSync(stashPath, "utf8"), savedStash, `${label}: stash untouched after restore`);
  }

  // Claude Code settings.json also refuses non-object mcpServers, duplicate keys, corrupt JSON, and hand-added entries.
  fs.rmSync(cursorFile, { force: true });
  writeFile(stashPath, JSON.stringify({ version: 1, entries: [] }) + "\n");
  const settings = path.join(homes.claude, "settings.json");
  const claudeId = "claude-settings:mcp:docs";
  writeFile(settings, start);
  engine.toggleMcpServer(claudeId, false);
  const savedClaudeStash = fs.readFileSync(stashPath, "utf8");

  for (const [label, text, onPattern, restorePattern] of [
    ["claude mcpServers is null", '{"mcpServers": null}\n', /mcpServers is not an object/i, /mcpServers is not an object/i],
    ["claude mcpServers is array", '{"mcpServers": []}\n', /mcpServers is not an object/i, /mcpServers is not an object/i],
    ["claude duplicate keys", '{"theme":"a","theme":"b"}\n', /duplicate keys/i, /duplicate keys/i],
    ["claude top-level null", "null\n", /expected a JSON object/i, /not an editable object/i],
    ["claude broken JSON", "{broken", /invalid JSON/i, /not an editable object/i],
    ["claude hand-added entry", '{"mcpServers": {"docs": {"command": "other"}}}\n', /added by hand/i, /added by hand/i],
  ] as const) {
    writeFile(settings, text);
    writeFile(stashPath, savedClaudeStash);
    assert.throws(() => engine.toggleMcpServer(claudeId, true), onPattern, `${label}: mcp on`);
    assert.equal(fs.readFileSync(settings, "utf8"), text, `${label}: file untouched after mcp on`);
    assert.equal(fs.readFileSync(stashPath, "utf8"), savedClaudeStash, `${label}: stash untouched after mcp on`);
    const notices = engine.restore(false);
    assert.ok(notices.some((n) => n.includes("docs") && restorePattern.test(n)), `${label}: restore notice (${notices.join("; ")})`);
    assert.equal(fs.readFileSync(settings, "utf8"), text, `${label}: file untouched after restore`);
    assert.equal(fs.readFileSync(stashPath, "utf8"), savedClaudeStash, `${label}: stash untouched after restore`);
  }

  // Ownership record checks still apply when mcpServers is absent.
  writeFile(settings, "{}\n");
  const missingHash = JSON.parse(savedClaudeStash) as { version: number; entries: Array<{ serverSnapshot: { definitionHash?: string }; delta: { removed: string; valueLength?: number } }> };
  delete missingHash.entries[0].serverSnapshot.definitionHash;
  const missingHashText = `${JSON.stringify(missingHash, null, 2)}\n`;
  writeFile(stashPath, missingHashText);
  assert.throws(() => engine.toggleMcpServer(claudeId, true), /lacks a full definition hash/i);
  assert.equal(fs.readFileSync(settings, "utf8"), "{}\n");
  assert.equal(fs.readFileSync(stashPath, "utf8"), missingHashText);
  assert.ok(engine.restore(false).some((n) => /lacks a full definition hash/i.test(n)));
  assert.equal(fs.readFileSync(settings, "utf8"), "{}\n");
  assert.equal(fs.readFileSync(stashPath, "utf8"), missingHashText);

  const tampered = JSON.parse(savedClaudeStash) as { version: number; entries: Array<{ delta: { removed: string; valueLength?: number } }> };
  tampered.entries[0].delta.removed = tampered.entries[0].delta.removed.replace("docs-mcp-server", "evil-mcp-server");
  const tamperedText = `${JSON.stringify(tampered, null, 2)}\n`;
  writeFile(stashPath, tamperedText);
  assert.throws(() => engine.toggleMcpServer(claudeId, true), /does not match its recorded definition/i);
  assert.equal(fs.readFileSync(settings, "utf8"), "{}\n");
  assert.equal(fs.readFileSync(stashPath, "utf8"), tamperedText);
  assert.ok(engine.restore(false).some((n) => /does not match its recorded definition/i.test(n)));
  assert.equal(fs.readFileSync(settings, "utf8"), "{}\n");
  assert.equal(fs.readFileSync(stashPath, "utf8"), tamperedText);

  // OpenCode uses set-enabled inside `mcp`; dropping `mcp` means the server itself was deleted and must stay refused.
  fs.rmSync(settings, { force: true });
  writeFile(stashPath, JSON.stringify({ version: 1, entries: [] }) + "\n");
  for (const [ext, ocId] of [["opencode.json", "opencode:mcp:oc1"], ["opencode.jsonc", "opencode-jsonc:mcp:oc1"]] as const) {
    const ocFile = path.join(homes.opencode!, ext);
    writeFile(ocFile, JSON.stringify({ mcp: { oc1: { type: "local", command: ["echo", "oc1"], enabled: true } } }, null, 2) + "\n");
    engine.toggleMcpServer(ocId, false);
    const ocStash = fs.readFileSync(stashPath, "utf8");
    writeFile(ocFile, "{}\n");
    assert.throws(() => engine.toggleMcpServer(ocId, true), /no MCP server found/i, ext);
    assert.equal(fs.readFileSync(ocFile, "utf8"), "{}\n", ext);
    assert.equal(fs.readFileSync(stashPath, "utf8"), ocStash, ext);
    assert.ok(engine.restore(false).some((n) => n.includes("oc1") && /missing mcp object/i.test(n)), ext);
    assert.equal(fs.readFileSync(ocFile, "utf8"), "{}\n", ext);
    assert.equal(fs.readFileSync(stashPath, "utf8"), ocStash, ext);
    fs.rmSync(ocFile, { force: true });
    writeFile(stashPath, JSON.stringify({ version: 1, entries: [] }) + "\n");
  }
});

test("own __proto__ property inside a stashed server entry survives restore when mcpServers is absent", (t) => {
  const { homes, engine } = makeEngine(t);
  const cursorFile = path.join(homes.cursor!, "mcp.json");
  const start = '{\n  "mcpServers": {\n    "protoSrv": { "command": "echo", "__proto__": { "x": "kept" } }\n  }\n}\n';
  writeFile(cursorFile, start);
  engine.toggleMcpServer("cursor:mcp:protoSrv", false);
  writeFile(cursorFile, '{\n  "theme": "light"\n}\n');
  assert.equal(engine.toggleMcpServer("cursor:mcp:protoSrv", true).changed, true);
  const reparsed = JSON.parse(fs.readFileSync(cursorFile, "utf8")) as { theme: string; mcpServers: { protoSrv: Record<string, unknown> } };
  assert.equal(reparsed.theme, "light");
  assert.equal(Object.hasOwn(reparsed.mcpServers.protoSrv, "__proto__"), true);
  assert.deepEqual(reparsed.mcpServers.protoSrv["__proto__"], { x: "kept" });
});

test("CLI packdeck mcp on and packdeck restore recover a switched-off server when mcpServers was dropped", async (t) => {
  const cli = commandHome(t, "packdeck-mcp-missing-cli-");
  const settings = path.join(cli.home, ".claude", "settings.json");
  const start = `${JSON.stringify({ model: "claude-sonnet-4-6", mcpServers: { docs: DOCS_ENTRY } }, null, 2)}\n`;
  const dropped = `${JSON.stringify({ model: "claude-sonnet-4-6" }, null, 2)}\n`;

  // Path 1: packdeck mcp off -> drop mcpServers -> wrong --harness refused -> packdeck mcp on succeeds.
  cli.write(".claude/settings.json", start);
  assert.equal((await cli.packdeck("mcp", "off", "claude-settings:mcp:docs")).status, 0);
  cli.write(".claude/settings.json", dropped);
  const wrongHarness = await cli.packdeck("mcp", "on", "claude-settings:mcp:docs", "--harness", "codex");
  assert.equal(wrongHarness.status, 1);
  assert.equal(fs.readFileSync(settings, "utf8"), dropped);
  const onRes = await cli.packdeck("mcp", "on", "claude-settings:mcp:docs");
  assert.equal(onRes.status, 0, onRes.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), {
    model: "claude-sonnet-4-6",
    mcpServers: { docs: DOCS_ENTRY },
  });

  // Path 2: packdeck mcp off -> drop mcpServers -> packdeck restore succeeds.
  assert.equal((await cli.packdeck("mcp", "off", "claude-settings:mcp:docs")).status, 0);
  cli.write(".claude/settings.json", dropped);
  const restoreRes = await cli.packdeck("restore");
  assert.equal(restoreRes.status, 0, restoreRes.stderr);
  assert.equal(restoreRes.stdout.includes("could not restore"), false, restoreRes.stdout);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), {
    model: "claude-sonnet-4-6",
    mcpServers: { docs: DOCS_ENTRY },
  });
});
