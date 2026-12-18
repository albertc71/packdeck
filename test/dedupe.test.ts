import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { activeCopies } from "../src/apply.ts";
import { loadApprovals } from "../src/approvals.ts";
import {
  canonicalHookIdentity,
  canonicalSkillIdentity,
  harnessReads,
  normalizeHookEvent,
  selectHarnessDedupe,
  verifyGrokInspect,
  type DedupeItem,
  type DedupeWarning,
} from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";

// Intent (shared-root deduplication requirement):
// Prevent harnesses that read .agents or inherited roots from double-loading skills, hooks, or agents;
// classify shadowed overrides vs active duplicates; warn on broken links and executable extensions
// without blocking Apply or silently modifying user-owned folders.

const packFixture = fileURLToPath(new URL("fixtures/pstack", import.meta.url));
const pstackTddFixture = fileURLToPath(new URL("fixtures/pstack/skills/tdd/", import.meta.url));
const mattTddFixture = fileURLToPath(new URL("fixtures/matt/skills/tdd/", import.meta.url));
const cliBin = fileURLToPath(new URL("../src/bin.js", import.meta.url));

function makeScratch(t: TestContext, prefix = "packdeck-dedupe-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.grok, { recursive: true });
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.mkdirSync(homes.gemini, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  return { root, homes, engine };
}

function makePackWithParts(t: TestContext, opts: { skillName?: string; hookCmd?: string; agentName?: string; agentBody?: string }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-dedupe-pack-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const skillName = opts.skillName ?? "shared-skill";
  fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(dir, "skills", skillName), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "demo-pack", version: "1.0.0", skills: "./skills/" }, null, 2));
  fs.writeFileSync(path.join(dir, "skills", skillName, "SKILL.md"), `---\nname: ${skillName}\ndescription: demo skill\n---\nuse ${skillName}\n`);
  if (opts.hookCmd) {
    fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "hooks", "hooks.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: opts.hookCmd }] }] } }, null, 2),
    );
  }
  if (opts.agentName) {
    fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "agents", `${opts.agentName}.md`),
      opts.agentBody ?? `---\nname: ${opts.agentName}\ndescription: helper agent\n---\nassist carefully\n`,
    );
  }
  return dir;
}

test("canonicalSkillIdentity collapses symlinked folders, stays order-independent, and flags broken links and cycles", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-canon-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const a = path.join(root, "a");
  const b = path.join(root, "b");
  fs.mkdirSync(path.join(a, "sub"), { recursive: true });
  fs.mkdirSync(path.join(b, "sub"), { recursive: true });
  fs.writeFileSync(path.join(a, "SKILL.md"), "---\nname: alpha\n---\nbody\n");
  fs.writeFileSync(path.join(a, "sub", "note.txt"), "one\n");
  // Create b's files in reverse order.
  fs.writeFileSync(path.join(b, "sub", "note.txt"), "one\n");
  fs.writeFileSync(path.join(b, "SKILL.md"), "---\nname: alpha\n---\nbody\n");

  const linkToA = path.join(root, "link-a");
  fs.symlinkSync(a, linkToA, process.platform === "win32" ? "junction" : "dir");

  const warnings: DedupeWarning[] = [];
  const idA = canonicalSkillIdentity(a, warnings);
  const idB = canonicalSkillIdentity(b, warnings);
  const idLink = canonicalSkillIdentity(linkToA, warnings);
  assert.ok(idA && idB && idLink);
  assert.equal(idA.sha256, idB.sha256);
  assert.equal(idA.sha256, idLink.sha256);
  assert.equal(idLink.isSymlink, true);
  assert.equal(idLink.realPath, idA.realPath);
  assert.equal(warnings.length, 0);

  const broken = path.join(root, "broken");
  fs.symlinkSync(path.join(root, "missing-target"), broken);
  const brokenWarnings: DedupeWarning[] = [];
  assert.equal(canonicalSkillIdentity(broken, brokenWarnings), null);
  assert.ok(brokenWarnings.some((w) => w.code === "broken-symlink"));

  const cyclic = path.join(root, "cyclic");
  fs.mkdirSync(cyclic, { recursive: true });
  fs.writeFileSync(path.join(cyclic, "SKILL.md"), "---\nname: cyc\n---\nhi\n");
  fs.symlinkSync(cyclic, path.join(cyclic, "loop"), process.platform === "win32" ? "junction" : "dir");
  const cycleWarnings: DedupeWarning[] = [];
  const cycId = canonicalSkillIdentity(cyclic, cycleWarnings);
  assert.ok(cycId);
  assert.ok(cycleWarnings.some((w) => w.code === "symlink-cycle"));
});

