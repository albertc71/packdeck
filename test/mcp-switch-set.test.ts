// Intent: PACK-611 - switching many tool servers together takes one look before and one after the set; each server still
// gets its own approval check, a refused one stops as before, and the results equal switching them one at a time.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { loadApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { loadStashedMcp } from "../src/mcp.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { SWITCH_RECEIPTS_FILE } from "../src/store.ts";
import { scratchFolder } from "./scratch-folder.ts";

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function open(root: string) {
  const homes = defaultHomes(root);
  return openEngine({ home: homes.packdeck, homes, allowRoots: [...entityAllowRoots(homes), ...homes.skillRoots.map((item) => item.path)], registerWithCli: false });
}

// Installed servers in a JSON and a TOML file, and a library pack with two that can be approved and one Packdeck refuses.
function setUp(root: string) {
  const homes = defaultHomes(root);
  write(path.join(root, ".claude.json"), `${JSON.stringify({ mcpServers: {
    github: { command: "github-mcp-server", args: ["stdio"] },
    postgres: { command: "postgres-mcp", args: ["--read-only"] },
    sentry: { type: "http", url: "https://mcp.sentry.dev/mcp" },
  } }, null, 2)}\n`);
  write(path.join(homes.codex, "config.toml"), '# my servers\n[mcp_servers.docs]\ncommand = "docs-server"\n\n[mcp_servers.search]\ncommand = "search-server"\nenabled = false\n\n[mcp_servers.logs]\ncommand = "logs-server"\n');
  const pack = path.join(homes.packdeck, "library", "release-kit");
  const files = path.join(pack, "files");
  write(path.join(files, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "release-kit" }));
  write(path.join(files, "scripts", "changelog.mjs"), "export const ok = true;\n");
  const own = { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/changelog.mjs"] };
  write(path.join(files, ".mcp.json"), JSON.stringify({ mcpServers: { changelog: own, tags: { ...own, env: { MODE: "tags" } }, runner: { command: "npx", args: ["-y", "some-package"] } } }));
  write(path.join(pack, "pack.json"), JSON.stringify({ id: "release-kit", source: files, author: "dev", commit: null, branch: null, defaultBranch: null, skills: [], installedPluginNames: [] }));
}

type Item = { id: string; enabled: boolean; approvalHash?: string };
type Engine = ReturnType<typeof open>;

// Every file with its bytes, with the folder's own path and the times of writing left out. History is left out too: it
// keeps one line for a set and one for each single switch.
function files(root: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name === SWITCH_RECEIPTS_FILE) continue;
    const file = path.join(entry.parentPath, entry.name);
    found[path.relative(root, file)] = fs.readFileSync(file, "utf8")
      .replaceAll(JSON.stringify(root).slice(1, -1), "ROOT").replaceAll(root, "ROOT")
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME");
  }
  return found;
}

function oneAtATime(engine: Engine, items: Item[]) {
  const effects = new Set<string>(), errors: Array<{ id: string; error: string }> = [], results: Array<{ id: string; changed: boolean }> = [], undoable = new Set<string>();
  for (const { id, enabled, approvalHash } of items) {
    try {
      const done = engine.toggleMcpServer(id, enabled, undefined, approvalHash);
      results.push({ id: done.mcp.id, changed: done.changed });
      for (const effect of done.effects) effects.add(effect);
      for (const key of Object.keys(done.undoKeys)) undoable.add(key);
    } catch (error) {
      errors.push({ id, error: (error as Error).message });
    }
  }
  return { results, effects: [...effects], errors, undoable: [...undoable].sort() };
}

