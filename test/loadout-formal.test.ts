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

test("property check: prompt vs config totals stay separated, hooks combine, different-content profile skills duplicate, and order never changes results (200 seeded cases)", () => {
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

test("property check: computeProfileImpact matches brute-force projected minus baseline deltas (100 seeded cases)", () => {
  const rand = rng(0x4c4f4144); // "LOAD"
  for (let trial = 0; trial < 100; trial++) {
    const base: RawLoadoutEntry[] = [];
    const baseCount = Math.floor(rand() * 4);
    for (let i = 0; i < baseCount; i++) base.push(makeEntry(rand, i, "base"));

    const prof: RawLoadoutEntry[] = [];
    const profCount = 1 + Math.floor(rand() * 5);
    for (let i = 0; i < profCount; i++) {
      prof.push({ ...makeEntry(rand, i, "prof"), scope: "profile", precedenceRank: 40 });
    }

    const withEntries = resolveLoadoutEntries([...base, ...prof]);
    const withoutEntries = resolveLoadoutEntries(base);
    const withTotals = summarizeLoadoutEntries(withEntries);
    const withoutTotals = summarizeLoadoutEntries(withoutEntries);

    const turnOff = computeProfileImpact("P", true, withEntries, withTotals, withoutEntries, withoutTotals);
    const turnOn = computeProfileImpact("P", false, withoutEntries, withoutTotals, withEntries, withTotals);

    assert.equal(turnOff.deltaLoadedCount, withoutTotals.loaded - withTotals.loaded);
    assert.equal(turnOff.deltaDescriptionBytes, withoutTotals.descriptionBytes - withTotals.descriptionBytes);
    assert.equal(turnOff.deltaDescriptionTokens, withoutTotals.descriptionTokens - withTotals.descriptionTokens);
    assert.equal(turnOff.projectedLoadedCount, withoutTotals.loaded);
    assert.equal(turnOn.deltaLoadedCount, -turnOff.deltaLoadedCount || 0);
    assert.equal(turnOn.deltaDescriptionBytes, -turnOff.deltaDescriptionBytes || 0);
    assert.equal(turnOn.addedItems - turnOn.removedItems, turnOn.deltaLoadedCount - (turnOn.unshadowed - turnOn.newlyShadowed));
  }
});
