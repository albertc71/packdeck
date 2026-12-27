// Intent: when an agent's own folder (such as ~/.claude or ~/.cursor) or a parent folder cannot be opened, packdeck
// instructions and the Instructions tab say that its instruction file and rules folder could not be read and why,
// instead of listing the file as missing and leaving the rules out. VISION.md: "Failures are named, never guessed".
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { scanInstructionsAndRules } from "../src/instructions-drift.ts";
import { defaultHomes } from "../src/paths.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

const skip = readsEverything || (process.platform === "win32" && "Windows lets a path pass through a folder it may not list");
const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));

const globalPlaces: Record<string, string> = {
  "global:claude:CLAUDE.md": ".claude/CLAUDE.md",
  "global:codex:AGENTS.md": ".codex/AGENTS.md",
  "global:codex:AGENTS.override.md": ".codex/AGENTS.override.md",
  "global:grok:AGENTS.md": ".grok/AGENTS.md",
  "global:gemini:GEMINI.md": ".gemini/GEMINI.md",
  "global:gemini-config:GEMINI.md": ".gemini/config/GEMINI.md",
  "global:copilot:copilot-instructions.md": ".copilot/copilot-instructions.md",
  "global:pi:AGENTS.md": ".pi/agent/AGENTS.md",
  "global:opencode:AGENTS.md": ".config/opencode/AGENTS.md",
  "global:agents:AGENTS.md": ".agents/AGENTS.md",
};

const optionalGlobals = new Set([
  "global:codex:AGENTS.override.md",
  "global:gemini-config:GEMINI.md",
  "global:pi:AGENTS.md",
  "global:opencode:AGENTS.md",
  "global:agents:AGENTS.md",
]);

const rulePlaces: Record<string, string> = {
  "rule:claude:security.md": ".claude/rules/security.md",
  "rule:claude:web/style.md": ".claude/rules/web/style.md",
  "rule:cursor:security.mdc": ".cursor/rules/security.mdc",
  "rule:cursor:web/style.md": ".cursor/rules/web/style.md",
};

const agentAndParentFolders = [
  ".claude",
  ".codex",
  ".grok",
  ".gemini",
  ".gemini/config",
  ".copilot",
  ".pi",
  ".pi/agent",
  ".config",
  ".config/opencode",
  ".agents",
  ".cursor",
];

const topLevelFolders = [
  ".claude",
  ".codex",
  ".grok",
  ".gemini",
  ".copilot",
  ".pi",
  ".config",
  ".agents",
  ".cursor",
];

function writeFile(root: string, rel: string, text: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text, "utf8");
}

function plantFullHome(t: TestContext) {
  const root = scratchFolder(t, "packdeck-closed-agent-instructions-");
  writeFile(root, ".claude/CLAUDE.md", "# Claude\nKeep tests deterministic.\n");
  writeFile(root, ".codex/AGENTS.md", "# Codex\nRun checks before pushing.\n");
  writeFile(root, ".codex/AGENTS.override.md", "# Codex Override\nVerify live behavior.\n");
  writeFile(root, ".grok/AGENTS.md", "# Grok\nKeep tests deterministic.\n");
  writeFile(root, ".gemini/GEMINI.md", "# Gemini\nName every failure.\n");
  writeFile(root, ".gemini/config/GEMINI.md", "# Gemini Config\nName every failure.\n");
  writeFile(root, ".copilot/copilot-instructions.md", "# Copilot\nKeep diffs small.\n");
  writeFile(root, ".pi/agent/AGENTS.md", "# Pi\nCheck edge cases.\n");
  writeFile(root, ".config/opencode/AGENTS.md", "# OpenCode\nCheck edge cases.\n");
  writeFile(root, ".agents/AGENTS.md", "# Shared\nFollow project rules.\n");
  writeFile(root, ".claude/rules/security.md", "---\ndescription: Claude security\n---\nNever log secrets.\n");
  writeFile(root, ".claude/rules/web/style.md", "---\ndescription: Web style\n---\nUse semantic HTML.\n");
  writeFile(root, ".cursor/rules/security.mdc", "---\ndescription: Cursor security\nalwaysApply: true\n---\nNever log secrets.\n");
  writeFile(root, ".cursor/rules/web/style.md", "---\ndescription: Cursor web style\n---\nUse semantic HTML.\n");
  return { root, homes: defaultHomes(root) };
}

