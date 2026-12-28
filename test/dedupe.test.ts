import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { activeCopies } from "../src/apply.ts";
import { loadApprovals } from "../src/approvals.ts";
import {
  canonicalHookIdentity,
  canonicalSkillIdentity,
  comparableHookIdentity,
  harnessReads,
  normalizeHookEvent,
  readGrokCompatState,
  sameContent,
  selectHarnessDedupe,
  verifyGrokInspect,
  writtenHookIdentity,
  type DedupeItem,
  type DedupeWarning,
} from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { installStandIns } from "./agent-env.ts";
import { writeExecutableStandIn } from "./executable-stand-in.ts";
import { plainFolder } from "./scratch-folder.ts";

// Intent (shared-root deduplication requirement):
// Prevent harnesses that read .agents or inherited roots from double-loading skills, hooks, or agents;
// classify shadowed overrides vs active duplicates; warn on broken links and executable extensions
// without blocking Apply or silently modifying user-owned folders.

installStandIns("echo", "sh");

const packFixture = fileURLToPath(new URL("fixtures/pstack", import.meta.url));
const pstackTddFixture = fileURLToPath(new URL("fixtures/pstack/skills/tdd/", import.meta.url));
const mattTddFixture = fileURLToPath(new URL("fixtures/matt/skills/tdd/", import.meta.url));
const cliBin = fileURLToPath(new URL("../src/bin.js", import.meta.url));

function makeScratch(t: TestContext, prefix = "packdeck-dedupe-") {
  const root = plainFolder(prefix);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.grok, { recursive: true });
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.mkdirSync(homes.gemini, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  return { root, homes, engine };
}

// Clear inherited PACKDECK_*_HOME / PACKDECK_*_SKILLS overrides (such as the platform sandbox's)
// so spawned CLI checks read this test's own defaultHomes(root) fixture rather than outer directories.
function cliEnv(root: string, homes: ReturnType<typeof defaultHomes>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:PACKDECK_(?:HOME|REGISTER_CLI|.*_(?:HOME|SKILLS))|CLAUDE_CONFIG_DIR|CODEX_HOME|GROK_HOME|PI_CODING_AGENT_DIR|HOME|USERPROFILE)$/i.test(key)) {
      delete env[key];
    }
  }
  env.HOME = root;
  env.USERPROFILE = root;
  env.PACKDECK_HOME = homes.packdeck;
  env.PACKDECK_ACCOUNTS_HOME = path.join(root, "accounts");
  env.PACKDECK_CLAUDE_HOME = homes.claude;
  env.PACKDECK_CODEX_HOME = homes.codex;
  env.PACKDECK_GEMINI_HOME = homes.gemini;
  env.PACKDECK_GROK_HOME = homes.grok;
  env.PACKDECK_PI_HOME = homes.pi;
  env.PACKDECK_REGISTER_CLI = "0";
  for (const skillRoot of homes.skillRoots) {
    env[`PACKDECK_${skillRoot.id.toUpperCase().replace(/-/g, "_")}_SKILLS`] = skillRoot.path;
  }
  return env;
}