test("bounded check: a set of servers switched together leaves what switching them one at a time leaves", (t) => {
  const base = scratchFolder(t, "packdeck-mcp-set-");
  const roots = [path.join(base, "one"), path.join(base, "set")];
  const start = path.join(base, "start");
  const reset = (root: string) => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.cpSync(start, root, { recursive: true });
    // The ownership record names each settings file by its full path.
    const record = path.join(defaultHomes(root).packdeck, "disabled-mcp.json");
    fs.writeFileSync(record, fs.readFileSync(record, "utf8").replaceAll(JSON.stringify(start).slice(1, -1), () => JSON.stringify(root).slice(1, -1)));
  };
  setUp(start);
  const seed = open(start);
  const idOf = (name: string) => seed.mcpServers().find((server) => server.name === name)!.id;
  const hash = seed.mcpServers().find((server) => server.name === "changelog")!.approvalHash!;
  const runner = seed.mcpServers().find((server) => server.name === "runner")!;
  assert.equal(runner.approvalStatus, "refused");
  const [github, postgres, docs, search, changelog, sentry, logs] = ["github", "postgres", "docs", "search", "changelog", "sentry", "logs"].map(idOf);
  // Two servers are already off through Packdeck when a set starts.
  for (const id of [sentry, logs]) assert.ok(seed.toggleMcpServer(id, false).changed);
  const actions: Item[] = [
    { id: github, enabled: false }, { id: github, enabled: true }, { id: postgres, enabled: false },
    { id: docs, enabled: false }, { id: docs, enabled: true }, { id: search, enabled: true },
    { id: changelog, enabled: true, approvalHash: hash }, { id: changelog, enabled: true, approvalHash: "0".repeat(64) }, { id: changelog, enabled: false },
    { id: runner.id, enabled: true, approvalHash: runner.approvalHash! }, { id: "claude-json:mcp:gone", enabled: false },
    { id: sentry, enabled: true }, { id: sentry, enabled: false }, { id: logs, enabled: true }, { id: logs, enabled: false },
  ];
  // Every set of up to two actions, and every set of three from the five where one switch can change what the next finds.
  const again = [0, 1, 6, 8, 9].map((index) => actions[index]);
  const sets: Item[][] = [
    ...actions.map((a) => [a]),
    ...actions.flatMap((a) => actions.map((b) => [a, b])),
    ...again.flatMap((a) => again.flatMap((b) => again.map((c) => [a, b, c]))),
  ];
  assert.equal(sets.length, 15 + 225 + 125);
  for (const items of sets) {
    roots.forEach(reset);
    const one = oneAtATime(open(roots[0]), items);
    const engine = open(roots[1]);
    // Each key holds its own root's paths, so the two sides share only which servers Undo can take back.
    const { undoKeys, ...set } = engine.toggleMcpServersMany(items);
    const what = JSON.stringify(items.map(({ id, enabled }) => [id, enabled]));
    const plain = (value: unknown) => JSON.stringify(value).replaceAll(JSON.stringify(roots[0]).slice(1, -1), "ROOT").replaceAll(JSON.stringify(roots[1]).slice(1, -1), "ROOT");
    assert.equal(plain({ ...set, results: set.results.map(({ mcp, changed }) => ({ id: mcp.id, changed })), undoable: Object.keys(undoKeys).sort() }), plain(one), what);
    assert.deepEqual(files(roots[1]), files(roots[0]), what);
    // Every changed server is described as the library lists it after the set.
    const now = engine.mcpServers();
    for (const { mcp, changed } of set.results) if (changed) assert.deepEqual(mcp, now.find((server) => server.id === mcp.id) ?? mcp, what);
  }
});

test("a refused server and a wrong approval stop only themselves in a set", (t) => {
  const root = scratchFolder(t, "packdeck-mcp-set-");
  setUp(root);
  const engine = open(root);
  const server = (name: string) => engine.mcpServers().find((item) => item.name === name)!;
  const set = engine.toggleMcpServersMany([
    { id: server("github").id, enabled: false },
    { id: server("runner").id, enabled: true, approvalHash: server("runner").approvalHash! },
    { id: server("changelog").id, enabled: true, approvalHash: "0".repeat(64) },
    { id: server("tags").id, enabled: true, approvalHash: server("tags").approvalHash! },
    { id: server("docs").id, enabled: false },
  ]);
  assert.deepEqual(set.errors.map(({ id }) => id), [server("runner").id, server("changelog").id]);
  assert.match(set.errors[0].error, /cannot approve refused MCP server runner/);
  assert.match(set.errors[1].error, /changed since it was shown/);
  const homes = defaultHomes(root);
  assert.deepEqual(loadApprovals(homes.packdeck).map(({ id }) => id), [server("tags").id]);
  assert.deepEqual(loadStashedMcp(homes.packdeck).map(({ serverKey }) => serverKey), ["github", "docs"]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(root, ".claude.json"), "utf8")).mcpServers), ["postgres", "sentry"]);
});

