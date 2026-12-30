// Intent: a report that with an agent's own folder closed, such as ~/.claude or ~/.grok, packdeck hooks list,
// packdeck mcp list and packdeck agents list exited 1 with raw EACCES errors or omitted the folder silently, preventing
// listing hooks/servers/subagents outside it and obtaining their ids for packdeck hooks off and mcp off, and that sibling
// CLI list/read commands (commands list, parts, harnesses, installed, scan, hooks read, agents read, hooks test --list-cases)
// had the same defect. VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and
// says so." and "One engine serves both front ends."
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { fileOnlyEnv } from "./agent-env.ts";
import { agentFiles, agentFolders, closed, passesThrough } from "./agent-folders.ts";
import { denyEntry, denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

(globalThis as { __packdeckDesktopCli?: boolean }).__packdeckDesktopCli = true;
const { runCli } = await import("../src/cli.ts");

const skip = readsEverything || passesThrough;
const BIN = fileURLToPath(new URL("../src/bin.js", import.meta.url));

const AGENT_FOLDERS = [
  ".claude", ".agents", ".codex", ".grok", ".gemini", ".gemini/config", ".cursor",
  ".pi", ".pi/agent", ".copilot", ".kimi", ".kimi-code", ".config", ".config/agents", ".config/opencode",
];

const SKILL_ROOTS: Record<string, string> = {
  ".agents": "agents:house-style", ".claude": "claude:code-review", ".codex": "codex:deploy-checks",
  ".config/agents": "config-agents:onboarding", ".config/opencode": "opencode:migrations", ".copilot": "copilot:issue-triage",
  ".cursor": "cursor:refactor", ".gemini/config": "gemini:screenshots", ".grok": "grok:release-notes",
  ".kimi": "kimi:translate", ".kimi-code": "kimi-code:benchmarks", ".pi/agent": "pi:changelog",
};

const CLOSED_LINE = (folder: string) => `Packdeck could not open ${folder} (EACCES), so what it holds is left out.`;
const EMPTIED_LINE = (folder: string) => `Packdeck found ${folder} empty, though it changed something there before, so what it holds is left out.`;

function cliIn(t: TestContext, home: string) {
  const outside = { ...process.env };
  const use = (env: NodeJS.ProcessEnv) => {
    for (const name of Object.keys(process.env)) delete process.env[name];
    for (const [name, value] of Object.entries(env)) if (value !== undefined) process.env[name] = value;
  };
  t.after(() => use(outside));
  use({ ...fileOnlyEnv(home), PACKDECK_HOME: path.join(home, ".packdeck"), PACKDECK_GROK_SYSTEM_DIR: "" });
  let out: string[] = [];
  let err: string[] = [];
  let rawOut = "";
  t.mock.method(console, "log", (...parts: unknown[]) => { out.push(parts.map(String).join(" ")); });
  t.mock.method(console, "error", (...parts: unknown[]) => { err.push(parts.map(String).join(" ")); });
  t.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => {
    rawOut += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  });
  return async (...words: string[]) => {
    out = [];
    err = [];
    rawOut = "";
    const status = await runCli(words);
    return { status, stdout: rawOut ? `${out.join("\n")}${out.length ? "\n" : ""}${rawOut}` : out.join("\n"), stderr: err.join("\n") };
  };
}

function spawnPackdeck(home: string, ...words: string[]) {
  const env = { ...fileOnlyEnv(home), PACKDECK_HOME: path.join(home, ".packdeck"), PACKDECK_GROK_SYSTEM_DIR: "" };
  const res = spawnSync(process.execPath, [BIN, ...words], { env, encoding: "utf8" });
  return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr.trim() };
}

