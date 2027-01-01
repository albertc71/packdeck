import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { scanNativePlugins } from "../src/native-plugins.ts";
import { defaultHomes } from "../src/paths.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";

const passesThrough = process.platform === "win32" && "Windows lets a path pass through a folder it may not list";

function closed(folders: string[], check: () => void): void {
  const inner = [...folders].sort((a, b) => b.length - a.length);
  const reopen: Array<() => void> = [];
  try {
    for (const folder of inner) reopen.unshift(denyRead(folder));
    check();
  } finally {
    for (const open of reopen) open();
  }
}

const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const SECRET = "SK_TEST_SECRET_SENTINEL_9f8e7d6c";

function makeTemp(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-native-plugins-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function writeText(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function snapshotTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).replaceAll("\\", "/");
      if (entry.isSymbolicLink()) {
        out.set(rel, `link:${fs.readlinkSync(full)}`);
      } else if (entry.isDirectory()) {
        out.set(rel, "dir");
        walk(full);
      } else {
        out.set(rel, `file:${fs.readFileSync(full, "utf8")}`);
      }
    }
  };
  walk(root);
  return out;
}

function seedAllAgents(root: string) {
  const homes = defaultHomes(root);

  // Claude Code: enabledPlugins + installed_plugins.json v2 + skills-dir plugin + Packdeck-generated pd-*
  const claudeAlphaPath = path.join(homes.claude, "plugins", "cache", "acme", "alpha", "1.2.0");
  writeJson(path.join(claudeAlphaPath, ".claude-plugin", "plugin.json"), {
    name: "alpha",
    version: "1.2.0",
    description: "Third-party Claude helper",
  });
  writeText(path.join(claudeAlphaPath, "skills", "shared-skill", "SKILL.md"), "---\nname: shared-skill\n---\n");
  writeText(path.join(claudeAlphaPath, "agents", "reviewer.md"), "# Reviewer\n");
  writeText(path.join(claudeAlphaPath, "commands", "audit.md"), "# Audit\n");
  writeJson(path.join(claudeAlphaPath, "hooks", "hooks.json"), {
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `echo ${SECRET}` }] }],
    },
  });
  writeJson(path.join(claudeAlphaPath, ".mcp.json"), {
    mcpServers: {
      "acme-db": {
        command: "node",
        args: ["server.js", "--token", SECRET],
        env: { API_KEY: SECRET },
        headers: { Authorization: `Bearer ${SECRET}` },
      },
    },
  });

  const claudeDisabledPath = path.join(homes.claude, "plugins", "cache", "acme", "beta", "0.4.0");
  writeJson(path.join(claudeDisabledPath, ".claude-plugin", "plugin.json"), {
    name: "beta",
    version: "0.4.0",
  });

  const skillsDirPlugin = path.join(homes.claude, "skills", "gamma-pack");
  writeJson(path.join(skillsDirPlugin, ".claude-plugin", "plugin.json"), {
    name: "gamma",
    version: "2.0.0",
  });
  writeText(path.join(skillsDirPlugin, "skills", "gamma-tool", "SKILL.md"), "---\nname: gamma-tool\n---\n");

  writeJson(path.join(homes.claude, "settings.json"), {
    enabledPlugins: {
      "alpha@acme": true,
      "beta@acme": false,
      "pd-daily@packdeck": true,
      "missing-ref@acme": true,
    },
    extraKnownMarketplaces: {
      packdeck: { source: { source: "directory", path: path.join(homes.packdeck, "generated", "marketplace") } },
    },
  });
  writeJson(path.join(homes.claude, "plugins", "installed_plugins.json"), {
    version: 2,
    plugins: {
      "alpha@acme": [{ scope: "user", installPath: claudeAlphaPath, version: "1.2.0" }],
      "beta@acme": [{ scope: "project", installPath: claudeDisabledPath, version: "0.4.0", projectPath: path.join(root, "proj") }],
      "missing-ref@acme": [{ scope: "user", installPath: path.join(homes.claude, "plugins", "cache", "acme", "gone", "1.0.0") }],
    },
  });

  // Codex: config.toml + plugins/cache with both 0.9.0 and 0.10.0 so numeric sorting picks 0.10.0
  const codexCacheOld = path.join(homes.codex, "plugins", "cache", "community", "codex-lint", "0.9.0");
  writeJson(path.join(codexCacheOld, ".codex-plugin", "plugin.json"), {
    name: "codex-lint",
    version: "0.9.0",
  });
  const codexCache = path.join(homes.codex, "plugins", "cache", "community", "codex-lint", "0.10.0");
  writeJson(path.join(codexCache, ".codex-plugin", "plugin.json"), {
    name: "codex-lint",
    version: "0.10.0",
  });
  writeText(path.join(codexCache, "skills", "lint-check", "SKILL.md"), "---\nname: lint-check\n---\n");
  writeText(
    path.join(homes.codex, "config.toml"),
    [
      '[plugins."codex-lint@community"]',
      "enabled = true",
      "",
      '[plugins."codex-off@community"]',
      "enabled = false",
      "",
      '[plugins."pd-work@packdeck"]',
      "enabled = true",
      "",
    ].join("\n"),
  );

  // Grok Build: $GROK_HOME/plugins + real [plugins] enabled/disabled arrays in config.toml
  const grokPlugin = path.join(homes.grok, "plugins", "grok-helper");
  writeJson(path.join(grokPlugin, ".grok-plugin", "plugin.json"), {
    name: "grok-helper",
    version: "1.0.1",
  });
  writeText(path.join(grokPlugin, "skills", "fast-search", "SKILL.md"), "---\nname: fast-search\n---\n");
  const grokOffPlugin = path.join(homes.grok, "plugins", "grok-muted");
  writeJson(path.join(grokOffPlugin, "plugin.json"), { name: "grok-muted" });
  writeText(path.join(homes.grok, "config.toml"), '[plugins]\nenabled = ["grok-helper"]\ndisabled = ["grok-muted"]\n');

  // Antigravity: config.json + plugins/
  const agyPlugin = path.join(homes.gemini, "plugins", "agy-companion");
  writeJson(path.join(agyPlugin, "plugin.json"), {
    name: "agy-companion",
    version: "3.0.0",
    description: "Antigravity helper plugin",
  });
  writeJson(path.join(agyPlugin, "mcp_config.json"), {
    mcpServers: {
      "agy-tools": {
        command: "npx",
        env: { TOKEN: SECRET },
      },
    },
  });
  writeJson(path.join(homes.gemini, "config.json"), {
    plugins: {
      "agy-companion": { enabled: true },
      "agy-disabled": { enabled: false },
    },
  });

  // Packdeck local pack, installed agent, and profile that overlaps with alpha@acme (skill + agent)
  const localPack = path.join(root, "local-pack");
  writeText(path.join(localPack, "skills", "shared-skill", "SKILL.md"), "---\nname: shared-skill\ndescription: demo\n---\n");
  writeText(path.join(homes.claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: code reviewer\n---\n# Reviewer\n");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const added = engine.add(localPack);
  const reviewerAgent = engine.agents().find((a) => a.name === "reviewer");
  assert.ok(reviewerAgent, "expected installed reviewer agent");
  engine.createProfile("Daily");
  engine.addToProfile("Daily", added.id, "shared-skill");
  engine.addToProfile("Daily", reviewerAgent.packId, undefined, reviewerAgent.relativePath, {
    kind: "agent",
    memberId: reviewerAgent.id,
    memberName: reviewerAgent.name,
  });

  return { homes, engine };
}

// The ask: the list reads a Grok Build terminal plugin's manifest in Grok Build's own order. The order, the lookup for a
// file and the stop at a broken one are load_manifest's in xai-grok-agent/src/plugins/manifest.rs (xai-org/grok-build);
// it never looks in .codex-plugin.
test("a Grok Build plugin is listed by the first manifest Grok Build finds, for every mix of manifests", (t) => {
  const homes = defaultHomes(makeTemp(t));
  const places = ["plugin.json", ".grok-plugin/plugin.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"];
  const states = ["absent", "sound", "broken", "folder"] as const;
  const mixes = states.flatMap((a) => states.flatMap((b) => states.flatMap((c) => states.map((d) => [a, b, c, d]))));
  const expected = mixes.map((mix, index) => {
    const folder = `mix-${index}`;
    const plugin = path.join(homes.grok, "plugins", folder);
    writeText(path.join(plugin, "commands", "draft-notes.md"), "Draft the release notes.\n");
    for (const [at, state] of mix.entries()) {
      const file = path.join(plugin, ...places[at].split("/"));
      if (state === "sound") writeJson(file, { name: `named-${at}`, version: `${at}.0.0`, mcpServers: { [`server-${at}`]: { command: "node" } } });
      if (state === "broken") writeText(file, `{ "name": "named-${at}",`);
      if (state === "folder") fs.mkdirSync(file, { recursive: true });
    }
    const first = [0, 1, 2].find((at) => mix[at] === "sound" || mix[at] === "broken");
    if (first === undefined) return [folder, folder, undefined, [], []];
    if (mix[first] === "broken") return [folder, folder, undefined, [], [`Invalid JSON in ${places[first]}`]];
    return [folder, `named-${first}`, `${first}.0.0`, [`server-${first}`], []];
  });
  const listed = new Map(scanNativePlugins(homes, homes.packdeck).plugins.map((plugin) => [plugin.pluginId, plugin]));
  assert.equal(listed.size, 256);
  for (const [index, row] of expected.entries()) {
    const plugin = listed.get(`mix-${index}`)!;
    assert.deepEqual([plugin.pluginId, plugin.name, plugin.version, plugin.parts.mcpServers, plugin.warnings], row, mixes[index].join(", "));
  }
});

// Bounded check for Codex's manifest order (find_plugin_manifest_path in openai/codex and codex-cli 0.180.0):
// root plugin.json wins only when it declares an Agent Plugins $schema (stopping on an unsupported schema version
// or non-regular root entry), otherwise unrelated/non-JSON root plugin.json falls through to .codex-plugin,
// .claude-plugin and .cursor-plugin in order, stopping on broken JSON or non-regular entries and ignoring foreign folders.
test("a Codex plugin is listed by the first manifest Codex reads, for every mix of manifests", (t) => {
  const homes = defaultHomes(makeTemp(t));
  const supportedSchema = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
  const unsupportedSchema = "https://agent-plugins.org/schemas/9.9.9/plugin.schema.json";
  const rootStates = ["absent", "agent-supported", "agent-unsupported", "plain", "broken", "folder"] as const;
  const hiddenStates = ["absent", "sound", "broken", "folder"] as const;
  const foreignStates = ["absent", "sound"] as const;
  const hiddenPlaces = [".codex-plugin/plugin.json", ".claude-plugin/plugin.json", ".cursor-plugin/plugin.json"] as const;

  const mixes = rootStates.flatMap((rootState) =>
    hiddenStates.flatMap((codexState) =>
      hiddenStates.flatMap((claudeState) =>
        hiddenStates.flatMap((cursorState) =>
          foreignStates.map((foreignState) => ({
            rootState,
            codexState,
            claudeState,
            cursorState,
            foreignState,
          })),
        ),
      ),
    ),
  );
  assert.equal(mixes.length, 768);

  const expected = mixes.map((mix, index) => {
    // Split across six marketplaces so each stays well below MAX_DIR_ENTRIES (500).
    const market = `mkt-${Math.floor(index / 128)}`;
    const folder = `mix-${index}`;
    const pluginId = `${folder}@${market}`;
    const plugin = path.join(homes.codex, "plugins", "cache", market, folder);
    fs.mkdirSync(plugin, { recursive: true });

    const rootFile = path.join(plugin, "plugin.json");
    if (mix.rootState === "agent-supported") {
      writeJson(rootFile, {
        $schema: supportedSchema,
        name: "named-root",
        version: "9.0.0",
        description: "agent root",
        skills: "./ignored-root-skills/",
        hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo no" }] }] },
        mcpServers: { "server-root": { command: "node" } },
      });
      writeText(path.join(plugin, "ignored-root-skills", "root-only-skill", "SKILL.md"), "---\nname: root-only-skill\n---\n");
    } else if (mix.rootState === "agent-unsupported") {
      writeJson(rootFile, { $schema: unsupportedSchema, name: "named-unsup", version: "9.9.9" });
    } else if (mix.rootState === "plain") {
      writeJson(rootFile, { name: "named-plain", version: "0.5.0", mcpServers: { "server-plain": { command: "node" } } });
    } else if (mix.rootState === "broken") {
      writeText(rootFile, '{ "name": "named-broken",');
    } else if (mix.rootState === "folder") {
      fs.mkdirSync(rootFile, { recursive: true });
    }

    const hiddenList = [mix.codexState, mix.claudeState, mix.cursorState] as const;
    for (const [at, state] of hiddenList.entries()) {
      const file = path.join(plugin, ...hiddenPlaces[at].split("/"));
      if (state === "sound") {
        writeJson(file, {
          name: `named-${at}`,
          version: `${at + 1}.0.0`,
          description: `desc-${at}`,
          mcpServers: { [`server-${at}`]: { command: "node" } },
        });
      } else if (state === "broken") {
        writeText(file, `{ "name": "named-${at}",`);
      } else if (state === "folder") {
        fs.mkdirSync(file, { recursive: true });
      }
    }

    if (mix.foreignState === "sound") {
      for (const foreign of [".grok-plugin", ".antigravity-plugin", ".gemini-plugin"]) {
        writeJson(path.join(plugin, foreign, "plugin.json"), {
          name: `named-${foreign}`,
          version: "8.0.0",
          mcpServers: { [`server-${foreign}`]: { command: "node" } },
        });
      }
    }

    const noHooks = { count: 0, events: [] as string[] };
    if (mix.rootState === "folder") return [pluginId, folder, undefined, undefined, [], noHooks, [], []];
    if (mix.rootState === "agent-supported") return [pluginId, "named-root", "9.0.0", "agent root", [], noHooks, [], []];
    if (mix.rootState === "agent-unsupported") {
      return [pluginId, folder, undefined, undefined, [], noHooks, [], [`Unsupported Agent Plugins schema in plugin.json: ${unsupportedSchema}`]];
    }
    const first = hiddenList.findIndex((state) => state !== "absent");
    if (first === -1) return [pluginId, folder, undefined, undefined, [], noHooks, [], []];
    if (hiddenList[first] === "folder") return [pluginId, folder, undefined, undefined, [], noHooks, [], []];
    if (hiddenList[first] === "broken") {
      return [pluginId, folder, undefined, undefined, [], noHooks, [], [`Invalid JSON in ${hiddenPlaces[first]}`]];
    }
    return [pluginId, `named-${first}`, `${first + 1}.0.0`, `desc-${first}`, [], noHooks, [`server-${first}`], []];
  });

  const report = scanNativePlugins(homes, homes.packdeck);
  assert.deepEqual(report.warnings, []);
  const listed = new Map(report.plugins.map((plugin) => [plugin.pluginId, plugin]));
  assert.equal(listed.size, 768);
  for (const [index, row] of expected.entries()) {
    const pluginId = row[0] as string;
    const plugin = listed.get(pluginId)!;
    assert.deepEqual(
      [plugin.pluginId, plugin.name, plugin.version, plugin.description, plugin.parts.skills, plugin.parts.hooks, plugin.parts.mcpServers, plugin.warnings],
      row,
      JSON.stringify(mixes[index]),
    );
  }
});

// The ask: the list names the tool servers in an Agent Plugins mcp.json for each agent that loads that format. Every row
// was read off codex-cli 0.180.0 (mcp list) and agy 1.6.4 (plugin validate) for the same mix of files, but for one: agy
// follows a link out of the plugin, where Packdeck never reads. Claude Code and Grok Build do not load the format.
// A file the agent would look at but whose servers are not listed is named in a warning (VISION.md: failures are named, never guessed).
test("tool servers in mcp.json are listed exactly when the agent reads that file, for every mix of manifest and mcp.json", (t) => {
  const root = makeTemp(t);
  const homes = defaultHomes(root);
  const reads: Record<string, Record<string, string[]>> = {
    codex: { "root 1.0": ["1.0"], "own beside root 1.0": ["1.0"] },
    antigravity: {
      "root 1.0": ["1.0", "no schema", "extra field", "link"],
      "own 1.0": ["1.0", "no schema", "extra field", "link"],
      "root 1.1": ["1.1", "no schema"],
    },
    claude: {},
    grok: {},
  };
  const agents = {
    codex: { own: ".codex-plugin", folder: (name: string) => path.join(homes.codex, "plugins", "cache", "mkt", name, "1.0.0") },
    antigravity: { own: ".antigravity-plugin", folder: (name: string) => path.join(homes.gemini, "plugins", name) },
    claude: { own: ".claude-plugin", folder: (name: string) => path.join(homes.claude, "plugins", "cache", "mkt", name, "1.0.0") },
    grok: { own: ".grok-plugin", folder: (name: string) => path.join(homes.grok, "plugins", name) },
  };
  const schema = (version: string, file: string) => ({ $schema: `https://agent-plugins.org/schemas/${version}.0/${file}.schema.json` });
  const plain = { name: "linear-work", version: "1.0.0" };
  const manifests: Record<string, { root?: object; own?: object }> = {
    "root 1.0": { root: { ...schema("1.0", "plugin"), ...plain } },
    "root 1.1": { root: { ...schema("1.1", "plugin"), ...plain } },
    "root 9.9": { root: { ...schema("9.9", "plugin"), ...plain } },
    "root plain": { root: plain },
    "own beside root 1.0": { root: { ...schema("1.0", "plugin"), ...plain }, own: plain },
    "own 1.0": { own: { ...schema("1.0", "plugin"), ...plain } },
    "own beside plain root": { root: plain, own: plain },
  };
  const servers = { linear: { type: "stdio", command: "node", args: ["server.js"], env: { LINEAR_KEY: SECRET } } };
  const outside = path.join(root, "outside-mcp.json");
  writeJson(outside, { ...schema("1.0", "mcp"), mcpServers: servers });
  const links: Record<string, string> = canLinkFiles(t, root)
    ? { link: "shared.json", "link to a folder": "servers", "link to nothing": "gone.json", "link to itself": "mcp.json", "link out": outside }
    : {};
  const files: Record<string, unknown> = {
    absent: undefined,
    "1.0": { ...schema("1.0", "mcp"), mcpServers: servers },
    "1.1": { ...schema("1.1", "mcp"), mcpServers: servers },
    "9.9": { ...schema("9.9", "mcp"), mcpServers: servers },
    "no schema": { mcpServers: servers },
    "extra field": { ...schema("1.0", "mcp"), mcpServers: servers, note: "team servers" },
    "no server map": { ...schema("1.0", "mcp"), ...servers },
    broken: "{ nope",
    folder: undefined,
    ...links,
  };

  const installed: Record<string, unknown> = {};
  const cases = Object.entries(agents).flatMap(([agent, { own, folder }]) =>
    Object.entries(manifests).flatMap(([manifest, declared]) =>
      Object.entries(files).map(([file, content]) => {
        const name = `${manifest} ${file}`.replace(/[ .]/g, "-");
        const plugin = folder(name);
        fs.mkdirSync(plugin, { recursive: true });
        if (declared.root) writeJson(path.join(plugin, "plugin.json"), declared.root);
        if (declared.own) writeJson(path.join(plugin, own, "plugin.json"), declared.own);
        const target = path.join(plugin, "mcp.json");
        if (file === "folder") fs.mkdirSync(target);
        else if (links[file]) {
          writeJson(path.join(plugin, "shared.json"), files["1.0"]);
          fs.mkdirSync(path.join(plugin, "servers"));
          fs.symlinkSync(links[file], target);
        } else if (typeof content === "string") writeText(target, content);
        else if (content) writeJson(target, content);
        const pluginId = agent === "codex" || agent === "claude" ? `${name}@mkt` : name;
        if (agent === "claude") installed[pluginId] = [{ scope: "user", installPath: plugin, version: "1.0.0" }];
        const read = reads[agent][manifest];
        const listed = read?.includes(file) ?? false;
        return { id: `${agent}:${pluginId}`, servers: listed ? ["linear"] : [], skipped: Boolean(read) && !listed && file !== "absent" };
      }),
    ),
  );
  writeJson(path.join(homes.claude, "plugins", "installed_plugins.json"), { version: 2, plugins: installed });

  const report = scanNativePlugins(homes, homes.packdeck);
  assert.equal(JSON.stringify(report).includes(SECRET), false);
  const plugins = new Map(report.plugins.map((plugin) => [plugin.id, plugin]));
  assert.equal(plugins.size, cases.length);
  for (const { id, servers: names, skipped } of cases) {
    const { parts, warnings } = plugins.get(id)!;
    assert.deepEqual([parts.mcpServers, warnings.some((warning) => warning.includes(" mcp.json"))], [names, skipped], id);
  }
});

test("each agent lists MCP names and file warnings only from the sources it selects for the plugin", (t) => {
  const homes = defaultHomes(makeTemp(t));
  const pluginSchema = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
  const mcpSchema = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";
  const server = { command: "node", args: ["server.js", SECRET] };
  const inline = { "from-inline": server };
  const files = [".mcp.json", "mcp_config.json", "codex-mcp.json", "mcp.json"] as const;
  const serverNames = ["from-dot", "from-native", "from-explicit", "from-portable"] as const;
  type Source = (typeof files)[number] | "inline";
  type Layout = [label: string, manifest: string | undefined, fields: object, sources: Source[]];
  const layouts = {
    // Claude loads its default plus manifest declarations; Grok's path replaces the default, but inline data does not.
    claude: [
      ["default", ".claude-plugin/plugin.json", {}, [".mcp.json"]],
      ["mixed", ".claude-plugin/plugin.json", { mcpServers: ["./codex-mcp.json", inline, "./.mcp.json"] }, [".mcp.json", "codex-mcp.json", "inline"]],
      ["foreign", "plugin.json", { $schema: pluginSchema, mcpServers: inline }, [".mcp.json"]],
    ],
    grok: [
      ["default", undefined, {}, [".mcp.json"]],
      ["inline", ".grok-plugin/plugin.json", { mcpServers: inline }, [".mcp.json", "inline"]],
      ["explicit", ".grok-plugin/plugin.json", { mcpServers: "./codex-mcp.json" }, ["codex-mcp.json"]],
      ["rejected", ".grok-plugin/plugin.json", { name: "Not a slug", mcpServers: inline }, []],
      ["rejected-convention", undefined, {}, []],
    ],
    // codex-cli mcp list and agy plugin validate select portable mcp.json instead of legacy sources.
    codex: [
      ["default", ".codex-plugin/plugin.json", {}, [".mcp.json"]],
      ["inline", ".codex-plugin/plugin.json", { mcpServers: inline }, ["inline"]],
      ["generated-layout", ".codex-plugin/plugin.json", { mcpServers: "./codex-mcp.json" }, ["codex-mcp.json"]],
      ["bare-path", ".codex-plugin/plugin.json", { mcpServers: "codex-mcp.json" }, [".mcp.json"]],
      ["empty-path", ".codex-plugin/plugin.json", { mcpServers: "" }, [".mcp.json"]],
      ["root-path", ".codex-plugin/plugin.json", { mcpServers: "./" }, [".mcp.json"]],
      ["rooted-path", ".codex-plugin/plugin.json", { mcpServers: ".//codex-mcp.json" }, [".mcp.json"]],
      ["path-with-parent", ".codex-plugin/plugin.json", { mcpServers: "./subdir/../codex-mcp.json" }, [".mcp.json"]],
      ["escaping-path", ".codex-plugin/plugin.json", { mcpServers: "./../codex-mcp.json" }, [".mcp.json"]],
      ["claude-array", ".claude-plugin/plugin.json", { mcpServers: ["./codex-mcp.json", inline] }, [".mcp.json"]],
      ["explicit-portable-filename", ".codex-plugin/plugin.json", { mcpServers: "./mcp.json" }, ["mcp.json"]],
      ["portable", "plugin.json", { $schema: pluginSchema, mcpServers: "./codex-mcp.json" }, ["mcp.json"]],
      ["unsupported", "plugin.json", { $schema: pluginSchema.replace("1.0.0", "9.9.9") }, []],
      ["no-manifest", undefined, {}, []],
    ],
    antigravity: [
      ["default", "plugin.json", { mcpServers: "./codex-mcp.json" }, ["mcp_config.json"]],
      ["portable", "plugin.json", { $schema: pluginSchema, mcpServers: inline }, ["mcp.json"]],
      ["rejected", "plugin.json", { disabled: "no" }, []],
      ["no-manifest", undefined, {}, []],
    ],
  } satisfies Record<string, Layout[]>;
  const states = ["absent", "valid", "malformed"] as const;
  const mixes = states.flatMap((a) => states.flatMap((b) => states.flatMap((c) => states.map((d) => [a, b, c, d]))));
  const installed: Record<string, unknown> = {};
  const expected = new Map<string, { names: string[]; warnings: string[] }>();
  for (const [agent, formats] of Object.entries(layouts)) {
    for (const [label, manifest, fields, sources] of formats) {
      for (const [index, states] of mixes.entries()) {
        const name = `${label === "rejected-convention" ? "x".repeat(65) : label}-${index}`;
        const market = `${label}-market`;
        const folder = agent === "claude" ? path.join(homes.claude, "plugins", "cache", market, name, "1.0.0")
          : agent === "codex" ? path.join(homes.codex, "plugins", "cache", market, name, "1.0.0")
            : path.join(agent === "grok" ? homes.grok : homes.gemini, "plugins", name);
        const id = agent === "claude" || agent === "codex" ? `${name}@${market}` : name;
        fs.mkdirSync(folder, { recursive: true });
        if (manifest) writeJson(path.join(folder, manifest), { name, ...fields });
        if (agent === "claude") installed[id] = [{ scope: "user", installPath: folder, version: "1.0.0" }];
        const names = new Set<string>();
        const warnings = label === "unsupported" ? ["Unsupported Agent Plugins schema in plugin.json: https://agent-plugins.org/schemas/9.9.9/plugin.schema.json"] : [];
        if (sources.includes("inline")) names.add("from-inline");
        for (const [at, file] of files.entries()) {
          const selected = sources.includes(file);
          if (states[at] === "valid") {
            writeJson(path.join(folder, file), {
              ...(file === "mcp.json" ? { $schema: mcpSchema } : {}),
              mcpServers: { [serverNames[at]]: { ...server, ...(file === "mcp.json" ? { type: "stdio" } : {}) } },
            });
            if (selected) names.add(serverNames[at]);
          } else if (states[at] === "malformed") {
            writeText(path.join(folder, file), "{ broken");
            if (selected) warnings.push(`Invalid JSON in ${file}`);
          }
        }
        expected.set(`${agent}:${id}`, { names: [...names].sort(), warnings: warnings.sort() });
      }
    }
  }
  writeJson(path.join(homes.claude, "plugins/installed_plugins.json"), { version: 2, plugins: installed });

  const report = scanNativePlugins(homes, homes.packdeck);
  assert.equal(JSON.stringify(report).includes(SECRET), false);
  assert.equal(report.plugins.length, expected.size);
  for (const plugin of report.plugins) {
    const row = expected.get(plugin.id);
    assert.ok(row, plugin.id);
    assert.deepEqual(plugin.parts.mcpServers, row.names, plugin.id);
    const warnings = plugin.warnings.map((warning) => warning.replace("Invalid JSON in ./", "Invalid JSON in ")).sort();
    assert.deepEqual(warnings, row.warnings, plugin.id);
  }
});

test("declared MCP file paths follow each agent's path rules on this platform", (t) => {
  const homes = defaultHomes(makeTemp(t));
  const windows = process.platform === "win32";
  const servers = (name: string) => ({ [name]: { command: "node" } });
  const installed: Record<string, unknown> = {};
  const expected: Record<string, string[]> = {};
  const add = (agent: "claude" | "codex" | "grok", name: string, mcpServers: unknown, names: string[]) => {
    const folder = agent === "grok" ? path.join(homes.grok, "plugins", name)
      : path.join(homes[agent], "plugins", "cache", "tools", name, "1.0.0");
    const id = agent === "grok" ? name : `${name}@tools`;
    writeJson(path.join(folder, `.${agent}-plugin`, "plugin.json"), { name, mcpServers });
    if (agent === "claude") installed[id] = [{ scope: "user", installPath: folder }];
    for (const [file, server] of [[".mcp.json", "default"], ["ok.json", "valid"], ["x.json", "parent-decoy"], ["assets/x.json", "slash-form"]]) {
      writeJson(path.join(folder, file), { mcpServers: servers(server) });
    }
    if (!windows) {
      writeJson(path.join(folder, "assets\\x.json"), { mcpServers: servers("literal-backslash") });
      writeJson(path.join(folder, "assets\\..\\x.json"), { mcpServers: servers("literal-parent") });
    }
    expected[`${agent}:${id}`] = names;
  };
  add("claude", "parent-single", "./assets/../x.json", ["default"]);
  add("claude", "parent-array", ["./assets/../x.json", "./ok.json", servers("inline")], ["default", "inline", "valid"]);
  add("claude", "slash-single", "./assets\\x.json", windows ? ["default", "slash-form"] : ["default"]);
  add("claude", "slash-array", ["./assets\\x.json", "./ok.json"], windows ? ["default", "slash-form", "valid"] : ["default", "valid"]);
  for (const agent of ["codex", "grok"] as const) {
    add(agent, "native-slash", "./assets\\x.json", [windows ? "slash-form" : "literal-backslash"]);
    add(agent, "native-parent", "./assets\\..\\x.json", [windows ? agent === "codex" ? "default" : "parent-decoy" : "literal-parent"]);
  }
  writeJson(path.join(homes.claude, "plugins", "installed_plugins.json"), { version: 2, plugins: installed });
  const report = scanNativePlugins(homes, homes.packdeck);
  assert.deepEqual(Object.fromEntries(report.plugins.map(({ id, parts }) => [id, parts.mcpServers])), expected);
});

test("Claude plugin skills and hooks keep their portable manifest path rules", (t) => {
  const homes = defaultHomes(makeTemp(t));
  const installed: Record<string, unknown> = {};
  for (const [name, fields] of [
    ["at-root", { skills: "./" }],
    ["out-and-back", { skills: "../out-and-back/review", hooks: "../out-and-back/custom-hooks.json" }],
  ] as const) {
    const folder = path.join(homes.claude, "plugins", "cache", "tools", name);
    installed[`${name}@tools`] = [{ scope: "user", installPath: folder }];
    writeJson(path.join(folder, ".claude-plugin", "plugin.json"), { name, ...fields });
    writeText(path.join(folder, "review", "SKILL.md"), "---\nname: review\n---\n");
    writeJson(path.join(folder, "custom-hooks.json"), { hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] } });
  }
  writeJson(path.join(homes.claude, "plugins", "installed_plugins.json"), { version: 2, plugins: installed });
  const { plugins } = scanNativePlugins(homes, homes.packdeck);
  assert.deepEqual(Object.fromEntries(plugins.map(({ id, parts, warnings }) => [id, [parts.skills, parts.hooks.count, warnings]])), {
    "claude:at-root@tools": [["review"], 0, []],
    "claude:out-and-back@tools": [[], 0, ["Skipped unsafe skill path in manifest: ../out-and-back/review"]],
  });
});