function withClosed(folders: string[], run: () => void): void {
  // Close innermost folders first and reopen outermost first so nested chmod pairs can always be restored.
  const ordered = [...folders].sort((a, b) => b.length - a.length);
  const reopen: Array<() => void> = [];
  try {
    for (const folder of ordered) reopen.unshift(denyRead(folder));
    run();
  } finally {
    for (const undo of reopen) undo();
  }
}

function withMode(folder: string, mode: number, run: () => void): void {
  const prev = fs.statSync(folder).mode;
  fs.chmodSync(folder, mode);
  try {
    run();
  } finally {
    fs.chmodSync(folder, prev);
  }
}

function treeSnapshot(root: string): string[] {
  const rows: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).replaceAll("\\", "/");
      if (entry.isSymbolicLink()) rows.push(`L:${rel}:${fs.readlinkSync(full)}`);
      else if (entry.isDirectory()) {
        rows.push(`D:${rel}`);
        walk(full);
      } else {
        rows.push(`F:${rel}:${fs.readFileSync(full, "utf8")}`);
      }
    }
  };
  walk(root);
  return rows;
}

function assertClosedReport(
  report: ReturnType<typeof scanInstructionsAndRules>,
  baseline: ReturnType<typeof scanInstructionsAndRules>,
  shut: string[],
  code: string,
  label: string,
): void {
  const isClosed = (rel: string) => shut.some((folder) => rel === folder || rel.startsWith(`${folder}/`));
  const byId = new Map(report.files.map((f) => [f.id, f]));
  const baseById = new Map(baseline.files.map((f) => [f.id, f]));

  let expectedGlobalFound = 0;
  let expectedRulesFound = 0;
  let expectedTotalBytes = 0;
  let expectedFileWarnings = 0;
  const openIds = new Set<string>();

  for (const [id, rel] of Object.entries(globalPlaces)) {
    const file = byId.get(id);
    assert.ok(file, `missing record for ${id} (${label})`);
    if (isClosed(rel)) {
      assert.deepEqual(
        { exists: file.exists, readable: file.readable, isSymlink: file.isSymlink, bytes: file.bytes, estimatedTokens: file.estimatedTokens, warnings: file.warnings },
        { exists: false, readable: false, isSymlink: false, bytes: 0, estimatedTokens: 0, warnings: [`Could not be read (${code})`] },
        `${id} should be unreadable (${label})`,
      );
      expectedFileWarnings += 1;
    } else {
      assert.deepEqual(file, baseById.get(id), `${id} should match open baseline (${label})`);
      expectedGlobalFound += 1;
      expectedTotalBytes += file.bytes;
      openIds.add(id);
    }
  }

  for (const [id, rel] of Object.entries(rulePlaces)) {
    const file = byId.get(id);
    if (isClosed(rel)) {
      assert.equal(file, undefined, `closed rule ${id} cannot be listed (${label})`);
    } else {
      assert.deepEqual(file, baseById.get(id), `open rule ${id} should match open baseline (${label})`);
      expectedRulesFound += 1;
      expectedTotalBytes += file.bytes;
      openIds.add(id);
    }
  }

  const expectedGlobalWarnings: string[] = [];
  if (isClosed(".claude/rules")) expectedGlobalWarnings.push(`Could not read rules folder: ~/.claude/rules (${code})`);
  if (isClosed(".cursor/rules")) expectedGlobalWarnings.push(`Could not read rules folder: ~/.cursor/rules (${code})`);
  assert.deepEqual(report.warnings, expectedGlobalWarnings, `rules folder warnings (${label})`);

  assert.equal(report.summary.globalFound, expectedGlobalFound, `globalFound (${label})`);
  assert.equal(report.summary.globalExpected, Object.keys(globalPlaces).length, `globalExpected (${label})`);
  assert.equal(report.summary.rulesFound, expectedRulesFound, `rulesFound (${label})`);
  assert.equal(report.summary.totalBytes, expectedTotalBytes, `totalBytes (${label})`);
  assert.equal(report.summary.warnings, expectedGlobalWarnings.length + expectedFileWarnings, `warning count (${label})`);

  const expectedWeights = new Map<string, { fileCount: number; globalCount: number; ruleCount: number; bytes: number; estimatedTokens: number }>();
  for (const id of openIds) {
    const base = baseById.get(id)!;
    for (const tool of base.loadedBy) {
      const cur = expectedWeights.get(tool.id) ?? { fileCount: 0, globalCount: 0, ruleCount: 0, bytes: 0, estimatedTokens: 0 };
      cur.fileCount += 1;
      if (base.category === "global-instruction") cur.globalCount += 1;
      else cur.ruleCount += 1;
      cur.bytes += base.bytes;
      cur.estimatedTokens += base.estimatedTokens;
      expectedWeights.set(tool.id, cur);
    }
  }
  for (const weight of report.toolWeights) {
    const exp = expectedWeights.get(weight.id) ?? { fileCount: 0, globalCount: 0, ruleCount: 0, bytes: 0, estimatedTokens: 0 };
    assert.deepEqual(
      { fileCount: weight.fileCount, globalCount: weight.globalCount, ruleCount: weight.ruleCount, bytes: weight.bytes, estimatedTokens: weight.estimatedTokens },
      exp,
      `tool weight for ${weight.id} (${label})`,
    );
  }

  const expectedDriftIds = baseline.drifts
    .filter((d) => openIds.has(d.leftId) && openIds.has(d.rightId))
    .map((d) => d.id);
  assert.deepEqual(report.drifts.map((d) => d.id), expectedDriftIds, `open drift pairs (${label})`);
}

