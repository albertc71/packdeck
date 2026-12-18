// Bounded verification checks for desktop hub safety gates, harness classification,
// and order-invariant duplicate/shadow mapping.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHookTestRequest,
  buildSkillDuplicateMap,
  canApproveHook,
  canDenyHook,
  canRunHookTest,
  harnessCapabilities,
  hookTestInputKey,
  selectBatchHookTargets,
  type HookTestGateState,
  type HookTestInputState,
} from "../desktop/src/panel/hub-shared.ts";
import type { DedupeOverlap, DedupeReport } from "../src/dedupe.ts";
import type { HookTestPreview } from "../src/hook-runner.ts";
import type { HookRecord } from "../src/types.ts";
import type { CatalogSkill } from "../desktop/src/panel/model.ts";

const VALID_HASH = "a".repeat(64);
const OTHER_HASH = "b".repeat(64);

function makePreview(overrides: Partial<HookTestPreview> = {}): HookTestPreview {
  return {
    hook: makeHook({}),
    runnable: true,
    refusedReason: null,
    kind: "command",
    dialect: "claude",
    availableDialects: ["claude", "grok", "antigravity", "codex", "cursor", "copilot"],
    event: "PreToolUse",
    availablePresets: [{ event: "PreToolUse", label: "PreToolUse", description: "Before tool" }],
    rawCommand: "echo ok",
    resolvedCommand: "echo ok",
    argv: ["echo", "ok"],
    useShell: true,
    pluginRoot: null,
    expansions: [],
    scriptPath: null,
    scriptSha256: null,
    stdinJson: "{}",
    stdinValidJson: true,
    env: { kept: [], stripped: [], optedIn: [] },
    cwdMode: "scratch",
    cwd: "/tmp/scratch",
    cwdWarning: null,
    timeoutMs: 30_000,
    timeoutClamped: false,
    maxOutputBytes: 256 * 1024,
    httpRequest: null,
    warnings: [],
    previewHash: VALID_HASH,
    ...overrides,
  };
}

function makeHook(overrides: Partial<HookRecord>): HookRecord {
  return {
    id: "hook-1",
    name: "guard",
    kind: "command",
    storage: "inline-json",
    sourceKind: "installed",
    rootId: "claude",
    packId: "installed:claude",
    event: "PreToolUse",
    matcher: "Bash",
    command: "echo ok",
    sourceFile: "/tmp/settings.json",
    relativePath: "settings.json",
    harnesses: ["claude"],
    states: [{ harness: "claude", status: "on", canToggle: true, mode: "stash" }],
    sha256: VALID_HASH,
    duplicateStatus: { status: "unique" },
    ...overrides,
  };
}