test("canonicalHookIdentity normalizes event casing across Claude and Grok and distinguishes script arguments", () => {
  assert.equal(normalizeHookEvent("PreToolUse"), normalizeHookEvent("pre_tool_use"));
  const claudeHook = canonicalHookIdentity("PreToolUse", "Bash", "command", "echo   hi");
  const grokHook = canonicalHookIdentity("pre_tool_use", "Bash", "command", "echo hi");
  const diffMatcher = canonicalHookIdentity("PreToolUse", "Write", "command", "echo hi");
  assert.equal(claudeHook.sha256, grokHook.sha256);
  assert.notEqual(claudeHook.sha256, diffMatcher.sha256);

  const script = Buffer.from("#!/bin/sh\necho ok\n");
  const argOne = canonicalHookIdentity("PreToolUse", "Bash", "command", "sh /a/run.sh --one", null, script, "--one");
  const argOneCopy = canonicalHookIdentity("pre_tool_use", "Bash", "command", "sh /b/run.sh --one", null, script, "--one");
  const argTwo = canonicalHookIdentity("PreToolUse", "Bash", "command", "sh /a/run.sh --two", null, script, "--two");
  assert.equal(argOne.sha256, argOneCopy.sha256);
  assert.notEqual(argOne.sha256, argTwo.sha256);
});

test("harnessReads models exact per-harness reader precedence for all Infinitary harnesses and Cursor", () => {
  assert.deepEqual(harnessReads("grok", "smart-omission").skills, ["grok", "agents", "claude", "cursor"]);
  assert.deepEqual(harnessReads("grok", "disable-compat").skills, ["grok", "agents"]);
  assert.deepEqual(harnessReads("grok", "smart-omission").hooks, ["grok", "claude", "cursor"]);
  assert.deepEqual(harnessReads("grok", "disable-compat").hooks, ["grok"]);
  assert.deepEqual(harnessReads("codex", "smart-omission").skills, ["agents", "codex"]);
  assert.deepEqual(harnessReads("pi", "smart-omission").skills, ["pi", "agents"]);
  assert.deepEqual(harnessReads("copilot", "smart-omission").skills, ["copilot", "agents"]);
  assert.deepEqual(harnessReads("kimi", "smart-omission").skills, ["kimi", "kimi-code", "config-agents", "agents", "claude", "codex"]);
  assert.deepEqual(harnessReads("opencode", "smart-omission").skills, ["opencode", "agents"]);
  assert.deepEqual(harnessReads("antigravity", "smart-omission").skills, ["agents", "gemini"]);
  assert.deepEqual(harnessReads("claude", "smart-omission").skills, ["claude"]);
  assert.deepEqual(harnessReads("cursor", "smart-omission").skills, ["cursor", "cursor-system"]);
});

