// Intent: when a folder inside ~/.claude/rules or ~/.cursor/rules is a link, packdeck instructions and the
// Instructions tab either list the rules it leads to or name the folder and say why they were left out.
// VISION.md: "Failures are named, never guessed".
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { scanInstructionsAndRules } from "../src/instructions-drift.ts";
import { defaultHomes, insideRoot } from "../src/paths.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const posixSkip = readsEverything || (process.platform === "win32" && "POSIX access bits");

function writeText(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function linkDir(target: string, at: string): void {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
}

function linkAny(target: string, at: string): void {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at);
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RULE_MD = "---\ndescription: Shared security\npaths:\n  - src/**\n---\nNever log secrets.\n";
const RULE_MDC = "---\ndescription: Cursor security\nalwaysApply: true\n---\nNever log secrets.\n";

test("linked subfolders inside ~/.claude/rules and ~/.cursor/rules list nested and chained rules, count their weight, and detect shared-symlink drift", (t) => {
  const root = scratchFolder(t, "packdeck-linked-rules-");
  const homes = defaultHomes(root);

  const claudeShared = path.join(root, "shared-claude-rules");
  const extraRules = path.join(root, "extra-rules");
  const cursorShared = path.join(root, "shared-cursor-rules");
  const bothShared = path.join(root, "shared-both-rules");
  const hiddenShared = path.join(root, "hidden-rules");
  const dotMdFolder = path.join(root, "dot-md-rules");

  writeText(path.join(claudeShared, "security.md"), RULE_MD);
  writeText(path.join(claudeShared, "api", "auth.md"), "# API Auth\nCheck tokens.\n");
  writeText(path.join(extraRules, "testing.md"), "# Testing\nKeep tests deterministic.\n");
  linkDir(extraRules, path.join(claudeShared, "chained"));
  linkDir(claudeShared, path.join(homes.claude, "rules", "shared"));

  writeText(path.join(cursorShared, "security.mdc"), RULE_MDC);
  writeText(path.join(cursorShared, "frontend", "style.md"), "# Frontend Style\nUse tokens.\n");
  linkDir(cursorShared, path.join(homes.cursor!, "rules", "shared"));

  writeText(path.join(bothShared, "common.md"), "# Common\nOne source of truth.\n");
  linkDir(bothShared, path.join(homes.claude, "rules", "both"));
  linkDir(bothShared, path.join(homes.cursor!, "rules", "both"));

  // A linked folder whose name ends in .md is walked as a folder, matching plain folders.
  writeText(path.join(dotMdFolder, "inside.md"), "# Inside dot-md folder\n");
  linkDir(dotMdFolder, path.join(homes.claude, "rules", "team.md"));

  // Hidden linked folders remain ignored, matching plain hidden folders.
  writeText(path.join(hiddenShared, "secret.md"), "# Hidden\n");
  linkDir(hiddenShared, path.join(homes.claude, "rules", ".hidden"));

  const fileLinks = canLinkFiles(t, root);
  if (fileLinks) {
    writeText(path.join(root, "notes.txt"), "Non-rule text\n");
    linkAny(path.join(root, "notes.txt"), path.join(homes.claude, "rules", "notes.txt"));
    writeText(path.join(root, "direct.md"), "# Direct linked rule\n");
    linkAny(path.join(root, "direct.md"), path.join(homes.claude, "rules", "direct.md"));
  }

  const report = scanInstructionsAndRules(homes);
  assert.deepEqual(report.warnings, []);

  const rules = new Map(report.files.filter((f) => f.category === "modular-rule").map((f) => [f.id, f]));
  const expectedIds = [
    "rule:claude:both/common.md",
    ...(fileLinks ? ["rule:claude:direct.md"] : []),
    "rule:claude:shared/api/auth.md",
    "rule:claude:shared/chained/testing.md",
    "rule:claude:shared/security.md",
    "rule:claude:team.md/inside.md",
    "rule:cursor:both/common.md",
    "rule:cursor:shared/frontend/style.md",
    "rule:cursor:shared/security.mdc",
  ].sort();
  assert.deepEqual([...rules.keys()].sort(), expectedIds);
  for (const id of expectedIds) {
    assert.equal(rules.get(id)?.readable, true, `${id} should be readable`);
  }
  if (fileLinks) {
    assert.equal(rules.get("rule:claude:direct.md")?.isSymlink, true);
  }
  assert.equal(report.summary.rulesFound, expectedIds.length);

  const expectedClaudeBytes =
    Buffer.byteLength(RULE_MD, "utf8")
    + Buffer.byteLength("# API Auth\nCheck tokens.\n", "utf8")
    + Buffer.byteLength("# Testing\nKeep tests deterministic.\n", "utf8")
    + Buffer.byteLength("# Common\nOne source of truth.\n", "utf8")
    + Buffer.byteLength("# Inside dot-md folder\n", "utf8")
    + (fileLinks ? Buffer.byteLength("# Direct linked rule\n", "utf8") : 0);
  const expectedCursorBytes =
    Buffer.byteLength(RULE_MDC, "utf8")
    + Buffer.byteLength("# Frontend Style\nUse tokens.\n", "utf8")
    + Buffer.byteLength("# Common\nOne source of truth.\n", "utf8");

  const claudeWeight = report.toolWeights.find((w) => w.id === "claude");
  assert.equal(claudeWeight?.ruleCount, fileLinks ? 6 : 5);
  assert.equal(claudeWeight?.bytes, expectedClaudeBytes);
  const grokWeight = report.toolWeights.find((w) => w.id === "grok");
  assert.equal(grokWeight?.ruleCount, 3);
  assert.equal(grokWeight?.bytes, expectedCursorBytes);
  const cursorWeight = report.toolWeights.find((w) => w.id === "cursor");
  assert.equal(cursorWeight?.ruleCount, 3);
  assert.equal(cursorWeight?.bytes, expectedCursorBytes);

  const sharedDrift = report.drifts.find((d) => d.id === "rule:claude:both/common.md::rule:cursor:both/common.md");
  assert.equal(sharedDrift?.status, "shared-symlink");
  assert.equal(sharedDrift?.similarity, 100);
  const fmDrift = report.drifts.find((d) => d.id === "rule:claude:shared/security.md::rule:cursor:shared/security.mdc");
  assert.equal(fmDrift?.frontmatterOnly, true);
});

interface SubfolderCase {
  name: string;
  plant: (ctx: {
    root: string;
    outside: string;
    agentDir: string;
    rulesDir: string;
    at: string;
    ext: string;
  }) => {
    reopen?: () => void;
    expectedWarning: (shown: string, rootShown: string, parentShown: string) => string;
    expectedRulesWhileBlocked: string[];
    expectedRulesAfterReopen?: string[];
  };
}

const subfolderStates: SubfolderCase[] = [
  {
    name: "target missing",
    plant: ({ root, at }) => {
      linkAny(path.join(root, "retired-rules"), at);
      return {
        expectedWarning: (shown) => `Broken symlink for rules folder: ${shown}`,
        expectedRulesWhileBlocked: [],
      };
    },
  },
  {
    name: "target below a plain file",
    plant: ({ root, at }) => {
      writeText(path.join(root, "plain-blocker"), "plain file\n");
      linkAny(path.join(root, "plain-blocker", "rules"), at);
      return {
        expectedWarning: (shown) => `Broken symlink for rules folder: ${shown}`,
        expectedRulesWhileBlocked: [],
      };
    },
  },
  {
    name: "target in a closed parent folder",
    plant: ({ root, at, ext }) => {
      const vault = path.join(root, "vault");
      writeText(path.join(vault, "shared", `ok${ext}`), "# Vault rule\n");
      linkAny(path.join(vault, "shared"), at);
      return {
        reopen: denyRead(vault),
        expectedWarning: (shown) => `Could not read rules folder: ${shown} (EACCES)`,
        expectedRulesWhileBlocked: [],
        expectedRulesAfterReopen: [`ok${ext}`],
      };
    },
  },
  {
    name: "closed target folder",
    plant: ({ root, at, ext }) => {
      const target = path.join(root, "closed-shared");
      writeText(path.join(target, `ok${ext}`), "# Closed rule\n");
      linkAny(target, at);
      return {
        reopen: denyRead(target),
        expectedWarning: (shown) => `Could not list rules folder: ${shown} (EACCES)`,
        expectedRulesWhileBlocked: [],
        expectedRulesAfterReopen: [`ok${ext}`],
      };
    },
  },
  {
    name: "link to itself",
    plant: ({ at }) => {
      linkAny(path.basename(at), at);
      return {
        expectedWarning: (shown) => `Could not read rules folder: ${shown} (ELOOP)`,
        expectedRulesWhileBlocked: [],
      };
    },
  },
  {
    name: "loop back to rules root",
    plant: ({ rulesDir, at }) => {
      linkAny(rulesDir, at);
      return {
        expectedWarning: (shown, rootShown) => `Skipped rules folder symlink loop: ${shown} (leads back to ${rootShown})`,
        expectedRulesWhileBlocked: [],
      };
    },
  },
  {
    name: "loop to parent agent folder",
    plant: ({ agentDir, at }) => {
      linkAny(agentDir, at);
      return {
        expectedWarning: (shown, rootShown) => `Skipped rules folder symlink loop: ${shown} (contains ${rootShown})`,
        expectedRulesWhileBlocked: [],
      };
    },
  },
  {
    name: "target outside configured home directories",
    plant: ({ outside, at, ext }) => {
      writeText(path.join(outside, `outside${ext}`), "# Must not be read\n");
      linkAny(outside, at);
      return {
        expectedWarning: (shown) => `Skipped rules folder outside home directories: ${shown}`,
        expectedRulesWhileBlocked: [],
      };
    },
  },
  {
    name: "duplicate of an earlier linked folder",
    plant: ({ root, at, ext }) => {
      const target = path.join(root, "shared-once");
      writeText(path.join(target, `once${ext}`), "# Count once\n");
      const first = path.join(path.dirname(at), "a-first");
      linkAny(target, first);
      linkAny(target, at);
      return {
        expectedWarning: (shown, _rootShown, parentShown) =>
          `Skipped duplicate rules folder: ${shown} (already scanned at ${parentShown}/a-first)`,
        expectedRulesWhileBlocked: [`a-first/once${ext}`],
      };
    },
  },
  {
    name: "duplicate of a plain sibling folder",
    plant: ({ at, ext }) => {
      const plain = path.join(path.dirname(at), "z-plain");
      writeText(path.join(plain, `local${ext}`), "# Plain sibling\n");
      linkAny(plain, at);
      return {
        expectedWarning: (shown, _rootShown, parentShown) =>
          `Skipped duplicate rules folder: ${shown} (already scanned at ${parentShown}/z-plain)`,
        expectedRulesWhileBlocked: [`z-plain/local${ext}`],
      };
    },
  },
];

// Formal verification bounded check: all 52 combinations of the 2 rules roots (.claude/rules, .cursor/rules),
// direct and nested placements, all 10 failure/guard states (40 cases), depth-5 plain/linked folders (6 cases),
// duplicate links to a closed folder (2 cases) and a linked folder past the 200 rule file limit, direct and nested (4 cases).
test("bounded check: every excluded linked subfolder state names the folder and exact reason across both rules roots and placements (52 cases)", { skip: posixSkip }, (t) => {
  const roots = [
    { prefix: "claude", agentRel: ".claude", rulesRel: ".claude/rules", ext: ".md" },
    { prefix: "cursor", agentRel: ".cursor", rulesRel: ".cursor/rules", ext: ".mdc" },
  ] as const;

  let checked = 0;

  for (const spec of roots) {
    for (const nested of [false, true]) {
      for (const state of subfolderStates) {
        const root = scratchFolder(t, "packdeck-linked-bounded-");
        const outside = scratchFolder(t, "packdeck-linked-outside-");
        const homes = defaultHomes(root);
        const agentDir = path.join(root, spec.agentRel);
        const rulesDir = path.join(root, spec.rulesRel);
        const parentDir = nested ? path.join(rulesDir, "team") : rulesDir;
        const linkName = "b-link";
        const at = path.join(parentDir, linkName);
        const rootShown = `~/${spec.rulesRel}`;
        const parentShown = nested ? `${rootShown}/team` : rootShown;
        const shown = `${parentShown}/${linkName}`;
        const relPrefix = nested ? "team/" : "";

        const planted = state.plant({ root, outside, agentDir, rulesDir, at, ext: spec.ext });
        try {
          const report = scanInstructionsAndRules(homes);
          const expectedWarning = planted.expectedWarning(shown, rootShown, parentShown);
          assert.deepEqual(report.warnings, [expectedWarning], `${spec.prefix} ${nested ? "nested" : "direct"} ${state.name}`);
          const actualRels = report.files
            .filter((f) => f.category === "modular-rule")
            .map((f) => f.fileName)
            .sort();
          const expectedRels = planted.expectedRulesWhileBlocked.map((r) => `${relPrefix}${r}`).sort();
          assert.deepEqual(actualRels, expectedRels, `${spec.prefix} ${nested ? "nested" : "direct"} ${state.name} rules`);
          checked += 1;
        } finally {
          planted.reopen?.();
        }

        if (planted.expectedRulesAfterReopen) {
          const reopened = scanInstructionsAndRules(homes);
          assert.deepEqual(reopened.warnings, [], `${spec.prefix} ${nested ? "nested" : "direct"} ${state.name} after reopen`);
          const actualRels = reopened.files.filter((f) => f.category === "modular-rule").map((f) => f.fileName).sort();
          const expectedRels = planted.expectedRulesAfterReopen.map((r) => `${relPrefix}${linkName}/${r}`).sort();
          assert.deepEqual(actualRels, expectedRels, `${spec.prefix} ${nested ? "nested" : "direct"} ${state.name} reopened rules`);
        }
      }
    }

    for (const kind of ["linked-at-depth-5", "plain-inside-linked-at-depth-5"] as const) {
      const root = scratchFolder(t, "packdeck-linked-depth-");
      const homes = defaultHomes(root);
      const rulesDir = path.join(root, spec.rulesRel);
      let expectedShown: string;
      if (kind === "linked-at-depth-5") {
        const target = path.join(root, "deep-target");
        writeText(path.join(target, `deep${spec.ext}`), "# Too deep\n");
        linkAny(target, path.join(rulesDir, "l1", "l2", "l3", "l4", "deep-link"));
        expectedShown = `~/${spec.rulesRel}/l1/l2/l3/l4/deep-link`;
      } else {
        const target = path.join(root, "linked-tree");
        writeText(path.join(target, "a", "b", "c", "d", `deep${spec.ext}`), "# Too deep\n");
        writeText(path.join(target, "a", "b", "c", `ok${spec.ext}`), "# Depth 4 ok\n");
        linkAny(target, path.join(rulesDir, "shared"));
        expectedShown = `~/${spec.rulesRel}/shared/a/b/c/d`;
      }
      const report = scanInstructionsAndRules(homes);
      assert.deepEqual(report.warnings, [`Skipped rules folder deeper than 4 levels: ${expectedShown}`], `${spec.prefix} ${kind}`);
      if (kind === "plain-inside-linked-at-depth-5") {
        assert.deepEqual(
          report.files.filter((f) => f.category === "modular-rule").map((f) => f.fileName),
          [`shared/a/b/c/ok${spec.ext}`],
        );
      }
      checked += 1;
    }

    // A linked folder that also holds a package tree gets one warning, not one for each folder past the limit.
    {
      const root = scratchFolder(t, "packdeck-linked-tree-");
      const homes = defaultHomes(root);
      const target = path.join(root, "team-repo");
      writeText(path.join(target, `ok${spec.ext}`), "# Team rule\n");
      for (const name of ["cjs", "esm", "types"]) fs.mkdirSync(path.join(target, "node_modules", "pkg", "dist", name), { recursive: true });
      linkAny(target, path.join(root, spec.rulesRel, "team"));
      const report = scanInstructionsAndRules(homes);
      assert.deepEqual(report.warnings, [
        `Skipped 3 folders deeper than 4 levels in rules folder: ~/${spec.rulesRel}/team (first ~/${spec.rulesRel}/team/node_modules/pkg/dist/cjs)`,
      ], `${spec.prefix} package tree in a linked folder`);
      assert.deepEqual(report.files.filter((f) => f.category === "modular-rule").map((f) => f.fileName), [`team/ok${spec.ext}`]);
      checked += 1;
    }

    // At exactly 200 rule files nothing is left out; a linked folder after them is named, also inside a plain folder.
    for (const at of ["shared", "team/shared"]) {
      const root = scratchFolder(t, "packdeck-linked-cap-");
      const homes = defaultHomes(root);
      const rulesDir = path.join(root, spec.rulesRel);
      for (let i = 0; i < 200; i += 1) writeText(path.join(rulesDir, "many", `r${i}${spec.ext}`), `# Rule ${i}\n`);
      writeText(path.join(rulesDir, "notes.txt"), "not a rule\n");
      const full = scanInstructionsAndRules(homes);
      assert.deepEqual(full.warnings, [], `${spec.prefix} exactly 200 rule files`);
      assert.equal(full.summary.rulesFound, 200);
      writeText(path.join(root, "shared", `late${spec.ext}`), "# Past the limit\n");
      linkAny(path.join(root, "shared"), path.join(rulesDir, at));
      const report = scanInstructionsAndRules(homes);
      assert.deepEqual(report.warnings, [
        `Stopped scanning ~/${spec.rulesRel} at 200 rule files`,
        `Skipped rules folder past the 200 rule file limit: ~/${spec.rulesRel}/${at}`,
      ], `${spec.prefix} linked folder ${at} past the file limit`);
      assert.equal(report.summary.rulesFound, 200);
      checked += 1;
    }

    // Two symlinks to the same closed folder must both report EACCES, never "already scanned".
    {
      const root = scratchFolder(t, "packdeck-linked-dup-closed-");
      const homes = defaultHomes(root);
      const rulesDir = path.join(root, spec.rulesRel);
      const closed = path.join(root, "closed-shared");
      writeText(path.join(closed, `secret${spec.ext}`), "# Closed\n");
      linkAny(closed, path.join(rulesDir, "first-closed"));
      linkAny(closed, path.join(rulesDir, "second-closed"));
      const reopen = denyRead(closed);
      try {
        const report = scanInstructionsAndRules(homes);
        assert.deepEqual(report.warnings, [
          `Could not list rules folder: ~/${spec.rulesRel}/first-closed (EACCES)`,
          `Could not list rules folder: ~/${spec.rulesRel}/second-closed (EACCES)`,
        ], `${spec.prefix} two links to closed folder`);
        checked += 1;
      } finally {
        reopen();
      }
    }
  }

  assert.equal(checked, 52);
});

// Formal verification property test: across random directory/symlink graphs with readable targets, chained links,
// cycles, duplicates, outside-home links, broken links, closed folders, and plain siblings, scanning terminates,
// stays strictly inside configured home directories, never double-counts a canonical folder, keeps plain siblings on
// their plain paths, and accounts for every linked folder either by listing its rules or by naming it in warnings.
test("property check: linked subfolder graphs terminate, stay inside home, never double-count, and account for every linked folder (seed 0x1074a, 120 cases)", { skip: posixSkip }, (t) => {
  const rand = mulberry32(0x1074a);
  const cases = Number(process.env.PACKDECK_LINKED_RULES_CASES ?? 120);
  let innerChecked = 0;

  for (let c = 0; c < cases; c += 1) {
    const root = scratchFolder(t, "packdeck-linked-prop-");
    const outside = scratchFolder(t, "packdeck-linked-prop-out-");
    const homes = defaultHomes(root);
    const reopen: Array<() => void> = [];

    const isClaude = rand() < 0.5;
    const rulesRel = isClaude ? ".claude/rules" : ".cursor/rules";
    const agentRel = isClaude ? ".claude" : ".cursor";
    const ext = isClaude ? ".md" : ".mdc";
    const rulesDir = path.join(root, rulesRel);
    const agentDir = path.join(root, agentRel);
    fs.mkdirSync(rulesDir, { recursive: true });

    writeText(path.join(outside, `outside-canary${ext}`), "# Outside home\n");
    const closedDir = path.join(root, "closed-target");
    writeText(path.join(closedDir, `closed${ext}`), "# Closed\n");
    const vault = path.join(root, "vault");
    writeText(path.join(vault, "sub", `vault${ext}`), "# Vault\n");
    writeText(path.join(root, "plain-file"), "plain\n");
    writeText(path.join(root, "notes.txt"), "not a rule\n");

    const targetCount = 2 + Math.floor(rand() * 3);
    const targets: Array<{ dir: string; ruleName: string; canonicalRule: string; inner?: { name: string; mustWarn: boolean } }> = [];
    for (let i = 0; i < targetCount; i += 1) {
      const dir = path.join(root, `shared-${i}`);
      const ruleName = `r${i}${ext}`;
      writeText(path.join(dir, ruleName), `# Rule ${c}-${i}\n`);
      targets.push({ dir, ruleName, canonicalRule: fs.realpathSync(path.join(dir, ruleName)) });
    }

    for (let i = 0; i < targets.length; i += 1) {
      const roll = rand();
      if (roll < 0.35) {
        const dest = targets[Math.floor(rand() * targets.length)];
        linkAny(dest.dir, path.join(targets[i].dir, "hop"));
        targets[i].inner = { name: "hop", mustWarn: false };
      } else if (roll < 0.5) {
        linkAny(rulesDir, path.join(targets[i].dir, "back-to-rules"));
        targets[i].inner = { name: "back-to-rules", mustWarn: true };
      } else if (roll < 0.6) {
        linkAny(outside, path.join(targets[i].dir, "to-outside"));
        targets[i].inner = { name: "to-outside", mustWarn: true };
      }
    }

    const plainDirs: Array<{ name: string; dir: string; canonicalRule: string }> = [];
    const plainCount = 1 + Math.floor(rand() * 2);
    for (let i = 0; i < plainCount; i += 1) {
      const name = `plain-${i}`;
      const dir = path.join(rulesDir, name);
      const file = path.join(dir, `p${i}${ext}`);
      writeText(file, `# Plain ${c}-${i}\n`);
      plainDirs.push({ name, dir, canonicalRule: fs.realpathSync(file) });
    }

    const linkCount = 3 + Math.floor(rand() * 4);
    const topFolderLinks: Array<{
      shown: string;
      kind: "valid" | "must-warn" | "non-rule-file";
      targetIndex?: number;
    }> = [];
    const directlyLinkedValidTargets = new Set<number>();

    for (let i = 0; i < linkCount; i += 1) {
      // Prefix with "a-" half the time so links sort before "plain-*" to exercise plain-first ordering.
      const name = `${rand() < 0.5 ? "a" : "z"}-link-${i}`;
      const at = path.join(rulesDir, name);
      const shown = `~/${rulesRel}/${name}`;
      const kindRoll = rand();
      if (kindRoll < 0.35) {
        const idx = Math.floor(rand() * targets.length);
        linkAny(targets[idx].dir, at);
        topFolderLinks.push({ shown, kind: "valid", targetIndex: idx });
        directlyLinkedValidTargets.add(idx);
      } else if (kindRoll < 0.44) {
        const p = plainDirs[Math.floor(rand() * plainDirs.length)];
        linkAny(p.dir, at);
        topFolderLinks.push({ shown, kind: "must-warn" });
      } else if (kindRoll < 0.53) {
        linkAny(rulesDir, at);
        topFolderLinks.push({ shown, kind: "must-warn" });
      } else if (kindRoll < 0.61) {
        linkAny(rand() < 0.5 ? agentDir : root, at);
        topFolderLinks.push({ shown, kind: "must-warn" });
      } else if (kindRoll < 0.69) {
        linkAny(outside, at);
        topFolderLinks.push({ shown, kind: "must-warn" });
      } else if (kindRoll < 0.75) {
        linkAny(path.join(root, `missing-${i}`), at);
        topFolderLinks.push({ shown, kind: "must-warn" });
      } else if (kindRoll < 0.80) {
        linkAny(path.join(root, "plain-file", "sub"), at);
        topFolderLinks.push({ shown, kind: "must-warn" });
      } else if (kindRoll < 0.85) {
        linkAny(closedDir, at);
        topFolderLinks.push({ shown, kind: "must-warn" });
      } else if (kindRoll < 0.90) {
        linkAny(path.join(vault, "sub"), at);
        topFolderLinks.push({ shown, kind: "must-warn" });
      } else if (kindRoll < 0.95) {
        linkAny(name, at);
        topFolderLinks.push({ shown, kind: "must-warn" });
      } else {
        linkAny(path.join(root, "notes.txt"), at);
        topFolderLinks.push({ shown, kind: "non-rule-file" });
      }
    }

    reopen.push(denyRead(closedDir));
    reopen.push(denyRead(vault));

    try {
      const report = scanInstructionsAndRules(homes);
      assert.equal(report.readOnly, true);

      const rules = report.files.filter((f) => f.category === "modular-rule");
      const seenCanonical = new Set<string>();
      for (const rule of rules) {
        assert.ok(rule.canonicalPath, `case ${c}: rule ${rule.id} missing canonicalPath`);
        assert.equal(
          insideRoot(rule.canonicalPath, [root]),
          true,
          `case ${c}: rule ${rule.id} escaped home boundary (${rule.canonicalPath})`,
        );
        assert.equal(
          seenCanonical.has(rule.canonicalPath),
          false,
          `case ${c}: canonical rule double-counted (${rule.canonicalPath})`,
        );
        seenCanonical.add(rule.canonicalPath);
      }

      for (const p of plainDirs) {
        const expectedDisplay = `~/${rulesRel}/${p.name}/${path.basename(p.canonicalRule)}`;
        assert.ok(
          rules.some((r) => r.displayPath === expectedDisplay && r.readable),
          `case ${c}: plain sibling rule missing at ${expectedDisplay}`,
        );
      }

      for (const idx of directlyLinkedValidTargets) {
        assert.ok(
          seenCanonical.has(targets[idx].canonicalRule),
          `case ${c}: directly linked valid target shared-${idx} had its rule left out`,
        );
      }

      const listedUnder = (shown: string) => rules.some((r) => r.displayPath.startsWith(`${shown}/`));
      // The folder a warning is about, not one it mentions in brackets.
      const named = (shown: string) => report.warnings.some((w) => w.endsWith(`: ${shown}`) || w.includes(`: ${shown} (`));

      for (const entry of topFolderLinks) {
        if (entry.kind === "must-warn") {
          assert.equal(listedUnder(entry.shown), false, `case ${c}: ${entry.shown} should not have listed rules`);
          assert.equal(named(entry.shown), true, `case ${c}: ${entry.shown} left out without naming it in warnings: ${JSON.stringify(report.warnings)}`);
        } else if (entry.kind === "valid") {
          assert.equal(listedUnder(entry.shown) || named(entry.shown), true, `case ${c}: valid link ${entry.shown} neither listed rules nor warned`);
        } else {
          assert.equal(listedUnder(entry.shown), false, `case ${c}: non-rule file link ${entry.shown} should not list rules`);
          assert.equal(named(entry.shown), false, `case ${c}: non-rule file link ${entry.shown} should not warn`);
        }
      }

      for (const target of targets) {
        const listed = rules.find((r) => r.canonicalPath === target.canonicalRule);
        if (!listed || !target.inner) continue;
        const shown = `${path.posix.dirname(listed.displayPath)}/${target.inner.name}`;
        if (target.inner.mustWarn) {
          assert.equal(listedUnder(shown), false, `case ${c}: ${shown} should not have listed rules`);
          assert.equal(named(shown), true, `case ${c}: ${shown} left out without naming it in warnings: ${JSON.stringify(report.warnings)}`);
        } else {
          assert.equal(listedUnder(shown) || named(shown), true, `case ${c}: ${shown} neither listed rules nor warned`);
        }
        innerChecked += 1;
      }
    } finally {
      while (reopen.length > 0) reopen.pop()!();
    }
  }
  assert.ok(innerChecked >= cases / 2, `only ${innerChecked} links inside linked folders were checked in ${cases} cases`);
});
