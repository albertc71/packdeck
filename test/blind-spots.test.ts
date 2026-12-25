import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { agentName } from "../src/harness-registry.ts";
import { computeBlindSpots } from "../src/blind-spots.ts";
import { openEngine } from "../src/engine.ts";
import { SKILL_MD_BYTES } from "../src/front-matter.ts";
import type { Homes } from "../src/types.ts";
import { plainFolder } from "./scratch-folder.ts";

const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const toolkit = fileURLToPath(new URL("fixtures/toolkit/", import.meta.url));

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function writeSkill(dir: string, name: string, description: string): void {
  writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\nRead the project instructions before making changes.\n`);
}

function treeDigest(base: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(dir, entry.name);
      const stat = fs.lstatSync(full, { bigint: true });
      hash.update(`${path.relative(base, full)}|${stat.mode}|${stat.mtimeNs}\n`);
      if (entry.isDirectory()) walk(full);
      else hash.update(fs.readFileSync(full));
    }
  };
  walk(base);
  return hash.digest("hex");
}

// Only Claude Code and Codex exist on this computer; every other agent folder is absent, so its findings are none.
function makeFixture(t: test.TestContext, inactiveAgents: Homes["inactiveAgents"] = []) {
  const tmp = plainFolder("packdeck-blind-spots-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dir = (name: string) => path.join(tmp, name);
  for (const name of ["claude", "codex", "agents"]) fs.mkdirSync(dir(name), { recursive: true });
  const homes: Homes = {
    userHome: tmp,
    packdeck: dir("packdeck"),
    claude: dir("claude"),
    codex: dir("codex"),
    gemini: dir("gemini"),
    grok: dir("grok"),
    pi: dir("pi"),
    copilot: dir("copilot"),
    opencode: dir("opencode"),
    cursor: dir("cursor"),
    agents: dir("agents"),
    inactiveAgents,
    skillRoots: [
      { id: "claude", path: path.join(dir("claude"), "skills"), harnesses: ["claude", "grok", "kimi"], configHarnesses: ["claude", "grok"] },
      { id: "agents", path: path.join(dir("agents"), "skills"), harnesses: ["codex", "antigravity", "grok", "pi", "copilot", "kimi", "opencode"], configHarnesses: ["codex", "grok", "pi"] },
      { id: "codex", path: path.join(dir("codex"), "skills"), harnesses: ["codex"], configHarnesses: ["codex"] },
    ],
  };
  return { tmp, homes };
}

test("a skill only one shared folder holds is reported as skipped by the agent that does not read that folder", (t) => {
  const { homes } = makeFixture(t);
  writeSkill(path.join(homes.agents, "skills", "agents-only"), "agents-only", "Lives in ~/.agents/skills");
  writeSkill(path.join(homes.claude, "skills", "claude-only"), "claude-only", "Lives in ~/.claude/skills");
  writeSkill(path.join(homes.claude, "skills", "both"), "both", "Same name in both folders");
  writeSkill(path.join(homes.agents, "skills", "both"), "both", "Same name in both folders");

  const audit = computeBlindSpots(homes, homes.packdeck);

  assert.deepEqual(
    audit.skippedFolders.map(({ display, folder, skills, readBy }) => ({ display, folder, skills, readBy })),
    [
      { display: "Claude Code", folder: path.join(homes.agents, "skills"), skills: ["agents-only"], readBy: ["Codex"] },
      { display: "Codex", folder: path.join(homes.claude, "skills"), skills: ["claude-only"], readBy: ["Claude Code"] },
    ],
  );
});

test("a paused agent is not reported as skipping a folder", (t) => {
  const { homes } = makeFixture(t, ["codex"]);
  writeSkill(path.join(homes.claude, "skills", "claude-only"), "claude-only", "Lives in ~/.claude/skills");

  assert.deepEqual(computeBlindSpots(homes, homes.packdeck).skippedFolders, []);
});

test("a skill quarantined, or switched off in every detected agent that reads its folder, is not reported as skipped", (t) => {
  const { homes, tmp } = makeFixture(t);
  // Antigravity reads ~/.agents/skills and switches a skill there off by moving its folder into quarantine.
  fs.mkdirSync(homes.gemini, { recursive: true });
  writeSkill(path.join(homes.agents, "skills", "parked"), "parked", "Set aside until the next release");
  writeSkill(path.join(homes.claude, "skills", "claude-off"), "claude-off", "Switched off in Claude Code");
  writeSkill(path.join(homes.claude, "skills", "claude-on"), "claude-on", "Still on in Claude Code");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [tmp], registerWithCli: false });
  engine.scan();
  engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "parked", harness: "antigravity", enabled: false });
  engine.skillSwitch("claude-off", false, "installed:claude", { harness: "claude" });
  assert.equal(fs.existsSync(path.join(homes.agents, "skills", "parked")), false, "parked is quarantined");

  const audit = computeBlindSpots(homes, homes.packdeck);

  assert.deepEqual(
    audit.skippedFolders.map(({ display, folder, skills, readBy }) => ({ display, folder, skills, readBy })),
    [
      { display: "Antigravity", folder: path.join(homes.claude, "skills"), skills: ["claude-on"], readBy: ["Claude Code"] },
      { display: "Codex", folder: path.join(homes.claude, "skills"), skills: ["claude-on"], readBy: ["Claude Code"] },
    ],
  );
});

test("a workspace skills folder one detected agent does not read is reported with the folder name", (t) => {
  const { homes, tmp } = makeFixture(t);
  const workspace = path.join(tmp, "repo");
  writeSkill(path.join(workspace, ".agents", "skills", "repo-skill"), "repo-skill", "Repo-local skill");

  const audit = computeBlindSpots(homes, homes.packdeck, { workspaceDir: workspace });

  assert.deepEqual(
    audit.skippedFolders.map(({ display, folder, skills }) => ({ display, folder, skills })),
    [{ display: "Claude Code", folder: ".agents/skills", skills: ["repo-skill"] }],
  );
});

test("descriptions are reported only past each agent's own cap, and an agent with no documented cap reports none", (t) => {
  const { homes } = makeFixture(t);
  // Grok Build reads both folders below but documents no description cap.
  fs.mkdirSync(homes.grok, { recursive: true });
  const listed = "Review a pull request for regressions, missing tests, and accessibility issues. ".repeat(25);
  const description = (chars: number) => `${listed.slice(0, chars - 1)}.`;
  for (const chars of [1535, 1536, 1537]) writeSkill(path.join(homes.claude, "skills", `review-${chars}`), `review-${chars}`, description(chars));
  for (const chars of [1024, 1025]) writeSkill(path.join(homes.agents, "skills", `review-${chars}`), `review-${chars}`, description(chars));
  writeFile(path.join(homes.claude, "skills", "review-on-request", "SKILL.md"),
    `---\nname: review-on-request\ndescription: ${JSON.stringify(description(1520))}\nwhen_to_use: Before merging code\n---\n\nCheck the final diff.\n`);

  const audit = computeBlindSpots(homes, homes.packdeck);

  // Codex omits descriptions by default (0.176.0+), so its 1,025-char description is not clipped until turned back on.
  assert.deepEqual(
    audit.clippedDescriptions.map(({ display, skill, chars, capChars }) => ({ display, skill, chars, capChars })),
    [
      { display: "Claude Code", skill: "review-on-request", chars: 1540, capChars: 1536 },
      { display: "Claude Code", skill: "review-1537", chars: 1537, capChars: 1536 },
    ],
  );

  writeFile(path.join(homes.codex, "config.toml"), "[features]\nomit_skill_descriptions = false\n");
  const withDescriptions = computeBlindSpots(homes, homes.packdeck);
  assert.deepEqual(
    withDescriptions.clippedDescriptions.map(({ display, skill, chars, capChars }) => ({ display, skill, chars, capChars })),
    [
      { display: "Claude Code", skill: "review-on-request", chars: 1540, capChars: 1536 },
      { display: "Claude Code", skill: "review-1537", chars: 1537, capChars: 1536 },
      { display: "Codex", skill: "review-1025", chars: 1025, capChars: 1024 },
    ],
  );
});

// Intent: PACK-1050 — Codex 0.176.0+ omits skill descriptions from its initial list by default, showing only names and
// locations unless [features] omit_skill_descriptions = false is set in Codex config.toml.
test("Codex budgets names and locations by default, and adds descriptions when Codex settings turn them back on", (t) => {
  const { homes } = makeFixture(t);
  const prefix = "Review a pull request for regressions and check all changed tests. ".repeat(8);
  const desc500 = `${prefix.slice(0, 499)}.`;
  const desc1025 = `${prefix.repeat(3).slice(0, 1024)}.`;
  const names: string[] = [];
  for (let index = 0; index < 20; index++) {
    const name = `check-${String(index).padStart(2, "0")}`;
    names.push(name);
    writeSkill(path.join(homes.agents, "skills", name), name, desc500);
  }
  names.push("review-1025");
  writeSkill(path.join(homes.agents, "skills", "review-1025"), "review-1025", desc1025);

  const expectedLocationTotal = names.reduce(
    (sum, name) => sum + name.length + path.join(homes.agents, "skills", name, "SKILL.md").length,
    0,
  );
  const expectedWithDescriptionsTotal = expectedLocationTotal + 20 * 500 + 1024;

  // Default Codex: stays well under the 8,000-character fallback budget and reports no clipped descriptions.
  const defaultFallback = computeBlindSpots(homes, homes.packdeck);
  assert.equal(defaultFallback.clippedDescriptions.filter((item) => item.harness === "codex").length, 0);
  assert.equal(defaultFallback.listingBudgets.filter((item) => item.harness === "codex").length, 0);

  // Under a tight context window (10,000 tokens -> 2% = 200 tokens = 800 chars), Codex overflows from names + paths alone.
  const tightDefault = computeBlindSpots(homes, homes.packdeck, { contextWindowTokens: 10_000 });
  const codexTight = tightDefault.listingBudgets.find((item) => item.harness === "codex");
  assert.deepEqual(
    codexTight && { totalChars: codexTight.totalChars, budgetChars: codexTight.budgetChars, overBy: codexTight.overBy, budgetBasis: codexTight.budgetBasis },
    {
      totalChars: expectedLocationTotal,
      budgetChars: 800,
      overBy: expectedLocationTotal - 800,
      budgetBasis: "2% of a 10000-token window at about 4 characters per token; names and locations only",
    },
  );

  // Enlarging a description changes nothing while Codex omits descriptions.
  writeSkill(path.join(homes.agents, "skills", "review-1025"), "review-1025", "x".repeat(4000));
  const afterLongerDesc = computeBlindSpots(homes, homes.packdeck, { contextWindowTokens: 10_000 });
  assert.equal(afterLongerDesc.listingBudgets.find((item) => item.harness === "codex")?.totalChars, expectedLocationTotal);
  assert.equal(afterLongerDesc.clippedDescriptions.filter((item) => item.harness === "codex").length, 0);

  // Turning descriptions back on in config.toml restores the 1,024-char cap and counts descriptions in the budget.
  writeSkill(path.join(homes.agents, "skills", "review-1025"), "review-1025", desc1025);
  writeFile(path.join(homes.codex, "config.toml"), "[features]\nomit_skill_descriptions = false\n");
  const enabledFallback = computeBlindSpots(homes, homes.packdeck);
  assert.deepEqual(
    enabledFallback.clippedDescriptions.map(({ harness, skill, chars, capChars }) => ({ harness, skill, chars, capChars })),
    [{ harness: "codex", skill: "review-1025", chars: 1025, capChars: 1024 }],
  );
  const codexEnabled = enabledFallback.listingBudgets.find((item) => item.harness === "codex");
  assert.deepEqual(
    codexEnabled && { totalChars: codexEnabled.totalChars, budgetChars: codexEnabled.budgetChars, overBy: codexEnabled.overBy, budgetBasis: codexEnabled.budgetBasis },
    {
      totalChars: expectedWithDescriptionsTotal,
      budgetChars: 8000,
      overBy: expectedWithDescriptionsTotal - 8000,
      budgetBasis: "Codex fallback when the context window is unknown; descriptions enabled in Codex config.toml",
    },
  );
});

test("blind-spots warns instead of failing when Codex config.toml is not valid UTF-8", (t) => {
  const { homes } = makeFixture(t);
  writeSkill(path.join(homes.agents, "skills", "review"), "review", "x".repeat(1500));
  fs.writeFileSync(path.join(homes.codex, "config.toml"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("\n[features]\nomit_skill_descriptions = false\n")]));

  const audit = computeBlindSpots(homes, homes.packdeck);
  assert.equal(audit.clippedDescriptions.length, 0);
  assert.ok(audit.warnings.some((warning) => warning.path === path.join(homes.codex, "config.toml") && /not valid UTF-8/.test(warning.message)));
});

test("a SKILL.md longer than the read limit is still measured by its front matter", (t) => {
  const { homes } = makeFixture(t);
  const listed = "Look up an endpoint in the bundled API reference before calling it. ".repeat(25);
  const description = `${listed.slice(0, 1599)}.`;
  const row = "| GET | /v1/items/{id} | Read one item |\n";
  const reference = row.repeat(Math.ceil(SKILL_MD_BYTES / row.length) + 1);
  writeFile(path.join(homes.claude, "skills", "api-reference", "SKILL.md"), `---\nname: api-reference\ndescription: ${JSON.stringify(description)}\n---\n\n${reference}`);
  assert.ok(fs.statSync(path.join(homes.claude, "skills", "api-reference", "SKILL.md")).size > SKILL_MD_BYTES);

  const audit = computeBlindSpots(homes, homes.packdeck);

  assert.deepEqual(
    audit.clippedDescriptions.map(({ display, skill, chars }) => ({ display, skill, chars })),
    [{ display: "Claude Code", skill: "api-reference", chars: 1600 }],
  );
});

test("the estimated skill list budget follows the stated context window", (t) => {
  const { homes } = makeFixture(t);
  const prefix = "Review a pull request for regressions and check all changed tests. ".repeat(8);
  for (let index = 0; index < 20; index++) {
    const name = `check-${String(index).padStart(2, "0")}`;
    writeSkill(path.join(homes.claude, "skills", name), name, `${prefix.slice(0, 499)}.`);
  }
  const listed = 20 * (500 + 8);

  const fallback = computeBlindSpots(homes, homes.packdeck);
  assert.deepEqual(
    fallback.listingBudgets.map(({ display, totalChars, budgetChars, overBy }) => ({ display, totalChars, budgetChars, overBy })),
    [{ display: "Claude Code", totalChars: listed, budgetChars: 8000, overBy: listed - 8000 }],
  );

  assert.equal(computeBlindSpots(homes, homes.packdeck, { contextWindowTokens: 1_000_000 }).listingBudgets.length, 0);
  // 1% of 100,000 tokens at four characters a token is 4,000 characters.
  assert.equal(computeBlindSpots(homes, homes.packdeck, { contextWindowTokens: 100_000 }).listingBudgets[0]?.budgetChars, 4000);
});

test("each plugin's servers list the skills of their own plugin wherever it sits in the pack, and a plugin without skills lists none", (t) => {
  const { homes, tmp } = makeFixture(t);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [tmp], registerWithCli: false });
  const suite = path.join(tmp, "suite");
  fs.cpSync(toolkit, path.join(suite, "plugins", "toolkit"), { recursive: true });
  const browserKit = path.join(suite, "plugins", "browser-kit");
  writeFile(path.join(browserKit, ".cursor-plugin", "plugin.json"), JSON.stringify({ name: "browser-kit", version: "0.3.0" }));
  writeFile(path.join(browserKit, ".mcp.json"), JSON.stringify({ mcpServers: { browser: { type: "http", url: "https://browser.example.test/mcp" } } }));
  writeSkill(path.join(browserKit, "skills", "testing", "visual-check"), "visual-check", "Compare a page screenshot before and after a change");
  const bare = path.join(tmp, "plugin-bare");
  writeFile(path.join(bare, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "plugin-bare", version: "1.0.0" }));
  writeFile(path.join(bare, ".mcp.json"), JSON.stringify({ mcpServers: { lonely: { type: "http", url: "https://lonely.example.test/mcp" } } }));
  const pack = engine.add(suite, []);
  engine.add(bare, []);

  const audit = computeBlindSpots(homes, homes.packdeck);

  const toolkitConfig = `${pack.id}/plugins/toolkit/.mcp.json`;
  assert.deepEqual(audit.bundledSkills.map(({ server, config, skills }) => ({ server, config, skills })), [
    { server: "browser", config: `${pack.id}/plugins/browser-kit/.mcp.json`, skills: ["visual-check"] },
    { server: "docs", config: toolkitConfig, skills: ["review-pr"] },
    { server: "github", config: toolkitConfig, skills: ["review-pr"] },
    { server: "linter", config: toolkitConfig, skills: ["review-pr"] },
    { server: "notes", config: toolkitConfig, skills: ["review-pr"] },
  ]);
  assert.ok(audit.notes.some((note) => /live skill list .* is unknown: this audit never connects to or starts a server/.test(note)));
});

test("two active servers of one capability in one agent compete; one per agent, or different capabilities, do not", (t) => {
  const { homes } = makeFixture(t);
  writeFile(path.join(homes.userHome, ".claude.json"), JSON.stringify({
    mcpServers: {
      web: { command: "npx", args: ["-y", "@playwright/mcp@latest"] },
      devtools: { command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] },
      pg: { command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres"] },
      search: { command: "npx", args: ["-y", "tavily-mcp"] },
    },
  }));
  writeFile(path.join(homes.codex, "config.toml"), '[mcp_servers.pup]\ncommand = "npx"\nargs = ["-y", "puppeteer-mcp-server"]\n\n[mcp_servers.devtools]\ncommand = "npx"\nargs = ["-y", "@modelcontextprotocol/server-postgres"]\n\n[mcp_servers.playwright]\ncommand = "npx"\nargs = ["-y", "@playwright/mcp"]\nenabled = false\n');

  const audit = computeBlindSpots(homes, homes.packdeck);

  assert.deepEqual(
    audit.competingServers.map(({ display, group, servers }) => ({ display, group, names: servers.map((s) => s.name) })),
    [{ display: "Claude Code", group: "browser", names: ["devtools", "web"] }],
  );
});

test("a project server is classed by the package it starts and replaces the user server of the same name", (t) => {
  const { homes, tmp } = makeFixture(t);
  writeFile(path.join(tmp, ".claude.json"), JSON.stringify({
    mcpServers: {
      devtools: { command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] },
      web: { command: "npx", args: ["-y", "tavily-mcp"] },
      brave: { command: "npx", args: ["-y", "@modelcontextprotocol/server-brave-search"] },
    },
  }));
  const workspace = path.join(tmp, "repo");
  writeFile(path.join(workspace, ".mcp.json"), JSON.stringify({ mcpServers: { web: { command: "npx", args: ["-y", "@playwright/mcp@latest"] } } }));

  const audit = computeBlindSpots(homes, homes.packdeck, { workspaceDir: workspace });

  assert.deepEqual(
    audit.competingServers.map(({ display, group, servers }) => ({ display, group, servers })),
    [{ display: "Claude Code", group: "browser", servers: [{ name: "devtools", source: path.join(tmp, ".claude.json") }, { name: "web", source: ".mcp.json" }] }],
  );
});

test("servers added to a switched-on profile one at a time compete like any other active server", (t) => {
  const { homes, tmp } = makeFixture(t);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [tmp], registerWithCli: false });
  const kit = path.join(tmp, "browser-kit");
  writeFile(path.join(kit, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "browser-kit", version: "1.0.0" }));
  writeFile(path.join(kit, ".mcp.json"), JSON.stringify({
    mcpServers: {
      browserbase: { type: "http", url: "https://mcp.browserbase.example.test/mcp" },
      playwright: { type: "http", url: "https://playwright.example.test/mcp" },
    },
  }));
  const pack = engine.add(kit, []);
  engine.createProfile("Browse");
  for (const server of engine.mcpServers().filter((item) => item.packId === pack.id)) {
    engine.allowPart(server.id, server.approvalHash!);
    engine.addToProfile("Browse", pack.id, undefined, undefined, { kind: "mcp", memberId: server.id, memberName: server.name });
  }
  engine.on("Browse");

  const audit = computeBlindSpots(homes, homes.packdeck);

  assert.deepEqual(
    audit.competingServers.filter((item) => item.display === "Claude Code").map(({ group, servers }) => ({ group, names: servers.map((server) => server.name) })),
    [{ group: "browser", names: ["browserbase", "playwright"] }],
  );
});

test("library servers that reach Grok Build only through its generated plugin compete when their profile is on", (t) => {
  const { homes, tmp } = makeFixture(t);
  fs.mkdirSync(homes.grok, { recursive: true });
  writeFile(path.join(homes.grok, "config.toml"), '[mcp_servers.devtools]\ncommand = "npx"\nargs = ["-y", "chrome-devtools-mcp@latest"]\n');
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [tmp], registerWithCli: false });
  const kit = path.join(tmp, "browser-kit");
  writeFile(path.join(kit, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "browser-kit", version: "1.0.0" }));
  writeFile(path.join(kit, ".mcp.json"), JSON.stringify({
    mcpServers: {
      browserbase: { type: "http", url: "https://mcp.browserbase.example.test/mcp" },
      playwright: { type: "http", url: "https://playwright.example.test/mcp" },
      puppeteer: { type: "http", url: "https://puppeteer.example.test/mcp" },
    },
  }));
  const pack = engine.add(kit, []);
  for (const server of engine.mcpServers().filter((item) => item.packId === pack.id && item.name !== "puppeteer")) {
    engine.allowPart(server.id, server.approvalHash!);
  }
  engine.createProfile("Browse");
  engine.addToProfile("Browse", pack.id);
  engine.on("Browse");

  assert.equal(fs.existsSync(path.join(homes.grok, "plugins", "pd-browse", ".mcp.json")), true);
  const grokCompeting = () =>
    computeBlindSpots(homes, homes.packdeck).competingServers
      .filter((item) => item.display === agentName("grok"))
      .map(({ group, servers }) => ({ group, servers }));

  assert.deepEqual(grokCompeting(), [{
    group: "browser",
    servers: [
      { name: "browserbase", source: `${pack.id}/.mcp.json` },
      { name: "devtools", source: path.join(homes.grok, "config.toml") },
      { name: "playwright", source: `${pack.id}/.mcp.json` },
    ],
  }]);

  engine.off("Browse");
  assert.equal(fs.existsSync(path.join(homes.grok, "plugins", "pd-browse")), false);
  assert.deepEqual(grokCompeting(), []);
});

// The platform check exports PACKDECK_*_SKILLS for the whole suite, and the spawned audit would read those folders instead of this fixture's.
function fixtureEnv(homes: Homes, tmp: string): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PACKDECK_.+_SKILLS$/.test(key)));
  return {
    ...inherited,
    ...Object.fromEntries(homes.skillRoots.map((root) => [`PACKDECK_${root.id.toUpperCase().replace(/-/g, "_")}_SKILLS`, root.path])),
    HOME: tmp,
    USERPROFILE: tmp,
    XDG_CONFIG_HOME: path.join(tmp, "config"),
    NODE_DISABLE_COMPILE_CACHE: undefined,
    NODE_COMPILE_CACHE: undefined,
    PACKDECK_HOME: homes.packdeck,
    PACKDECK_CLAUDE_HOME: homes.claude,
    PACKDECK_CODEX_HOME: homes.codex,
    PACKDECK_GEMINI_HOME: homes.gemini,
    PACKDECK_GROK_HOME: homes.grok,
    PACKDECK_PI_HOME: homes.pi,
    PACKDECK_COPILOT_HOME: homes.copilot,
    PACKDECK_OPENCODE_HOME: homes.opencode,
    PACKDECK_CURSOR_HOME: homes.cursor,
    PACKDECK_AGENTS_HOME: homes.agents,
    PACKDECK_CURSOR_SYSTEM_SKILLS: path.join(tmp, "cursor-system-empty"),
    PACKDECK_KIMI_HOME: path.join(tmp, "kimi-empty"),
    PACKDECK_KIMI_CODE_HOME: path.join(tmp, "kimi-code-empty"),
    PACKDECK_CONFIG_AGENTS_SKILLS: path.join(tmp, "config-agents-empty"),
    PACKDECK_GROK_SYSTEM_DIR: "",
    PACKDECK_REGISTER_CLI: "0",
  };
}

test("the public audit command leaves the tree unchanged with or without a library or configured server", (t) => {
  for (const hasLibrary of [false, true]) {
    for (const hasMcp of [false, true]) {
      const { homes, tmp } = makeFixture(t);
      if (hasLibrary) fs.mkdirSync(path.join(homes.packdeck, "library"), { recursive: true });
      if (hasMcp) {
        const marker = path.join(tmp, "server-started");
        writeFile(path.join(tmp, ".claude.json"), JSON.stringify({
          mcpServers: { playwright: { command: process.execPath, args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'unexpected')", marker] } },
        }));
      }
      writeSkill(path.join(homes.agents, "skills", "review"), "review", "Review a pull request for regressions.");
      const before = treeDigest(tmp);
      const env = fixtureEnv(homes, tmp);
      for (const format of [[], ["--json"]]) {
        const label = `library: ${hasLibrary}, MCP: ${hasMcp}, ${format.length ? "json" : "text"}`;
        const result = spawnSync(process.execPath, [bin, ...format, "blind-spots"], { env, encoding: "utf8" });
        assert.equal(result.status, 0, `${label}: ${result.stderr}`);
        assert.equal(treeDigest(tmp), before, label);
        if (format.length) {
          assert.deepEqual(JSON.parse(result.stdout).skippedFolders.map(({ harness, skills }: { harness: string; skills: string[] }) => ({ harness, skills })), [
            { harness: "claude", skills: ["review"] },
          ]);
        } else assert.match(result.stdout, /Claude Code does not read .*skills \(1: review\)/);
      }
    }
  }
});

test("a missing or invalid window does not run the audit", (t) => {
  const { homes, tmp } = makeFixture(t);
  for (const value of [[], ["0"], ["1.5"], ["9007199254740992"]]) {
    const result = spawnSync(process.execPath, [bin, "blind-spots", "--context-window", ...value], { env: fixtureEnv(homes, tmp), encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /needs a positive whole number of tokens/);
    assert.equal(result.stdout, "");
  }
});

test("the audit refuses an option it does not know or a value given the wrong way", (t) => {
  const { homes, tmp } = makeFixture(t);
  const cases: Array<[string[], RegExp]> = [
    [["--verbose"], /unknown option for blind-spots: --verbose/],
    [["repo"], /blind-spots takes no "repo"; pass a folder with --workspace/],
    [["--context-window=100000"], /--context-window takes its value as the next argument, after a space/],
    [["--workspace=repo"], /--workspace takes its value as the next argument, after a space/],
    [["--workspace", "  "], /--workspace needs a folder/],
    [["--workspace", tmp, "--workspace", tmp], /--workspace is given more than once/],
    [["--context-window", "100000", "--context-window", "200000"], /--context-window is given more than once/],
  ];
  for (const [args, message] of cases) {
    const result = spawnSync(process.execPath, [bin, "blind-spots", ...args], { env: fixtureEnv(homes, tmp), encoding: "utf8" });
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, message);
    assert.equal(result.stdout, "", args.join(" "));
  }
});
