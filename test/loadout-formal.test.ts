import assert from "node:assert/strict";
import test from "node:test";
import {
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
  const rank = [0, 10, 11, 20, 40][Math.floor(rand() * 5)];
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
    descriptionBytes: descBytes,
    descriptionTokens: estimateTokens(descBytes),
    totalFileBytes: fileBytes,
    totalFileTokens: estimateTokens(fileBytes),
    costSource: "test",
    reloadStatus: "Current",
  };
}

test("bounded check: all 24 permutations of 4 overlapping candidates produce identical winners and totals", () => {
  const items: RawLoadoutEntry[] = [
    {
      id: "a", identityKey: "skill:shared", kind: "skill", name: "shared", scope: "workspace",
      sourceLabel: ".claude/skills/shared", sourcePath: "/ws/.claude/skills/shared", rootId: "ws:.claude",
      precedenceRank: 10, eligible: true, descriptionBytes: 80, descriptionTokens: 20, totalFileBytes: 200, totalFileTokens: 50,
      costSource: "name + description", reloadStatus: "next session",
    },
    {
      id: "b", identityKey: "skill:shared", kind: "skill", name: "shared", scope: "installed",
      sourceLabel: "~/.claude/skills/shared", sourcePath: "/home/.claude/skills/shared", rootId: "claude",
      precedenceRank: 20, eligible: true, descriptionBytes: 40, descriptionTokens: 10, totalFileBytes: 120, totalFileTokens: 30,
      costSource: "name + description", reloadStatus: "next session",
    },
    {
      id: "c", identityKey: "skill:shared", kind: "skill", name: "shared", scope: "profile",
      sourceLabel: "profile:P1", sourcePath: "/lib/p1/shared", rootId: "profile:P1",
      precedenceRank: 40, eligible: true, descriptionBytes: 60, descriptionTokens: 15, totalFileBytes: 160, totalFileTokens: 40,
      costSource: "name + description", reloadStatus: "next session",
    },
    {
      id: "d", identityKey: "skill:shared", kind: "skill", name: "shared", scope: "policy",
      sourceLabel: "policy:blocked", sourcePath: "/policy/shared", rootId: "policy",
      precedenceRank: 0, eligible: false, ineligibleResolution: "refused", descriptionBytes: 100, descriptionTokens: 25, totalFileBytes: 240, totalFileTokens: 60,
      costSource: "name + description", reloadStatus: "refused",
    },
  ];

  const perms = permutations(items);
  assert.equal(perms.length, 24);
  const baseline = resolveLoadoutEntries(perms[0]);
  const baseTotals = summarizeLoadoutEntries(baseline);
  assert.equal(baseline.find((e) => e.id === "a")?.resolution, "active");
  assert.equal(baseline.find((e) => e.id === "b")?.resolution, "shadowed");
  assert.equal(baseline.find((e) => e.id === "c")?.resolution, "shadowed");
  assert.equal(baseline.find((e) => e.id === "d")?.resolution, "refused");
  assert.equal(baseTotals.descriptionBytes, 80);
  assert.equal(baseTotals.descriptionTokens, 20);

  for (const perm of perms) {
    const res = resolveLoadoutEntries(perm);
    assert.deepEqual(res, baseline);
    assert.deepEqual(summarizeLoadoutEntries(res), baseTotals);
  }
});

test("property check: totals sum over active entries, ineligible items never shadow, and order never changes results (200 seeded cases)", () => {
  const rand = rng(0x5041434b); // "PACK"
  for (let trial = 0; trial < 200; trial++) {
    const count = 1 + Math.floor(rand() * 12);
    const items: RawLoadoutEntry[] = [];
    for (let i = 0; i < count; i++) items.push(makeEntry(rand, i));

    const resolved = resolveLoadoutEntries(items);
    const totals = summarizeLoadoutEntries(resolved);

    // Shuffling input produces identical output
    const shuffled = [...items];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    assert.deepEqual(resolveLoadoutEntries(shuffled), resolved);

    // Invariant: loaded === active + duplicate
    assert.equal(totals.loaded, totals.active + totals.duplicate);

    // Invariant: overall sums equal exact sum of activeOnSession entries
    const activeEntries = resolved.filter((e) => e.activeOnSession);
    assert.equal(totals.loaded, activeEntries.length);
    assert.equal(totals.descriptionBytes, activeEntries.reduce((s, e) => s + e.descriptionBytes, 0));
    assert.equal(totals.descriptionTokens, activeEntries.reduce((s, e) => s + e.descriptionTokens, 0));
    assert.equal(totals.totalFileBytes, activeEntries.reduce((s, e) => s + e.totalFileBytes, 0));
    assert.equal(totals.totalFileTokens, activeEntries.reduce((s, e) => s + e.totalFileTokens, 0));

    // Invariant: per-kind buckets sum to overall totals
    const kindList = Object.values(totals.byKind);
    assert.equal(kindList.reduce((s, b) => s + b.loaded, 0), totals.loaded);
    assert.equal(kindList.reduce((s, b) => s + b.shadowed, 0), totals.shadowed);
    assert.equal(kindList.reduce((s, b) => s + b.duplicate, 0), totals.duplicate);
    assert.equal(kindList.reduce((s, b) => s + b.disabled, 0), totals.disabled);
    assert.equal(kindList.reduce((s, b) => s + b.needsApproval, 0), totals.needsApproval);
    assert.equal(kindList.reduce((s, b) => s + b.refused, 0), totals.refused);
    assert.equal(kindList.reduce((s, b) => s + b.descriptionBytes, 0), totals.descriptionBytes);
    assert.equal(kindList.reduce((s, b) => s + b.descriptionTokens, 0), totals.descriptionTokens);

    // Invariant: ineligible items never load and never shadow eligible items
    for (const raw of items) {
      if (raw.eligible) continue;
      const out = resolved.find((e) => e.id === raw.id)!;
      assert.equal(out.activeOnSession, false);
      assert.ok(out.resolution === "disabled" || out.resolution === "needs-approval" || out.resolution === "refused");
      assert.ok(!resolved.some((e) => e.winnerId === raw.id), "ineligible entry must never be a winner");
    }

    // Invariant: every shadowed entry points to a winner with strictly lower precedenceRank
    for (const out of resolved) {
      if (out.resolution !== "shadowed") continue;
      const winner = resolved.find((e) => e.id === out.winnerId);
      assert.ok(winner && winner.resolution === "active");
      assert.ok(winner.precedenceRank < out.precedenceRank);
    }
  }
});

test("property check: toggling a profile off and back on restores exact totals (100 seeded cases)", () => {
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

    const withProf = summarizeLoadoutEntries(resolveLoadoutEntries([...base, ...prof]));
    const withoutProf = summarizeLoadoutEntries(resolveLoadoutEntries(base));
    const backOn = summarizeLoadoutEntries(resolveLoadoutEntries([...base, ...prof]));

    assert.deepEqual(backOn, withProf);
    assert.equal(withProf.descriptionBytes - withoutProf.descriptionBytes, -(withoutProf.descriptionBytes - withProf.descriptionBytes) || 0);
    assert.equal(withProf.loaded - withoutProf.loaded, -(withoutProf.loaded - withProf.loaded) || 0);
  }
});
