// Bounded verification checks for desktop hub safety gates, profile member kinds,
// harness classification, and order-invariant duplicate/shadow mapping.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHookTestRequest,
  buildSkillDuplicateMap,
  canApproveHook,
  canDenyHook,
  canRunHookTest,
  entityStateLabel,
  firstToggleableHookHarness,
  followsSwitch,
  harnessCapabilities,
  hookStatusLabel,
  hookTestInputKey,
  hubTabShown,
  inProfile,
  isAlwaysBlockedHookEnv,
  isWholePackMember,
  selectBatchHookTargets,
  type HookTestGateState,
  type HookTestInputState,
} from "../desktop/src/panel/hub-shared.ts";
import type { CatalogSkill, HarnessSkillState, HarnessSkillStateKind, Member, Profile } from "../desktop/src/panel/model.ts";
import type { HubTab } from "../desktop/src/panel/panel-state.tsx";
import type { DedupeOverlap, DedupeReport } from "../src/dedupe.ts";
import type { HookTestPreview } from "../src/hook-runner.ts";
import type { HookRecord } from "../src/types.ts";

const VALID_HASH = "a".repeat(64);
const OTHER_HASH = "b".repeat(64);
const THIRD_HASH = "c".repeat(64);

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
    timeoutBaseMs: 600_000,
    timeoutFromHook: false,
    timeoutMaxMs: 600_000,
    timeoutMaxFromAgent: false,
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