function makePackWithParts(t: TestContext, opts: { skillName?: string; hookCmd?: string; agentName?: string; agentBody?: string }) {
  const dir = plainFolder("packdeck-dedupe-pack-");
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
  const root = plainFolder("packdeck-canon-");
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
  fs.symlinkSync(path.join(root, "missing-target"), broken, "junction");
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

// README: a program's name and path count as one hook. Windows can resolve different spellings to the same file,
// but a distinct executable or a different argument must never lose its hook. The disk, not the platform name,
// decides which spellings actually reach this file.
test("bounded check: letter case in a program name can match on Windows only for the same file, never in arguments (48 spellings, 3 ways to start the program, 3 systems)", (t) => {
  const system = Object.getOwnPropertyDescriptor(process, "platform")!;
  t.after(() => Object.defineProperty(process, "platform", system));
  // The settings start a copy of the pack's script, so only its bytes and the program that starts it can pair the two.
  const { root } = makeScratch(t), scripts = { pack: path.join(root, "pack.mjs"), settings: path.join(root, "own.mjs") };
  for (const file of Object.values(scripts)) fs.writeFileSync(file, "process.exit(0);\n");
  const bin = path.join(root, "Node Tools");
  const program = writeExecutableStandIn(bin, process.platform === "win32" ? "Node" : "Node.EXE");
  const other = path.join(bin, "node.EXE");
  if (!fs.existsSync(other)) fs.copyFileSync(program, other);
  const file = fs.statSync(program, { bigint: true });
  const spellings = ["No", "d", "e", ".E", "XE"].reduce((names, piece) =>
    names.flatMap((start) => [...new Set([piece, piece.toUpperCase(), piece.toLowerCase()])].map((way) => start + way)), [""]);
  const starts: Record<string, (program: string, argument: string, script: string) => { target: string; argv: string[] | null }> = {
    "a command line": (program, argument) => ({ target: `'${program}' ${argument}`, argv: null }),
    "a command with a list of arguments": (program, argument) => ({ target: program, argv: [program, argument] }),
    "a script it runs": (program, argument, script) => ({ target: `'${program}' '${script}' ${argument}`, argv: null }),
  };
  let checked = 0;
  for (const platform of ["win32", "darwin", "linux"]) {
    Object.defineProperty(process, "platform", { ...system, value: platform });
    for (const [way, start] of Object.entries(starts)) {
      const compared = (side: keyof typeof scripts, program: string, argument = "--strict") => writtenHookIdentity(
        { event: "PreToolUse", matcher: "Bash", hookType: "command", ...start(program, argument, scripts[side]) },
        null,
        side === "pack" ? { within: root } : undefined,
      );
      const pack = compared("pack", program);
      for (const name of spellings) {
        const spelled = path.join(bin, name);
        const found = fs.statSync(spelled, { bigint: true, throwIfNoEntry: false });
        const same = platform === "win32" ? found?.dev === file.dev && found.ino === file.ino : spelled === program;
        assert.equal(sameContent(pack, compared("settings", spelled)), same, `${platform}, ${way}: ${spelled}`);
        assert.equal(sameContent(pack, compared("settings", spelled, "--Strict")), false, `${platform}, ${way}, another argument: ${spelled}`);
        checked++;
      }
    }
  }
  assert.equal(checked, 48 * 3 * 3);
});

// Packdeck writes a program path it found with forward slashes on Windows, and a person may spell the same path with
// backslashes; Windows reads either separator, so a duplicate hook is recognized whichever spelling each side uses.
// Spaces inside quotes and the bounds between words still tell hooks apart, a line holding shell syntax such as a glob,
// a home folder, a variable or a backslash a POSIX shell reads as an escape is compared as written, and installed hook
// ids keep the spelling as written, since saved tags and CLI references name them.
// Bounded check: every mix of the two separators in each path below, single-quoted, and double-quoted where a shell
// reads it as written.
test("comparableHookIdentity on Windows gives one hook for every separator spelling a shell reads as written", { skip: process.platform !== "win32" && "only Windows reads a program path with either separator" }, () => {
  const programs = ["C:\\Program Files\\nodejs\\node.exe", "\\\\server\\share\\tools\\guard.exe", "D:\\hooks\\bin\\check.exe"];
  const spellings = (program: string): string[] => {
    const pieces = program.split("\\");
    return Array.from({ length: 2 ** (pieces.length - 1) }, (_, mask) =>
      pieces.reduce((spelled, piece, at) => (at === 0 ? piece : spelled + ((mask >> (at - 1)) & 1 ? "/" : "\\") + piece), ""));
  };
  const compared = (word: string) => comparableHookIdentity("PreToolUse", "Bash", "command", `${word} --strict`).sha256;
  const identities = programs.map((program) => {
    const seen = new Set<string>();
    for (const spelled of spellings(program)) {
      seen.add(compared(`'${spelled}'`));
      // Inside double quotes a shell keeps a backslash before a letter but reads two in a row as one.
      if (!spelled.includes("\\\\")) seen.add(compared(`"${spelled}"`));
    }
    assert.equal(seen.size, 1, `${program} has more than one identity`);
    return [...seen][0];
  });
  assert.equal(new Set(identities).size, programs.length, "different programs share an identity");
  // A shell reads D:hooksbincheck.exe and \server\share\tools\guard.exe from these.
  for (const [program, written] of [[programs[2], programs[2]], [programs[1], `"${programs[1]}"`]]) {
    assert.notEqual(compared(written), compared(`'${program}'`), `${written} names another program`);
  }
  const line = (written: string) => comparableHookIdentity("PreToolUse", "Bash", "command", written).sha256;
  assert.notEqual(line("'C:\\Tools\\QA  Tools\\guard.exe'"), line("'C:/Tools/QA Tools/guard.exe'"), "a space inside a quoted path was dropped");
  assert.notEqual(line("'D:/hooks/bin/check.exe' 'a b' c"), line("'D:/hooks/bin/check.exe' a 'b c'"), "words were joined across their bounds");
  // A shell passes report\u00A0summary as one argument, splitting words only at spaces and tabs.
  assert.notEqual(line("'D:\\hooks\\bin\\check.exe' report\u00A0summary"), line("D:/hooks/bin/check.exe report summary"), "a no-break space split an argument");
  assert.equal(line("'D:\\hooks\\bin\\check.exe'   --strict"), line("'D:/hooks/bin/check.exe' --strict"), "more spaces between words made another hook");
  // A shell passes ab to the first and a\b to the second.
  assert.notEqual(line("'D:\\hooks\\bin\\check.exe' a\\b"), line("D:/hooks/bin/check.exe 'a\\b'"), "an escaped argument was read as written");
  // A shell expands each argument on the left and passes the single-quoted one on the right as written.
  for (const [expanded, literal] of [["*.json", "'*.json'"], ["~/logs", "'~/logs'"], ["$CLAUDE_PLUGIN_ROOT", "'$CLAUDE_PLUGIN_ROOT'"], ['"$CLAUDE_PLUGIN_ROOT"', "'$CLAUDE_PLUGIN_ROOT'"], ['"`hostname`"', "'`hostname`'"]]) {
    assert.notEqual(line(`'D:\\hooks\\bin\\check.exe' ${expanded}`), line(`D:/hooks/bin/check.exe ${literal}`), `${expanded} was read as written`);
  }
  const id = (word: string) => canonicalHookIdentity("PreToolUse", "Bash", "command", `${word} --strict`).sha256;
  assert.notEqual(id(`'${programs[2]}'`), id(`'${programs[2].replaceAll("\\", "/")}'`), "an installed hook id changed with its spelling");
});

test("harnessReads models exact per-harness reader precedence for all Infinitary harnesses and the Grok Build desktop app", () => {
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
  assert.deepEqual(harnessReads("cursor", "smart-omission").skills, ["cursor", "claude", "codex", "grok", "agents", "cursor-system"]);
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

  // A lower-precedence symlink whose name is already shadowed in a higher root must classify as shadowed, not active-duplicate.
  const shadowedAliasRoots: DedupeItem[] = [
    {
      id: "root:grok:skill:alpha",
      kind: "skill",
      name: "alpha",
      root: "grok",
      sourceKind: "root",
      path: "/h/.grok/skills/alpha",
      identity: { realPath: "/real/alpha", sha256: "hash-a", isSymlink: false },
    },
    {
      id: "root:grok:skill:beta",
      kind: "skill",
      name: "beta",
      root: "grok",
      sourceKind: "root",
      path: "/h/.grok/skills/beta",
      identity: { realPath: "/real/beta", sha256: "hash-b", isSymlink: false },
    },
    {
      id: "root:agents:skill:alpha-link-to-beta",
      kind: "skill",
      name: "alpha",
      root: "agents",
      sourceKind: "root",
      path: "/h/.agents/skills/alpha",
      identity: { realPath: "/real/beta", sha256: "hash-b", isSymlink: true, symlinkTarget: "/real/beta" },
    },
  ];
  const aliasSel = selectHarnessDedupe("grok", "smart-omission", shadowedAliasRoots, []);
  assert.equal(aliasSel.activeDuplicates.length, 0);
  assert.equal(aliasSel.shadowed.length, 1);
  assert.equal(aliasSel.symlinkAliases.length, 1);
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
  fs.symlinkSync(path.join(root, "does-not-exist"), path.join(agentsRoot, "broken-skill"), "junction");
  fs.mkdirSync(path.join(homes.pi!, "extensions"), { recursive: true });
  fs.writeFileSync(path.join(homes.pi!, "extensions", "custom.ts"), "export default () => {};\n");
  // Also place a manual user skill in ~/.agents/skills to confirm --fix never deletes it.
  const manual = path.join(agentsRoot, "tdd");
  fs.cpSync(pstackTddFixture, manual, { recursive: true });
  // Simulate a Claude-enabled pd-* plugin that is NOT explicitly disabled in Grok yet.
  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "pd-leaked@packdeck": true } }, null, 2));

  const env = cliEnv(root, homes);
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

  // Grok 2.0.15 still marks collidesWith against disabled compat entries when disable-compat is active;
  // a single active plugin skill beside a disabled compat skill is not an active duplicate.
  writeStandIn({
    grokVersion: "2.0.15",
    skills: [
      { name: "tdd", disabled: true, compatibilityStatus: "disabled", collidesWith: "tdd", source: { type: "user", path: "/h/.claude/skills/tdd/SKILL.md" } },
      { name: "tdd", collidesWith: "tdd", source: { type: "plugin", plugin_name: "pd-demo", path: "/h/.grok/plugins/pd-demo/grok-skills/tdd/SKILL.md" } },
    ],
    hooks: [],
    agents: [],
    plugins: [{ name: "pd-demo", enabled: true, path: path.join(homes.grok, "plugins", "pd-demo") }],
  });
  const compatDisabledClean = verifyGrokInspect(homes, { grokBin: fakeBin });
  assert.equal(compatDisabledClean.available, true);
  assert.equal(compatDisabledClean.clean, true);
  assert.deepEqual(compatDisabledClean.duplicateSkills, []);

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
  const { root, homes, engine } = makeScratch(t);
  const agentsTdd = path.join(homes.skillRoots.find((r) => r.id === "agents")!.path, "tdd");
  fs.mkdirSync(path.dirname(agentsTdd), { recursive: true });
  fs.cpSync(pstackTddFixture, agentsTdd, { recursive: true });
  // Make Pi's settings.json a directory so buildInstalledInventory throws EISDIR.
  fs.mkdirSync(path.join(homes.pi!, "settings.json"), { recursive: true });

  const pack = engine.add(packFixture);
  engine.createProfile("Dev");
  engine.addToProfile("Dev", pack.id, "tdd");
  const report = engine.on("Dev");

  const grokPlugin = path.join(homes.grok, "plugins", "pd-dev");
  assert.equal(fs.existsSync(path.join(grokPlugin, "skills", "tdd")), false);
  assert.ok(report.effects.some((line) => /Dedupe warning:/i.test(line)), "unreadable-path warning must surface in apply notices");
  const check = engine.dedupe();
  assert.ok(check.warnings.some((w) => w.code === "unreadable-path"));
  assert.equal(check.zeroActiveDuplicates, true);

  // Also verify readGrokCompatState surfaces broken-symlink warnings for Grok config.toml without duplicating them in dedupe --check.
  const brokenHomes = defaultHomes(path.join(root, "broken-grok"));
  fs.mkdirSync(brokenHomes.grok, { recursive: true });
  const brokenConfig = path.join(brokenHomes.grok, "config.toml");
  fs.symlinkSync(path.join(root, "missing-grok.toml"), brokenConfig, "junction");
  const directWarnings: DedupeWarning[] = [];
  readGrokCompatState(brokenConfig, directWarnings);
  assert.equal(directWarnings.length, 1);
  assert.equal(directWarnings[0]?.code, "broken-symlink");
  assert.equal(directWarnings[0]?.path, brokenConfig);
  const brokenEngine = openEngine({ home: brokenHomes.packdeck, homes: brokenHomes, allowRoots: [root], registerWithCli: false });
  const brokenCheck = brokenEngine.dedupe();
  const configWarnings = brokenCheck.warnings.filter((w) => w.path === brokenConfig);
  assert.equal(configWarnings.length, 1, "runDedupeCheck must not duplicate broken Grok config.toml warnings");
  assert.equal(configWarnings[0]?.code, "broken-symlink");
});