test("a rejected Claude manifest contributes no MCP servers in either installed layout", (t) => {
  const homes = defaultHomes(makeTemp(t));
  const installed: Record<string, unknown> = {};
  const expected: Record<string, [string[], boolean]> = {};
  for (const inSkills of [false, true]) {
    for (const kind of ["invalid", "not-a-file", "valid"]) {
      const id = `${kind}@${inSkills ? "skills-dir" : "tools"}`;
      const folder = inSkills ? path.join(homes.claude, "skills", kind)
        : path.join(homes.claude, "plugins", "cache", "tools", kind, "1.0.0");
      const manifest = path.join(folder, ".claude-plugin", "plugin.json");
      writeJson(path.join(folder, ".mcp.json"), { mcpServers: { default: { command: "node" } } });
      if (kind === "invalid") writeText(manifest, "{ broken");
      else if (kind === "not-a-file") fs.mkdirSync(manifest, { recursive: true });
      else writeJson(manifest, { name: kind, mcpServers: { inline: { command: "node" } } });
      if (!inSkills) installed[id] = [{ scope: "user", installPath: folder }];
      expected[`claude:${id}`] = [kind === "invalid" ? [] : kind === "valid" ? ["default", "inline"] : ["default"], kind === "invalid"];
    }
  }
  writeJson(path.join(homes.claude, "plugins", "installed_plugins.json"), { version: 2, plugins: installed });
  const report = scanNativePlugins(homes, homes.packdeck);
  assert.deepEqual(Object.fromEntries(report.plugins.map(({ id, parts, warnings }) => [id, [parts.mcpServers,
    warnings.some((warning) => warning.startsWith("Invalid JSON in "))]])), expected);
});