function preparedWorld(t: TestContext) {
  const world = agentFolders(t);
  const { home, engine, write, skill } = world;
  write(".claude/commands/standup.md", "---\ndescription: Drafts a standup note\n---\n\nList what changed.\n");
  write(".cursor/commands/explain.md", "---\ndescription: Explains a diff\n---\n\nExplain the change.\n");
  write(".grok/commands/triage.md", "---\ndescription: Triages issues\n---\n\nGroup open bugs.\n");
  write(".pi/agent/prompts/summarize.md", "---\ndescription: Summarizes a thread\n---\n\nGive three bullets.\n");
  write(".config/opencode/commands/migrate.md", "---\ndescription: Checks migrations\n---\n\nInspect schema diffs.\n");
  write(".grok/config.toml", '[cli]\ninstaller = "internal"\n');
  write(".grok/hooks/deploy.json", JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "npm run deploy" }] }] } }));
  write(".codex/hooks.json", JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "npm run check-codex" }] }] } }));

  // Library pack with all four part kinds and an active profile so activeCopies/dedupe paths run too.
  skill("team/skills/sprint-notes", "Writes the notes of a sprint");
  write("team/.claude-plugin/plugin.json", JSON.stringify({ name: "team", version: "1.0.0", description: "Team tools" }) + "\n");
  write("team/hooks/hooks.json", JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/changed.sh" }] }] } }));
  write("team/hooks/changed.sh", "#!/bin/sh\necho ok\n");
  fs.chmodSync(path.join(home, "team/hooks/changed.sh"), 0o755);
  write("team/.mcp.json", JSON.stringify({ mcpServers: { notes: { command: process.execPath, args: ["${CLAUDE_PLUGIN_ROOT}/server.js"] } } }));
  write("team/server.js", "process.stdin.resume();\n");
  write("team/agents/auditor.md", "---\nname: auditor\ndescription: Checks release diffs\n---\n\nReview every file.\n");
  write("team/commands/release.md", "---\ndescription: Prepares a release\n---\n\nRun checks first.\n");
  const pack = engine.add(path.join(home, "team"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id);
  for (const part of engine.parts()) if ("hash" in part && part.hash && !part.refused) engine.allowPart(part.id, part.hash);
  engine.on("Daily");

  const cursorHook = engine.hooks().find((h) => h.command === "npm run format")!;
  const libraryHook = engine.hooks().find((h) => h.sourceKind === "library" && h.command?.includes("changed.sh"))!;
  const cursorAgent = engine.agents().find((a) => a.name === "planner")!;
  engine.saveHookGuardrail(libraryHook.id, { name: "Allow edit", expect: "allow", stdinJson: '{"tool_name":"Edit"}' });
  return { ...world, cursorHook, libraryHook, cursorAgent };
}

async function withClosed(folders: string[], check: () => Promise<void>, deny = denyRead): Promise<void> {
  const inner = [...folders].sort((a, b) => b.length - a.length);
  const reopen: Array<() => void> = [];
  try {
    for (const folder of inner) reopen.unshift(deny(folder));
    await check();
  } finally {
    for (const open of reopen) open();
  }
}

async function withEmptied(folders: string[], check: () => Promise<void>): Promise<void> {
  const drives = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-drives-"));
  const putBack: Array<() => void> = [];
  try {
    for (const [index, folder] of [...folders].sort((a, b) => b.length - a.length).entries()) {
      const drive = path.join(drives, String(index));
      fs.renameSync(folder, drive);
      fs.mkdirSync(folder);
      putBack.unshift(() => {
        fs.rmdirSync(folder);
        fs.renameSync(drive, folder);
      });
    }
    await check();
  } finally {
    for (const back of putBack) back();
    fs.rmdirSync(drives);
  }
}

function stderrLines(stderr: string): string[] {
  return stderr.split("\n").map((line) => line.trim()).filter(Boolean).sort();
}

// Bounded check of one rule on the real CLI: whichever agent folders cannot be opened (singletons across all 15 built-in
// folders, nested parent-child pairs, multi-agent pairs, all 15 at once, all 11 outer folders linked into a closed folder,
// and an added manifest agent folder), packdeck hooks list, mcp list, agents list, commands list, parts, harnesses,
// installed and scan exit 0, match the desktop snapshot's items and harnesses (never showing a closed agent as loading
// shared items), keep --json stdout valid JSON, never print "No ... found." while a folder is left out, name only the
// outermost closed folders once on stderr, and change no agent files; hooks read, agents read and hooks test --list-cases
// also keep working for items outside the closed folders.
test("bounded check: whichever agents' own folders cannot be opened, CLI list and read commands list everything outside them matching the app and name only the outermost closed folders", { skip }, async (t) => {
  const { home, engine, snapshot, libraryHook, cursorAgent } = preparedWorld(t);
  const packdeck = cliIn(t, home);
  const cursorHook = engine.hooks().find((h) => h.command === "npm run format")!;
  const original = agentFiles(home);

  const cases: Array<{ shut: string[]; closing?: string[]; label: string }> = [
    { shut: [], label: "all open" },
    ...AGENT_FOLDERS.map((folder) => ({ shut: [folder], label: `closed: ${folder}` })),
    { shut: [".config", ".config/opencode"], label: "nested: .config + .config/opencode" },
    { shut: [".gemini", ".gemini/config"], label: "nested: .gemini + .gemini/config" },
    { shut: [".pi", ".pi/agent"], label: "nested: .pi + .pi/agent" },
    { shut: [".claude", ".grok"], label: "pair: .claude + .grok" },
    { shut: [".claude", ".codex"], label: "pair: .claude + .codex" },
    { shut: [".cursor", ".grok"], label: "pair: .cursor + .grok" },
    { shut: [".agents", ".claude"], label: "pair: .agents + .claude" },
    { shut: [...AGENT_FOLDERS], label: "all 15 closed" },
  ];

  const checkCase = async (shut: string[], closing: string[], label: string) => {
    const named = shut
      .filter((folder) => !shut.some((other) => folder.startsWith(`${other}/`)))
      .map((folder) => path.join(home, folder))
      .sort();
    const expectedStderr = named.map(CLOSED_LINE);

    await withClosed(closing.map((folder) => path.join(home, folder)), async () => {
      const app = snapshot();
      const byId = (items: Array<{ id: string; harnesses: string[] }>) =>
        items.map(({ id, harnesses }) => [id, [...harnesses]]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

      const hooksJson = await packdeck("hooks", "list", "--json");
      assert.equal(hooksJson.status, 0, `hooks list --json, ${label}: ${hooksJson.stderr}`);
      assert.deepEqual(byId(JSON.parse(hooksJson.stdout)), byId(app.hooks), `hooks match app, ${label}`);
      assert.deepEqual(stderrLines(hooksJson.stderr), expectedStderr, `hooks --json stderr, ${label}`);

      const hooksText = await packdeck("hooks", "list");
      assert.equal(hooksText.status, 0, `hooks list, ${label}: ${hooksText.stderr}`);
      if (named.length > 0) assert.ok(!hooksText.stdout.includes("No hooks found."), `hooks text must not say No hooks found, ${label}`);
      assert.deepEqual(stderrLines(hooksText.stderr), expectedStderr, `hooks stderr, ${label}`);

      const mcpJson = await packdeck("mcp", "list", "--json");
      assert.equal(mcpJson.status, 0, `mcp list --json, ${label}: ${mcpJson.stderr}`);
      assert.deepEqual(byId(JSON.parse(mcpJson.stdout)), byId(app.mcpServers), `mcp match app, ${label}`);
      assert.deepEqual(stderrLines(mcpJson.stderr), expectedStderr, `mcp --json stderr, ${label}`);

      const mcpText = await packdeck("mcp", "list");
      assert.equal(mcpText.status, 0, `mcp list, ${label}: ${mcpText.stderr}`);
      if (named.length > 0) assert.ok(!mcpText.stdout.includes("No MCP servers found."), `mcp text, ${label}`);
      assert.deepEqual(stderrLines(mcpText.stderr), expectedStderr, `mcp stderr, ${label}`);

      const agentsJson = await packdeck("agents", "list", "--json");
      assert.equal(agentsJson.status, 0, `agents list --json, ${label}: ${agentsJson.stderr}`);
      assert.deepEqual(byId(JSON.parse(agentsJson.stdout)), byId(app.subagents), `agents match app, ${label}`);
      assert.deepEqual(stderrLines(agentsJson.stderr), expectedStderr, `agents --json stderr, ${label}`);

      const agentsText = await packdeck("agents", "list");
      assert.equal(agentsText.status, 0, `agents list, ${label}: ${agentsText.stderr}`);
      if (named.length > 0) assert.ok(!agentsText.stdout.includes("No agents found."), `agents text, ${label}`);
      assert.deepEqual(stderrLines(agentsText.stderr), expectedStderr, `agents stderr, ${label}`);

      const commandsJson = await packdeck("commands", "list", "--json");
      assert.equal(commandsJson.status, 0, `commands list --json, ${label}: ${commandsJson.stderr}`);
      assert.deepEqual(byId(JSON.parse(commandsJson.stdout)), byId(app.commands), `commands match app, ${label}`);
      assert.deepEqual(stderrLines(commandsJson.stderr), expectedStderr, `commands --json stderr, ${label}`);

      const commandsText = await packdeck("commands", "list");
      assert.equal(commandsText.status, 0, `commands list, ${label}: ${commandsText.stderr}`);
      if (named.length > 0) assert.ok(!commandsText.stdout.includes("No slash commands found."), `commands text, ${label}`);
      assert.deepEqual(stderrLines(commandsText.stderr), expectedStderr, `commands stderr, ${label}`);

      const partsRes = await packdeck("parts");
      assert.equal(partsRes.status, 0, `parts, ${label}: ${partsRes.stderr}`);
      const parts = JSON.parse(partsRes.stdout) as Array<{ kind: string; id?: string }>;
      assert.ok(parts.some((p) => p.kind === "hook"), `parts lists library hook, ${label}`);
      assert.ok(parts.some((p) => p.kind === "server"), `parts lists library server, ${label}`);
      assert.deepEqual(stderrLines(partsRes.stderr), expectedStderr, `parts stderr, ${label}`);

      const harnessesJson = await packdeck("harnesses", "--json");
      assert.equal(harnessesJson.status, 0, `harnesses --json, ${label}: ${harnessesJson.stderr}`);
      const harnessRows = (JSON.parse(harnessesJson.stdout) as Array<{ id: string; folderFound?: boolean; folderClosed?: boolean }>).filter((row) => row.id !== "infinitary-crew");
      assert.deepEqual(
        harnessRows.map(({ id, folderFound, folderClosed }) => [id, Boolean(folderFound), Boolean(folderClosed)]),
        app.agents.map(({ id, folderFound, folderClosed }) => [id, Boolean(folderFound), Boolean(folderClosed)]),
        `harnesses match app, ${label}`,
      );
      assert.deepEqual(stderrLines(harnessesJson.stderr), expectedStderr, `harnesses --json stderr, ${label}`);

      const harnessesText = await packdeck("harnesses");
      assert.equal(harnessesText.status, 0, `harnesses, ${label}: ${harnessesText.stderr}`);
      for (const agent of app.agents) {
        if (agent.folderClosed) assert.ok(harnessesText.stdout.includes(`folder closed    ${agent.label}`), `harnesses marks ${agent.id} closed, ${label}`);
      }
      assert.deepEqual(stderrLines(harnessesText.stderr), expectedStderr, `harnesses stderr, ${label}`);

      const installedRes = await packdeck("installed");
      assert.equal(installedRes.status, 0, `installed, ${label}: ${installedRes.stderr}`);
      const installed = JSON.parse(installedRes.stdout) as Array<{ key: string; harnesses: string[] }>;
      assert.deepEqual(
        installed.map(({ key, harnesses }) => [key, [...harnesses]]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        app.installed.map(({ key, harnesses }) => [key, [...harnesses]]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        `installed match app, ${label}`,
      );
      assert.deepEqual(stderrLines(installedRes.stderr), expectedStderr, `installed stderr, ${label}`);

      const scanRes = await packdeck("scan");
      assert.equal(scanRes.status, 0, `scan, ${label}: ${scanRes.stderr}`);
      const scanned = JSON.parse(scanRes.stdout) as Array<{ name: string; packId: string }>;
      assert.deepEqual(
        scanned.map(({ packId, name }) => `${packId}:${name}`).sort(),
        app.installed.map(({ packId, name }) => `${packId}:${name}`).sort(),
        `scan match app, ${label}`,
      );
      assert.deepEqual(stderrLines(scanRes.stderr), expectedStderr, `scan stderr, ${label}`);

      const listCases = await packdeck("hooks", "test", libraryHook.id, "--list-cases", "--json");
      assert.equal(listCases.status, 0, `hooks test --list-cases, ${label}: ${listCases.stderr}`);
      assert.equal(JSON.parse(listCases.stdout).length, 1, `saved guardrail listed, ${label}`);

      if (!shut.includes(".cursor")) {
        const readHook = await packdeck("hooks", "read", cursorHook.id, "--json");
        assert.equal(readHook.status, 0, `hooks read, ${label}: ${readHook.stderr}`);
        assert.deepEqual(
          JSON.parse(readHook.stdout).hook.harnesses,
          app.hooks.find((h) => h.id === cursorHook.id)!.harnesses,
          `hooks read harnesses, ${label}`,
        );

        const readAgent = await packdeck("agents", "read", cursorAgent.id, "--json");
        assert.equal(readAgent.status, 0, `agents read, ${label}: ${readAgent.stderr}`);
        assert.deepEqual(
          JSON.parse(readAgent.stdout).agent.harnesses,
          app.subagents.find((a) => a.id === cursorAgent.id)!.harnesses,
          `agents read harnesses, ${label}`,
        );
      }
    });
  };

  for (const item of cases) await checkCase(item.shut, item.closing ?? item.shut, item.label);

  const outer = AGENT_FOLDERS.filter((folder) => !AGENT_FOLDERS.some((other) => folder.startsWith(`${other}/`)));
  assert.equal(outer.length, 11);
  fs.mkdirSync(path.join(home, "dotfiles"));
  for (const folder of outer) {
    const moved = path.join(home, "dotfiles", path.basename(folder));
    fs.renameSync(path.join(home, folder), moved);
    fs.symlinkSync(moved, path.join(home, folder));
    try {
      await checkCase([folder], ["dotfiles"], `linked into closed dotfiles: ${folder}`);
    } finally {
      fs.unlinkSync(path.join(home, folder));
      fs.renameSync(moved, path.join(home, folder));
    }
  }
  fs.rmdirSync(path.join(home, "dotfiles"));
  assert.deepEqual(agentFiles(home), original, "all agent files stay untouched");

  fs.mkdirSync(path.join(home, ".deepseek/skills/summaries"), { recursive: true });
  fs.writeFileSync(path.join(home, ".deepseek/skills/summaries/SKILL.md"), "---\nname: summaries\ndescription: Summarizes discussions\n---\n\nKeep it brief.\n");
  engine.plugins.apply({
    operations: [{
      op: "add",
      id: "agent:deepseek",
      manifest: { id: "deepseek", name: "DeepSeek Harness", reload: "open a new session", skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }] },
    }],
  });
  await checkCase([".deepseek"], [".deepseek"], "manifest agent: .deepseek");
});

// Bounded check of emptied recorded agent folders: after Packdeck records something in each agent folder, emptying it
// causes every CLI list command to exit 0, omit the emptied agent from harnesses matching the desktop snapshot, mark the
// agent "folder empty" in harnesses, name the emptied folder once on stderr, and leave it empty. An unrecorded empty folder
// is not named, and an emptied folder that is also non-searchable (0o444) is named once as closed.
test("bounded check: emptied recorded agent folders are named once on stderr and omitted from harnesses, while unrecorded empty folders stay open", { skip }, async (t) => {
  const { home, engine, skill, snapshot, libraryHook, cursorAgent } = preparedWorld(t);
  const packdeck = cliIn(t, home);
  const cursorHook = engine.hooks().find((h) => h.command === "npm run format")!;
  for (const [folder, key] of Object.entries(SKILL_ROOTS)) {
    skill(`${folder}/skills/glossary`, "Explains terms the project uses");
    engine.toggleInstalledSkill({ packId: `installed:${key.split(":")[0]}`, relativePath: "glossary", enabled: false });
  }

  const cases = [
    ...AGENT_FOLDERS.map((folder) => [folder]),
    [".config", ".config/opencode"],
    [".gemini", ".gemini/config"],
  ];
  for (const shut of cases) {
    const label = `emptied: ${shut.join(", ")}`;
    const named = shut
      .filter((folder) => !shut.some((other) => folder.startsWith(`${other}/`)))
      .map((folder) => path.join(home, folder))
      .sort();
    const expectedStderr = named.map(EMPTIED_LINE);

    await withEmptied(shut.map((folder) => path.join(home, folder)), async () => {
      const app = snapshot();
      const byId = (items: Array<{ id: string; harnesses: string[] }>) =>
        items.map(({ id, harnesses }) => [id, [...harnesses]]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

      for (const [cmd, expected] of [
        [["hooks", "list", "--json"], app.hooks],
        [["mcp", "list", "--json"], app.mcpServers],
        [["agents", "list", "--json"], app.subagents],
        [["commands", "list", "--json"], app.commands],
      ] as const) {
        const res = await packdeck(...cmd);
        assert.equal(res.status, 0, `${cmd.join(" ")}, ${label}: ${res.stderr}`);
        assert.deepEqual(byId(JSON.parse(res.stdout)), byId(expected), `${cmd.join(" ")} match app, ${label}`);
        assert.deepEqual(stderrLines(res.stderr), expectedStderr, `${cmd.join(" ")} stderr, ${label}`);
      }

      const harnessesText = await packdeck("harnesses");
      assert.equal(harnessesText.status, 0, `harnesses, ${label}: ${harnessesText.stderr}`);
      for (const agent of app.agents) {
        if (agent.emptiedFolders?.length) assert.ok(harnessesText.stdout.includes(`folder empty     ${agent.label}`), `harnesses marks ${agent.id} empty, ${label}`);
      }
      assert.deepEqual(stderrLines(harnessesText.stderr), expectedStderr, `harnesses stderr, ${label}`);

      const partsRes = await packdeck("parts");
      assert.equal(partsRes.status, 0, `parts, ${label}: ${partsRes.stderr}`);
      assert.ok((JSON.parse(partsRes.stdout) as Array<{ kind: string }>).some((p) => p.kind === "hook"), `parts lists library hook, ${label}`);
      assert.deepEqual(stderrLines(partsRes.stderr), expectedStderr, `parts stderr, ${label}`);

      const installedRes = await packdeck("installed");
      assert.equal(installedRes.status, 0, `installed, ${label}: ${installedRes.stderr}`);
      const installed = JSON.parse(installedRes.stdout) as Array<{ key: string; harnesses: string[] }>;
      assert.deepEqual(
        installed.map(({ key, harnesses }) => [key, [...harnesses]]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        app.installed.map(({ key, harnesses }) => [key, [...harnesses]]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        `installed match app, ${label}`,
      );
      assert.deepEqual(stderrLines(installedRes.stderr), expectedStderr, `installed stderr, ${label}`);

      const scanRes = await packdeck("scan");
      assert.equal(scanRes.status, 0, `scan, ${label}: ${scanRes.stderr}`);
      assert.deepEqual(stderrLines(scanRes.stderr), expectedStderr, `scan stderr, ${label}`);

      const listCases = await packdeck("hooks", "test", libraryHook.id, "--list-cases", "--json");
      assert.equal(listCases.status, 0, `hooks test --list-cases, ${label}: ${listCases.stderr}`);
      assert.equal(JSON.parse(listCases.stdout).length, 1, `saved guardrail listed, ${label}`);

      if (!shut.includes(".cursor")) {
        const readHook = await packdeck("hooks", "read", cursorHook.id, "--json");
        assert.equal(readHook.status, 0, `hooks read, ${label}: ${readHook.stderr}`);
        assert.deepEqual(
          JSON.parse(readHook.stdout).hook.harnesses,
          app.hooks.find((h) => h.id === cursorHook.id)!.harnesses,
          `hooks read harnesses, ${label}`,
        );
        const readAgent = await packdeck("agents", "read", cursorAgent.id, "--json");
        assert.equal(readAgent.status, 0, `agents read, ${label}: ${readAgent.stderr}`);
        assert.deepEqual(
          JSON.parse(readAgent.stdout).agent.harnesses,
          app.subagents.find((a) => a.id === cursorAgent.id)!.harnesses,
          `agents read harnesses, ${label}`,
        );
      }

      for (const folder of named) assert.deepEqual(fs.readdirSync(folder), [], `${folder} stays empty`);
    });
  }

  // Emptied + non-searchable (0o444) must deduplicate to one closed notice rather than reporting both states.
  const codex = path.join(home, ".codex");
  await withEmptied([codex], async () => {
    const reopen = denyEntry(codex);
    try {
      const res = await packdeck("hooks", "list", "--json");
      assert.equal(res.status, 0, res.stderr);
      assert.deepEqual(stderrLines(res.stderr), [CLOSED_LINE(codex)]);
    } finally {
      reopen();
    }
  });

  const fresh = scratchFolder(t, "packdeck-fresh-empty-");
  fs.mkdirSync(path.join(fresh, ".codex"), { recursive: true });
  const freshRun = spawnPackdeck(fresh, "harnesses");
  assert.equal(freshRun.status, 0, freshRun.stderr);
  assert.equal(freshRun.stderr, "");
  assert.ok(freshRun.stdout.includes("folder found     Codex"), freshRun.stdout);
});

test("bounded check: closed hook, subagent, command and skill subfolders are named once by their list commands and deduplicated inside a closed parent", { skip }, async (t) => {
  const { home, engine, write, skill } = agentFolders(t);
  const at = (rel: string) => path.join(home, rel);
  write(".grok/hooks/deploy.json", JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "npm run deploy" }] }] } }));
  write(".codex/hooks/notify.sh", "#!/bin/sh\necho done\n");
  write(".claude/hooks/format.sh", "#!/bin/sh\necho fmt\n");
  write(".cursor/hooks/lint.sh", "#!/bin/sh\necho lint\n");
  write(".pi/agent/extensions/status.ts", "export default () => {};\n");
  write(".config/opencode/plugins/notify.js", "export default () => {};\n");
  write(".claude/agents/release-notes/agent.md", "---\nname: release-notes\ndescription: Drafts notes\n---\n\nList changes.\n");
  write(".grok/agents/log-reader.md", "---\nname: log-reader\ndescription: Reads logs\n---\n\nInspect errors.\n");
  write(".grok/personas/tutor.toml", 'name = "tutor"\ndescription = "Explains code"\n');
  write(".codex/agents/sql-tuner.md", "---\nname: sql-tuner\ndescription: Tunes SQL\n---\n\nRead plans.\n");
  write(".claude/commands/standup.md", "---\ndescription: Standup\n---\n\nReport status.\n");
  write(".claude/commands/git/commit.md", "---\ndescription: Commit\n---\n\nWrite commit.\n");
  write(".cursor/commands/explain.md", "---\ndescription: Explain\n---\n\nExplain diff.\n");
  write(".grok/commands/triage.md", "---\ndescription: Triage\n---\n\nGroup bugs.\n");
  write(".pi/agent/prompts/summarize.md", "---\ndescription: Summarize\n---\n\nSummarize.\n");
  write(".config/opencode/commands/migrate.md", "---\ndescription: Migrate\n---\n\nCheck SQL.\n");
  const customRoot = at("team-skills");
  skill("team-skills/deploy-checks", "Runs deploy checks");
  engine.addCustomSkillRoot(customRoot);

  const packdeck = cliIn(t, home);
  const groups: Array<{ cmd: string[]; folders: string[]; parentCheck: [string, string] }> = [
    {
      cmd: ["hooks", "list", "--json"],
      folders: [".grok/hooks", ".codex/hooks", ".claude/hooks", ".cursor/hooks", ".pi/agent/extensions", ".config/opencode/plugins"],
      parentCheck: [".claude", ".claude/hooks"],
    },
    {
      cmd: ["agents", "list", "--json"],
      folders: [".claude/agents", ".claude/agents/release-notes", ".grok/agents", ".grok/personas", ".codex/agents", ".cursor/agents", ".agents/agents"],
      parentCheck: [".claude", ".claude/agents"],
    },
    {
      cmd: ["commands", "list", "--json"],
      folders: [".claude/commands", ".claude/commands/git", ".cursor/commands", ".grok/commands", ".pi/agent/prompts", ".config/opencode/commands"],
      parentCheck: [".claude", ".claude/commands"],
    },
    {
      cmd: ["installed"],
      folders: [".claude/skills/code-review", "team-skills"],
      parentCheck: [".claude", ".claude/skills/code-review"],
    },
    {
      cmd: ["scan"],
      folders: [".claude/skills/code-review", "team-skills"],
      parentCheck: [".claude", ".claude/skills/code-review"],
    },
  ];

  for (const { cmd, folders, parentCheck } of groups) {
    for (const rel of folders) {
      await withClosed([at(rel)], async () => {
        const res = await packdeck(...cmd);
        assert.equal(res.status, 0, `${cmd.join(" ")} closed ${rel}: ${res.stderr}`);
        assert.ok(Array.isArray(JSON.parse(res.stdout)), `${cmd.join(" ")} valid JSON, closed ${rel}`);
        assert.deepEqual(stderrLines(res.stderr), [CLOSED_LINE(at(rel))], `${cmd.join(" ")} names ${rel}`);
      });
    }
    const [parent, child] = parentCheck;
    await withClosed([at(parent), at(child)], async () => {
      const res = await packdeck(...cmd);
      assert.equal(res.status, 0, `${cmd.join(" ")} parent+child ${parent}: ${res.stderr}`);
      assert.deepEqual(stderrLines(res.stderr), [CLOSED_LINE(at(parent))], `${cmd.join(" ")} deduplicates ${child} inside ${parent}`);
    });
  }

  for (const [cmd, rel, expected] of [
    [["hooks", "list", "--json"], ".grok/hooks", ".grok/hooks"],
    [["agents", "list", "--json"], ".claude/agents", ".claude/agents"],
    [["commands", "list", "--json"], ".claude/commands", ".claude/commands"],
    [["installed"], ".claude/skills", ".claude/skills/code-review"],
  ] as const) {
    for (const mode of [0o444, 0o111]) {
      fs.chmodSync(at(rel), mode);
      try {
        const res = await packdeck(...cmd);
        assert.equal(res.status, 0, `${cmd.join(" ")} mode ${mode.toString(8)}: ${res.stderr}`);
        assert.deepEqual(
          stderrLines(res.stderr),
          [CLOSED_LINE(at(mode === 0o444 ? expected : rel))],
          `${cmd.join(" ")} mode ${mode.toString(8)} names closed folder`,
        );
      } finally {
        fs.chmodSync(at(rel), 0o755);
      }
    }
  }
  // A skill folder that is readable (0o444) but not searchable keeps the skill listed as unreadable instead of dropping it.
  fs.chmodSync(at(".claude/skills/code-review"), 0o444);
  try {
    const res = await packdeck("installed");
    assert.equal(res.status, 0, `installed 0o444 skill folder: ${res.stderr}`);
    const review = (JSON.parse(res.stdout) as Array<{ key: string; unreadable?: string }>).find((item) => item.key === "installed:claude:code-review");
    assert.equal(review?.unreadable, "EACCES");
    assert.deepEqual(stderrLines(res.stderr), []);
  } finally {
    fs.chmodSync(at(".claude/skills/code-review"), 0o755);
  }
});