// Bounded check part 1: all 80 subsets of up to two of the 12 agent/parent folders (plus all-open and all-12-closed).
test("whichever agent or parent folders cannot be opened, every file and rules folder inside reports EACCES while open agents stay intact", { skip }, (t) => {
  const { root, homes } = plantFullHome(t);
  const diskBefore = treeSnapshot(root);
  const baseline = scanInstructionsAndRules(homes);
  assert.equal(baseline.summary.globalFound, 10);
  assert.equal(baseline.summary.rulesFound, 4);
  assert.equal(baseline.summary.warnings, 0);

  const subsets: string[][] = [
    [],
    ...agentAndParentFolders.map((folder) => [folder]),
    ...agentAndParentFolders.flatMap((one, index) => agentAndParentFolders.slice(index + 1).map((two) => [one, two])),
    agentAndParentFolders,
  ];
  assert.equal(subsets.length, 80);

  for (const shut of subsets) {
    const label = `chmod 000: ${shut.join(", ") || "none"}`;
    withClosed(shut.map((folder) => path.join(root, folder)), () => {
      assertClosedReport(scanInstructionsAndRules(homes), baseline, shut, "EACCES", label);
    });
  }

  assert.deepEqual(scanInstructionsAndRules(homes), baseline, "reopening restores exact open baseline");
  assert.deepEqual(treeSnapshot(root), diskBefore, "scan modifies no files on disk");
});