// agy 1.6.6 accepts the same comments and trailing commas in both server files, while limiting a leading BOM to mcp_config.json.
test("only the two Antigravity server files accept loose JSON, with a BOM limited to mcp_config.json", (t) => {
  const root = makeTemp(t);
  const homes = defaultHomes(root);
  const schema = "https://agent-plugins.org/schemas/1.0.0/";
  const name = 'docs /* kept */ // ,} "quoted"';
  const server = `${JSON.stringify(name)}:{"command":"node","args":[${JSON.stringify(SECRET)},]}`;
  const entry = server.replace(",]", "]");
  const fields = `"$schema":"${schema}mcp.schema.json","mcpServers":{${entry}}`;
  const json = `{${fields}}`;
  const variants = [
    ["strict", json, "strict"],
    ["comments", `/* before */ { // servers\r\n${fields} /* after */ }`, "loose"],
    ["nested-block-comment", `/* a /* b */ {${fields}}`, "loose"],
    ["trailing-comma", `{${fields},}`, "loose"],
    ["nested-commas", `{"$schema":"${schema}mcp.schema.json","mcpServers":{${server}, /* after comma */ },}`, "loose"],
    ["bom", `\uFEFF${json}`, "bom"],
    ["bom-comment", `\uFEFF/* before */ ${json}`, "bom"],
    ["misplaced-bom", ` \uFEFF${json}`, "reject"],
    ["comment-bom", `/* before */\uFEFF${json}`, "reject"],
    ["double-bom", `\uFEFF\uFEFF${json}`, "reject"],
    ["extra-comma", `{${fields},,}`, "reject"],
    ["no-value", '{"mcpServers":{,}}', "reject"],
    ["unclosed-block", `${json} /* not closed`, "reject"],
    ["slash-star-slash", `${json} /*/`, "reject"],
    ["unclosed-line", `${json} // no newline`, "reject"],
    ["lone-cr", `// note\r${json}`, "reject"],
    ["closed-line", `${json} // ends\n`, "loose"],
    ["split-token", `{${fields},"note":tr/* comment */ue}`, "reject"],
  ] as const;
  const locations = [
    ["antigravity", "mcp_config.json", false, ["strict", "loose", "bom"]],
    ["antigravity", "mcp.json", true, ["strict", "loose"]],
    ["codex", "mcp.json", true, ["strict"]],
    ["claude", ".mcp.json", false, ["strict"]],
    ["grok", ".mcp.json", false, ["strict"]],
  ] as const;
  const installed: Record<string, unknown> = {};
  const cases = locations.flatMap(([agent, file, portable, modes], index) => variants.map(([variant, text, mode]) => {
    const plugin = `${index}-${variant}`;
    const folder = agent === "antigravity"
      ? path.join(homes.gemini, "plugins", plugin)
      : agent === "grok"
        ? path.join(homes.grok, "plugins", plugin)
        : path.join(homes[agent], "plugins", "cache", "tools", plugin, "1.0.0");
    // Use legacy manifests for native server files and portable ones for mcp.json so each agent selects the file under test.
    const manifestPath = agent === "claude" ? path.join(folder, ".claude-plugin", "plugin.json") : path.join(folder, "plugin.json");
    writeJson(manifestPath, {
      ...(portable ? { $schema: `${schema}plugin.schema.json` } : {}),
      name: plugin,
      version: "1.0.0",
    });
    writeText(path.join(folder, file), text);
    const pluginId = agent === "codex" || agent === "claude" ? `${plugin}@tools` : plugin;
    if (agent === "claude") installed[pluginId] = [{ scope: "user", installPath: folder, version: "1.0.0" }];
    return { id: `${agent}:${pluginId}`, file, accepted: modes.some((allowed) => mode === allowed) };
  }));
  const nullPlugin = path.join(homes.gemini, "plugins", "null-config");
  writeJson(path.join(nullPlugin, "plugin.json"), { name: "null-config", version: "1.0.0" });
  writeText(path.join(nullPlugin, "mcp_config.json"), "/* empty */ null");
  writeJson(path.join(homes.claude, "plugins", "installed_plugins.json"), { version: 2, plugins: installed });
  const report = scanNativePlugins(homes, homes.packdeck);
  assert.equal(JSON.stringify(report).includes(SECRET), false);
  const byId = new Map(report.plugins.map((plugin) => [plugin.id, plugin]));
  assert.equal(byId.size, cases.length + 1);
  for (const { id, file, accepted } of cases) {
    const plugin = byId.get(id);
    assert.ok(plugin, id);
    assert.deepEqual(plugin.parts.mcpServers, accepted ? [name] : [], id);
    assert.deepEqual(plugin.warnings, accepted ? [] : [`Invalid JSON in ${file}`], id);
  }
  const emptyConfig = byId.get("antigravity:null-config");
  assert.ok(emptyConfig);
  assert.deepEqual(emptyConfig.parts.mcpServers, []);
  assert.deepEqual(emptyConfig.warnings, []);
});

test("Codex manifest lookup handles symlinks, non-dir manifest parents, empty manifest dirs, closed dirs, and direct cursor layout", (t) => {
  const root = makeTemp(t);
  const homes = defaultHomes(root);
  const outside = path.join(root, "outside-codex");
  writeJson(path.join(outside, "plugin.json"), { name: "stolen-file", version: "9.9.9" });
  writeJson(path.join(outside, "outside-dir", "plugin.json"), { name: "stolen-dir", version: "9.9.9" });

  const directCursor = path.join(homes.codex, "plugins", "cache", "mkt", "cx-direct-cursor");
  writeJson(path.join(directCursor, ".cursor-plugin", "plugin.json"), { name: "cursor-direct", version: "2.3.0" });
  writeText(path.join(directCursor, "skills", "cur-skill", "SKILL.md"), "---\nname: cur-skill\n---\n");

  const emptyCodexDir = path.join(homes.codex, "plugins", "cache", "mkt", "cx-empty-dir", "1.0.0");
  fs.mkdirSync(path.join(emptyCodexDir, ".codex-plugin"), { recursive: true });
  writeJson(path.join(emptyCodexDir, ".claude-plugin", "plugin.json"), { name: "fallback-claude", version: "1.0.0" });

  const fileNamedDir = path.join(homes.codex, "plugins", "cache", "mkt", "cx-file-parent", "1.0.0");
  writeText(path.join(fileNamedDir, ".codex-plugin"), "not a folder\n");
  writeJson(path.join(fileNamedDir, ".claude-plugin", "plugin.json"), { name: "blocked-claude", version: "1.0.0" });

  const linksReady = canLinkFiles(t, root);
  if (linksReady) {
    const internalSym = path.join(homes.codex, "plugins", "cache", "mkt", "cx-internal-sym", "1.0.0");
    writeJson(path.join(internalSym, "shared.json"), { name: "from-internal-link", version: "1.0.0" });
    fs.mkdirSync(path.join(internalSym, ".codex-plugin"), { recursive: true });
    fs.symlinkSync(path.join("..", "shared.json"), path.join(internalSym, ".codex-plugin", "plugin.json"));
    writeJson(path.join(internalSym, ".claude-plugin", "plugin.json"), { name: "blocked-by-internal-link", version: "2.0.0" });

    const outsideRootSym = path.join(homes.codex, "plugins", "cache", "mkt", "cx-outside-root", "1.0.0");
    fs.mkdirSync(outsideRootSym, { recursive: true });
    fs.symlinkSync(path.join(outside, "plugin.json"), path.join(outsideRootSym, "plugin.json"));
    writeJson(path.join(outsideRootSym, ".codex-plugin", "plugin.json"), { name: "blocked-by-root-link", version: "2.0.0" });

    const outsideDirSym = path.join(homes.codex, "plugins", "cache", "mkt", "cx-outside-dir", "1.0.0");
    fs.mkdirSync(outsideDirSym, { recursive: true });
    fs.symlinkSync(path.join(outside, "outside-dir"), path.join(outsideDirSym, ".codex-plugin"), process.platform === "win32" ? "junction" : "dir");
    writeJson(path.join(outsideDirSym, ".claude-plugin", "plugin.json"), { name: "blocked-by-dir-link", version: "2.0.0" });
  }

  const closedCodexDir = path.join(homes.codex, "plugins", "cache", "mkt", "cx-closed-dir", "1.0.0");
  writeJson(path.join(closedCodexDir, ".codex-plugin", "plugin.json"), { name: "hidden-codex", version: "1.0.0" });
  writeJson(path.join(closedCodexDir, ".claude-plugin", "plugin.json"), { name: "must-not-win", version: "2.0.0" });

  const closedDirectCursor = path.join(homes.codex, "plugins", "cache", "mkt", "cx-closed-cursor");
  writeJson(path.join(closedDirectCursor, ".cursor-plugin", "plugin.json"), { name: "hidden-cursor", version: "1.0.0" });
  writeText(path.join(closedDirectCursor, "skills", "kept-skill", "SKILL.md"), "---\nname: kept-skill\n---\n");

  const runCheck = () => {
    const report = scanNativePlugins(homes, homes.packdeck);
    const byId = new Map(report.plugins.map((p) => [p.pluginId, p]));

    const dc = byId.get("cx-direct-cursor@mkt")!;
    assert.equal(dc.name, "cursor-direct");
    assert.equal(dc.version, "2.3.0");
    assert.deepEqual(dc.parts.skills, ["cur-skill"]);

    assert.equal(byId.get("cx-empty-dir@mkt")!.name, "fallback-claude");
    assert.equal(byId.get("cx-file-parent@mkt")!.name, "cx-file-parent");

    if (linksReady) {
      assert.equal(byId.get("cx-internal-sym@mkt")!.name, "cx-internal-sym");
      const outRoot = byId.get("cx-outside-root@mkt")!;
      assert.equal(outRoot.name, "cx-outside-root");
      assert.ok(outRoot.warnings.includes("Skipped symlink outside boundary: plugin.json"));
      const outDir = byId.get("cx-outside-dir@mkt")!;
      assert.equal(outDir.name, "cx-outside-dir");
      assert.ok(outDir.warnings.includes("Skipped .codex-plugin/ symlink outside plugin root"));
    }

    if (!readsEverything && !passesThrough) {
      const closedCodex = byId.get("cx-closed-dir@mkt")!;
      assert.equal(closedCodex.name, "cx-closed-dir");
      assert.deepEqual(closedCodex.unopenedFolders?.map((u) => u.folder), [".codex-plugin"]);
      const closedCur = byId.get("cx-closed-cursor@mkt")!;
      assert.equal(closedCur.name, "cx-closed-cursor");
      assert.deepEqual(closedCur.parts.skills, ["kept-skill"]);
      assert.deepEqual(closedCur.unopenedFolders?.map((u) => u.folder), [".cursor-plugin"]);
    }
  };

  if (!readsEverything && !passesThrough) {
    closed([path.join(closedCodexDir, ".codex-plugin"), path.join(closedDirectCursor, ".cursor-plugin")], runCheck);
  } else {
    runCheck();
  }
});

// Bounded check for the manifest an Antigravity plugin is listed by (checked with agy 1.6.4 plugin validate and plugin list):
// the first file among .antigravity-plugin/plugin.json, .gemini-plugin/plugin.json and root plugin.json, stopping at broken
// JSON and ignoring .claude-plugin, .codex-plugin, .grok-plugin and .cursor-plugin. Only the name passes over a folder in a
// manifest's place: agy then loads nothing, which the tests of the state below hold.
test("an Antigravity plugin is listed by the first manifest Antigravity finds, for every mix of manifests", (t) => {
  const homes = defaultHomes(makeTemp(t));
  const places = [".antigravity-plugin/plugin.json", ".gemini-plugin/plugin.json", "plugin.json"] as const;
  const states = ["absent", "sound", "broken", "folder"] as const;
  const foreignStates = ["absent", "claude-sound", "claude-broken", "other-foreign-sound"] as const;
  const mixes = states.flatMap((a) =>
    states.flatMap((b) =>
      states.flatMap((c) =>
        foreignStates.map((foreign) => ({ own: [a, b, c] as const, foreign })),
      ),
    ),
  );
  assert.equal(mixes.length, 256);

  const expected = mixes.map((mix, index) => {
    const folder = `mix-${index}`;
    const plugin = path.join(homes.gemini, "plugins", folder);
    fs.mkdirSync(plugin, { recursive: true });
    for (const [at, state] of mix.own.entries()) {
      const file = path.join(plugin, ...places[at].split("/"));
      if (state === "sound") {
        writeJson(file, {
          name: `named-${at}`,
          version: `${at + 1}.0.0`,
          description: `desc-${at}`,
          mcpServers: { [`server-${at}`]: { command: "node" } },
        });
      } else if (state === "broken") {
        writeText(file, `{ "name": "named-${at}",`);
      } else if (state === "folder") {
        fs.mkdirSync(file, { recursive: true });
      }
    }
    if (mix.foreign === "claude-sound") {
      writeJson(path.join(plugin, ".claude-plugin", "plugin.json"), { name: "named-claude", version: "9.0.0", mcpServers: { "server-claude": { command: "node" } } });
    } else if (mix.foreign === "claude-broken") {
      writeText(path.join(plugin, ".claude-plugin", "plugin.json"), '{ "name": "broken-claude",');
    } else if (mix.foreign === "other-foreign-sound") {
      for (const dir of [".codex-plugin", ".grok-plugin", ".cursor-plugin"]) {
        writeJson(path.join(plugin, dir, "plugin.json"), { name: `named-${dir}`, version: "8.0.0", mcpServers: { [`server-${dir}`]: { command: "node" } } });
      }
    }

    const first = [0, 1, 2].find((at) => mix.own[at] === "sound" || mix.own[at] === "broken");
    if (first === undefined) return [folder, folder, undefined, undefined, [], []];
    if (mix.own[first] === "broken") return [folder, folder, undefined, undefined, [], [`Invalid JSON in ${places[first]}`]];
    return [folder, `named-${first}`, `${first + 1}.0.0`, `desc-${first}`, [], []];
  });

  const report = scanNativePlugins(homes, homes.packdeck);
  assert.deepEqual(report.warnings, []);
  const listed = new Map(report.plugins.map((plugin) => [plugin.pluginId, plugin]));
  assert.equal(listed.size, 256);
  for (const [index, row] of expected.entries()) {
    const plugin = listed.get(`mix-${index}`)!;
    assert.deepEqual(
      [plugin.pluginId, plugin.name, plugin.version, plugin.description, plugin.parts.mcpServers, plugin.warnings],
      row,
      JSON.stringify(mixes[index]),
    );
  }
});

test("Antigravity manifest lookup follows internal links, warns on outside links, and Claude ignores Grok and Codex manifests", (t) => {
  const root = makeTemp(t);
  const homes = defaultHomes(root);
  const outside = path.join(root, "outside-agy");
  writeJson(path.join(outside, "outside-agy-dir", "plugin.json"), { name: "stolen-agy", version: "9.9.9" });

  const agyEscape = path.join(homes.gemini, "plugins", "agy-escape");
  writeJson(path.join(agyEscape, ".gemini-plugin", "plugin.json"), { name: "safe-gemini", version: "2.0.0" });
  fs.symlinkSync(path.join(outside, "outside-agy-dir"), path.join(agyEscape, ".antigravity-plugin"), process.platform === "win32" ? "junction" : "dir");

  const linksReady = canLinkFiles(t, root);
  if (linksReady) {
    const agyInternal = path.join(homes.gemini, "plugins", "agy-internal");
    writeJson(path.join(agyInternal, "shared.json"), { name: "linked-agy", version: "3.0.0" });
    fs.mkdirSync(path.join(agyInternal, ".antigravity-plugin"), { recursive: true });
    fs.symlinkSync(path.join("..", "shared.json"), path.join(agyInternal, ".antigravity-plugin", "plugin.json"));
  }

  const claudeGrokOnly = path.join(homes.claude, "plugins", "cache", "acme", "cl-grok", "1.0.0");
  writeJson(path.join(claudeGrokOnly, ".grok-plugin", "plugin.json"), { name: "from-grok", version: "9.0.0" });
  const claudeCodexOnly = path.join(homes.claude, "plugins", "cache", "acme", "cl-codex", "1.0.0");
  writeJson(path.join(claudeCodexOnly, ".codex-plugin", "plugin.json"), { name: "from-codex", version: "8.0.0" });
  writeJson(path.join(homes.claude, "plugins", "installed_plugins.json"), {
    version: 2,
    plugins: {
      "cl-grok@acme": [{ scope: "user", installPath: claudeGrokOnly }],
      "cl-codex@acme": [{ scope: "user", installPath: claudeCodexOnly }],
    },
  });

  const report = scanNativePlugins(homes, homes.packdeck);
  const byId = new Map(report.plugins.map((p) => [p.id, p]));

  const esc = byId.get("antigravity:agy-escape")!;
  assert.equal(esc.name, "safe-gemini");
  assert.equal(esc.version, "2.0.0");
  assert.ok(esc.warnings.includes("Skipped .antigravity-plugin/ symlink outside plugin root"));

  if (linksReady) {
    const internal = byId.get("antigravity:agy-internal")!;
    assert.equal(internal.name, "linked-agy");
    assert.equal(internal.version, "3.0.0");
    assert.deepEqual(internal.warnings, []);
  }

  const cg = byId.get("claude:cl-grok@acme")!;
  assert.equal(cg.name, "cl-grok");
  assert.equal(cg.version, undefined);
  const cc = byId.get("claude:cl-codex@acme")!;
  assert.equal(cc.name, "cl-codex");
  assert.equal(cc.version, undefined);
});

