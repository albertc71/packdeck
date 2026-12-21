import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { HIDDEN_VALUE, redactMcpMap } from "../src/mcp.ts";
import { defaultHomes } from "../src/paths.ts";
import { parseTomlHooks, parseTomlMcpServers, parseTomlTableEntries, readTomlTableBooleans, readTomlTopLevel } from "../src/toml-edit.ts";

// Intent (PACK-458): parseTomlMcpServers and parseTomlTableEntries read a key named __proto__
// as an own key and never write to Object.prototype, and redacted MCP maps keep that own key.

function snapshotObjectPrototype(): Map<string | symbol, PropertyDescriptor> {
  const snap = new Map<string | symbol, PropertyDescriptor>();
  for (const key of Reflect.ownKeys(Object.prototype)) {
    const desc = Object.getOwnPropertyDescriptor(Object.prototype, key);
    if (desc) snap.set(key, desc);
  }
  return snap;
}

function descriptorsEqual(a: PropertyDescriptor, b: PropertyDescriptor | undefined): boolean {
  return Boolean(
    b
    && a.value === b.value
    && a.writable === b.writable
    && a.enumerable === b.enumerable
    && a.configurable === b.configurable
    && a.get === b.get
    && a.set === b.set,
  );
}

// Compare and restore added, modified, and removed descriptors in finally so a throwing or failing
// parse cannot contaminate later cases in the same process.
function withUnchangedObjectPrototype<T>(context: string, fn: () => T): T {
  const before = snapshotObjectPrototype();
  let result!: T;
  let thrown: unknown;
  let didThrow = false;
  try {
    result = fn();
  } catch (err) {
    thrown = err;
    didThrow = true;
  } finally {
    const added: Array<string | symbol> = [];
    const changed: Array<string | symbol> = [];
    const removed: Array<string | symbol> = [];
    for (const key of Reflect.ownKeys(Object.prototype)) {
      const prev = before.get(key);
      const next = Object.getOwnPropertyDescriptor(Object.prototype, key);
      if (!prev) {
        added.push(key);
      } else if (!descriptorsEqual(prev, next)) {
        changed.push(key);
      }
    }
    for (const key of before.keys()) {
      if (!Object.hasOwn(Object.prototype, key)) removed.push(key);
    }
    for (const key of added) Reflect.deleteProperty(Object.prototype, key);
    for (const key of [...changed, ...removed]) {
      const prev = before.get(key);
      if (prev) Object.defineProperty(Object.prototype, key, prev);
    }
    if (!didThrow) {
      assert.deepEqual(added, [], `${context}: added own properties to Object.prototype`);
      assert.deepEqual(changed, [], `${context}: modified own properties on Object.prototype`);
      assert.deepEqual(removed, [], `${context}: removed own properties from Object.prototype`);
    }
  }
  if (didThrow) throw thrown;
  return result;
}

function assertOwnPathValue(
  root: Record<string, unknown>,
  keyPath: readonly string[],
  expected: unknown,
  context: string,
): void {
  let cursor: unknown = root;
  for (let i = 0; i < keyPath.length; i++) {
    const seg = keyPath[i];
    assert.ok(cursor && typeof cursor === "object" && !Array.isArray(cursor), `${context}: missing object before ${seg}`);
    assert.equal(Object.hasOwn(cursor, seg), true, `${context}: key ${seg} is not an own property at ${keyPath.slice(0, i + 1).join(".")}`);
    cursor = (cursor as Record<string, unknown>)[seg];
  }
  assert.deepEqual(cursor, expected, `${context}: value mismatch at ${keyPath.join(".")}`);
}

