import assert from "node:assert/strict";
import test from "node:test";
import { parseTomlMcpServers, parseTomlTableEntries } from "../src/toml-edit.ts";

// Intent (PACK-458): parseTomlMcpServers and parseTomlTableEntries read a key named __proto__
// as an own key and never write to Object.prototype.

function snapshotObjectPrototype(): Map<string | symbol, PropertyDescriptor> {
  const snap = new Map<string | symbol, PropertyDescriptor>();
  for (const key of Reflect.ownKeys(Object.prototype)) {
    const desc = Object.getOwnPropertyDescriptor(Object.prototype, key);
    if (desc) snap.set(key, desc);
  }
  return snap;
}

function assertObjectPrototypeUnchanged(
  before: Map<string | symbol, PropertyDescriptor>,
  context: string,
): void {
  const afterKeys = Reflect.ownKeys(Object.prototype);
  const added: Array<string | symbol> = [];
  const changed: Array<string | symbol> = [];
  for (const key of afterKeys) {
    const prev = before.get(key);
    const next = Object.getOwnPropertyDescriptor(Object.prototype, key);
    if (!prev) {
      added.push(key);
    } else if (
      prev.value !== next?.value
      || prev.writable !== next?.writable
      || prev.enumerable !== next?.enumerable
      || prev.configurable !== next?.configurable
      || prev.get !== next?.get
      || prev.set !== next?.set
    ) {
      changed.push(key);
    }
  }
  const removed = [...before.keys()].filter((key) => !Object.hasOwn(Object.prototype, key));
  // Restore leaked mutations before asserting so a failing check cannot corrupt the test runner.
  for (const key of added) {
    Reflect.deleteProperty(Object.prototype, key);
  }
  for (const key of changed) {
    const prev = before.get(key);
    if (prev) Object.defineProperty(Object.prototype, key, prev);
  }
  assert.deepEqual(added, [], `${context}: added own properties to Object.prototype`);
  assert.deepEqual(changed, [], `${context}: modified own properties on Object.prototype`);
  assert.deepEqual(removed, [], `${context}: removed own properties from Object.prototype`);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), `${label}: expected object`);
  return value as Record<string, unknown>;
}