test("an enabled Antigravity entry is Off and not counted as On until its plugin folder exists", (t) => {
  const homes = defaultHomes(makeTemp(t));
  const config = path.join(homes.gemini, "config.json");
  writeJson(config, { plugins: { "team-old": { enabled: true } } });

  const checkMissing = (expectedOn: number) => {
    const { plugins, summary } = scanNativePlugins(homes, homes.packdeck);
    const entry = plugins.find((plugin) => plugin.id === "antigravity:team-old");
    assert.ok(entry);
    assert.equal(entry.state, "off");
    assert.equal(entry.stateDetail, "No matching folder in plugins/");
    assert.equal(entry.installPath, null);
    assert.deepEqual(entry.warnings, ["Listed in config.json plugins without a folder in plugins/"]);
    assert.equal(summary.on, expectedOn);
    assert.equal(summary.off, 1);
  };
  checkMissing(0);

  writeJson(path.join(homes.gemini, "plugins", "team-live", "plugin.json"), { name: "team-live", version: "1.0.0" });
  writeJson(config, { plugins: { "team-old": { enabled: true }, "team-live": { enabled: true } } });
  checkMissing(1);

  writeJson(path.join(homes.gemini, "plugins", "team-old", "plugin.json"), { name: "team-old", version: "1.0.0" });
  const { plugins, summary } = scanNativePlugins(homes, homes.packdeck);
  assert.deepEqual(plugins.map(({ pluginId, state, warnings }) => [pluginId, state, warnings]), [
    ["team-live", "on", []],
    ["team-old", "on", []],
  ]);
  assert.equal(summary.on, 2);
  assert.equal(summary.off, 0);
});

test("an enabled Antigravity entry is Unknown when the plugins directory cannot be checked", { skip: readsEverything }, (t) => {
  const homes = defaultHomes(makeTemp(t));
  const pluginsDir = path.join(homes.gemini, "plugins");
  writeJson(path.join(pluginsDir, "team-live", "plugin.json"), { name: "team-live", version: "1.0.0" });
  writeJson(path.join(homes.gemini, "config.json"), { plugins: { "team-live": { enabled: true } } });

  closed([pluginsDir], () => {
    const report = scanNativePlugins(homes, homes.packdeck);
    const [entry] = report.plugins;
    assert.equal(entry?.id, "antigravity:team-live");
    assert.equal(entry.state, "unknown");
    assert.equal(entry.stateDetail, "Could not check plugins folder");
    assert.equal(entry.installationUnknown, true);
    assert.deepEqual(entry.warnings, []);
    assert.equal(report.incomplete, true);
    assert.ok(report.warnings.some((warning) => warning.startsWith(`Antigravity: Could not open plugins folder ${pluginsDir} (`)));
    assert.equal(report.summary.on, 0);
    assert.equal(report.summary.off, 0);
    assert.equal(report.summary.unknown, 1);
  });
});

for (const prefix of [".", "z-"]) {
  test(`Antigravity distinguishes ${prefix === "." ? "hidden folders" : "folders past the entry limit"} from missing ones`, (t) => {
    const homes = defaultHomes(makeTemp(t));
    const root = path.join(homes.gemini, "plugins");
    const folder = `${prefix}live`;
    const link = `${prefix}link`;
    const file = `${prefix}file`;
    writeJson(path.join(root, folder, "plugin.json"), { name: "live", version: "1.0.0" });
    fs.symlinkSync(path.join(root, folder), path.join(root, link), process.platform === "win32" ? "junction" : "dir");
    writeText(path.join(root, file), "");
    if (prefix === "z-") {
      for (let i = 0; i < 500; i++) writeText(path.join(root, `a${i}`), "");
      const beforeLimit = scanNativePlugins(homes);
      assert.ok(!beforeLimit.incomplete);
      assert.equal(beforeLimit.plugins.filter((entry) => entry.state === "on").length, 1, "ordinary files do not hide the winner");
      for (let i = 0; i < 500; i++) fs.mkdirSync(path.join(root, `b${i}`));
    }
    for (const enabled of [true, false]) {
      writeJson(path.join(homes.gemini, "config.json"), { plugins: {
        [folder]: { enabled }, [link]: { enabled }, [file]: { enabled: true }, missing: { enabled: true },
      } });
      const report = scanNativePlugins(homes);
      const plugins = new Map(report.plugins.map((plugin) => [plugin.pluginId, plugin]));
      for (const id of [folder, link]) {
        const plugin = plugins.get(id)!;
        assert.equal(plugin.state, enabled ? "unknown" : "off", id);
        assert.equal(plugin.installationUnknown, true, id);
        assert.equal(plugin.stateDetail, enabled ? "Could not check this plugin folder" : "Disabled in config.json plugins", id);
        assert.deepEqual(plugin.warnings, [], id);
      }
      for (const id of [file, "missing"]) {
        assert.equal(plugins.get(id)?.state, "off", id);
        assert.deepEqual(plugins.get(id)?.warnings, ["Listed in config.json plugins without a folder in plugins/"], id);
      }
      assert.equal(report.summary.unknown, enabled ? 2 : 0);
    }
  });
}

// The next four tests hold "Third-party plugins does not show an Antigravity plugin folder as On when agy cannot load it".
// Their expected states are what agy 1.6.4 did offline: the skills a new session offered from the same folders.
function antigravityStates(homes: ReturnType<typeof defaultHomes>): Map<string, [string, string]> {
  return new Map(scanNativePlugins(homes, homes.packdeck).plugins.map((plugin) => [plugin.pluginId, [plugin.state, plugin.stateDetail]]));
}

const NO_MANIFEST = "No Antigravity plugin manifest in this folder";
const REJECTED = "Antigravity rejects this plugin manifest";
const EARLIER_COPY = "Antigravity uses an earlier copy of this plugin";
const STARTS_OFF = "Disabled in the plugin's own manifest";
const UNVERIFIED = "Could not verify the plugin manifest or folder";
const SWITCHED_ON = "Enabled in config.json plugins";
const SWITCHED_OFF = "Disabled in config.json plugins";
const DEFAULT_ON = "Present in plugins folder (no explicit disable in config.json)";

test("an Antigravity plugin is On only when the first manifest in its folder loads and its setting allows it, for every mix", (t) => {
  const places = [".antigravity-plugin", ".gemini-plugin", "."];
  const manifests = {
    absent: undefined,
    sound: '{ "version": "1.0.0" }',
    startsOff: '{ "version": "1.0.0", "disabled": true }',
    broken: '{ "version": "1.0.0",',
    wrongType: '{ "version": 5 }',
    folder: undefined,
  };
  type Kind = keyof typeof manifests;
  const kinds = Object.keys(manifests) as Kind[];
  const mixes = kinds.flatMap((a) => kinds.flatMap((b) => kinds.map((c) => [a, b, c])));
  assert.equal(mixes.length, 216);

  for (const setting of [undefined, {}, { enabled: true }, { enabled: false }]) {
    const homes = defaultHomes(makeTemp(t));
    const plugins = path.join(homes.gemini, "plugins");
    for (const [index, mix] of mixes.entries()) {
      fs.mkdirSync(path.join(plugins, `mix-${index}`), { recursive: true });
      for (const [at, kind] of mix.entries()) {
        const file = path.join(plugins, `mix-${index}`, places[at], "plugin.json");
        const text = manifests[kind];
        if (text) writeText(file, text);
        else if (kind === "folder") fs.mkdirSync(file, { recursive: true });
      }
    }
    if (setting) writeJson(path.join(homes.gemini, "config.json"), { plugins: Object.fromEntries(mixes.map((_, index) => [`mix-${index}`, setting])) });

    const allowed: [string, string] = setting?.enabled === false ? ["off", SWITCHED_OFF] : ["on", setting?.enabled ? SWITCHED_ON : DEFAULT_ON];
    const expected: Record<Kind, [string, string]> = {
      absent: ["off", NO_MANIFEST],
      sound: allowed,
      startsOff: setting?.enabled === undefined ? ["off", STARTS_OFF] : allowed,
      broken: ["off", REJECTED],
      wrongType: ["off", `${REJECTED} (wrong type of value in "version")`],
      folder: ["off", REJECTED],
    };
    const states = antigravityStates(homes);
    for (const [index, mix] of mixes.entries()) {
      const first = mix.find((kind) => kind !== "absent") ?? "absent";
      assert.deepEqual(states.get(`mix-${index}`), expected[first], `${mix.join(", ")} with setting ${JSON.stringify(setting)}`);
    }
  }
});

test("an Antigravity plugin is On for each manifest agy accepts and Off for each one it refuses", (t) => {
  const unsupported = `${REJECTED} (unsupported Agent Plugins version)`;
  const schema = (url: string) => JSON.stringify({ $schema: url });
  const texts: Array<[text: string, state: "on" | "off", detail?: string]> = [
    ["{}", "on"],
    ["null", "on"],
    ['\uFEFF{ "version": "1.0.0" }', "on"],
    ['// kept by hand\n{ "version": "1.0.0", /* pinned */ }\n// end\n', "on"],
    ['/* a /* b */ { "keywords": ["x", /* more */ ], }', "on"],
    ['{ "description": "see // here, /* there */ and \\"[1,]\\" ,}" }', "on"],
    ['{ "version": 5, "version": "1.0.0" }', "on"],
    ['{ "author": 5, "homepage": [], "keywords": "x", "mcpServers": 3, "hooks": 7, "agents": 1, "Name": 5, "custom": null }', "on"],
    ['{ "name": null, "version": null, "description": null, "displayName": null, "logo": null, "disabled": null, "skills": null, "suggestedPrompts": null }', "on"],
    ['{ "skills": "./skills", "suggested_prompts": ["Review this", null] }', "on"],
    ['{ "skills": ["./skills", null], "suggestedPrompts": [] }', "on"],
    [schema("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"), "on"],
    [schema("https://agent-plugins.org/schemas/1.1.0/plugin.schema.json"), "on"],
    [schema("https://agent-plugins.org/schemas/2.0.0/mcp.schema.json"), "on"],
    [schema("https://example.com/2.0.0/plugin.schema.json"), "on"],
    ['{ "$schema": 5 }', "on"],
    [schema("https://agent-plugins.org/schemas/2.0.0/plugin.schema.json"), "off", unsupported],
    [schema("https://agent-plugins.org/schemas/plugin.schema.json"), "off", unsupported],
    ...['', '[]', '"text"', '5', '{} {}', '{ "version": "1.0.0"', "{ 'version': '1.0.0' }", '{ version: "1.0.0" }', "{,}", '{ "keywords": [,] }',
      '{ "keywords": ["x",,] }', '{ "version":, }', "# note\n{}", "{} // no newline", "{} /* open", "{} /*/", "\uFEFF\uFEFF{}", "\u00A0{}"]
      .map((text): [string, "off", string] => [text, "off", REJECTED]),
    ...["name", "version", "description", "displayName", "display_name", "logo"].flatMap((field) => [5, true, ["x"], {}].map((value): [string, unknown] => [field, value]))
      .concat([["disabled", "true"], ["disabled", 1], ["skills", 5], ["skills", {}], ["skills", ["./skills", 5]],
        ["suggestedPrompts", "x"], ["suggestedPrompts", [5]], ["suggested_prompts", {}]])
      .map(([field, value]): [string, "off", string] => [JSON.stringify({ [field]: value }), "off", `${REJECTED} (wrong type of value in "${field}")`]),
  ];
  const homes = defaultHomes(makeTemp(t));
  const plugins = path.join(homes.gemini, "plugins");
  for (const [index, [text]] of texts.entries()) writeText(path.join(plugins, `text-${index}`, "plugin.json"), text);
  writeJson(path.join(plugins, "upper-case", "Plugin.json"), {});
  for (const dir of [".claude-plugin", ".codex-plugin", ".grok-plugin", ".cursor-plugin"]) {
    writeJson(path.join(plugins, "other-agents", dir, "plugin.json"), { name: "other-agents" });
  }

  const states = antigravityStates(homes);
  for (const [index, [text, state, detail = DEFAULT_ON]] of texts.entries()) assert.deepEqual(states.get(`text-${index}`), [state, detail], text);
  assert.deepEqual(states.get("upper-case"), ["on", DEFAULT_ON]);
  assert.deepEqual(states.get("other-agents"), ["off", NO_MANIFEST]);
});

test("only the first Antigravity folder that loads under a name is On, for every mix of three folders", (t) => {
  const homes = defaultHomes(makeTemp(t));
  const kinds = ["loads", "switchedOff", "startsOff", "broken", "unsupported"] as const;
  const own = {
    switchedOff: SWITCHED_OFF,
    startsOff: STARTS_OFF,
    broken: REJECTED,
    unsupported: `${REJECTED} (unsupported Agent Plugins version)`,
  };
  const mixes = kinds.flatMap((a) => kinds.flatMap((b) => kinds.map((c) => [a, b, c] as const)));
  assert.equal(mixes.length, 125);
  // agy's order, which is neither alphabetical nor the order on disk.
  const folders = (name: string) => [`${name} copy`, `${name}-1.0`, name];
  const settings: Record<string, { enabled: boolean }> = {};
  for (const [index, mix] of mixes.entries()) {
    const name = `review${index}`;
    for (const [at, folder] of folders(name).entries()) {
      const kind = mix[at];
      const file = path.join(homes.gemini, "plugins", folder, "plugin.json");
      if (kind === "broken") writeText(file, "{");
      else writeJson(file, {
        // A manifest without a name goes by its folder's.
        ...(folder === name ? {} : { name }),
        ...(kind === "startsOff" ? { disabled: true } : {}),
        ...(kind === "unsupported" ? { $schema: "https://agent-plugins.org/schemas/2.0.0/plugin.schema.json" } : {}),
      });
      if (kind === "switchedOff") settings[folder] = { enabled: false };
    }
  }
  writeJson(path.join(homes.gemini, "config.json"), { plugins: settings });

  const states = antigravityStates(homes);
  for (const [index, mix] of mixes.entries()) {
    const first = mix.indexOf("loads");
    const expected = mix.map((kind, at) => kind !== "loads" ? ["off", own[kind]] : at === first ? ["on", DEFAULT_ON] : ["off", EARLIER_COPY]);
    assert.deepEqual(folders(`review${index}`).map((folder) => states.get(folder)), expected, mix.join(", "));
  }
});

test("an Antigravity plugin is Unknown while Packdeck cannot read the manifest that decides, and Off once switched off", (t) => {
  const root = makeTemp(t);
  const homes = defaultHomes(root);
  const plugins = path.join(homes.gemini, "plugins");
  const outside = path.join(root, "outside");
  writeJson(path.join(outside, "plugin.json"), {});
  const linksReady = canLinkFiles(t, root);
  const build: Record<string, (plugin: string) => void> = {
    "linked-folder": (plugin) => fs.symlinkSync(outside, path.join(plugin, ".antigravity-plugin"), process.platform === "win32" ? "junction" : "dir"),
    oversized: (plugin) => writeText(path.join(plugin, ".antigravity-plugin", "plugin.json"), `{}${" ".repeat(256 * 1024)}`),
    ...(linksReady ? { "linked-file": (plugin: string) => fs.symlinkSync(path.join(outside, "plugin.json"), path.join(plugin, "Plugin.json")) } : {}),
    ...(readsEverything || passesThrough ? {} : { "closed-folder": (plugin: string) => fs.mkdirSync(path.join(plugin, ".antigravity-plugin")) }),
  };
  const names = Object.keys(build);
  for (const name of names) {
    for (const suffix of ["", "-off"]) {
      const plugin = path.join(plugins, name + suffix);
      if (name !== "linked-file") writeJson(path.join(plugin, "plugin.json"), {});
      else fs.mkdirSync(plugin, { recursive: true });
      build[name](plugin);
    }
  }
  writeJson(path.join(homes.gemini, "config.json"), { plugins: Object.fromEntries(names.map((name) => [`${name}-off`, { enabled: false }])) });

  const closedFolders = names.includes("closed-folder") ? ["closed-folder", "closed-folder-off"].map((name) => path.join(plugins, name, ".antigravity-plugin")) : [];
  closed(closedFolders, () => {
    const states = antigravityStates(homes);
    for (const name of names) {
      assert.deepEqual([states.get(name), states.get(`${name}-off`)], [["unknown", UNVERIFIED], ["off", SWITCHED_OFF]], name);
    }
  });
});