test("selectHarnessDedupe distinguishes shadowed skill overrides from active 2x hook execution and different-name duplicates", () => {
  const roots: DedupeItem[] = [
    {
      id: "root:grok:skill:review",
      kind: "skill",
      name: "review",
      root: "grok",
      sourceKind: "root",
      path: "/h/.grok/skills/review",
      identity: { realPath: "/h/.grok/skills/review", sha256: "hash-a", isSymlink: false },
    },
    {
      id: "root:agents:skill:review",
      kind: "skill",
      name: "review",
      root: "agents",
      sourceKind: "root",
      path: "/h/.agents/skills/review",
      identity: { realPath: "/h/.agents/skills/review", sha256: "hash-b", isSymlink: false },
    },
    {
      id: "root:claude:skill:review-copy",
      kind: "skill",
      name: "review-copy",
      root: "claude",
      sourceKind: "root",
      path: "/h/.claude/skills/review-copy",
      identity: { realPath: "/h/.claude/skills/review-copy", sha256: "hash-a", isSymlink: false },
    },
    {
      id: "root:grok:hook:0",
      kind: "hook",
      name: "pretooluse:Bash:echo hi",
      root: "grok",
      sourceKind: "root",
      path: "/h/.grok/hooks/a.json",
      identity: { realPath: null, sha256: "hook-hash-1", isSymlink: false },
    },
    {
      id: "root:claude:hook:0",
      kind: "hook",
      name: "pretooluse:Bash:echo hi",
      root: "claude",
      sourceKind: "root",
      path: "/h/.claude/settings.json",
      identity: { realPath: null, sha256: "hook-hash-1", isSymlink: false },
    },
  ];
  const sel = selectHarnessDedupe("grok", "smart-omission", roots, []);
  assert.equal(sel.shadowed.length, 1);
  assert.equal(sel.shadowed[0].name, "review");
  assert.equal(sel.shadowed[0].sameContent, false);
  // Two active duplicates: different-name skill with identical content + 2x hook execution across grok and claude.
  assert.equal(sel.activeDuplicates.length, 2);
  assert.ok(sel.activeDuplicates.some((d) => d.kind === "skill" && d.name === "review-copy"));
  assert.ok(sel.activeDuplicates.some((d) => d.kind === "hook" && d.detail.includes("2x hook execution")));
});

test("apply omits .agents-duplicated skill from Codex, Antigravity, and Grok plugins while keeping it for Claude and passing activeCopies", (t) => {
  const { homes, engine } = makeScratch(t);
  const agentsTdd = path.join(homes.skillRoots.find((r) => r.id === "agents")!.path, "tdd");
  fs.mkdirSync(path.dirname(agentsTdd), { recursive: true });
  fs.cpSync(pstackTddFixture, agentsTdd, { recursive: true });

  const pack = engine.add(packFixture);
  engine.createProfile("Dev");
  engine.addToProfile("Dev", pack.id, "tdd");
  const report = engine.on("Dev");

  const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-dev");
  const claudeManifest = JSON.parse(fs.readFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), "utf8"));
  const codexManifest = JSON.parse(fs.readFileSync(path.join(pluginDir, ".codex-plugin", "plugin.json"), "utf8"));
  const agyManifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
  const grokPlugin = path.join(homes.grok, "plugins", "pd-dev");
  const grokManifest = JSON.parse(fs.readFileSync(path.join(grokPlugin, ".claude-plugin", "plugin.json"), "utf8"));

  // Claude does not read ~/.agents/skills, so Claude keeps tdd in claude-skills/.
  assert.ok(fs.existsSync(path.join(pluginDir, "claude-skills", "tdd", "SKILL.md")));
  assert.deepEqual(claudeManifest.skills, ["./skills/", "./claude-skills/"]);
  // Codex, Antigravity, and Grok already load tdd from ~/.agents/skills, so their manifests point only to empty ./skills/.
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "tdd")), false);
  assert.equal(fs.existsSync(path.join(pluginDir, "codex-skills", "tdd")), false);
  assert.equal(fs.existsSync(path.join(pluginDir, "antigravity-skills", "tdd")), false);
  assert.equal(fs.existsSync(path.join(pluginDir, "grok-skills", "tdd")), false);
  assert.equal(codexManifest.skills, "./skills/");
  assert.equal(agyManifest.skills, "./skills/");
  assert.equal(grokManifest.skills, "./skills/");
  // Grok's published copy omits other harnesses' scoped skill folders completely.
  assert.equal(fs.existsSync(path.join(grokPlugin, "claude-skills")), false);
  assert.match(report.effects.join("\n"), /omitted skill tdd for grok/i);

  // Security audit (activeCopies) accepts both marketplace and Grok projected copies cleanly.
  const active = activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck));
  assert.deepEqual(active, []);
});