// Formal Rule 1 (bounded check: 384 gate combinations + exhaustive single-field input mutations
// + 288 approval combinations + 48 batch target combinations):
// The Hook Test Run controller never dispatches a run without a fresh, valid 64-char previewHash matching
// every active input field (including hook hashes), valid stdin JSON, runnable hook, and non-empty custom
// folder when selected; always-blocked PACKDECK_JOB_* env vars never enter opt-in requests; library hook
// Approve requires exact non-refused 64-char approvalHash; and batch Enable/Disable never targets library
// or policy-enforced hooks and always resolves a concrete toggleable harness even when states[0] is read-only.
test("bounded check: Hook Test Run gate holds across all 384 state combinations and single-field mutations", () => {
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
                    hookSha256: VALID_HASH,
                    approvalHash: OTHER_HASH,
                    dialect: "claude",
                    event: "PreToolUse",
                    stdinJson: stdinValidJson ? '{"ok":true}' : "{bad",
                    envOptIn: ["API_KEY", "PACKDECK_JOB_RESULT"],
                    cwdMode: cwdKind === "scratch" ? "scratch" : "custom",
                    customCwd: cwdKind === "custom-set" ? "/tmp/work" : "",
                    timeoutSec: 30,
                    allowHttp: false,
                  };
                  const previewInput: HookTestInputState = keyMatches
                    ? input
                    : { ...input, stdinJson: '{"edited":true}' };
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
                    previewInputKey: hasPreview ? hookTestInputKey(previewInput) : null,
                    previewLoading,
                    running,
                  };

                  const allowed = canRunHookTest(gate);
                  const expected =
                    !running &&
                    !previewLoading &&
                    hasPreview &&
                    runnable &&
                    stdinValidJson &&
                    hashValid &&
                    keyMatches &&
                    cwdKind !== "custom-empty";

                  assert.equal(allowed, expected, `gate mismatch at case #${checked}`);
                  const req = buildHookTestRequest(gate, "run-1");
                  if (!expected) {
                    assert.equal(req, null, `request must be null when gate refuses (case #${checked})`);
                  } else {
                    assert.ok(req, `request expected when gate allows (case #${checked})`);
                    assert.equal(req.previewHash, VALID_HASH);
                    assert.deepEqual(req.envOptIn, ["API_KEY"], "always-blocked PACKDECK_JOB_* must never enter envOptIn");
                    if (cwdKind === "custom-set") {
                      assert.equal(req.cwd, "/tmp/work");
                    } else {
                      assert.equal("cwd" in req, false);
                    }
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

  // Exhaustive single-field mutation check: mutating ANY active HookTestInputState field
  // must invalidate previewInputKey and block dispatch until re-previewed.
  const baseInput: HookTestInputState = {
    hookId: "hook-1",
    hookSha256: VALID_HASH,
    approvalHash: OTHER_HASH,
    dialect: "claude",
    event: "PreToolUse",
    stdinJson: '{"tool":"Bash"}',
    envOptIn: ["OPENAI_API_KEY", "TEST_SECRET"],
    cwdMode: "custom",
    customCwd: "/tmp/work",
    timeoutSec: 30,
    allowHttp: false,
  };
  const baseKey = hookTestInputKey(baseInput);
  const baseGate = (input: HookTestInputState): HookTestGateState => ({
    input,
    preview: makePreview({ previewHash: VALID_HASH }),
    previewInputKey: baseKey,
    previewLoading: false,
    running: false,
  });

  assert.equal(canRunHookTest(baseGate(baseInput)), true, "baseline valid gate allows run");

  const invalidatingMutations: Array<[string, HookTestInputState]> = [
    ["hookId", { ...baseInput, hookId: "hook-2" }],
    ["hookSha256", { ...baseInput, hookSha256: THIRD_HASH }],
    ["approvalHash", { ...baseInput, approvalHash: THIRD_HASH }],
    ["dialect", { ...baseInput, dialect: "grok" }],
    ["event", { ...baseInput, event: "PostToolUse" }],
    ["stdinJson", { ...baseInput, stdinJson: '{"tool":"Read"}' }],
    ["envOptIn add", { ...baseInput, envOptIn: [...baseInput.envOptIn, "GH_TOKEN"] }],
    ["envOptIn remove", { ...baseInput, envOptIn: ["OPENAI_API_KEY"] }],
    ["cwdMode", { ...baseInput, cwdMode: "scratch" }],
    ["customCwd", { ...baseInput, customCwd: "/tmp/other" }],
    ["timeoutSec", { ...baseInput, timeoutSec: 60 }],
    ["timeoutSec cleared", { ...baseInput, timeoutSec: undefined }],
    ["allowHttp", { ...baseInput, allowHttp: true }],
  ];
  for (const [label, mutated] of invalidatingMutations) {
    assert.equal(canRunHookTest(baseGate(mutated)), false, `mutating ${label} must invalidate preview`);
    assert.equal(buildHookTestRequest(baseGate(mutated), "run-mut"), null, `mutating ${label} must block request`);
  }

  // Omitting timeoutSec leaves timeoutSec out of the request so the engine applies the hook/agent default.
  const defaultTimeoutInput: HookTestInputState = { ...baseInput, timeoutSec: undefined };
  const defaultTimeoutReq = buildHookTestRequest({
    input: defaultTimeoutInput,
    preview: makePreview({ previewHash: VALID_HASH }),
    previewInputKey: hookTestInputKey(defaultTimeoutInput),
    previewLoading: false,
    running: false,
  }, "run-default-timeout");
  assert.ok(defaultTimeoutReq);
  assert.equal("timeoutSec" in defaultTimeoutReq, false, "default timeout must omit timeoutSec from test request");

  // Equivalence checks: reordering envOptIn, trimming customCwd whitespace, or ignoring always-blocked
  // PACKDECK_JOB_* vars keeps the input key stable; editing customCwd while in scratch mode does not invalidate.
  assert.equal(canRunHookTest(baseGate({ ...baseInput, envOptIn: ["TEST_SECRET", "OPENAI_API_KEY"] })), true);
  assert.equal(canRunHookTest(baseGate({ ...baseInput, customCwd: "  /tmp/work  " })), true);
  assert.equal(isAlwaysBlockedHookEnv("PACKDECK_JOB_RESULT"), true);
  assert.equal(isAlwaysBlockedHookEnv("packdeck_job_line"), true);
  assert.equal(isAlwaysBlockedHookEnv("TEST_SECRET_API_KEY"), false);

  const scratchInput: HookTestInputState = { ...baseInput, cwdMode: "scratch", customCwd: "/tmp/ignored-1" };
  const scratchGate: HookTestGateState = {
    input: { ...scratchInput, customCwd: "/tmp/ignored-2" },
    preview: makePreview({ previewHash: VALID_HASH }),
    previewInputKey: hookTestInputKey(scratchInput),
    previewLoading: false,
    running: false,
  };
  assert.equal(canRunHookTest(scratchGate), true, "unused customCwd edit in scratch mode stays valid");
});