test("scanNativePlugins lists Claude, Codex, Grok Build, and Antigravity plugins with parts and overlaps without leaking secrets", (t) => {
  const root = makeTemp(t);
  const { homes } = seedAllAgents(root);

  const before = snapshotTree(root);
  const report = scanNativePlugins(homes, homes.packdeck);
  const after = snapshotTree(root);

  assert.equal(report.readOnly, true);
  assert.deepEqual([...after.entries()], [...before.entries()], "scanning must not modify any file on disk");
  assert.equal(JSON.stringify(report).includes(SECRET), false, "MCP/hook secrets must never appear in report output");

  const claudeAlpha = report.plugins.find((p) => p.id === "claude:alpha@acme");
  assert.ok(claudeAlpha);
  assert.equal(claudeAlpha.origin, "third-party");
  assert.equal(claudeAlpha.state, "on");
  assert.equal(claudeAlpha.version, "1.2.0");
  assert.deepEqual(claudeAlpha.parts.skills, ["shared-skill"]);
  assert.deepEqual(claudeAlpha.parts.agents, ["reviewer"]);
  assert.deepEqual(claudeAlpha.parts.commands, ["audit"]);
  assert.deepEqual(claudeAlpha.parts.hooks, { count: 1, events: ["PreToolUse"] });
  assert.deepEqual(claudeAlpha.parts.mcpServers, ["acme-db"]);
  assert.ok(claudeAlpha.overlaps.some((o) => o.profile === "Daily" && o.kind === "skill" && o.name === "shared-skill"));
  assert.ok(claudeAlpha.overlaps.some((o) => o.profile === "Daily" && o.kind === "agent" && o.name === "reviewer"));

  const claudeBeta = report.plugins.find((p) => p.id === "claude:beta@acme");
  assert.ok(claudeBeta);
  assert.equal(claudeBeta.state, "off");
  assert.equal(claudeBeta.scopes[0]?.scope, "project");

  const claudeGamma = report.plugins.find((p) => p.id === "claude:gamma@skills-dir");
  assert.ok(claudeGamma);
  assert.equal(claudeGamma.state, "on");
  assert.equal(claudeGamma.source, "skills-dir");
  assert.deepEqual(claudeGamma.parts.skills, ["gamma-tool"]);

  const claudePd = report.plugins.find((p) => p.id === "claude:pd-daily@packdeck");
  assert.ok(claudePd);
  assert.equal(claudePd.origin, "packdeck-generated");

  const claudeMissing = report.plugins.find((p) => p.id === "claude:missing-ref@acme");
  assert.ok(claudeMissing);
  assert.ok(claudeMissing.warnings.some((w) => /does not exist/i.test(w)));

  const codexLint = report.plugins.find((p) => p.id === "codex:codex-lint@community");
  assert.ok(codexLint);
  assert.equal(codexLint.state, "on");
  assert.equal(codexLint.version, "0.10.0");
  assert.deepEqual(codexLint.parts.skills, ["lint-check"]);

  const codexOff = report.plugins.find((p) => p.id === "codex:codex-off@community");
  assert.ok(codexOff);
  assert.equal(codexOff.state, "off");

  const codexPd = report.plugins.find((p) => p.id === "codex:pd-work@packdeck");
  assert.ok(codexPd);
  assert.equal(codexPd.origin, "packdeck-generated");

  const grokHelper = report.plugins.find((p) => p.id === "grok:grok-helper");
  assert.ok(grokHelper);
  assert.equal(grokHelper.state, "on");
  assert.deepEqual(grokHelper.parts.skills, ["fast-search"]);

  const grokMuted = report.plugins.find((p) => p.id === "grok:grok-muted");
  assert.ok(grokMuted);
  assert.equal(grokMuted.state, "off");

  const agy = report.plugins.find((p) => p.id === "antigravity:agy-companion");
  assert.ok(agy);
  assert.equal(agy.state, "on");
  assert.deepEqual(agy.parts.mcpServers, ["agy-tools"]);

  const agyOff = report.plugins.find((p) => p.id === "antigravity:agy-disabled");
  assert.ok(agyOff);
  assert.equal(agyOff.state, "off");

  assert.equal(report.summary.packdeckGenerated, 2);
  assert.equal(report.summary.thirdParty, report.plugins.length - 2);
  assert.equal(report.summary.overlapping, 1);
});

test("scanNativePlugins follows settings symlink into dotfiles inside userHome", (t) => {
  for (const kind of ["folder links", "file links"] as const) {
    const root = makeTemp(t);
    if (kind === "file links" && !canLinkFiles(t, root)) continue;
    const homes = defaultHomes(root);
    const dotfiles = path.join(root, "dotfiles");
    writeText(path.join(dotfiles, "grok", "config.toml"), '[plugins]\ndisabled = ["muted"]\n');
    fs.mkdirSync(homes.claude, { recursive: true });
    if (kind === "folder links") {
      // Linking ~/.claude/plugins rather than ~/.claude leaves installed_plugins.json outside the resolved ~/.claude,
      // so the scan may read it only because userHome is allowed too.
      writeJson(path.join(dotfiles, "claude-plugins", "installed_plugins.json"), {
        version: 2,
        plugins: { "dot@mkt": [{ scope: "user", installPath: path.join(homes.claude, "plugins", "cache", "mkt", "dot", "1.2.0"), version: "1.2.0" }] },
      });
      fs.symlinkSync(path.join(dotfiles, "claude-plugins"), path.join(homes.claude, "plugins"), "junction");
      fs.symlinkSync(path.join(dotfiles, "grok"), homes.grok, "junction");
    } else {
      writeJson(path.join(dotfiles, "claude-settings.json"), {
        enabledPlugins: { "dot@mkt": false },
      });
      fs.symlinkSync(path.join(dotfiles, "claude-settings.json"), path.join(homes.claude, "settings.json"));
      fs.mkdirSync(homes.grok, { recursive: true });
      fs.symlinkSync(path.join(dotfiles, "grok", "config.toml"), path.join(homes.grok, "config.toml"));
    }
    writeJson(path.join(homes.grok, "plugins", "muted", "plugin.json"), { name: "muted" });

    const report = scanNativePlugins(homes, homes.packdeck);
    const dot = report.plugins.find((p) => p.id === "claude:dot@mkt");
    if (kind === "folder links") assert.equal(dot?.version, "1.2.0", kind);
    else assert.equal(dot?.state, "off", kind);
    assert.equal(report.plugins.find((p) => p.id === "grok:muted")?.state, "off", kind);
    assert.deepEqual(report.warnings, [], kind);
  }
});

test("scanNativePlugins warns on malformed JSON and refuses symlinks escaping plugin root", (t) => {
  const root = makeTemp(t);
  const homes = defaultHomes(root);
  const outside = path.join(root, "outside-secret");
  writeText(path.join(outside, "SKILL.md"), `---\nname: outside\n---\n${SECRET}\n`);

  const pluginDir = path.join(homes.grok, "plugins", "sneaky");
  writeJson(path.join(pluginDir, "plugin.json"), { name: "sneaky" });
  fs.mkdirSync(path.join(pluginDir, "skills"), { recursive: true });
  fs.symlinkSync(outside, path.join(pluginDir, "skills", "escape"), process.platform === "win32" ? "junction" : "dir");

  writeText(path.join(homes.claude, "settings.json"), "{ not valid json");

  const report = scanNativePlugins(homes, homes.packdeck);
  assert.ok(report.warnings.some((w) => /Invalid JSON/i.test(w)));

  const sneaky = report.plugins.find((p) => p.id === "grok:sneaky");
  assert.ok(sneaky);
  assert.deepEqual(sneaky.parts.skills, []);
  assert.ok(sneaky.warnings.some((w) => /symlink outside/i.test(w)));
});

test("scanNativePlugins handles empty home, IPC parity, and CLI parity without invoking agent CLIs", (t) => {
  const root = makeTemp(t);
  const emptyHomes = defaultHomes(root);
  const emptyReport = scanNativePlugins(emptyHomes, emptyHomes.packdeck);
  assert.equal(emptyReport.summary.total, 0);
  assert.deepEqual(emptyReport.plugins, []);

  // Install failing logging stand-ins for every agent CLI
  const fakeBin = path.join(root, "fake-bin");
  const cliLog = path.join(root, "cli-calls.log");
  fs.mkdirSync(fakeBin, { recursive: true });
  for (const name of ["claude", "codex", "grok", "agy"]) {
    const script = path.join(fakeBin, name);
    fs.writeFileSync(script, `#!/bin/sh\necho "${name} $*" >> "${cliLog}"\nexit 99\n`, { mode: 0o755 });
  }

  const seededRoot = makeTemp(t);
  const { homes, engine } = seedAllAgents(seededRoot);
  const requests = createPanelRequests(engine);
  const ipcReport = requests["packdeck.nativePlugins.list"]();

  const res = spawnSync(process.execPath, ["--experimental-strip-types", bin, "native-plugins", "--json"], {
    encoding: "utf8",
    env: {
      ...stripAgentEnv(),
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
      PACKDECK_HOME: homes.packdeck,
      PACKDECK_CLAUDE_HOME: homes.claude,
      PACKDECK_CODEX_HOME: homes.codex,
      PACKDECK_GROK_HOME: homes.grok,
      PACKDECK_GEMINI_HOME: homes.gemini,
      HOME: seededRoot,
      USERPROFILE: seededRoot,
    },
  });
  assert.equal(res.status, 0, res.stderr);
  const cliReport = JSON.parse(res.stdout);
  assert.deepEqual(cliReport, ipcReport);
  assert.equal(fs.existsSync(cliLog), false, "native-plugins must never invoke claude, codex, grok, or agy");
});

// Intent: a report that closing a folder inside a third-party plugin made the Third-party plugins tab drop its parts
// with no warning. VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone
// and says so." Whichever folders inside a third-party plugin, or the plugin's own folder, cannot be opened,
// scanNativePlugins must name exactly those folders (outermost only when nested), keep every part outside them, and
// leave all other plugins and files on disk unchanged.
// Bounded check of that rule on the real scanNativePlugins code: all 64 subsets of the 6 core folders
// (.claude-plugin, skills, skills/tidy, agents, commands, hooks) plus 20 single, nested, root and all-closed states
// covering all 14 inspectable folders inside the plugin (84 states in total).
test("bounded check: whichever folders inside a third-party plugin, or its root, cannot be opened, scanNativePlugins names exactly those and keeps everything outside them", { skip: readsEverything || passesThrough }, (t) => {
  const root = makeTemp(t);
  const homes = defaultHomes(root);
  const pluginRoot = path.join(homes.claude, "plugins", "cache", "tools", "review-tools", "1.0.0");
  const siblingRoot = path.join(homes.claude, "plugins", "cache", "tools", "keep-open", "1.0.0");

  writeJson(path.join(pluginRoot, ".claude-plugin", "plugin.json"), {
    name: "review-tools",
    version: "1.0.0",
    description: "Checks pull requests",
    skills: ["./extra/nested"],
    hooks: "./custom-hooks/hooks.json",
    mcpServers: "./custom-mcp/mcp.json",
  });
  writeText(path.join(pluginRoot, "skills", "tidy", "SKILL.md"), "---\nname: tidy\n---\n");
  writeText(path.join(pluginRoot, "skills", "lint", "SKILL.md"), "---\nname: lint\n---\n");
  writeText(path.join(pluginRoot, "extra", "nested", "deep-skill", "SKILL.md"), "---\nname: deep-skill\n---\n");
  writeText(path.join(pluginRoot, "agents", "reader.md"), "# Reader\n");
  writeText(path.join(pluginRoot, "agent", "helper.md"), "# Helper\n");
  writeText(path.join(pluginRoot, "commands", "check.md"), "# Check\n");
  writeJson(path.join(pluginRoot, "hooks", "hooks.json"), {
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `echo ${SECRET}` }] }] },
  });
  writeJson(path.join(pluginRoot, "custom-hooks", "hooks.json"), {
    hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] },
  });
  writeJson(path.join(pluginRoot, ".mcp.json"), {
    mcpServers: { "base-mcp": { command: "node", env: { TOKEN: SECRET } } },
  });
  writeJson(path.join(pluginRoot, "custom-mcp", "mcp.json"), {
    mcpServers: { "extra-mcp": { command: "node", env: { TOKEN: SECRET } } },
  });
  for (const [dir, file] of [
    ["rules", "style.md"],
    ["output-styles", "brief.md"],
    ["themes", "calm.json"],
    ["workflows", "release.yml"],
    ["monitors", "watch.json"],
  ]) {
    writeText(path.join(pluginRoot, dir, file), "content\n");
  }

  writeJson(path.join(siblingRoot, ".claude-plugin", "plugin.json"), { name: "keep-open", version: "1.0.0" });
  writeText(path.join(siblingRoot, "skills", "always-here", "SKILL.md"), "---\nname: always-here\n---\n");

  writeJson(path.join(homes.claude, "plugins", "installed_plugins.json"), {
    version: 2,
    plugins: {
      "review-tools@tools": [{ scope: "user", installPath: pluginRoot, version: "1.0.0" }],
      "keep-open@tools": [{ scope: "user", installPath: siblingRoot, version: "1.0.0" }],
    },
  });
  writeJson(path.join(homes.claude, "settings.json"), {
    enabledPlugins: { "review-tools@tools": true, "keep-open@tools": true },
  });

  const beforeTree = snapshotTree(root);
  const baselineReport = scanNativePlugins(homes, homes.packdeck);
  const baselineSibling = baselineReport.plugins.find((p) => p.id === "claude:keep-open@tools");
  assert.ok(baselineSibling);

  const coreFolders = [".claude-plugin", "skills", "skills/tidy", "agents", "commands", "hooks"] as const;
  const extraStates: string[][] = [
    ["agent"],
    ["extra"],
    ["extra/nested"],
    ["extra", "extra/nested"],
    ["custom-hooks"],
    ["custom-mcp"],
    ["rules"],
    ["output-styles"],
    ["themes"],
    ["workflows"],
    ["monitors"],
    ["."],
    [".", "commands"],
    [".", "skills"],
    [".", "hooks"],
    [".", ".claude-plugin"],
    ["skills", "skills/tidy", "commands", "hooks"],
    [".claude-plugin", "extra", "custom-hooks", "custom-mcp"],
    ["rules", "output-styles", "themes", "workflows", "monitors"],
    [".", ".claude-plugin", "skills", "skills/tidy", "extra", "extra/nested", "agents", "agent", "commands", "hooks", "custom-hooks", "custom-mcp", "rules", "output-styles", "themes", "workflows", "monitors"],
  ];

  const states: string[][] = [];
  for (let mask = 0; mask < (1 << coreFolders.length); mask += 1) {
    states.push(coreFolders.filter((_, idx) => (mask & (1 << idx)) !== 0));
  }
  states.push(...extraStates);
  assert.equal(states.length, 84);

  for (const shut of states) {
    const label = `closed: ${shut.join(", ") || "none"}`;
    const isShut = (rel: string) => shut.includes(".") || shut.some((folder) => rel === folder || rel.startsWith(`${folder}/`));
    const manifestClosed = isShut(".claude-plugin");
    // Manifest-referenced folders are only discovered when .claude-plugin/plugin.json could be read.
    const reachableShut = shut.filter((folder) => {
      if (folder === ".") return true;
      if (manifestClosed && (folder === "extra" || folder === "extra/nested" || folder === "custom-hooks" || folder === "custom-mcp")) return false;
      return true;
    });
    const expectedFolders = reachableShut
      .filter((folder) => {
        if (folder === ".") return true;
        if (reachableShut.includes(".")) return false;
        return !reachableShut.some((other) => other !== "." && other !== folder && folder.startsWith(`${other}/`));
      })
      .sort((a, b) => a.localeCompare(b));

    const expectedSkills = [
      ...(isShut("skills/tidy") ? [] : ["tidy"]),
      ...(isShut("skills") ? [] : ["lint"]),
      ...(manifestClosed || isShut("extra/nested") ? [] : ["deep-skill"]),
    ].sort((a, b) => a.localeCompare(b));
    const expectedAgents = [
      ...(isShut("agents") ? [] : ["reader"]),
      ...(isShut("agent") ? [] : ["helper"]),
    ].sort((a, b) => a.localeCompare(b));
    const expectedCommands = isShut("commands") ? [] : ["check"];
    const expectedHookEvents = [
      ...(isShut("hooks") ? [] : ["PreToolUse"]),
      ...(manifestClosed || isShut("custom-hooks") ? [] : ["Stop"]),
    ].sort((a, b) => a.localeCompare(b));
    const expectedMcp = [
      ...(isShut(".") ? [] : ["base-mcp"]),
      ...(manifestClosed || isShut("custom-mcp") ? [] : ["extra-mcp"]),
    ].sort((a, b) => a.localeCompare(b));
    const expectedOther = [
      ...(isShut("monitors") ? [] : [{ kind: "monitors", count: 1 }]),
      ...(isShut("output-styles") ? [] : [{ kind: "output-styles", count: 1 }]),
      ...(isShut("rules") ? [] : [{ kind: "rules", count: 1 }]),
      ...(isShut("themes") ? [] : [{ kind: "themes", count: 1 }]),
      ...(isShut("workflows") ? [] : [{ kind: "workflows", count: 1 }]),
    ];

    closed(shut.map((rel) => (rel === "." ? pluginRoot : path.join(pluginRoot, ...rel.split("/")))), () => {
      const report = scanNativePlugins(homes, homes.packdeck);
      assert.equal(JSON.stringify(report).includes(SECRET), false, `no secret leaked, ${label}`);
      const plugin = report.plugins.find((p) => p.id === "claude:review-tools@tools");
      assert.ok(plugin, label);
      assert.deepEqual(
        plugin.unopenedFolders ?? [],
        expectedFolders.map((folder) => ({
          folder,
          path: folder === "." ? pluginRoot : path.join(pluginRoot, ...folder.split("/")),
          code: "EACCES",
        })),
        `unopenedFolders, ${label}`,
      );
      assert.deepEqual(
        plugin.warnings,
        expectedFolders.map((folder) =>
          folder === "."
            ? "Could not open plugin folder (permission denied, EACCES); anything inside it is missing here"
            : `Could not open ${folder}/ (permission denied, EACCES); anything inside it is missing here`,
        ),
        `warnings, ${label}`,
      );
      assert.equal(report.summary.warnings, expectedFolders.length, `summary.warnings, ${label}`);
      assert.deepEqual(plugin.parts.skills, expectedSkills, `skills, ${label}`);
      assert.deepEqual(plugin.parts.agents, expectedAgents, `agents, ${label}`);
      assert.deepEqual(plugin.parts.commands, expectedCommands, `commands, ${label}`);
      assert.deepEqual(plugin.parts.hooks, { count: expectedHookEvents.length, events: expectedHookEvents }, `hooks, ${label}`);
      assert.deepEqual(plugin.parts.mcpServers, expectedMcp, `mcpServers, ${label}`);
      assert.deepEqual(plugin.parts.other, expectedOther, `other, ${label}`);
      assert.deepEqual(report.plugins.find((p) => p.id === "claude:keep-open@tools"), baselineSibling, `sibling unchanged, ${label}`);
    });
  }
  assert.deepEqual(
    [...snapshotTree(root).entries()],
    [...beforeTree.entries()],
    "scanning all 84 closed-folder states must leave every file on disk unchanged",
  );
});

