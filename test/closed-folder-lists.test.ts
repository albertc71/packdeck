// Intent: a report that with an agent's own folder closed, such as ~/.claude or ~/.grok, packdeck hooks list,
// packdeck mcp list and packdeck agents list exited 1 with raw EACCES errors or omitted the folder silently, preventing
// listing hooks/servers/subagents outside it and obtaining their ids for packdeck hooks off and mcp off, and that sibling
// CLI list/read commands (commands list, parts, harnesses, installed, scan, hooks read, agents read, hooks test --list-cases)
// had the same defect. VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and
// says so." and "One engine serves both front ends."
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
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

type CliRunner = (...words: string[]) => Promise<{ status: number; stdout: string; stderr: string }>;
type AppSnapshot = ReturnType<ReturnType<typeof agentFolders>["snapshot"]>;

function cliIn(t: TestContext, home: string): CliRunner {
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

function spawnPackdeck(home: string, words: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const env = { ...fileOnlyEnv(home), PACKDECK_HOME: path.join(home, ".packdeck"), PACKDECK_GROK_SYSTEM_DIR: "", ...extraEnv };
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
  write(".claude/hooks/lint-check.sh", "#!/bin/sh\necho ok\n");
  fs.chmodSync(path.join(home, ".claude/hooks/lint-check.sh"), 0o755);
  write(".claude/settings.json", JSON.stringify({
    hooks: {
      PostToolUse: [{
        matcher: "Write",
        hooks: [
          { type: "command", command: "npm run lint" },
          { type: "command", command: path.join(home, ".claude/hooks/lint-check.sh") },
        ],
      }],
    },
  }));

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

  const libraryHook = engine.hooks().find((h) => h.sourceKind === "library" && h.command?.includes("changed.sh"))!;
  const claudeScriptHook = engine.hooks().find((h) => h.command?.endsWith("lint-check.sh"))!;
  const cursorAgent = engine.agents().find((a) => a.name === "planner")!;
  const claudeAgent = engine.agents().find((a) => a.name === "reviewer")!;
  engine.saveHookGuardrail(libraryHook.id, { name: "Allow edit", expect: "allow", stdinJson: '{"tool_name":"Edit"}' });
  engine.saveHookGuardrail(claudeScriptHook.id, { name: "Allow lint", expect: "allow", stdinJson: '{"tool_name":"Write"}' });
  return { ...world, libraryHook, claudeScriptHook, cursorAgent, claudeAgent };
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

// Stage moved directories under the disposable home itself so renames never cross filesystems when TMPDIR is custom.
async function withEmptied(home: string, folders: string[], check: () => Promise<void>): Promise<void> {
  const drives = fs.mkdtempSync(path.join(home, ".packdeck-drives-"));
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

function plainIds(stdout: string): string[] {
  return stdout.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => line.split("  ")[0]!).sort();
}

const byId = (items: Array<{ id: string; harnesses: string[] }>) =>
  items.map(({ id, harnesses }) => [id, [...harnesses]]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

async function checkListsAndReads(
  packdeck: CliRunner,
  app: AppSnapshot,
  expectedStderr: string[],
  shut: string[],
  refs: { cursorHookId: string; claudeHookId: string; claudeScriptHookId: string; libraryHookId: string; cursorAgentId: string; claudeAgentId: string },
  label: string,
): Promise<void> {
  const lists: ReadonlyArray<[string, Array<{ id: string; harnesses: string[] }>, string]> = [
    ["hooks", app.hooks, "No hooks found."],
    ["mcp", app.mcpServers, "No MCP servers found."],
    ["agents", app.subagents, "No agents found."],
    ["commands", app.commands, "No slash commands found."],
  ];
  for (const [cmd, expected, emptyMsg] of lists) {
    const json = await packdeck(cmd, "list", "--json");
    assert.equal(json.status, 0, `${cmd} list --json, ${label}: ${json.stderr}`);
    assert.deepEqual(byId(JSON.parse(json.stdout)), byId(expected), `${cmd} --json match app, ${label}`);
    assert.deepEqual(stderrLines(json.stderr), expectedStderr, `${cmd} --json stderr, ${label}`);

    const plain = await packdeck(cmd, "list");
    assert.equal(plain.status, 0, `${cmd} list, ${label}: ${plain.stderr}`);
    assert.deepEqual(stderrLines(plain.stderr), expectedStderr, `${cmd} stderr, ${label}`);
    if (expected.length > 0) {
      assert.deepEqual(plainIds(plain.stdout), expected.map((item) => item.id).sort(), `${cmd} plain lists all expected IDs, ${label}`);
    } else if (expectedStderr.length > 0) {
      assert.equal(plain.stdout.trim(), "", `${cmd} must not say ${emptyMsg}, ${label}`);
    } else {
      assert.equal(plain.stdout.trim(), emptyMsg, `${cmd} empty baseline, ${label}`);
    }
  }

  const partsRes = await packdeck("parts");
  assert.equal(partsRes.status, 0, `parts, ${label}: ${partsRes.stderr}`);
  const parts = JSON.parse(partsRes.stdout) as Array<{ kind: string }>;
  assert.ok(parts.some((p) => p.kind === "hook"), `parts lists library hook, ${label}`);
  assert.ok(parts.some((p) => p.kind === "server"), `parts lists library server, ${label}`);
  assert.deepEqual(stderrLines(partsRes.stderr), expectedStderr, `parts stderr, ${label}`);

  const harnessesJson = await packdeck("harnesses", "--json");
  assert.equal(harnessesJson.status, 0, `harnesses --json, ${label}: ${harnessesJson.stderr}`);
  const harnessRows = (JSON.parse(harnessesJson.stdout) as Array<{ id: string; folderFound?: boolean; folderClosed?: boolean; emptiedFolders?: string[] }>)
    .filter((row) => row.id !== "infinitary-crew");
  assert.deepEqual(
    harnessRows.map(({ id, folderFound, folderClosed, emptiedFolders }) => [id, Boolean(folderFound), Boolean(folderClosed), Boolean(emptiedFolders?.length)]),
    app.agents.map(({ id, folderFound, folderClosed, emptiedFolders }) => [id, Boolean(folderFound), Boolean(folderClosed), Boolean(emptiedFolders?.length)]),
    `harnesses match app, ${label}`,
  );
  assert.deepEqual(stderrLines(harnessesJson.stderr), expectedStderr, `harnesses --json stderr, ${label}`);

  const harnessesText = await packdeck("harnesses");
  assert.equal(harnessesText.status, 0, `harnesses, ${label}: ${harnessesText.stderr}`);
  for (const agent of app.agents) {
    if (agent.emptiedFolders?.length) assert.ok(harnessesText.stdout.includes(`folder empty     ${agent.label}`), `harnesses marks ${agent.id} empty, ${label}`);
    else if (agent.folderClosed) assert.ok(harnessesText.stdout.includes(`folder closed    ${agent.label}`), `harnesses marks ${agent.id} closed, ${label}`);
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

  const listCases = await packdeck("hooks", "test", refs.libraryHookId, "--list-cases", "--json");
  assert.equal(listCases.status, 0, `hooks test --list-cases, ${label}: ${listCases.stderr}`);
  assert.equal(JSON.parse(listCases.stdout).length, 1, `saved guardrail listed, ${label}`);
  assert.deepEqual(stderrLines(listCases.stderr), expectedStderr, `hooks test --list-cases stderr, ${label}`);

  if (!shut.includes(".cursor")) {
    const readHook = await packdeck("hooks", "read", refs.cursorHookId, "--json");
    assert.equal(readHook.status, 0, `hooks read, ${label}: ${readHook.stderr}`);
    assert.deepEqual(JSON.parse(readHook.stdout).hook.harnesses, app.hooks.find((h) => h.id === refs.cursorHookId)!.harnesses, `hooks read harnesses, ${label}`);
    assert.deepEqual(stderrLines(readHook.stderr), expectedStderr, `hooks read stderr, ${label}`);

    const readAgent = await packdeck("agents", "read", refs.cursorAgentId, "--json");
    assert.equal(readAgent.status, 0, `agents read, ${label}: ${readAgent.stderr}`);
    assert.deepEqual(JSON.parse(readAgent.stdout).agent.harnesses, app.subagents.find((a) => a.id === refs.cursorAgentId)!.harnesses, `agents read harnesses, ${label}`);
    assert.deepEqual(stderrLines(readAgent.stderr), expectedStderr, `agents read stderr, ${label}`);
  }

  if (shut.includes(".claude")) {
    const hiddenHook = await packdeck("hooks", "read", refs.claudeHookId, "--json");
    assert.equal(hiddenHook.status, 3, `hidden hooks read exits 3, ${label}`);
    assert.equal(hiddenHook.stdout, "", `hidden hooks read leaves stdout empty, ${label}`);
    const hookErr = JSON.parse(hiddenHook.stderr) as { ok: boolean; error: { code: string; exitCode: number; message: string; notices?: string[] } };
    assert.equal(hookErr.ok, false);
    assert.equal(hookErr.error.code, "NOT_FOUND");
    assert.equal(hookErr.error.exitCode, 3);
    assert.match(hookErr.error.message, /no hook found with id/);
    assert.deepEqual([...(hookErr.error.notices ?? [])].sort(), expectedStderr, `hidden hooks read names omitted folder, ${label}`);

    const hiddenGuardrails = await packdeck("hooks", "test", refs.claudeScriptHookId, "--list-cases", "--json");
    assert.equal(hiddenGuardrails.status, 3, `hidden hooks test --list-cases exits 3, ${label}`);
    assert.equal(hiddenGuardrails.stdout, "", `hidden hooks test --list-cases leaves stdout empty, ${label}`);
    const guardrailErr = JSON.parse(hiddenGuardrails.stderr) as { ok: boolean; error: { code: string; exitCode: number; message: string; notices?: string[] } };
    assert.equal(guardrailErr.ok, false);
    assert.equal(guardrailErr.error.code, "NOT_FOUND");
    assert.match(guardrailErr.error.message, /Could not match this hook/);
    assert.deepEqual([...(guardrailErr.error.notices ?? [])].sort(), expectedStderr, `hidden hooks test --list-cases names omitted folder, ${label}`);

    const hiddenAgent = await packdeck("agents", "read", refs.claudeAgentId, "--json");
    assert.equal(hiddenAgent.status, 3, `hidden agents read exits 3, ${label}`);
    assert.equal(hiddenAgent.stdout, "", `hidden agents read leaves stdout empty, ${label}`);
    const agentErr = JSON.parse(hiddenAgent.stderr) as { ok: boolean; error: { code: string; exitCode: number; message: string; notices?: string[] } };
    assert.equal(agentErr.ok, false);
    assert.equal(agentErr.error.code, "NOT_FOUND");
    assert.match(agentErr.error.message, /no agent found with id/);
    assert.deepEqual([...(agentErr.error.notices ?? [])].sort(), expectedStderr, `hidden agents read names omitted folder, ${label}`);
  }
}

// Bounded check on the real CLI across 36 closed agent-folder layouts (all open, all 15 built-in folders, 3 nested
// parent-child pairs, 4 multi-agent pairs, all 15 closed, all 11 outer folders symlinked into a closed directory, and
// an added manifest agent): hooks, mcp, agents and commands list match the desktop snapshot's IDs and harnesses in
// --json and print the expected visible IDs in plain text (never printing "No ... found." when folders are left out),
// parts keeps listing a library hook and server, harnesses matches folderFound/folderClosed/emptied status and prints
// "folder closed", installed matches key/harnesses and scan matches packId:name, all name only the outermost closed
// folders once on stderr without changing agent files, and readable/hidden hooks read, agents read and hooks test
// --list-cases lookups keep working or fail with those stderr notices.
test("bounded check: whichever agents' own folders cannot be opened, CLI list and read commands list everything outside them matching the app and name only the outermost closed folders", { skip }, async (t) => {
  const { home, engine, snapshot, libraryHook, claudeScriptHook, cursorAgent, claudeAgent } = preparedWorld(t);
  const packdeck = cliIn(t, home);
  const hooksNow = engine.hooks();
  const refs = {
    cursorHookId: hooksNow.find((h) => h.command === "npm run format")!.id,
    claudeHookId: hooksNow.find((h) => h.command === "npm run lint")!.id,
    claudeScriptHookId: claudeScriptHook.id,
    libraryHookId: libraryHook.id,
    cursorAgentId: cursorAgent.id,
    claudeAgentId: claudeAgent.id,
  };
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
      await checkListsAndReads(packdeck, snapshot(), expectedStderr, shut, refs, label);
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

// Bounded check across 17 emptied recorded agent-folder layouts (all 15 built-in folders and 2 nested pairs): the same
// checkListsAndReads assertions (JSON IDs and harnesses, plain visible IDs for the four lists, library hook/server in
// parts, folderFound/folderClosed/emptied and "folder empty" in harnesses, installed keys/harnesses, scan packId:name,
// and readable/hidden lookup cases) match the desktop snapshot, name only the outermost emptied folders once on stderr,
// and leave them empty; unrecorded empty folders stay open, and emptied non-searchable folders (0o400 via denyEntry or
// 0o444) are named once as closed.
test("bounded check: emptied recorded agent folders are named once on stderr and omitted from harnesses, while unrecorded empty folders stay open", { skip }, async (t) => {
  const { home, engine, skill, snapshot, libraryHook, claudeScriptHook, cursorAgent, claudeAgent } = preparedWorld(t);
  const packdeck = cliIn(t, home);
  const hooksNow = engine.hooks();
  const refs = {
    cursorHookId: hooksNow.find((h) => h.command === "npm run format")!.id,
    claudeHookId: hooksNow.find((h) => h.command === "npm run lint")!.id,
    claudeScriptHookId: claudeScriptHook.id,
    libraryHookId: libraryHook.id,
    cursorAgentId: cursorAgent.id,
    claudeAgentId: claudeAgent.id,
  };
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

    await withEmptied(home, shut.map((folder) => path.join(home, folder)), async () => {
      await checkListsAndReads(packdeck, snapshot(), expectedStderr, shut, refs, label);
      for (const folder of named) assert.deepEqual(fs.readdirSync(folder), [], `${folder} stays empty`);
    });
  }

  // Emptied + non-searchable (0o400 via denyEntry, and 0o444 explicitly) must deduplicate to one closed notice.
  const codex = path.join(home, ".codex");
  await withEmptied(home, [codex], async () => {
    const reopen = denyEntry(codex);
    try {
      const res = await packdeck("hooks", "list", "--json");
      assert.equal(res.status, 0, res.stderr);
      assert.deepEqual(stderrLines(res.stderr), [CLOSED_LINE(codex)]);
    } finally {
      reopen();
    }
    fs.chmodSync(codex, 0o444);
    try {
      const res = await packdeck("hooks", "list", "--json");
      assert.equal(res.status, 0, res.stderr);
      assert.deepEqual(stderrLines(res.stderr), [CLOSED_LINE(codex)]);
    } finally {
      fs.chmodSync(codex, 0o755);
    }
  });

  const fresh = scratchFolder(t, "packdeck-fresh-empty-");
  fs.mkdirSync(path.join(fresh, ".codex"), { recursive: true });
  const freshRun = spawnPackdeck(fresh, ["harnesses"]);
  assert.equal(freshRun.status, 0, freshRun.stderr);
  assert.equal(freshRun.stderr, "");
  assert.ok(freshRun.stdout.includes("folder found     Codex"), freshRun.stdout);
});

test("bounded check: closed hook, subagent, command and skill subfolders are named once by commands that scan or audit them and deduplicated inside a closed parent", { skip }, async (t) => {
  const { home, engine, write, skill, cursorAgent, claudeAgent } = preparedWorld(t);
  const at = (rel: string) => path.join(home, rel);
  write(".codex/hooks/notify.sh", "#!/bin/sh\necho done\n");
  write(".cursor/hooks/lint.sh", "#!/bin/sh\necho lint\n");
  write(".pi/agent/extensions/status.ts", "export default () => {};\n");
  write(".config/opencode/plugins/notify.js", "export default () => {};\n");
  write(".claude/agents/release-notes/agent.md", "---\nname: release-notes\ndescription: Drafts notes\n---\n\nList changes.\n");
  write(".gemini/config/agents/release-notes/agent.md", "---\nname: release-notes\ndescription: Drafts notes\n---\n\nList changes.\n");
  write(".grok/agents/log-reader.md", "---\nname: log-reader\ndescription: Reads logs\n---\n\nInspect errors.\n");
  write(".grok/personas/tutor.toml", 'name = "tutor"\ndescription = "Explains code"\n');
  write(".codex/agents/sql-tuner.md", "---\nname: sql-tuner\ndescription: Tunes SQL\n---\n\nRead plans.\n");
  write(".claude/commands/git/commit.md", "---\ndescription: Commit\n---\n\nWrite commit.\n");
  const customRoot = at("team-skills");
  skill("team-skills/deploy-checks", "Runs deploy checks");
  engine.addCustomSkillRoot(customRoot);

  const packdeck = cliIn(t, home);
  const hooksNow = engine.hooks();
  const cursorHookId = hooksNow.find((h) => h.command === "npm run format")!.id;
  const grokDeployHookId = hooksNow.find((h) => h.command === "npm run deploy")!.id;
  const geminiNestedAgentId = engine.agents().find((a) => a.name === "release-notes")!.id;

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

  // Commands running the active-copy audit (hooks list, mcp list, parts, hooks read) must also name closed subagent folders.
  for (const [rel, hiddenId] of [
    [".claude/agents/release-notes", undefined],
    [".claude/agents", claudeAgent.id],
    [".gemini/config/agents/release-notes", geminiNestedAgentId],
  ] as const) {
    await withClosed([at(rel)], async () => {
      for (const cmd of [["hooks", "list", "--json"], ["mcp", "list", "--json"], ["parts"], ["hooks", "read", cursorHookId, "--json"], ["agents", "read", cursorAgent.id, "--json"]]) {
        const res = await packdeck(...cmd);
        assert.equal(res.status, 0, `${cmd.join(" ")} closed ${rel}: ${res.stderr}`);
        assert.ok(JSON.parse(res.stdout), `${cmd.join(" ")} valid JSON, closed ${rel}`);
        assert.deepEqual(stderrLines(res.stderr), [CLOSED_LINE(at(rel))], `${cmd.join(" ")} names audited subagent folder ${rel}`);
      }
      if (hiddenId) {
        const hiddenAgent = await packdeck("agents", "read", hiddenId, "--json");
        assert.equal(hiddenAgent.status, 3);
        const agentErr = JSON.parse(hiddenAgent.stderr) as { error: { code: string; message: string; notices?: string[] } };
        assert.equal(agentErr.error.code, "NOT_FOUND");
        assert.match(agentErr.error.message, /no agent found with id/);
        assert.ok(agentErr.error.notices?.includes(CLOSED_LINE(at(rel))), `hidden agents read names ${rel}`);
      }
    });
  }

  // Hidden hook inside a closed hook subfolder names that subfolder on stderr when hooks read fails.
  await withClosed([at(".grok/hooks")], async () => {
    const hiddenHook = await packdeck("hooks", "read", grokDeployHookId, "--json");
    assert.equal(hiddenHook.status, 3);
    const hookErr = JSON.parse(hiddenHook.stderr) as { error: { code: string; message: string; notices?: string[] } };
    assert.equal(hookErr.error.code, "NOT_FOUND");
    assert.match(hookErr.error.message, /no hook found with id/);
    assert.ok(hookErr.error.notices?.includes(CLOSED_LINE(at(".grok/hooks"))));
  });

  // Closing only ~/.claude/commands is named by commands list and not by unrelated commands that do not scan commands.
  await withClosed([at(".claude/commands")], async () => {
    const cmdRes = await packdeck("commands", "list", "--json");
    assert.equal(cmdRes.status, 0);
    assert.deepEqual(stderrLines(cmdRes.stderr), [CLOSED_LINE(at(".claude/commands"))]);
    for (const unrelated of [["mcp", "list", "--json"], ["harnesses", "--json"], ["scan"]]) {
      const res = await packdeck(...unrelated);
      assert.equal(res.status, 0);
      assert.deepEqual(stderrLines(res.stderr), [], `${unrelated.join(" ")} stays quiet for closed .claude/commands`);
    }
  });

  for (const [cmd, rel, expected] of [
    [["hooks", "list", "--json"], ".grok/hooks", ".grok/hooks"],
    [["hooks", "list", "--json"], ".claude/agents", ".claude/agents"],
    [["mcp", "list", "--json"], ".claude/agents", ".claude/agents"],
    [["parts"], ".claude/agents", ".claude/agents"],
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

test("real packdeck CLI lists ids usable for hooks off and mcp off beside closed folders, deduplicates trailing-slash and overlapping env homes, suppresses false empty messages and rejects malformed open settings", { skip }, (t) => {
  const { home } = preparedWorld(t);
  const claude = path.join(home, ".claude");
  const grok = path.join(home, ".grok");
  const claudeBefore = new Map([...agentFiles(home)].filter(([file]) => file.startsWith(".claude/")));
  const openHooks = JSON.parse(spawnPackdeck(home, ["hooks", "list", "--json"]).stdout) as Array<{ id: string; command?: string }>;
  const claudeHookId = openHooks.find((h) => h.command === "npm run lint")!.id;
  const openAgents = JSON.parse(spawnPackdeck(home, ["agents", "list", "--json"]).stdout) as Array<{ id: string; name: string }>;
  const claudeAgentId = openAgents.find((a) => a.name === "reviewer")!.id;

  closed([claude], () => {
    const hooks = spawnPackdeck(home, ["hooks", "list", "--json"]);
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

    const mcp = spawnPackdeck(home, ["mcp", "list", "--json"]);
    assert.equal(mcp.status, 0, mcp.stderr);
    assert.deepEqual(stderrLines(mcp.stderr), [CLOSED_LINE(claude)]);
    const listedMcp = JSON.parse(mcp.stdout) as Array<{ id: string; name: string }>;
    const codexServer = listedMcp.find((m) => m.name === "docs");
    assert.ok(codexServer, "Codex MCP server listed beside closed ~/.claude");
    assert.ok(listedMcp.some((m) => m.name === "tracker"), "~/.claude.json server outside ~/.claude stays listed");

    const readHook = spawnPackdeck(home, ["hooks", "read", cursorHook.id]);
    assert.equal(readHook.status, 0, readHook.stderr);
    assert.match(readHook.stdout, /npm run format/);
    assert.deepEqual(stderrLines(readHook.stderr), [CLOSED_LINE(claude)]);

    const hiddenHook = spawnPackdeck(home, ["hooks", "read", claudeHookId]);
    assert.equal(hiddenHook.status, 3);
    assert.equal(hiddenHook.stdout, "");
    assert.match(hiddenHook.stderr, /no hook found with id/);
    assert.ok(hiddenHook.stderr.includes(CLOSED_LINE(claude)));

    const hiddenAgent = spawnPackdeck(home, ["agents", "read", claudeAgentId]);
    assert.equal(hiddenAgent.status, 3);
    assert.equal(hiddenAgent.stdout, "");
    assert.match(hiddenAgent.stderr, /no agent found with id/);
    assert.ok(hiddenAgent.stderr.includes(CLOSED_LINE(claude)));

    // Trailing slash on CLAUDE_CONFIG_DIR must not duplicate notices between /.claude/ and /.claude.
    const trailingEnv = { CLAUDE_CONFIG_DIR: `${claude}/` };
    for (const cmd of [["hooks", "list", "--json"], ["mcp", "list", "--json"], ["agents", "list", "--json"], ["harnesses"], ["installed"], ["scan"], ["parts"]]) {
      const res = spawnPackdeck(home, cmd, trailingEnv);
      assert.equal(res.status, 0, `${cmd.join(" ")} trailing slash: ${res.stderr}`);
      assert.equal(stderrLines(res.stderr).length, 1, `${cmd.join(" ")} deduplicates trailing-slash home: ${res.stderr}`);
      assert.equal(stderrLines(res.stderr)[0], CLOSED_LINE(`${claude}/`));
    }

    const hookOff = spawnPackdeck(home, ["hooks", "off", cursorHook.id]);
    assert.equal(hookOff.status, 0, hookOff.stderr);
    const mcpOff = spawnPackdeck(home, ["mcp", "off", codexServer.id]);
    assert.equal(mcpOff.status, 0, mcpOff.stderr);

    // Filtering installed hooks to the closed harness must not falsely say nothing was found, while library hooks stay listed.
    const claudeInstalled = spawnPackdeck(home, ["hooks", "list", "--harness", "claude", "--source", "installed"]);
    assert.equal(claudeInstalled.status, 0, claudeInstalled.stderr);
    assert.equal(claudeInstalled.stdout.trim(), "");
    assert.deepEqual(stderrLines(claudeInstalled.stderr), [CLOSED_LINE(claude)]);
    const claudeAll = spawnPackdeck(home, ["hooks", "list", "--harness", "claude"]);
    assert.equal(claudeAll.status, 0, claudeAll.stderr);
    assert.match(claudeAll.stdout, /\blibrary\b/);
    assert.deepEqual(stderrLines(claudeAll.stderr), [CLOSED_LINE(claude)]);
  });
  const claudeAfter = new Map([...agentFiles(home)].filter(([file]) => file.startsWith(".claude/")));
  assert.deepEqual(claudeAfter, claudeBefore, "~/.claude stayed untouched");

  closed([grok], () => {
    const agents = spawnPackdeck(home, ["agents", "list", "--json"]);
    assert.equal(agents.status, 0, agents.stderr);
    assert.deepEqual(stderrLines(agents.stderr), [CLOSED_LINE(grok)]);
    const listedAgents = JSON.parse(agents.stdout) as Array<{ id: string; name: string; harnesses: string[] }>;
    const planner = listedAgents.find((a) => a.name === "planner");
    assert.ok(planner && !planner.harnesses.includes("grok"), "Cursor agent listed without closed grok");

    const readAgent = spawnPackdeck(home, ["agents", "read", planner.id]);
    assert.equal(readAgent.status, 0, readAgent.stderr);
    assert.match(readAgent.stdout, /List the files the change touches/);
    assert.deepEqual(stderrLines(readAgent.stderr), [CLOSED_LINE(grok)]);
  });

  // One folder can be an agent's own, a place a profile's plugin loads from and a place Claude Code finds mods in. hooks list
  // names it once with every reason, and keeps any other closed folder's line to its own.
  const plugins = path.join(grok, "plugins");
  const cursor = path.join(home, ".cursor");
  const both = (folder: string) => CLOSED_LINE(folder).replace(/\.$/, ", and this list may not show which agents load a pack's hook from there.");
  const mods = (line: string) => line.replace(/\.$/, ", and Packdeck cannot tell whether it holds a Claude Code mod.");
  const skills = path.join(home, ".packdeck/generated/marketplace/plugins/pd-daily/skills");
  const claudePlugins = path.join(claude, "plugins");
  const review = path.join(claude, "skills/code-review");
  const manifest = path.join(claude, "skills/modded/.claude-plugin");
  for (const folder of [claudePlugins, manifest]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(claude, "skills/modded/SKILL.md"), "---\nname: modded\ndescription: Has a manifest\n---\n\nx\n");
  const hookLine = `Packdeck could not open ${claudePlugins} (EACCES), so this list may not show which agents load a pack's hook from there.`;
  for (const [codexHome, shut, expected] of [
    [plugins, [plugins], [both(plugins)]],
    [`${plugins}/`, [plugins], [both(`${plugins}/`)]],
    [path.join(plugins, "pd-daily"), [path.join(plugins, "pd-daily/hooks")], [both(path.join(plugins, "pd-daily/hooks"))]],
    [plugins, [plugins, cursor], [CLOSED_LINE(cursor), both(plugins)]],
    [skills, [skills], [CLOSED_LINE(skills).replace(/\.$/, ", and it could not check all the hooks Claude Code loads from skills there.")]],
    [claudePlugins, [claudePlugins], [mods(CLOSED_LINE(claudePlugins))]],
    [review, [review], [mods(CLOSED_LINE(review))]],
    [manifest, [manifest], [mods(CLOSED_LINE(manifest))]],
    [claude, [claudePlugins], [mods(hookLine)]],
    // With nothing else to say about it, the mods list's own warning stays as it is.
    [cursor, [claudePlugins, cursor], [CLOSED_LINE(cursor), `warning: Claude Code: Could not open plugins folder ${claudePlugins} (permission denied, EACCES)`]],
  ] as const) {
    closed([...shut], () => {
      const json = spawnPackdeck(home, ["hooks", "list", "--json"], { CODEX_HOME: codexHome });
      assert.equal(json.status, 0, json.stderr);
      assert.deepEqual(stderrLines(json.stderr), expected, `hooks list --json, CODEX_HOME ${codexHome}, closed ${shut}`);
      const plain = spawnPackdeck(home, ["hooks", "list"], { CODEX_HOME: codexHome });
      assert.equal(plain.status, 0, plain.stderr);
      assert.deepEqual(stderrLines(plain.stderr), expected, `hooks list, CODEX_HOME ${codexHome}, closed ${shut}`);
      const ids = (JSON.parse(json.stdout) as Array<{ id: string }>).map((hook) => hook.id).sort();
      assert.ok(ids.length > 0);
      assert.deepEqual(plainIds(plain.stdout), ids);
    });
  }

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
      const plain = spawnPackdeck(claudeOnlyHome, [cmd, "list"]);
      assert.equal(plain.status, 0, `${cmd}: ${plain.stderr}`);
      assert.equal(plain.stdout.trim(), "", `${cmd} must not print ${forbidden}`);
      assert.deepEqual(stderrLines(plain.stderr), [CLOSED_LINE(onlyClaude)]);

      const json = spawnPackdeck(claudeOnlyHome, [cmd, "list", "--json"]);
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
    const plain = spawnPackdeck(emptyHome, [cmd, "list"]);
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
    const res = spawnPackdeck(brokenHome, [...cmd]);
    assert.equal(res.status, 1, `${cmd.join(" ")} must fail on malformed open config.toml`);
    assert.ok(res.stderr.includes(badGrok), `${cmd.join(" ")} names broken file: ${res.stderr}`);
  }
});