test("parseTomlTableEntries keeps bare, quoted, escaped, dotted and inline-table __proto__ keys as own properties", () => {
  const bare = withUnchangedObjectPrototype("bare scalar __proto__", () =>
    parseTomlTableEntries(`__proto__ = "direct"\nkeep = "ok"\n`),
  );
  assertOwnPathValue(bare, ["__proto__"], "direct", "bare scalar");
  assertOwnPathValue(bare, ["keep"], "ok", "bare scalar");

  const quoted = withUnchangedObjectPrototype("quoted and escaped __proto__", () =>
    parseTomlTableEntries([
      `"__proto__".a = "double"`,
      `'__proto__'.b = "single"`,
      `"\\u005f_proto__".c = "u4"`,
      `"\\U0000005f_proto__".d = "u8"`,
    ].join("\n") + "\n"),
  );
  assertOwnPathValue(quoted, ["__proto__", "a"], "double", "quoted");
  assertOwnPathValue(quoted, ["__proto__", "b"], "single", "quoted");
  assertOwnPathValue(quoted, ["__proto__", "c"], "u4", "quoted");
  assertOwnPathValue(quoted, ["__proto__", "d"], "u8", "quoted");

  const dotted = withUnchangedObjectPrototype("dotted __proto__ paths", () =>
    parseTomlTableEntries([
      `__proto__.probe_key = "1"`,
      `env.__proto__.mid_probe = "2"`,
      `deep.a.__proto__ = "leaf"`,
      `__proto__.__proto__.double_proto = "3"`,
    ].join("\n") + "\n"),
  );
  assertOwnPathValue(dotted, ["__proto__", "probe_key"], "1", "dotted");
  assertOwnPathValue(dotted, ["__proto__", "__proto__", "double_proto"], "3", "dotted");
  assertOwnPathValue(dotted, ["env", "__proto__", "mid_probe"], "2", "dotted");
  assertOwnPathValue(dotted, ["deep", "a", "__proto__"], "leaf", "dotted");

  const inlineAndOverwrite = withUnchangedObjectPrototype("inline dotted and overwrite __proto__", () =>
    parseTomlTableEntries([
      `env = { KEEP = "ok", __proto__ = { first = "1" } }`,
      `env.__proto__.second = "2"`,
      `inline_dotted = { __proto__.probe_key = "5", __proto__.extra = "6", safe = "yes" }`,
      `other = { A = "1" }`,
      `other.__proto__.probe = "3"`,
      `__proto__ = "scalar"`,
      `__proto__.after_scalar = "4"`,
      `items = [{ __proto__.in_array = "7" }]`,
    ].join("\n") + "\n"),
  );
  assertOwnPathValue(inlineAndOverwrite, ["env", "KEEP"], "ok", "inlineAndOverwrite");
  assertOwnPathValue(inlineAndOverwrite, ["env", "__proto__", "first"], "1", "inlineAndOverwrite");
  assertOwnPathValue(inlineAndOverwrite, ["env", "__proto__", "second"], "2", "inlineAndOverwrite");
  assertOwnPathValue(inlineAndOverwrite, ["inline_dotted", "__proto__", "probe_key"], "5", "inlineAndOverwrite");
  assertOwnPathValue(inlineAndOverwrite, ["inline_dotted", "__proto__", "extra"], "6", "inlineAndOverwrite");
  assertOwnPathValue(inlineAndOverwrite, ["inline_dotted", "safe"], "yes", "inlineAndOverwrite");
  assertOwnPathValue(inlineAndOverwrite, ["other", "A"], "1", "inlineAndOverwrite");
  assertOwnPathValue(inlineAndOverwrite, ["other", "__proto__", "probe"], "3", "inlineAndOverwrite");
  assertOwnPathValue(inlineAndOverwrite, ["__proto__", "after_scalar"], "4", "inlineAndOverwrite");
  assert.ok(Array.isArray(inlineAndOverwrite.items));
  assertOwnPathValue(inlineAndOverwrite.items[0] as Record<string, unknown>, ["__proto__", "in_array"], "7", "items[0]");
});