test("dedupe --check detects stale published plugin duplicates introduced after apply and --fix repairs them", (t) => {
  const { root, homes, engine } = makeScratch(t);
  const pack = engine.add(packFixture);
  engine.createProfile("Dev");
  engine.addToProfile("Dev", pack.id, "tdd");
  engine.on("Dev");

  // Copy an identical skill into ~/.agents/skills AFTER apply, leaving published plugins stale.
  const agentsTdd = path.join(homes.skillRoots.find((r) => r.id === "agents")!.path, "tdd");
  fs.mkdirSync(path.dirname(agentsTdd), { recursive: true });
  fs.cpSync(pstackTddFixture, agentsTdd, { recursive: true });

  const env = cliEnv(root, homes);
  const checkRes = spawnSync(process.execPath, [cliBin, "dedupe", "--check", "--json"], { env, encoding: "utf8" });
  assert.equal(checkRes.status, 1, "check must exit 1 when published plugins hold stale duplicates");
  const checkJson = JSON.parse(checkRes.stdout);
  assert.equal(checkJson.zeroActiveDuplicates, false);
  assert.ok(checkJson.activeDuplicates.some((d: { harness: string; name: string }) => d.harness === "grok" && d.name === "tdd"));
  assert.ok(checkJson.activeDuplicates.some((d: { harness: string; name: string }) => d.harness === "codex" && d.name === "tdd"));

  const fixRes = spawnSync(process.execPath, [cliBin, "dedupe", "--fix", "--json"], { env, encoding: "utf8" });
  assert.equal(fixRes.status, 0);
  const fixJson = JSON.parse(fixRes.stdout);
  assert.equal(fixJson.zeroActiveDuplicates, true);
  assert.equal(fixJson.clean, true);
});

