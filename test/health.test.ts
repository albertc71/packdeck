// Intent source: the approved plan for health problems on Home. Home lists what the doctor's report and the blind spots already find, through one request
// that every screen shares, and names each file that could not be read.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { healthNeeds, type HealthNeed } from "../desktop/src/panel/health-needs.ts";
import type { HealthReport } from "../src/health.ts";
import { scratchFolder } from "./scratch-folder.ts";

const skill = (name: string, description = `Helps with ${name.replaceAll("-", " ")}.`) => `---\nname: ${name}\ndescription: ${description}\n---\n\nRead the staged changes first.\n`;

function someone(t: TestContext, files: Record<string, string>) {
  const home = scratchFolder(t, "packdeck-health-");
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const homes = defaultHomes(home);
  return { home, requests: createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [], registerWithCli: false })) };
}

test("the one doctor request answers with skipped folders, clipped descriptions, secrets by field and every file it could not read", (t) => {
  const { home, requests } = someone(t, {
    ".claude.json": JSON.stringify({
      mcpServers: { github: { command: "github-mcp-server", env: { PASSWORD: "offline-example-2386" } } },
      projects: { "/work/api": { mcpServers: { notes: { command: "notes", args: ["--token", "offline-example-7741"] } } } },
    }),
    ".claude/skills/commit-message/SKILL.md": skill("commit-message"),
    ".claude/skills/test-first/SKILL.md": skill("test-first", "Write the failing test first. ".repeat(60).trim()),
    ".codex/config.toml": "[mcp_servers.search\ncommand = \"search\"\n",
    ".cursor/mcp.json": "{ \"mcpServers\": ",
  });
  // The doctor finds this only in the agents' folders, which Home's request leaves out.
  fs.symlinkSync(path.join(home, "gone"), path.join(home, ".claude", "skills", "moved-away"), "junction");
  const part = requests["packdeck.doctor"]({ folders: false });
  assert.deepEqual(part.skippedFolders.filter((item) => item.harness === "codex").map(({ folder, skills, readBy }) => ({ folder, skills, readBy: readBy.includes("Claude Code") })),
    [{ folder: "~/.claude/skills", skills: ["commit-message", "test-first"], readBy: true }]);
  assert.deepEqual(part.clippedDescriptions.map(({ harness, skill: name, chars, capChars }) => ({ harness, name, chars, capChars })),
    [{ harness: "claude", name: "test-first", chars: 1799, capChars: 1536 }]);
  const secrets = (report: HealthReport) => report.findings.filter((finding) => finding.kind === "secret").map(({ server, file, field, project }) => ({ server, file, field, project }));
  assert.deepEqual(secrets(part), [
    { server: "github", file: "~/.claude.json", field: "env.PASSWORD", project: undefined },
    { server: "notes", file: "~/.claude.json", field: "args[1] (value of --token)", project: "/work/api" },
  ]);
  assert.deepEqual(part.unread.map(({ file }) => file).sort(), ["~/.codex/config.toml", "~/.cursor/mcp.json"]);
  assert.deepEqual(part.unread.map((item) => item.path).sort(), [path.join(home, ".codex/config.toml"), path.join(home, ".cursor/mcp.json")]);

  const whole = requests["packdeck.doctor"]();
  assert.deepEqual(secrets(whole), secrets(part));
  assert.equal(whole.scanned.skills, 2);
  assert.equal(whole.findings.some((finding) => finding.kind === "broken-link"), true);
  assert.equal(part.findings.some((finding) => finding.kind === "broken-link"), false);
});

// The first-open check found a key in the snapshot when a missing comma joined it to its flag. Losing the comma
// before the flag can instead leave the key on its own, so neither the list nor the preview may use a partial array.
test("bounded check: a missing comma on either side of a tool server flag never exposes its key in Home's snapshot or the Config preview", (t) => {
  const value = "offline-example-7741";
  const forms = [
    (args: string) => `[mcp_servers.search]\ncommand = "search"\nargs = ${args}`,
    (args: string) => `mcp_servers.search.command = "search"\nmcp_servers.search.args = ${args}`,
    (args: string) => `mcp_servers.search = { command = "search", args = ${args} }`,
  ];
  let cases = 0;
  for (const format of forms) for (const quote of ['"', "'"]) for (const missing of [1, 0, -1]) {
    const args = ["server.js", "--api-key", value].map((arg, i) => `${quote}${arg}${quote}${i === 2 || i === missing ? "" : ","}`).join(" ");
    const text = `${format(`[${args}]`)}\n`;
    const { requests } = someone(t, { ".codex/config.toml": text, ".grok/config.toml": text });
    const snapshot = requests["packdeck.snapshot"]();
    assert.equal(JSON.stringify(snapshot).includes(value), false, "the library contains no key");
    for (const agent of ["codex", "grok"]) {
      const id = `${agent}:mcp:search`;
      const server = snapshot.mcpServers.find((item) => item.id === id);
      assert.equal(server?.command, "search", "the server stays listed");
      const preview = requests["packdeck.mcp.read"]({ id });
      assert.equal(JSON.stringify(preview).includes(value), false, `${id} preview contains no key`);
      if (missing === -1) assert.deepEqual(server.args?.slice(0, 2), ["server.js", "--api-key"]);
      cases++;
    }
  }
  assert.equal(cases, 3 * 2 * 3 * 2);
});

