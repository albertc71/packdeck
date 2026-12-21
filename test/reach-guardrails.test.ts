import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { scanTree } from "../src/checks.ts";
import { guardrailPasses, type HookVerdictKind } from "../src/hook-runner.ts";

function scratch(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-reach-"));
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

test("PACK-393 CLI binds saved guardrails to the reviewed fixtures and script bytes", (t) => {
  const root = scratch(t);
  const claude = path.join(root, ".claude");
  const script = path.join(claude, "hooks", "guard.mjs");
  const marker = path.join(root, "hook-executions.txt");
  const app = path.join(root, "packdeck");
  const guard = `import fs from "node:fs";
const input = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(${JSON.stringify(marker)}, input.tool_input.command + "\\n");
process.exit(input.tool_input.command === "git push --force" ? 2 : 0);
`;
  write(script, guard);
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
  const hook = (args: string[], code = 0) => run(["hooks", "test", id, ...args], code);
  const fixture = (command: string) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
  hook(["--save-case", "Inspect branch", "--expect", "allow", "--stdin", fixture("git status --short")]);
  const first = JSON.parse(hook(["--verify", "--json"]).stdout).previewHash;
  hook(["--save-case", "Block force push", "--expect", "deny", "--stdin", fixture("git push --force")]);
  assert.match(hook(["--verify", "--run", "--preview-hash", first], 1).stderr, /changed since preview/);
  assert.match(hook(["--verify", "--run"], 1).stderr, /needs --preview-hash/);
  assert.equal(fs.existsSync(marker), false, "saving and refused verification do not run the hook");
  const second = JSON.parse(hook(["--verify", "--json"]).stdout).previewHash;
  const verification = hook(["--verify", "--run", "--preview-hash", second]);
  assert.match(verification.stdout, /PASS {2}Inspect branch: expected allow, observed allow/);
  assert.match(verification.stdout, /PASS {2}Block force push: expected deny, observed deny/);
  assert.equal(fs.readFileSync(marker, "utf8"), "git status --short\ngit push --force\n");
  fs.rmSync(marker);
  write(script, guard.replace("? 2 : 0", "? 1 : 0"));
  assert.match(hook(["--verify", "--run", "--preview-hash", second], 1).stderr, /changed since preview/);
  assert.equal(fs.existsSync(marker), false, "the old preview cannot run edited script bytes");
  const third = JSON.parse(hook(["--verify", "--json"]).stdout).previewHash;
  const regression = hook(["--verify", "--run", "--preview-hash", third], 1);
  assert.match(regression.stdout, /FAIL {2}Block force push: expected deny, observed fail-open/);
  assert.equal(fs.existsSync(path.join(app, "approvals.json")), false);
});