test("parseTomlMcpServers keeps __proto__ as an own key in tables, sub-tables, inline tables and deeper dotted paths", () => {
  const toml = [
    `mcp_servers.inline_srv = { command = "echo", __proto__.inline_probe = "1", env = { __proto__.nested = "secret", SAFE = "ok" }, http_headers = { __proto__ = "hdr" } }`,
    `mcp_servers.__proto__ = { command = "node", __proto__ = "self" }`,
    `mcp_servers.dotted_srv.command = "echo"`,
    `mcp_servers.dotted_srv.__proto__.probe_key = "9"`,
    `mcp_servers.dotted_srv.env.__proto__.env_probe = "10"`,
    `mcp_servers.dotted_srv.http_headers.__proto__.hdr_probe = "11"`,
    ``,
    `[mcp_servers]`,
    `under_table.command = "node"`,
    `under_table.env.__proto__.tbl_probe = "12"`,
    ``,
    `[mcp_servers.x]`,
    `command = "echo"`,
    `args = ["hello"]`,
    `enabled = true`,
    `__proto__ = { top_probe = "top" }`,
    ``,
    `[mcp_servers.x.env]`,
    `__proto__.probe_key = "1"`,
    `API_KEY = "real-key"`,
    ``,
    `[mcp_servers.x.http_headers]`,
    `__proto__.hdr_probe = "2"`,
    `X-Team = "core"`,
    ``,
    `[mcp_servers.x.oauth]`,
    `__proto__.unmapped_probe = "3"`,
    ``,
    `[mcp_servers.merged]`,
    `command = "echo"`,
    `env = { KEEP = "1" }`,
    ``,
    `[mcp_servers.merged.env]`,
    `__proto__.merged_probe = "4"`,
    ``,
    `[mcp_servers.reverse.env]`,
    `__proto__.rev_probe = "5"`,
    ``,
    `[mcp_servers.reverse]`,
    `command = "echo"`,
    ``,
  ].join("\n");

  const servers = withUnchangedObjectPrototype("parseTomlMcpServers", () => parseTomlMcpServers(toml));

  const x = servers.find((s) => s.name === "x");
  assert.ok(x, "server x must be parsed");
  assert.equal(x.command, "echo");
  assert.deepEqual(x.args, ["hello"]);
  assert.equal(x.enabled, true);
  assert.equal(x.canEditEnabled, false);
  assert.deepEqual(x.envKeys, ["__proto__", "API_KEY"]);
  assert.deepEqual(x.headerKeys, ["__proto__", "X-Team"]);
  assertOwnPathValue(x.rawValues, ["__proto__", "top_probe"], "top", "x");
  assertOwnPathValue(x.rawValues, ["env", "__proto__", "probe_key"], "1", "x.env");
  assertOwnPathValue(x.rawValues, ["env", "API_KEY"], "real-key", "x.env");
  assertOwnPathValue(x.rawValues, ["http_headers", "__proto__", "hdr_probe"], "2", "x.http_headers");
  assertOwnPathValue(x.rawValues, ["http_headers", "X-Team"], "core", "x.http_headers");

  const inlineSrv = servers.find((s) => s.name === "inline_srv");
  assert.ok(inlineSrv);
  assert.equal(inlineSrv.canEditEnabled, false);
  assert.deepEqual(inlineSrv.envKeys, ["__proto__", "SAFE"]);
  assert.deepEqual(inlineSrv.headerKeys, ["__proto__"]);
  assertOwnPathValue(inlineSrv.rawValues, ["__proto__", "inline_probe"], "1", "inline_srv");
  assertOwnPathValue(inlineSrv.rawValues, ["env", "__proto__", "nested"], "secret", "inline_srv.env");
  assertOwnPathValue(inlineSrv.rawValues, ["http_headers", "__proto__"], "hdr", "inline_srv.http_headers");

  const protoSrv = servers.find((s) => s.name === "__proto__");
  assert.ok(protoSrv);
  assert.equal(protoSrv.canEditEnabled, false);
  assertOwnPathValue(protoSrv.rawValues, ["__proto__"], "self", "__proto__");

  const dottedSrv = servers.find((s) => s.name === "dotted_srv");
  assert.ok(dottedSrv);
  assert.equal(dottedSrv.canEditEnabled, false);
  assert.equal(dottedSrv.command, "echo");
  assert.deepEqual(dottedSrv.envKeys, ["__proto__"]);
  assert.deepEqual(dottedSrv.headerKeys, ["__proto__"]);
  assertOwnPathValue(dottedSrv.rawValues, ["__proto__", "probe_key"], "9", "dotted_srv");
  assertOwnPathValue(dottedSrv.rawValues, ["env", "__proto__", "env_probe"], "10", "dotted_srv.env");
  assertOwnPathValue(dottedSrv.rawValues, ["http_headers", "__proto__", "hdr_probe"], "11", "dotted_srv.http_headers");

  const underTable = servers.find((s) => s.name === "under_table");
  assert.ok(underTable);
  assert.equal(underTable.canEditEnabled, false);
  assert.equal(underTable.command, "node");
  assert.deepEqual(underTable.envKeys, ["__proto__"]);
  assertOwnPathValue(underTable.rawValues, ["env", "__proto__", "tbl_probe"], "12", "under_table.env");

  const merged = servers.find((s) => s.name === "merged");
  assert.ok(merged);
  assert.deepEqual(merged.envKeys, ["KEEP", "__proto__"]);
  assertOwnPathValue(merged.rawValues, ["env", "KEEP"], "1", "merged.env");
  assertOwnPathValue(merged.rawValues, ["env", "__proto__", "merged_probe"], "4", "merged.env");

  const reverse = servers.find((s) => s.name === "reverse");
  assert.ok(reverse);
  assert.deepEqual(reverse.envKeys, ["__proto__"]);
  assertOwnPathValue(reverse.rawValues, ["env", "__proto__", "rev_probe"], "5", "reverse.env");
});