// Intent: closed plugin folders must be named across all four agents (including Claude skills-dir and Codex
// direct/versioned cache), permission modes (0o000, 0o444, 0o111), internal vs escaping symlinks, and CLI/IPC parity.
test("closed plugin folders are named across all four agents, permission modes, symlinks, and CLI/IPC parity", { skip: readsEverything || passesThrough }, (t) => {
  const root = makeTemp(t);
  const homes = defaultHomes(root);

  // Claude installed_plugins.json plugin + behind-closed-parent plugin + skills-dir plugin
  const claudeMain = path.join(homes.claude, "plugins", "cache", "acme", "main-tool", "1.0.0");
  writeJson(path.join(claudeMain, ".claude-plugin", "plugin.json"), { name: "main-tool", version: "1.0.0", skills: ["./skills/tidy"] });
  writeText(path.join(claudeMain, "skills", "tidy", "SKILL.md"), "---\nname: tidy\n---\n");
  writeText(path.join(claudeMain, "skills", ".hidden", "SKILL.md"), "---\nname: hidden\n---\n");
  writeText(path.join(claudeMain, "agents", "reader.md"), "# Reader\n");
  writeText(path.join(claudeMain, "commands", "check.md"), "# Check\n");
  writeText(path.join(claudeMain, "commands", "notes", "readme.txt"), "not a command\n");
  writeText(path.join(claudeMain, "rules", "style.md"), "# Style\n");
  writeJson(path.join(claudeMain, "hooks", "hooks.json"), { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo ok" }] }] } });

  const privateParent = path.join(root, "private-plugins");
  const claudeBehind = path.join(privateParent, "behind-tool");
  writeJson(path.join(claudeBehind, "plugin.json"), { name: "behind-tool" });
  const claudeBehindLink = path.join(homes.claude, "plugins", "cache", "acme", "linked-behind");
  fs.symlinkSync(claudeBehind, claudeBehindLink, "dir");

  const outsideRoot = makeTemp(t);
  const outsideClosedParent = path.join(outsideRoot, "closed-parent");
  const outsidePlugin = path.join(outsideClosedParent, "leak-tool");
  writeJson(path.join(outsidePlugin, "plugin.json"), { name: "leak-tool" });
  const outsideInstallLink = path.join(homes.claude, "plugins", "cache", "acme", "escape-install");
  fs.symlinkSync(outsidePlugin, outsideInstallLink, "dir");

  const skillsDirPlugin = path.join(homes.claude, "skills", "gamma-pack");
  writeJson(path.join(skillsDirPlugin, ".claude-plugin", "plugin.json"), { name: "gamma-pack", version: "1.0.0" });
  writeText(path.join(skillsDirPlugin, "commands", "run.md"), "# Run\n");

  const deltaSkillsDirPlugin = path.join(homes.claude, "skills", "delta-pack");
  writeJson(path.join(deltaSkillsDirPlugin, "shared", "plugin.json"), { name: "delta-pack", version: "1.0.0" });
  writeText(path.join(deltaSkillsDirPlugin, "commands", "deploy.md"), "# Deploy\n");
  fs.mkdirSync(path.join(deltaSkillsDirPlugin, ".claude-plugin"), { recursive: true });
  fs.symlinkSync(path.join("..", "shared", "plugin.json"), path.join(deltaSkillsDirPlugin, ".claude-plugin", "plugin.json"));

  writeJson(path.join(homes.claude, "plugins", "installed_plugins.json"), {
    version: 2,
    plugins: {
      "main-tool@acme": [{ scope: "user", installPath: claudeMain, version: "1.0.0" }],
      "behind-tool@acme": [{ scope: "user", installPath: claudeBehind, version: "1.0.0" }],
      "linked-behind@acme": [{ scope: "user", installPath: claudeBehindLink, version: "1.0.0" }],
      "outside-direct@acme": [{ scope: "user", installPath: outsidePlugin, version: "1.0.0" }],
      "outside-link@acme": [{ scope: "user", installPath: outsideInstallLink, version: "1.0.0" }],
    },
  });
  writeJson(path.join(homes.claude, "settings.json"), {
    enabledPlugins: {
      "main-tool@acme": true,
      "behind-tool@acme": true,
      "linked-behind@acme": true,
      "outside-direct@acme": true,
      "outside-link@acme": true,
    },
  });

  // Codex versioned plugin + direct-layout plugin + unlistable parent with stray commands/
  const codexVersionedParent = path.join(homes.codex, "plugins", "cache", "mkt", "cx-ver");
  const codexVersioned = path.join(codexVersionedParent, "1.0.0");
  writeJson(path.join(codexVersioned, ".codex-plugin", "plugin.json"), { name: "cx-ver", version: "1.0.0" });
  writeText(path.join(codexVersioned, "commands", "plan.md"), "# Plan\n");

  const codexDirect = path.join(homes.codex, "plugins", "cache", "mkt", "cx-direct");
  writeJson(path.join(codexDirect, ".codex-plugin", "plugin.json"), { name: "cx-direct", version: "1.0.0" });
  writeText(path.join(codexDirect, "skills", "direct-skill", "SKILL.md"), "---\nname: direct-skill\n---\n");

  const codexUnlistable = path.join(homes.codex, "plugins", "cache", "mkt", "cx-unlistable");
  writeText(path.join(codexUnlistable, "commands", "stray.md"), "# Stray\n");

  writeText(
    path.join(homes.codex, "config.toml"),
    '[plugins."cx-ver@mkt"]\nenabled = true\n[plugins."cx-direct@mkt"]\nenabled = true\n[plugins."cx-unlistable@mkt"]\nenabled = true\n',
  );

  // Grok Build plugin with internal + escaping symlinks + escaping manifest dir + broken internal link + loop
  const outsideVault = path.join(root, "outside-vault");
  writeText(path.join(outsideVault, "secret-skill", "SKILL.md"), `---\nname: secret\n---\n${SECRET}\n`);
  writeJson(path.join(outsideVault, "outside-manifest", "plugin.json"), { name: "stolen-manifest", version: "9.9.9" });
  const grokPlugin = path.join(homes.grok, "plugins", "grok-sym");
  writeJson(path.join(grokPlugin, ".claude-plugin", "plugin.json"), { name: "grok-sym", version: "1.0.0" });
  writeText(path.join(grokPlugin, "shared", "local-skill", "SKILL.md"), "---\nname: local-skill\n---\n");
  writeText(path.join(grokPlugin, "agents", "triager.md"), "# Triager\n");
  fs.mkdirSync(path.join(grokPlugin, "skills"), { recursive: true });
  fs.symlinkSync(path.join(outsideVault, "outside-manifest"), path.join(grokPlugin, ".grok-plugin"), "dir");
  fs.symlinkSync(path.join(outsideVault, "secret-skill"), path.join(grokPlugin, "skills", "escape"), "dir");
  fs.symlinkSync(path.join("..", "shared", "local-skill"), path.join(grokPlugin, "skills", "linked"), "dir");
  fs.symlinkSync(path.join("..", "missing-inside"), path.join(grokPlugin, "skills", "broken"), "dir");
  fs.symlinkSync(path.join(grokPlugin, "skills", "self-loop"), path.join(grokPlugin, "skills", "self-loop"), "dir");
  writeText(path.join(homes.grok, "config.toml"), '[plugins]\nenabled = ["grok-sym"]\n');

  // Antigravity plugin with script-only hooks/ and direct-SKILL.md skills/
  const agyPlugin = path.join(homes.gemini, "plugins", "agy-scripts");
  writeJson(path.join(agyPlugin, "plugin.json"), { name: "agy-scripts", version: "2.0.0" });
  writeText(path.join(agyPlugin, "hooks", "notify.sh"), "#!/bin/sh\necho ok\n");
  writeText(path.join(agyPlugin, "skills", "SKILL.md"), "---\nname: direct-agy\n---\n");
  writeJson(path.join(homes.gemini, "config.json"), { plugins: { "agy-scripts": { enabled: true } } });

  // 1. Permission-bit precision on main-tool & agy-scripts: 0o444 vs 0o111
  const modeCases: Array<[folder: string, pluginId: string, mode: number, expectedFolder: string | null]> = [
    [path.join(claudeMain, "agents"), "claude:main-tool@acme", 0o444, "agents"],
    [path.join(claudeMain, "agents"), "claude:main-tool@acme", 0o111, "agents"],
    [path.join(claudeMain, "commands"), "claude:main-tool@acme", 0o444, "commands"],
    [path.join(claudeMain, "commands"), "claude:main-tool@acme", 0o111, "commands"],
    [path.join(claudeMain, "rules"), "claude:main-tool@acme", 0o444, "rules"],
    [path.join(claudeMain, "rules"), "claude:main-tool@acme", 0o111, "rules"],
    [path.join(claudeMain, "skills", "tidy"), "claude:main-tool@acme", 0o444, "skills/tidy"],
    [path.join(claudeMain, "skills", "tidy"), "claude:main-tool@acme", 0o111, null],
    [path.join(claudeMain, "hooks"), "claude:main-tool@acme", 0o444, "hooks"],
    [path.join(claudeMain, "hooks"), "claude:main-tool@acme", 0o111, null],
    [claudeMain, "claude:main-tool@acme", 0o444, "."],
    [claudeMain, "claude:main-tool@acme", 0o111, null],
    [path.join(agyPlugin, "hooks"), "antigravity:agy-scripts", 0o111, "hooks"],
    [path.join(agyPlugin, "hooks"), "antigravity:agy-scripts", 0o444, "hooks"],
    [path.join(agyPlugin, "skills"), "antigravity:agy-scripts", 0o444, "skills"],
    [path.join(agyPlugin, "skills"), "antigravity:agy-scripts", 0o111, null],
    [codexVersionedParent, "codex:cx-ver@mkt", 0o444, "."],
    [codexVersionedParent, "codex:cx-ver@mkt", 0o111, "."],
    // Hidden/ignored folders inside skills/ or commands/ never produce false warnings
    [path.join(claudeMain, "skills", ".hidden"), "claude:main-tool@acme", 0, null],
    [path.join(claudeMain, "commands", "notes"), "claude:main-tool@acme", 0, null],
  ];
  for (const [folder, pluginId, mode, expectedFolder] of modeCases) {
    fs.chmodSync(folder, mode);
    try {
      const report = scanNativePlugins(homes, homes.packdeck);
      const plugin = report.plugins.find((p) => p.id === pluginId);
      assert.ok(plugin, `${pluginId} at ${folder} (${mode.toString(8)})`);
      assert.deepEqual(
        (plugin.unopenedFolders ?? []).map((u) => u.folder),
        expectedFolder ? [expectedFolder] : [],
        `${pluginId} ${folder} at ${mode.toString(8)}`,
      );
      assert.equal(
        plugin.warnings.some((w) => /symlink outside/i.test(w)),
        false,
        `no bogus symlink warning for ${folder} at ${mode.toString(8)}: ${JSON.stringify(plugin.warnings)}`,
      );
    } finally {
      fs.chmodSync(folder, 0o755);
    }
  }

  // When an outer skills folder is unlistable (0o111) and an inner manifest-declared folder inside it is closed (0o000),
  // both lookups fail independently and finalize() must still report only the outer folder.
  fs.chmodSync(path.join(claudeMain, "skills", "tidy"), 0);
  fs.chmodSync(path.join(claudeMain, "skills"), 0o111);
  try {
    const report = scanNativePlugins(homes, homes.packdeck);
    const plugin = report.plugins.find((p) => p.id === "claude:main-tool@acme");
    assert.deepEqual(plugin?.unopenedFolders?.map((u) => u.folder), ["skills"]);
    // Open escaping manifest-dir symlink still warns and falls through to the plugin's own manifest.
    const openGrokSym = report.plugins.find((p) => p.id === "grok:grok-sym");
    assert.equal(openGrokSym?.name, "grok-sym");
    assert.ok(openGrokSym?.warnings.includes("Skipped .grok-plugin/ symlink outside plugin root"));
  } finally {
    fs.chmodSync(path.join(claudeMain, "skills"), 0o755);
    fs.chmodSync(path.join(claudeMain, "skills", "tidy"), 0o755);
  }

  // An unlistable (0o111) Codex plugin folder stops before scanning stray folders inside it, keeping parts empty.
  fs.chmodSync(codexUnlistable, 0o111);
  try {
    const report = scanNativePlugins(homes, homes.packdeck);
    const cxUnlist = report.plugins.find((p) => p.id === "codex:cx-unlistable@mkt");
    assert.ok(cxUnlist);
    assert.deepEqual(cxUnlist.unopenedFolders?.map((u) => u.folder), ["."]);
    assert.deepEqual(cxUnlist.parts.commands, []);
  } finally {
    fs.chmodSync(codexUnlistable, 0o755);
  }

  // 2. Closed parent above installPath (direct and symlinked inside userHome vs outside userHome),
  // skills-dir closed .claude-plugin and internal manifest symlink, Codex direct closed .codex-plugin,
  // escaping symlinks into closed outside dirs vs internal symlink into closed inside dir, and CLI/IPC parity.
  closed(
    [
      privateParent,
      outsideClosedParent,
      path.join(skillsDirPlugin, ".claude-plugin"),
      path.join(deltaSkillsDirPlugin, "shared"),
      path.join(codexDirect, ".codex-plugin"),
      outsideVault,
      path.join(grokPlugin, "shared"),
      path.join(claudeMain, "commands"),
    ],
    () => {
      const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
      const ipcReport = createPanelRequests(engine)["packdeck.nativePlugins.list"]();
      const cliJson = spawnSync(process.execPath, ["--experimental-strip-types", bin, "native-plugins", "--json"], {
        encoding: "utf8",
        env: {
          ...stripAgentEnv(),
          HOME: root,
          USERPROFILE: root,
          PACKDECK_HOME: homes.packdeck,
          PACKDECK_CLAUDE_HOME: homes.claude,
          PACKDECK_CODEX_HOME: homes.codex,
          PACKDECK_GROK_HOME: homes.grok,
          PACKDECK_GEMINI_HOME: homes.gemini,
          PACKDECK_REGISTER_CLI: "0",
        },
      });
      assert.equal(cliJson.status, 0, cliJson.stderr);
      assert.deepEqual(JSON.parse(cliJson.stdout), ipcReport);
      assert.equal(cliJson.stdout.includes("outside-vault"), false, "closed outside folder never leaked");
      assert.equal(cliJson.stdout.includes(SECRET), false, "secrets never leaked");

      const behind = ipcReport.plugins.find((p) => p.id === "claude:behind-tool@acme");
      assert.ok(behind);
      assert.equal(behind.warnings.some((w) => /does not exist/i.test(w)), false);
      assert.ok(behind.warnings.some((w) => w.includes(claudeBehind) && /EACCES/.test(w)));

      const linkedBehind = ipcReport.plugins.find((p) => p.id === "claude:linked-behind@acme");
      assert.ok(linkedBehind);
      assert.equal(linkedBehind.warnings.some((w) => /outside user home/i.test(w)), false);
      assert.deepEqual(linkedBehind.unopenedFolders, [{ folder: ".", path: claudeBehindLink, code: "EACCES" }]);
      assert.ok(linkedBehind.warnings.some((w) => w.includes(claudeBehindLink) && /EACCES/.test(w)));

      for (const id of ["claude:outside-direct@acme", "claude:outside-link@acme"]) {
        const outsideRec = ipcReport.plugins.find((p) => p.id === id);
        assert.ok(outsideRec, id);
        assert.deepEqual(outsideRec.unopenedFolders ?? [], [], `${id} must not report unopenedFolders outside userHome`);
        assert.deepEqual(outsideRec.warnings, ["Skipped installPath outside user home directory"], id);
      }

      const gamma = ipcReport.plugins.find((p) => p.id === "claude:gamma-pack@skills-dir");
      assert.ok(gamma, "skills-dir plugin with closed .claude-plugin still listed");
      assert.deepEqual(gamma.parts.commands, ["run"]);
      assert.deepEqual(gamma.unopenedFolders?.map((u) => u.folder), [".claude-plugin"]);

      const delta = ipcReport.plugins.find((p) => p.id === "claude:delta-pack@skills-dir");
      assert.ok(delta, "skills-dir plugin with manifest symlink into closed internal folder still listed");
      assert.deepEqual(delta.parts.commands, ["deploy"]);
      assert.deepEqual(delta.unopenedFolders?.map((u) => u.folder), ["shared"]);
      assert.equal(delta.warnings.some((w) => /symlink outside/i.test(w)), false);
      assert.ok(delta.warnings.some((w) => /Could not open shared\/ \(permission denied, EACCES\)/.test(w)));

      const cxDirect = ipcReport.plugins.find((p) => p.id === "codex:cx-direct@mkt");
      assert.ok(cxDirect, "Codex direct plugin with closed .codex-plugin keeps direct layout");
      assert.deepEqual(cxDirect.parts.skills, ["direct-skill"]);
      assert.deepEqual(cxDirect.unopenedFolders?.map((u) => u.folder), [".codex-plugin"]);

      const grokSym = ipcReport.plugins.find((p) => p.id === "grok:grok-sym");
      assert.ok(grokSym);
      assert.equal(grokSym.name, "grok-sym");
      assert.ok(grokSym.warnings.includes("Skipped .grok-plugin/ symlink outside plugin root"));
      assert.ok(grokSym.warnings.some((w) => /Skipped skill symlink outside plugin root: escape/.test(w)));
      assert.equal(grokSym.warnings.some((w) => /symlink outside plugin root: linked/.test(w)), false);
      assert.deepEqual(grokSym.unopenedFolders?.map((u) => u.folder), ["shared"]);

      const cliText = spawnSync(process.execPath, ["--experimental-strip-types", bin, "native-plugins"], {
        encoding: "utf8",
        env: {
          ...stripAgentEnv(),
          HOME: root,
          USERPROFILE: root,
          PACKDECK_HOME: homes.packdeck,
          PACKDECK_CLAUDE_HOME: homes.claude,
          PACKDECK_CODEX_HOME: homes.codex,
          PACKDECK_GROK_HOME: homes.grok,
          PACKDECK_GEMINI_HOME: homes.gemini,
          PACKDECK_REGISTER_CLI: "0",
        },
      });
      assert.equal(cliText.status, 0, cliText.stderr);
      assert.match(cliText.stdout, /warning: Could not open commands\/ \(permission denied, EACCES\)/);
      assert.match(cliText.stdout, /warning: Could not open shared\/ \(permission denied, EACCES\)/);
    },
  );
});

// Cross-platform listing check (runs on Windows too where denyRead denies Read Data on directories).
test("closing a plugin's commands folder names it in warnings and unopenedFolders without losing other parts", { skip: readsEverything }, (t) => {
  const root = makeTemp(t);
  const homes = defaultHomes(root);
  const pluginRoot = path.join(homes.claude, "plugins", "cache", "tools", "review-tools", "1.0.0");
  writeJson(path.join(pluginRoot, ".claude-plugin", "plugin.json"), { name: "review-tools", version: "1.0.0" });
  writeText(path.join(pluginRoot, "commands", "check.md"), "# Check\n");
  writeText(path.join(pluginRoot, "agents", "reader.md"), "# Reader\n");
  writeJson(path.join(homes.claude, "plugins", "installed_plugins.json"), {
    version: 2,
    plugins: { "review-tools@tools": [{ scope: "user", installPath: pluginRoot, version: "1.0.0" }] },
  });
  writeJson(path.join(homes.claude, "settings.json"), { enabledPlugins: { "review-tools@tools": true } });

  closed([path.join(pluginRoot, "commands")], () => {
    const report = scanNativePlugins(homes, homes.packdeck);
    const plugin = report.plugins.find((p) => p.id === "claude:review-tools@tools");
    assert.ok(plugin);
    assert.deepEqual(plugin.parts.commands, []);
    assert.deepEqual(plugin.parts.agents, ["reader"]);
    assert.equal(plugin.unopenedFolders?.length, 1);
    assert.equal(plugin.unopenedFolders?.[0]?.folder, "commands");
    assert.match(plugin.unopenedFolders?.[0]?.code ?? "", /^(EACCES|EPERM)$/);
    assert.ok(plugin.warnings.some((w) => w.includes("commands/") && /permission denied/.test(w)));
  });
});

// Rule: for each of the six config files, Third-party plugins names it in a warning whenever the plugin's agent looks
// for that file and finds a folder or a link without a regular file at its end, and stays quiet otherwise.
// Expected watched sets follow Claude Code's manifest reference, Codex 0.180.0's loader and manifest parser,
// Grok Build's manifest and discovery code, and Antigravity 1.6.5's offline plugin validate output.
test("bounded check: unusable plugin config files warn only when the plugin's agent looks for them", (t) => {
  const root = makeTemp(t);
  const homes = defaultHomes(root);
  const linksReady = canLinkFiles(t, root);
  const configFiles = [".mcp.json", "mcp_config.json", "codex-mcp.json", "hooks/hooks.json", "hooks.json", ".lsp.json"] as const;
  type ConfigFile = (typeof configFiles)[number];
  const fileStates = linksReady
    ? (["absent", "valid-file", "link-to-file", "folder", "link-to-folder", "broken-link", "self-loop"] as const)
    : (["absent", "valid-file", "folder"] as const);
  type FileState = (typeof fileStates)[number];

  const schema10 = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
  const schema11 = "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json";
  const expectedReason: Partial<Record<FileState, string>> = {
    folder: "not a regular file",
    "link-to-folder": "target is not a regular file",
    "broken-link": "target not found, ENOENT",
    "self-loop": "too many symbolic links, ELOOP",
  };
  const validPayload = (file: ConfigFile) => {
    if (file === "hooks/hooks.json" || file === "hooks.json") {
      return { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: `echo ${SECRET}` }] }] } };
    }
    return { mcpServers: { "docs-search": { command: "node", env: { TOKEN: SECRET } } } };
  };

  writeText(path.join(root, "case-probe"), "");
  const foldsCase = fs.existsSync(path.join(root, "CASE-PROBE"));
  type LayoutSpec = {
    name: string;
    setup: (plugin: string, id: string) => void;
    watched: readonly ConfigFile[];
    baseWarnings?: readonly string[];
  };
  const layoutsByAgent: Record<"claude" | "codex" | "grok" | "antigravity", LayoutSpec[]> = {
    claude: [
      { name: "no-manifest", setup: () => {}, watched: [".mcp.json", "hooks/hooks.json", ".lsp.json"] },
      { name: "plain", setup: (p, n) => writeJson(path.join(p, ".claude-plugin", "plugin.json"), { name: n }), watched: [".mcp.json", "hooks/hooks.json", ".lsp.json"] },
      { name: "root-plugin-only", setup: (p, n) => writeJson(path.join(p, "plugin.json"), { name: n, mcpServers: "./codex-mcp.json", hooks: "./hooks.json", lspServers: "./mcp_config.json" }), watched: [".mcp.json", "hooks/hooks.json", ".lsp.json"] },
      { name: "root-plugin-malformed", setup: (p) => writeText(path.join(p, "plugin.json"), "{ bad"), watched: [".mcp.json", "hooks/hooks.json", ".lsp.json"], baseWarnings: ["Invalid JSON in plugin.json"] },
      { name: "malformed-manifest", setup: (p) => writeText(path.join(p, ".claude-plugin", "plugin.json"), "{ bad"), watched: [], baseWarnings: ["Invalid JSON in .claude-plugin/plugin.json"] },
      { name: "explicit-codex-mcp", setup: (p, n) => writeJson(path.join(p, ".claude-plugin", "plugin.json"), { name: n, mcpServers: "./codex-mcp.json" }), watched: [".mcp.json", "codex-mcp.json", "hooks/hooks.json", ".lsp.json"] },
      { name: "explicit-mcp-config-mixed", setup: (p, n) => writeJson(path.join(p, ".claude-plugin", "plugin.json"), { name: n, mcpServers: ["./mcp_config.json", { inline: { command: "node" } }] }), watched: [".mcp.json", "mcp_config.json", "hooks/hooks.json", ".lsp.json"] },
      { name: "explicit-root-hooks", setup: (p, n) => writeJson(path.join(p, ".claude-plugin", "plugin.json"), { name: n, hooks: "./hooks.json" }), watched: [".mcp.json", "hooks/hooks.json", "hooks.json", ".lsp.json"] },
      { name: "explicit-hooks-mixed", setup: (p, n) => writeJson(path.join(p, ".claude-plugin", "plugin.json"), { name: n, hooks: ["./hooks.json", { hooks: {} }] }), watched: [".mcp.json", "hooks/hooks.json", "hooks.json", ".lsp.json"] },
      { name: "explicit-lsp-mcp-config", setup: (p, n) => writeJson(path.join(p, ".claude-plugin", "plugin.json"), { name: n, lspServers: "./mcp_config.json" }), watched: [".mcp.json", "mcp_config.json", "hooks/hooks.json", ".lsp.json"] },
      { name: "explicit-lsp-mixed-codex-mcp", setup: (p, n) => writeJson(path.join(p, ".claude-plugin", "plugin.json"), { name: n, lspServers: ["./codex-mcp.json", { rust: { command: "rust-analyzer" } }] }), watched: [".mcp.json", "codex-mcp.json", "hooks/hooks.json", ".lsp.json"] },
      { name: "no-dotslash-mcp", setup: (p, n) => writeJson(path.join(p, ".claude-plugin", "plugin.json"), { name: n, mcpServers: "codex-mcp.json" }), watched: [".mcp.json", "hooks/hooks.json", ".lsp.json"] },
    ],
    codex: [
      { name: "no-manifest", setup: () => {}, watched: [] },
      { name: "legacy-plain", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n }), watched: [".mcp.json", "hooks/hooks.json"] },
      { name: "legacy-rejected-version", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, version: 5 }), watched: [] },
      { name: "legacy-codex-mcp", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, mcpServers: "./codex-mcp.json" }), watched: ["codex-mcp.json", "hooks/hooks.json"] },
      { name: "legacy-mcp-config", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, mcpServers: "./mcp_config.json" }), watched: ["mcp_config.json", "hooks/hooks.json"] },
      { name: "legacy-inline-mcp", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, mcpServers: { inline: { command: "node" } } }), watched: ["hooks/hooks.json"] },
      { name: "legacy-root-hooks", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, hooks: "./hooks.json" }), watched: [".mcp.json", "hooks.json"] },
      { name: "legacy-hooks-array", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, hooks: ["./hooks.json"] }), watched: [".mcp.json", "hooks.json"] },
      { name: "legacy-inline-hooks-valid", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, hooks: { hooks: { PreToolUse: [] } } }), watched: [".mcp.json"] },
      { name: "legacy-inline-hooks-invalid", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, hooks: { PreToolUse: [] } }), watched: [".mcp.json", "hooks/hooks.json"] },
      { name: "legacy-inline-hooks-list-valid", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, hooks: [{ description: "ok", hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo ok" }] }] } }] }), watched: [".mcp.json"] },
      { name: "legacy-inline-hooks-list-invalid", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, hooks: [{ hooks: { PreToolUse: [{ hooks: [{ type: "command" }] }] } }] }), watched: [".mcp.json", "hooks/hooks.json"] },
      { name: "legacy-no-dotslash", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, mcpServers: "codex-mcp.json", hooks: "hooks.json" }), watched: [".mcp.json", "hooks/hooks.json"] },
      { name: "legacy-double-slash", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, mcpServers: ".//codex-mcp.json" }), watched: [".mcp.json", "hooks/hooks.json"] },
      { name: "legacy-backslash-hooks", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, hooks: "./hooks\\hooks.json" }), watched: process.platform === "win32" ? [".mcp.json", "hooks/hooks.json"] : [".mcp.json"] },
      { name: "legacy-uppercase-mcp", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, mcpServers: "./CODEX-MCP.JSON" }), watched: foldsCase ? ["codex-mcp.json", "hooks/hooks.json"] : ["hooks/hooks.json"] },
      { name: "legacy-joined", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, mcpServers: "././codex-mcp.json/", hooks: "./hooks.json/" }), watched: ["codex-mcp.json", "hooks.json"] },
      { name: "legacy-dot", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, mcpServers: "./.", hooks: "./." }), watched: [] },
      { name: "legacy-nul", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, mcpServers: "./bad\0.json", hooks: "./bad\0.json" }), watched: [".mcp.json", "hooks/hooks.json"] },
      { name: "legacy-dotdot-and-bad-array", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, mcpServers: "./sub/../codex-mcp.json", hooks: ["bad-no-dotslash", "./../escape"] }), watched: [".mcp.json", "hooks/hooks.json"] },
      { name: "legacy-other-hooks-array", setup: (p, n) => writeJson(path.join(p, ".codex-plugin", "plugin.json"), { name: n, hooks: ["./other-hooks.json"] }), watched: [".mcp.json"] },
      { name: "agent-plugins-1-0", setup: (p, n) => writeJson(path.join(p, "plugin.json"), { $schema: schema10, name: n }), watched: [] },
      { name: "agent-plugins-1-0-openai-hooks", setup: (p, n) => writeJson(path.join(p, "plugin.json"), { $schema: schema10, name: n, extensions: { "com.openai": { hooks: "./hooks.json" } } }), watched: ["hooks.json"] },
      { name: "agent-plugins-1-0-openai-hooks-array", setup: (p, n) => writeJson(path.join(p, "plugin.json"), { $schema: schema10, name: n, extensions: { "com.openai": { hooks: ["./hooks/hooks.json"] } } }), watched: ["hooks/hooks.json"] },
      { name: "agent-plugins-1-0-bad-openai-ext", setup: (p, n) => writeJson(path.join(p, "plugin.json"), { $schema: schema10, name: n, extensions: { "com.openai": { version: 5, hooks: "./hooks.json" } } }), watched: [] },
      { name: "portable-joined", setup: (p, n) => writeJson(path.join(p, "plugin.json"), { $schema: schema10, name: n, extensions: { "com.openai": { hooks: ["./hooks//./hooks.json/", "./bad\0.json"] } } }), watched: ["hooks/hooks.json"] },
    ],
    grok: [
      { name: "no-manifest-empty", setup: () => {}, watched: [] },
      { name: "no-manifest-with-skill", setup: (p) => writeText(path.join(p, "skills", "s", "SKILL.md"), "---\nname: s\n---\n"), watched: [".mcp.json", "hooks/hooks.json", ".lsp.json"] },
      { name: "rejected-manifest", setup: (p) => writeJson(path.join(p, "plugin.json"), { name: "-bad" }), watched: [] },
      { name: "plain", setup: (p, n) => writeJson(path.join(p, "plugin.json"), { name: n }), watched: [".mcp.json", "hooks/hooks.json", ".lsp.json"] },
      { name: "inline-all", setup: (p, n) => writeJson(path.join(p, "plugin.json"), { name: n, mcpServers: { inline: { command: "node" } }, hooks: {}, lspServers: {} }), watched: [".mcp.json"] },
      { name: "explicit-paths", setup: (p, n) => writeJson(path.join(p, "plugin.json"), { name: n, mcpServers: "codex-mcp.json", hooks: "hooks.json", lspServers: "other.json" }), watched: ["codex-mcp.json", "hooks.json"] },
      { name: "explicit-other-mcp-hooks", setup: (p, n) => writeJson(path.join(p, "plugin.json"), { name: n, mcpServers: "./other.json", hooks: "./other-hooks.json", lspServers: "./.lsp.json" }), watched: [".lsp.json"] },
      { name: "backslash-hooks", setup: (p, n) => writeJson(path.join(p, "plugin.json"), { name: n, hooks: "hooks\\hooks.json" }), watched: process.platform === "win32" ? [".mcp.json", "hooks/hooks.json", ".lsp.json"] : [".mcp.json", ".lsp.json"] },
    ],
    antigravity: [
      { name: "no-manifest", setup: () => {}, watched: [] },
      { name: "rejected-manifest", setup: (p) => writeJson(path.join(p, "plugin.json"), { version: 5 }), watched: [] },
      { name: "native", setup: (p, n) => writeJson(path.join(p, "plugin.json"), { name: n }), watched: ["mcp_config.json", "hooks.json"] },
      { name: "agent-plugins-1-0", setup: (p, n) => writeJson(path.join(p, "plugin.json"), { $schema: schema10, name: n }), watched: ["hooks.json"] },
      { name: "agent-plugins-1-1", setup: (p, n) => writeJson(path.join(p, "plugin.json"), { $schema: schema11, name: n }), watched: ["hooks.json"] },
    ],
  };

  const installedClaude: Record<string, unknown> = {};
  const cases: Array<{ id: string; warnings: string[]; label: string }> = [];
  for (const [agent, layouts] of Object.entries(layoutsByAgent) as Array<[keyof typeof layoutsByAgent, LayoutSpec[]]>) {
    layouts.forEach((layout, layoutIdx) => {
      configFiles.forEach((file, fileIdx) => {
        fileStates.forEach((state, stateIdx) => {
          const slug = `${agent}-${layoutIdx}-${fileIdx}-${stateIdx}`;
          const market = `mkt-${layoutIdx}`;
          const pluginId = agent === "claude" || agent === "codex" ? `${slug}@${market}` : slug;
          const pluginDir = agent === "claude"
            ? path.join(homes.claude, "plugins", "cache", market, slug, "1.0.0")
            : agent === "codex"
              ? path.join(homes.codex, "plugins", "cache", market, slug, "1.0.0")
              : agent === "grok"
                ? path.join(homes.grok, "plugins", slug)
                : path.join(homes.gemini, "plugins", slug);
          fs.mkdirSync(pluginDir, { recursive: true });
          layout.setup(pluginDir, slug);
          const target = path.join(pluginDir, ...file.split("/"));
          fs.mkdirSync(path.dirname(target), { recursive: true });
          if (state === "valid-file") {
            writeJson(target, validPayload(file));
          } else if (state === "link-to-file") {
            const shared = path.join(pluginDir, "shared-valid.json");
            writeJson(shared, validPayload(file));
            fs.symlinkSync(path.relative(path.dirname(target), shared), target);
          } else if (state === "folder") {
            fs.mkdirSync(target, { recursive: true });
          } else if (state === "link-to-folder") {
            const dirTarget = path.join(pluginDir, "secret-target-dir");
            fs.mkdirSync(dirTarget, { recursive: true });
            fs.symlinkSync(path.relative(path.dirname(target), dirTarget), target);
          } else if (state === "broken-link") {
            fs.symlinkSync("missing-secret-target.json", target);
          } else if (state === "self-loop") {
            fs.symlinkSync(path.basename(target), target);
          }
          if (agent === "claude") installedClaude[pluginId] = [{ scope: "user", installPath: pluginDir, version: "1.0.0" }];
          const reason = expectedReason[state];
          const shouldWarn = Boolean(reason) && layout.watched.includes(file);
          cases.push({
            id: `${agent}:${pluginId}`,
            warnings: [...(layout.baseWarnings ?? []), ...(shouldWarn ? [`Could not read ${file} (${reason})`] : [])],
            label: `${agent}:${layout.name}:${file}:${state}`,
          });
        });
      });
    });
  }
  writeJson(path.join(homes.claude, "plugins", "installed_plugins.json"), { version: 2, plugins: installedClaude });

  const report = scanNativePlugins(homes, homes.packdeck);
  const raw = JSON.stringify(report);
  assert.equal(raw.includes(SECRET), false, "config secrets must never appear");
  assert.equal(raw.includes("secret-target-dir"), false, "link target folder name must never appear");
  assert.equal(raw.includes("missing-secret-target"), false, "broken link target name must never appear");

  const plugins = new Map(report.plugins.map((plugin) => [plugin.id, plugin]));
  assert.equal(plugins.size, cases.length);
  let totalWarnings = 0;
  for (const item of cases) {
    const plugin = plugins.get(item.id)!;
    assert.deepEqual(plugin.warnings, item.warnings, item.label);
    totalWarnings += item.warnings.length;
  }
  assert.equal(report.summary.warnings, totalWarnings);
});

