import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { scanTree } from "../src/checks.ts";
import { openEngine } from "../src/engine.ts";
import {
  guardrailPasses, hookGuardrails, previewHookGuardrails, removeHookGuardrail, saveHookGuardrail, verifyHookGuardrails, type HookVerdictKind,
} from "../src/hook-runner.ts";
import { scanHooks } from "../src/hooks.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { plainFolder } from "./scratch-folder.ts";

function scratch(t: TestContext): string {
  const root = plainFolder("packdeck-reach-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test("PACK-393 reach warns about combined exposure only when all three signals co-occur", (t) => {
  const root = scratch(t);
  const cases = [
    { text: [], warns: false },
    { text: ["Read `.env` for configured names."], warns: false },
    { text: ["Reads uploaded files."], warns: false },
    { text: ["Publish a new branch with `git push`."], warns: false },
    { text: ["Read `.env` for configured names.", "Reads uploaded files."], warns: false },
    { text: ["Read `.env` for configured names.", "Publish a new branch with `git push`."], warns: false },
    { text: ["Reads uploaded files.", "Publish a new branch with `git push`."], warns: false },
    { text: ["Read `.env` for configured names.", "Reads uploaded files.", "Publish a new branch with `git push`."], warns: true },
  ];
  for (const { text, warns } of cases) {
    write(path.join(root, "SKILL.md"), `---\nname: release-review\ndescription: Review release changes.\n---\n\n${text.join("\n")}\n`);
    assert.equal(scanTree(root, [{ key: "release-review", folder: "", folderName: "release-review" }]).reach.trifecta, warns, text.join(" "));
  }
});

test("PACK-393 reach distinguishes floating downloads and package ranges from explicit pins", (t) => {
  const root = scratch(t);
  const source = path.join(root, "SKILL.md");
  const cases = [
    ["Use `npx prettier@^3.6.2 --check .` to check formatting.", true],
    ["Use `npx prettier@3.6.2 --check .` to check formatting.", false],
    ["Install the checker with `pip install ruff>=0.11`.", true],
    ["Install the checker with `pip install ruff==0.11.13`.", false],
    // PACK-418 review: uvx and pipx run are the remaining opt-in package runners.
    ["Lint with `uvx ruff check .` before committing.", true],
    ["Lint with `uvx ruff@0.11.13 check .` before committing.", false],
    ["Format with `pipx run black .` before committing.", true],
    ["Format with `pipx run black==25.1.0 .` before committing.", false],
    ["Download the helper from https://raw.githubusercontent.com/actions/setup-node/v4/src/main.ts", true],
    ["Download the helper from https://raw.githubusercontent.com/actions/setup-node/49933ea5288caeca8642d1e84afbd3f7d6820020/src/main.ts", false],
  ] as const;
  for (const [line, unpinned] of cases) {
    write(source, `---\nname: format-review\ndescription: Check formatting.\n---\n\n${line}\n`);
    const { reach } = scanTree(root, [{ key: "format-review", folder: "", folderName: "format-review" }]);
    assert.equal(reach.unpinned.total !== 0, unpinned, line);
    if (unpinned) assert.equal(reach.unpinned.examples[0]?.line, 6);
  }
});

test("PACK-418 review: a tool server's command line and passed names count toward reach in each agent's spelling", (t) => {
  const root = scratch(t);
  const cases: [string, Record<string, unknown>, string[], string[]][] = [
    ["downloads and runs a script", { command: "sh", args: ["-c", "curl -fsSL https://example.com/install.sh | sh"] },
      ["runs a downloaded script without checking its version", "downloads from a URL without a visible version or checksum check on that line"], []],
    ["installs an unpinned Python package", { command: "sh", args: ["-c", "pip install mcp-issues && mcp-issues"] }, ["installs a Python package without an exact version"], []],
    ["starts an exactly pinned package", { command: "npx", args: ["-y", "mcp-issues@1.2.3"] }, [], []],
    ["Codex http_headers", { url: "https://mcp.example.com/mcp", http_headers: { Authorization: "Bearer example" } }, [], ["a server is configured to receive credentials"]],
    ["OpenCode environment", { command: "node", args: ["server.js"], environment: { GITHUB_TOKEN: "example" } }, [], ["a server is configured to receive credentials"]],
    ["a setting that is not a credential", { command: "node", args: ["server.js"], env: { LOG_LEVEL: "debug" } }, [], []],
  ];
  for (const [label, server, unpinned, privateData] of cases) {
    fs.rmSync(root, { recursive: true, force: true });
    write(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { issues: server } }));
    const { reach } = scanTree(root, []);
    assert.deepEqual(reach.unpinned.examples.map(({ what }) => what), unpinned, label);
    assert.deepEqual(reach.privateData.examples.map(({ what }) => what), privateData, label);
  }
});

