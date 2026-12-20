import assert from "node:assert/strict";
import test from "node:test";
import {
  computeProfileImpact,
  estimateTokens,
  resolveLoadoutEntries,
  summarizeLoadoutEntries,
  type LoadoutItemKind,
  type LoadoutScope,
  type RawLoadoutEntry,
} from "../src/loadout.ts";

// Deterministic Mulberry32 PRNG for reproducible property checks (no external dependency).
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const perm of permutations(rest)) out.push([items[i], ...perm]);
  }
  return out;
}

const KINDS: LoadoutItemKind[] = ["skill", "hook", "agent", "mcp", "command"];
const SCOPES: LoadoutScope[] = ["policy", "workspace", "installed", "profile"];

function makeEntry(rand: () => number, idx: number, idPrefix = "e"): RawLoadoutEntry {
  const kind = KINDS[Math.floor(rand() * KINDS.length)];
  const scope = SCOPES[Math.floor(rand() * SCOPES.length)];
  const name = `item-${Math.floor(rand() * 4)}`;
  const rank = [0, 10, 15, 25, 40][Math.floor(rand() * 5)];
  const eligible = rand() > 0.25;
  const descBytes = Math.floor(rand() * 400);
  const fileBytes = descBytes + Math.floor(rand() * 800);
  const ineligibleChoices = ["disabled", "needs-approval", "refused"] as const;
  return {
    id: `${idPrefix}-${idx}`,
    identityKey: `${kind}:${name}`,
    kind,
    name,
    scope,
    sourceLabel: `${scope}/root-${rank}/${idPrefix}-${idx}`,
    sourcePath: `/${scope}/root-${rank}/${idPrefix}-${idx}`,
    rootId: `${scope}-${rank}`,
    precedenceRank: rank,
    eligible,
    ...(!eligible ? { ineligibleResolution: ineligibleChoices[Math.floor(rand() * ineligibleChoices.length)] } : {}),
    contentHash: rand() > 0.5 ? "same-hash" : `hash-${idx}`,
    costKind: kind === "mcp" || kind === "hook" ? "config-metadata" : "prompt-description",
    descriptionBytes: descBytes,
    descriptionTokens: estimateTokens(descBytes),
    totalFileBytes: fileBytes,
    totalFileTokens: estimateTokens(fileBytes),
    costSource: "test",
    reloadStatus: "Current",
  };
}

test("bounded check: all 24 permutations follow Claude Code skill precedence (installed beats workspace beats profile) and ineligible never shadows", () => {
  const items: RawLoadoutEntry[] = [
    {
      id: "personal", identityKey: "skill:shared", kind: "skill", name: "shared", scope: "installed",
      sourceLabel: "claude/shared", sourcePath: "/home/.claude/skills/shared", rootId: "claude",
      precedenceRank: 15, eligible: true, contentHash: "same", costKind: "prompt-description",
      descriptionBytes: 40, descriptionTokens: 10, totalFileBytes: 120, totalFileTokens: 30,
      costSource: "name + description", reloadStatus: "next session",
    },
    {
      id: "project", identityKey: "skill:shared", kind: "skill", name: "shared", scope: "workspace",
      sourceLabel: ".claude/skills/shared", sourcePath: "/ws/.claude/skills/shared", rootId: "ws:.claude",
      precedenceRank: 25, eligible: true, contentHash: "same", costKind: "prompt-description",
      descriptionBytes: 80, descriptionTokens: 20, totalFileBytes: 200, totalFileTokens: 50,
      costSource: "name + description", reloadStatus: "next session",
    },
    {
      id: "prof", identityKey: "skill:shared", kind: "skill", name: "shared", scope: "profile",
      sourceLabel: "profile:P1", sourcePath: "/lib/p1/shared", rootId: "profile:P1",
      precedenceRank: 40, eligible: true, contentHash: "same", costKind: "prompt-description",
      descriptionBytes: 60, descriptionTokens: 15, totalFileBytes: 160, totalFileTokens: 40,
      costSource: "name + description", reloadStatus: "next session",
    },
    {
      id: "blocked", identityKey: "skill:shared", kind: "skill", name: "shared", scope: "policy",
      sourceLabel: "policy:blocked", sourcePath: "/policy/shared", rootId: "policy",
      precedenceRank: 0, eligible: false, ineligibleResolution: "refused", contentHash: "other", costKind: "prompt-description",
      descriptionBytes: 100, descriptionTokens: 25, totalFileBytes: 240, totalFileTokens: 60,
      costSource: "name + description", reloadStatus: "refused",
    },
  ];

  const perms = permutations(items);
  assert.equal(perms.length, 24);
  const baseline = resolveLoadoutEntries(perms[0]);
  const baseTotals = summarizeLoadoutEntries(baseline);
  assert.equal(baseline.find((e) => e.id === "personal")?.resolution, "active");
  assert.equal(baseline.find((e) => e.id === "project")?.resolution, "shadowed");
  assert.equal(baseline.find((e) => e.id === "prof")?.resolution, "shadowed");
  assert.equal(baseline.find((e) => e.id === "blocked")?.resolution, "refused");
  assert.equal(baseTotals.descriptionBytes, 40);
  assert.equal(baseTotals.descriptionTokens, 10);

  for (const perm of perms) {
    const res = resolveLoadoutEntries(perm);
    assert.deepEqual(res, baseline);
    assert.deepEqual(summarizeLoadoutEntries(res), baseTotals);
  }
});