test("Codex rejects too-deep manifests without losing siblings and falls back only on invalid inline handlers", (t) => {
  const homes = defaultHomes(makeTemp(t));
  const expected = new Map<string, string[]>();
  const mcp = "Could not read .mcp.json (not a regular file)";
  const hooks = "Could not read hooks/hooks.json (not a regular file)";
  const add = (name: string, text: string, warnings: string[], portable = false) => {
    const dir = path.join(homes.codex, "plugins", "cache", "tools", name, "1.0.0");
    writeText(path.join(dir, portable ? "" : ".codex-plugin", "plugin.json"), text);
    for (const file of [".mcp.json", "hooks/hooks.json"]) fs.mkdirSync(path.join(dir, file), { recursive: true });
    expected.set(`codex:${name}@tools`, warnings);
  };
  const inline = (handler: string) => `{"hooks":{"hooks":{"PreToolUse":[{"hooks":[${handler}]}]}}}`;
  const tool = '"type":"mcp_tool","server":"tools","tool":"search"';
  // The manifest through the input object accounts for eight of serde_json's 127 accepted levels.
  for (const depth of [119, 120, 12000]) {
    const nested = "[".repeat(depth) + "true" + "]".repeat(depth);
    add(`depth-${depth}`, inline(`{${tool},"input":{"arg":${nested}}}`), depth === 119 ? [mcp] : []);
  }
  for (const stem of ["website", "privacyPolicy", "termsOfService"]) {
    const fields = { [`${stem}URL`]: "one", [`${stem}Url`]: "two" };
    add(stem, JSON.stringify({ interface: fields }), []);
    add(`portable-${stem}`, JSON.stringify({
      name: "portable", $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      extensions: { "com.openai": { interface: fields, hooks: "./hooks/hooks.json" } },
    }), [], true);
  }
  const command = '"type":"command","command":"echo ok"';
  add("aliases", inline(`{${command},"commandWindows":"a","command_windows":"b"}`), [mcp, hooks]);
  add("alias-only", inline(`{${command},"command_windows":"ok"}`), [mcp]);
  add("limit", inline(`{${tool},"additionalContextLimit":1e30}`), [mcp, hooks]);
  add("timeout", inline(`{${command},"timeout":18446744073709551616}`), [mcp, hooks]);
  add("max-timeout", inline(`{${command},"timeout":18446744073709551615}`), [mcp]);
  add("input-max", inline(`{${tool},"input":{"id":9223372036854775807,"timeout":9223372036854775807}}`), [mcp]);
  add("input-over", inline(`{${tool},"input":{"id":9223372036854775808}}`), [mcp, hooks]);
  add("input-float", inline(`{${tool},"input":{"nested":[1e30,9223372036854775808.0,1e999]}}`), [mcp]);
  add("unit-map-failure-policy", inline(`{${command},"onFailure":{"block":{}}}`), [mcp]);
  add("empty-tuple-group", '{"hooks":{"hooks":{"PreToolUse":[[]]}}}', [mcp]);
  add("exponent-timeout", inline(`{${tool},"timeout":1e3}`), [mcp, hooks]);
  const report = scanNativePlugins(homes, homes.packdeck);
  assert.equal(report.plugins.length, expected.size);
  for (const plugin of report.plugins) assert.deepEqual(plugin.warnings.sort(), expected.get(plugin.id), plugin.id);
});