// Intent: a fixed bug - mcp on and off passed over the agent named. A server is switched for that agent only, or not at all.
// A library server's yes counts for every agent.
test("a library server named with one agent keeps its yes as it is, alone and in a set", (t) => {
  const root = scratchFolder(t, "packdeck-mcp-set-");
  setUp(root);
  const engine = open(root);
  const server = () => engine.mcpServers().find((item) => item.name === "changelog")!;
  const { id, approvalHash } = server();
  const error = `library MCP server ${id} has one yes for every agent, so it cannot be switched for claude alone; nothing was changed`;
  for (const [enabled, status] of [[true, "needs-yes"], [false, "allowed"]] as const) {
    if (!enabled) engine.toggleMcpServer(id, true, undefined, approvalHash);
    const before = files(root);
    assert.throws(() => engine.toggleMcpServer(id, enabled, "claude", approvalHash), { message: error });
    assert.deepEqual(engine.toggleMcpServersMany([{ id, enabled, harness: "claude", approvalHash }]).errors, [{ id, error }]);
    assert.equal(server().approvalStatus, status);
    assert.deepEqual(files(root), before);
  }
});

test("a set of servers takes one look before it and one after it, however many it holds", (t: TestContext) => {
  const root = scratchFolder(t, "packdeck-mcp-set-");
  setUp(root);
  const engine = open(root);
  // Only a look at all the servers lists the library's folder.
  const library = path.join(defaultHomes(root).packdeck, "library");
  let looks = 0;
  const list = fs.readdirSync;
  t.mock.method(fs, "readdirSync", ((dir: never, ...rest: never[]) => {
    if (String(dir) === library) looks++;
    return list(dir, ...rest);
  }) as typeof fs.readdirSync);
  const during = (work: () => unknown) => { looks = 0; work(); return looks; };
  const look = during(() => engine.mcpServers());
  assert.ok(look > 0);
  const ids = ["github", "postgres", "sentry", "docs"].map((name) => engine.mcpServers().find((server) => server.name === name)!.id);
  for (const enabled of [false, true]) {
    let changed = 0;
    assert.equal(during(() => { changed = engine.toggleMcpServersMany(ids.map((id) => ({ id, enabled }))).results.filter((result) => result.changed).length; }), 2 * look);
    assert.equal(changed, 4);
  }
});

test("servers already switched are reported as switched when the look after the set fails", (t) => {
  const root = scratchFolder(t, "packdeck-mcp-set-");
  setUp(root);
  const engine = open(root);
  const id = (name: string) => engine.mcpServers().find((server) => server.name === name)!.id;
  const items = [{ id: id("github"), enabled: false }, { id: id("docs"), enabled: false }];
  const { packdeck } = defaultHomes(root);
  const library = path.join(packdeck, "library");
  const list = fs.readdirSync;
  t.mock.method(fs, "readdirSync", ((dir: never, ...rest: never[]) => {
    // Both servers are off by now, so only the look after the set gets here.
    if (String(dir) === library && loadStashedMcp(packdeck).length === 2) throw new Error("the library folder went away");
    return list(dir, ...rest);
  }) as typeof fs.readdirSync);
  const set = engine.toggleMcpServersMany(items);
  assert.throws(() => engine.mcpServers(), /went away/);
  assert.deepEqual(set.errors, []);
  assert.deepEqual(set.results.map(({ mcp, changed }) => [mcp.id, changed]), items.map((item) => [item.id, true]));
  assert.deepEqual(set.effects, ["Claude Code: run /reload-plugins", "Codex: start a new session"]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(root, ".claude.json"), "utf8")).mcpServers), ["postgres", "sentry"]);
});