test("apply keeps a same-name skill with different content and emits a name-collision warning instead of silently dropping it", (t) => {
  const { homes, engine } = makeScratch(t);
  const agentsTdd = path.join(homes.skillRoots.find((r) => r.id === "agents")!.path, "tdd");
  fs.mkdirSync(path.dirname(agentsTdd), { recursive: true });
  // matt/skills/tdd has the same name "tdd" as pstack/skills/tdd but different SKILL.md content.
  fs.cpSync(mattTddFixture, agentsTdd, { recursive: true });

  const pack = engine.add(packFixture);
  engine.createProfile("Dev");
  engine.addToProfile("Dev", pack.id, "tdd");
  const report = engine.on("Dev");

  const grokPlugin = path.join(homes.grok, "plugins", "pd-dev");
  assert.ok(fs.existsSync(path.join(grokPlugin, "skills", "tdd", "SKILL.md")));
  assert.match(report.effects.join("\n"), /different content/i);
  const check = engine.dedupe();
  assert.ok(check.warnings.some((w) => w.code === "name-collision" && w.harness === "grok"));
});

test("apply omits duplicate approved hooks and subagents per harness while preserving Codex explicit hooks file", (t) => {
  const { homes, engine } = makeScratch(t);
  const packDir = makePackWithParts(t, {
    skillName: "unique-skill",
    hookCmd: "echo guard-check",
    agentName: "helper",
  });
  // Place identical hook and agent in ~/.claude so Claude and Grok already load them.
  fs.writeFileSync(
    path.join(homes.claude, "settings.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo guard-check" }] }] } }, null, 2),
  );
  fs.mkdirSync(path.join(homes.claude, "agents"), { recursive: true });
  fs.writeFileSync(path.join(homes.claude, "agents", "helper.md"), "---\nname: helper\ndescription: helper agent\n---\nassist carefully\n");

  const pack = engine.add(packDir);
  engine.createProfile("Full");
  engine.addToProfile("Full", pack.id);
  const hookPart = engine.parts().find((p) => "hash" in p && p.kind === "hook");
  assert.ok(hookPart && "hash" in hookPart);
  engine.allowPart(hookPart.id, hookPart.hash);
  engine.on("Full");

  const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-full");
  const grokPlugin = path.join(homes.grok, "plugins", "pd-full");

  // Claude and Grok already have the hook in ~/.claude/settings.json, so hooks/hooks.json is omitted for both.
  assert.equal(fs.existsSync(path.join(pluginDir, "hooks", "hooks.json")), false);
  assert.equal(fs.existsSync(path.join(grokPlugin, "hooks", "hooks.json")), false);
  // Codex and Antigravity do NOT read ~/.claude/settings.json hooks, so both still receive the approved hook!
  assert.ok(fs.existsSync(path.join(pluginDir, "hooks", "codex-hooks.json")));
  assert.ok(fs.existsSync(path.join(pluginDir, "hooks.json")));

  // Claude and Grok already have ~/.claude/agents/helper.md, while Antigravity does not.
  assert.ok(fs.existsSync(path.join(pluginDir, "agents", "helper.md")), "Antigravity keeps agents/helper.md");
  const claudeManifest = JSON.parse(fs.readFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), "utf8"));
  assert.deepEqual(claudeManifest.agents, [], "Claude manifest omits duplicate agent");
  assert.equal(fs.existsSync(path.join(grokPlugin, "agents", "helper.md")), false, "Grok copy omits duplicate agent");
  const grokManifest = JSON.parse(fs.readFileSync(path.join(grokPlugin, ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal("agents" in grokManifest, false);

  const active = activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck));
  assert.deepEqual(active, []);
});