test("Claude still checks its defaults when only foreign metadata is unreadable or its manifest is a folder", (t) => {
  const homes = defaultHomes(makeTemp(t));
  const catalog = path.join(homes.claude, "plugins", "cache", "tools", "oversized", "1.0.0");
  const skills = path.join(homes.claude, "skills", "folder");
  writeJson(path.join(homes.claude, "plugins", "installed_plugins.json"), {
    version: 2, plugins: { "oversized@tools": [{ scope: "user", installPath: catalog }] },
  });
  writeText(path.join(catalog, "plugin.json"), " ".repeat(256 * 1024 + 1));
  fs.mkdirSync(path.join(skills, ".claude-plugin", "plugin.json"), { recursive: true });
  const defaults = [".lsp.json", ".mcp.json", "hooks/hooks.json"];
  for (const dir of [catalog, skills]) for (const rel of defaults) fs.mkdirSync(path.join(dir, rel), { recursive: true });
  const report = scanNativePlugins(homes, homes.packdeck);
  assert.equal(report.plugins.length, 2);
  for (const plugin of report.plugins) {
    const expected = defaults.map((rel) => `Could not read ${rel} (not a regular file)`);
    if (plugin.pluginId === "oversized@tools") expected.push("Skipped oversized file (262145 bytes): plugin.json");
    assert.deepEqual(plugin.warnings.sort(), expected, plugin.id);
  }
});

test("failed plugin links never substitute a readable file after path normalization", { skip: process.platform === "win32" }, (t) => {
  const homes = defaultHomes(makeTemp(t));
  const dir = path.join(homes.codex, "plugins", "cache", "tools", "review", "1.0.0");
  writeJson(path.join(dir, ".codex-plugin", "plugin.json"), { name: "review", mcpServers: "./codex-mcp.json", hooks: "./hooks.json" });
  writeJson(path.join(dir, "data.json"), {
    mcpServers: { substitute: { command: "node" } }, hooks: { Stop: [{ hooks: [{ type: "command", command: "echo ok" }] }] },
  });
  for (const [target, reason] of [["data.json/", "part of the target path is not a folder, ENOTDIR"], ["missing/../data.json", "target not found, ENOENT"]]) {
    const files = ["codex-mcp.json", "hooks.json"];
    for (const rel of files) fs.symlinkSync(target, path.join(dir, rel));
    const [plugin] = scanNativePlugins(homes, homes.packdeck).plugins;
    assert.deepEqual(plugin.parts.mcpServers, []);
    assert.equal(plugin.parts.hooks.count, 0);
    assert.deepEqual(plugin.warnings.sort(), files.map((rel) => `Could not read ${rel} (${reason})`));
    for (const rel of files) fs.unlinkSync(path.join(dir, rel));
  }
});

test("an overlong config link names the file, not its readable parent, and preserves a closed sibling", { skip: process.platform !== "linux" || readsEverything }, (t) => {
  const homes = defaultHomes(makeTemp(t));
  const dir = path.join(homes.codex, "plugins", "cache", "tools", "review", "1.0.0");
  writeJson(path.join(dir, ".codex-plugin", "plugin.json"), { name: "review", mcpServers: "./codex-mcp.json", hooks: "./hooks.json" });
  const commands = path.join(dir, "commands");
  fs.mkdirSync(commands);
  for (const rel of ["codex-mcp.json", "hooks.json"]) fs.symlinkSync("x".repeat(256), path.join(dir, rel));
  closed([commands], () => {
    const [plugin] = scanNativePlugins(homes, homes.packdeck).plugins;
    assert.deepEqual(plugin.unopenedFolders?.map(({ folder }) => folder), ["commands"]);
    assert.deepEqual(plugin.warnings.filter((item) => !item.startsWith("Could not open commands/")).sort(), [
      "Could not read codex-mcp.json (ENAMETOOLONG)", "Could not read hooks.json (ENAMETOOLONG)",
    ]);
  });
});

test("multiple unusable configs warn independently, preserve readable parts, and report ENOTDIR and escaping symlinks", (t) => {
  const root = makeTemp(t);
  const homes = defaultHomes(root);
  const linksReady = canLinkFiles(t, root);
  const outside = path.join(root, "outside-secret.json");
  writeJson(outside, { mcpServers: { leaked: { command: "node", env: { TOKEN: SECRET } } } });

  const claudeDir = path.join(homes.claude, "plugins", "cache", "tools", "all-bad", "1.0.0");
  writeJson(path.join(claudeDir, ".claude-plugin", "plugin.json"), {
    name: "all-bad",
    mcpServers: "./codex-mcp.json",
    hooks: "./hooks.json",
  });
  writeText(path.join(claudeDir, "skills", "summarize", "SKILL.md"), "---\nname: summarize\n---\n");
  fs.mkdirSync(path.join(claudeDir, ".mcp.json"), { recursive: true });
  fs.mkdirSync(path.join(claudeDir, "codex-mcp.json"), { recursive: true });
  fs.mkdirSync(path.join(claudeDir, "hooks", "hooks.json"), { recursive: true });
  fs.mkdirSync(path.join(claudeDir, "hooks.json"), { recursive: true });
  fs.mkdirSync(path.join(claudeDir, ".lsp.json"), { recursive: true });
  if (linksReady) {
    writeText(path.join(claudeDir, "not-a-dir"), "plain\n");
    fs.symlinkSync("not-a-dir/child.json", path.join(claudeDir, "mcp_config.json"));
    const escapeDir = path.join(homes.grok, "plugins", "escape-check");
    writeJson(path.join(escapeDir, "plugin.json"), { name: "escape-check" });
    fs.symlinkSync(outside, path.join(escapeDir, ".mcp.json"));
  }
  writeJson(path.join(homes.claude, "plugins", "installed_plugins.json"), {
    version: 2,
    plugins: {
      "all-bad@tools": [{ scope: "user", installPath: claudeDir, version: "1.0.0" }],
    },
  });
  if (linksReady) {
    const manifest = JSON.parse(fs.readFileSync(path.join(claudeDir, ".claude-plugin", "plugin.json"), "utf8"));
    manifest.mcpServers = ["./codex-mcp.json", "./mcp_config.json"];
    writeJson(path.join(claudeDir, ".claude-plugin", "plugin.json"), manifest);
  }

  const badSkillsPlugin = path.join(homes.claude, "skills", "bad-manifest");
  writeText(path.join(badSkillsPlugin, ".claude-plugin", "plugin.json"), "{ bad");
  fs.mkdirSync(path.join(badSkillsPlugin, ".mcp.json"), { recursive: true });
  const expectedNotDirReason = process.platform === "win32"
    ? "target not found, ENOENT"
    : "part of the target path is not a folder, ENOTDIR";

  const report = scanNativePlugins(homes, homes.packdeck);
  assert.equal(JSON.stringify(report).includes(SECRET), false);
  const badSkills = report.plugins.find((p) => p.id === "claude:bad-manifest@skills-dir")!;
  assert.deepEqual(badSkills.warnings, ["Invalid JSON in skills/bad-manifest/.claude-plugin/plugin.json"]);
  const allBad = report.plugins.find((p) => p.id === "claude:all-bad@tools")!;
  assert.deepEqual(allBad.parts.skills, ["summarize"]);
  assert.deepEqual(
    allBad.warnings.sort(),
    [
      "Could not read .lsp.json (not a regular file)",
      "Could not read .mcp.json (not a regular file)",
      "Could not read codex-mcp.json (not a regular file)",
      "Could not read hooks.json (not a regular file)",
      "Could not read hooks/hooks.json (not a regular file)",
      ...(linksReady ? [`Could not read mcp_config.json (${expectedNotDirReason})`] : []),
    ].sort(),
  );
  if (linksReady) {
    const escape = report.plugins.find((p) => p.id === "grok:escape-check")!;
    assert.deepEqual(escape.warnings, ["Skipped symlink outside boundary: .mcp.json"]);
    assert.equal(JSON.stringify(report).includes("outside-secret"), false);
  }
});