test("parseTomlTableEntries keeps bare, quoted, escaped and dotted __proto__ keys as own properties", () => {
  const before = snapshotObjectPrototype();
  const cases: Array<{ name: string; body: string; check: (entries: Record<string, unknown>) => void }> = [
    {
      name: "bare scalar __proto__",
      body: `__proto__ = "direct"\nkeep = "ok"\n`,
      check: (entries) => {
        assert.equal(Object.getPrototypeOf(entries), null);
        assert.equal(Object.hasOwn(entries, "__proto__"), true);
        assert.equal(entries["__proto__"], "direct");
        assert.equal(entries.keep, "ok");
      },
    },
    {
      name: "double-quoted, single-quoted and Unicode-escaped __proto__",
      body: [
        `"__proto__".a = "double"`,
        `'__proto__'.b = "single"`,
        `"\\u005f_proto__".c = "u4"`,
        `"\\U0000005f_proto__".d = "u8"`,
      ].join("\n") + "\n",
      check: (entries) => {
        assert.equal(Object.hasOwn(entries, "__proto__"), true);
        const nested = asRecord(entries["__proto__"], "nested __proto__");
        assert.equal(Object.getPrototypeOf(nested), null);
        assert.equal(nested.a, "double");
        assert.equal(nested.b, "single");
        assert.equal(nested.c, "u4");
        assert.equal(nested.d, "u8");
      },
    },
    {
      name: "dotted __proto__ at root, middle and leaf positions",
      body: [
        `__proto__.probe_key = "1"`,
        `env.__proto__.mid_probe = "2"`,
        `deep.a.__proto__ = "leaf"`,
        `__proto__.__proto__.double_proto = "3"`,
      ].join("\n") + "\n",
      check: (entries) => {
        const rootProto = asRecord(entries["__proto__"], "root __proto__");
        assert.equal(rootProto.probe_key, "1");
        const doubleProto = asRecord(rootProto["__proto__"], "nested __proto__.__proto__");
        assert.equal(doubleProto.double_proto, "3");

        const env = asRecord(entries.env, "env");
        assert.equal(Object.hasOwn(env, "__proto__"), true);
        assert.equal(asRecord(env["__proto__"], "env.__proto__").mid_probe, "2");

        const deepA = asRecord(asRecord(entries.deep, "deep").a, "deep.a");
        assert.equal(Object.hasOwn(deepA, "__proto__"), true);
        assert.equal(deepA["__proto__"], "leaf");
      },
    },
    {
      name: "inline table followed by dotted __proto__ write and scalar overwrite",
      body: [
        `env = { KEEP = "ok", __proto__ = { first = "1" } }`,
        `env.__proto__.second = "2"`,
        `other = { A = "1" }`,
        `other.__proto__.probe = "3"`,
        `__proto__ = "scalar"`,
        `__proto__.after_scalar = "4"`,
        `items = [{ __proto__ = { in_array = "5" } }]`,
      ].join("\n") + "\n",
      check: (entries) => {
        const env = asRecord(entries.env, "env");
        assert.equal(env.KEEP, "ok");
        assert.equal(Object.hasOwn(env, "__proto__"), true);
        const envProto = asRecord(env["__proto__"], "env.__proto__");
        assert.equal(envProto.first, "1");
        assert.equal(envProto.second, "2");

        const other = asRecord(entries.other, "other");
        assert.equal(other.A, "1");
        assert.equal(Object.hasOwn(other, "__proto__"), true);
        assert.equal(asRecord(other["__proto__"], "other.__proto__").probe, "3");

        assert.equal(Object.hasOwn(entries, "__proto__"), true);
        assert.equal(asRecord(entries["__proto__"], "overwritten __proto__").after_scalar, "4");

        assert.ok(Array.isArray(entries.items));
        const item0 = asRecord(entries.items[0], "items[0]");
        assert.equal(Object.getPrototypeOf(item0), null);
        assert.equal(Object.hasOwn(item0, "__proto__"), true);
        assert.equal(asRecord(item0["__proto__"], "items[0].__proto__").in_array, "5");
      },
    },
  ];

  for (const item of cases) {
    const entries = parseTomlTableEntries(item.body);
    assertObjectPrototypeUnchanged(before, item.name);
    item.check(entries);
  }
});