// Formal Rule 1 (bounded check, 384 gate combinations + 216 approval combinations + 24 batch combinations):
// The Hook Test Run controller never dispatches a run without a fresh, valid 64-char previewHash matching
// active inputs, valid stdin JSON, runnable hook, and non-empty custom folder when selected; library hook
// Approve requires exact non-refused 64-char approvalHash; and batch Enable/Disable never targets library
// or policy-enforced hooks.
test("bounded check: Hook Test Run gate holds across all 384 state combinations", () => {
  const bools = [false, true] as const;
  const cwdModes = ["scratch", "custom-empty", "custom-set"] as const;
  let checked = 0;

  for (const running of bools) {
    for (const previewLoading of bools) {
      for (const hasPreview of bools) {
        for (const runnable of bools) {
          for (const stdinValidJson of bools) {
            for (const hashValid of bools) {
              for (const keyMatches of bools) {
                for (const cwdKind of cwdModes) {
                  checked++;
                  const input: HookTestInputState = {
                    hookId: "hook-1",
                    dialect: "claude",
                    event: "PreToolUse",
                    stdinJson: stdinValidJson ? '{"ok":true}' : "{bad",
                    envOptIn: [],
                    cwdMode: cwdKind === "scratch" ? "scratch" : "custom",
                    customCwd: cwdKind === "custom-set" ? "/tmp/work" : "",
                    timeoutSec: 30,
                    allowHttp: false,
                  };
                  const inputKey = hookTestInputKey(input);
                  const preview = hasPreview
                    ? makePreview({
                        runnable,
                        refusedReason: runnable ? null : "refused by policy",
                        stdinValidJson,
                        previewHash: hashValid ? VALID_HASH : "short",
                      })
                    : null;
                  const gate: HookTestGateState = {
                    input,
                    preview,
                    previewInputKey: hasPreview ? (keyMatches ? inputKey : `${inputKey}:stale`) : null,
                    previewLoading,
                    running,
                  };

                  const expected =
                    !running &&
                    !previewLoading &&
                    hasPreview &&
                    runnable &&
                    stdinValidJson &&
                    hashValid &&
                    keyMatches &&
                    cwdKind !== "custom-empty";

                  assert.equal(canRunHookTest(gate), expected, `gate mismatch at case #${checked}`);
                  const req = buildHookTestRequest(gate, "run-1");
                  if (expected) {
                    assert.ok(req !== null);
                    assert.equal(req.previewHash, VALID_HASH);
                    assert.equal(req.runId, "run-1");
                    assert.equal(req.cwd, cwdKind === "custom-set" ? "/tmp/work" : undefined);
                  } else {
                    assert.equal(req, null);
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  assert.equal(checked, 384);
});

test("bounded check: hash-bound Approve/Deny and batch hook filtering hold across all combinations", () => {
  const sourceKinds = ["installed", "library", "policy"] as const;
  const statuses = [undefined, "needs-yes", "allowed", "changed", "refused", "still-active"] as const;
  const refusedVals = [null, "blocked runner"] as const;
  const hashes = [undefined, "not-sha256", VALID_HASH] as const;
  const busyVals = [false, true] as const;
  let approvalCases = 0;

  for (const sourceKind of sourceKinds) {
    for (const approvalStatus of statuses) {
      for (const refused of refusedVals) {
        for (const approvalHash of hashes) {
          for (const busy of busyVals) {
            approvalCases++;
            const hook = makeHook({
              sourceKind,
              approvalStatus,
              refused,
              approvalHash,
            });
            const expectedApprove =
              !busy &&
              sourceKind === "library" &&
              refused === null &&
              approvalStatus !== "refused" &&
              approvalStatus !== "allowed" &&
              approvalHash === VALID_HASH;
            const expectedDeny =
              !busy &&
              sourceKind === "library" &&
              (approvalStatus === "allowed" || approvalStatus === "changed" || approvalStatus === "still-active");

            assert.equal(canApproveHook(hook, busy), expectedApprove, `approve mismatch at case #${approvalCases}`);
            assert.equal(canDenyHook(hook, busy), expectedDeny, `deny mismatch at case #${approvalCases}`);
          }
        }
      }
    }
  }
  assert.equal(approvalCases, 216);

  // Batch hook target selection across all combinations of sourceKind x enforced x canToggle x nextEnabled (24 cases)
  let batchCases = 0;
  for (const sourceKind of sourceKinds) {
    for (const enforced of [false, true]) {
      for (const canToggle of [false, true]) {
        for (const nextEnabled of [false, true]) {
          batchCases++;
          const hook = makeHook({
            id: `h-${batchCases}`,
            sourceKind,
            enforced,
            approvalHash: sourceKind === "library" ? OTHER_HASH : undefined,
            approvalStatus: sourceKind === "library" ? "needs-yes" : undefined,
            states: [{ harness: "claude", status: "on", canToggle, mode: sourceKind === "library" ? "approval" : "stash" }],
          });
          const sel = selectBatchHookTargets([hook], nextEnabled);
          if (enforced) {
            assert.equal(sel.targets.length, 0);
            assert.equal(sel.skippedEnforced, 1);
          } else if (sourceKind === "library") {
            assert.equal(sel.targets.length, 0);
            assert.equal(sel.skippedLibrary, 1);
          } else if (!canToggle) {
            assert.equal(sel.targets.length, 0);
            assert.equal(sel.skippedReadOnly, 1);
          } else {
            assert.deepEqual(sel.targets, [{ id: hook.id, enabled: nextEnabled }]);
          }
        }
      }
    }
  }
  assert.equal(batchCases, 24);
});

// Formal Rule 2 (bounded check over all root subsets and overlap permutations):
// Harness Native/Mixed/Quarantine classification and .agents sharing match every subset of roots,
// and skill duplicate status mapping picks the highest severity and sorted harnesses invariant to order.
test("bounded check: harness capability classification holds for every root subset up to 3 roots", () => {
  const rootPool = [
    { id: "own", switch: "settings" as const, shared: false },
    { id: "own", switch: "folders" as const, shared: false },
    { id: "agents", switch: "settings" as const, shared: true },
    { id: "agents", switch: "folders" as const, shared: true },
    { id: "config-agents", switch: "folders" as const, shared: true },
  ];

  let cases = 0;
  const totalMasks = 1 << rootPool.length;
  for (let mask = 0; mask < totalMasks; mask++) {
    const roots = rootPool.filter((_, idx) => (mask & (1 << idx)) !== 0);
    for (const folderFound of [false, true]) {
      for (const infinitary of [false, true]) {
        cases++;
        const summary = harnessCapabilities({
          roots,
          profile: "none",
          restore: "quarantine",
          folderFound,
          infinitary,
        });
        const hasSettings = roots.some((r) => r.switch === "settings");
        const hasFolders = roots.some((r) => r.switch === "folders");
        const expectedMode = roots.length === 0
          ? "quarantine"
          : hasSettings && hasFolders
            ? "mixed"
            : hasSettings
              ? "native"
              : "quarantine";
        const expectedSharesAgents = roots.some((r) => r.id === "agents" || r.id === "config-agents");
        assert.equal(summary.mode, expectedMode, `mode mismatch at mask=${mask}`);
        assert.equal(summary.sharesAgents, expectedSharesAgents, `sharesAgents mismatch at mask=${mask}`);
        assert.equal(summary.detected, folderFound);
        assert.equal(summary.infinitary, infinitary);
      }
    }
  }
  assert.equal(cases, 128);
});

test("bounded check: skill duplicate map is invariant to every permutation of overlap severity and harness order", () => {
  const skill = {
    key: "installed:agents:shared-review",
    name: "shared-review",
    packId: "installed:agents",
    installed: {
      key: "installed:agents:shared-review",
      packId: "installed:agents",
      rootId: "agents",
      relativePath: "shared-review",
      folderName: "shared-review",
      name: "shared-review",
      author: "installed",
      directory: "/tmp/home/.agents/skills/shared-review",
      harnesses: ["grok", "codex", "claude"],
      states: [],
      quarantined: false,
    },
  } as unknown as CatalogSkill;

  const mkItem = (harness: string, root: string, p: string) => ({
    id: `${root}:${p}`,
    kind: "skill" as const,
    name: "shared-review",
    root,
    sourceKind: "root" as const,
    path: p,
    identity: { realPath: p, sha256: VALID_HASH, isSymlink: false },
    targetHarnesses: [harness],
  });

  const overlaps: DedupeOverlap[] = [
    {
      classification: "active-duplicate",
      harness: "grok",
      kind: "skill",
      name: "shared-review",
      items: [mkItem("grok", "agents", "/tmp/home/.agents/skills/shared-review"), mkItem("grok", "profile", "/tmp/grok/plugins/pd-daily/skills/shared-review")],
      sameContent: true,
      sameRealPath: false,
      detail: "duplicate in grok",
    },
    {
      classification: "shadowed",
      harness: "codex",
      kind: "skill",
      name: "shared-review",
      items: [mkItem("codex", "codex", "/tmp/home/.codex/skills/shared-review"), mkItem("codex", "agents", "/tmp/home/.agents/skills/shared-review")],
      sameContent: true,
      sameRealPath: false,
      detail: "shadowed in codex",
    },
    {
      classification: "symlink-alias",
      harness: "claude",
      kind: "skill",
      name: "shared-review",
      items: [mkItem("claude", "agents", "/tmp/home/.agents/skills/shared-review"), mkItem("claude", "claude", "/tmp/home/.claude/skills/shared-review")],
      sameContent: true,
      sameRealPath: true,
      detail: "alias in claude",
    },
  ];

  const permute = <T,>(arr: T[]): T[][] =>
    arr.length <= 1 ? [arr] : arr.flatMap((x, i) => permute([...arr.slice(0, i), ...arr.slice(i + 1)]).map((r) => [x, ...r]));

  const perms = permute(overlaps);
  assert.equal(perms.length, 6);

  for (const order of perms) {
    const report: DedupeReport = {
      grokMode: "smart-omission",
      clean: false,
      zeroActiveDuplicates: false,
      harnesses: [],
      activeDuplicates: order.filter((o) => o.classification === "active-duplicate"),
      shadowed: order.filter((o) => o.classification === "shadowed"),
      symlinkAliases: order.filter((o) => o.classification === "symlink-alias"),
      omissions: [],
      grokFallbacks: [],
      warnings: [],
    };
    const map = buildSkillDuplicateMap(report, [skill]);
    const status = map.get(skill.key);
    assert.ok(status);
    assert.equal(status.status, "active-duplicate");
    assert.deepEqual(status.harnesses, ["claude", "codex", "grok"]);
  }
});