test("property check: prompt vs config totals stay separated, hooks never shadow, and order never changes results (200 seeded cases)", () => {
  const rand = rng(0x5041434b); // "PACK"
  for (let trial = 0; trial < 200; trial++) {
    const count = 1 + Math.floor(rand() * 12);
    const items: RawLoadoutEntry[] = [];
    for (let i = 0; i < count; i++) items.push(makeEntry(rand, i));

    const resolved = resolveLoadoutEntries(items);
    const totals = summarizeLoadoutEntries(resolved);

    const shuffled = [...items];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    assert.deepEqual(resolveLoadoutEntries(shuffled), resolved);

    assert.equal(totals.loaded, totals.active + totals.duplicate);

    const activePrompt = resolved.filter((e) => e.activeOnSession && e.costKind === "prompt-description");
    const activeConfig = resolved.filter((e) => e.activeOnSession && e.costKind === "config-metadata");
    assert.equal(totals.loaded, activePrompt.length + activeConfig.length);
    assert.equal(totals.descriptionBytes, activePrompt.reduce((s, e) => s + e.descriptionBytes, 0));
    assert.equal(totals.descriptionTokens, activePrompt.reduce((s, e) => s + e.descriptionTokens, 0));
    assert.equal(totals.configOnlyBytes, activeConfig.reduce((s, e) => s + e.descriptionBytes, 0));
    assert.equal(totals.configOnlyTokens, activeConfig.reduce((s, e) => s + e.descriptionTokens, 0));

    const kindList = Object.values(totals.byKind);
    assert.equal(kindList.reduce((s, b) => s + b.loaded, 0), totals.loaded);
    assert.equal(kindList.reduce((s, b) => s + b.descriptionBytes, 0), totals.descriptionBytes);
    assert.equal(kindList.reduce((s, b) => s + b.configOnlyBytes, 0), totals.configOnlyBytes);

    for (const out of resolved) {
      if (out.kind === "hook" && out.resolution === "shadowed") {
        assert.fail("Hooks must combine across roots and never be shadowed");
      }
      if (!items.find((r) => r.id === out.id)!.eligible) {
        assert.equal(out.activeOnSession, false);
        assert.ok(!resolved.some((e) => e.winnerId === out.id));
      }
      if (out.resolution === "shadowed") {
        const winner = resolved.find((e) => e.id === out.winnerId);
        assert.ok(winner && winner.resolution === "active");
        assert.ok(winner.precedenceRank < out.precedenceRank);
      }
    }
  }
});

