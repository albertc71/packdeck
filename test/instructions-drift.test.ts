import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import {
  compareInstructionPair,
  MAX_INSTRUCTION_BYTES,
  scanInstructionsAndRules,
  splitRuleFrontmatter,
} from "../src/instructions-drift.ts";
import { defaultHomes } from "../src/paths.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { canLinkFiles } from "./link-swap.ts";

const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));

function makeTemp(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-instructions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeText(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

test("splitRuleFrontmatter parses description, alwaysApply, paths, and globs", () => {
  const input = [
    "---",
    'description: "Security rules"',
    "alwaysApply: true",
    "paths:",
    "  - src/**/*.ts",
    "  - desktop/**/*.tsx",
    'globs: ["*.ts", "*.tsx"]',
    "---",
    "Never log secrets.",
    "",
  ].join("\n");
  const parsed = splitRuleFrontmatter(input);
  assert.deepEqual(parsed.frontmatter, {
    description: "Security rules",
    alwaysApply: true,
    paths: ["src/**/*.ts", "desktop/**/*.tsx"],
    globs: ["*.ts", "*.tsx"],
  });
  assert.equal(parsed.body, "Never log secrets.\n");
});

test("scanInstructionsAndRules reports tool mapping, UTF-8 byte/token weights, and drift statuses", (t) => {
  const root = makeTemp(t);
  const homes = defaultHomes(root);

  const claudeText = "# Shared\nKeep tests deterministic.\nUse café UTF-8.\n";
  const codexDrifted = "# Shared\nKeep tests deterministic.\nUse tea instead.\n";
  const grokCrlf = claudeText.replaceAll("\n", "\r\n");

  const fileLinks = canLinkFiles(t, root);
  const claudeFile = path.join(homes.claude, "CLAUDE.md");
  writeText(claudeFile, claudeText);
  writeText(path.join(homes.codex, "AGENTS.md"), codexDrifted);
  writeText(path.join(homes.grok, "AGENTS.md"), grokCrlf);
  if (fileLinks) {
    fs.mkdirSync(path.join(root, ".gemini"), { recursive: true });
    fs.symlinkSync(claudeFile, path.join(root, ".gemini", "GEMINI.md"));
  } else {
    // Standard Windows accounts cannot create file symlinks; an NTFS junction lets
    // ~/.agents/AGENTS.md and ~/.codex/AGENTS.md resolve to the same canonical file.
    t.diagnostic("using an NTFS junction (~/.agents -> ~/.codex) to verify shared-symlink detection on this account");
    fs.symlinkSync(homes.codex, homes.agents!, "junction");
  }
  // Copilot instructions identical copy
  writeText(path.join(homes.copilot!, "copilot-instructions.md"), claudeText);

  // Modular rules sharing stem "security" with frontmatter-only difference
  writeText(
    path.join(homes.claude, "rules", "security.md"),
    "---\ndescription: Claude security\npaths: [\"src/**\"]\n---\nAlways check boundaries.\n",
  );
  writeText(
    path.join(homes.cursor!, "rules", "security.mdc"),
    "---\ndescription: Grok security\nalwaysApply: true\n---\nAlways check boundaries.\n",
  );

  const report = scanInstructionsAndRules(homes);
  assert.equal(report.readOnly, true);
  assert.equal(report.tokenMethod, "bytes-div-4-heuristic");

  const claudeRec = report.files.find((f) => f.id === "global:claude:CLAUDE.md");
  assert.ok(claudeRec);
  assert.equal(claudeRec.bytes, 52);
  assert.equal(claudeRec.estimatedTokens, 13);
  assert.deepEqual(claudeRec.loadedBy.map((t) => t.id), ["claude"]);

  const cursorRule = report.files.find((f) => f.id === "rule:cursor:security.mdc");
  assert.ok(cursorRule);
  assert.equal(cursorRule.loadedBy[0]?.id, "grok");
  assert.equal(cursorRule.loadedBy[0]?.label, "Grok Build");
  assert.match(cursorRule.loadedBy[0]?.note ?? "", /renamed to Grok Build/i);
  assert.equal(cursorRule.frontmatter?.alwaysApply, true);

  const driftDrifted = report.drifts.find((d) => d.id === "global:claude:CLAUDE.md::global:codex:AGENTS.md");
  assert.ok(driftDrifted);
  assert.equal(driftDrifted.status, "drifted");
  assert.equal(driftDrifted.removedLines, 1);
  assert.equal(driftDrifted.addedLines, 1);

  const driftEol = report.drifts.find((d) => d.id === "global:claude:CLAUDE.md::global:grok:AGENTS.md");
  assert.ok(driftEol);
  assert.equal(driftEol.status, "endings-only");
  assert.equal(driftEol.endingsOnly, true);
  assert.equal(driftEol.similarity, 100);

  const sharedSymId = fileLinks
    ? "global:claude:CLAUDE.md::global:gemini:GEMINI.md"
    : "global:agents:AGENTS.md::global:codex:AGENTS.md";
  const driftSym = report.drifts.find((d) => d.id === sharedSymId);
  assert.ok(driftSym);
  assert.equal(driftSym.status, "shared-symlink");
  assert.equal(driftSym.similarity, 100);
  assert.equal(report.summary.sharedSymlinkPairs, 1);

  const driftIdentical = report.drifts.find((d) => d.id === "global:claude:CLAUDE.md::global:copilot:copilot-instructions.md");
  assert.ok(driftIdentical);
  assert.equal(driftIdentical.status, "identical");
  assert.equal(driftIdentical.similarity, 100);

  const ruleDrift = report.drifts.find((d) => d.scope === "rule-stem");
  assert.ok(ruleDrift);
  assert.equal(ruleDrift.frontmatterOnly, true);

  const grokWeight = report.toolWeights.find((w) => w.id === "grok");
  assert.ok(grokWeight);
  assert.equal(grokWeight.globalCount, 1);
  assert.equal(grokWeight.ruleCount, 1);
});

test("scanInstructionsAndRules handles missing, broken symlink, outside-home symlink, and oversized files", (t) => {
  const root = makeTemp(t);
  const outside = makeTemp(t);
  const homes = defaultHomes(root);

  const fileLinks = canLinkFiles(t, root);
  const outsideFile = path.join(outside, "outside.md");
  writeText(outsideFile, "MUST NOT BE READ\n");
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  if (fileLinks) {
    fs.symlinkSync(outsideFile, path.join(homes.claude, "CLAUDE.md"));
    fs.symlinkSync(path.join(root, "does-not-exist.md"), path.join(homes.codex, "AGENTS.md"));
  } else {
    // Standard Windows accounts cannot create file symlinks; NTFS junctions still exercise
    // lstatSync().isSymbolicLink(), outside-home canonical rejection, and broken-link warnings.
    t.diagnostic("using NTFS junctions to verify outside-home and broken symlink handling on this account");
    fs.symlinkSync(outside, path.join(homes.claude, "CLAUDE.md"), "junction");
    fs.symlinkSync(path.join(root, "does-not-exist"), path.join(homes.codex, "AGENTS.md"), "junction");
  }

  const bigContent = "a".repeat(MAX_INSTRUCTION_BYTES + 128);
  writeText(path.join(homes.grok, "AGENTS.md"), bigContent);

  const report = scanInstructionsAndRules(homes);
  const claudeRec = report.files.find((f) => f.id === "global:claude:CLAUDE.md");
  assert.ok(claudeRec);
  assert.equal(claudeRec.exists, true);
  assert.equal(claudeRec.isSymlink, true);
  assert.equal(claudeRec.readable, false);
  assert.ok(claudeRec.warnings.some((w) => /outside configured home/i.test(w)));

  const codexRec = report.files.find((f) => f.id === "global:codex:AGENTS.md");
  assert.ok(codexRec);
  assert.equal(codexRec.exists, true);
  assert.equal(codexRec.isSymlink, true);
  assert.equal(codexRec.readable, false);
  assert.ok(codexRec.warnings.some((w) => /Broken symlink/i.test(w)));

  const grokRec = report.files.find((f) => f.id === "global:grok:AGENTS.md");
  assert.ok(grokRec);
  assert.equal(grokRec.readable, true);
  assert.equal(grokRec.truncated, true);
  assert.equal(grokRec.bytes, MAX_INSTRUCTION_BYTES + 128);
  assert.ok(grokRec.warnings.some((w) => /exceeds/i.test(w)));
});

test("compareInstructionPair is symmetric, flags final-newline-only as endings-only, and keeps full fallback text", () => {
  const a = { id: "a", displayPath: "~/a.md", sha256: "1", text: "line 1\nline 2\n" };
  const b = { id: "b", displayPath: "~/b.md", sha256: "2", text: "line 1\nline 3\nline 4\n" };
  assert.deepEqual(compareInstructionPair(a, b, "global"), compareInstructionPair(b, a, "global"));

  const withNl = { id: "nl1", displayPath: "~/with.md", sha256: "a", text: "alpha\nbeta\n" };
  const noNl = { id: "nl2", displayPath: "~/without.md", sha256: "b", text: "alpha\nbeta" };
  const nlDiff = compareInstructionPair(withNl, noNl, "global");
  assert.equal(nlDiff.status, "endings-only");
  assert.equal(nlDiff.endingsOnly, true);
  assert.equal(nlDiff.removedLines, 0);
  assert.equal(nlDiff.addedLines, 0);
  assert.equal(nlDiff.similarity, 100);

  // Over DIFF_MAX_LINES (3000): fallback keeps full text past 64 KiB without silent truncation.
  const longText = Array.from({ length: 3100 }, (_, i) => `row-${i.toString().padStart(4, "0")}-padding-text`).join("\n") + "\n";
  assert.ok(longText.length > 64 * 1024);
  const longPair = compareInstructionPair(
    { id: "l1", displayPath: "~/l1.md", sha256: "x", text: longText },
    { id: "l2", displayPath: "~/l2.md", sha256: "y", text: longText + "tail\n" },
    "global",
  );
  assert.equal(longPair.rows, null);
  assert.equal(longPair.leftText?.length, longText.length);
  assert.equal(longPair.rightText?.length, longText.length + 5);

  // Rule-stem pair without frontmatter differing only in EOLs must be endings-only, not frontmatterOnly.
  const eolRule = compareInstructionPair(
    { id: "r1", displayPath: "~/r1.md", sha256: "1", text: "café\nalpha\r" },
    { id: "r2", displayPath: "~/r2.mdc", sha256: "2", text: "café\r\nalpha\r\n" },
    "rule-stem",
  );
  assert.equal(eolRule.status, "endings-only");
  assert.equal(eolRule.endingsOnly, true);
  assert.equal(eolRule.frontmatterOnly, undefined);
});

test("scanInstructionsAndRules detects ~/.codex/AGENTS.override.md replacing AGENTS.md and does not credit ~/AGENTS.md to Codex or Grok Build", (t) => {
  const root = makeTemp(t);
  const homes = defaultHomes(root);
  const agentsText = "# Default Codex instructions with extra text.\n";
  const overrideText = "# Override\n";
  writeText(path.join(root, "AGENTS.md"), "# Home file\n");
  writeText(path.join(homes.codex, "AGENTS.md"), agentsText);
  writeText(path.join(homes.codex, "AGENTS.override.md"), overrideText);

  const report = scanInstructionsAndRules(homes);
  assert.equal(report.files.find((f) => f.displayPath === "~/AGENTS.md"), undefined);
  const override = report.files.find((f) => f.id === "global:codex:AGENTS.override.md");
  assert.ok(override);
  assert.equal(override.loadedBy[0]?.id, "codex");
  const defaultCodex = report.files.find((f) => f.id === "global:codex:AGENTS.md");
  assert.ok(defaultCodex);
  assert.deepEqual(defaultCodex.loadedBy, []);
  assert.equal(defaultCodex.overriddenBy, override.displayPath);
  const codexWeight = report.toolWeights.find((w) => w.id === "codex");
  assert.equal(codexWeight?.globalCount, 1);
  assert.equal(codexWeight?.bytes, Buffer.byteLength(overrideText, "utf8"));
  assert.equal(report.toolWeights.find((w) => w.id === "grok")?.globalCount, 0);

  // Empty/whitespace-only AGENTS.override.md must fall back to AGENTS.md.
  writeText(path.join(homes.codex, "AGENTS.override.md"), "   \n\t\n");
  const fallbackReport = scanInstructionsAndRules(homes);
  const fallbackOverride = fallbackReport.files.find((f) => f.id === "global:codex:AGENTS.override.md");
  assert.ok(fallbackOverride);
  assert.deepEqual(fallbackOverride.loadedBy, []);
  assert.ok(fallbackOverride.warnings.some((w) => /Empty file/i.test(w)));
  const fallbackDefault = fallbackReport.files.find((f) => f.id === "global:codex:AGENTS.md");
  assert.ok(fallbackDefault);
  assert.deepEqual(fallbackDefault.loadedBy.map((t) => t.id), ["codex"]);
  assert.equal(fallbackDefault.overriddenBy, undefined);
  const fallbackCodexWeight = fallbackReport.toolWeights.find((w) => w.id === "codex");
  assert.equal(fallbackCodexWeight?.globalCount, 1);
  assert.equal(fallbackCodexWeight?.bytes, Buffer.byteLength(agentsText, "utf8"));
});

test("instructions CLI output matches panel IPC", (t) => {
  const root = makeTemp(t);
  const homes = defaultHomes(root);
  writeText(path.join(homes.claude, "CLAUDE.md"), "# Hello\n");
  writeText(path.join(homes.codex, "AGENTS.md"), "# World\n");

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const ipcReport = createPanelRequests(engine)["packdeck.instructions.list"]();
  assert.equal(ipcReport.files.find((f) => f.id === "global:claude:CLAUDE.md")?.displayPath, "~/.claude/CLAUDE.md");

  // Clear inherited home and harness overrides (case-insensitively for Windows)
  // so os.homedir() and homesFromEnv() resolve strictly to this test's root.
  const cliEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(cliEnv)) {
    if (/^(?:PACKDECK_(?:HOME|REGISTER_CLI|.*_(?:HOME|SKILLS|DIR))|CLAUDE_CONFIG_DIR|CODEX_HOME|GROK_HOME|PI_CODING_AGENT_DIR|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH)$/i.test(key)) {
      delete cliEnv[key];
    }
  }
  Object.assign(cliEnv, {
    HOME: root,
    USERPROFILE: root,
    PACKDECK_REGISTER_CLI: "0",
    PACKDECK_HOME: homes.packdeck,
    PACKDECK_CLAUDE_HOME: homes.claude,
    PACKDECK_CODEX_HOME: homes.codex,
    PACKDECK_GROK_HOME: homes.grok,
    PACKDECK_GEMINI_HOME: homes.gemini,
    PACKDECK_COPILOT_HOME: homes.copilot,
    PACKDECK_CURSOR_HOME: homes.cursor,
    PACKDECK_PI_HOME: homes.pi,
    PACKDECK_OPENCODE_HOME: homes.opencode,
    PACKDECK_AGENTS_HOME: homes.agents,
  });

  const res = spawnSync(process.execPath, ["--experimental-strip-types", bin, "instructions", "--json"], {
    encoding: "utf8",
    env: cliEnv,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout), ipcReport);
});