test("parseTomlMcpServers keeps __proto__ as an own key in Codex/Grok tables, sub-tables and server names", () => {
  const before = snapshotObjectPrototype();
  const toml = [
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
    `[mcp_servers.__proto__]`,
    `command = "node"`,
    `__proto__.self_probe = "4"`,
    ``,
    `[mcp_servers.__proto__.env]`,
    `__proto__.nested_env_probe = "5"`,
    ``,
    `[mcp_servers.__proto__.headers]`,
    `__proto__.nested_hdr_probe = "6"`,
    ``,
  ].join("\n");

  const servers = parseTomlMcpServers(toml);
  assertObjectPrototypeUnchanged(before, "parseTomlMcpServers tables");

  const x = servers.find((s) => s.name === "x");
  assert.ok(x, "server x must be parsed");
  assert.equal(x.command, "echo");
  assert.deepEqual(x.args, ["hello"]);
  assert.equal(x.enabled, true);
  assert.deepEqual(x.envKeys, ["__proto__", "API_KEY"]);
  assert.deepEqual(x.headerKeys, ["__proto__", "X-Team"]);

  assert.equal(Object.getPrototypeOf(x.rawValues), null);
  assert.equal(Object.hasOwn(x.rawValues, "__proto__"), true);
  assert.equal(asRecord(x.rawValues["__proto__"], "x.rawValues.__proto__").top_probe, "top");

  const xEnv = asRecord(x.rawValues.env, "x.rawValues.env");
  assert.equal(Object.getPrototypeOf(xEnv), null);
  assert.equal(Object.hasOwn(xEnv, "__proto__"), true);
  assert.equal(asRecord(xEnv["__proto__"], "x.env.__proto__").probe_key, "1");
  assert.equal(xEnv.API_KEY, "real-key");

  const xHeaders = asRecord(x.rawValues.http_headers, "x.rawValues.http_headers");
  assert.equal(Object.getPrototypeOf(xHeaders), null);
  assert.equal(Object.hasOwn(xHeaders, "__proto__"), true);
  assert.equal(asRecord(xHeaders["__proto__"], "x.http_headers.__proto__").hdr_probe, "2");
  assert.equal(xHeaders["X-Team"], "core");

  const protoSrv = servers.find((s) => s.name === "__proto__");
  assert.ok(protoSrv, "server __proto__ must be parsed");
  assert.equal(protoSrv.command, "node");
  assert.deepEqual(protoSrv.envKeys, ["__proto__"]);
  assert.deepEqual(protoSrv.headerKeys, ["__proto__"]);
  assert.equal(Object.hasOwn(protoSrv.rawValues, "__proto__"), true);
  assert.equal(asRecord(protoSrv.rawValues["__proto__"], "protoSrv.__proto__").self_probe, "4");
  assert.equal(
    asRecord(asRecord(protoSrv.rawValues.env, "protoSrv.env")["__proto__"], "protoSrv.env.__proto__").nested_env_probe,
    "5",
  );
  assert.equal(
    asRecord(asRecord(protoSrv.rawValues.http_headers, "protoSrv.http_headers")["__proto__"], "protoSrv.http_headers.__proto__").nested_hdr_probe,
    "6",
  );
});

test("parseTomlMcpServers keeps __proto__ as an own key for inline server definitions and sub-table merges", () => {
  const before = snapshotObjectPrototype();
  const toml = [
    `mcp_servers.inline_srv = { command = "echo", __proto__ = { inline_probe = "1" }, env = { __proto__ = "secret", SAFE = "ok" }, http_headers = { __proto__ = "hdr" } }`,
    `mcp_servers.__proto__ = { command = "node", __proto__ = "self" }`,
    `mcp_servers.dotted_deep.__proto__.probe_key = "9"`,
    ``,
    `[mcp_servers.merged]`,
    `command = "echo"`,
    `env = { KEEP = "1" }`,
    ``,
    `[mcp_servers.merged.env]`,
    `__proto__.merged_probe = "2"`,
    ``,
    `[mcp_servers.reverse.env]`,
    `__proto__.rev_probe = "3"`,
    ``,
    `[mcp_servers.reverse]`,
    `command = "echo"`,
    ``,
  ].join("\n");

  const servers = parseTomlMcpServers(toml);
  assertObjectPrototypeUnchanged(before, "parseTomlMcpServers inline and merged");

  const inlineSrv = servers.find((s) => s.name === "inline_srv");
  assert.ok(inlineSrv);
  assert.equal(inlineSrv.canEditEnabled, false);
  assert.equal(Object.getPrototypeOf(inlineSrv.rawValues), null);
  assert.equal(Object.hasOwn(inlineSrv.rawValues, "__proto__"), true);
  assert.equal(asRecord(inlineSrv.rawValues["__proto__"], "inlineSrv.__proto__").inline_probe, "1");
  assert.deepEqual(inlineSrv.envKeys, ["__proto__", "SAFE"]);
  assert.deepEqual(inlineSrv.headerKeys, ["__proto__"]);
  assert.equal(asRecord(inlineSrv.rawValues.env, "inlineSrv.env")["__proto__"], "secret");
  assert.equal(asRecord(inlineSrv.rawValues.http_headers, "inlineSrv.http_headers")["__proto__"], "hdr");

  const inlineProto = servers.find((s) => s.name === "__proto__");
  assert.ok(inlineProto);
  assert.equal(Object.hasOwn(inlineProto.rawValues, "__proto__"), true);
  assert.equal(inlineProto.rawValues["__proto__"], "self");

  const merged = servers.find((s) => s.name === "merged");
  assert.ok(merged);
  assert.deepEqual(merged.envKeys, ["KEEP", "__proto__"]);
  const mergedEnv = asRecord(merged.rawValues.env, "merged.env");
  assert.equal(mergedEnv.KEEP, "1");
  assert.equal(Object.hasOwn(mergedEnv, "__proto__"), true);
  assert.equal(asRecord(mergedEnv["__proto__"], "merged.env.__proto__").merged_probe, "2");

  const reverse = servers.find((s) => s.name === "reverse");
  assert.ok(reverse);
  assert.deepEqual(reverse.envKeys, ["__proto__"]);
  const revEnv = asRecord(reverse.rawValues.env, "reverse.env");
  assert.equal(Object.hasOwn(revEnv, "__proto__"), true);
  assert.equal(asRecord(revEnv["__proto__"], "reverse.env.__proto__").rev_probe, "3");

  const dottedDeep = servers.find((s) => s.name === "dotted_deep");
  assert.ok(dottedDeep);
  assert.equal(dottedDeep.canEditEnabled, false);
});