// Bounded check part 2: 70 cases covering 0444/0111 folder modes, symlinked closed folders, symlink loops,
// broken-symlink/plain-file absence, and closed rules folders / nested rules subfolders.
test("permission modes, symlinked closed agent folders, loops, genuinely absent paths, and closed rules folders are classified accurately", { skip }, (t) => {
  const { root, homes } = plantFullHome(t);
  const baseline = scanInstructionsAndRules(homes);
  let checked = 0;

  for (const folder of agentAndParentFolders) {
    const full = path.join(root, folder);
    withMode(full, 0o444, () => {
      assertClosedReport(scanInstructionsAndRules(homes), baseline, [folder], "EACCES", `chmod 0444: ${folder}`);
      checked += 1;
    });
    withMode(full, 0o111, () => {
      assert.deepEqual(scanInstructionsAndRules(homes), baseline, `chmod 0111: ${folder} still allows opening known paths`);
      checked += 1;
    });
  }

  const vault = path.join(root, "vault");
  fs.mkdirSync(vault);
  for (const folder of topLevelFolders) {
    const original = path.join(root, folder);
    const moved = path.join(vault, path.basename(folder));
    fs.renameSync(original, moved);
    try {
      fs.symlinkSync(moved, original);
      withClosed([vault], () => {
        assertClosedReport(scanInstructionsAndRules(homes), baseline, [folder], "EACCES", `linked into closed parent: ${folder}`);
        checked += 1;
      });
      fs.unlinkSync(original);

      fs.symlinkSync(path.basename(original), original);
      assertClosedReport(scanInstructionsAndRules(homes), baseline, [folder], "ELOOP", `symlink loop: ${folder}`);
      checked += 1;
      fs.unlinkSync(original);

      // Broken symlink (ENOENT) and plain file (ENOTDIR) confirm absence and must not report unreadable.
      for (const [kind, plant] of [
        ["broken symlink", () => fs.symlinkSync(path.join(root, "does-not-exist"), original)],
        ["plain file", () => fs.writeFileSync(original, "plain file\n", "utf8")],
      ] as const) {
        plant();
        try {
          const report = scanInstructionsAndRules(homes);
          const byId = new Map(report.files.map((f) => [f.id, f]));
          for (const [id, rel] of Object.entries(globalPlaces)) {
            if (!rel.startsWith(`${folder}/`)) continue;
            if (optionalGlobals.has(id)) {
              assert.equal(byId.get(id), undefined, `${kind} on ${folder} omits optional ${id}`);
            } else {
              const file = byId.get(id);
              assert.deepEqual(
                { exists: file?.exists, readable: file?.readable, warnings: file?.warnings },
                { exists: false, readable: false, warnings: [] },
                `${kind} on ${folder} reports ${id} as missing`,
              );
            }
          }
          assert.deepEqual(report.warnings, [], `${kind} on ${folder} emits no rules folder warning`);
          checked += 1;
        } finally {
          fs.unlinkSync(original);
        }
      }
    } finally {
      if (fs.lstatSync(original, { throwIfNoEntry: false })) fs.unlinkSync(original);
      fs.renameSync(moved, original);
    }
  }
  fs.rmdirSync(vault);

  for (const [rel, shown] of [[".claude/rules", "~/.claude/rules"], [".cursor/rules", "~/.cursor/rules"]] as const) {
    const full = path.join(root, rel);
    for (const [mode, verb] of [[0o000, "list"], [0o111, "list"], [0o444, "read"]] as const) {
      withMode(full, mode, () => {
        const report = scanInstructionsAndRules(homes);
        assert.deepEqual(report.warnings, [`Could not ${verb} rules folder: ${shown} (EACCES)`], `${rel} at mode ${mode.toString(8)}`);
        checked += 1;
      });
    }
    const sub = path.join(full, "web");
    for (const [mode, verb] of [[0o000, "list"], [0o444, "read"]] as const) {
      withMode(sub, mode, () => {
        const report = scanInstructionsAndRules(homes);
        assert.deepEqual(report.warnings, [`Could not ${verb} rules folder: ${shown}/web (EACCES)`], `${rel}/web at mode ${mode.toString(8)}`);
        const topRuleId = rel === ".claude/rules" ? "rule:claude:security.md" : "rule:cursor:security.mdc";
        assert.equal(report.files.find((f) => f.id === topRuleId)?.readable, true, `top-level rule outside ${rel}/web stays readable`);
        checked += 1;
      });
    }
  }

  assert.equal(checked, 70);
});