test("redactMcpMap and engine MCP list, read and toggle preserve __proto__ as an own masked entry", (t) => {
  const sample = Object.defineProperty({ API_KEY: "secret" }, "__proto__", {
    value: { probe_key: "1" },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const mapped = withUnchangedObjectPrototype("redactMcpMap", () => redactMcpMap(sample));
  assert.deepEqual(mapped.keys, ["API_KEY", "__proto__"]);
  assert.equal(Object.hasOwn(mapped.redacted, "__proto__"), true);
  assert.equal(mapped.redacted["__proto__"], HIDDEN_VALUE);
  assert.equal(mapped.redacted.API_KEY, HIDDEN_VALUE);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-proto-mcp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.codex, { recursive: true });
  const codexToml = path.join(homes.codex, "config.toml");
  const originalToml = [
    `# keep comment`,
    `model = "gpt-5"`,
    `mcp_servers.dotted_srv.command = "echo"`,
    `mcp_servers.dotted_srv.env.__proto__.env_probe = "10"`,
    `mcp_servers.dotted_srv.http_headers.__proto__.hdr_probe = "11"`,
    `mcp_servers.dual_hdr.headers.X-Plain = "p"`,
    `mcp_servers.dual_hdr.headers.__proto__.h2 = "2"`,
    ``,
    `[mcp_servers.x]`,
    `command = "echo"`,
    `args = ["hi"]`,
    ``,
    `[mcp_servers.x.env]`,
    `__proto__.probe_key = "1"`,
    `API_KEY = "top-secret-value"`,
    ``,
    `[mcp_servers.x.http_headers]`,
    `__proto__.hdr_probe = "2"`,
    `X-Team = "core"`,
    ``,
    `[mcp_servers.editable]`,
    `command = "echo"`,
    `args = ["toggle"]`,
    `headers = { X-Plain = "p", __proto__ = "inline-hdr" }`,
    ``,
    `[mcp_servers.editable.env]`,
    `__proto__ = "direct-secret"`,
    `API_KEY = "other-secret"`,
    ``,
    `[mcp_servers.editable.http_headers]`,
    `__proto__ = "direct-header"`,
    `X-Team = "core"`,
    ``,
    `[mcp_servers.dual_hdr]`,
    `url = "https://dual.example/mcp"`,
    ``,
    `[mcp_servers.dual_hdr.http_headers]`,
    `__proto__.h1 = "1"`,
    `X-Http = "h"`,
    ``,
    `[mcp_servers.__proto__]`,
    `command = "node"`,
    ``,
    `[mcp_servers.__proto__.env]`,
    `__proto__.self_probe = "3"`,
    `SELF_KEY = "self-secret"`,
    ``,
    `[mcp_servers.__proto__.http_headers]`,
    `__proto__.self_hdr = "4"`,
    `X-Self = "ok"`,
    ``,
  ].join("\n");
  fs.writeFileSync(codexToml, originalToml, "utf8");
  fs.writeFileSync(
    path.join(homes.userHome, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        json_dual: {
          url: "https://json.example/mcp",
          headers: { "X-Json-Hdr": "1" },
          http_headers: { "X-Ignored-Http": "2" },
        },
      },
    }),
    "utf8",
  );

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });

  const assertRedactedProto = (
    rec: { envKeys?: string[]; env?: Record<string, string>; headerKeys?: string[]; headers?: Record<string, string> },
    expectedEnvKeys: string[],
    expectedHeaderKeys: string[],
    label: string,
  ) => {
    assert.deepEqual(rec.envKeys, expectedEnvKeys, `${label}: envKeys`);
    assert.ok(rec.env, `${label}: env map`);
    for (const key of expectedEnvKeys) {
      assert.equal(Object.hasOwn(rec.env, key), true, `${label}: own env.${key}`);
      assert.equal(rec.env[key], HIDDEN_VALUE, `${label}: masked env.${key}`);
    }
    assert.deepEqual(rec.headerKeys, expectedHeaderKeys, `${label}: headerKeys`);
    assert.ok(rec.headers, `${label}: headers map`);
    for (const key of expectedHeaderKeys) {
      assert.equal(Object.hasOwn(rec.headers, key), true, `${label}: own headers.${key}`);
      assert.equal(rec.headers[key], HIDDEN_VALUE, `${label}: masked headers.${key}`);
    }
  };

  const listed = withUnchangedObjectPrototype("engine.mcpServers", () => engine.mcpServers({ harness: "codex" }));
  const listedX = listed.find((item) => item.id === "codex:mcp:x");
  assert.ok(listedX, "listed server x");
  assertRedactedProto(listedX, ["API_KEY", "__proto__"], ["X-Team", "__proto__"], "list x");
  const listedEditable = listed.find((item) => item.id === "codex:mcp:editable");
  assert.ok(listedEditable, "listed server editable");
  assertRedactedProto(listedEditable, ["API_KEY", "__proto__"], ["X-Plain", "X-Team", "__proto__"], "list editable");
  const listedProto = listed.find((item) => item.id === "codex:mcp:__proto__");
  assert.ok(listedProto, "listed server __proto__");
  assertRedactedProto(listedProto, ["SELF_KEY", "__proto__"], ["X-Self", "__proto__"], "list __proto__");
  const listedDual = listed.find((item) => item.id === "codex:mcp:dual_hdr");
  assert.ok(listedDual, "listed dual_hdr");
  assert.ok(listedDual.readOnlyReason, "dual_hdr stays read-only");
  assert.deepEqual(listedDual.headerKeys, ["X-Http", "X-Plain", "__proto__"]);
  for (const key of ["X-Http", "X-Plain", "__proto__"]) {
    assert.equal(Object.hasOwn(listedDual.headers ?? {}, key), true, `list dual_hdr: own headers.${key}`);
    assert.equal(listedDual.headers?.[key], HIDDEN_VALUE, `list dual_hdr: masked headers.${key}`);
  }
  const listedDotted = listed.find((item) => item.id === "codex:mcp:dotted_srv");
  assert.ok(listedDotted, "listed dotted_srv");
  assert.ok(listedDotted.readOnlyReason, "dotted_srv stays read-only");
  assertRedactedProto(listedDotted, ["__proto__"], ["__proto__"], "list dotted_srv");

  const jsonListed = engine.mcpServers({ harness: "claude" }).find((item) => item.id === "claude-json:mcp:json_dual");
  assert.ok(jsonListed, "listed JSON dual-header server");
  assert.deepEqual(jsonListed.headerKeys, ["X-Json-Hdr"], "JSON headers precedence stays unchanged");

  const readX = withUnchangedObjectPrototype("engine.readMcpServer(x)", () => engine.readMcpServer("codex:mcp:x"));
  assertRedactedProto(readX.mcp, ["API_KEY", "__proto__"], ["X-Team", "__proto__"], "read x");
  const readProto = withUnchangedObjectPrototype("engine.readMcpServer(__proto__)", () => engine.readMcpServer("codex:mcp:__proto__"));
  assertRedactedProto(readProto.mcp, ["SELF_KEY", "__proto__"], ["X-Self", "__proto__"], "read __proto__");
  const readDual = withUnchangedObjectPrototype("engine.readMcpServer(dual_hdr)", () => engine.readMcpServer("codex:mcp:dual_hdr"));
  assert.deepEqual(readDual.mcp.headerKeys, ["X-Http", "X-Plain", "__proto__"]);
  for (const key of ["X-Http", "X-Plain", "__proto__"]) {
    assert.equal(Object.hasOwn(readDual.mcp.headers ?? {}, key), true, `read dual_hdr: own headers.${key}`);
    assert.equal(readDual.mcp.headers?.[key], HIDDEN_VALUE, `read dual_hdr: masked headers.${key}`);
  }
  const readDotted = withUnchangedObjectPrototype("engine.readMcpServer(dotted_srv)", () => engine.readMcpServer("codex:mcp:dotted_srv"));
  assertRedactedProto(readDotted.mcp, ["__proto__"], ["__proto__"], "read dotted_srv");
  const readEditable = withUnchangedObjectPrototype("engine.readMcpServer(editable)", () => engine.readMcpServer("codex:mcp:editable"));
  assertRedactedProto(readEditable.mcp, ["API_KEY", "__proto__"], ["X-Plain", "X-Team", "__proto__"], "read editable");

  const offRes = withUnchangedObjectPrototype("engine.toggleMcpServer(off)", () => engine.toggleMcpServer("codex:mcp:editable", false));
  assert.equal(offRes.changed, true);
  assert.equal(offRes.mcp.enabled, false);
  assertRedactedProto(offRes.mcp, ["API_KEY", "__proto__"], ["X-Plain", "X-Team", "__proto__"], "toggle off");

  const onRes = withUnchangedObjectPrototype("engine.toggleMcpServer(on)", () => engine.toggleMcpServer("codex:mcp:editable", true));
  assert.equal(onRes.changed, true);
  assert.equal(onRes.mcp.enabled, true);
  assertRedactedProto(onRes.mcp, ["API_KEY", "__proto__"], ["X-Plain", "X-Team", "__proto__"], "toggle on");
  assert.equal(fs.readFileSync(codexToml, "utf8"), originalToml);
});