const report = (parts: Partial<HealthReport>): HealthReport => ({ readOnly: true, findings: [], scanned: { mcpServers: 0, skills: 0, linkFolders: 0 }, summary: { error: 0, warning: 0, info: 0 }, skippedFolders: [], clippedDescriptions: [], unread: [], ...parts });
const missed = (harness: "codex" | "copilot" | "pi", display: string, skills: string[], folder = "~/.claude/skills") => ({ harness, display, rootId: folder, folder, skills, skillCount: skills.length, readBy: ["Claude Code"] });
const cut = (name: string) => ({ harness: "claude" as const, display: "Claude Code", skill: name, source: "claude skills", chars: 1799, capChars: 1536, effect: "past the default per-skill cap" });
const secret = (server: string, field: string, project?: string) => ({ kind: "secret" as const, severity: "warning" as const, message: "", harnesses: ["claude"], file: "~/.claude.json", server, field, ...(project ? { project } : {}) });
const said = (needs: HealthNeed[]) => needs.map(({ kind, title, detail }) => [kind, title, detail]);

// The words and the order of the mockup the person approved.
test("Home says each problem, its agent and how many there are, in the approved words and order", () => {
  const health = { error: "", report: report({
    skippedFolders: [missed("pi", "Pi", ["docs"]), missed("codex", "Codex", ["docs", "tdd"]), missed("copilot", "GitHub Copilot CLI", ["docs"])],
    clippedDescriptions: [cut("test-first")],
    findings: [secret("github", "env.PASSWORD")],
    unread: [{ file: "~/.codex/config.toml", path: "/home/me/.codex/config.toml" }],
  }) };
  const needs = healthNeeds({ health, mcpServers: [] });
  assert.deepEqual(said(needs), [
    ["unseen", "Codex cannot see 2 skills", "They sit in a folder it does not read"],
    ["secret", "A password is saved in a file", "github tool server, Claude Code"],
    ["clipped", "A description is cut short", "test-first, in Claude Code"],
    ["unread", "Packdeck could not read ~/.codex/config.toml", "Problems in it are not listed here"],
    ["smaller", "2 smaller things", ""],
  ]);
  assert.deepEqual(needs.flatMap((need) => (need.kind === "smaller" ? said(need.rows) : [])), [
    ["unseen", "Pi cannot see 1 skill", "docs sits in a folder it does not read"],
    ["unseen", "GitHub Copilot CLI cannot see 1 skill", "docs sits in a folder it does not read"],
  ]);
  assert.deepEqual(healthNeeds({ health, mcpServers: [], named: ["/home/me/.codex"] }).filter((need) => need.kind === "unread"), [], "a folder a notice names already is not named twice");
});

test("a failed look for problems says so and why, and is not taken for a clean library", () => {
  assert.deepEqual(said(healthNeeds({ health: { report: null, error: "Packdeck's settings are damaged" }, mcpServers: [] })),
    [["unchecked", "Packdeck could not look for problems", "Packdeck's settings are damaged"]]);
  assert.deepEqual(healthNeeds({ health: { report: null, error: "" }, mcpServers: [] }), [], "nothing is said before the first answer");
});

test("several credentials share one row, and a project's own server is not taken for the person's server of the same name", () => {
  const github = { id: "claude-json:github", name: "github", sourceKind: "installed", harnesses: ["claude"], relativePath: ".claude.json" } as never;
  const [row, ...rest] = healthNeeds({ health: { error: "", report: report({ findings: [secret("github", "env.PASSWORD"), secret("github", "env.API_KEY"), secret("github", "env.TOKEN", "/work/api")] }) }, mcpServers: [github] });
  assert.deepEqual(rest, []);
  assert.deepEqual([row.title, row.detail], ["3 passwords or keys are saved in a file", "github tool servers, Claude Code"]);
  assert.deepEqual(row.kind === "secret" && row.servers.map(({ id, project, fields }) => ({ id, project, fields })), [
    { id: "claude-json:github", project: undefined, fields: ["env.PASSWORD", "env.API_KEY"] },
    { id: undefined, project: "/work/api", fields: ["env.TOKEN"] },
  ]);
});