test("bounded check: library hook Approve/Deny (336 cases) and batch target selection with multi-harness fallback (48 cases)", () => {
  const sourceKinds = ["installed", "library", "policy"] as const;
  const approvalStatuses = [undefined, "needs-yes", "allowed", "unread", "changed", "refused", "still-active"] as const;
  const hashes = [undefined, "", "not-a-sha256", VALID_HASH] as const;
  const refusedFlags = [null, "starts through a package runner"] as const;
  const busyFlags = [false, true] as const;

  let approvalCases = 0;
  for (const sourceKind of sourceKinds) {
    for (const approvalStatus of approvalStatuses) {
      for (const approvalHash of hashes) {
        for (const refused of refusedFlags) {
          for (const busy of busyFlags) {
            approvalCases++;
            const hook = makeHook({
              sourceKind,
              approvalStatus,
              approvalHash,
              refused,
            });
            const expectedApprove =
              !busy &&
              sourceKind === "library" &&
              refused === null &&
              approvalStatus !== "refused" &&
              approvalStatus !== "allowed" &&
              approvalStatus !== "unread" &&
              approvalHash === VALID_HASH;
            const expectedDeny =
              !busy &&
              sourceKind === "library" &&
              (approvalStatus === "allowed" || approvalStatus === "changed" || approvalStatus === "still-active");

            assert.equal(canApproveHook(hook, busy), expectedApprove, `approve mismatch at case #${approvalCases}`);
            assert.equal(canDenyHook(hook, busy), expectedDeny, `deny mismatch at case #${approvalCases}`);
            // VISION.md: "Failures are named, never guessed": only a hook known to have no yes is said to need one.
            const needsYes = sourceKind === "library" && refused === null && (approvalStatus === undefined || approvalStatus === "needs-yes");
            assert.equal(hookStatusLabel(hook) === "Needs your yes", needsYes, `label mismatch at case #${approvalCases}`);
          }
        }
      }
    }
  }
  assert.equal(approvalCases, 336);
  assert.deepEqual(["needs-yes", "unread"].map(entityStateLabel), ["Needs your yes", "Approval not read"]);

  // Batch hook target selection across sourceKind x enforced x stateShape x nextEnabled (48 cases),
  // including multi-harness hooks where states[0] is read-only and states[1] (Grok) is toggleable.
  const stateShapes = [
    { name: "single-readonly", states: [{ harness: "claude", status: "read-only" as const, canToggle: false, mode: "read-only" as const }], expectedHarness: undefined },
    { name: "single-toggleable", states: [{ harness: "claude", status: "on" as const, canToggle: true, mode: "stash" as const }], expectedHarness: "claude" },
    {
      name: "first-readonly-second-toggleable",
      states: [
        { harness: "claude", status: "read-only" as const, canToggle: false, mode: "read-only" as const },
        { harness: "grok", status: "on" as const, canToggle: true, mode: "disabled-hooks" as const },
      ],
      expectedHarness: "grok",
    },
    {
      name: "both-toggleable",
      states: [
        { harness: "claude", status: "on" as const, canToggle: true, mode: "stash" as const },
        { harness: "grok", status: "on" as const, canToggle: true, mode: "disabled-hooks" as const },
      ],
      expectedHarness: "claude",
    },
  ];
  let batchCases = 0;
  for (const sourceKind of sourceKinds) {
    for (const enforced of [false, true]) {
      for (const shape of stateShapes) {
        for (const nextEnabled of [false, true]) {
          batchCases++;
          const hook = makeHook({
            id: `h-${batchCases}`,
            sourceKind,
            enforced,
            approvalHash: sourceKind === "library" ? OTHER_HASH : undefined,
            approvalStatus: sourceKind === "library" ? "needs-yes" : undefined,
            harnesses: shape.states.map((s) => s.harness),
            states: shape.states,
          });
          const sel = selectBatchHookTargets([hook], nextEnabled);
          const resolved = firstToggleableHookHarness(hook);
          if (enforced) {
            assert.equal(sel.targets.length, 0);
            assert.equal(sel.skippedEnforced, 1);
            assert.equal(resolved, undefined);
          } else if (sourceKind === "library") {
            assert.equal(sel.targets.length, 0);
            assert.equal(sel.skippedLibrary, 1);
            assert.equal(resolved, undefined);
          } else if (!shape.expectedHarness) {
            assert.equal(sel.targets.length, 0);
            assert.equal(sel.skippedReadOnly, 1);
            assert.equal(resolved, undefined);
          } else {
            assert.equal(resolved, shape.expectedHarness, `first toggleable harness mismatch (${shape.name})`);
            assert.deepEqual(sel.targets, [{ id: hook.id, enabled: nextEnabled, harness: shape.expectedHarness }]);
          }
        }
      }
    }
  }
  assert.equal(batchCases, 48);
});