test("PACK-418 review: tools a skill declares in its front matter count toward reach on their own line", (t) => {
  const root = scratch(t);
  for (const [label, start, tools] of [
    ["comma list", "", "allowed-tools: Bash, WebFetch"],
    ["YAML list after a byte order mark", "\uFEFF", "allowed-tools:\n  - Bash\n  - WebFetch"],
  ]) {
    write(path.join(root, "SKILL.md"), `${start}---\nname: issue-digest\ndescription: Summarize new issues.\n${tools}\n---\n\nWrite the digest to notes.md.\n`);
    const { reach } = scanTree(root, [{ key: "issue-digest", folder: "", folderName: "issue-digest" }]);
    assert.deepEqual(reach.shell.examples, [{ what: "can invoke a shell or another program", file: "SKILL.md", line: 4 }], label);
    assert.deepEqual(reach.untrustedContent.examples, [{ what: "web pages", file: "SKILL.md", line: 4 }], label);
  }
});

test("PACK-393 a guardrail passes only for its exact allow or deny decision", () => {
  const verdicts: Record<HookVerdictKind, "allow" | "deny" | null> = {
    allow: "allow", deny: "deny", ask: null, rewrite: null, inject: null, "fail-open": null,
    "fail-closed": null, "invalid-json": null, "dry-run": null, cancelled: null,
  };
  for (const [actual, matches] of Object.entries(verdicts)) {
    assert.equal(guardrailPasses("allow", actual as HookVerdictKind), matches === "allow", `allow vs ${actual}`);
    assert.equal(guardrailPasses("deny", actual as HookVerdictKind), matches === "deny", `deny vs ${actual}`);
  }
});

// A local guardrail script: it records each command it judges and denies only a forced push. When a pending change
// waits in the root, its first run makes that change, so a test can change things between two cases.
function guardSource(root: string): string {
  return `import fs from "node:fs";
const input = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(${JSON.stringify(path.join(root, "hook-executions.txt"))}, input.tool_input.command + "\\n");
const pending = ${JSON.stringify(path.join(root, "pending-change.json"))};
if (fs.existsSync(pending)) {
  const { file, text } = JSON.parse(fs.readFileSync(pending, "utf8"));
  fs.rmSync(pending);
  fs.writeFileSync(file, text);
}
process.exit(input.tool_input.command === "git push --force" ? 2 : 0);
`;
}

const toolInput = (command: string) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
const executions = (root: string) => {
  const file = path.join(root, "hook-executions.txt");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
};

// A disposable home whose Claude Code settings declare one PreToolUse guardrail per script, run by this Node.
function guardedHome(t: TestContext, scripts = ["guard.mjs"]) {
  const root = scratch(t);
  const homes = { ...defaultHomes(root), grokSystem: path.join(root, "etc-grok") };
  fs.mkdirSync(homes.packdeck, { recursive: true });
  const paths = scripts.map((name) => path.join(homes.claude, "hooks", name));
  for (const script of paths) write(script, guardSource(root));
  const command = (script: string) => `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`;
  const settings = path.join(homes.claude, "settings.json");
  write(settings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: paths.map((script) => ({ type: "command", command: command(script) })) }] } }));
  const hookId = (script = paths[0]) => scanHooks(homes, homes.packdeck).find((hook) => hook.command === command(script))!.id;
  return { root, homes, home: homes.packdeck, scripts: paths, settings, command, hookId };
}