test("CLI packdeck dedupe --check and --fix surface unknowns, keep user files untouched, and repair Claude fallback leaks", (t) => {
  const { root, homes, engine } = makeScratch(t);
  // Add a broken symlink in ~/.agents/skills and an executable Pi extension to verify warnings keep clean: false.
  const agentsRoot = homes.skillRoots.find((r) => r.id === "agents")!.path;
  fs.mkdirSync(agentsRoot, { recursive: true });
  fs.symlinkSync(path.join(root, "does-not-exist"), path.join(agentsRoot, "broken-skill"));
  fs.mkdirSync(path.join(homes.pi!, "extensions"), { recursive: true });
  fs.writeFileSync(path.join(homes.pi!, "extensions", "custom.ts"), "export default () => {};\n");
  // Also place a manual user skill in ~/.agents/skills to confirm --fix never deletes it.
  const manual = path.join(agentsRoot, "tdd");
  fs.cpSync(pstackTddFixture, manual, { recursive: true });
  // Simulate a Claude-enabled pd-* plugin that is NOT explicitly disabled in Grok yet.
  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "pd-leaked@packdeck": true } }, null, 2));

  const env = { ...process.env, HOME: root, USERPROFILE: root, PACKDECK_HOME: homes.packdeck, PACKDECK_CLAUDE_HOME: homes.claude, PACKDECK_CODEX_HOME: homes.codex, PACKDECK_GEMINI_HOME: homes.gemini, PACKDECK_GROK_HOME: homes.grok, PACKDECK_PI_HOME: homes.pi };
  const checkRes = spawnSync(process.execPath, [cliBin, "dedupe", "--check", "--json"], { env, encoding: "utf8" });
  assert.equal(checkRes.status, 1, "check exits 1 when Claude fallback leak is active");
  const checkJson = JSON.parse(checkRes.stdout);
  assert.equal(checkJson.clean, false);
  assert.equal(checkJson.zeroActiveDuplicates, false);
  assert.ok(checkJson.warnings.some((w: DedupeWarning) => w.code === "broken-symlink"));
  assert.ok(checkJson.warnings.some((w: DedupeWarning) => w.code === "executable-extension"));
  assert.ok(checkJson.grokFallbacks.some((f: { slug: string; leaked: boolean }) => f.slug === "pd-leaked" && f.leaked));

  const fixRes = spawnSync(process.execPath, [cliBin, "dedupe", "--fix", "--json"], { env, encoding: "utf8" });
  assert.equal(fixRes.status, 0);
  const fixJson = JSON.parse(fixRes.stdout);
  assert.equal(fixJson.zeroActiveDuplicates, true, "fallback leak fixed");
  // Warnings remain (broken symlink + executable Pi extension), so clean stays false.
  assert.equal(fixJson.clean, false, "incomplete coverage warnings must never report clean: true");
  assert.ok(fs.existsSync(path.join(manual, "SKILL.md")), "manual user folder untouched");
  const grokConfigPath = path.join(homes.grok, "config.toml");
  assert.match(fs.readFileSync(grokConfigPath, "utf8"), /disabled = \["pd-leaked"\]/);

  engine.restore();
  assert.equal(fs.existsSync(grokConfigPath), false, "restore removes Grok config.toml created solely by --fix");
});