test("interpreter-launched pack hooks deduplicate by script bytes across apply and verifyGrokInspect", (t) => {
  const { root, homes, engine } = makeScratch(t);
  const scriptBody = "#!/bin/sh\necho guard-script-ok\n";
  const packDir = plainFolder("packdeck-interp-pack-");
  t.after(() => fs.rmSync(packDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(packDir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "skills", "unique-skill"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "interp-pack", version: "1.0.0", skills: "./skills/" }));
  fs.writeFileSync(path.join(packDir, "skills", "unique-skill", "SKILL.md"), "---\nname: unique-skill\ndescription: demo\n---\nbody\n");
  fs.writeFileSync(path.join(packDir, "hooks", "guard.sh"), scriptBody, { mode: 0o755 });
  fs.writeFileSync(
    path.join(packDir, "hooks", "hooks.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "sh ${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh --strict" }] }] } }),
  );

  // Place an identical script under a different path in ~/.claude/settings.json.
  const userScript = path.join(homes.claude, "my-guard.sh");
  fs.writeFileSync(userScript, scriptBody, { mode: 0o755 });
  fs.writeFileSync(
    path.join(homes.claude, "settings.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `sh ${userScript} --strict` }] }] } }),
  );

  const pack = engine.add(packDir);
  engine.createProfile("Scripted");
  engine.addToProfile("Scripted", pack.id);
  const hookPart = engine.parts().find((p) => "hash" in p && p.kind === "hook");
  assert.ok(hookPart && "hash" in hookPart);
  engine.allowPart(hookPart.id, hookPart.hash);
  engine.on("Scripted");

  const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-scripted");
  const grokPlugin = path.join(homes.grok, "plugins", "pd-scripted");
  assert.equal(fs.existsSync(path.join(pluginDir, "hooks", "hooks.json")), false, "Claude omits interpreter hook");
  assert.equal(fs.existsSync(path.join(grokPlugin, "hooks", "hooks.json")), false, "Grok omits interpreter hook");
  assert.ok(fs.existsSync(path.join(pluginDir, "hooks", "codex-hooks.json")), "Codex keeps interpreter hook");

  // Also verify verifyGrokInspect detects duplicate script-byte hooks even from different paths.
  const pluginHookCopy = path.join(root, "fake-plugin", "hooks", "hooks.json");
  fs.mkdirSync(path.dirname(pluginHookCopy), { recursive: true });
  fs.writeFileSync(path.join(root, "fake-plugin", "hooks", "guard.sh"), scriptBody, { mode: 0o755 });
  fs.writeFileSync(pluginHookCopy, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "sh ${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh --strict" }] }] } }));
  const fakeBin = path.join(root, process.platform === "win32" ? "fake-grok-script.cmd" : "fake-grok-script.sh");
  const jsonPath = path.join(root, "inspect-script.json");
  fs.writeFileSync(jsonPath, JSON.stringify({
    grokVersion: "2.0.15",
    hooks: [
      { event: "pre_tool_use", matcher: "Bash", hookType: "command", target: `sh ${userScript} --strict`, source: { type: "user", path: homes.claude } },
      { event: "(plugin)", matcher: null, hookType: "file", target: pluginHookCopy, source: { type: "plugin", plugin_name: "pd-scripted" } },
    ],
    plugins: [{ name: "pd-scripted", enabled: true, path: path.join(root, "fake-plugin") }],
  }));
  if (process.platform === "win32") fs.writeFileSync(fakeBin, `@echo off\r\ntype "${jsonPath}"\r\n`);
  else fs.writeFileSync(fakeBin, `#!/bin/sh\ncat "${jsonPath}"\n`, { mode: 0o755 });
  const inspected = verifyGrokInspect(homes, { grokBin: fakeBin });
  assert.equal(inspected.available, true);
  assert.equal(inspected.clean, false);
  assert.equal(inspected.duplicateHooks.length, 1);

  // Stale published Codex script hook using "$PLUGIN_ROOT" must be detected when an identical hook is added to ~/.codex/hooks.json.
  const codexScript = path.join(homes.codex, "codex-guard.sh");
  fs.writeFileSync(codexScript, scriptBody, { mode: 0o755 });
  fs.writeFileSync(
    path.join(homes.codex, "hooks.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `sh ${codexScript} --strict` }] }] } }),
  );
  const staleCodexCheck = engine.dedupe();
  assert.equal(staleCodexCheck.zeroActiveDuplicates, false);
  assert.ok(staleCodexCheck.activeDuplicates.some((d) => d.harness === "codex" && d.kind === "hook"));
  const fixedCodex = engine.dedupe({ fix: true });
  assert.equal(fixedCodex.zeroActiveDuplicates, true);
});