// Formal Rule 2 (bounded check: 134 harness root-subset + fallback cases, 12 permutation cases across
// same-rank multi-overlap buckets and installed/library skills, and 24 profile member-kind cases):
// Harness Native/Mixed/Quarantine classification and .agents sharing satisfy universal/existential root
// properties for every subset of the 5 root kinds; buildSkillDuplicateMap produces identical status,
// harnesses, and details across every arrival-order permutation including library profile overlaps;
// and non-skill profile members never match inProfile or isWholePackMember.
test("bounded check: harness capability classification holds for every root subset over the 5 root kinds (128 cases) plus empty-root fallbacks (6 cases)", () => {
  const rootPool = [
    { id: "own", switch: "settings" as const, shared: false },
    { id: "own", switch: "folders" as const, shared: false },
    { id: "agents", switch: "settings" as const, shared: true },
    { id: "agents", switch: "folders" as const, shared: true },
    { id: "config-agents", switch: "folders" as const, shared: true },
  ];

  const LABEL_BY_MODE = { native: "Native", mixed: "Native + Quarantine", quarantine: "Quarantine" } as const;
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
        // Independent declarative invariants over the root set:
        if (roots.length === 0) {
          assert.equal(summary.mode, "quarantine", "empty roots with no native profile/restore must classify as quarantine");
        } else if (roots.every((r) => r.switch === "settings")) {
          assert.equal(summary.mode, "native", `all-settings root subset must be native (mask=${mask})`);
        } else if (roots.every((r) => r.switch === "folders")) {
          assert.equal(summary.mode, "quarantine", `all-folders root subset must be quarantine (mask=${mask})`);
        } else {
          assert.equal(summary.mode, "mixed", `heterogeneous root subset must be mixed (mask=${mask})`);
        }
        assert.equal(summary.modeLabel, LABEL_BY_MODE[summary.mode]);

        const sharedIds = new Set(roots.map((r) => r.id));
        const expectsShared = sharedIds.has("agents") || sharedIds.has("config-agents");
        assert.equal(summary.sharesAgents, expectsShared, `sharesAgents mismatch at mask=${mask}`);
        if (!expectsShared) {
          assert.equal(summary.agentsSwitchMode, null);
        } else {
          const primary = roots.find((r) => r.id === "agents") ?? roots.find((r) => r.id === "config-agents");
          assert.equal(summary.agentsSwitchMode, primary?.switch ?? null);
        }
        assert.equal(summary.detected, folderFound);
        assert.equal(summary.infinitary, infinitary);
      }
    }
  }
  assert.equal(cases, 128);

  // Empty-root fallback combinations across profile x restore (6 cases)
  let fallbacks = 0;
  for (const profile of ["none", "plugin", "copy"] as const) {
    for (const restore of ["quarantine", "journal"] as const) {
      fallbacks++;
      const summary = harnessCapabilities({ roots: [], profile, restore, folderFound: true, infinitary: false });
      const expectsNative = profile !== "none" || restore === "journal";
      assert.equal(summary.mode, expectsNative ? "native" : "quarantine");
      assert.equal(summary.sharesAgents, false);
    }
  }
  assert.equal(fallbacks, 6);
});