test("real packdeck CLI lists ids usable for hooks off and mcp off beside closed folders, suppresses false empty messages and still rejects malformed open settings", { skip }, (t) => {
  const { home } = preparedWorld(t);
  const claude = path.join(home, ".claude");
  const grok = path.join(home, ".grok");
  const claudeBefore = new Map([...agentFiles(home)].filter(([file]) => file.startsWith(".claude/")));

  closed([claude], () => {
    const hooks = spawnPackdeck(home, "hooks", "list", "--json");
    assert.equal(hooks.status, 0, hooks.stderr);
    assert.deepEqual(stderrLines(hooks.stderr), [CLOSED_LINE(claude)]);
    const listedHooks = JSON.parse(hooks.stdout) as Array<{ id: string; command?: string; harnesses: string[] }>;
    const cursorHook = listedHooks.find((h) => h.command === "npm run format");
    assert.ok(cursorHook, "Cursor hook listed beside closed ~/.claude");

    const agents = spawnPackdeck(home, ["agents", "list", "--json"]);
    assert.equal(agents.status, 0, agents.stderr);
    assert.deepEqual(stderrLines(agents.stderr), [CLOSED_LINE(claude)]);
    const sharedAgent = (JSON.parse(agents.stdout) as Array<{ name: string; harnesses: string[] }>).find((a) => a.name === "researcher");
    assert.ok(sharedAgent?.harnesses.includes("codex") && !sharedAgent.harnesses.includes("claude"), "closed claude omitted from ~/.agents subagent harnesses");

    const mcp = spawnPackdeck(home, "mcp", "list", "--json");
    assert.equal(mcp.status, 0, mcp.stderr);
    assert.deepEqual(stderrLines(mcp.stderr), [CLOSED_LINE(claude)]);
    const listedMcp = JSON.parse(mcp.stdout) as Array<{ id: string; name: string }>;
    const codexServer = listedMcp.find((m) => m.name === "docs");
    assert.ok(codexServer, "Codex MCP server listed beside closed ~/.claude");
    assert.ok(listedMcp.some((m) => m.name === "tracker"), "~/.claude.json server outside ~/.claude stays listed");

    const readHook = spawnPackdeck(home, "hooks", "read", cursorHook.id);
    assert.equal(readHook.status, 0, readHook.stderr);
    assert.match(readHook.stdout, /npm run format/);

    const hookOff = spawnPackdeck(home, "hooks", "off", cursorHook.id);
    assert.equal(hookOff.status, 0, hookOff.stderr);
    const mcpOff = spawnPackdeck(home, "mcp", "off", codexServer.id);
    assert.equal(mcpOff.status, 0, mcpOff.stderr);

    // Filtering installed hooks to the closed harness must not falsely say nothing was found, while library hooks stay listed.
    const claudeInstalled = spawnPackdeck(home, "hooks", "list", "--harness", "claude", "--source", "installed");
    assert.equal(claudeInstalled.status, 0, claudeInstalled.stderr);
    assert.equal(claudeInstalled.stdout.trim(), "");
    assert.deepEqual(stderrLines(claudeInstalled.stderr), [CLOSED_LINE(claude)]);
    const claudeAll = spawnPackdeck(home, "hooks", "list", "--harness", "claude");
    assert.equal(claudeAll.status, 0, claudeAll.stderr);
    assert.match(claudeAll.stdout, /\blibrary\b/);
    assert.deepEqual(stderrLines(claudeAll.stderr), [CLOSED_LINE(claude)]);
  });
  const claudeAfter = new Map([...agentFiles(home)].filter(([file]) => file.startsWith(".claude/")));
  assert.deepEqual(claudeAfter, claudeBefore, "~/.claude stayed untouched");

  closed([grok], () => {
    const agents = spawnPackdeck(home, "agents", "list", "--json");
    assert.equal(agents.status, 0, agents.stderr);
    assert.deepEqual(stderrLines(agents.stderr), [CLOSED_LINE(grok)]);
    const listedAgents = JSON.parse(agents.stdout) as Array<{ id: string; name: string; harnesses: string[] }>;
    const planner = listedAgents.find((a) => a.name === "planner");
    assert.ok(planner && !planner.harnesses.includes("grok"), "Cursor agent listed without closed grok");

    const readAgent = spawnPackdeck(home, "agents", "read", planner.id);
    assert.equal(readAgent.status, 0, readAgent.stderr);
    assert.match(readAgent.stdout, /List the files the change touches/);
  });

  const claudeOnlyHome = scratchFolder(t, "packdeck-claude-only-");
  const write = (rel: string, text: string) => {
    const full = path.join(claudeOnlyHome, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  };
  write(".claude/settings.json", JSON.stringify({
    hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "npm run lint" }] }] },
    mcpServers: { local: { command: "local-mcp" } },
  }));
  write(".claude/agents/reviewer.md", "---\nname: reviewer\ndescription: Reviews PRs\n---\n\nCheck diffs.\n");
  write(".claude/commands/standup.md", "---\ndescription: Standup\n---\n\nList changes.\n");
  const onlyClaude = path.join(claudeOnlyHome, ".claude");
  closed([onlyClaude], () => {
    for (const [cmd, forbidden] of [
      ["hooks", "No hooks found."],
      ["mcp", "No MCP servers found."],
      ["agents", "No agents found."],
      ["commands", "No slash commands found."],
    ] as const) {
      const plain = spawnPackdeck(claudeOnlyHome, cmd, "list");
      assert.equal(plain.status, 0, `${cmd}: ${plain.stderr}`);
      assert.equal(plain.stdout.trim(), "", `${cmd} must not print ${forbidden}`);
      assert.deepEqual(stderrLines(plain.stderr), [CLOSED_LINE(onlyClaude)]);

      const json = spawnPackdeck(claudeOnlyHome, cmd, "list", "--json");
      assert.equal(json.status, 0, `${cmd} --json: ${json.stderr}`);
      assert.deepEqual(JSON.parse(json.stdout), []);
      assert.deepEqual(stderrLines(json.stderr), [CLOSED_LINE(onlyClaude)]);
    }
  });

  const emptyHome = scratchFolder(t, "packdeck-empty-lists-");
  for (const [cmd, expected] of [
    ["hooks", "No hooks found."],
    ["mcp", "No MCP servers found."],
    ["agents", "No agents found."],
    ["commands", "No slash commands found."],
  ] as const) {
    const plain = spawnPackdeck(emptyHome, cmd, "list");
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(plain.stdout.trim(), expected);
    assert.equal(plain.stderr, "");
  }

  // Malformed settings in an open folder must fail rather than being swallowed by whileShowing.
  const brokenHome = scratchFolder(t, "packdeck-broken-open-");
  const badGrok = path.join(brokenHome, ".grok/config.toml");
  fs.mkdirSync(path.dirname(badGrok), { recursive: true });
  fs.writeFileSync(badGrok, '[plugins."lint\\q@team"]\nenabled = true\n');
  for (const cmd of [["hooks", "list"], ["mcp", "list"], ["agents", "list"], ["parts"], ["installed"]] as const) {
    const res = spawnPackdeck(brokenHome, ...cmd);
    assert.equal(res.status, 1, `${cmd.join(" ")} must fail on malformed open config.toml`);
    assert.ok(res.stderr.includes(badGrok), `${cmd.join(" ")} names broken file: ${res.stderr}`);
  }
});