test("Antigravity-only agent omission updates plugin.json, broken hook/agent links warn, and restore keeps deduplicated layout", (t) => {
  const { root, homes, engine } = makeScratch(t);
  const packDir = makePackWithParts(t, { skillName: "unique-skill", agentName: "helper" });
  fs.mkdirSync(path.join(homes.gemini, "agents"), { recursive: true });
  fs.writeFileSync(path.join(homes.gemini, "agents", "helper.md"), "---\nname: helper\ndescription: helper agent\n---\nassist carefully\n");
  // Place a broken symlink for ~/.codex/hooks.json and a nested agent.md broken symlink.
  fs.symlinkSync(path.join(root, "no-such-hooks.json"), path.join(homes.codex, "hooks.json"), "junction");
  fs.mkdirSync(path.join(homes.claude, "agents", "broken-nested"), { recursive: true });
  fs.symlinkSync(path.join(root, "no-such-agent.md"), path.join(homes.claude, "agents", "broken-nested", "agent.md"), "junction");

  const pack = engine.add(packDir);
  engine.createProfile("AgyAgent");
  engine.addToProfile("AgyAgent", pack.id);
  engine.on("AgyAgent");

  const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-agyagent");
  const agyManifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
  const claudeManifest = JSON.parse(fs.readFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), "utf8"));
  assert.deepEqual(agyManifest.agents, [], "Antigravity manifest omits duplicate agent");
  assert.equal("agents" in claudeManifest, false, "Claude keeps default agents/");

  const check = engine.dedupe();
  assert.ok(check.warnings.some((w) => w.code === "broken-symlink" && w.path?.endsWith("hooks.json")));
  assert.ok(check.warnings.some((w) => w.code === "broken-symlink" && w.path?.endsWith("agent.md")));

  // Restore preserves deduplicated generated plugin cleanly without false notices.
  const restoreEffects = engine.restore();
  assert.equal(restoreEffects.some((line) => /did not finish rewriting/i.test(line)), false);
  assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), []);
});