test("bounded check: skill duplicate map is invariant to every arrival-order permutation within same-rank buckets and matches library skills", () => {
  const installedSkill = {
    key: "installed:agents:shared-review",
    name: "shared-review",
    packId: "installed:agents",
    skill: { name: "shared-review", packId: "installed:agents" },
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

  const plannedLibSkill = {
    key: "guard-pack:skills/guard-guide",
    name: "guard-guide",
    packId: "guard-pack",
    relativePath: "skills/guard-guide",
    skill: { name: "guard-guide", packId: "guard-pack", directory: "/tmp/home/.packdeck/packs/guard-pack/skills/guard-guide" },
  } as unknown as CatalogSkill;

  const publishedLibSkill = {
    key: "review-pack:skills/review-notes",
    name: "review-notes",
    packId: "review-pack",
    relativePath: "skills/review-notes",
    skill: { name: "review-notes", packId: "review-pack" },
  } as unknown as CatalogSkill;

  const profiles: Profile[] = [
    { name: "Daily", on: true, members: [{ packId: "review-pack", skillName: "review-notes" }] },
  ];

  const mkItem = (overrides: Partial<DedupeOverlap["items"][number]> & { id: string; name: string; root: string; path: string }) => ({
    kind: "skill" as const,
    sourceKind: "root" as const,
    identity: { realPath: overrides.path, sha256: VALID_HASH, isSymlink: false },
    ...overrides,
  });

  // Three distinct active-duplicate overlaps inside the SAME activeDuplicates bucket so arrival order truly varies.
  const activeBucket: DedupeOverlap[] = [
    {
      classification: "active-duplicate",
      harness: "grok",
      kind: "skill",
      name: "shared-review",
      items: [
        mkItem({ id: "root:agents:shared-review", name: "shared-review", root: "agents", path: "/tmp/home/.agents/skills/shared-review" }),
        mkItem({ id: "published:daily:skill:shared-review", name: "shared-review", root: "published:daily", sourceKind: "profile", profileName: "Daily", path: "/tmp/grok/plugins/pd-daily/skills/shared-review" }),
      ],
      sameContent: true,
      sameRealPath: false,
      detail: "duplicate in grok plugin",
    },
    {
      classification: "active-duplicate",
      harness: "claude",
      kind: "skill",
      name: "shared-review",
      items: [
        mkItem({ id: "root:agents:shared-review", name: "shared-review", root: "agents", path: "/tmp/home/.agents/skills/shared-review" }),
        mkItem({ id: "root:claude:shared-review", name: "shared-review", root: "claude", path: "/tmp/home/.claude/skills/shared-review" }),
      ],
      sameContent: true,
      sameRealPath: false,
      detail: "duplicate in claude skills",
    },
    {
      classification: "active-duplicate",
      harness: "codex",
      kind: "skill",
      name: "shared-review",
      items: [
        mkItem({ id: "root:agents:shared-review", name: "shared-review", root: "agents", path: "/tmp/home/.agents/skills/shared-review" }),
        mkItem({ id: "root:codex:shared-review", name: "shared-review", root: "codex", path: "/tmp/home/.codex/skills/shared-review" }),
      ],
      sameContent: true,
      sameRealPath: false,
      detail: "duplicate in codex skills",
    },
  ];

  // Two shadowed overlaps for library skills: one planned (matched by directory/skillKey) and one published (no skillKey, matched via profile membership).
  const shadowBucket: DedupeOverlap[] = [
    {
      classification: "shadowed",
      harness: "claude",
      kind: "skill",
      name: "guard-guide",
      items: [
        mkItem({
          id: "profile:daily:skill:guard-pack:guard-guide",
          name: "guard-guide",
          root: "profile:daily",
          sourceKind: "profile",
          profileName: "Daily",
          skillKey: "/tmp/home/.packdeck/packs/guard-pack/skills/guard-guide",
          path: "/tmp/home/.packdeck/packs/guard-pack/skills/guard-guide",
        }),
      ],
      sameContent: true,
      sameRealPath: false,
      detail: "planned profile shadow",
    },
    {
      classification: "shadowed",
      harness: "grok",
      kind: "skill",
      name: "review-notes",
      items: [
        mkItem({
          id: "published:daily:skill:review-notes",
          name: "review-notes",
          root: "published:daily",
          sourceKind: "profile",
          profileName: "Daily",
          path: "/tmp/home/.grok/plugins/pd-daily/skills/review-notes",
        }),
      ],
      sameContent: true,
      sameRealPath: false,
      detail: "published profile shadow",
    },
  ];

  const permute = <T,>(arr: T[]): T[][] =>
    arr.length <= 1 ? [arr] : arr.flatMap((x, i) => permute([...arr.slice(0, i), ...arr.slice(i + 1)]).map((r) => [x, ...r]));

  const activePerms = permute(activeBucket);
  const shadowPerms = permute(shadowBucket);
  assert.equal(activePerms.length, 6);
  assert.equal(shadowPerms.length, 2);

  let baselineInstalled: ReturnType<Map<string, unknown>["get"]> | undefined;
  let totalPermutations = 0;
  for (const activeOrder of activePerms) {
    for (const shadowOrder of shadowPerms) {
      totalPermutations++;
      const report: DedupeReport = {
        grokMode: "smart-omission",
        clean: false,
        zeroActiveDuplicates: false,
        harnesses: [],
        activeDuplicates: activeOrder,
        shadowed: shadowOrder,
        symlinkAliases: [],
        omissions: [],
        grokFallbacks: [],
        warnings: [],
      };
      const map = buildSkillDuplicateMap(report, [installedSkill, plannedLibSkill, publishedLibSkill], profiles);
      const installedStatus = map.get(installedSkill.key);
      assert.ok(installedStatus);
      assert.equal(installedStatus.status, "active-duplicate");
      assert.deepEqual(installedStatus.harnesses, ["claude", "codex", "grok"]);
      assert.equal(
        installedStatus.detail,
        "duplicate in claude skills; duplicate in codex skills; duplicate in grok plugin",
        "same-rank detail joining must be sorted and invariant to arrival order",
      );
      if (!baselineInstalled) baselineInstalled = installedStatus;
      else assert.deepEqual(installedStatus, baselineInstalled);

      // Library skills must match both planned (directory/skillKey) and published (profileName + profiles) overlaps
      const plannedStatus = map.get(plannedLibSkill.key);
      assert.ok(plannedStatus, "planned library skill overlap must match");
      assert.equal(plannedStatus.status, "shadowed");
      assert.deepEqual(plannedStatus.harnesses, ["claude"]);

      const publishedStatus = map.get(publishedLibSkill.key);
      assert.ok(publishedStatus, "published library skill overlap without skillKey must match via profile membership");
      assert.equal(publishedStatus.status, "shadowed");
      assert.deepEqual(publishedStatus.harnesses, ["grok"]);
    }
  }
  assert.equal(totalPermutations, 12);
});

// User request (PACK-573's plan: Skills opens at once, and nothing on the screen changes): the lookup marks exactly the
// skills that comparing every skill with every overlap would mark. The expected marks follow the rule itself, pair by pair.
const pathParts = (value: string) => value.toLowerCase().split(/[\\/]+/).filter(Boolean);

function isInside(folder: string | undefined, target: string | undefined): boolean {
  const outer = pathParts(folder ?? ""), inner = pathParts(target ?? "");
  return outer.length > 0 && outer.every((part, index) => inner[index] === part);
}

function standsFor(item: DedupeOverlap["items"][number], skill: CatalogSkill, profiles: Profile[]): boolean {
  const sameName = item.name.toLowerCase() === skill.name.toLowerCase();
  if (item.kind !== "skill") return false;
  if (skill.installed) return isInside(skill.installed.directory, item.path) || (sameName && item.root === skill.installed.rootId);
  if (item.sourceKind !== "profile") return false;
  if (isInside(skill.skill.directory, item.path) || isInside(skill.skill.directory, item.skillKey)) return true;
  const planned = item.id.startsWith("profile:") && item.id.includes(`:skill:${skill.packId}:`);
  const held = profiles.some((profile) => profile.name === item.profileName && profile.members.some((member) =>
    (member.kind ?? "skill") === "skill" && member.packId === skill.packId && [undefined, skill.name].includes(member.skillName)));
  return sameName && (planned || held);
}

function expectedMarks(overlaps: DedupeOverlap[], skills: CatalogSkill[], profiles: Profile[]) {
  return new Map(skills.flatMap((skill) => {
    const own = overlaps.filter((overlap) => overlap.kind === "skill" && overlap.items.some((item) => standsFor(item, skill, profiles)));
    const status = (["active-duplicate", "shadowed", "symlink-alias"] as const).find((each) => own.some((overlap) => overlap.classification === each));
    if (!status) return [];
    const details = new Set(own.filter((overlap) => overlap.classification === status && overlap.detail).map((overlap) => overlap.detail));
    return [[skill.key, { status, harnesses: [...new Set(own.map((overlap) => overlap.harness))].sort(), ...(details.size ? { detail: [...details].sort().join("; ") } : {}) }]];
  }));
}

const reportOf = (overlaps: DedupeOverlap[]): DedupeReport => ({
  grokMode: "smart-omission", clean: false, zeroActiveDuplicates: false, harnesses: [], omissions: [], grokFallbacks: [], warnings: [],
  activeDuplicates: overlaps.filter((overlap) => overlap.classification === "active-duplicate"),
  shadowed: overlaps.filter((overlap) => overlap.classification === "shadowed"),
  symlinkAliases: overlaps.filter((overlap) => overlap.classification === "symlink-alias"),
});

const overlapOf = (items: Array<DedupeOverlap["items"][number]>, overrides: Partial<DedupeOverlap> = {}) => ({
  classification: "shadowed", harness: "claude", kind: "skill", name: "review", sameContent: true, sameRealPath: false, detail: "", ...overrides, items,
}) as DedupeOverlap;

const LIB = "/home/me/.packdeck/packs/tools/skills";
const markedSkills = [
  ...["/home/me/.agents/skills/review", "/home/me/.agents/skills/review-notes", "C:\\Users\\Me\\.agents\\skills\\Review\\", "/home/me/.agents/skills", ""].flatMap((directory) =>
    ["agents", "claude"].flatMap((rootId) => ["review", "Review", "notes"].map((name) => ({ name, packId: `installed:${rootId}`, skill: { name }, installed: { rootId, directory } })))),
  ...[`${LIB}/review`, `${LIB}/Review/`, `${LIB}/review-notes`, undefined].flatMap((directory) =>
    ["tools", "more-tools"].flatMap((packId) => ["review", "Review", "notes"].map((name) => ({ name, packId, skill: { name, directory } })))),
].map((skill, index) => ({ ...skill, key: `skill-${index}` }) as unknown as CatalogSkill);
const markedProfiles: Profile[] = [
  { name: "Daily", on: true, members: [{ packId: "tools", skillName: "review" }, { packId: "more-tools", kind: "hook", memberId: "hook-1" }] },
  { name: "Whole", on: true, members: [{ packId: "more-tools" }] },
];

test("bounded check: one overlap item marks exactly the skills it stands for, over every combination of the listed folders, roots, names, ids and profiles (5,616 items, 54 skills)", () => {
  let items = 0;
  const marked = new Set<string>();
  for (const kind of ["skill", "hook"] as const) for (const sourceKind of ["root", "profile"] as const)
  for (const root of ["agents", "claude", "profile:daily"]) for (const name of ["review", "REVIEW", "other"])
  for (const id of ["root:agents:review", "profile:daily:skill:tools:review", "published:daily:skill:tools:review"])
  for (const profileName of [undefined, "Daily", "Whole", "Gone"].slice(0, sourceKind === "root" ? 1 : 4))
  for (const skillKey of [undefined, `${LIB}/review`, `${LIB}/REVIEW/SKILL.md`].slice(0, sourceKind === "root" ? 1 : 3))
  for (const target of ["/home/me/.agents/skills/review", "/home/me/.agents/skills/Review/docs/SKILL.md", "/home/me/.agents/skills/review-notes/", "c:/users/me/.agents/skills/review", "/home/me/.agents", `${LIB}/review/SKILL.md`, "/elsewhere/review", ""]) {
    items++;
    const item = { id, kind, name, root, sourceKind, profileName, skillKey, path: target, identity: { realPath: target, sha256: VALID_HASH, isSymlink: false } };
    const expected = expectedMarks([overlapOf([item])], markedSkills, markedProfiles);
    const actual = buildSkillDuplicateMap(reportOf([overlapOf([item])]), markedSkills, markedProfiles);
    assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].sort(), JSON.stringify(item));
    for (const key of expected.keys()) marked.add(key);
  }
  assert.equal(items, 5_616);
  assert.deepEqual([true, false].map((installed) => markedSkills.some((skill) => marked.has(skill.key) && Boolean(skill.installed) === installed)), [true, true], "the cases mark installed and library skills");
});