test("non-MCP TOML readers keep pre-existing single-key inline table behavior", () => {
  const hookToml = [
    `[[hooks]]`,
    `event = "PreToolUse"`,
    `command = "echo ok"`,
    `env = { KEEP = "ok", nested.foo = "bar" }`,
    `headers = { Authorization = "Bearer x", extra.part = "y" }`,
    ``,
    `[[hooks.PostToolUse]]`,
    `matcher = "Edit"`,
    `hooks = [{ type = "command", command = "echo grok", env = { GOOD = "1", sub.key = "2" } }]`,
    ``,
  ].join("\n");
  const hooks = withUnchangedObjectPrototype("parseTomlHooks", () => parseTomlHooks(hookToml));
  assert.equal(hooks.length, 2);
  assert.deepEqual(hooks[0].env, { KEEP: "ok" });
  assert.deepEqual(hooks[0].headers, { Authorization: "Bearer x" });
  assert.deepEqual(hooks[1].env, { GOOD: "1" });

  assert.deepEqual(
    readTomlTableBooleans(`subagents = { toggle.reviewer = false }\n`, ["subagents", "toggle"]),
    {},
  );
  assert.deepEqual(
    readTomlTopLevel(`meta = { keep = "ok", nested.a = "1" }\n`),
    { meta: { keep: "ok" } },
  );
});

// Formal verification property test:
// Rule: For every TOML table body or Codex/Grok MCP server configuration containing keys named __proto__
// (bare, quoted, Unicode-escaped, dotted at any depth, in .env/.http_headers/.headers sub-tables, in
// inline tables, or in deeper dotted mcp_servers paths), parseTomlTableEntries and parseTomlMcpServers
// store each __proto__ key as an own property with its written value and leave Object.prototype's own
// properties and descriptors unchanged.
function makeRng(seed: number) {
  let state = seed >>> 0;
  return {
    int(below: number): number {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 0x100000000) * below);
    },
    pick<T>(items: readonly T[]): T {
      return items[this.int(items.length)];
    },
  };
}