test("empty closed agent folders report unreadable without inflating globalFound or tool weights", { skip }, (t) => {
  const root = scratchFolder(t, "packdeck-empty-closed-agent-");
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  fs.mkdirSync(homes.cursor!, { recursive: true });
  fs.mkdirSync(homes.pi!, { recursive: true });
  writeFile(root, ".copilot/copilot-instructions.md", "# Copilot\nKeep diffs small.\n");

  withClosed([homes.claude, homes.codex, homes.cursor!, homes.pi!], () => {
    const report = scanInstructionsAndRules(homes);
    assert.equal(report.summary.globalFound, 1);
    assert.equal(report.summary.rulesFound, 0);
    for (const id of ["global:claude:CLAUDE.md", "global:codex:AGENTS.md", "global:codex:AGENTS.override.md", "global:pi:AGENTS.md"]) {
      const file = report.files.find((f) => f.id === id);
      assert.deepEqual(
        { exists: file?.exists, readable: file?.readable, warnings: file?.warnings },
        { exists: false, readable: false, warnings: ["Could not be read (EACCES)"] },
        id,
      );
    }
    for (const id of ["global:gemini:GEMINI.md", "global:grok:AGENTS.md"]) {
      const file = report.files.find((f) => f.id === id);
      assert.deepEqual(
        { exists: file?.exists, readable: file?.readable, warnings: file?.warnings },
        { exists: false, readable: false, warnings: [] },
        `${id} stays genuinely missing`,
      );
    }
    for (const toolId of ["claude", "codex"] as const) {
      const weight = report.toolWeights.find((w) => w.id === toolId);
      assert.deepEqual(
        { fileCount: weight?.fileCount, globalCount: weight?.globalCount, ruleCount: weight?.ruleCount, bytes: weight?.bytes },
        { fileCount: 0, globalCount: 0, ruleCount: 0, bytes: 0 },
        `${toolId} weight must not count unchecked files`,
      );
    }
    assert.deepEqual(report.warnings, [
      "Could not read rules folder: ~/.claude/rules (EACCES)",
      "Could not read rules folder: ~/.cursor/rules (EACCES)",
    ]);
  });
});

test("packdeck instructions CLI prints unreadable and warnings for closed agent folders instead of missing", { skip }, (t) => {
  const root = scratchFolder(t, "packdeck-cli-closed-agent-");
  const homes = defaultHomes(root);
  writeFile(root, ".claude/CLAUDE.md", "# Claude\nKeep tests deterministic.\n");
  writeFile(root, ".claude/rules/security.md", "---\ndescription: Security\n---\nNever log secrets.\n");
  writeFile(root, ".cursor/rules/style.mdc", "---\ndescription: Style\n---\nKeep functions small.\n");
  writeFile(root, ".pi/agent/AGENTS.md", "# Pi\nCheck edge cases.\n");
  writeFile(root, ".codex/AGENTS.md", "# Codex\nRun checks before pushing.\n");

  const runCli = (...args: string[]) => {
    const env = { ...stripAgentEnv(process.env), HOME: root, USERPROFILE: root, PACKDECK_HOME: homes.packdeck, PACKDECK_REGISTER_CLI: "0" };
    const res = spawnSync(process.execPath, ["--experimental-strip-types", bin, "instructions", ...args], {
      encoding: "utf8",
      env,
      timeout: 30_000,
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };

  withClosed([homes.claude, homes.cursor!, homes.pi!], () => {
    const text = runCli();
    assert.match(text, /global · ~\/\.claude\/CLAUDE\.md · Claude Code · unreadable\n {2}warning: Could not be read \(EACCES\)/);
    assert.match(text, /global · ~\/\.pi\/agent\/AGENTS\.md · Pi · unreadable\n {2}warning: Could not be read \(EACCES\)/);
    assert.match(text, /global · ~\/\.codex\/AGENTS\.md · Codex · \d+ B · ~\d+ tok/);
    assert.match(text, /global · ~\/\.gemini\/GEMINI\.md · Antigravity · missing/);
    assert.doesNotMatch(text, /~\/\.claude\/CLAUDE\.md.*missing/);
    assert.match(text, /^warning: Could not read rules folder: ~\/\.claude\/rules \(EACCES\)$/m);
    assert.match(text, /^warning: Could not read rules folder: ~\/\.cursor\/rules \(EACCES\)$/m);

    const parsed = JSON.parse(runCli("--json"));
    assert.deepEqual(parsed, scanInstructionsAndRules(homes));
  });

  const reopened = runCli();
  assert.match(reopened, /global · ~\/\.claude\/CLAUDE\.md · Claude Code · \d+ B · ~\d+ tok/);
  assert.match(reopened, /rule · ~\/\.claude\/rules\/security\.md · Claude Code · \d+ B · ~\d+ tok/);
  assert.match(reopened, /rule · ~\/\.cursor\/rules\/style\.mdc · .* · \d+ B · ~\d+ tok/);
  assert.match(reopened, /global · ~\/\.pi\/agent\/AGENTS\.md · Pi · \d+ B · ~\d+ tok/);
  assert.doesNotMatch(reopened, /warning:/);
});