test("verifyGrokInspect parses clean, duplicate, and missing-binary responses deterministically via stand-in", (t) => {
  const { root, homes } = makeScratch(t);
  const pluginHooks = path.join(homes.grok, "plugins", "pd-demo", "hooks", "hooks.json");
  fs.mkdirSync(path.dirname(pluginHooks), { recursive: true });
  fs.writeFileSync(pluginHooks, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] }] } }));

  const fakeBin = path.join(root, process.platform === "win32" ? "fake-grok.cmd" : "fake-grok.sh");
  const writeStandIn = (payload: unknown) => {
    const jsonPath = path.join(root, "inspect-out.json");
    fs.writeFileSync(jsonPath, JSON.stringify(payload));
    if (process.platform === "win32") {
      fs.writeFileSync(fakeBin, `@echo off\r\ntype "${jsonPath}"\r\n`);
    } else {
      fs.writeFileSync(fakeBin, `#!/bin/sh\ncat "${jsonPath}"\n`, { mode: 0o755 });
    }
  };

  writeStandIn({
    grokVersion: "2.0.15",
    skills: [{ name: "tdd", source: { type: "user", path: "/h/.agents/skills/tdd/SKILL.md" } }],
    hooks: [{ event: "pre_tool_use", matcher: "Bash", hookType: "command", target: "echo hi", source: { type: "user", path: "/h/.claude" } }],
    agents: [{ name: "helper", source: { type: "user", path: "/h/.claude/agents/helper.md" } }],
    plugins: [{ name: "pd-demo", enabled: true, path: path.join(homes.grok, "plugins", "pd-demo") }],
  });
  const clean = verifyGrokInspect(homes, { grokBin: fakeBin });
  assert.equal(clean.available, true);
  assert.equal(clean.clean, true);

  writeStandIn({
    grokVersion: "2.0.15",
    skills: [
      { name: "tdd", collidesWith: "tdd", source: { type: "user", path: "/h/.agents/skills/tdd/SKILL.md" } },
      { name: "tdd", collidesWith: "tdd", source: { type: "plugin", plugin_name: "pd-demo", path: "/h/.grok/plugins/pd-demo/skills/tdd/SKILL.md" } },
    ],
    hooks: [
      { event: "pre_tool_use", matcher: "Bash", hookType: "command", target: "echo hi", source: { type: "user", path: "/h/.claude" } },
      { event: "(plugin)", matcher: null, hookType: "file", target: pluginHooks, source: { type: "plugin", plugin_name: "pd-demo" } },
    ],
    agents: [
      { name: "helper", source: { type: "user", path: "/h/.claude/agents/helper.md" } },
      { name: "pd-demo:helper", source: { type: "plugin", plugin_name: "pd-demo" } },
    ],
    plugins: [
      { name: "pd-leaked", enabled: true, path: path.join(homes.claude, "plugins", "cache", "packdeck", "pd-leaked", "0.0.0") },
    ],
  });
  const dirty = verifyGrokInspect(homes, { grokBin: fakeBin });
  assert.equal(dirty.available, true);
  assert.equal(dirty.clean, false);
  assert.equal(dirty.duplicateSkills.length, 1);
  assert.equal(dirty.duplicateHooks.length, 1);
  assert.equal(dirty.duplicateAgents.length, 1);
  assert.deepEqual(dirty.leakedClaudePlugins, ["pd-leaked"]);

  const missing = verifyGrokInspect(homes, { grokBin: path.join(root, "nonexistent-grok-binary") });
  assert.equal(missing.available, false);
  assert.equal(missing.clean, false);
});

test("unreadable unrelated harness settings warn without blocking apply or deduplication", (t) => {
  const { homes, engine } = makeScratch(t);
  const agentsTdd = path.join(homes.skillRoots.find((r) => r.id === "agents")!.path, "tdd");
  fs.mkdirSync(path.dirname(agentsTdd), { recursive: true });
  fs.cpSync(pstackTddFixture, agentsTdd, { recursive: true });
  // Make Pi's settings.json a directory so buildInstalledInventory throws EISDIR.
  fs.mkdirSync(path.join(homes.pi!, "settings.json"), { recursive: true });

  const pack = engine.add(packFixture);
  engine.createProfile("Dev");
  engine.addToProfile("Dev", pack.id, "tdd");
  engine.on("Dev");

  const grokPlugin = path.join(homes.grok, "plugins", "pd-dev");
  assert.equal(fs.existsSync(path.join(grokPlugin, "skills", "tdd")), false);
  const check = engine.dedupe();
  assert.ok(check.warnings.some((w) => w.code === "unreadable-path"));
  assert.equal(check.zeroActiveDuplicates, true);
});