test("bounded check: a skill's mark takes its gravest overlap's status and details and every overlap's agent, over every ordered pair of the listed overlaps (5,184 pairs)", () => {
  const item = (root: string, name: string, sourceKind: "root" | "profile" = "root") => ({
    id: `profile:daily:skill:tools:${name}`, kind: "skill" as const, name, root, sourceKind, path: `/elsewhere/${root}/${name}`,
    identity: { realPath: null, sha256: VALID_HASH, isSymlink: false },
  });
  const pairs = [[item("agents", "review"), item("claude", "review")], [item("agents", "review"), item("agents", "Review")], [item("claude", "notes"), item("profile:daily", "review", "profile")]];
  const overlaps = (["active-duplicate", "shadowed", "symlink-alias"] as const).flatMap((classification) => (["claude", "codex"] as const).flatMap((harness) =>
    ["", "same files"].flatMap((detail) => (["skill", "hook"] as const).flatMap((kind) => pairs.map((items) => overlapOf(items, { classification, harness, kind, detail: detail && `${detail} in ${harness}` }))))));
  let cases = 0;
  for (const first of overlaps) for (const second of overlaps) {
    cases++;
    const actual = buildSkillDuplicateMap(reportOf([first, second]), markedSkills, markedProfiles);
    assert.deepEqual(new Map([...actual].sort()), new Map([...expectedMarks([first, second], markedSkills, markedProfiles)].sort()));
  }
  assert.equal(cases, 5_184);
});