// Formal verification property test:
// Rule: For every TOML table body or Codex/Grok MCP server configuration containing keys named __proto__
// (bare, quoted, Unicode-escaped, dotted at any depth, in .env/.http_headers/.headers sub-tables, or in
// inline tables), parseTomlTableEntries and parseTomlMcpServers store each __proto__ key as an own property
// with its written value and leave Object.prototype's own properties and descriptors unchanged.
type OracleValue = string | number | boolean | OracleValue[] | Map<string, OracleValue>;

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

function formatTomlOracleValue(val: OracleValue, rng: ReturnType<typeof makeRng>): string {
  if (typeof val === "string") {
    return rng.int(2) === 0 ? `'${val}'` : JSON.stringify(val);
  }
  if (typeof val === "number" || typeof val === "boolean") {
    return String(val);
  }
  if (Array.isArray(val)) {
    return `[${val.map((item) => formatTomlOracleValue(item, rng)).join(", ")}]`;
  }
  const parts: string[] = [];
  for (const [k, v] of val.entries()) {
    parts.push(`${spellKey(k, rng)} = ${formatTomlOracleValue(v, rng)}`);
  }
  return `{ ${parts.join(", ")} }`;
}

function setOraclePath(root: Map<string, OracleValue>, path: string[], value: OracleValue): void {
  let cursor = root;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i];
    const next = cursor.get(seg);
    if (next instanceof Map) {
      cursor = next;
    } else {
      const child = new Map<string, OracleValue>();
      cursor.set(seg, child);
      cursor = child;
    }
  }
  cursor.set(path[path.length - 1], value);
}