function spellKey(key: string, rng: ReturnType<typeof makeRng>): string {
  if (key === "__proto__") {
    return rng.pick([
      "__proto__",
      '"__proto__"',
      "'__proto__'",
      '"\\u005f_proto__"',
      '"\\U0000005f_proto__"',
    ]);
  }
  if (/^[A-Za-z0-9_-]+$/.test(key)) {
    return rng.pick([key, `"${key}"`, `'${key}'`]);
  }
  return JSON.stringify(key);
}

function formatScalar(val: string | number | boolean | string[], rng: ReturnType<typeof makeRng>): string {
  if (typeof val === "string") return rng.int(2) === 0 ? `'${val}'` : JSON.stringify(val);
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return `[${val.map((s) => formatScalar(s, rng)).join(", ")}]`;
}

function randomLeaf(rng: ReturnType<typeof makeRng>, tag: number): string | number | boolean | string[] {
  const kind = rng.int(4);
  if (kind === 0) return `val_${tag}_${rng.int(1000)}`;
  if (kind === 1) return rng.int(200) - 50;
  if (kind === 2) return rng.int(2) === 0;
  return [`a_${tag}`, `b_${rng.int(50)}`];
}

function buildDisjointTableBody(
  rng: ReturnType<typeof makeRng>,
  prefix: string,
): { body: string; expectedPaths: Array<{ path: string[]; value: unknown }>; topKeys: string[] } {
  const lines: string[] = [];
  const expectedPaths: Array<{ path: string[]; value: unknown }> = [];
  const topKeys: string[] = [];
  const count = 2 + rng.int(4);

  // Each slot owns a distinct leaf key (or distinct root) so expectations follow directly from the
  // chosen paths without re-implementing parser overwrite or merge logic.
  for (let i = 0; i < count; i++) {
    const val = randomLeaf(rng, i);
    const leaf = `${prefix}_${i}`;
    const shape = i === 0 ? rng.int(3) : rng.int(5);

    if (shape === 0) {
      // Dotted path starting with __proto__ (and optional middle __proto__ / constructor / toString).
      const pathSegs = rng.int(2) === 0
        ? ["__proto__", leaf]
        : ["__proto__", rng.pick(["__proto__", "constructor", "toString"]), leaf];
      lines.push(`${pathSegs.map((seg) => spellKey(seg, rng)).join(".")} = ${formatScalar(val, rng)}`);
      expectedPaths.push({ path: pathSegs, value: val });
      if (!topKeys.includes("__proto__")) topKeys.push("__proto__");
    } else if (shape === 1) {
      // Distinct root with middle __proto__ segment.
      const rootKey = `r_${prefix}_${i}`;
      const pathSegs = rng.int(2) === 0
        ? [rootKey, "__proto__", leaf]
        : [rootKey, "__proto__"];
      lines.push(`${pathSegs.map((seg) => spellKey(seg, rng)).join(".")} = ${formatScalar(val, rng)}`);
      expectedPaths.push({ path: pathSegs, value: val });
      topKeys.push(rootKey);
    } else if (shape === 2) {
      // Inline table with dotted __proto__ member and a follow-up sibling dotted __proto__ write.
      const rootKey = `inl_${prefix}_${i}`;
      const extraVal = randomLeaf(rng, i + 50);
      const baseVal = `base_${i}`;
      lines.push(
        `${spellKey(rootKey, rng)} = { ${spellKey("base", rng)} = ${formatScalar(baseVal, rng)}, ${spellKey("__proto__", rng)}.${spellKey(leaf, rng)} = ${formatScalar(val, rng)} }`,
      );
      lines.push(
        `${spellKey(rootKey, rng)}.${spellKey("__proto__", rng)}.${spellKey(`after_${i}`, rng)} = ${formatScalar(extraVal, rng)}`,
      );
      expectedPaths.push({ path: [rootKey, "base"], value: baseVal });
      expectedPaths.push({ path: [rootKey, "__proto__", leaf], value: val });
      expectedPaths.push({ path: [rootKey, "__proto__", `after_${i}`], value: extraVal });
      topKeys.push(rootKey);
    } else if (shape === 3) {
      // Inline table holding nested __proto__ = { ... } under a distinct root.
      const rootKey = `obj_${prefix}_${i}`;
      lines.push(
        `${spellKey(rootKey, rng)} = { ${spellKey("__proto__", rng)} = { ${spellKey(leaf, rng)} = ${formatScalar(val, rng)} } }`,
      );
      expectedPaths.push({ path: [rootKey, "__proto__", leaf], value: val });
      topKeys.push(rootKey);
    } else {
      // Ordinary sibling key to verify normal keys remain intact beside __proto__.
      const rootKey = `plain_${prefix}_${i}`;
      lines.push(`${spellKey(rootKey, rng)} = ${formatScalar(val, rng)}`);
      expectedPaths.push({ path: [rootKey], value: val });
      topKeys.push(rootKey);
    }
  }

  return { body: lines.join("\n") + "\n", expectedPaths, topKeys };
}