test("allowPart and denyPart on another pack preserve deduplicated profile plugins and activeCopies parity", (t) => {
  const { homes, engine } = makeScratch(t);
  const agentsTdd = path.join(homes.skillRoots.find((r) => r.id === "agents")!.path, "tdd");
  fs.mkdirSync(path.dirname(agentsTdd), { recursive: true });
  fs.cpSync(pstackTddFixture, agentsTdd, { recursive: true });

  const pstack = engine.add(packFixture);
  engine.createProfile("Dev");
  engine.addToProfile("Dev", pstack.id, "tdd");
  engine.on("Dev");

  // Add an inactive pack with a hook and toggle its approval so reapply() calls writeProfilePlugins directly.
  const hookPackDir = makePackWithParts(t, { skillName: "other-skill", hookCmd: "echo other-hook" });
  const hookPack = engine.add(hookPackDir);
  engine.createProfile("Unused");
  engine.addToProfile("Unused", hookPack.id);
  const hookPart = engine.parts().find((p) => "hash" in p && p.kind === "hook" && p.packId === hookPack.id);
  assert.ok(hookPart && "hash" in hookPart);
  engine.allowPart(hookPart.id, hookPart.hash);

  const pluginDir = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-dev");
  assert.ok(fs.existsSync(path.join(pluginDir, "claude-skills", "tdd", "SKILL.md")));
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "tdd")), false);
  assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), []);

  engine.denyPart(hookPart.id, hookPart.hash);
  assert.ok(fs.existsSync(path.join(pluginDir, "claude-skills", "tdd", "SKILL.md")));
  assert.equal(fs.existsSync(path.join(pluginDir, "skills", "tdd")), false);
  assert.deepEqual(activeCopies(homes.packdeck, homes, loadApprovals(homes.packdeck)), []);
});