function assertMatchesOracle(actual: unknown, expected: OracleValue, context: string): void {
  if (expected instanceof Map) {
    const obj = asRecord(actual, context);
    assert.equal(Object.getPrototypeOf(obj), null, `${context}: expected null-prototype table`);
    assert.deepEqual(
      Object.keys(obj).sort(),
      [...expected.keys()].sort(),
      `${context}: own keys mismatch`,
    );
    for (const [key, expVal] of expected.entries()) {
      assert.equal(Object.hasOwn(obj, key), true, `${context}: missing own key ${key}`);
      assertMatchesOracle(obj[key], expVal, `${context}.${key}`);
    }
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${context}: expected array`);
    assert.equal(actual.length, expected.length, `${context}: array length mismatch`);
    for (let i = 0; i < expected.length; i++) {
      assertMatchesOracle(actual[i], expected[i], `${context}[${i}]`);
    }
    return;
  }
  assert.equal(actual, expected, `${context}: scalar mismatch`);
}

function generateValue(rng: ReturnType<typeof makeRng>, depth: number): OracleValue {
  const kind = rng.int(depth > 0 ? 6 : 4);
  if (kind === 0) return `v_${rng.int(1000)}`;
  if (kind === 1) return rng.int(50) - 10;
  if (kind === 2) return rng.int(2) === 0;
  if (kind === 3) {
    const len = rng.int(3);
    return Array.from({ length: len }, (_, i) => `item_${i}_${rng.int(20)}`);
  }
  if (kind === 5) {
    return [new Map<string, OracleValue>([["__proto__", generateValue(rng, depth - 1)]])];
  }
  const map = new Map<string, OracleValue>();
  const keyPool = ["__proto__", "constructor", "toString", "alpha", "probe_k", "nested"];
  const count = 1 + rng.int(3);
  for (let i = 0; i < count; i++) {
    const k = i === 0 && rng.int(2) === 0 ? "__proto__" : rng.pick(keyPool);
    map.set(k, generateValue(rng, depth - 1));
  }
  return map;
}

function generateTableBody(
  rng: ReturnType<typeof makeRng>,
  allowSubKeys: readonly string[],
  forceProto: boolean,
): { body: string; expected: Map<string, OracleValue> } {
  const expected = new Map<string, OracleValue>();
  const lines: string[] = [];
  const count = 1 + rng.int(5);
  const segPool = ["__proto__", "constructor", "prototype", "toString", ...allowSubKeys];

  for (let i = 0; i < count; i++) {
    const len = 1 + rng.int(3);
    const path = Array.from({ length: len }, () => rng.pick(segPool));
    if (forceProto && i === 0) {
      path[rng.int(len)] = "__proto__";
    }
    const val = generateValue(rng, 1);
    setOraclePath(expected, path, val);
    lines.push(`${path.map((seg) => spellKey(seg, rng)).join(".")} = ${formatTomlOracleValue(val, rng)}`);

    // Exercise dotted write into a just-created inline table or scalar key.
    if (rng.int(3) === 0) {
      const followPath = [...path, "__proto__", `p_${rng.int(20)}`];
      const followVal = `after_${rng.int(100)}`;
      setOraclePath(expected, followPath, followVal);
      lines.push(`${followPath.map((seg) => spellKey(seg, rng)).join(".")} = ${formatTomlOracleValue(followVal, rng)}`);
    }
  }
  return { body: lines.join("\n") + "\n", expected };
}

test("seeded property: parseTomlTableEntries and parseTomlMcpServers keep __proto__ own and leave Object.prototype unchanged (seed 0x50720701, 300 cases)", () => {
  const cases = Math.max(1, Number(process.env.PACKDECK_PROTO_PROP_CASES ?? "300"));
  const rng = makeRng(0x5072_0701);
  const before = snapshotObjectPrototype();

  for (let c = 0; c < cases; c++) {
    const direct = generateTableBody(rng, ["env", "a", "b", "probe_key", "other"], true);
    const parsedDirect = parseTomlTableEntries(direct.body);
    assertObjectPrototypeUnchanged(before, `case ${c} parseTomlTableEntries`);
    assertMatchesOracle(parsedDirect, direct.expected, `case ${c} direct`);

    const serverNames = ["__proto__", "alpha", "billing", "constructor", "my.srv"];
    const serverCount = 1 + rng.int(3);
    const chosenNames: string[] = [];
    while (chosenNames.length < serverCount) {
      const candidate = chosenNames.length === 0 && rng.int(2) === 0 ? "__proto__" : rng.pick(serverNames);
      if (!chosenNames.includes(candidate)) chosenNames.push(candidate);
    }

    const topLevelInline: string[] = [];
    const mcpTableInline: string[] = [];
    const tableParts: string[] = [];
    const expectedServers = new Map<
      string,
      {
        rawValues: Map<string, OracleValue>;
        envKeys: Set<string>;
        headerKeys: Set<string>;
        command?: string;
        enabled?: boolean;
      }
    >();

    for (const name of chosenNames) {
      const rawValues = new Map<string, OracleValue>();
      const envKeys = new Set<string>();
      const headerKeys = new Set<string>();
      const inlineForm = rng.int(4) === 0;
      const cmd = `cmd_${rng.int(100)}`;
      const enabled = rng.int(2) === 0;

      if (inlineForm) {
        const obj = new Map<string, OracleValue>();
        obj.set("command", cmd);
        obj.set("enabled", enabled);
        obj.set("__proto__", generateValue(rng, 1));
        const envMap = new Map<string, OracleValue>([
          ["__proto__", `env_${rng.int(100)}`],
          ["API_KEY", `k_${rng.int(100)}`],
        ]);
        const hdrMap = new Map<string, OracleValue>([
          ["__proto__", `hdr_${rng.int(100)}`],
          ["X-Token", `t_${rng.int(100)}`],
        ]);
        obj.set("env", envMap);
        obj.set("http_headers", hdrMap);
        for (const [k, v] of obj.entries()) rawValues.set(k, v);
        for (const k of envMap.keys()) envKeys.add(k);
        for (const k of hdrMap.keys()) headerKeys.add(k);

        const keySpelling = spellKey(name, rng);
        if (rng.int(2) === 0) {
          topLevelInline.push(`mcp_servers.${keySpelling} = ${formatTomlOracleValue(obj, rng)}`);
        } else {
          mcpTableInline.push(`${keySpelling} = ${formatTomlOracleValue(obj, rng)}`);
        }
        expectedServers.set(name, { rawValues, envKeys, headerKeys, command: cmd, enabled });
        continue;
      }

      const mainBlock = generateTableBody(rng, ["note", "probe_key", "extra"], true);
      const inlineEnvInMain = rng.int(3) === 0
        ? new Map<string, OracleValue>([
            ["MAIN_KEEP", `m_${rng.int(100)}`],
            ["__proto__", `mp_${rng.int(100)}`],
          ])
        : null;
      const inlineHdrInMain = rng.int(3) === 0
        ? new Map<string, OracleValue>([
            ["X-Main", `h_${rng.int(100)}`],
            ["__proto__", `hp_${rng.int(100)}`],
          ])
        : null;
      let mainExtra = "";
      if (inlineEnvInMain) {
        mainBlock.expected.set("env", inlineEnvInMain);
        mainExtra += `env = ${formatTomlOracleValue(inlineEnvInMain, rng)}\n`;
      }
      if (inlineHdrInMain) {
        mainBlock.expected.set("http_headers", inlineHdrInMain);
        mainExtra += `http_headers = ${formatTomlOracleValue(inlineHdrInMain, rng)}\n`;
      }
      mainBlock.expected.set("command", cmd);
      mainBlock.expected.set("enabled", enabled);
      const mainText = `[mcp_servers.${spellKey(name, rng)}]\n${mainBlock.body}${mainExtra}command = ${JSON.stringify(cmd)}\nenabled = ${enabled}\n`;

      const hasEnv = rng.int(3) !== 0;
      const hasHeaders = rng.int(2) === 0;
      const headerSub = rng.int(2) === 0 ? "http_headers" : "headers";
      const envBlock = hasEnv ? generateTableBody(rng, ["API_KEY", "probe_key", "TOKEN"], true) : null;
      const hdrBlock = hasHeaders ? generateTableBody(rng, ["Authorization", "hdr_probe"], true) : null;
      const unmappedBlock = rng.int(2) === 0 ? generateTableBody(rng, ["probe_key"], true) : null;

      const blocksToEmit: string[] = [];
      const reverseOrder = rng.int(3) === 0;
      if (!reverseOrder) blocksToEmit.push(mainText);
      if (envBlock) {
        blocksToEmit.push(`[mcp_servers.${spellKey(name, rng)}.env]\n${envBlock.body}`);
      }
      if (hdrBlock) {
        blocksToEmit.push(`[mcp_servers.${spellKey(name, rng)}.${headerSub}]\n${hdrBlock.body}`);
      }
      if (unmappedBlock) {
        const subName = rng.pick(["oauth", "__proto__"]);
        blocksToEmit.push(`[mcp_servers.${spellKey(name, rng)}.${spellKey(subName, rng)}]\n${unmappedBlock.body}`);
      }
      if (reverseOrder) blocksToEmit.push(mainText);

      // Compute expected rawValues in emission order (matching table block order).
      const applyMain = () => {
        for (const [k, v] of mainBlock.expected.entries()) rawValues.set(k, v);
        if (inlineEnvInMain) for (const k of inlineEnvInMain.keys()) envKeys.add(k);
        if (inlineHdrInMain) for (const k of inlineHdrInMain.keys()) headerKeys.add(k);
      };
      const applyEnv = () => {
        if (!envBlock) return;
        const merged = new Map<string, OracleValue>();
        const prev = rawValues.get("env");
        if (prev instanceof Map) for (const [k, v] of prev.entries()) merged.set(k, v);
        for (const [k, v] of envBlock.expected.entries()) {
          merged.set(k, v);
          envKeys.add(k);
        }
        rawValues.set("env", merged);
      };
      const applyHeaders = () => {
        if (!hdrBlock) return;
        const merged = new Map<string, OracleValue>();
        const prev = rawValues.get("http_headers");
        if (prev instanceof Map) for (const [k, v] of prev.entries()) merged.set(k, v);
        for (const [k, v] of hdrBlock.expected.entries()) {
          merged.set(k, v);
          headerKeys.add(k);
        }
        rawValues.set("http_headers", merged);
      };

      if (!reverseOrder) {
        applyMain();
        applyEnv();
        applyHeaders();
      } else {
        applyEnv();
        applyHeaders();
        applyMain();
      }

      tableParts.push(blocksToEmit.join("\n"));
      expectedServers.set(name, { rawValues, envKeys, headerKeys, command: cmd, enabled });
    }

    const sections: string[] = [];
    if (topLevelInline.length > 0) sections.push(topLevelInline.join("\n") + "\n");
    if (mcpTableInline.length > 0) sections.push(`[mcp_servers]\n${mcpTableInline.join("\n")}\n`);
    if (tableParts.length > 0) sections.push(tableParts.join("\n"));
    const toml = sections.join("\n");
    const parsed = parseTomlMcpServers(toml);
    assertObjectPrototypeUnchanged(before, `case ${c} parseTomlMcpServers`);
    assert.equal(parsed.length, expectedServers.size, `case ${c}: server count mismatch`);

    for (const [name, exp] of expectedServers.entries()) {
      const srv = parsed.find((item) => item.name === name);
      assert.ok(srv, `case ${c}: missing server ${name}`);
      assert.equal(srv.command, exp.command, `case ${c}: command mismatch for ${name}`);
      assert.equal(srv.enabled, exp.enabled, `case ${c}: enabled mismatch for ${name}`);
      assert.deepEqual([...srv.envKeys].sort(), [...exp.envKeys].sort(), `case ${c}: envKeys mismatch for ${name}`);
      assert.deepEqual([...srv.headerKeys].sort(), [...exp.headerKeys].sort(), `case ${c}: headerKeys mismatch for ${name}`);
      assertMatchesOracle(srv.rawValues, exp.rawValues, `case ${c} server ${name}`);
    }
  }
});