test("bounded check: hook and agent profile members never falsely satisfy skill inProfile or whole-pack checks (24 cases)", () => {
  const memberKinds = [undefined, "skill", "hook", "agent"] as const;
  const skillNames = [undefined, "guard-guide", "other-skill"] as const;
  const packIds = ["guard-pack", "other-pack"] as const;

  let cases = 0;
  for (const kind of memberKinds) {
    for (const skillName of skillNames) {
      for (const packId of packIds) {
        cases++;
        const member: Member = {
          packId,
          ...(kind ? { kind } : {}),
          ...(skillName ? { skillName } : {}),
          ...(kind === "hook" || kind === "agent" ? { memberId: `${kind}-1`, memberName: "guard" } : {}),
        };
        const profile: Profile = { name: "Daily", on: true, members: [member] };
        const isSkillKind = !kind || kind === "skill";
        const expectedWhole = isSkillKind && !skillName;
        const expectedInProfile = isSkillKind && packId === "guard-pack" && (!skillName || skillName === "guard-guide");

        assert.equal(isWholePackMember(member), expectedWhole, `whole-pack mismatch at case #${cases}`);
        assert.equal(inProfile(profile, "guard-pack", "guard-guide"), expectedInProfile, `inProfile mismatch at case #${cases}`);
      }
    }
  }
  assert.equal(cases, 24);
});