test("property check: profile flip matches independent recomputation, shared same-content profile skill stays loaded when one profile flips off, and hooks combine (100 seeded cases)", () => {
  const rand = rng(0x4c4f4144); // "LOAD"
  for (let trial = 0; trial < 100; trial++) {
    const base: RawLoadoutEntry[] = [];
    const baseCount = Math.floor(rand() * 4);
    for (let i = 0; i < baseCount; i++) base.push(makeEntry(rand, i, "base"));

    // Guarantee a realistic shared skill across profile A and profile B, a unique skill in A, and an approved hook in A.
    const sharedSkill = (profile: string, contentHash: string): RawLoadoutEntry => ({
      id: `${profile}:shared`,
      identityKey: "skill:shared-across-profiles",
      kind: "skill",
      name: "shared-across-profiles",
      scope: "profile",
      sourceLabel: `profile:${profile}`,
      sourcePath: `/lib/${profile}/shared`,
      rootId: `profile:${profile}`,
      precedenceRank: 40,
      eligible: true,
      contentHash,
      costKind: "prompt-description",
      descriptionBytes: 60,
      descriptionTokens: estimateTokens(60),
      totalFileBytes: 120,
      totalFileTokens: estimateTokens(120),
      costSource: "name + description",
      reloadStatus: "Current",
    });
    const uniqueSkillA: RawLoadoutEntry = {
      id: "A:unique",
      identityKey: "skill:unique-a",
      kind: "skill",
      name: "unique-a",
      scope: "profile",
      sourceLabel: "profile:A",
      sourcePath: "/lib/A/unique",
      rootId: "profile:A",
      precedenceRank: 40,
      eligible: true,
      contentHash: "unique-a-hash",
      costKind: "prompt-description",
      descriptionBytes: 80,
      descriptionTokens: estimateTokens(80),
      totalFileBytes: 160,
      totalFileTokens: estimateTokens(160),
      costSource: "name + description",
      reloadStatus: "Current",
    };
    const hookA: RawLoadoutEntry = {
      id: "A:hook",
      identityKey: "hook:posttooluse:write:command:node",
      kind: "hook",
      name: "PostToolUse (Write) · node",
      scope: "profile",
      sourceLabel: "profile:A",
      sourcePath: "/lib/A/hooks.json",
      rootId: "profile:A",
      precedenceRank: 40,
      eligible: true,
      contentHash: "hook-hash",
      costKind: "config-metadata",
      descriptionBytes: 24,
      descriptionTokens: estimateTokens(24),
      totalFileBytes: 24,
      totalFileTokens: estimateTokens(24),
      costSource: "config-only",
      reloadStatus: "Current",
    };
    const baseHook: RawLoadoutEntry = {
      ...hookA,
      id: "base:hook",
      scope: "installed",
      sourceLabel: "claude/settings.json",
      rootId: "claude",
      precedenceRank: 20,
    };

    const sameHash = rand() > 0.5;
    const profA = [sharedSkill("A", "shared-hash"), uniqueSkillA, hookA];
    const profB = [sharedSkill("B", sameHash ? "shared-hash" : "other-shared-hash")];
    const baseWithHook = rand() > 0.5 ? [...base, baseHook] : base;

    const withEntries = resolveLoadoutEntries([...baseWithHook, ...profB, ...profA]);
    const withoutEntries = resolveLoadoutEntries([...baseWithHook, ...profB]);
    const withTotals = summarizeLoadoutEntries(withEntries);
    const withoutTotals = summarizeLoadoutEntries(withoutEntries);

    const turnOffA = computeProfileImpact("A", true, withEntries, withTotals, withoutEntries, withoutTotals);

    // Turning A off must keep profile B's shared skill loaded on session.
    const survivingShared = withoutEntries.find((e) => e.id === "B:shared");
    assert.ok(survivingShared && survivingShared.activeOnSession, "Profile B shared skill must remain active after A turns off");

    // Unique skill A (80 B / 20 tok) and hook A (config-only, 0 prompt tok) both leave; hook never shadows base hook.
    assert.equal(withoutEntries.some((e) => e.id === "A:unique"), false);
    assert.equal(withoutEntries.some((e) => e.id === "A:hook"), false);
    assert.equal(withEntries.find((e) => e.id === "A:hook")?.activeOnSession, true);

    // Independent expected active count from entry list (never repeating computeProfileImpact's subtraction).
    const activeBefore = withEntries.filter((e) => e.activeOnSession).length;
    const activeAfter = withoutEntries.filter((e) => e.activeOnSession).length;
    assert.equal(turnOffA.projectedLoadedCount, activeAfter);
    assert.equal(turnOffA.deltaLoadedCount, activeAfter - activeBefore);

    // Both profiles sit at rank 40 (separate staged plugins), so both count as loaded duplicates until one turns off;
    // when a lower-precedence root holds the same hash, A's copy is shadowed so turning A off removes only unique-a + hook-a.
    const lowerShared = baseWithHook.find((e) => e.identityKey === "skill:shared-across-profiles" && e.eligible && e.precedenceRank < 40);
    if (!lowerShared) {
      assert.equal(turnOffA.deltaDescriptionBytes, -140);
      assert.equal(turnOffA.deltaLoadedCount, -3);
      assert.equal(survivingShared?.resolution, "active");
    } else if (lowerShared.contentHash === "shared-hash") {
      assert.equal(turnOffA.deltaDescriptionBytes, -80);
      assert.equal(turnOffA.deltaLoadedCount, -2);
    }
  }
});

test("different-content profile skill sharing a name with an installed skill stays duplicate and active", () => {
  const installed: RawLoadoutEntry = {
    id: "inst:diff",
    identityKey: "skill:diff-skill",
    kind: "skill",
    name: "diff-skill",
    scope: "installed",
    sourceLabel: "claude/diff-skill",
    sourcePath: "/home/.claude/skills/diff-skill",
    rootId: "claude",
    precedenceRank: 15,
    eligible: true,
    contentHash: "installed-hash",
    costKind: "prompt-description",
    descriptionBytes: 40,
    descriptionTokens: 10,
    totalFileBytes: 100,
    totalFileTokens: 25,
    costSource: "name + description",
    reloadStatus: "Current",
  };
  const profileCopy: RawLoadoutEntry = {
    ...installed,
    id: "prof:diff",
    scope: "profile",
    sourceLabel: "profile:P1",
    sourcePath: "/lib/p1/diff-skill",
    rootId: "profile:P1",
    precedenceRank: 40,
    contentHash: "different-profile-hash",
  };
  const resolved = resolveLoadoutEntries([installed, profileCopy]);
  assert.equal(resolved.find((e) => e.id === "inst:diff")?.resolution, "active");
  assert.equal(resolved.find((e) => e.id === "prof:diff")?.resolution, "duplicate");
  assert.equal(resolved.find((e) => e.id === "prof:diff")?.activeOnSession, true);
  assert.equal(summarizeLoadoutEntries(resolved).loaded, 2);
});