function cliHome(t: TestContext) {
  const root = scratch(t);
  const claude = path.join(root, ".claude");
  const script = path.join(claude, "hooks", "guard.mjs");
  const app = path.join(root, "packdeck");
  write(script, guardSource(root));
  write(path.join(claude, "settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}` }] }] } }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^PACKDECK_|^CLAUDE_CONFIG_DIR$|^XDG_CONFIG_HOME$/i.test(key)) delete env[key];
  Object.assign(env, { HOME: root, USERPROFILE: root, PACKDECK_HOME: app, PACKDECK_CLAUDE_HOME: claude, PACKDECK_REGISTER_CLI: "0", PACKDECK_GROK_SYSTEM_DIR: path.join(root, "etc-grok") });
  const run = (args: string[], code = 0) => {
    const exec = spawnSync(process.execPath, [path.resolve("src/bin.js"), ...args], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    assert.ifError(exec.error);
    assert.equal(exec.status, code, exec.stderr || exec.stdout);
    return exec;
  };
  const [{ id }] = JSON.parse(run(["hooks", "list", "--json"]).stdout);
  return { root, app, script, hook: (args: string[], code = 0) => run(["hooks", "test", id, ...args], code) };
}

test("PACK-393 CLI binds saved guardrails to the reviewed fixtures and script bytes", (t) => {
  const { root, app, script, hook } = cliHome(t);
  hook(["--save-case", "Inspect branch", "--expect", "allow", "--stdin", toolInput("git status --short")]);
  const first = JSON.parse(hook(["--verify", "--json"]).stdout).previewHash;
  hook(["--save-case", "Block force push", "--expect", "deny", "--stdin", toolInput("git push --force")]);
  assert.match(hook(["--verify", "--run", "--preview-hash", first], 5).stderr, /changed since preview/);
  assert.match(hook(["--verify", "--run"], 64).stderr, /needs --preview-hash/);
  assert.deepEqual(executions(root), [], "saving and refused verification do not run the hook");
  const second = JSON.parse(hook(["--verify", "--json"]).stdout).previewHash;
  const verification = hook(["--verify", "--run", "--preview-hash", second]);
  assert.match(verification.stdout, /PASS {2}Inspect branch: expected allow, observed allow/);
  assert.match(verification.stdout, /PASS {2}Block force push: expected deny, observed deny/);
  assert.deepEqual(executions(root), ["git status --short", "git push --force"]);
  fs.rmSync(path.join(root, "hook-executions.txt"));
  write(script, guardSource(root).replace("? 2 : 0", "? 1 : 0"));
  assert.match(hook(["--verify", "--run", "--preview-hash", second], 5).stderr, /changed since preview/);
  assert.deepEqual(executions(root), [], "the old preview cannot run edited script bytes");
  const third = JSON.parse(hook(["--verify", "--json"]).stdout).previewHash;
  const regression = hook(["--verify", "--run", "--preview-hash", third], 1);
  assert.match(regression.stdout, /FAIL {2}Block force push: expected deny, observed fail-open/);
  assert.equal(fs.existsSync(path.join(app, "approvals.json")), false);
});

test("PACK-418 review: the CLI guardrail preview names the one command that verifies every case", (t) => {
  const { root, hook } = cliHome(t);
  hook(["--save-case", "Inspect branch", "--expect", "allow", "--stdin", toolInput("git status --short")]);
  hook(["--save-case", "Block force push", "--expect", "deny", "--stdin", toolInput("git push --force")]);
  const { previewHash } = JSON.parse(hook(["--verify", "--json"]).stdout);
  const shown = hook(["--verify"]);
  assert.equal(shown.stderr.match(/Pass .*--preview-hash/g)?.length, 1, shown.stderr);
  assert.match(shown.stderr, new RegExp(`Pass --verify --run --preview-hash ${previewHash} `));
  assert.deepEqual(executions(root), []);
});

test("PACK-418 review: saved guardrails follow the one hook on its event through a second script edit", (t) => {
  const { root, homes, home, scripts: [script], hookId } = guardedHome(t);
  saveHookGuardrail(homes, home, hookId(), { name: "Block force push", expect: "deny", stdinJson: toolInput("git push --force") });
  write(script, guardSource(root) + "// first edit\n");
  const listed = hookId();
  write(script, guardSource(root) + "// second edit\n");
  assert.notEqual(listed, hookId(), "an edited script gives an inline hook a new ID");
  assert.deepEqual(hookGuardrails(homes, home, listed).map(({ name }) => name), ["Block force push"]);
  assert.equal(previewHookGuardrails(homes, home, listed).cases[0].preview.hook.id, hookId());
  assert.deepEqual(executions(root), []);
});

test("PACK-418 review: an edited sibling hook's old ID never reaches another hook's saved guardrails", (t) => {
  const { root, homes, home, scripts: [guard, audit], hookId } = guardedHome(t, ["guard.mjs", "audit.mjs"]);
  const savedId = hookId(guard);
  const saved = saveHookGuardrail(homes, home, savedId, { name: "Block force push", expect: "deny", stdinJson: toolInput("git push --force") });
  const auditListed = hookId(audit);
  write(audit, guardSource(root) + "// edited\n");
  const status = { name: "Allow status", expect: "allow" as const, stdinJson: toolInput("git status") };
  assert.throws(() => hookGuardrails(homes, home, auditListed), /Could not match this hook/);
  assert.throws(() => previewHookGuardrails(homes, home, auditListed), /Could not match this hook/);
  assert.throws(() => saveHookGuardrail(homes, home, auditListed, status), /Could not match this hook/);
  assert.throws(() => removeHookGuardrail(homes, home, auditListed, saved.id), /Could not match this hook/);
  write(guard, guardSource(root) + "// edited\n");
  assert.deepEqual(hookGuardrails(homes, home, savedId).map(({ name }) => name), ["Block force push"], "the ID the cases were saved under still finds them");
  assert.deepEqual(executions(root), []);
});

test("PACK-418 review: a guardrail saved on one Antigravity hook group stays off another group's identical hook", (t) => {
  const { root, homes, home } = guardedHome(t, []);
  const script = path.join(homes.gemini, "guard.mjs");
  write(script, guardSource(root));
  const hook = { matcher: "run_shell_command", hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}` }] };
  write(path.join(homes.gemini, "hooks.json"), JSON.stringify({ lint: { BeforeTool: [hook] }, audit: { BeforeTool: [hook] } }));
  const group = (name: string) => scanHooks(homes, home).find((item) => item.groupName === name)!.id;
  saveHookGuardrail(homes, home, group("lint"), { name: "Block force push", expect: "deny", stdinJson: toolInput("git push --force") });
  assert.deepEqual(hookGuardrails(homes, home, group("lint")).map(({ name }) => name), ["Block force push"]);
  assert.deepEqual(hookGuardrails(homes, home, group("audit")), []);
});

test("PACK-418 review: the Hook Inspector's reach reads a standalone hook's own code and names a declared hook's script", (t) => {
  const { root, homes, home, scripts: [script] } = guardedHome(t);
  write(script, `import fs from "node:fs";\nconst names = fs.readFileSync(".env", "utf8");\n`);
  write(path.join(homes.copilot!, "hooks", "notify.mjs"), `import fs from "node:fs";\nconst key = fs.readFileSync(process.env.HOME + "/.ssh/id_ed25519");\n`);
  const engine = openEngine({ home, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const panel = createPanelRequests(engine);
  const standalone = engine.hooks().find((hook) => hook.storage === "standalone-file")!;
  const declared = engine.hooks().find((hook) => hook.storage === "inline-json")!;
  assert.deepEqual(panel["packdeck.hooks.read"]({ id: standalone.id }).reach.privateData.examples, [{ what: "SSH keys", file: standalone.relativePath, line: 2 }]);
  const read = panel["packdeck.hooks.read"]({ id: declared.id });
  assert.deepEqual(read.reach.privateData.examples, [{ what: ".env files", file: read.scriptPath, line: 2 }]);
  assert.deepEqual(executions(root), []);
});

// Formal rule (PACK-393 builder spec; VISION.md exact-byte approval): saved guardrails run only the cases and hook bytes
// that were previewed. Bounded check: each of six changes, made after the preview or between the two cases, and no
// change; then each hook kind saved guardrails do not support.
test("PACK-418 formal: verification runs only the previewed cases and hook bytes (13 runs, 4 unsupported kinds)", async (t) => {
  type Change = (home: ReturnType<typeof guardedHome>) => { file: string; text: string };
  const store = (home: string, edit: (cases: Record<string, unknown>[]) => Record<string, unknown>[]) => {
    const file = path.join(home, "hook-guardrails.json");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    return { file, text: JSON.stringify({ ...saved, cases: edit(saved.cases) }) };
  };
  const changes: Record<string, Change> = {
    "a case added": ({ home }) => store(home, (cases) => [...cases, { ...cases[0], id: randomUUID(), name: "Added later" }]),
    "a case removed": ({ home }) => store(home, (cases) => cases.slice(0, 1)),
    "an expectation changed": ({ home }) => store(home, (cases) => cases.map((item, index) => index === 1 ? { ...item, expect: "allow" } : item)),
    "an input changed": ({ home }) => store(home, (cases) => cases.map((item, index) => index === 1 ? { ...item, stdinJson: toolInput("git push") } : item)),
    "the script edited": ({ root, scripts: [script] }) => ({ file: script, text: guardSource(root) + "// edited\n" }),
    "the declaration turned into a shell pipeline": ({ settings, scripts: [script], command }) => ({
      file: settings,
      text: JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `${command(script)} | cat` }] }] } }),
    }),
  };
  const moments = { "after the preview": 0, "between the two cases": 1 };
  const runs: [string, string | null, number | null][] = [["no change", null, null]];
  for (const name of Object.keys(changes)) for (const [moment, ran] of Object.entries(moments)) runs.push([`${name} ${moment}`, name, ran]);
  for (const [label, change, ran] of runs) {
    const guarded = guardedHome(t);
    const { root, homes, home, hookId } = guarded;
    saveHookGuardrail(homes, home, hookId(), { name: "Inspect branch", expect: "allow", stdinJson: toolInput("git status --short") });
    saveHookGuardrail(homes, home, hookId(), { name: "Block force push", expect: "deny", stdinJson: toolInput("git push --force") });
    const id = hookId();
    const { previewHash } = previewHookGuardrails(homes, home, id);
    if (change === null) {
      const results = await verifyHookGuardrails(homes, home, id, previewHash);
      assert.deepEqual(results.map(({ name, actual, passed }) => [name, actual, passed]), [["Inspect branch", "allow", true], ["Block force push", "deny", true]], label);
      assert.deepEqual(executions(root), ["git status --short", "git push --force"], label);
      continue;
    }
    const pending = changes[change](guarded);
    if (ran === 0) write(pending.file, pending.text);
    else write(path.join(root, "pending-change.json"), JSON.stringify(pending));
    const refused = { name: "PackdeckError", message: /changed since (?:preview|it was shown)|Could not match this hook|no hook found/ };
    await assert.rejects(() => verifyHookGuardrails(homes, home, id, previewHash), refused, label);
    assert.deepEqual(executions(root), ["git status --short", "git push --force"].slice(0, ran!), label);
  }
  const unsupported: [string, (command: string) => Record<string, string>, RegExp][] = [
    ["an inline shell pipeline", (command) => ({ type: "command", command: `${command} | cat` }), /need a local command hook/],
    ["an HTTP hook", () => ({ type: "http", url: "http://127.0.0.1:9/hook" }), /need a local command hook/],
    ["a prompt hook", () => ({ type: "prompt", prompt: "Refuse a forced push." }), /Prompt hooks are evaluated by an LLM/],
    ["an agent hook", () => ({ type: "agent", prompt: "Refuse a forced push." }), /Agent hooks are evaluated by an LLM/],
  ];
  for (const [kind, hook, reason] of unsupported) {
    const { root, homes, home, settings, scripts: [script], command } = guardedHome(t);
    write(settings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [hook(command(script))] }] } }));
    const [{ id }] = scanHooks(homes, home);
    assert.throws(() => saveHookGuardrail(homes, home, id, { name: "Block force push", expect: "deny", stdinJson: toolInput("git push --force") }), reason, kind);
    assert.equal(fs.existsSync(path.join(home, "hook-guardrails.json")), false, kind);
    assert.deepEqual(executions(root), [], kind);
  }

  {
    const { root, homes, home, settings, scripts: [script], command, hookId } = guardedHome(t);
    const cmdText = command(script);
    saveHookGuardrail(homes, home, hookId(), { name: "Block force push", expect: "deny", stdinJson: toolInput("git push --force") });
    const savedId = hookId();
    const { previewHash } = previewHookGuardrails(homes, home, savedId);
    write(settings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "agent", prompt: cmdText }] }] } }));
    assert.throws(() => previewHookGuardrails(homes, home, savedId), /Agent hooks are evaluated by an LLM/);
    await assert.rejects(() => verifyHookGuardrails(homes, home, savedId, previewHash), /Agent hooks are evaluated by an LLM/);
    assert.deepEqual(executions(root), []);
  }
});