// User request (fewer controls on Skills; VISION.md keeps Hooks visible) and its approved plan (one button for each type
// the person has): only an empty type other than Skills and Hooks, not open and with no failure to report, has no button.
// How many plugins and instruction files there are can be unknown, and an unknown number is not an empty type.
test("bounded check: only an empty type other than Skills and Hooks, not open and with no failure to report, has no button (322 cases)", () => {
  const tabs: HubTab[] = ["skills", "hooks", "agents", "mcp", "commands", "native-plugins", "instructions"];
  let cases = 0;
  const hidden = new Set<string>();
  for (const id of tabs) for (const open of tabs) for (const entries of id === "native-plugins" || id === "instructions" ? [null, 0, 1, 40] : [0, 1, 40]) for (const failed of [false, true]) {
    cases++;
    if (!hubTabShown(id, entries, open, failed)) hidden.add(`${id} ${entries} while ${open}${failed ? ", failed" : ""}`);
  }
  const expected = ["agents", "mcp", "commands", "native-plugins", "instructions"].flatMap((id) => tabs.filter((open) => open !== id).map((open) => `${id} 0 while ${open}`));
  assert.deepEqual([...hidden].sort(), expected.sort());
  assert.equal(cases, 322);
});

// User request (fewer controls on Skills): a skill's agent buttons leave its card, so the card itself must name every
// agent that does not do what the skill's one switch shows.
test("bounded check: a skill names an agent exactly when that agent does not follow the skill's switch (48 cases)", () => {
  // What each status means beside a switch that is on, and beside one that is off.
  const follows: Record<HarnessSkillStateKind, { on: boolean; off: boolean }> = {
    "on": { on: true, off: false },
    "off-packdeck": { on: false, off: true },
    "quarantined": { on: false, off: true },
    "off-external": { on: false, off: false },
    "custom-external": { on: false, off: false },
    "read-only": { on: false, off: false },
  };
  let cases = 0;
  for (const status of Object.keys(follows) as HarnessSkillStateKind[]) for (const isOn of [true, false]) for (const canToggle of [true, false]) for (const kept of [true, false]) {
    cases++;
    const state: HarnessSkillState = { harness: "codex", status, canToggle };
    const locked = status === "read-only" && !isOn && !canToggle;
    assert.equal(followsSwitch({ isOn, canToggle, kept: kept ? ["codex"] : ["grok"] }, state), !kept && (locked || follows[status][isOn ? "on" : "off"]),
      `${status}, switch ${isOn ? "on" : "off"}, ${canToggle ? "switchable" : "locked"}, ${kept ? "kept on" : "not kept"}`);
  }
  assert.equal(cases, 48);
});