test("seeded property: parseTomlTableEntries and parseTomlMcpServers keep __proto__ own and leave Object.prototype unchanged (seed 0x50720701, 300 cases)", () => {
  const CASES = 300;
  const rng = makeRng(0x5072_0701);

  for (let c = 0; c < CASES; c++) {
    const direct = buildDisjointTableBody(rng, `d${c}`);
    const parsedDirect = withUnchangedObjectPrototype(`case ${c} parseTomlTableEntries`, () =>
      parseTomlTableEntries(direct.body),
    );
    for (const item of direct.expectedPaths) {
      assertOwnPathValue(parsedDirect, item.path, item.value, `case ${c} direct`);
    }

    const serverPool = ["__proto__", "alpha", "billing", "constructor", "my.srv"];
    const serverCount = 1 + rng.int(3);
    const chosenNames: string[] = [];
    while (chosenNames.length < serverCount) {
      const candidate = chosenNames.length === 0 && rng.int(2) === 0 ? "__proto__" : rng.pick(serverPool);
      if (!chosenNames.includes(candidate)) chosenNames.push(candidate);
    }

    const topLevelLines: string[] = [];
    const mcpTableLines: string[] = [];
    const tableBlocksText: string[] = [];
    const expectations: Array<{
      name: string;
      command: string;
      enabled?: boolean;
      canEditEnabled?: boolean;
      envKeys: string[];
      headerKeys: string[];
      paths: Array<{ path: string[]; value: unknown }>;
    }> = [];

    for (let si = 0; si < chosenNames.length; si++) {
      const name = chosenNames[si];
      const cmd = `cmd_${c}_${si}`;
      const form = rng.int(4); // 0: tables, 1: top-level inline, 2: [mcp_servers] inline, 3: deeper dotted
      const paths: Array<{ path: string[]; value: unknown }> = [];
      const envKeys: string[] = [];
      const headerKeys: string[] = [];

      if (form === 1 || form === 2) {
        const enabled = rng.int(2) === 0;
        const pVal = randomLeaf(rng, si);
        const envVal = `env_${c}_${si}`;
        const hdrVal = `hdr_${c}_${si}`;
        const dottedInInline = rng.int(2) === 0;
        const inlineText = dottedInInline
          ? `{ command = ${JSON.stringify(cmd)}, enabled = ${enabled}, ${spellKey("__proto__", rng)}.probe = ${formatScalar(pVal, rng)}, env.${spellKey("__proto__", rng)}.e = ${JSON.stringify(envVal)}, http_headers.${spellKey("__proto__", rng)} = ${JSON.stringify(hdrVal)} }`
          : `{ command = ${JSON.stringify(cmd)}, enabled = ${enabled}, ${spellKey("__proto__", rng)} = ${formatScalar(pVal, rng)}, env = { ${spellKey("__proto__", rng)} = ${JSON.stringify(envVal)}, KEEP = "1" }, http_headers = { ${spellKey("__proto__", rng)} = ${JSON.stringify(hdrVal)} } }`;
        if (form === 1) {
          topLevelLines.push(`mcp_servers.${spellKey(name, rng)} = ${inlineText}`);
        } else {
          mcpTableLines.push(`${spellKey(name, rng)} = ${inlineText}`);
        }
        paths.push({ path: dottedInInline ? ["__proto__", "probe"] : ["__proto__"], value: pVal });
        paths.push({ path: dottedInInline ? ["env", "__proto__", "e"] : ["env", "__proto__"], value: envVal });
        paths.push({ path: ["http_headers", "__proto__"], value: hdrVal });
        envKeys.push("__proto__");
        if (!dottedInInline) envKeys.push("KEEP");
        headerKeys.push("__proto__");
        expectations.push({ name, command: cmd, enabled, canEditEnabled: false, envKeys, headerKeys, paths });
        continue;
      }

      if (form === 3) {
        const pVal = randomLeaf(rng, si);
        const envVal = `denv_${c}_${si}`;
        const hdrVal = `dhdr_${c}_${si}`;
        const prefix = `mcp_servers.${spellKey(name, rng)}`;
        topLevelLines.push(`${prefix}.command = ${JSON.stringify(cmd)}`);
        topLevelLines.push(`${prefix}.${spellKey("__proto__", rng)}.probe = ${formatScalar(pVal, rng)}`);
        topLevelLines.push(`${prefix}.env.${spellKey("__proto__", rng)}.k = ${JSON.stringify(envVal)}`);
        topLevelLines.push(`${prefix}.http_headers.${spellKey("__proto__", rng)}.h = ${JSON.stringify(hdrVal)}`);
        paths.push({ path: ["__proto__", "probe"], value: pVal });
        paths.push({ path: ["env", "__proto__", "k"], value: envVal });
        paths.push({ path: ["http_headers", "__proto__", "h"], value: hdrVal });
        envKeys.push("__proto__");
        headerKeys.push("__proto__");
        expectations.push({ name, command: cmd, canEditEnabled: false, envKeys, headerKeys, paths });
        continue;
      }

      // Standard table block form with disjoint main, .env, .http_headers/.headers, and optional unmapped sub-table.
      const enabled = rng.int(2) === 0;
      const mainBody = buildDisjointTableBody(rng, `m${si}`);
      const envBody = buildDisjointTableBody(rng, `e${si}`);
      const hdrSub = rng.int(2) === 0 ? "http_headers" : "headers";
      const hdrBody = buildDisjointTableBody(rng, `h${si}`);
      const mainInlineEnvKey = `MAIN_ENV_${si}`;
      const mainInlineEnvVal = `mev_${c}_${si}`;
      const includeMainInlineEnv = rng.int(2) === 0;

      const mainText = [
        `[mcp_servers.${spellKey(name, rng)}]`,
        `command = ${JSON.stringify(cmd)}`,
        `enabled = ${enabled}`,
        ...(includeMainInlineEnv ? [`env = { ${mainInlineEnvKey} = ${JSON.stringify(mainInlineEnvVal)} }`] : []),
        mainBody.body,
      ].join("\n");
      const envText = `[mcp_servers.${spellKey(name, rng)}.env]\n${envBody.body}`;
      const hdrText = `[mcp_servers.${spellKey(name, rng)}.${hdrSub}]\n${hdrBody.body}`;
      const unmappedText = rng.int(2) === 0
        ? `[mcp_servers.${spellKey(name, rng)}.${spellKey(rng.pick(["oauth", "__proto__"]), rng)}]\n${spellKey("__proto__", rng)}.ignored = "1"\n`
        : "";

      const reverseOrder = !includeMainInlineEnv && rng.int(3) === 0;
      const ordered = reverseOrder
        ? [envText, hdrText, unmappedText, mainText]
        : [mainText, envText, hdrText, unmappedText];
      tableBlocksText.push(ordered.filter(Boolean).join("\n"));

      for (const item of mainBody.expectedPaths) paths.push(item);
      if (includeMainInlineEnv) {
        paths.push({ path: ["env", mainInlineEnvKey], value: mainInlineEnvVal });
        envKeys.push(mainInlineEnvKey);
      }
      for (const item of envBody.expectedPaths) paths.push({ path: ["env", ...item.path], value: item.value });
      for (const k of envBody.topKeys) if (!envKeys.includes(k)) envKeys.push(k);
      for (const item of hdrBody.expectedPaths) paths.push({ path: ["http_headers", ...item.path], value: item.value });
      for (const k of hdrBody.topKeys) if (!headerKeys.includes(k)) headerKeys.push(k);

      expectations.push({ name, command: cmd, enabled, envKeys, headerKeys, paths });
    }

    const sections: string[] = [];
    if (topLevelLines.length > 0) sections.push(topLevelLines.join("\n") + "\n");
    if (mcpTableLines.length > 0) sections.push(`[mcp_servers]\n${mcpTableLines.join("\n")}\n`);
    if (tableBlocksText.length > 0) sections.push(tableBlocksText.join("\n"));
    const toml = sections.join("\n");

    const parsed = withUnchangedObjectPrototype(`case ${c} parseTomlMcpServers`, () => parseTomlMcpServers(toml));
    assert.equal(parsed.length, expectations.length, `case ${c}: server count mismatch`);

    for (const exp of expectations) {
      const srv = parsed.find((item) => item.name === exp.name);
      assert.ok(srv, `case ${c}: missing server ${exp.name}`);
      assert.equal(srv.command, exp.command, `case ${c}: command mismatch for ${exp.name}`);
      if (exp.enabled !== undefined) {
        assert.equal(srv.enabled, exp.enabled, `case ${c}: enabled mismatch for ${exp.name}`);
      }
      if (exp.canEditEnabled !== undefined) {
        assert.equal(srv.canEditEnabled, exp.canEditEnabled, `case ${c}: canEditEnabled mismatch for ${exp.name}`);
      }
      assert.deepEqual([...srv.envKeys].sort(), [...exp.envKeys].sort(), `case ${c}: envKeys mismatch for ${exp.name}`);
      assert.deepEqual([...srv.headerKeys].sort(), [...exp.headerKeys].sort(), `case ${c}: headerKeys mismatch for ${exp.name}`);
      for (const item of exp.paths) {
        assertOwnPathValue(srv.rawValues, item.path, item.value, `case ${c} server ${exp.name}`);
      }
    }
  }
});
