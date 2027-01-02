import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { grokCustodyOf } from "../src/apply.ts";
import { computeBlindSpots } from "../src/blind-spots.ts";
import { openEngine } from "../src/engine.ts";
import { shellVariables } from "../src/hook-home.ts";
import { loadState, saveState } from "../src/store.ts";
import { computeTriggerTest } from "../src/trigger-test.ts";
import {
  computeLoadout,
  computeProfileImpact,
  estimateTokens,
  formatLoadoutText,
  resolveLoadoutEntries,
  summarizeLoadoutEntries,
  type LoadoutEntry,
  type LoadoutItemKind,
  type LoadoutScope,
  type RawLoadoutEntry,
} from "../src/loadout.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { scanNativePlugins } from "../src/native-plugins.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { antigravityMatcher, PARTS_RECORD } from "../src/plugin-parts.ts";
import { denyEntry, denyList, denyRead, readsEverything } from "./deny-read.ts";
import { scopeExecutableSearch, scopeHomeFolder, writeExecutableStandIn } from "./executable-stand-in.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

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
  const ineligibleChoices = ["disabled", "needs-approval", "refused", "left-out"] as const;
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

test("bounded check: all 24 permutations keep lower precedence rank active (15 beats 25 beats 40) and ineligible entries never shadow", () => {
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

test("property check: profile flip matches independent recomputation, respects lower-precedence same-hash vs different-hash roots, and combines hooks (100 seeded cases)", () => {
  const rand = rng(0x4c4f4144); // "LOAD"
  let seenNone = 0;
  let seenSameHash = 0;
  let seenDiffHash = 0;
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
    const includeBaseHook = rand() > 0.5;
    const lowerMode = trial % 3;
    const lowerShared: RawLoadoutEntry | undefined =
      lowerMode === 0
        ? undefined
        : {
            ...sharedSkill("base", lowerMode === 1 ? "shared-hash" : "base-other-hash"),
            id: "base:shared",
            scope: "installed",
            sourceLabel: "claude/shared",
            sourcePath: "/home/.claude/skills/shared",
            rootId: "claude",
            precedenceRank: 15,
          };
    const profA = [sharedSkill("A", "shared-hash"), uniqueSkillA, hookA];
    const profB = [sharedSkill("B", sameHash ? "shared-hash" : "other-shared-hash")];
    const baseEntries = [
      ...base,
      ...(includeBaseHook ? [baseHook] : []),
      ...(lowerShared ? [lowerShared] : []),
    ];

    const withEntries = resolveLoadoutEntries([...baseEntries, ...profB, ...profA]);
    const withoutEntries = resolveLoadoutEntries([...baseEntries, ...profB]);
    const withTotals = summarizeLoadoutEntries(withEntries);
    const withoutTotals = summarizeLoadoutEntries(withoutEntries);

    const turnOffA = computeProfileImpact("A", true, withEntries, withTotals, withoutEntries, withoutTotals);

    // Hook A loads when profile A is on and combines with any base hook instead of shadowing it.
    assert.equal(withEntries.find((e) => e.id === "A:hook")?.activeOnSession, true);
    if (includeBaseHook) {
      assert.equal(withEntries.find((e) => e.id === "base:hook")?.activeOnSession, true);
      assert.equal(withEntries.find((e) => e.id === "A:hook")?.resolution, "duplicate");
    }

    // Independent expected active count from entry list (never repeating computeProfileImpact's subtraction).
    const activeBefore = withEntries.filter((e) => e.activeOnSession).length;
    const activeAfter = withoutEntries.filter((e) => e.activeOnSession).length;
    assert.equal(turnOffA.projectedLoadedCount, activeAfter);
    assert.equal(turnOffA.deltaLoadedCount, activeAfter - activeBefore);

    const survivingShared = withoutEntries.find((e) => e.id === "B:shared");
    assert.ok(survivingShared);
    if (lowerMode === 0) {
      seenNone++;
      assert.equal(survivingShared.resolution, "active");
      assert.equal(survivingShared.activeOnSession, true);
      assert.equal(turnOffA.deltaDescriptionBytes, -140);
      assert.equal(turnOffA.deltaLoadedCount, -3);
      assert.equal(turnOffA.removedItems, 3);
    } else if (lowerMode === 1) {
      seenSameHash++;
      assert.equal(withEntries.find((e) => e.id === "A:shared")?.resolution, "shadowed");
      assert.equal(survivingShared.resolution, sameHash ? "shadowed" : "duplicate");
      assert.equal(survivingShared.activeOnSession, !sameHash);
      assert.equal(turnOffA.deltaDescriptionBytes, -80);
      assert.equal(turnOffA.deltaLoadedCount, -2);
      assert.equal(turnOffA.removedItems, 2);
    } else {
      seenDiffHash++;
      assert.equal(withEntries.find((e) => e.id === "A:shared")?.resolution, "duplicate");
      assert.equal(survivingShared.resolution, "duplicate");
      assert.equal(survivingShared.activeOnSession, true);
      assert.equal(turnOffA.deltaDescriptionBytes, -140);
      assert.equal(turnOffA.deltaLoadedCount, -3);
      assert.equal(turnOffA.removedItems, 3);
    }
  }
  assert.ok(seenNone > 0 && seenSameHash > 0 && seenDiffHash > 0);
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

// A profile switch can generate Antigravity-compatible files but does not install them (docs/plugin-parts.md).
// Matching settings or a second profile declaration is a comparison, not another session hook.
type FixtureHook = { event?: string; matcher?: string; command: string };

let restoreLoadoutPath = () => {};

function openLoadoutFixture(t: TestContext) {
  const root = scratchFolder(t, "packdeck-loadout-agy-");
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  for (const name of ["echo", "sh", "node", "true"]) writeExecutableStandIn(bin, name);
  restoreLoadoutPath();
  const restore = scopeExecutableSearch(bin);
  restoreLoadoutPath = () => {
    restore();
    restoreLoadoutPath = () => {};
  };
  t.after(() => restoreLoadoutPath());
  const homes = defaultHomes(home);
  for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(dir, { recursive: true });
  const panel = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false }));
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, "utf8");
  };
  const declared = (hooks: FixtureHook[]) => {
    const events: Record<string, unknown[]> = {};
    for (const { event = "PreToolUse", matcher, command } of hooks) {
      (events[event] ??= []).push({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command }] });
    }
    return JSON.stringify({ hooks: events }, null, 2);
  };
  return {
    homes,
    plugin,
    panel,
    write,
    declared,
    add(name: string, hooks: FixtureHook[], files: Record<string, string> = {}) {
      const pack = path.join(root, name);
      write(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version: "1.0.0" }));
      write(path.join(pack, "hooks", "hooks.json"), declared(hooks));
      for (const [file, text] of Object.entries(files)) {
        const script = path.join(pack, file);
        write(script, text);
        fs.chmodSync(script, 0o755);
      }
      panel["packdeck.add"]({ source: pack, folders: [] });
    },
    allowAll(skip?: (hook: { command?: string }) => boolean) {
      for (const hook of panel["packdeck.hooks.list"]({ sourceKind: "library" })) {
        if (skip?.(hook)) continue;
        panel["packdeck.part.allow"]({ id: hook.id, hash: hook.approvalHash! });
      }
    },
    profileOn(name = "Work") {
      panel["packdeck.profile.create"]({ name });
      for (const pack of new Set(panel["packdeck.hooks.list"]({ sourceKind: "library" }).map((h) => h.packId!))) {
        panel["packdeck.profile.add"]({ name, pack });
      }
      panel["packdeck.profile.switch"]({ name, enabled: true });
    },
  };
}

const APPLIED_HARNESSES = ["claude", "codex", "grok"] as const;
type AppliedHarness = typeof APPLIED_HARNESSES[number];

function writtenCommands(folder: string, harness: AppliedHarness): string[] {
  const file = path.join(folder, "hooks", harness === "codex" ? "codex-hooks.json" : "hooks.json");
  if (!fs.existsSync(file)) return [];
  const { hooks } = JSON.parse(fs.readFileSync(file, "utf8")) as { hooks?: Record<string, { hooks: { command: string }[] }[]> };
  return Object.values(hooks ?? {}).flatMap((groups) => groups.flatMap((group) => group.hooks.map(({ command }) => command))).sort();
}

function writtenEchoes(folder: string, harness: AppliedHarness): string[] {
  return writtenCommands(folder, harness).map((command) => command.replace(/^.*[/]echo(?:\.exe)?'? /i, "echo "));
}

// Loadout reports repeats only for matching hooks supplied together, and marks a known omission from an applied profile as Left out.
test("bounded check: Loadout counts written hooks, not every approved profile hook", (t) => {
  const { homes, panel, write, declared, add, allowAll } = openLoadoutFixture(t);
  add("alpha", [{ matcher: "Bash", command: "echo guard" }, { matcher: "Edit", command: "echo format" }]);
  add("beta", [{ matcher: "Bash", command: "echo guard" }]);
  allowAll();
  panel["packdeck.profile.create"]({ name: "Daily" });
  panel["packdeck.profile.add"]({ name: "Daily", pack: "alpha" });
  panel["packdeck.profile.add"]({ name: "Daily", pack: "beta" });
  panel["packdeck.profile.create"]({ name: "Review" });
  panel["packdeck.profile.add"]({ name: "Review", pack: "beta" });

  const claude = path.join(homes.claude, "settings.json");
  const codex = path.join(homes.codex, "hooks.json");
  const grok = path.join(homes.grok, "config.toml");
  write(grok, "[compat.claude]\nhooks = false\n");
  const rootSettings = (bash: boolean) => {
    const hooks = [{ matcher: "Edit", command: "echo format" }, ...(bash ? [{ matcher: "Bash", command: "echo guard" }] : [])];
    const settings = JSON.parse(fs.readFileSync(claude, "utf8"));
    write(claude, JSON.stringify({ ...settings, ...JSON.parse(declared(hooks)) }));
    write(codex, declared(hooks));
    const text = fs.readFileSync(grok, "utf8").replace(/\n# Fixture hooks\n[\s\S]*?\n# End fixture hooks\n/, "");
    const rows = hooks.map(({ matcher, command }) => `[[hooks.PreToolUse]]\nmatcher = "${matcher}"\ncommand = "${command}"`).join("\n");
    write(grok, `${text.trimEnd()}\n\n# Fixture hooks\n${rows}\n# End fixture hooks\n`);
  };
  write(claude, "{}");
  rootSettings(false);
  panel["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  const copy = (harness: AppliedHarness, slug: string) => path.join(harness === "grok" ? homes.grok : path.join(homes.packdeck, "generated", "marketplace"), "plugins", slug);
  const assertLoadout = (where: string, daily: string[], review: string[] | null, own: string[], leftOut: number, preview: number) => {
    const report = computeLoadout(homes, homes.packdeck);
    for (const harness of APPLIED_HARNESSES) {
      const agent = report.agents.find((item) => item.harness === harness)!;
      const description = `${harness}, ${where}`;
      const rows = agent.entries.filter((entry) => entry.kind === "hook");
      const totals = agent.totals.byKind.hook;
      const text = formatLoadoutText(report, harness);
      const dailyWritten = writtenEchoes(copy(harness, "pd-daily"), harness);
      const reviewWritten = review === null ? [] : writtenEchoes(copy(harness, "pd-review"), harness);
      assert.deepEqual(dailyWritten, daily, `${description}: Daily on disk`);
      assert.deepEqual(reviewWritten, review ?? [], `${description}: Review on disk`);
      const received = [...dailyWritten, ...reviewWritten, ...own];
      const repeats = received.length - new Set(received).size;
      assert.deepEqual([totals.loaded, totals.leftOut, totals.duplicate], [received.length, leftOut, repeats], description);
      assert.equal(totals.configOnlyBytes, rows.filter((row) => row.activeOnSession).reduce((bytes, row) => bytes + row.descriptionBytes, 0), description);
      assert.equal(rows.filter((row) => row.resolution === "left-out" && !row.activeOnSession).length, leftOut, description);
      assert.equal(rows.filter((row) => row.winnerReason?.includes("runs twice")).length, repeats, description);
      assert.equal(rows.find((row) => row.profileName === "Daily" && row.packId === "beta")?.resolution, "left-out", description);
      assert.equal(text.match(/\[LEFT OUT\]/g)?.length ?? 0, leftOut, description);
      assert.equal(text.match(/\(runs twice\)/g)?.length ?? 0, repeats, description);
      assert.equal(agent.profileImpacts.find((row) => row.name === "Review")?.projectedLoadedCount, preview, description);
    }
  };
  const guard = ["echo guard"], format = ["echo format"], both = [...format, ...guard];
  assertLoadout("one profile", guard, null, format, 2, 3);
  panel["packdeck.profile.switch"]({ name: "Review", enabled: true });
  assertLoadout("two profiles holding beta", guard, guard, format, 2, 2);
  panel["packdeck.profile.switch"]({ name: "Review", enabled: false });
  rootSettings(true);
  assertLoadout("settings hook added without Apply", guard, null, both, 2, 2);
  panel["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  assertLoadout("settings hook added, after Apply", [], null, both, 3, 2);
  rootSettings(false);
  assertLoadout("settings hook removed without Apply", [], null, format, 3, 3);
  panel["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  assertLoadout("settings hook removed, after Apply", guard, null, format, 2, 3);

  panel["packdeck.profile.create"]({ name: "Empty" });
  const pausedClaude = { ...homes, inactiveAgents: ["claude" as const] };
  const missingGrok = { ...homes, grok: path.join(homes.grok, "missing") };
  for (const [setup, harness] of [[pausedClaude, "claude"], [missingGrok, "grok"]] as const) {
    const view = computeLoadout(setup, homes.packdeck).agents.find((row) => row.harness === harness)!;
    assert.equal(view.profileImpacts.find((row) => row.name === "Empty")?.projectedLoadedCount, view.totals.loaded, `${harness} unavailable: flipping an empty profile does not add hooks from Daily`);
  }
});

test("bounded check: Loadout follows the stale profile copy installed in Codex and distinguishes unknown copies", (t) => {
  const { homes, plugin, panel, write, add, allowAll, profileOn } = openLoadoutFixture(t);
  add("guard", [{ matcher: "Bash", command: "echo guard" }]);
  allowAll();
  profileOn();
  profileOn("Second");
  const offered = path.join(path.dirname(plugin), "pd-second");
  const installed = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-second", "local");
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.cpSync(offered, installed, { recursive: true });
  const record = path.join(installed, ".packdeck-parts.json");
  const applied = JSON.parse(fs.readFileSync(record, "utf8")) as { parts: { id: string; hash: string }[] };
  assert.equal(applied.parts.length, 1);
  applied.parts[0].hash = createHash("sha256").update("prior approval of the same command").digest("hex");
  write(record, JSON.stringify(applied));
  const hookFile = path.join(installed, "hooks", "codex-hooks.json");
  fs.rmSync(path.join(offered, "hooks", "codex-hooks.json"));
  assert.deepEqual([writtenEchoes(plugin, "codex"), writtenEchoes(offered, "codex"), writtenEchoes(installed, "codex")], [["echo guard"], [], ["echo guard"]]);
  const read = () => computeLoadout(homes, homes.packdeck).agents.find((row) => row.harness === "codex")!;
  const stale = read();
  assert.deepEqual([stale.totals.loaded, stale.totals.leftOut, stale.totals.duplicate], [2, 0, 1], "both profiles supply the hook even though the offer no longer does");
  const second = () => read().entries.find((row) => row.kind === "hook" && row.profileName === "Second")!;
  assert.equal(second().activeOnSession, true);

  write(hookFile, "{ malformed");
  assert.throws(() => writtenCommands(installed, "codex"), SyntaxError);
  const assertUnconfirmed = () => {
    const row = second();
    assert.equal(row.activeOnSession, false);
    assert.notEqual(row.resolution, "left-out");
    assert.equal(row.statusDetail, "No loaded profile copy confirmed");
    const totals = read().totals.byKind.hook;
    assert.deepEqual([totals.loaded, totals.leftOut, totals.duplicate], [1, 0, 0]);
  };
  assertUnconfirmed();
  fs.rmSync(installed, { recursive: true });
  fs.rmSync(offered, { recursive: true });
  assert.equal(fs.existsSync(installed) || fs.existsSync(offered), false);
  assertUnconfirmed();
});

test("bounded check: Loadout does not count a standby hook as an unconditional repeat when Grok inherits Claude's settings", {
  skip: process.platform === "win32" && "uses an env shebang to put the pack hook on standby",
}, (t) => {
  const { homes, plugin, panel, write, declared, add, allowAll, profileOn } = openLoadoutFixture(t);
  const script = "#!/usr/bin/env node\n";
  const settings = path.join(homes.claude, "settings.json");
  const config = path.join(homes.grok, "config.toml");
  const own = path.join(homes.userHome!, "check.mjs");
  write(own, script);
  fs.chmodSync(own, 0o755);
  add("guard", [{ matcher: "Bash", command: '"${CLAUDE_PLUGIN_ROOT}/check.mjs"' }], { "check.mjs": script });
  write(settings, declared([{ matcher: "Bash", command: `"${own}"` }]));
  write(config, "");
  allowAll();
  profileOn();
  const grokCopy = path.join(homes.grok, "plugins", "pd-work");
  const standby = (folder: string, harness: "claude" | "grok") => {
    const list = writtenCommands(folder, harness);
    assert.equal(list.length, 1);
    return list[0].includes("/node\" ] && exit;");
  };
  const assertReport = (harness: "claude" | "grok", settingsHooks: number, standsBy: boolean) => {
    const report = computeLoadout(homes, homes.packdeck).agents.find((row) => row.harness === harness)!;
    assert.equal(report.entries.filter((row) => row.kind === "hook" && row.scope === "installed").length, settingsHooks);
    assert.deepEqual([report.totals.byKind.hook.leftOut, report.totals.byKind.hook.duplicate], [0, 0]);
    const packed = report.entries.find((row) => row.kind === "hook" && row.scope === "profile")!;
    assert.equal(packed.activeOnSession, true);
    assert.equal(packed.statusDetail?.includes("only if the agent cannot find node") ?? false, standsBy);
  };
  assert.equal(standby(plugin, "claude"), true);
  assert.equal(standby(grokCopy, "grok"), true);
  assertReport("claude", 1, true);
  assertReport("grok", 1, true);
  const kept = fs.readFileSync(config, "utf8");
  assert.doesNotMatch(kept, /\[compat\.claude\]/);
  write(config, `${kept.trimEnd()}\n\n[compat.claude]\nhooks = false\n`);
  assert.equal(standby(grokCopy, "grok"), true);
  assertReport("grok", 0, true);
  panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
  assert.equal(standby(grokCopy, "grok"), false);
  assertReport("grok", 0, false);
});

test("bounded check: Antigravity Loadout carries the matcher Packdeck writes and compares a pack hook against Antigravity settings without counting another installation (every one or two of 10 tools and both wildcards across 3 settings naming modes)", (t) => {
  const { homes, plugin, panel, write, declared, add, allowAll, profileOn } = openLoadoutFixture(t);
  // NotebookEdit has no Antigravity tool name, so Packdeck leaves every hook naming it out for Antigravity.
  const tools = ["Bash", "Edit", "MultiEdit", "Write", "Read", "Grep", "Glob", "WebFetch", "Task", "NotebookEdit"];
  const matchers = ["", "*", ...tools, ...tools.flatMap((first, index) => tools.slice(index + 1).map((second) => `${first}|${second}`))];
  add("guard", matchers.map((matcher, index) => ({ matcher, command: `echo hook${index}` })));
  allowAll();
  profileOn();

  // Derive every expected Antigravity matcher from the plugin hooks.json Packdeck wrote with empty settings.
  const written = new Map<string, string>();
  const rawPluginHooks = JSON.parse(fs.readFileSync(path.join(plugin, "hooks.json"), "utf8")) as Record<string, { PreToolUse: { matcher?: string; hooks: { command: string }[] }[] }>;
  for (const [partId, entry] of Object.entries(rawPluginHooks)) {
    const first = entry.PreToolUse[0];
    written.set(partId, first.matcher ?? "");
  }
  const idByIndex = new Map<number, string>();
  for (const record of panel["packdeck.hooks.list"]({ sourceKind: "library" })) {
    const idx = Number(record.command!.split("hook").at(-1));
    idByIndex.set(idx, record.id);
  }
  assert.equal(idByIndex.size, matchers.length);
  const known = (matcher: string) => !matcher.includes("NotebookEdit");
  assert.equal(written.size, matchers.filter(known).length);

  const modes: Array<{
    label: string;
    settingsMatcher: (packMatcher: string, writtenMatcher: string | undefined) => string;
    matches: (packMatcher: string) => boolean;
  }> = [
    {
      label: "Antigravity tool names with swapped * and empty",
      settingsMatcher: (packMatcher, writtenMatcher) => {
        if (writtenMatcher === undefined) return packMatcher;
        if (writtenMatcher === "") return "*";
        if (writtenMatcher === "*") return "";
        return writtenMatcher;
      },
      matches: known,
    },
    {
      label: "Claude Code tool names",
      settingsMatcher: (packMatcher) => packMatcher,
      matches: (packMatcher) => packMatcher === "" || packMatcher === "*",
    },
    {
      label: "wrong-case Antigravity tool names",
      settingsMatcher: (packMatcher, writtenMatcher) => (writtenMatcher ?? packMatcher).toUpperCase(),
      matches: (packMatcher) => packMatcher === "" || packMatcher === "*",
    },
  ];

  let checked = 0;
  for (const mode of modes) {
    write(
      path.join(homes.gemini, "hooks.json"),
      declared(matchers.map((matcher, index) => ({
        matcher: mode.settingsMatcher(matcher, written.get(idByIndex.get(index)!)),
        command: `echo hook${index}`,
      }))),
    );
    const report = computeLoadout(homes, homes.packdeck);
    const agy = report.agents.find((agent) => agent.harness === "antigravity")!;
    const profileHooks = agy.entries.filter((entry) => entry.kind === "hook" && entry.scope === "profile");
    const installedHooks = agy.entries.filter((entry) => entry.kind === "hook" && entry.scope === "installed");

    assert.equal(profileHooks.length, written.size, `included profile hooks (${mode.label})`);
    assert.equal(installedHooks.length, matchers.length, `installed hooks (${mode.label})`);
    assert.ok(installedHooks.every((entry) => entry.resolution === "active"), `installed hooks stay active (${mode.label})`);

    const byPartId = new Map(profileHooks.map((entry) => [entry.id.split(":").at(-1)!, entry]));
    let expectedMatches = 0;
    for (let index = 0; index < matchers.length; index++) {
      const packMatcher = matchers[index];
      const partId = idByIndex.get(index)!;
      const entry = byPartId.get(partId);
      if (!known(packMatcher)) {
        assert.equal(entry, undefined, `unwritten hook ${packMatcher} must be absent (${mode.label})`);
      } else {
        const expectedMatcher = written.get(partId)!;
        const shouldMatch = mode.matches(packMatcher);
        if (shouldMatch) expectedMatches++;
        assert.ok(entry, `written hook ${packMatcher} must be present (${mode.label})`);
        assert.equal(entry.matcher ?? "", expectedMatcher, `matcher for ${packMatcher} (${mode.label})`);
        assert.equal(
          entry.name,
          `PreToolUse${expectedMatcher ? ` (${expectedMatcher})` : ""} · echo`,
          `display name for ${packMatcher} (${mode.label})`,
        );
        assert.equal(
          entry.commandSummary,
          `PreToolUse${expectedMatcher ? ` [${expectedMatcher}]` : ""} echo`,
          `command summary for ${packMatcher} (${mode.label})`,
        );
        assert.equal(entry.resolution, "comparison", `resolution for ${packMatcher} (${mode.label})`);
        assert.equal(entry.activeOnSession, false);
        assert.equal(entry.match?.sourceLabel, shouldMatch ? "gemini/hooks.json" : undefined, `match for ${packMatcher} (${mode.label})`);
      }
      checked++;
    }
    assert.equal(profileHooks.filter((entry) => entry.match).length, expectedMatches, `matches (${mode.label})`);
    assert.equal(agy.totals.loaded, matchers.length);
    assert.equal(agy.totals.duplicate, 0);
  }
  assert.equal(checked, 3 * (2 + 10 + 45));
});

test("bounded check: Antigravity Loadout handles grouped tool events, bare SessionStart/Stop, unwritten hooks, unapproved hooks, disabled settings groups, same-profile Bash|Bash collapse, and leaves other agents unchanged (12 hooks across 4 settings states)", (t) => {
  const { homes, plugin, panel, write, add, allowAll, profileOn } = openLoadoutFixture(t);

  type HookCase = {
    tag: string;
    pack: "guard" | "twin";
    event: string;
    matcher?: string;
    command: string;
    writtenForAntigravity: boolean;
    unapproved?: true;
    sameProfileTwin?: true;
    claudeMatchesAntigravity: boolean;
    settingsMatcherOnAgyPass?: string;
  };
  const cases: HookCase[] = [
    { tag: "pre-bash", pack: "guard", event: "PreToolUse", matcher: "Bash", command: "echo pre-bash", writtenForAntigravity: true, claudeMatchesAntigravity: false },
    { tag: "pre-bash-twin", pack: "twin", event: "PreToolUse", matcher: "Bash|Bash", command: "echo pre-bash", writtenForAntigravity: true, sameProfileTwin: true, claudeMatchesAntigravity: false },
    { tag: "pre-bash-unapproved", pack: "guard", event: "PreToolUse", matcher: "Bash", command: "echo pre-unapproved", writtenForAntigravity: true, unapproved: true, claudeMatchesAntigravity: false },
    { tag: "post-bash", pack: "guard", event: "PostToolUse", matcher: "Bash", command: "echo post-bash", writtenForAntigravity: true, claudeMatchesAntigravity: false },
    { tag: "post-edit", pack: "guard", event: "PostToolUse", matcher: "Edit", command: "echo post-edit", writtenForAntigravity: true, claudeMatchesAntigravity: false },
    { tag: "session-plain", pack: "guard", event: "SessionStart", command: "echo session-plain", writtenForAntigravity: true, claudeMatchesAntigravity: true },
    { tag: "session-bash", pack: "guard", event: "SessionStart", matcher: "Bash", command: "echo session-bash", writtenForAntigravity: true, claudeMatchesAntigravity: false },
    { tag: "stop-plain", pack: "guard", event: "Stop", command: "echo stop-plain", writtenForAntigravity: true, claudeMatchesAntigravity: true },
    { tag: "stop-bash", pack: "guard", event: "Stop", matcher: "Bash", command: "echo stop-bash", writtenForAntigravity: true, claudeMatchesAntigravity: false },
    { tag: "pre-notebook", pack: "guard", event: "PreToolUse", matcher: "NotebookEdit", command: "echo pre-notebook", writtenForAntigravity: false, claudeMatchesAntigravity: false },
    { tag: "prompt-unsupported", pack: "guard", event: "UserPromptSubmit", command: "echo prompt-unsupported", writtenForAntigravity: false, claudeMatchesAntigravity: false },
    { tag: "glob-quoted", pack: "guard", event: "PreToolUse", matcher: "Glob", command: `echo 'say "hi"'`, writtenForAntigravity: false, claudeMatchesAntigravity: false, settingsMatcherOnAgyPass: "find_by_name" },
  ];

  add("guard", cases.filter((c) => c.pack === "guard").map(({ event, matcher, command }) => ({ event, ...(matcher !== undefined ? { matcher } : {}), command })));
  add("twin", cases.filter((c) => c.pack === "twin").map(({ event, matcher, command }) => ({ event, ...(matcher !== undefined ? { matcher } : {}), command })));
  allowAll((hook) => hook.command?.includes("pre-unapproved") ?? false);

  const idByTag = new Map<string, string>();
  for (const record of panel["packdeck.hooks.list"]({ sourceKind: "library" })) {
    const found = cases.find((c) => {
      if (record.packId !== c.pack || record.rawEvent !== c.event || (record.matcher ?? "") !== (c.matcher ?? "")) return false;
      if (c.tag === "glob-quoted") return record.command?.includes('say "hi"');
      if (c.tag === "pre-bash-twin") return record.command?.endsWith(" pre-bash");
      if (c.tag === "pre-bash-unapproved") return record.command?.endsWith(" pre-unapproved");
      return record.command?.endsWith(` ${c.tag}`);
    });
    assert.ok(found, `could not match library hook ${record.id}`);
    idByTag.set(found.tag, record.id);
  }
  assert.equal(idByTag.size, cases.length);

  profileOn();

  // Derive expected Antigravity event/matcher for each written approved hook from generated plugin hooks.json.
  const written = new Map<string, { event: string; matcher: string }>();
  const rawPluginHooks = JSON.parse(fs.readFileSync(path.join(plugin, "hooks.json"), "utf8")) as Record<string, Record<string, unknown[]>>;
  for (const [partId, eventMap] of Object.entries(rawPluginHooks)) {
    const [[event, entries]] = Object.entries(eventMap);
    const first = entries[0] as { matcher?: string; hooks?: unknown[] };
    written.set(partId, { event, matcher: Array.isArray(first.hooks) ? (first.matcher ?? "") : "" });
  }
  const matcherFor = (c: HookCase): string => {
    if (c.sameProfileTwin || c.unapproved) return written.get(idByTag.get("pre-bash")!)!.matcher;
    return written.get(idByTag.get(c.tag)!)!.matcher;
  };

  // Put Claude-form Bash hooks in Claude Code, Codex, and Grok Build settings to verify non-Antigravity agents stay unchanged.
  const bashSettingsJson = JSON.stringify({
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo pre-bash" }] }] },
  }, null, 2);
  write(path.join(homes.claude, "settings.json"), bashSettingsJson);
  write(path.join(homes.codex, "hooks.json"), bashSettingsJson);
  write(path.join(homes.grok, "config.toml"), '[[hooks.PreToolUse]]\nmatcher = "Bash"\ncommand = "echo pre-bash"\n');

  const writeAgySettings = (doc: Record<string, unknown>) => {
    write(path.join(homes.gemini, "hooks.json"), JSON.stringify(doc, null, 2));
  };
  const buildHooksDoc = (entries: Array<{ event: string; matcher?: string; command: string }>) => {
    const grouped: Record<string, unknown[]> = {};
    for (const { event, matcher, command } of entries) {
      const match = matcher ? { matcher } : {};
      const handler = { type: "command", command };
      (grouped[event] ??= []).push(
        event === "SessionStart" || event === "Stop" ? { ...match, ...handler } : { ...match, hooks: [handler] },
      );
    }
    return { hooks: grouped };
  };

  const settingsCases = cases.filter((c) => !c.sameProfileTwin);
  const states: Array<{
    label: string;
    doc: Record<string, unknown>;
    expectedMatch: (c: HookCase) => boolean;
  }> = [
    {
      label: "Antigravity settings names",
      doc: buildHooksDoc(
        settingsCases.map((c) => {
          if (c.writtenForAntigravity) {
            const m = matcherFor(c);
            return { event: c.event, ...(m ? { matcher: m } : {}), command: c.command };
          }
          return { event: c.event, ...(c.settingsMatcherOnAgyPass ?? c.matcher ? { matcher: c.settingsMatcherOnAgyPass ?? c.matcher } : {}), command: c.command };
        }),
      ),
      expectedMatch: (c) => c.writtenForAntigravity && !c.unapproved,
    },
    {
      label: "Claude Code settings names",
      doc: buildHooksDoc(
        settingsCases.map((c) => ({
          event: c.event,
          ...(c.tag === "stop-bash" ? { matcher: "run_command" } : c.matcher !== undefined ? { matcher: c.matcher } : {}),
          command: c.command,
        })),
      ),
      expectedMatch: (c) => c.writtenForAntigravity && !c.unapproved && (c.claudeMatchesAntigravity || Boolean(c.sameProfileTwin)),
    },
    {
      label: "empty Antigravity settings",
      doc: { hooks: {} },
      expectedMatch: (c) => Boolean(c.sameProfileTwin),
    },
    {
      label: "disabled Antigravity settings group",
      doc: {
        "disabled-group": {
          enabled: false,
          PreToolUse: [{ matcher: matcherFor(cases[0]), hooks: [{ type: "command", command: "echo pre-bash" }] }],
        },
      },
      expectedMatch: (c) => Boolean(c.sameProfileTwin),
    },
  ];

  let checked = 0;
  for (const state of states) {
    writeAgySettings(state.doc);
    const report = computeLoadout(homes, homes.packdeck);
    const agy = report.agents.find((agent) => agent.harness === "antigravity")!;
    const agyProfileHooks = agy.entries.filter((entry) => entry.kind === "hook" && entry.scope === "profile");
    const byPartId = new Map(agyProfileHooks.map((entry) => [entry.id.split(":").at(-1)!, entry]));

    let expectedMatches = 0;
    for (const c of cases) {
      const entry = byPartId.get(idByTag.get(c.tag)!);
      if (!c.writtenForAntigravity) {
        assert.equal(entry, undefined, `unwritten hook ${c.tag} must stay absent (${state.label})`);
      } else {
        assert.ok(entry, `written hook ${c.tag} must be present (${state.label})`);
        assert.equal(entry.matcher ?? "", matcherFor(c), `matcher for ${c.tag} (${state.label})`);
        const shouldMatch = !c.unapproved && state.expectedMatch(c);
        if (shouldMatch) expectedMatches++;
        assert.equal(entry.resolution, c.unapproved ? "needs-approval" : "comparison", `resolution for ${c.tag} (${state.label})`);
        if (c.unapproved) assert.equal(entry.statusDetail, "Needs exact-byte approval");
        assert.equal(entry.activeOnSession, false);
        assert.equal(Boolean(entry.match), shouldMatch, `match for ${c.tag} (${state.label})`);
        if (c.sameProfileTwin && (state.label === "empty Antigravity settings" || state.label === "disabled Antigravity settings group")) {
          assert.equal(entry.match?.sourceLabel, "profile:Work (guard)", `twin matches earlier profile hook (${state.label})`);
        }
      }
      checked++;
    }
    assert.equal(agyProfileHooks.filter((entry) => entry.match).length, expectedMatches, `matches (${state.label})`);
    assert.equal(agy.totals.duplicate, 0);

    if (state.label === "disabled Antigravity settings group") {
      const disabledInstalled = agy.entries.filter((entry) => entry.kind === "hook" && entry.scope === "installed");
      assert.equal(disabledInstalled.length, 1);
      assert.equal(disabledInstalled[0].resolution, "disabled");
      assert.equal(disabledInstalled[0].activeOnSession, false);
    }

    for (const other of ["claude", "codex", "grok"] as const) {
      const agent = report.agents.find((a) => a.harness === other)!;
      const bashEntry = agent.entries.find((e) => e.kind === "hook" && e.scope === "profile" && e.id.endsWith(`:${idByTag.get("pre-bash")}`));
      assert.ok(bashEntry, `${other} must include pre-bash (${state.label})`);
      assert.equal(bashEntry.matcher, "Bash", `${other} keeps Claude matcher (${state.label})`);
      assert.equal(bashEntry.resolution, "duplicate", `${other} matches Bash settings hook (${state.label})`);
    }
  }
  assert.equal(checked, 4 * cases.length);
});

// Intent: Loadout treats a hook command written with ~/ and with the same full path as one command, as applying a
// profile does on macOS and Linux, so it reports the repeat.
// Rule: on macOS and Linux, for two active command hooks of the same agent sharing normalized event and comparable
// matcher, Loadout marks the second Duplicate exactly when POSIX sh expands their words to the same program and
// arguments (within Packdeck's supported literal/home forms: unquoted ~ and ~/, shell-expanded $HOME/${HOME}, and
// POSIX quotes), and keeps them separate for quoted/escaped tildes, explicit args lists, ~name, option values like
// --out=~/..., distinct arguments, or distinct programs, without modifying any settings file.
test("bounded check: Loadout reports a hook repeat across ~/ and full-path spellings exactly when POSIX sh passes the same words (2 homes, 22 spellings, settings/profile/workspace/program pairs)", { skip: process.platform === "win32" && "asks macOS or Linux /bin/sh directly" }, (t) => {
  const quotePosix = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  const digest = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

  type Candidate = { label: string; command: string; args?: string[]; refArg: (home: string) => string };
  const rel = ".claude/hooks/notes.txt";
  const candidates: Candidate[] = [
    { label: "unquoted ~/", command: `echo ~/${rel}`, refArg: (h) => `${h}/${rel}` },
    { label: "unquoted ~/ + double-quoted rest", command: `echo ~/"${rel}"`, refArg: (h) => `${h}/${rel}` },
    { label: "unquoted ~/ + single-quoted rest", command: `echo ~/'${rel}'`, refArg: (h) => `${h}/${rel}` },
    { label: "bare ~", command: "echo ~", refArg: (h) => h },
    { label: "double-quoted ~/", command: `echo "~/${rel}"`, refArg: (h) => `${h}/${rel}` },
    { label: "single-quoted ~/", command: `echo '~/${rel}'`, refArg: (h) => `${h}/${rel}` },
    { label: "empty-quoted prefix before ~/", command: `echo ""~/${rel}`, refArg: (h) => `${h}/${rel}` },
    { label: "tilde before quoted slash", command: `echo ~"/${rel}"`, refArg: (h) => `${h}/${rel}` },
    { label: "escaped tilde", command: `echo \\~/${rel}`, refArg: (h) => `${h}/${rel}` },
    { label: "other user ~other/", command: `echo ~other/${rel}`, refArg: (h) => `${h}/${rel}` },
    { label: "option value --out=~/", command: `echo --out=~/${rel}`, refArg: (h) => `--out=${h}/${rel}` },
    { label: "bare $HOME/", command: `echo $HOME/${rel}`, refArg: (h) => `${h}/${rel}` },
    { label: "double-quoted $HOME/", command: `echo "$HOME/${rel}"`, refArg: (h) => `${h}/${rel}` },
    { label: "double-quoted $HOME + bare rest", command: `echo "$HOME"/${rel}`, refArg: (h) => `${h}/${rel}` },
    { label: "single-quoted $HOME/", command: `echo '$HOME/${rel}'`, refArg: (h) => `${h}/${rel}` },
    { label: "bare ${HOME}/", command: `echo \${HOME}/${rel}`, refArg: (h) => `${h}/${rel}` },
    { label: "double-quoted ${HOME}/", command: `echo "\${HOME}/${rel}"`, refArg: (h) => `${h}/${rel}` },
    { label: "single-quoted ${HOME}/", command: `echo '\${HOME}/${rel}'`, refArg: (h) => `${h}/${rel}` },
    { label: "wrong variable $HOMES/", command: `echo $HOMES/${rel}`, refArg: (h) => `${h}/${rel}` },
    { label: "explicit args list with ~/", command: "echo", args: [`~/${rel}`], refArg: (h) => `${h}/${rel}` },
    { label: "distinct subpath", command: "echo ~/.claude/hooks/other.txt", refArg: (h) => `${h}/${rel}` },
    { label: "extra flag", command: `echo ~/${rel} --extra`, refArg: (h) => `${h}/${rel}` },
  ];

  // Independent oracle: ask /bin/sh directly what words each spelling passes, rather than calling the reader under test.
  const shWords = (home: string, candidate: Candidate): string[] => {
    if (candidate.args) return [candidate.command, ...candidate.args];
    const probe = candidate.command.replace(/^echo\b/, 'printf "%s\\0" echo');
    const res = spawnSync("/bin/sh", ["-c", probe], {
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `sh failed on ${candidate.command}: ${res.stderr}`);
    return res.stdout.split("\0").slice(0, -1);
  };

  let checkedSettings = 0;
  let checkedMatches = 0;
  for (const homeName of ["plain", "First $& O'Last"]) {
    const root = scratchFolder(t, "packdeck-loadout-tilde-");
    const home = path.join(root, homeName);
    const bin = path.join(root, "bin");
    for (const name of ["echo", "sh", "true"]) writeExecutableStandIn(bin, name);
    restoreLoadoutPath();
    const restorePath = scopeExecutableSearch(bin);
    const restoreHome = scopeHomeFolder(home);
    restoreLoadoutPath = () => {
      restoreHome();
      restorePath();
      restoreLoadoutPath = () => {};
    };
    t.after(() => restoreLoadoutPath());

    const homes = defaultHomes(home);
    for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(dir, { recursive: true });
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, "utf8");
    };

    const claudeSettings = path.join(homes.claude, "settings.json");
    const claudeLocal = path.join(homes.claude, "settings.local.json");
    write(
      claudeSettings,
      JSON.stringify({
        hooks: {
          PreToolUse: candidates.map((c, idx) => ({
            matcher: `Case${idx}`,
            hooks: [{ type: "command", command: c.command, ...(c.args ? { args: c.args } : {}) }],
          })),
        },
      }, null, 2),
    );
    write(
      claudeLocal,
      JSON.stringify({
        hooks: {
          PreToolUse: candidates.map((c, idx) => ({
            matcher: `Case${idx}`,
            hooks: [{ type: "command", command: `echo ${quotePosix(c.refArg(home))}` }],
          })),
        },
      }, null, 2),
    );

    const codexHooks = path.join(homes.codex, "hooks.json");
    write(
      codexHooks,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: "Bash", hooks: [{ type: "command", command: `sh ~/${rel} --strict` }, { type: "command", command: `sh ${quotePosix(`${home}/${rel}`)} --strict` }] },
            { matcher: "Read", hooks: [{ type: "command", command: `~/${rel} --strict` }, { type: "command", command: `${quotePosix(`${home}/${rel}`)} --strict` }] },
            // Distinct stand-in programs share identical bytes, so command identity must stay keyed by program path.
            { matcher: "Glob", hooks: [{ type: "command", command: `${quotePosix(path.join(bin, "echo"))} ~/${rel}` }, { type: "command", command: `${quotePosix(path.join(bin, "true"))} ${quotePosix(`${home}/${rel}`)}` }] },
          ],
        },
      }, null, 2),
    );
    const agyHooks = path.join(homes.gemini, "hooks.json");
    write(
      agyHooks,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: "run_command", hooks: [{ type: "command", command: `echo ~/${rel}` }, { type: "command", command: `echo ${quotePosix(`${home}/${rel}`)}` }] },
            { matcher: "view_file", hooks: [{ type: "command", command: `echo '~/${rel}'` }, { type: "command", command: `echo ${quotePosix(`${home}/${rel}`)}` }] },
          ],
        },
      }, null, 2),
    );
    const grokConfig = path.join(homes.grok, "config.toml");
    write(
      grokConfig,
      [
        "[[hooks.PreToolUse]]",
        'matcher = "Write"',
        `command = ${JSON.stringify(`echo ~/${rel}`)}`,
        "",
        "[[hooks.PreToolUse]]",
        'matcher = "Write"',
        `command = ${JSON.stringify(`echo ${quotePosix(`${home}/${rel}`)}`)}`,
        "",
      ].join("\n"),
    );
    const workspace = path.join(root, "workspace");
    const wsClaude = path.join(workspace, ".claude", "settings.json");
    write(
      wsClaude,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: "WsTilde", hooks: [{ type: "command", command: `echo ~/${rel}` }] },
            { matcher: "WsQuoted", hooks: [{ type: "command", command: `echo '~/${rel}'` }] },
          ],
        },
      }, null, 2),
    );
    const localDoc = JSON.parse(fs.readFileSync(claudeLocal, "utf8")) as { hooks: { PreToolUse: unknown[] } };
    localDoc.hooks.PreToolUse.push(
      { matcher: "WsTilde", hooks: [{ type: "command", command: `echo ${quotePosix(`${home}/${rel}`)}` }] },
      { matcher: "WsQuoted", hooks: [{ type: "command", command: `echo ${quotePosix(`${home}/${rel}`)}` }] },
    );
    write(claudeLocal, JSON.stringify(localDoc, null, 2));

    const tracked = [claudeSettings, claudeLocal, codexHooks, agyHooks, grokConfig, wsClaude];
    const beforeHashes = tracked.map(digest);

    const report = computeLoadout(homes, homes.packdeck, { workspaceDir: workspace });
    assert.deepEqual(tracked.map(digest), beforeHashes, `computeLoadout must not modify settings (${homeName})`);

    const claude = report.agents.find((a) => a.harness === "claude")!;
    for (let idx = 0; idx < candidates.length; idx++) {
      const c = candidates[idx];
      const actualWords = shWords(home, c);
      const expectedDup = actualWords.length === 2 && actualWords[0] === "echo" && actualWords[1] === c.refArg(home);
      const rows = claude.entries.filter((e) => e.kind === "hook" && e.matcher === `Case${idx}`);
      assert.equal(rows.length, 2, `${homeName} / ${c.label}: expected 2 rows`);
      const resolutions = rows.map((r) => r.resolution).sort();
      assert.deepEqual(
        resolutions,
        expectedDup ? ["active", "duplicate"] : ["active", "active"],
        `${homeName} / ${c.label} (${c.command})`,
      );
      checkedSettings++;
      if (expectedDup) checkedMatches++;
    }

    assert.deepEqual(
      claude.entries.filter((e) => e.kind === "hook" && e.matcher === "WsTilde").map((e) => e.resolution).sort(),
      ["active", "duplicate"],
      `${homeName} workspace ~/ vs installed full path`,
    );
    assert.deepEqual(
      claude.entries.filter((e) => e.kind === "hook" && e.matcher === "WsQuoted").map((e) => e.resolution).sort(),
      ["active", "active"],
      `${homeName} workspace quoted tilde must stay separate`,
    );

    const codex = report.agents.find((a) => a.harness === "codex")!;
    assert.deepEqual(codex.entries.filter((e) => e.matcher === "Bash").map((e) => e.resolution).sort(), ["active", "duplicate"], `${homeName} codex sh ~/`);
    assert.deepEqual(codex.entries.filter((e) => e.matcher === "Read").map((e) => e.resolution).sort(), ["active", "duplicate"], `${homeName} codex program ~/`);
    assert.deepEqual(codex.entries.filter((e) => e.matcher === "Glob").map((e) => e.resolution).sort(), ["active", "active"], `${homeName} codex distinct programs`);

    const agy = report.agents.find((a) => a.harness === "antigravity")!;
    assert.deepEqual(agy.entries.filter((e) => e.matcher === "run_command").map((e) => e.resolution).sort(), ["active", "duplicate"], `${homeName} antigravity ~/`);
    assert.deepEqual(agy.entries.filter((e) => e.matcher === "view_file").map((e) => e.resolution).sort(), ["active", "active"], `${homeName} antigravity quoted ~/`);

    const grok = report.agents.find((a) => a.harness === "grok")!;
    assert.deepEqual(grok.entries.filter((e) => e.matcher === "Write").map((e) => e.resolution).sort(), ["active", "duplicate"], `${homeName} grok toml ~/`);
  }

  // Plain home matches 9 of 22 (4 tilde + 5 $HOME/${HOME}); spaced home splits bare $HOME/${HOME}, matching 7 of 22.
  assert.deepEqual([checkedSettings, checkedMatches], [2 * 22, 9 + 7]);

  // Pack hooks refuse literal $ in raw command strings, so full-path pack tests use a spaced apostrophe home without $.
  for (const homeName of ["plain", "First O'Last"]) {
    const root = scratchFolder(t, "packdeck-loadout-tilde-profile-");
    const home = path.join(root, homeName);
    const bin = path.join(root, "bin");
    for (const name of ["echo", "sh"]) writeExecutableStandIn(bin, name);
    restoreLoadoutPath();
    const restorePath = scopeExecutableSearch(bin);
    const restoreHome = scopeHomeFolder(home);
    restoreLoadoutPath = () => {
      restoreHome();
      restorePath();
      restoreLoadoutPath = () => {};
    };
    t.after(() => restoreLoadoutPath());

    const homes = defaultHomes(home);
    for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(dir, { recursive: true });
    const panel = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false }));
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, "utf8");
    };

    const fullPath = `${home}/notes.txt`;
    // Pack hooks refuse unquoted backslashes, so quote an apostrophe with '"'"' rather than '\''.
    const fullQuoted = `'${fullPath.replaceAll("'", `'"'"'`)}'`;
    const guardScript = "#!/bin/sh\nexit 0\n";
    const packDir = path.join(root, "guard");
    write(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
    write(path.join(packDir, "hooks", "guard.sh"), guardScript);
    write(
      path.join(packDir, "hooks", "hooks.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: "Bash", hooks: [{ type: "command", command: `echo ${fullQuoted}` }] },
            { matcher: "Write", hooks: [{ type: "command", command: "echo ~/notes.txt" }] },
            { matcher: "Read", hooks: [{ type: "command", command: "echo '~/notes.txt'" }] },
            { matcher: "Grep", hooks: [{ type: "command", command: "echo ~/other.txt" }] },
            {
              matcher: "Task",
              hooks: [
                { type: "command", command: 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh" "a b"' },
                { type: "command", command: 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh" a b' },
              ],
            },
            { matcher: "Glob", hooks: [{ type: "command", command: 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh" --strict' }] },
            { matcher: "WebFetch", hooks: [{ type: "command", command: 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh" ~/notes.txt' }] },
          ],
        },
      }, null, 2),
    );
    const twinDir = path.join(root, "twin");
    write(path.join(twinDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "twin", version: "1.0.0" }));
    write(path.join(twinDir, "hooks", "guard.sh"), guardScript);
    write(
      path.join(twinDir, "hooks", "hooks.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: "Glob", hooks: [{ type: "command", command: 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh" --strict' }] },
            { matcher: "WebFetch", hooks: [{ type: "command", command: `sh "\${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh" ${fullQuoted}` }] },
          ],
        },
      }, null, 2),
    );
    const added = panel["packdeck.add"]({ source: packDir, folders: [] }) as { id: string };
    const addedTwin = panel["packdeck.add"]({ source: twinDir, folders: [] }) as { id: string };
    for (const h of panel["packdeck.hooks.list"]({ sourceKind: "library" })) {
      panel["packdeck.part.allow"]({ id: h.id, hash: h.approvalHash! });
    }
    panel["packdeck.profile.create"]({ name: "Work" });
    panel["packdeck.profile.add"]({ name: "Work", pack: added.id });
    panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
    panel["packdeck.profile.create"]({ name: "Twin" });
    panel["packdeck.profile.add"]({ name: "Twin", pack: addedTwin.id });
    panel["packdeck.profile.switch"]({ name: "Twin", enabled: true });

    const installedDoc = (translateAgy = false) => ({
      hooks: {
        PreToolUse: [
          { matcher: translateAgy ? antigravityMatcher("Bash")! : "Bash", hooks: [{ type: "command", command: "echo ~/notes.txt" }] },
          { matcher: translateAgy ? antigravityMatcher("Write")! : "Write", hooks: [{ type: "command", command: `echo ${fullQuoted}` }] },
          { matcher: translateAgy ? antigravityMatcher("Read")! : "Read", hooks: [{ type: "command", command: `echo ${fullQuoted}` }] },
          { matcher: translateAgy ? antigravityMatcher("Grep")! : "Grep", hooks: [{ type: "command", command: `echo ${fullQuoted}` }] },
        ],
      },
    });
    write(path.join(homes.claude, "settings.json"), JSON.stringify(installedDoc(false), null, 2));
    write(path.join(homes.codex, "hooks.json"), JSON.stringify(installedDoc(false), null, 2));
    write(path.join(homes.gemini, "hooks.json"), JSON.stringify(installedDoc(true), null, 2));

    const report = computeLoadout(homes, homes.packdeck);
    for (const harness of ["claude", "codex", "grok"] as const) {
      const agent = report.agents.find((a) => a.harness === harness)!;
      assert.equal(agent.entries.find((e) => e.scope === "profile" && e.matcher === "Bash")?.resolution, "duplicate", `${homeName} / ${harness}: installed ~/ vs pack full`);
      assert.equal(agent.entries.find((e) => e.scope === "profile" && e.matcher === "Write")?.resolution, "duplicate", `${homeName} / ${harness}: installed full vs pack ~/`);
      assert.equal(agent.entries.find((e) => e.scope === "profile" && e.matcher === "Read")?.resolution, "active", `${homeName} / ${harness}: pack quoted ~/ vs installed full`);
      assert.equal(agent.entries.find((e) => e.scope === "profile" && e.matcher === "Grep")?.resolution, "active", `${homeName} / ${harness}: distinct argument`);
      assert.deepEqual(
        {
          Task: agent.entries.filter((e) => e.scope === "profile" && e.matcher === "Task").map((e) => e.resolution).sort(),
          Glob: agent.entries.filter((e) => e.scope === "profile" && e.matcher === "Glob").map((e) => e.resolution).sort(),
          WebFetch: agent.entries.filter((e) => e.scope === "profile" && e.matcher === "WebFetch").map((e) => e.resolution).sort(),
        },
        {
          Task: ["active", "active"],
          Glob: ["active", "duplicate"],
          WebFetch: ["active", "duplicate"],
        },
        `${homeName} / ${harness}: pack script "a b" vs a b stays separate while same pack script across two packs reports Duplicate`,
      );
      assert.equal(agent.totals.duplicate, 4, `${homeName} / ${harness}: expected 4 duplicates (Bash, Write, Glob, WebFetch)`);
    }

    const agy = report.agents.find((a) => a.harness === "antigravity")!;
    const comparisons = agy.entries.filter((e) => e.scope === "profile");
    assert.ok(comparisons.every((e) => e.resolution === "comparison" && !e.activeOnSession));
    assert.equal(agy.totals.duplicate, 0, `${homeName}: a profile match is not a second installation`);
    const matches = (matcher: string) => comparisons.filter((e) => e.matcher === matcher).map((e) => Boolean(e.match)).sort();
    assert.deepEqual(matches("find_by_name"), [false, true], `${homeName}: same pack script across two packs`);
    if (homeName === "plain") {
      assert.equal(comparisons.filter((e) => e.match).length, 4, "Bash, Write, Glob and WebFetch match via Antigravity tool names");
      assert.deepEqual(matches("run_command"), [true]);
      assert.deepEqual(matches("write_to_file|write_file"), [true]);
      assert.deepEqual(matches("grep_search"), [false]);
      assert.deepEqual(matches("read_url_content"), [false, true]);
    } else {
      // Spaced home requires quoting on home-path hooks, leaving only unquoted Glob (2) and unquoted Task (1).
      assert.equal(comparisons.filter((e) => e.match).length, 1, "only the unquoted Glob script matches");
      assert.equal(comparisons.length, 3, "spaced / antigravity skips quoted commands");
    }

    // An installed copy, unlike a profile comparison, can duplicate the settings hook with the full path.
    write(path.join(homes.gemini, "plugins", "pd-work", "plugin.json"), JSON.stringify({ name: "pd-work" }));
    write(path.join(homes.gemini, "plugins", "pd-work", "hooks.json"), JSON.stringify({
      notes: { PreToolUse: [{ matcher: "write_to_file|write_file", hooks: [{ type: "command", command: "echo ~/notes.txt" }] }] },
    }));
    const installed = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
    const copy = installed.entries.find((e) => e.sourceLabel === "gemini/plugins/pd-work/hooks.json");
    assert.equal(copy?.resolution, "duplicate", `${homeName}: installed copy ~/ vs settings full`);
    assert.equal(copy.shadowedBy, "gemini/hooks.json");
    assert.equal(installed.totals.duplicate, 1);
  }
});

// Intent: Loadout follows readHookHome's platform rule on Windows too, expanding ~/ only for Claude Code hooks
// when Git Bash is confirmed and keeping Grok Build and PowerShell separate.
test("Loadout respects Windows shell home rules through homes.windowsEnv", (t) => {
  const root = scratchFolder(t, "packdeck-loadout-win-tilde-");
  const home = path.join(root, "First Last");
  const bin = path.join(root, "bin");
  writeExecutableStandIn(bin, "echo");
  restoreLoadoutPath();
  const restorePath = scopeExecutableSearch(bin);
  restoreLoadoutPath = () => {
    restorePath();
    restoreLoadoutPath = () => {};
  };
  t.after(() => restoreLoadoutPath());

  const gitBash = path.join(root, "Git", "bin", "bash.exe");
  const gitExe = path.join(root, "Git", "cmd", "git.exe");
  for (const file of [gitBash, gitExe]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "", "utf8");
  }
  const drive = path.parse(home).root.replace(/[\\/]$/, "");
  const baseWinEnv = { HOMEDRIVE: drive || "/", HOMEPATH: home.slice(drive.length || 1), USERPROFILE: home };
  const fullPosix = `${home.replaceAll("\\", "/")}/notes.txt`;

  for (const hasGitBash of [false, true]) {
    const winEnv = shellVariables(hasGitBash ? { ...baseWinEnv, CLAUDE_CODE_GIT_BASH_PATH: gitBash } : baseWinEnv);
    const homes = { ...defaultHomes(home), windowsEnv: winEnv };
    for (const dir of [homes.claude, homes.grok]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(homes.claude, "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: "DefaultShell", hooks: [{ type: "command", command: "echo ~/notes.txt" }, { type: "command", command: `echo "${fullPosix}"` }] },
            { matcher: "PowerShell", hooks: [{ type: "command", command: "echo ~/notes.txt", shell: "powershell" }, { type: "command", command: `echo "${fullPosix}"`, shell: "powershell" }] },
          ],
        },
      }, null, 2),
      "utf8",
    );

    const report = computeLoadout(homes, homes.packdeck);
    const claude = report.agents.find((a) => a.harness === "claude")!;
    const grok = report.agents.find((a) => a.harness === "grok")!;
    assert.deepEqual(
      claude.entries.filter((e) => e.matcher === "DefaultShell").map((e) => e.resolution).sort(),
      hasGitBash ? ["active", "duplicate"] : ["active", "active"],
      `claude default shell (gitBash=${hasGitBash})`,
    );
    assert.deepEqual(
      claude.entries.filter((e) => e.matcher === "PowerShell").map((e) => e.resolution).sort(),
      ["active", "active"],
      `claude powershell never expands ~/ (gitBash=${hasGitBash})`,
    );
    assert.deepEqual(
      grok.entries.filter((e) => e.matcher === "DefaultShell").map((e) => e.resolution).sort(),
      ["active", "active"],
      `grok on Windows never expands ~/ (gitBash=${hasGitBash})`,
    );
  }
});

// Pack-root arguments resolve per pack. Matching scripts are duplicates on agents that load both hooks,
// but without an installation matching Antigravity profiles only link to each other.
// The matrix uses two enabled profiles so the writer does not omit the second hook before Loadout can compare it.
test("bounded check: Loadout matches two packs' hook scripts by bytes, launcher and arguments (36-pair Cartesian matrix + ruby, shebang, empty-file, pack-root arg, ~/ arg, cross-profile, and Antigravity checks)", (t) => {
  const root = scratchFolder(t, "packdeck-loadout-pack-scripts-");
  const home = path.join(root, "plain");
  const bin = path.join(root, "bin");
  const shBin = writeExecutableStandIn(bin, "sh");
  for (const name of ["bash", "node", "ruby", "echo"]) writeExecutableStandIn(bin, name);
  restoreLoadoutPath();
  const restorePath = scopeExecutableSearch(bin);
  const restoreHome = scopeHomeFolder(home);
  restoreLoadoutPath = () => {
    restoreHome();
    restorePath();
    restoreLoadoutPath = () => {};
  };
  t.after(() => restoreLoadoutPath());

  const homes = defaultHomes(home);
  for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(dir, { recursive: true });

  const ROOT = "${CLAUDE_PLUGIN_ROOT}";
  const SENTINELS = [
    "SECRET_PACK_SCRIPT_ALPHA",
    "SECRET_PACK_SCRIPT_BETA",
    "SECRET_PACK_ARG_TOKEN_A",
    "SECRET_PACK_ARG_TOKEN_B",
  ];
  const writeExec = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { encoding: "utf8", mode: 0o755 });
  };

  type HookDecl = { event: string; matcher?: string; command: string };
  const alphaHooks: HookDecl[] = [];
  const betaHooks: HookDecl[] = [];
  const alphaFiles: Record<string, string> = {};
  const betaFiles: Record<string, string> = {};
  const expectations: Array<{ label: string; event: string; matcher?: string; expectedDup: boolean; agents?: readonly ("claude" | "codex" | "grok" | "antigravity")[] }> = [];

  // 1. Exhaustive 3 x 2 x 2 x 3 = 36-pair Cartesian matrix over launchers, paths, bytes, and arguments.
  const launchers = [
    { name: "direct-sh", ext: "sh", a: "", b: "", sameLauncher: true },
    { name: "interp-node", ext: "mjs", a: "node ", b: "node ", sameLauncher: true },
    { name: "diff-sh-bash", ext: "sh", a: "sh ", b: "bash ", sameLauncher: false },
  ] as const;
  const argPairs = [
    { name: "same-args", a: " --token SECRET_PACK_ARG_TOKEN_A", b: " --token SECRET_PACK_ARG_TOKEN_A", sameArgs: true },
    { name: "diff-args", a: " --token SECRET_PACK_ARG_TOKEN_A", b: " --token SECRET_PACK_ARG_TOKEN_B", sameArgs: false },
    { name: "word-boundary", a: ' "a b"', b: " a b", sameArgs: false },
  ] as const;

  let caseIdx = 0;
  for (const launcher of launchers) {
    for (const samePath of [true, false]) {
      for (const sameBytes of [true, false]) {
        for (const args of argPairs) {
          const matcher = `Matrix${caseIdx}`;
          const pathA = `hooks/m${caseIdx}.${launcher.ext}`;
          const pathB = samePath ? pathA : `scripts/m${caseIdx}-copy.${launcher.ext}`;
          const bodyA = launcher.ext === "mjs"
            ? `// SECRET_PACK_SCRIPT_ALPHA ${caseIdx}\nprocess.exit(0);\n`
            : `#!/bin/sh\n# SECRET_PACK_SCRIPT_ALPHA ${caseIdx}\nexit 0\n`;
          const bodyB = sameBytes
            ? bodyA
            : launcher.ext === "mjs"
              ? `// SECRET_PACK_SCRIPT_BETA ${caseIdx}\nprocess.exit(0);\n`
              : `#!/bin/sh\n# SECRET_PACK_SCRIPT_BETA ${caseIdx}\nexit 0\n`;
          alphaFiles[pathA] = bodyA;
          betaFiles[pathB] = bodyB;
          alphaHooks.push({ event: "PreToolUse", matcher, command: `${launcher.a}"${ROOT}/${pathA}"${args.a}` });
          betaHooks.push({ event: "PreToolUse", matcher, command: `${launcher.b}"${ROOT}/${pathB}"${args.b}` });
          expectations.push({
            label: `${launcher.name}/${samePath ? "same-path" : "diff-path"}/${sameBytes ? "same-bytes" : "diff-bytes"}/${args.name}`,
            event: "PreToolUse",
            matcher,
            expectedDup: launcher.sameLauncher && sameBytes && args.sameArgs,
          });
          caseIdx++;
        }
      }
    }
  }
  assert.equal(caseIdx, 36);

  // 2. Pack-only interpreter (ruby — in plugin-parts INTERPRETERS but outside dedupe's narrower HOOK_INTERPRETERS),
  //    shebang/launcher pinning, full-path vs bare interpreter, 0-byte scripts, pack-root file args, and ~/ args.
  const rubySame = "# identical ruby hook\nexit 0\n";
  const envShScript = "#!/usr/bin/env sh\n# env sh\nexit 0\n";
  const plainShScript = "#!/bin/sh\n# plain sh\nexit 0\n";
  const sharedShScript = "#!/bin/sh\n# shared sh\nexit 0\n";
  Object.assign(alphaFiles, {
    "hooks/session-start.sh": "#!/bin/sh\n# SECRET_PACK_SCRIPT_ALPHA session\nexit 0\n",
    "hooks/ruby-diff.rb": "# SECRET_PACK_SCRIPT_ALPHA ruby\nexit 0\n",
    "hooks/ruby-same-a.rb": rubySame,
    "hooks/env-sh.sh": envShScript,
    "hooks/plain-sh.sh": plainShScript,
    "hooks/full-a.sh": sharedShScript,
    "hooks/empty-a.sh": "",
    "hooks/empty-diff.sh": "",
    "hooks/shared.sh": sharedShScript,
    "hooks/diff-home.sh": "#!/bin/sh\n# SECRET_PACK_SCRIPT_ALPHA home\nexit 0\n",
    "rules.txt": "SAME_RULES_CONTENT\n",
    "other.txt": "ALPHA_ONLY_RULES\n",
  });
  Object.assign(betaFiles, {
    "hooks/session-start.sh": "#!/bin/sh\n# SECRET_PACK_SCRIPT_BETA session\nexit 0\n",
    "hooks/ruby-diff.rb": "# SECRET_PACK_SCRIPT_BETA ruby\nexit 0\n",
    "scripts/ruby-same-b.rb": rubySame,
    "hooks/env-sh-copy.sh": envShScript,
    "hooks/plain-sh-copy.sh": plainShScript,
    "scripts/full-b.sh": sharedShScript,
    "scripts/empty-b.sh": "",
    "hooks/empty-diff.sh": "# non-empty\n",
    "hooks/shared.sh": sharedShScript,
    "hooks/diff-home.sh": "#!/bin/sh\n# SECRET_PACK_SCRIPT_BETA home\nexit 0\n",
    "rules.txt": "SAME_RULES_CONTENT\n",
    "other.txt": "BETA_ONLY_RULES\n",
  });

  const addPair = (
    label: string,
    event: string,
    matcher: string | undefined,
    cmdA: string,
    cmdB: string,
    expectedDup: boolean,
    agents?: readonly ("claude" | "codex" | "grok" | "antigravity")[],
  ) => {
    alphaHooks.push({ event, ...(matcher !== undefined ? { matcher } : {}), command: cmdA });
    betaHooks.push({ event, ...(matcher !== undefined ? { matcher } : {}), command: cmdB });
    expectations.push({ label, event, matcher, expectedDup, agents });
  };

  addPair("session-start-diff-bytes", "SessionStart", undefined, `"${ROOT}/hooks/session-start.sh"`, `"${ROOT}/hooks/session-start.sh"`, false, ["claude", "codex", "grok", "antigravity"]);
  addPair("ruby-same-path-diff-bytes", "PreToolUse", "Grep", `ruby "${ROOT}/hooks/ruby-diff.rb" --strict`, `ruby "${ROOT}/hooks/ruby-diff.rb" --strict`, false, ["claude", "codex", "grok", "antigravity"]);
  addPair("ruby-diff-path-same-bytes", "PreToolUse", "Glob", `ruby "${ROOT}/hooks/ruby-same-a.rb" --strict`, `ruby "${ROOT}/scripts/ruby-same-b.rb" --strict`, true, ["claude", "codex", "grok", "antigravity"]);
  addPair("ruby-same-bytes-diff-args", "PreToolUse", "Task", `ruby "${ROOT}/hooks/ruby-same-a.rb" --strict`, `ruby "${ROOT}/scripts/ruby-same-b.rb" --loose`, false, ["claude", "codex", "grok", "antigravity"]);
  addPair("env-shebang-vs-sh", "PostToolUse", "Bash", `"${ROOT}/hooks/env-sh.sh" --strict`, `sh "${ROOT}/hooks/env-sh-copy.sh" --strict`, true, ["claude", "codex", "grok", "antigravity"]);
  addPair("env-shebang-vs-bash", "PostToolUse", "Task", `"${ROOT}/hooks/env-sh.sh" --strict`, `bash "${ROOT}/hooks/env-sh-copy.sh" --strict`, false, ["claude", "codex", "grok", "antigravity"]);
  addPair("bare-vs-full-sh", "PostToolUse", "WebFetch", `sh "${ROOT}/hooks/full-a.sh" --strict`, `"${shBin}" "${ROOT}/scripts/full-b.sh" --strict`, true, ["claude", "codex", "grok", "antigravity"]);
  if (process.platform !== "win32") {
    // On POSIX, a direct #!/bin/sh script is not launcher-pinned (runWith is null), while explicit sh pins [sh].
    addPair("plain-shebang-vs-sh", "PreToolUse", "PlainShebangVsSh", `"${ROOT}/hooks/plain-sh.sh" --strict`, `sh "${ROOT}/hooks/plain-sh-copy.sh" --strict`, false);
    addPair("home-tilde-same-bytes", "PostToolUse", "Glob", `sh "${ROOT}/hooks/shared.sh" ~/notes.txt`, `sh "${ROOT}/hooks/shared.sh" '${home}/notes.txt'`, true, ["claude", "codex", "grok", "antigravity"]);
    addPair("home-tilde-diff-bytes", "PostToolUse", "Grep", `sh "${ROOT}/hooks/diff-home.sh" ~/notes.txt`, `sh "${ROOT}/hooks/diff-home.sh" '${home}/notes.txt'`, false, ["claude", "codex", "grok", "antigravity"]);
  }
  addPair("empty-same-bytes", "PreToolUse", "EmptySame", `sh "${ROOT}/hooks/empty-a.sh"`, `sh "${ROOT}/scripts/empty-b.sh"`, true);
  addPair("empty-vs-nonempty", "PreToolUse", "EmptyDiff", `sh "${ROOT}/hooks/empty-diff.sh"`, `sh "${ROOT}/hooks/empty-diff.sh"`, false);
  // Pack-root data arguments expand to per-pack parts/<alias>/... paths at runtime, so two different packs never pass the same argument.
  addPair("pack-root-arg-same-data-diff-packs", "PostToolUse", "Write", `sh "${ROOT}/hooks/shared.sh" "${ROOT}/rules.txt"`, `sh "${ROOT}/hooks/shared.sh" "${ROOT}/rules.txt"`, false, ["claude", "codex", "grok", "antigravity"]);
  addPair("pack-root-opt-arg-diff-packs", "PreToolUse", "PackOptArg", `sh "${ROOT}/hooks/shared.sh" "--config=${ROOT}/other.txt"`, `sh "${ROOT}/hooks/shared.sh" "--config=${ROOT}/other.txt"`, false);
  addPair("non-interp-pack-root-arg", "PostToolUse", "Read", `echo -f "${ROOT}/other.txt"`, `echo -f "${ROOT}/other.txt"`, false, ["claude", "codex", "grok", "antigravity"]);
  addPair("non-interp-same-args", "PreToolUse", "EchoSame", "echo --strict", "echo --strict", true);

  // Antigravity tool-name collapse: Read and Read|Read both map to view_file|read_file in Antigravity,
  // while staying separate matchers on Claude Code, Codex, and Grok Build.
  alphaHooks.push({ event: "PreToolUse", matcher: "Read", command: `"${ROOT}/hooks/shared.sh" --agy-read` });
  betaHooks.push({ event: "PreToolUse", matcher: "Read|Read", command: `"${ROOT}/hooks/full-a.sh" --agy-read` });
  betaFiles["hooks/full-a.sh"] = sharedShScript;

  // Same-pack duplicate with pack-root data argument: same pack shares one alias, so both hooks DO match.
  alphaHooks.push({ event: "PreToolUse", matcher: "SamePackData", command: `sh "${ROOT}/hooks/shared.sh" "${ROOT}/rules.txt"` });
  alphaHooks.push({ event: "PreToolUse", matcher: "SamePackData", command: `sh "${ROOT}/hooks/full-a.sh" "${ROOT}/rules.txt"` });

  const makePack = (name: string, hooks: HookDecl[], files: Record<string, string>) => {
    const dir = path.join(root, name);
    writeExec(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version: "1.0.0" }, null, 2));
    const grouped: Record<string, unknown[]> = {};
    for (const h of hooks) {
      (grouped[h.event] ??= []).push({ ...(h.matcher !== undefined ? { matcher: h.matcher } : {}), hooks: [{ type: "command", command: h.command }] });
    }
    writeExec(path.join(dir, "hooks", "hooks.json"), JSON.stringify({ hooks: grouped }, null, 2));
    for (const [rel, content] of Object.entries(files)) writeExec(path.join(dir, rel), content);
    return dir;
  };

  const alphaDir = makePack("pack-alpha", alphaHooks, alphaFiles);
  const betaDir = makePack("pack-beta", betaHooks, betaFiles);
  // Two packs in separate enabled profiles (GammaProfile and DeltaProfile) plus same pack in two profiles (GammaCopy).
  const gammaDir = makePack(
    "pack-gamma",
    [
      { event: "Stop", command: `"${ROOT}/hooks/stop.sh"` },
      { event: "PreToolUse", matcher: "Write", command: `"${ROOT}/hooks/write-a.sh" --cross` },
      { event: "PreToolUse", matcher: "CrossSamePack", command: `sh "${ROOT}/hooks/write-a.sh" "${ROOT}/data.txt"` },
    ],
    {
      "hooks/stop.sh": "#!/bin/sh\n# SECRET_PACK_SCRIPT_ALPHA stop\nexit 0\n",
      "hooks/write-a.sh": sharedShScript,
      "data.txt": "GAMMA_DATA\n",
    },
  );
  const deltaDir = makePack(
    "pack-delta",
    [
      { event: "Stop", command: `"${ROOT}/hooks/stop.sh"` },
      { event: "PreToolUse", matcher: "Write", command: `"${ROOT}/scripts/write-b.sh" --cross` },
    ],
    {
      "hooks/stop.sh": "#!/bin/sh\n# SECRET_PACK_SCRIPT_BETA stop\nexit 0\n",
      "scripts/write-b.sh": sharedShScript,
    },
  );

  const panel = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false }));
  const a = panel["packdeck.add"]({ source: alphaDir, folders: [] }) as { id: string };
  const b = panel["packdeck.add"]({ source: betaDir, folders: [] }) as { id: string };
  const g = panel["packdeck.add"]({ source: gammaDir, folders: [] }) as { id: string };
  const d = panel["packdeck.add"]({ source: deltaDir, folders: [] }) as { id: string };

  for (const h of panel["packdeck.hooks.list"]({ sourceKind: "library" })) {
    assert.equal(h.refused, null, `unexpected refusal on ${h.packId} ${h.command}: ${h.refused}`);
    panel["packdeck.part.allow"]({ id: h.id, hash: h.approvalHash! });
  }

  panel["packdeck.profile.create"]({ name: "Work" });
  panel["packdeck.profile.add"]({ name: "Work", pack: a.id });
  panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
  panel["packdeck.profile.create"]({ name: "WorkTwin" });
  panel["packdeck.profile.add"]({ name: "WorkTwin", pack: b.id });
  panel["packdeck.profile.switch"]({ name: "WorkTwin", enabled: true });

  panel["packdeck.profile.create"]({ name: "GammaProfile" });
  panel["packdeck.profile.add"]({ name: "GammaProfile", pack: g.id });
  panel["packdeck.profile.switch"]({ name: "GammaProfile", enabled: true });

  panel["packdeck.profile.create"]({ name: "DeltaProfile" });
  panel["packdeck.profile.add"]({ name: "DeltaProfile", pack: d.id });
  panel["packdeck.profile.switch"]({ name: "DeltaProfile", enabled: true });

  panel["packdeck.profile.create"]({ name: "GammaCopy" });
  panel["packdeck.profile.add"]({ name: "GammaCopy", pack: g.id });
  panel["packdeck.profile.switch"]({ name: "GammaCopy", enabled: true });

  const report = computeLoadout(homes, homes.packdeck);

  const jsonText = JSON.stringify(report);
  const plainText = formatLoadoutText(report);
  for (const sentinel of SENTINELS) {
    assert.ok(!jsonText.includes(sentinel), `JSON leaked ${sentinel}`);
    assert.ok(!plainText.includes(sentinel), `text leaked ${sentinel}`);
  }

  const byHarness = new Map(report.agents.map((agent) => [agent.harness, agent]));
  function assertComparisons(rows: LoadoutEntry[], count: number, matches: number, label: string) {
    assert.equal(rows.length, count, label);
    for (const row of rows) {
      assert.equal(row.resolution, "comparison", label);
      assert.equal(row.activeOnSession, false, label);
      const match = row.match;
      if (match) {
        const target = rows.find((other) => other.id === match.id);
        assert.ok(target && !target.match, label);
        assert.equal(match.sourceLabel, target.sourceLabel, label);
      }
    }
    assert.equal(rows.filter((row) => row.match).length, matches, label);
  }

  let checkedMatrix = 0;
  let matrixDups = 0;

  for (const exp of expectations) {
    const targets = exp.agents ?? (["claude", "codex", "grok"] as const);
    for (const harness of targets) {
      const agent = byHarness.get(harness)!;
      const expectedMatcher = harness === "antigravity"
        ? (exp.event === "PreToolUse" || exp.event === "PostToolUse" ? antigravityMatcher(exp.matcher) ?? exp.matcher : undefined)
        : exp.matcher;
      const rows = agent.entries.filter(
        (e) => e.kind === "hook" && (e.profileName === "Work" || e.profileName === "WorkTwin") && e.event === exp.event && (e.matcher ?? undefined) === expectedMatcher,
      );
      if (harness === "antigravity") {
        assertComparisons(rows, 2, Number(exp.expectedDup), exp.label);
        continue;
      }
      assert.equal(rows.length, 2, `${harness} ${exp.label}: expected 2 rows`);
      const resolutions = rows.map((r) => r.resolution).sort();
      assert.deepEqual(
        resolutions,
        exp.expectedDup ? ["active", "duplicate"] : ["active", "active"],
        `${harness} ${exp.label}`,
      );
      if (exp.expectedDup) {
        const dup = rows.find((r) => r.resolution === "duplicate")!;
        assert.match(dup.winnerReason ?? "", /runs twice/);
      }
      if (exp.matcher?.startsWith("Matrix")) {
        checkedMatrix++;
        if (exp.expectedDup) matrixDups++;
      }
    }
  }
  // 36 Cartesian pairs across 3 agents (claude, codex, grok) = 108 checks; 4 of 36 pairs are duplicates = 12 duplicates.
  assert.deepEqual([checkedMatrix, matrixDups], [36 * 3, 4 * 3]);

  for (const harness of ["claude", "codex", "grok"] as const) {
    const agent = byHarness.get(harness)!;
    assert.deepEqual(
      agent.entries.filter((e) => e.kind === "hook" && e.matcher === "SamePackData").map((e) => e.resolution).sort(),
      ["active", "left-out"],
      `${harness}: one profile writes only one copy of the same pack hook`,
    );
    assert.deepEqual(
      agent.entries.filter((e) => e.kind === "hook" && e.event === "PreToolUse" && e.matcher === "Read").map((e) => e.resolution),
      ["active"],
      `${harness}: Read stays separate from Read|Read`,
    );
    assert.deepEqual(
      agent.entries.filter((e) => e.kind === "hook" && e.event === "PreToolUse" && e.matcher === "Read|Read").map((e) => e.resolution),
      ["active"],
      `${harness}: Read|Read stays separate from Read`,
    );
    // Stop: GammaProfile (pack-gamma) and GammaCopy (pack-gamma) share bytes -> 1 duplicate; DeltaProfile (pack-delta) has different bytes -> active.
    const stopRows = agent.entries.filter((e) => e.kind === "hook" && e.event === "Stop");
    assert.equal(stopRows.length, 3, `${harness}: 3 Stop rows across Gamma, GammaCopy, Delta`);
    assert.deepEqual(stopRows.map((e) => e.resolution).sort(), ["active", "active", "duplicate"], `${harness}: Stop cross-profile`);
    assert.equal(stopRows.find((e) => e.packId === d.id)?.resolution, "active", `${harness}: pack-delta Stop different bytes must stay active`);
    // Write across GammaProfile, GammaCopy, DeltaProfile: all 3 start identical bytes -> 1 active, 2 duplicates.
    const writeRows = agent.entries.filter((e) => e.kind === "hook" && e.event === "PreToolUse" && e.matcher === "Write");
    assert.deepEqual(writeRows.map((e) => e.resolution).sort(), ["active", "duplicate", "duplicate"], `${harness}: Write cross-profile same bytes`);
    for (const row of writeRows.filter((item) => item.resolution === "duplicate")) assert.match(row.winnerReason ?? "", /runs 3 times/);
    // Same pack (pack-gamma) in two enabled profiles with pack-root data arg shares alias -> Duplicate.
    const crossSamePack = agent.entries.filter((e) => e.kind === "hook" && e.matcher === "CrossSamePack");
    assert.deepEqual(crossSamePack.map((e) => e.resolution).sort(), ["active", "duplicate"], `${harness}: same pack across two profiles with pack-root arg`);
  }

  const agy = byHarness.get("antigravity")!;
  assert.equal(agy.totals.byKind.hook.loaded, 0);
  assert.equal(agy.totals.byKind.hook.duplicate, 0);
  const agyReadRows = agy.entries.filter((e) => e.kind === "hook" && e.event === "PreToolUse" && e.matcher === "view_file|read_file");
  assertComparisons(agyReadRows, 2, 1, "Read and Read|Read share a matcher and script");
  const agyStopRows = agy.entries.filter((e) => e.kind === "hook" && e.event === "Stop");
  assert.equal(agyStopRows.length, 3);
  assertComparisons(agyStopRows.filter((e) => e.packId === g.id), 2, 1, "Gamma Stop matches across profiles");
  assertComparisons(agyStopRows.filter((e) => e.packId === d.id), 1, 0, "Delta Stop has different bytes");
  const agyWriteRows = agy.entries.filter((e) => e.kind === "hook" && e.event === "PreToolUse" && e.matcher === "write_to_file|write_file");
  assertComparisons(agyWriteRows, 3, 2, "Write matches across all three profiles");
});

// README, Agents and folders: an event ignored in either place cannot make an active duplicate.
// The native and Agent Plugins event sets come from the formats accepted by agy plugin validate 1.6.4.
test("bounded check: Loadout counts only events Antigravity reads in settings and the installed copy's format", (t) => {
  const { homes, panel, write } = openLoadoutFixture(t);
  panel["packdeck.profile.create"]({ name: "Work" });
  const folder = path.join(homes.gemini, "plugins", "pd-work");
  const native = ["SessionStart", "PreInvocation", "PostInvocation", "PreToolUse", "PostToolUse", "Stop"];
  const portable = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"];
  // Only native events ignore case, and neither format accepts inserted separators.
  const events = [...native, "UserPromptSubmit", "Notification", "pre_tool_use", "pre-tool-use", "userpromptsubmit"];
  const settings = Object.fromEntries(events.map((event) => [event, [{ type: "command", command: "echo guard" }]]));
  const commands = Object.fromEntries(events.map((event) => [event, [{ command: "echo", args: ["guard"] }]]));
  write(path.join(homes.gemini, "hooks.json"), JSON.stringify({ mine: settings }));
  const schema = "https://agent-plugins.org/schemas/1.1.0/";
  const manifest = { name: "pd-work", $schema: `${schema}plugin.schema.json` };
  const hooks = { $schema: `${schema}hooks.schema.json`, hooks: { enabled: false, ...commands }, extra: settings };
  for (const fixture of [
    { name: "native", plugin: { name: "pd-work" }, file: { guard: settings }, loaded: native },
    { name: "mixed-case native", plugin: manifest, file: { guard: { preToolUse: settings.PreToolUse } }, loaded: ["PreToolUse"] },
    { name: "disabled group", plugin: manifest, file: { guard: { enabled: false, ...settings } }, loaded: [] },
    { name: "portable", plugin: manifest, file: hooks, loaded: portable },
    { name: "missing plugin schema", plugin: { name: "pd-work" }, file: hooks, loaded: [] },
    { name: "wrong hooks schema", plugin: manifest, file: { ...hooks, $schema: manifest.$schema }, loaded: [] },
  ]) {
    write(path.join(folder, "plugin.json"), JSON.stringify(fixture.plugin));
    write(path.join(folder, "hooks.json"), JSON.stringify(fixture.file));
    const agy = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
    const active = agy.entries.filter((e) => e.kind === "hook" && e.activeOnSession);
    const from = (label: string) => active.filter((e) => e.sourceLabel === label).map((e) => e.event).sort();
    assert.deepEqual(from("gemini/hooks.json"), [...native].sort(), fixture.name);
    for (const event of ["pre_tool_use", "UserPromptSubmit"]) {
      const row = agy.entries.find((entry) => entry.sourceLabel === "gemini/hooks.json" && entry.event === event);
      assert.equal(row?.resolution, "disabled", event);
      assert.equal(row?.statusDetail, `Antigravity ignores ${event} in settings`, event);
    }
    assert.deepEqual(from("gemini/plugins/pd-work/hooks.json"), [...fixture.loaded].sort(), fixture.name);
    const matches = native.filter((event) => fixture.loaded.includes(event));
    assert.deepEqual(active.filter((e) => e.resolution === "duplicate").map((e) => e.event).sort(), matches.sort(), fixture.name);
    assert.equal(agy.totals.duplicate, matches.length, fixture.name);
  }
});

// docs/plugin-parts.md: the switch changes an earlier installation only while Packdeck can verify its ownership.
test("bounded check: Antigravity counts installed hooks, not profile comparisons, across profile, settings and copy states", (t) => {
  const { homes, plugin, panel, write, declared, add, allowAll, profileOn } = openLoadoutFixture(t);
  add("guard", [{ matcher: "Bash", command: "echo guard" }]);
  allowAll();
  profileOn();
  const linked = path.join(homes.packdeck, "linked-agent");
  fs.symlinkSync(homes.gemini, linked, "junction");
  const linkedHomes = { ...homes, gemini: linked };
  assert.ok(!computeLoadout(linkedHomes, homes.packdeck).warnings.some((w) => w.path?.startsWith(linked)));
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const file = path.join(copy, "hooks.json");
  const originalBytes = fs.readFileSync(file, "utf8");
  const original = JSON.parse(originalBytes);
  const [id] = Object.keys(original);
  const { key, custody } = grokCustodyOf(homes.packdeck, copy);
  assert.ok(custody);
  const command: string = original[id].PreToolUse[0].hooks[0].command;
  const program = path.basename(command.split(" ")[0]);
  const installed = "gemini/plugins/pd-work/hooks.json";
  const settings = "gemini/hooks.json";
  const changed = { [id]: { PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "true old-argument" }] }] } };
  const cases: Array<{
    label: string;
    hooks: Record<string, unknown> | null;
    setting?: unknown;
    plugins?: Record<string, unknown>;
    loaded: boolean;
    different?: boolean;
    warned?: string;
    recorded?: boolean;
  }> = [
    { label: "missing hooks file", hooks: null, loaded: false },
    { label: "empty copy", hooks: {}, loaded: false },
    { label: "default on", hooks: original, loaded: true },
    { label: "null enabled", hooks: original, setting: { enabled: null }, loaded: true },
    { label: "recorded on", hooks: original, setting: { enabled: true }, loaded: true, recorded: true },
    { label: "recorded off", hooks: original, setting: { enabled: false }, loaded: false, recorded: true },
    { label: "bare true (refused entry ignored)", hooks: original, setting: true, loaded: true, warned: "pd-work" },
    { label: "bare false (refused entry ignored)", hooks: original, setting: false, loaded: true, warned: "pd-work" },
    { label: "nested off", hooks: original, setting: { enabled: false }, loaded: false },
    { label: "unknown switch (refused entry ignored)", hooks: original, setting: { enabled: "false" }, loaded: true, warned: "pd-work" },
    { label: "sibling refused entry ignores disable", hooks: original, plugins: { "pd-work": { enabled: false }, "team-lint": false }, loaded: true, warned: "team-lint" },
    { label: "group off", hooks: { [id]: { ...original[id], enabled: false } }, loaded: false },
    { label: "same id, different command", hooks: changed, loaded: true, different: true },
    { label: "recorded then changed", hooks: changed, loaded: true, different: true, recorded: true },
  ];
  for (const on of [true, false]) {
    if (!on) panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
    for (const settingsCommand of [null, "echo guard", command]) {
      const withSettings = settingsCommand !== null;
      write(path.join(homes.gemini, "hooks.json"), declared(withSettings ? [{ matcher: "run_command", command: settingsCommand }] : []));
      for (const { label, hooks, setting, plugins, loaded, different, warned, recorded } of cases) {
        const where = `${label}, profile on: ${on}, settings hook: ${settingsCommand}`;
        saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: recorded ? { [key]: custody } : {} });
        if (hooks === null) fs.rmSync(file, { force: true });
        else write(file, hooks === original ? originalBytes : JSON.stringify(hooks));
        const config = path.join(homes.gemini, "config.json");
        if (plugins !== undefined) write(config, JSON.stringify({ plugins }));
        else if (setting === undefined) fs.rmSync(config, { force: true });
        else write(config, JSON.stringify({ plugins: { "pd-work": setting } }));
        const report = computeLoadout(recorded ? linkedHomes : homes, homes.packdeck);
        if (warned) assert.ok(report.warnings.some((warning) => warning.path === config && warning.message.includes(warned)), where);
        const agy = report.agents.find((a) => a.harness === "antigravity")!;
        const active = agy.entries.filter((entry) => entry.kind === "hook" && entry.activeOnSession);
        const sources = [...(withSettings ? [settings] : []), ...(loaded ? [installed] : [])];
        const copies = active.filter((entry) => entry.sourceLabel === installed);
        assert.deepEqual(active.map((entry) => entry.sourceLabel).sort(), sources.sort(), where);
        const comparisons = agy.entries.filter((entry) => entry.resolution === "comparison");
        assert.equal(comparisons.length, Number(on), where);
        if (on) assert.equal(comparisons[0].match?.sourceLabel, withSettings ? settings : loaded && !different ? installed : undefined, where);
        assert.equal(agy.totals.loaded, sources.length, where);
        assert.equal(agy.totals.byKind.hook.loaded, sources.length, where);
        assert.equal(agy.totals.duplicate, Number(loaded && withSettings && !different), where);
        if (loaded) {
          assert.equal(copies[0].scope, "installed", where);
          assert.equal(copies[0].resolution, withSettings && !different ? "duplicate" : "active", where);
          if (different) assert.match(copies[0].name, /true$/, where);
        }
        assert.doesNotMatch(JSON.stringify(agy), /runs twice|old-argument/, where);
        const bytes = (withSettings ? Buffer.byteLength(`PreToolUse [run_command] ${settingsCommand === command ? program : "echo"}`) : 0) +
          (loaded ? Buffer.byteLength(`PreToolUse [run_command] ${different ? "true" : program}`) : 0);
        assert.equal(agy.totals.configOnlyBytes, bytes, where);
        assert.equal(agy.totals.totalFileBytes, bytes, where);
        const [impact] = agy.profileImpacts;
        const delta = recorded && !different ? Number(!on) - Number(loaded) : 0;
        assert.deepEqual([impact.deltaLoadedCount, impact.deltaTotalFileBytes, impact.addedItems, impact.removedItems], [
          delta, delta * Buffer.byteLength(`PreToolUse [run_command] ${program}`), Number(delta > 0), Number(delta < 0),
        ], where);
      }
    }
  }
});
// docs/plugin-parts.md: after a profile is renamed or deleted, Loadout and packdeck loadout still list and count
// enabled hooks in its old Antigravity copy via the same three Packdeck ties as packdeck hooks and dedupe.
test("bounded check: Loadout lists and counts hooks in a renamed or deleted profile's Antigravity copy across every Packdeck tie", (t) => {
  const { homes, plugin, panel, write, declared, add, allowAll, profileOn } = openLoadoutFixture(t);
  add("guard", [{ matcher: "Bash", command: "echo guard" }]);
  allowAll();
  profileOn();
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const originalHooks = fs.readFileSync(path.join(copy, "hooks.json"), "utf8");
  const originalParts = fs.readFileSync(path.join(copy, PARTS_RECORD), "utf8");
  const [partId] = Object.keys(JSON.parse(originalHooks));
  const command: string = JSON.parse(originalHooks)[partId].PreToolUse[0].hooks[0].command;
  const program = path.basename(command.split(" ")[0]);
  const hookBytes = Buffer.byteLength(`PreToolUse [run_command] ${program}`);
  const { key: copyKey, custody: copyCustody } = grokCustodyOf(homes.packdeck, copy);
  assert.ok(copyCustody);

  const generatedBackup = path.join(homes.packdeck, "generated-pd-work-backup");
  fs.cpSync(plugin, generatedBackup, { recursive: true });

  const openFor = (targetHomes: typeof homes) =>
    createPanelRequests(openEngine({ home: homes.packdeck, homes: targetHomes, allowRoots: entityAllowRoots(targetHomes), registerWithCli: false }));

  const linkedGemini = path.join(homes.packdeck, "linked-gemini");
  fs.symlinkSync(homes.gemini, linkedGemini, "junction");
  const linkedHomes = { ...homes, gemini: linkedGemini };
  const linkedPanel = openFor(linkedHomes);

  const altGemini = path.join(homes.packdeck, "alt-gemini");
  write(path.join(altGemini, "plugins", "pd-work", "hooks.json"), originalHooks);
  const replacedGemini = path.join(homes.packdeck, "replaced-gemini");
  fs.symlinkSync(altGemini, replacedGemini, "junction");
  const replacedHomes = { ...homes, gemini: replacedGemini };
  const replacedPanel = openFor(replacedHomes);
  const replacedUnresolvedKey = path.join(replacedGemini, "plugins", "pd-work");
  const otherHomeKey = path.join(homes.packdeck, "other-gemini", "plugins", "pd-work");

  // Rename Work -> Daily before recording ownership so Work's switch-off leaves pd-work enabled in Antigravity.
  panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
  panel["packdeck.profile.rename"]({ name: "Work", nextName: "Daily" });
  panel["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  const baseState = loadState(homes.packdeck);
  const nonSlug = path.join(homes.gemini, "plugins", "vendor-guard");

  const digestTree = (dirs: string[]) => {
    const hash = createHash("sha256");
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) hash.update(`l\0${full}\0${fs.readlinkSync(full)}\n`);
        else if (entry.isDirectory()) { hash.update(`d\0${full}\n`); walk(full); }
        else if (entry.isFile()) hash.update(`f\0${full}\0`).update(fs.readFileSync(full)).update("\n");
      }
    };
    for (const dir of dirs) if (fs.existsSync(dir)) walk(dir);
    return hash.digest("hex");
  };

  type TieCase = { name: string; tied: boolean; testHomes: typeof homes; testPanel: typeof panel; setup: () => void };
  const resetTies = () => {
    fs.rmSync(plugin, { recursive: true, force: true });
    fs.rmSync(path.join(copy, PARTS_RECORD), { recursive: true, force: true });
    fs.rmSync(nonSlug, { recursive: true, force: true });
    saveState(homes.packdeck, { ...baseState, antigravityCopies: {} });
  };
  const ties: TieCase[] = [
    { name: "recorded-state", tied: true, testHomes: homes, testPanel: panel, setup: () => saveState(homes.packdeck, { ...baseState, antigravityCopies: { [copyKey]: copyCustody } }) },
    { name: "recorded-linked-home", tied: true, testHomes: linkedHomes, testPanel: linkedPanel, setup: () => saveState(homes.packdeck, { ...baseState, antigravityCopies: { [copyKey]: copyCustody } }) },
    { name: "recorded-replaced-home", tied: false, testHomes: replacedHomes, testPanel: replacedPanel, setup: () => saveState(homes.packdeck, { ...baseState, antigravityCopies: { [replacedUnresolvedKey]: copyCustody } }) },
    { name: "generated-only", tied: true, testHomes: homes, testPanel: panel, setup: () => fs.cpSync(generatedBackup, plugin, { recursive: true }) },
    { name: "parts-record-only", tied: true, testHomes: homes, testPanel: panel, setup: () => write(path.join(copy, PARTS_RECORD), originalParts) },
    { name: "unrelated-pd", tied: false, testHomes: homes, testPanel: panel, setup: () => {} },
    { name: "other-home-record", tied: false, testHomes: homes, testPanel: panel, setup: () => saveState(homes.packdeck, { ...baseState, antigravityCopies: { [otherHomeKey]: copyCustody } }) },
    { name: "non-slug-with-parts", tied: false, testHomes: homes, testPanel: panel, setup: () => { write(path.join(nonSlug, "hooks.json"), originalHooks); write(path.join(nonSlug, PARTS_RECORD), originalParts); } },
    { name: "wrong-kind-tie-artifacts", tied: false, testHomes: homes, testPanel: panel, setup: () => { write(plugin, "plain-file"); fs.mkdirSync(path.join(copy, PARTS_RECORD), { recursive: true }); } },
  ];

  const installedLabel = "gemini/plugins/pd-work/hooks.json";
  const settingsLabel = "gemini/hooks.json";
  let checked = 0;

  for (const outcome of ["renamed-on", "renamed-off", "deleted"] as const) {
    if (outcome === "renamed-off") panel["packdeck.profile.switch"]({ name: "Daily", enabled: false });
    if (outcome === "deleted") panel["packdeck.profile.delete"]({ name: "Daily" });

    for (const withSettings of [false, true]) {
      for (const tie of ties) {
        const where = `${outcome}, tie=${tie.name}, settings=${withSettings}`;
        resetTies();
        tie.setup();
        const settingsFile = path.join(tie.testHomes.gemini, "hooks.json");
        if (withSettings) write(settingsFile, declared([{ matcher: "run_command", command }]));
        else fs.rmSync(settingsFile, { force: true });
        fs.rmSync(path.join(tie.testHomes.gemini, "config.json"), { force: true });

        const before = tie.name === "recorded-state" && outcome === "renamed-on" && withSettings ? digestTree([homes.packdeck, homes.gemini]) : null;
        const report = computeLoadout(tie.testHomes, homes.packdeck);
        if (before) assert.equal(digestTree([homes.packdeck, homes.gemini]), before, `read-only: ${where}`);

        const agy = report.agents.find((agent) => agent.harness === "antigravity")!;
        const active = agy.entries.filter((entry) => entry.kind === "hook" && entry.activeOnSession);
        const expectedSources = [...(withSettings ? [settingsLabel] : []), ...(tie.tied ? [installedLabel] : [])];
        assert.deepEqual(active.map((entry) => entry.sourceLabel).sort(), expectedSources.sort(), where);
        assert.equal(agy.entries.filter((entry) => entry.resolution === "comparison").length, Number(outcome === "renamed-on"), where);
        assert.equal(agy.totals.loaded, expectedSources.length, where);
        assert.equal(agy.totals.byKind.hook.loaded, expectedSources.length, where);
        assert.equal(agy.totals.duplicate, Number(tie.tied && withSettings), where);
        assert.equal(agy.totals.configOnlyBytes, expectedSources.length * hookBytes, where);
        assert.equal(agy.totals.totalFileBytes, expectedSources.length * hookBytes, where);
        if (tie.tied) {
          const row = active.find((entry) => entry.sourceLabel === installedLabel)!;
          assert.equal(row.resolution, withSettings ? "duplicate" : "active", where);
          if (withSettings) assert.match(row.winnerReason ?? "", /Both hooks may run\./, where);
        }
        if (outcome === "deleted") {
          assert.deepEqual(agy.profileImpacts, [], where);
        } else {
          const [impact] = agy.profileImpacts;
          assert.equal(impact.name, "Daily", where);
          assert.equal(impact.deltaLoadedCount, 0, where);
          assert.equal(impact.deltaTotalFileBytes, 0, where);
        }

        // With approval still standing, packdeck hooks and dedupe must agree on Antigravity duplicates.
        if (withSettings) {
          const installedHook = tie.testPanel["packdeck.hooks.list"]({ sourceKind: "installed" }).find((h) => h.harnesses.includes("antigravity"));
          assert.equal(installedHook?.duplicateStatus.status, tie.tied ? "active-duplicate" : "unique", where);
          const dedupe = tie.testPanel["packdeck.dedupe"]({ fix: false });
          assert.equal(
            dedupe.activeDuplicates.some((dup) => dup.harness === "antigravity" && dup.kind === "hook"),
            tie.tied,
            where,
          );
        }
        fs.rmSync(settingsFile, { force: true });
        checked++;
      }
    }

    if (outcome === "renamed-on") {
      // One switched-off case: disabled former copy stays listed as Disabled with 0 added loaded hooks and hooks list agrees.
      resetTies();
      saveState(homes.packdeck, { ...baseState, antigravityCopies: { [copyKey]: copyCustody } });
      write(path.join(homes.gemini, "hooks.json"), declared([{ matcher: "run_command", command }]));
      write(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: false } } }));
      const offReport = computeLoadout(homes, homes.packdeck);
      const offAgy = offReport.agents.find((agent) => agent.harness === "antigravity")!;
      const offRow = offAgy.entries.find((entry) => entry.sourceLabel === installedLabel);
      assert.equal(offRow?.resolution, "disabled");
      assert.equal(offRow?.statusDetail, "Plugin disabled in config.json");
      assert.equal(offAgy.totals.loaded, 1);
      assert.equal(offAgy.totals.duplicate, 0);
      assert.equal(panel["packdeck.hooks.list"]({ sourceKind: "installed" }).find((h) => h.harnesses.includes("antigravity"))?.duplicateStatus.status, "unique");
      fs.rmSync(path.join(homes.gemini, "config.json"), { force: true });
      fs.rmSync(path.join(homes.gemini, "hooks.json"), { force: true });

      // Paired current + former copies: flipping Daily changes only verified pd-daily, never pd-work.
      const dailyCopy = path.join(homes.gemini, "plugins", "pd-daily");
      fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily"), dailyCopy, { recursive: true });
      const { key: dailyKey, custody: dailyCustody } = grokCustodyOf(homes.packdeck, dailyCopy);
      assert.ok(dailyCustody);
      saveState(homes.packdeck, { ...baseState, antigravityCopies: { [copyKey]: copyCustody, [dailyKey]: dailyCustody } });
      const paired = computeLoadout(homes, homes.packdeck);
      const pairedAgy = paired.agents.find((agent) => agent.harness === "antigravity")!;
      assert.equal(pairedAgy.totals.loaded, 2);
      assert.equal(pairedAgy.profileImpacts[0].deltaLoadedCount, -1);
      assert.equal(pairedAgy.profileImpacts[0].removedItems, 1);
      const text = formatLoadoutText(paired, "antigravity");
      assert.match(text, /gemini\/plugins\/pd-work\/hooks\.json/);
      assert.match(text, /gemini\/plugins\/pd-daily\/hooks\.json/);
      fs.rmSync(dailyCopy, { recursive: true, force: true });
    }
  }
  assert.equal(checked, 54);
});

// VISION.md: when a file or folder cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so.
test("Antigravity former-copy lookup skips plain files and warns on malformed state.json, closed copy folders, and unlistable plugins folders", (t) => {
  const { homes, plugin, panel, write, add, allowAll, profileOn } = openLoadoutFixture(t);
  add("guard", [{ matcher: "Bash", command: "echo guard" }]);
  allowAll();
  profileOn();
  const pluginsDir = path.join(homes.gemini, "plugins");
  const copy = path.join(pluginsDir, "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
  panel["packdeck.profile.rename"]({ name: "Work", nextName: "Daily" });
  panel["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  fs.rmSync(plugin, { recursive: true, force: true });
  const savedState = loadState(homes.packdeck);

  const copyBackup = path.join(homes.packdeck, "copy-backup");
  fs.renameSync(copy, copyBackup);
  write(copy, "not a directory");
  saveState(homes.packdeck, {
    ...savedState,
    antigravityCopies: { [fs.realpathSync.native(copy)]: { identity: "plain", hash: "0".repeat(64) } },
  });
  const plainLoadout = computeLoadout(homes, homes.packdeck);
  assert.equal(plainLoadout.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
  assert.ok(!plainLoadout.warnings.some((w) => w.path === copy));
  assert.ok(!panel["packdeck.dedupe"]({ fix: false }).warnings.some((w) => w.path === copy));
  fs.rmSync(copy, { force: true });
  fs.renameSync(copyBackup, copy);
  saveState(homes.packdeck, { ...savedState, antigravityCopies: {} });

  const statePath = path.join(homes.packdeck, "state.json");
  const validStateText = fs.readFileSync(statePath, "utf8");
  write(statePath, "{broken");
  const badState = computeLoadout(homes, homes.packdeck);
  assert.ok(badState.warnings.some((w) => w.path === statePath && w.scope === "library"));
  const badStateAgy = badState.agents.find((a) => a.harness === "antigravity")!;
  assert.equal(badStateAgy.totals.loaded, 1);
  assert.equal(badStateAgy.profileImpacts[0].deltaLoadedCount, 0);
  write(statePath, validStateText);

  if (process.platform !== "win32" && !readsEverything) {
    for (const [label, deny] of [["denyRead", denyRead], ["denyEntry", denyEntry]] as const) {
      const restore = deny(copy);
      try {
        const loadout = computeLoadout(homes, homes.packdeck);
        assert.equal(loadout.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0, label);
        assert.ok(loadout.warnings.some((w) => w.path === copy && w.scope === "user"), `Loadout warns on closed copy (${label})`);
        const dedupe = panel["packdeck.dedupe"]({ fix: false });
        assert.ok(dedupe.warnings.some((w) => w.code === "unreadable-path" && w.path === copy), `dedupe warns on closed copy (${label})`);
      } finally {
        restore();
      }
    }
  }

  if (!readsEverything) {
    const modes = process.platform === "win32"
      ? ([["denyRead", denyRead]] as const)
      : ([["denyRead", denyRead], ["denyList", denyList], ["denyEntry", denyEntry]] as const);
    for (const [label, deny] of modes) {
      const restore = deny(pluginsDir);
      try {
        const loadout = computeLoadout(homes, homes.packdeck);
        assert.ok(loadout.warnings.some((w) => w.path === pluginsDir && w.scope === "user"), `Loadout warns on plugins/ (${label})`);
        const dedupe = panel["packdeck.dedupe"]({ fix: false });
        assert.ok(dedupe.warnings.some((w) => w.code === "unreadable-path" && w.path === pluginsDir), `dedupe warns on plugins/ (${label})`);
      } finally {
        restore();
      }
    }
  }

  if (process.platform !== "win32" && !readsEverything) {
    const restore = denyRead(homes.gemini);
    try {
      const loadout = computeLoadout(homes, homes.packdeck);
      assert.equal(loadout.agents.find((a) => a.harness === "antigravity")!.folderClosed, true);
      assert.ok(!loadout.warnings.some((w) => w.path === pluginsDir));
    } finally {
      restore();
    }
  }
});

// Intent: packdeck loadout and the Loadout page do not call a settings hook loaded or a duplicate for Codex
// when Codex ignores the event name it stands under, as packdeck hooks and packdeck dedupe do (README.md).
// Rule 1: for an otherwise eligible grouped inline-JSON settings hook in Codex's hooks.json, Loadout counts
// it as loaded for Codex — and marks an identical coexisting pair a duplicate — if and only if its event
// name as written is one of the 14 events Codex runs, while leaving other agents' counts unchanged.
// Rule 2: beside an otherwise eligible grouped inline-JSON Codex settings hook written under a spelling of the same
// event with the same matcher and command, Loadout marks a coexisting, otherwise active approved profile hook for
// Codex as a duplicate if and only if Codex runs that settings event name as written, and active otherwise.
test("bounded check: Loadout counts an eligible grouped Codex settings hook as loaded or a duplicate only on the 14 event names Codex takes, keeps other agents unchanged, and pairs coexisting profile hooks only with active Codex events (145 names in hooks.json, 92 profile pairings)", (t) => {
  const CODEX_TAKEN = new Set([
    "PreModelRequest", "PostModelRequest", "PreToolUse", "PermissionRequest", "PostToolUse",
    "PreCompact", "PostCompact", "SessionStart", "SessionEnd", "UserPromptSubmit",
    "SubagentStart", "SubagentStop", "Stop", "Interrupt",
  ]);
  const spellings = [
    ...CODEX_TAKEN,
    "PostToolUseFailure", "Notification", "PreInvocation", "PostInvocation",
    "TeammateIdle", "TaskCompleted", "BeforeTool", "AfterTool",
  ].flatMap((event) => {
    const snake = event.replace(/(?<!^)([A-Z])/g, "_$1").toLowerCase();
    const candidates: Array<[spelling: string, detailName: string]> = [
      [event, event],
      [event.toLowerCase(), event.toLowerCase()],
      [event.toUpperCase(), event.toUpperCase()],
      [event[0].toLowerCase() + event.slice(1), event[0].toLowerCase() + event.slice(1)],
      [snake, snake],
      [snake.replaceAll("_", "-"), snake.replaceAll("_", "-")],
      [` ${event} `, `" ${event} "`],
    ];
    const seen = new Set<string>();
    return candidates
      .filter(([spelling]) => !seen.has(spelling) && Boolean(seen.add(spelling)))
      .map(([spelling, detailName]) => ({ event, spelling, ignoredDetail: `Codex ignores ${detailName} in settings` }));
  }).map((item, idx) => ({ ...item, matcher: `Case${idx}`, command: `echo case-${idx}.` }));
  assert.equal(spellings.length, 145);

  const { homes, plugin, panel, write, declared, add, allowAll, profileOn } = openLoadoutFixture(t);
  const digest = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const codexFile = path.join(homes.codex, "hooks.json");
  const claudeFile = path.join(homes.claude, "settings.json");

  const spelledTwice = spellings.flatMap(({ spelling, matcher, command }) => [
    { event: spelling, matcher, command },
    { event: spelling, matcher, command },
  ]);
  write(codexFile, declared(spelledTwice));
  const beforeHash = digest(codexFile);
  const twiceReport = computeLoadout(homes, homes.packdeck);
  assert.equal(digest(codexFile), beforeHash, "computeLoadout must not modify ~/.codex/hooks.json");
  const codexTwice = twiceReport.agents.find((a) => a.harness === "codex")!;
  let expectedConfigBytes = 0;
  for (const { spelling, matcher, ignoredDetail } of spellings) {
    const rows = codexTwice.entries.filter((e) => e.kind === "hook" && e.matcher === matcher);
    assert.equal(rows.length, 2, `2 rows for ${JSON.stringify(spelling)}`);
    if (CODEX_TAKEN.has(spelling)) {
      assert.deepEqual(rows.map((r) => r.resolution).sort(), ["active", "duplicate"], JSON.stringify(spelling));
      assert.ok(rows.every((r) => r.activeOnSession && r.event === spelling && !r.statusDetail?.includes("ignores")), JSON.stringify(spelling));
      expectedConfigBytes += rows.reduce((sum, r) => sum + r.descriptionBytes, 0);
    } else {
      assert.deepEqual(rows.map((r) => r.resolution), ["disabled", "disabled"], JSON.stringify(spelling));
      for (const r of rows) {
        assert.equal(r.activeOnSession, false, JSON.stringify(spelling));
        assert.equal(r.event, spelling, `keeps written event ${JSON.stringify(spelling)}`);
        assert.equal(r.name, `${spelling} (${matcher}) · echo`, `keeps written name ${JSON.stringify(spelling)}`);
        assert.equal(r.statusDetail, ignoredDetail, JSON.stringify(spelling));
      }
    }
  }
  assert.equal(codexTwice.totals.loaded, 14 * 2);
  assert.equal(codexTwice.totals.active, 14);
  assert.equal(codexTwice.totals.duplicate, 14);
  assert.equal(codexTwice.totals.disabled, 131 * 2);
  assert.equal(codexTwice.totals.configOnlyBytes, expectedConfigBytes);
  assert.equal(codexTwice.totals.byKind.hook.loaded, 14 * 2);
  assert.equal(codexTwice.totals.byKind.hook.duplicate, 14);
  assert.equal(codexTwice.totals.byKind.hook.disabled, 131 * 2);

  // BeforeTool maps to PreToolUse in displayHookEvent, so pairing it with PreToolUse checks raw-name separation.
  const spelledAndExact = [
    ...spellings.flatMap(({ event, spelling, matcher, command }) => [
      { event: spelling, matcher, command },
      { event, matcher, command },
    ]),
    { event: "BeforeTool", matcher: "AliasCheck", command: "echo alias-check" },
    { event: "PreToolUse", matcher: "AliasCheck", command: "echo alias-check" },
    { event: "", matcher: "BlankEmpty", command: "echo blank-empty" },
    { event: "   ", matcher: "BlankSpaces", command: "echo blank-spaces" },
    { event: "PreToolUse\t", matcher: "TabSuffix", command: "echo tab-suffix" },
  ];
  write(codexFile, declared(spelledAndExact));
  const mixedCodex = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "codex")!;
  for (const { event, spelling, matcher, ignoredDetail } of spellings) {
    const rows = mixedCodex.entries.filter((e) => e.kind === "hook" && e.matcher === matcher);
    assert.equal(rows.length, 2, `mixed 2 rows for ${JSON.stringify(spelling)}`);
    if (CODEX_TAKEN.has(spelling)) {
      assert.deepEqual(rows.map((r) => r.resolution).sort(), ["active", "duplicate"], `mixed exact ${JSON.stringify(spelling)}`);
    } else if (CODEX_TAKEN.has(event)) {
      const exactRow = rows.find((r) => r.event === event);
      const ignoredRow = rows.find((r) => r.event === spelling);
      assert.equal(exactRow?.resolution, "active", `exact stays active beside ${JSON.stringify(spelling)}`);
      assert.equal(ignoredRow?.resolution, "disabled", `misspelled disabled ${JSON.stringify(spelling)}`);
      assert.equal(ignoredRow?.statusDetail, ignoredDetail);
    } else {
      assert.deepEqual(rows.map((r) => r.resolution), ["disabled", "disabled"], `unsupported pair ${JSON.stringify(spelling)}`);
    }
  }
  const aliasRows = mixedCodex.entries.filter((e) => e.kind === "hook" && e.matcher === "AliasCheck");
  assert.equal(aliasRows.find((r) => r.event === "PreToolUse")?.resolution, "active");
  assert.equal(aliasRows.find((r) => r.event === "BeforeTool")?.resolution, "disabled");
  assert.equal(aliasRows.find((r) => r.event === "BeforeTool")?.statusDetail, "Codex ignores BeforeTool in settings");
  assert.equal(mixedCodex.entries.find((e) => e.matcher === "BlankEmpty")?.statusDetail, 'Codex ignores "" in settings');
  assert.equal(mixedCodex.entries.find((e) => e.matcher === "BlankSpaces")?.statusDetail, 'Codex ignores "   " in settings');
  assert.equal(mixedCodex.entries.find((e) => e.matcher === "TabSuffix")?.statusDetail, 'Codex ignores "PreToolUse\\t" in settings');
  const paddedPre = spellings.find(({ spelling }) => spelling === " PreToolUse ")!;
  assert.equal(
    mixedCodex.entries.find((e) => e.matcher === paddedPre.matcher && e.event === " PreToolUse ")?.statusDetail,
    'Codex ignores " PreToolUse " in settings',
  );
  fs.rmSync(codexFile);

  const cursorFile = path.join(homes.cursor, "hooks.json");
  write(cursorFile, declared(spelledTwice));
  const cursorReport = computeLoadout(homes, homes.packdeck);
  const cursorOnly = cursorReport.agents.find((a) => a.harness === "cursor")!;
  const codexEmpty = cursorReport.agents.find((a) => a.harness === "codex")!;
  assert.equal(codexEmpty.totals.loaded, 0);
  assert.equal(cursorOnly.totals.loaded, 145 * 2);
  assert.equal(cursorOnly.totals.duplicate, 145);
  assert.equal(cursorOnly.totals.disabled, 0);
  fs.rmSync(cursorFile);

  // Claude Code ignores misspelled documented Claude Code events too, while leaving unknown events untouched.
  const CLAUDE_DOC_IN_SET = new Set([
    "PreToolUse", "PermissionRequest", "PostToolUse", "PreCompact", "PostCompact", "SessionStart", "SessionEnd",
    "UserPromptSubmit", "SubagentStart", "SubagentStop", "Stop", "Interrupt", "PostToolUseFailure", "Notification",
    "TeammateIdle", "TaskCompleted",
  ]);
  const claudeExpectedLoaded = spellings.filter(({ event, spelling }) => !CLAUDE_DOC_IN_SET.has(event) || spelling === event).length;
  write(claudeFile, declared(spelledTwice));
  const claudeReport = computeLoadout(homes, homes.packdeck);
  const claudeOnly = claudeReport.agents.find((a) => a.harness === "claude")!;
  assert.equal(claudeOnly.totals.loaded, claudeExpectedLoaded * 2);
  assert.equal(claudeOnly.totals.duplicate, claudeExpectedLoaded);
  assert.equal(claudeOnly.totals.disabled, (145 - claudeExpectedLoaded) * 2);
  fs.rmSync(claudeFile);

  write(
    path.join(homes.codex, "hooks", "extra.json"),
    declared([
      { event: "Notification", command: "echo extra-note" },
      { event: "Notification", command: "echo extra-note" },
      { event: "Stop", command: "echo extra-stop" },
      { event: "Stop", command: "echo extra-stop" },
    ]),
  );
  const standaloneScript = path.join(homes.codex, "hooks", "guard.sh");
  write(standaloneScript, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(standaloneScript, 0o755);
  write(
    path.join(homes.codex, "hooks", "commented.json"),
    "// comment keeps file JSONC read-only\n" +
      declared([{ event: "pre_tool_use", command: "echo jsonc-dir-pre" }]),
  );
  write(
    codexFile,
    "// comment keeps file JSONC read-only\n" +
      declared([{ event: "pre_tool_use", command: "echo jsonc-pre" }]),
  );
  const dirReport = computeLoadout(homes, homes.packdeck);
  const dirCodex = dirReport.agents.find((a) => a.harness === "codex")!;
  const extraNotes = dirCodex.entries.filter((e) => e.sourceLabel === "codex/hooks/extra.json" && e.event === "Notification");
  const extraStops = dirCodex.entries.filter((e) => e.sourceLabel === "codex/hooks/extra.json" && e.event === "Stop");
  const scriptRow = dirCodex.entries.find((e) => e.sourceLabel === "codex/hooks/guard.sh");
  const commentedDirRow = dirCodex.entries.find((e) => e.sourceLabel === "codex/hooks/commented.json");
  const jsoncRow = dirCodex.entries.find((e) => e.sourceLabel === "codex/hooks.json");
  assert.deepEqual(extraNotes.map((r) => [r.resolution, r.statusDetail]), [
    ["disabled", "Codex ignores Notification in settings"],
    ["disabled", "Codex ignores Notification in settings"],
  ]);
  assert.deepEqual(extraStops.map((r) => r.resolution).sort(), ["active", "duplicate"]);
  assert.equal(scriptRow?.resolution, "active", "standalone script in ~/.codex/hooks stays active");
  assert.equal(commentedDirRow?.resolution, "disabled");
  assert.equal(commentedDirRow?.event, "pre_tool_use");
  assert.equal(commentedDirRow?.statusDetail, "Codex ignores pre_tool_use in settings");
  assert.equal(jsoncRow?.resolution, "disabled");
  assert.equal(jsoncRow?.event, "pre_tool_use");
  assert.equal(jsoncRow?.statusDetail, `Codex could not read ${codexFile}`);
  const textOut = formatLoadoutText(dirReport, "codex");
  assert.match(textOut, /\[DISABLED\] hook Notification · echo — \d+ B config-only · codex\/hooks\/extra\.json \(Codex ignores Notification in settings\)/);
  assert.match(textOut, /\[DISABLED\] hook pre_tool_use · echo — \d+ B config-only · codex\/hooks\/commented\.json \(Codex ignores pre_tool_use in settings\)/);
  assert.match(textOut, /\[DISABLED\] hook pre_tool_use · echo — \d+ B config-only · codex\/hooks\.json \(Codex could not read /);
  assert.doesNotMatch(textOut, /\[(?:ON|DUPLICATE)\] hook Notification/);
  fs.rmSync(path.join(homes.codex, "hooks"), { recursive: true, force: true });

  // Stashing an ignored Codex hook shows the stash detail, while stashing an ignored Antigravity hook
  // keeps Antigravity's existing ignored-event explanation unchanged.
  write(codexFile, declared([{ event: "pre_tool_use", command: "echo stashed-pre" }]));
  const agyHooksFile = path.join(homes.gemini, "hooks.json");
  write(agyHooksFile, declared([{ event: "UserPromptSubmit", command: "echo agy-stashed" }]));
  const [codexStashedTarget] = panel["packdeck.hooks.list"]({ sourceKind: "installed" }).filter((h) => h.rootId === "codex");
  const [agyStashedTarget] = panel["packdeck.hooks.list"]({ sourceKind: "installed" }).filter((h) => h.rootId === "gemini");
  panel["packdeck.hooks.toggle"]({ id: codexStashedTarget.id, enabled: false });
  panel["packdeck.hooks.toggle"]({ id: agyStashedTarget.id, enabled: false });
  const stashedReport = computeLoadout(homes, homes.packdeck);
  const stashedCodex = stashedReport.agents.find((a) => a.harness === "codex")!;
  const stashedRow = stashedCodex.entries.find((e) => e.kind === "hook");
  assert.equal(stashedRow?.resolution, "disabled");
  assert.equal(stashedRow?.event, "pre_tool_use");
  assert.equal(stashedRow?.statusDetail, "Disabled in Packdeck reversible stash");
  assert.equal(stashedCodex.totals.loaded, 0);
  const stashedAgyRow = stashedReport.agents.find((a) => a.harness === "antigravity")!.entries.find((e) => e.kind === "hook");
  assert.equal(stashedAgyRow?.resolution, "disabled");
  assert.equal(stashedAgyRow?.statusDetail, "Antigravity ignores UserPromptSubmit in settings");
  panel["packdeck.hooks.toggle"]({ id: codexStashedTarget.id, enabled: true });
  panel["packdeck.hooks.toggle"]({ id: agyStashedTarget.id, enabled: true });
  fs.rmSync(codexFile);
  fs.rmSync(agyHooksFile);

  // Enable the profile before writing ~/.codex/hooks.json so Apply writes all 92 approved hooks to the
  // Codex plugin and the 14 exact matches truly coexist with the settings hooks afterward.
  const profileItems = spellings.filter(({ event }) => CODEX_TAKEN.has(event));
  assert.equal(profileItems.length, 92);
  add("codex-guard", profileItems.map(({ event, matcher, command }) => ({ event, matcher, command })));
  allowAll();
  profileOn("Work");
  const writtenCodexPlugin = fs.readFileSync(path.join(plugin, "hooks", "codex-hooks.json"), "utf8");
  for (const { matcher } of profileItems) {
    assert.ok(writtenCodexPlugin.includes(`"${matcher}"`), `generated Codex plugin keeps ${matcher}`);
  }
  write(codexFile, declared(profileItems.map(({ spelling, matcher, command }) => ({ event: spelling, matcher, command }))));

  const profReport = computeLoadout(homes, homes.packdeck);
  const profCodex = profReport.agents.find((a) => a.harness === "codex")!;
  for (const { event, spelling, matcher, ignoredDetail } of profileItems) {
    const rows = profCodex.entries.filter((e) => e.kind === "hook" && e.matcher === matcher);
    const settingsRow = rows.find((r) => r.scope === "installed");
    const profileRow = rows.find((r) => r.scope === "profile");
    assert.ok(settingsRow && profileRow, `settings + profile rows for ${JSON.stringify(spelling)}`);
    if (spelling === event) {
      assert.equal(settingsRow.resolution, "active", `exact settings active: ${spelling}`);
      assert.equal(profileRow.resolution, "duplicate", `exact profile duplicate: ${spelling}`);
    } else {
      assert.equal(settingsRow.resolution, "disabled", `misspelled settings disabled: ${JSON.stringify(spelling)}`);
      assert.equal(settingsRow.event, spelling, `misspelled settings keeps written event: ${JSON.stringify(spelling)}`);
      assert.equal(settingsRow.statusDetail, ignoredDetail);
      assert.equal(profileRow.resolution, "active", `profile stays active beside ${JSON.stringify(spelling)}`);
    }
  }
  assert.equal(profCodex.totals.loaded, 14 * 2 + 78);
  assert.equal(profCodex.totals.active, 92);
  assert.equal(profCodex.totals.duplicate, 14);
  assert.equal(profCodex.totals.disabled, 78);
  const [impact] = profCodex.profileImpacts;
  assert.equal(impact.name, "Work");
  assert.equal(impact.deltaLoadedCount, -92);
  assert.equal(impact.projectedLoadedCount, 14);
  assert.equal(impact.removedItems, 92);
});

for (const change of ["fits", "crosses the limit", "leaves a repeated key", "cannot edit the first plugins key"] as const) test(`Loadout previews the written Antigravity file when a profile edit ${change}`, (t) => {
  const { homes, plugin, panel, write, add, allowAll, profileOn } = openLoadoutFixture(t);
  add("guard", [{ command: "echo guard" }]);
  allowAll();
  profileOn();
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const { key, custody } = grokCustodyOf(homes.packdeck, copy);
  assert.ok(custody);
  saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [key]: custody } });
  panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
  panel["packdeck.profile.create"]({ name: "Other" });
  const config = path.join(homes.gemini, "config.json");
  const off = '"pd-work":{"enabled":false}';
  const text = change === "cannot edit the first plugins key" ? `{"plugins":false,"plugins":{${off}}}`
    : change === "leaves a repeated key" ? `{"plugins":{${off},${off}}}`
    : `{"plugins":{${off}}}`.padEnd(256 * 1024 - (change === "fits" ? 128 : 0));
  write(config, text);
  const load = () => computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  // agy ignores every plugin setting while a key repeats, so its default-on copy runs whatever a switch writes.
  const ignored = change === "leaves a repeated key" || change === "cannot edit the first plugins key";
  const before = load();
  assert.equal(before.totals.byKind.hook.loaded, ignored ? 1 : 0);
  assert.equal(fs.readFileSync(config, "utf8"), text, "the preview writes nothing");
  const preview = before.profileImpacts.find((impact) => impact.name === "Work")!;
  if (change === "cannot edit the first plugins key") {
    assert.equal(preview.deltaLoadedCount, 0);
    assert.throws(() => panel["packdeck.profile.switch"]({ name: "Work", enabled: true }), /plugins is not an object/);
    assert.equal(fs.readFileSync(config, "utf8"), text);
    return;
  }
  panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
  const written = fs.readFileSync(config, "utf8");
  assert.equal(Buffer.byteLength(written) > 256 * 1024, change === "crosses the limit");
  assert.equal(JSON.parse(written).plugins["pd-work"].enabled, change !== "leaves a repeated key");
  const after = load();
  assert.equal(after.totals.byKind.hook.loaded, change === "fits" || ignored ? 1 : 0);
  assert.equal(preview.deltaLoadedCount, after.totals.loaded - before.totals.loaded);
  assert.equal(preview.addedItems, change === "fits" ? 1 : 0);
});

// docs/plugin-parts.md: Loadout counts hooks in an installed Antigravity copy only when Antigravity loads that copy
// under Third-party plugins manifest rules, and previews a verified switch only when switching actually changes loading.
test("bounded check: Loadout disables unloaded Antigravity copies with Third-party plugins reasons, warns on unknown manifests, and previews verified switches accurately", (t) => {
  const { homes, plugin, panel, write, declared, add, allowAll, profileOn } = openLoadoutFixture(t);
  add("guard", [{ matcher: "Bash", command: "echo guard" }]);
  allowAll();
  profileOn();
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, copy, { recursive: true });
  const original = JSON.parse(fs.readFileSync(path.join(copy, "hooks.json"), "utf8"));
  const [id] = Object.keys(original);
  const command: string = original[id].PreToolUse[0].hooks[0].command;
  const program = path.basename(command.split(" ")[0]);
  const oneHookBytes = Buffer.byteLength(`PreToolUse [run_command] ${program}`);
  write(path.join(homes.gemini, "hooks.json"), declared([{ matcher: "run_command", command }]));

  const configFile = path.join(homes.gemini, "config.json");
  const rootManifest = path.join(copy, "plugin.json");
  const preferredDir = path.join(copy, ".antigravity-plugin");
  const earlierDir = path.join(homes.gemini, "plugins", "first");
  const installed = "gemini/plugins/pd-work/hooks.json";

  const cases: Array<{
    name: string;
    setup: () => void;
    setting?: unknown;
    expectedDetail: string | "unknown";
  }> = [
    { name: "missing", setup: () => {}, setting: { enabled: true }, expectedDetail: "No Antigravity plugin manifest in this folder" },
    { name: "broken", setup: () => write(rootManifest, "{"), setting: { enabled: true }, expectedDetail: "Antigravity rejects this plugin manifest" },
    { name: "wrong-type", setup: () => write(rootManifest, JSON.stringify({ version: 1 })), expectedDetail: 'Antigravity rejects this plugin manifest (wrong type of value in "version")' },
    { name: "unsupported-schema", setup: () => write(rootManifest, JSON.stringify({ $schema: "https://agent-plugins.org/schemas/2.0.0/plugin.schema.json" })), expectedDetail: "Antigravity rejects this plugin manifest (unsupported Agent Plugins version)" },
    { name: "starts-off", setup: () => write(rootManifest, JSON.stringify({ name: "pd-work", disabled: true })), expectedDetail: "Disabled in the plugin's own manifest" },
    { name: "starts-off-boolean", setup: () => write(rootManifest, JSON.stringify({ name: "pd-work", disabled: true })), setting: true, expectedDetail: 'Disabled in the plugin\'s own manifest. Antigravity ignores every entry in config.json plugins because of an invalid value for "pd-work"' },
    { name: "preferred-broken", setup: () => { write(rootManifest, JSON.stringify({ name: "pd-work" })); write(path.join(preferredDir, "PLUGIN.JSON"), "{"); }, expectedDetail: "Antigravity rejects this plugin manifest" },
    { name: "earlier-copy", setup: () => { write(rootManifest, JSON.stringify({ name: "pd-work" })); write(path.join(earlierDir, "plugin.json"), JSON.stringify({ name: "pd-work" })); }, expectedDetail: "Antigravity uses an earlier copy of this plugin" },
    { name: "unknown-oversized", setup: () => { write(rootManifest, JSON.stringify({ name: "pd-work" })); write(path.join(preferredDir, "PLUGIN.JSON"), `{}${" ".repeat(256 * 1024)}`); }, expectedDetail: "unknown" },
  ];

  for (const item of cases) {
    fs.rmSync(rootManifest, { recursive: true, force: true });
    fs.rmSync(preferredDir, { recursive: true, force: true });
    fs.rmSync(earlierDir, { recursive: true, force: true });
    fs.rmSync(configFile, { force: true });
    item.setup();
    if (item.setting !== undefined) write(configFile, JSON.stringify({ plugins: { "pd-work": item.setting } }));

    const native = scanNativePlugins(homes, homes.packdeck).plugins.find((p) => p.id === "antigravity:pd-work")!;
    assert.equal(native.state, item.expectedDetail === "unknown" ? "unknown" : "off", item.name);

    const report = computeLoadout(homes, homes.packdeck);
    const agy = report.agents.find((a) => a.harness === "antigravity")!;
    assert.equal(agy.totals.loaded, 1, item.name);
    assert.equal(agy.totals.duplicate, 0, item.name);
    assert.equal(agy.totals.totalFileBytes, oneHookBytes, item.name);
    assert.equal(agy.profileImpacts[0].deltaLoadedCount, 0, item.name);
    const row = agy.entries.find((e) => e.sourceLabel === installed);
    if (item.expectedDetail === "unknown") {
      assert.equal(row, undefined, item.name);
      assert.ok(report.warnings.some((w) => w.path === path.join(preferredDir, "PLUGIN.JSON") && w.message === "Could not check Antigravity plugin manifest"), item.name);
    } else {
      assert.equal(row?.resolution, "disabled", item.name);
      assert.equal(row?.activeOnSession, false, item.name);
      assert.equal(row?.statusDetail, item.expectedDetail, item.name);
    }
  }

  // Verified copy shadowed by an earlier same-name plugin must preview 0 delta when toggling the profile.
  fs.rmSync(copy, { recursive: true, force: true });
  fs.cpSync(plugin, copy, { recursive: true });
  fs.rmSync(earlierDir, { recursive: true, force: true });
  const { key, custody } = grokCustodyOf(homes.packdeck, copy);
  assert.ok(custody);
  saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [key]: custody } });

  for (const earlierState of ["none", "loads", "disabled"] as const) {
    fs.rmSync(earlierDir, { recursive: true, force: true });
    if (earlierState === "loads") write(path.join(earlierDir, "plugin.json"), JSON.stringify({ name: "pd-work" }));
    else if (earlierState === "disabled") write(path.join(earlierDir, "plugin.json"), JSON.stringify({ name: "pd-work", disabled: true }));
    for (const profileEnabled of [true, false]) {
      panel["packdeck.profile.switch"]({ name: "Work", enabled: profileEnabled });
      for (const configEnabled of [true, false]) {
        write(configFile, JSON.stringify({ plugins: { "pd-work": { enabled: configEnabled } } }));
        const agy = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
        const shadowed = earlierState === "loads";
        const loadedNow = !shadowed && configEnabled;
        const loadedAfterFlip = !shadowed && !profileEnabled;
        const expectedDelta = Number(loadedAfterFlip) - Number(loadedNow);
        const where = `verified:${earlierState}:profile=${profileEnabled}:config=${configEnabled}`;
        assert.equal(agy.totals.loaded, 1 + Number(loadedNow), where);
        assert.equal(agy.profileImpacts[0].deltaLoadedCount, expectedDelta, where);
      }
    }
  }

  // One refused entry invalidates every switch until Apply can correct it, even if the entry has no hook or folder.
  panel["packdeck.profile.create"]({ name: "Other" });
  const other = path.join(homes.gemini, "plugins", "pd-other");
  for (const sibling of ["folderless", "foreign", "unrelated"] as const) {
    if (sibling === "foreign") write(path.join(other, "plugin.json"), JSON.stringify({ name: "pd-other" }));
    panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
    const refused = sibling === "unrelated" ? "unknown" : "pd-other";
    write(configFile, JSON.stringify({ plugins: { "pd-work": { enabled: true }, [refused]: false } }));
    const before = computeLoadout(homes, homes.packdeck);
    assert.equal(before.warnings.filter((w) => w.path === configFile && w.message.includes(refused)).length, 1, sibling);
    const current = before.agents.find((a) => a.harness === "antigravity")!;
    const preview = current.profileImpacts.find((impact) => impact.name === "Work")!;
    panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
    const after = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
    const delta = after.totals.byKind.hook.loaded - current.totals.byKind.hook.loaded;
    assert.equal(delta, sibling === "folderless" ? -1 : 0, sibling);
    assert.equal(preview.deltaLoadedCount, delta, `refused ${sibling} key: preview matches Apply`);
  }

  // Whole-pack takeover of an earlier hookless same-name plugin ("first") unshadows/shadows pd-work on flip.
  fs.rmSync(earlierDir, { recursive: true, force: true });
  write(path.join(earlierDir, "plugin.json"), JSON.stringify({ name: "pd-work" }));
  add("first", [], { "skills/helper/SKILL.md": "---\nname: helper\ndescription: Helper skill\n---\nHelp.\n" });
  panel["packdeck.profile.create"]({ name: "First" });
  panel["packdeck.profile.add"]({ name: "First", pack: "first" });
  panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
  panel["packdeck.profile.switch"]({ name: "First", enabled: true });
  write(configFile, JSON.stringify({ plugins: { first: { enabled: true }, "pd-work": { enabled: true } } }));

  const shadowedBefore = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  const firstImpactOff = shadowedBefore.profileImpacts.find((impact) => impact.name === "First")!;
  // First adds 1 skill itself (-1 when turned off) and unshadows pd-work's hook (+1 when turned off) -> net delta 0,
  // addedItems 1 (pd-work hook) and removedItems 1 (helper skill), so check hook-only transition by verifying actual flip.
  panel["packdeck.profile.switch"]({ name: "First", enabled: false });
  const unshadowedAfter = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.equal(unshadowedAfter.totals.byKind.hook.loaded - shadowedBefore.totals.byKind.hook.loaded, 1, "turning First off unshadows pd-work hook");
  assert.equal(firstImpactOff.deltaLoadedCount, unshadowedAfter.totals.loaded - shadowedBefore.totals.loaded, "turning First off preview matches actual delta");
  assert.equal(firstImpactOff.addedItems, 1, "turning First off previews adding the unshadowed pd-work hook");

  const firstImpactOn = unshadowedAfter.profileImpacts.find((impact) => impact.name === "First")!;
  panel["packdeck.profile.switch"]({ name: "First", enabled: true });
  const reShadowedAfter = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.equal(reShadowedAfter.totals.byKind.hook.loaded - unshadowedAfter.totals.byKind.hook.loaded, -1, "turning First on re-shadows pd-work hook");
  assert.equal(firstImpactOn.deltaLoadedCount, reShadowedAfter.totals.loaded - unshadowedAfter.totals.loaded, "turning First on preview matches actual delta");
  assert.equal(firstImpactOn.removedItems, 1, "turning First on previews removing the shadowed pd-work hook");

  // Also test a pure hookless, skill-less takeover pack (deltaLoadedCount is strictly +1 / -1 from unshadowing pd-work alone).
  fs.rmSync(earlierDir, { recursive: true, force: true });
  const bareDir = path.join(homes.gemini, "plugins", "alpha");
  write(path.join(bareDir, "plugin.json"), JSON.stringify({ name: "pd-work" }));
  add("alpha", []);
  panel["packdeck.profile.create"]({ name: "Alpha" });
  panel["packdeck.profile.add"]({ name: "Alpha", pack: "alpha" });
  panel["packdeck.profile.switch"]({ name: "First", enabled: false });
  panel["packdeck.profile.switch"]({ name: "Alpha", enabled: true });
  write(configFile, JSON.stringify({ plugins: { alpha: { enabled: true }, "pd-work": { enabled: true } } }));

  const alphaOnReport = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.equal(alphaOnReport.totals.loaded, 1);
  assert.equal(alphaOnReport.totals.duplicate, 0);
  const alphaImpactOff = alphaOnReport.profileImpacts.find((impact) => impact.name === "Alpha")!;
  assert.deepEqual([alphaImpactOff.deltaLoadedCount, alphaImpactOff.addedItems, alphaImpactOff.removedItems], [1, 1, 0]);
  panel["packdeck.profile.switch"]({ name: "Alpha", enabled: false });
  const alphaOffReport = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.equal(alphaOffReport.totals.loaded, 2);
  assert.equal(alphaOffReport.totals.duplicate, 1);
  const alphaImpactOn = alphaOffReport.profileImpacts.find((impact) => impact.name === "Alpha")!;
  assert.deepEqual([alphaImpactOn.deltaLoadedCount, alphaImpactOn.addedItems, alphaImpactOn.removedItems], [-1, 0, 1]);

  // A takeover writes alpha, not alpha@market. A refused qualified key therefore keeps invalidating every switch.
  for (const qualified of [false, { enabled: true }]) {
    panel["packdeck.profile.switch"]({ name: "Alpha", enabled: true });
    write(configFile, JSON.stringify({ plugins: { "alpha@market": qualified, "pd-work": { enabled: true } } }));
    const before = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
    const preview = before.profileImpacts.find((impact) => impact.name === "Alpha")!;
    panel["packdeck.profile.switch"]({ name: "Alpha", enabled: false });
    const { plugins } = JSON.parse(fs.readFileSync(configFile, "utf8"));
    assert.deepEqual(plugins["alpha@market"], qualified);
    assert.deepEqual(plugins.alpha, { enabled: false });
    const after = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
    const delta = after.totals.loaded - before.totals.loaded;
    assert.equal(delta, qualified === false ? 0 : 1);
    assert.equal(preview.deltaLoadedCount, delta, `qualified takeover: ${JSON.stringify(qualified)}`);
  }
});

// Intent: when Codex cannot read ~/.codex/hooks.json as a whole, Loadout must mark none of its hooks loaded or
// duplicate, must name the refused file rather than an event as the reason, and must keep matching profile hooks
// active while preserving Active/Duplicate counts for valid Codex hooks.json files.
test("bounded check: Loadout marks hooks from a refused Codex hooks.json disabled with the file reason and zero loaded/duplicate counts across all 14 events", (t) => {
  const root = scratchFolder(t, "packdeck-loadout-codex-refused-");
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  for (const name of ["node", "echo"]) writeExecutableStandIn(bin, name);
  restoreLoadoutPath();
  const restore = scopeExecutableSearch(bin);
  restoreLoadoutPath = () => {
    restore();
    restoreLoadoutPath = () => {};
  };
  t.after(() => restoreLoadoutPath());

  const homes = defaultHomes(home);
  for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(dir, { recursive: true });
  const codexFile = path.join(homes.codex, "hooks.json");
  const events = [
    "PreModelRequest", "PostModelRequest", "PreToolUse", "PermissionRequest", "PostToolUse", "PreCompact", "PostCompact",
    "SessionStart", "SessionEnd", "UserPromptSubmit", "SubagentStart", "SubagentStop", "Stop", "Interrupt",
  ];
  assert.equal(events.length, 14);
  const group = (command: string) => ({ hooks: [{ type: "command", command }] });
  const all14Pairs = () => Object.fromEntries(events.map((ev, i) => [ev, [group(`echo ld-${i}.`), group(`echo ld-${i}.`)]]));

  const refusedFiles: Array<{ name: string; content: string | Buffer; rows: number }> = [
    { name: "top-level $schema", content: JSON.stringify({ $schema: "https://example.com/hooks.json", hooks: all14Pairs() }), rows: 28 },
    { name: "sibling group hooks null", content: JSON.stringify({ hooks: { ...all14Pairs(), PreToolUse: [...all14Pairs().PreToolUse, { hooks: null }] } }), rows: 28 },
    { name: "sibling http handler", content: JSON.stringify({ hooks: { ...all14Pairs(), Stop: [...all14Pairs().Stop, { hooks: [{ type: "http", url: "https://example.com" }] }] } }), rows: 29 },
    { name: "jsonc comment", content: `// comment\n${JSON.stringify({ hooks: all14Pairs() })}`, rows: 28 },
    { name: "invalid UTF-8", content: Buffer.concat([Buffer.from(`${JSON.stringify({ hooks: all14Pairs() }).slice(0, -2)},"Other":"`), Buffer.from([0xff]), Buffer.from('"}}')]), rows: 28 },
  ];

  for (const { name, content, rows } of refusedFiles) {
    fs.writeFileSync(codexFile, content);
    const codex = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "codex")!;
    assert.equal(codex.totals.loaded, 0, `loaded 0 for refused file (${name})`);
    assert.equal(codex.totals.duplicate, 0, `duplicate 0 for refused file (${name})`);
    assert.equal(codex.totals.disabled, rows, `all ${rows} rows disabled (${name})`);
    assert.equal(codex.entries.length, rows, `all ${rows} entries listed (${name})`);
    for (const entry of codex.entries) {
      assert.equal(entry.resolution, "disabled", `entry disabled (${name})`);
      assert.equal(entry.statusDetail, `Codex could not read ${codexFile}`, `reason names refused file (${name})`);
      assert.doesNotMatch(entry.statusDetail ?? "", /ignores .* in settings/, `reason must not blame event (${name})`);
    }
  }

  // Valid file control keeps Active and Duplicate counts across all 14 events.
  fs.writeFileSync(codexFile, JSON.stringify({ description: "valid", hooks: all14Pairs() }));
  const validCodex = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "codex")!;
  assert.equal(validCodex.totals.loaded, 28, "valid control loads all 28 hooks");
  assert.equal(validCodex.totals.active, 14, "valid control has 14 active");
  assert.equal(validCodex.totals.duplicate, 14, "valid control has 14 duplicate");
  assert.equal(validCodex.totals.disabled, 0, "valid control has 0 disabled");

  // Profile hook beside a refused hooks.json stays Active (not duplicate) while settings rows stay Disabled.
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const pack = path.join(root, "guard");
  fs.mkdirSync(path.join(pack, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(pack, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }));
  fs.writeFileSync(path.join(pack, "hooks", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [group("echo guard-ok")] } }));
  fs.writeFileSync(codexFile, JSON.stringify({ hooks: { PreToolUse: [group("echo guard-ok"), { hooks: null }] } }));
  engine.add(pack);
  for (const h of engine.hooks({ sourceKind: "library" })) engine.allowPart(h.id, h.approvalHash!);
  engine.createProfile("Work");
  engine.addToProfile("Work", "guard");
  engine.on("Work");

  const withProfile = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "codex")!;
  const installed = withProfile.entries.find((e) => e.scope === "installed")!;
  const profile = withProfile.entries.find((e) => e.scope === "profile")!;
  assert.equal(installed.resolution, "disabled");
  assert.equal(installed.statusDetail, `Codex could not read ${codexFile}`);
  assert.equal(profile.resolution, "active");
  assert.equal(withProfile.totals.loaded, 1);
  assert.equal(withProfile.totals.duplicate, 0);
  assert.equal(withProfile.totals.disabled, 1);
});

// Rule: across 2 profile states, 2 personal-overlap states and 11 bundled Antigravity copy fixtures, plus dedicated
// checks for route anchoring, copy budget, command redaction, native manifest/winner rules, former copies, malformed
// state.json, subagent front matter and server eligibility, Antigravity Loadout counts zero undelivered profile skills,
// commands, subagents or tool servers, counts only enabled eligible parts from loadable copies with secrets redacted,
// and previews direct switches only for verified copies. Switching a native plugin through a whole-pack takeover
// can also reveal or hide an independent copy with the same manifest name.
test("bounded check: Antigravity Loadout excludes undelivered profile parts and counts enabled copy parts (2 profile x 2 personal-overlap x 11 bundled fixtures + real switches and edge checks)", (t) => {
  const root = scratchFolder(t, "packdeck-loadout-agy-parts-");
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  for (const name of ["node", "echo"]) writeExecutableStandIn(bin, name);
  restoreLoadoutPath();
  const restore = scopeExecutableSearch(bin);
  restoreLoadoutPath = () => {
    restore();
    restoreLoadoutPath = () => {};
  };
  t.after(() => restoreLoadoutPath());

  const homes = defaultHomes(home);
  for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok, homes.agents]) fs.mkdirSync(dir, { recursive: true });
  const write = (file: string, content: string | object) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n", "utf8");
  };
  const skillDoc = (name: string, desc: string) => `---\nname: ${name}\ndescription: ${desc}\n---\n\n${desc}.\n`;

  const packDir = path.join(root, "team");
  write(path.join(packDir, ".claude-plugin", "plugin.json"), { name: "team", version: "1.0.0" });
  write(path.join(packDir, "skills", "checklist", "SKILL.md"), skillDoc("checklist", "Prepare a release"));
  write(path.join(packDir, "commands", "ship.md"), "---\ndescription: Check the version\n---\nReview the release notes.\n");
  write(path.join(packDir, "agents", "editor.md"), skillDoc("editor", "Review the draft"));
  write(path.join(packDir, ".mcp.json"), {
    mcpServers: {
      issues: { type: "http", url: "https://issues.example.test/api" },
      "pending-srv": { type: "http", url: "https://pending.example.test/v1" },
      "refused-srv": { command: "npx", args: ["-y", "@example/unpinned"] },
    },
  });

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const added = engine.add(packDir, []);
  const issuesPart = engine.parts().find((p) => p.kind === "server" && p.label === "tool server issues")!;
  assert.equal(issuesPart.status, "needs-yes");
  engine.allowPart(issuesPart.id, issuesPart.hash);
  engine.createProfile("Work");
  engine.addToProfile("Work", added.id);
  engine.on("Work");

  // Confirm the generated plugin holds all four Antigravity-compatible outputs while no copy is installed.
  const generated = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  for (const rel of ["skills/checklist/SKILL.md", "command-skills/ship/SKILL.md", "agents/editor.md", "mcp_config.json"]) {
    assert.ok(fs.existsSync(path.join(generated, rel)), `generated ${rel}`);
  }

  const linked = path.join(root, "linked-gemini");
  fs.symlinkSync(homes.gemini, linked, "junction");
  const linkedHomes = { ...homes, gemini: linked };

  const copyDir = path.join(homes.gemini, "plugins", "pd-work");
  const configPath = path.join(homes.gemini, "config.json");
  const skillsConfigPath = path.join(homes.gemini, "skills.json");
  const personalArchiveDir = path.join(homes.agents, "skills", "archive");
  const outsideSkillDir = path.join(homes.gemini, "plugins", "outside-escape");
  write(path.join(outsideSkillDir, "SKILL.md"), skillDoc("escaped", "Must never load outside copy"));

  const archiveText = skillDoc("archive", "Find archived specifications");
  const auditText = skillDoc("audit", "Check a report");
  const scribeText = skillDoc("scribe", "Summarise a meeting");
  const personalArchiveText = skillDoc("archive", "Personal archive overrides copy");
  const customText = skillDoc("custom", "Custom manifest skill");
  const keptAgentText = skillDoc("kept", "Manifest listed agent");

  const promptMetrics = (name: string, desc: string, fullText: string) => {
    const descBytes = Buffer.byteLength(`${name}: ${desc}`, "utf8");
    const fileBytes = Buffer.byteLength(fullText, "utf8");
    return { descBytes, descTokens: Math.ceil(descBytes / 4), fileBytes };
  };
  const mcpMetrics = (safeObj: Record<string, unknown>) => {
    const bytes = Buffer.byteLength(JSON.stringify(safeObj), "utf8");
    return { bytes };
  };

  const archiveCost = promptMetrics("archive", "Find archived specifications", archiveText);
  const auditCost = promptMetrics("audit", "Check a report", auditText);
  const scribeCost = promptMetrics("scribe", "Summarise a meeting", scribeText);
  const personalCost = promptMetrics("archive", "Personal archive overrides copy", personalArchiveText);
  const customCost = promptMetrics("custom", "Custom manifest skill", customText);
  const keptCost = promptMetrics("kept", "Manifest listed agent", keptAgentText);
  const notesCost = mcpMetrics({ name: "notes", transport: "http", origin: "https://notes.example.test", headers: 1 });
  const runnerCost = mcpMetrics({ name: "runner", transport: "stdio", command: "node", argCount: 1, envVars: 1 });
  const portableCost = mcpMetrics({ name: "portable-srv", transport: "http", origin: "https://portable.example.test" });

  const writeStandardCopy = (opts: { runnerDisabled?: boolean; modifiedArchive?: boolean } = {}) => {
    fs.rmSync(copyDir, { recursive: true, force: true });
    write(path.join(copyDir, "plugin.json"), { name: "pd-work", version: "0.0.0", skills: ["./skills/", "./command-skills/"] });
    write(path.join(copyDir, "skills", "archive", "SKILL.md"), opts.modifiedArchive ? skillDoc("archive", "Edited copy skill") : archiveText);
    write(path.join(copyDir, "command-skills", "audit", "SKILL.md"), auditText);
    write(path.join(copyDir, "commands", "ignored-cmd.md"), "---\ndescription: Claude-only command\n---\nIgnored by Antigravity.\n");
    write(path.join(copyDir, "agents", "scribe.md"), scribeText);
    write(path.join(copyDir, "mcp_config.json"), {
      mcpServers: {
        notes: {
          url: "https://notes.example.test/SECRET_PATH?token=SECRET_QUERY",
          headers: { Authorization: "Bearer SECRET_HEADER" },
        },
        runner: {
          command: path.join(bin, "node"),
          args: ["SECRET_ARG"],
          env: { API_KEY: "SECRET_ENV" },
          ...(opts.runnerDisabled ? { disabled: true } : {}),
        },
      },
    });
  };

  const SECRETS = ["SECRET_PATH", "SECRET_QUERY", "SECRET_HEADER", "SECRET_ARG", "SECRET_ENV"];
  const UNDELIVERED = new Set(["checklist", "ship", "editor", "issues", "pending-srv", "refused-srv", "ignored-cmd", "escaped", "dropped"]);

  type CopyCase = {
    label: string;
    setup: () => { recorded: boolean; useLinked?: boolean };
    enabledCopy: boolean;
    warningIncludes?: string;
    recordedValid: boolean;
    copyParts: Array<{
      name: string;
      kind: "skill" | "agent" | "mcp";
      promptBytes: number;
      promptTokens: number;
      configBytes: number;
      fileBytes: number;
      disabled?: boolean;
      shadowedByPersonal?: boolean;
    }>;
  };

  const stdParts = (opts: { auditOff?: boolean; runnerOff?: boolean; archiveModified?: boolean } = {}): CopyCase["copyParts"] => {
    const aCost = opts.archiveModified ? promptMetrics("archive", "Edited copy skill", skillDoc("archive", "Edited copy skill")) : archiveCost;
    return [
      { name: "archive", kind: "skill", promptBytes: aCost.descBytes, promptTokens: aCost.descTokens, configBytes: 0, fileBytes: aCost.fileBytes, shadowedByPersonal: true },
      { name: "audit", kind: "skill", promptBytes: auditCost.descBytes, promptTokens: auditCost.descTokens, configBytes: 0, fileBytes: auditCost.fileBytes, disabled: opts.auditOff },
      { name: "scribe", kind: "agent", promptBytes: scribeCost.descBytes, promptTokens: scribeCost.descTokens, configBytes: 0, fileBytes: scribeCost.fileBytes },
      { name: "notes", kind: "mcp", promptBytes: 0, promptTokens: 0, configBytes: notesCost.bytes, fileBytes: notesCost.bytes },
      { name: "runner", kind: "mcp", promptBytes: 0, promptTokens: 0, configBytes: runnerCost.bytes, fileBytes: runnerCost.bytes, disabled: opts.runnerOff },
    ];
  };

  const copyCases: CopyCase[] = [
    {
      label: "absent",
      setup: () => {
        fs.rmSync(copyDir, { recursive: true, force: true });
        fs.rmSync(configPath, { force: true });
        fs.rmSync(skillsConfigPath, { force: true });
        return { recorded: false };
      },
      enabledCopy: false,
      recordedValid: false,
      copyParts: [],
    },
    {
      label: "empty",
      setup: () => {
        fs.rmSync(copyDir, { recursive: true, force: true });
        fs.mkdirSync(copyDir, { recursive: true });
        fs.rmSync(configPath, { force: true });
        fs.rmSync(skillsConfigPath, { force: true });
        return { recorded: false };
      },
      enabledCopy: true,
      recordedValid: false,
      copyParts: [],
    },
    {
      label: "default-on",
      setup: () => {
        writeStandardCopy();
        fs.rmSync(configPath, { force: true });
        fs.rmSync(skillsConfigPath, { force: true });
        return { recorded: false };
      },
      enabledCopy: true,
      recordedValid: false,
      copyParts: stdParts(),
    },
    {
      label: "independent-on",
      setup: () => {
        writeStandardCopy();
        write(configPath, { plugins: { "pd-work": { enabled: true } } });
        fs.rmSync(skillsConfigPath, { force: true });
        return { recorded: false };
      },
      enabledCopy: true,
      recordedValid: false,
      copyParts: stdParts(),
    },
    {
      label: "independent-off",
      setup: () => {
        writeStandardCopy();
        write(configPath, { plugins: { "pd-work": { enabled: false } } });
        fs.rmSync(skillsConfigPath, { force: true });
        return { recorded: false };
      },
      enabledCopy: false,
      recordedValid: false,
      copyParts: stdParts(),
    },
    {
      label: "recorded-on",
      setup: () => {
        writeStandardCopy();
        write(configPath, { plugins: { "pd-work": { enabled: true } } });
        fs.rmSync(skillsConfigPath, { force: true });
        return { recorded: true, useLinked: true };
      },
      enabledCopy: true,
      recordedValid: true,
      copyParts: stdParts(),
    },
    {
      label: "recorded-off",
      setup: () => {
        writeStandardCopy();
        write(configPath, { plugins: { "pd-work": { enabled: false } } });
        fs.rmSync(skillsConfigPath, { force: true });
        return { recorded: true, useLinked: true };
      },
      enabledCopy: false,
      recordedValid: true,
      copyParts: stdParts(),
    },
    {
      label: "recorded-modified",
      setup: () => {
        writeStandardCopy();
        const { key, custody } = grokCustodyOf(homes.packdeck, copyDir);
        assert.ok(custody);
        saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [key]: custody } });
        write(path.join(copyDir, "skills", "archive", "SKILL.md"), skillDoc("archive", "Edited copy skill"));
        write(configPath, { plugins: { "pd-work": { enabled: true } } });
        fs.rmSync(skillsConfigPath, { force: true });
        return { recorded: false };
      },
      enabledCopy: true,
      recordedValid: false,
      copyParts: stdParts({ archiveModified: true }),
    },
    {
      label: "invalid-setting-refuses-map",
      setup: () => {
        writeStandardCopy();
        write(configPath, { plugins: { "pd-work": { enabled: false }, "other-bad": false } });
        fs.rmSync(skillsConfigPath, { force: true });
        return { recorded: true };
      },
      enabledCopy: true,
      warningIncludes: "other-bad",
      recordedValid: false,
      copyParts: stdParts(),
    },
    {
      label: "partial-disabled",
      setup: () => {
        writeStandardCopy({ runnerDisabled: true });
        write(configPath, { plugins: { "pd-work": { enabled: true } } });
        write(skillsConfigPath, { exclude: ["audit"] });
        return { recorded: true };
      },
      enabledCopy: true,
      recordedValid: true,
      copyParts: stdParts({ auditOff: true, runnerOff: true }),
    },
    {
      label: "manifest-filtered-and-portable",
      setup: () => {
        fs.rmSync(copyDir, { recursive: true, force: true });
        const schema = "https://agent-plugins.org/schemas/1.1.0/";
        write(path.join(copyDir, ".antigravity-plugin", "plugin.json"), {
          name: "pd-work",
          $schema: `${schema}plugin.schema.json`,
          skills: ["./custom-skills/", "../outside-escape"],
          agents: ["./agents/kept.md"],
        });
        write(path.join(copyDir, "custom-skills", "custom", "SKILL.md"), customText);
        fs.symlinkSync(outsideSkillDir, path.join(copyDir, "custom-skills", "escape-link"), "junction");
        write(path.join(copyDir, "skills", "ignored-default", "SKILL.md"), skillDoc("ignored-default", "Not in manifest.skills"));
        write(path.join(copyDir, "agents", "kept.md"), keptAgentText);
        write(path.join(copyDir, "agents", "dropped.md"), skillDoc("dropped", "Not listed in manifest.agents"));
        write(path.join(copyDir, "mcp.json"), {
          $schema: `${schema}mcp.schema.json`,
          mcpServers: { "portable-srv": { type: "http", url: "https://portable.example.test/SECRET_PATH" } },
        });
        write(configPath, { plugins: { "pd-work": { enabled: true } } });
        fs.rmSync(skillsConfigPath, { force: true });
        return { recorded: false };
      },
      enabledCopy: true,
      recordedValid: false,
      copyParts: [
        { name: "custom", kind: "skill", promptBytes: customCost.descBytes, promptTokens: customCost.descTokens, configBytes: 0, fileBytes: customCost.fileBytes },
        { name: "kept", kind: "agent", promptBytes: keptCost.descBytes, promptTokens: keptCost.descTokens, configBytes: 0, fileBytes: keptCost.fileBytes },
        { name: "portable-srv", kind: "mcp", promptBytes: 0, promptTokens: 0, configBytes: portableCost.bytes, fileBytes: portableCost.bytes },
      ],
    },
  ];

  let checked = 0;
  for (const on of [true, false]) {
    if (on) engine.on("Work");
    else engine.off("Work");

    for (const personalOverlap of [false, true]) {
      if (personalOverlap) write(path.join(personalArchiveDir, "SKILL.md"), personalArchiveText);
      else fs.rmSync(personalArchiveDir, { recursive: true, force: true });

      for (const tc of copyCases) {
        const where = `on=${on}, personal=${personalOverlap}, case=${tc.label}`;
        saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: {} });
        const { recorded, useLinked } = tc.setup();
        if (recorded) {
          const { key, custody } = grokCustodyOf(homes.packdeck, copyDir);
          assert.ok(custody, where);
          saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [key]: custody } });
        }

        const report = computeLoadout(useLinked ? linkedHomes : homes, homes.packdeck);
        const serialized = JSON.stringify(report) + formatLoadoutText(report);
        for (const secret of SECRETS) assert.ok(!serialized.includes(secret), `${where}: leaked ${secret}`);

        if (tc.warningIncludes) {
          assert.ok(report.warnings.some((w) => w.path === configPath && w.message.includes(tc.warningIncludes!)), where);
        }

        const agy = report.agents.find((a) => a.harness === "antigravity")!;
        assert.ok(agy.entries.every((e) => !UNDELIVERED.has(e.name)), `${where}: undelivered entry in ${JSON.stringify(agy.entries.map((e) => e.name))}`);
        assert.ok(agy.entries.every((e) => e.scope !== "profile"), `${where}: no profile entries without hooks`);

        const activeCopy = tc.enabledCopy
          ? tc.copyParts.filter((p) => !p.disabled && !(personalOverlap && p.shadowedByPersonal))
          : [];
        const expectedNames = [
          ...(personalOverlap ? ["archive"] : []),
          ...activeCopy.map((p) => p.name),
        ].sort();
        const actualActive = agy.entries.filter((e) => e.activeOnSession);
        assert.deepEqual(actualActive.map((e) => e.name).sort(), expectedNames, where);
        assert.equal(agy.totals.loaded, expectedNames.length, where);
        assert.equal(agy.totals.duplicate, 0, where);

        const expectedPromptBytes = (personalOverlap ? personalCost.descBytes : 0) + activeCopy.reduce((s, p) => s + p.promptBytes, 0);
        const expectedPromptTokens = (personalOverlap ? personalCost.descTokens : 0) + activeCopy.reduce((s, p) => s + p.promptTokens, 0);
        const expectedConfigBytes = activeCopy.reduce((s, p) => s + p.configBytes, 0);
        const expectedFileBytes = (personalOverlap ? personalCost.fileBytes : 0) + activeCopy.reduce((s, p) => s + p.fileBytes, 0);
        assert.equal(agy.totals.descriptionBytes, expectedPromptBytes, `${where}: prompt bytes`);
        assert.equal(agy.totals.descriptionTokens, expectedPromptTokens, `${where}: prompt tokens`);
        assert.equal(agy.totals.configOnlyBytes, expectedConfigBytes, `${where}: config bytes`);
        assert.equal(agy.totals.totalFileBytes, expectedFileBytes, `${where}: total file bytes`);

        const switchableCopy = tc.copyParts.filter((p) => !p.disabled && !(personalOverlap && p.shadowedByPersonal));
        const flipTo = tc.recordedValid ? !on : tc.enabledCopy;
        const projCopy = flipTo ? switchableCopy : [];
        const [impact] = agy.profileImpacts;
        assert.equal(impact.deltaLoadedCount, projCopy.length - activeCopy.length, `${where}: deltaLoadedCount`);
        assert.equal(
          impact.deltaDescriptionBytes,
          projCopy.reduce((s, p) => s + p.promptBytes, 0) - activeCopy.reduce((s, p) => s + p.promptBytes, 0),
          `${where}: deltaDescriptionBytes`,
        );
        assert.equal(
          impact.deltaDescriptionTokens,
          projCopy.reduce((s, p) => s + p.promptTokens, 0) - activeCopy.reduce((s, p) => s + p.promptTokens, 0),
          `${where}: deltaDescriptionTokens`,
        );
        assert.equal(
          impact.deltaTotalFileBytes,
          projCopy.reduce((s, p) => s + p.fileBytes, 0) - activeCopy.reduce((s, p) => s + p.fileBytes, 0),
          `${where}: deltaTotalFileBytes`,
        );

        // Other agents keep their expected active profile entry counts regardless of Antigravity copy state.
        const claude = report.agents.find((a) => a.harness === "claude")!;
        const codex = report.agents.find((a) => a.harness === "codex")!;
        const grok = report.agents.find((a) => a.harness === "grok")!;
        assert.equal(claude.entries.filter((e) => e.scope === "profile" && e.activeOnSession).length, on ? 4 : 0, `${where}: claude`);
        assert.equal(codex.entries.filter((e) => e.scope === "profile" && e.activeOnSession).length, on ? 3 : 0, `${where}: codex`);
        assert.equal(grok.entries.filter((e) => e.scope === "profile" && e.activeOnSession).length, on ? 3 : 0, `${where}: grok`);
        checked++;
      }
    }
  }
  assert.equal(checked, 44);

  fs.rmSync(personalArchiveDir, { recursive: true, force: true });
  fs.rmSync(skillsConfigPath, { force: true });
  engine.on("Work");
  writeStandardCopy();
  write(configPath, { plugins: { "pd-work": { enabled: true } } });
  const { key, custody } = grokCustodyOf(homes.packdeck, copyDir);
  assert.ok(custody);
  saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [key]: custody } });

  let prev = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.equal(prev.totals.loaded, 5);
  for (const nextOn of [false, true]) {
    if (nextOn) engine.on("Work");
    else engine.off("Work");
    assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).plugins["pd-work"].enabled, nextOn);
    const next = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
    const [imp] = prev.profileImpacts;
    assert.equal(prev.totals.loaded + imp.deltaLoadedCount, next.totals.loaded);
    assert.equal(prev.totals.descriptionBytes + imp.deltaDescriptionBytes, next.totals.descriptionBytes);
    assert.equal(prev.totals.descriptionTokens + imp.deltaDescriptionTokens, next.totals.descriptionTokens);
    assert.equal(prev.totals.totalFileBytes + imp.deltaTotalFileBytes, next.totals.totalFileBytes);
    prev = next;
  }

  const audit = computeBlindSpots(homes, homes.packdeck);
  assert.equal(audit.skippedFolders.some((f) => f.skills.includes("archive") || f.skills.includes("audit")), false);

  const routedInstalled = computeTriggerTest(homes, homes.packdeck, "Find archived specifications", { agent: "antigravity" });
  assert.deepEqual(routedInstalled.agents[0]?.skills, ["archive"]);

  fs.rmSync(copyDir, { recursive: true, force: true });
  const routedAbsent = computeTriggerTest(homes, homes.packdeck, "Prepare a release", { agent: "antigravity" });
  assert.deepEqual(routedAbsent.agents, []);

  const schema = "https://agent-plugins.org/schemas/1.1.0/";
  write(path.join(copyDir, "plugin.json"), { name: "pd-work", $schema: `${schema}plugin.schema.json` });
  write(path.join(copyDir, "mcp.json"), {
    $schema: `${schema}plugin.schema.json`,
    mcpServers: { wrong: { type: "http", url: "https://wrong.example.test" } },
  });
  const wrongSchema = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.equal(wrongSchema.totals.loaded, 0);

  write(path.join(copyDir, "plugin.json"), "{ invalid");
  write(path.join(copyDir, "skills", "archive", "SKILL.md"), archiveText);
  const badManifestReport = computeLoadout(homes, homes.packdeck);
  const badManifestAgy = badManifestReport.agents.find((a) => a.harness === "antigravity")!;
  assert.equal(badManifestAgy.totals.loaded, 0);
  assert.ok(badManifestReport.warnings.some((w) => w.path === path.join(copyDir, "plugin.json")));

  engine.createProfile("Extra");
  const extraCopyDir = path.join(homes.gemini, "plugins", "pd-extra");
  write(path.join(copyDir, "plugin.json"), { name: "pd-work", version: "0.0.0", skills: ["./skills/"] });
  write(path.join(extraCopyDir, "plugin.json"), { name: "pd-extra", version: "0.0.0", skills: ["./skills/"] });
  write(path.join(extraCopyDir, "skills", "archive", "SKILL.md"), skillDoc("archive", "Second copy of archive"));
  write(configPath, { plugins: { "pd-work": { enabled: true }, "pd-extra": { enabled: true } } });
  const dupAgy = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  const dupRows = dupAgy.entries.filter((e) => e.kind === "skill" && e.name === "archive");
  assert.deepEqual(dupRows.map((e) => e.resolution).sort(), ["active", "duplicate"]);
  assert.equal(dupAgy.totals.duplicate, 1);
});

test("Antigravity copy counts a long skill by its front matter and full file size", (t) => {
  const { homes, panel, write } = openLoadoutFixture(t);
  panel["packdeck.profile.create"]({ name: "Work" });
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  write(path.join(copy, "plugin.json"), "{}");
  const file = path.join(copy, "skills", "reference", "SKILL.md");
  const text = "---\nname: api\ndescription: Find an endpoint\n---\n".padEnd(257 * 1024, "x");
  write(file, text);
  const report = computeLoadout(homes, homes.packdeck);
  const agy = report.agents.find((a) => a.harness === "antigravity")!;
  assert.deepEqual(agy.entries.map((e) => [e.name, e.resolution]), [["api", "active"]]);
  assert.equal(agy.totals.descriptionBytes, Buffer.byteLength("api: Find an endpoint"));
  assert.equal(agy.totals.totalFileBytes, Buffer.byteLength(text));
  assert.equal(agy.totals.totalFileTokens, Math.ceil(Buffer.byteLength(text) / 4));
  assert.ok(!report.warnings.some((w) => w.path === file));
});

test("Antigravity copy keeps disabled server spellings without hiding the enabled one", (t) => {
  const { homes, panel, write } = openLoadoutFixture(t);
  panel["packdeck.profile.create"]({ name: "Work" });
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  const schema = "https://agent-plugins.org/schemas/1.1.0/";
  for (const portable of [false, true]) {
    const file = portable ? "mcp.json" : "mcp_config.json";
    const mcpServers = {
      Docs: { command: "old", disabled: true },
      docs: { command: "node" },
      Wiki: { command: "node" },
      wiki: { command: "other", enabled: false },
    };
    write(path.join(copy, "plugin.json"), JSON.stringify(portable ? { $schema: `${schema}plugin.schema.json` } : {}));
    write(path.join(copy, file), JSON.stringify({ mcpServers, ...(portable ? { $schema: `${schema}mcp.schema.json` } : {}) }));
    const agy = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
    assert.deepEqual(agy.entries.map((e) => [e.name, e.resolution]), [
      ["docs", "active"], ["Wiki", "active"], ["Docs", "disabled"], ["wiki", "disabled"],
    ], file);
    const metadata = { name: "docs", transport: "stdio", command: "node", argCount: 0 };
    const wiki = { ...metadata, name: "Wiki" };
    assert.equal(agy.totals.configOnlyBytes, Buffer.byteLength(JSON.stringify(metadata)) + Buffer.byteLength(JSON.stringify(wiki)), file);
  }
});

test("Antigravity copy ignores repeated settings until a switch actually removes the repetition", (t) => {
  const { homes, panel, write, profileOn } = openLoadoutFixture(t);
  profileOn();
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  const config = path.join(homes.gemini, "config.json");
  write(path.join(copy, "plugin.json"), "{}");
  write(path.join(copy, "skills", "archive", "SKILL.md"), "---\nname: archive\ndescription: Save a copy\n---\n");
  const { key, custody } = grokCustodyOf(homes.packdeck, copy);
  assert.ok(custody);
  saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [key]: custody } });
  const read = () => computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  for (const [text, loadedAfterOff] of [
    ['{"plugins":{"pd-work":{"enabled":true,"enabl\\u0065d":false}}}', 0],
    ['{"plugins":{"other":{"enabled":true,"enabled":false},"pd-work":{"enabled":false}}}', 1],
    ['{"plugins":{"pd-work":{},"pd-work":{"enabled":false}}}', 1],
    ['{"plugins":{},"plugins":{"pd-work":{"enabled":false}}}', 1],
  ] as const) {
    write(config, text);
    const report = computeLoadout(homes, homes.packdeck);
    const agy = report.agents.find((a) => a.harness === "antigravity")!;
    assert.equal(agy.totals.loaded, 1, text);
    assert.ok(report.warnings.some((w) => w.path === config && w.message.includes("repeated key")), text);
    assert.equal(agy.profileImpacts[0].deltaLoadedCount, loadedAfterOff - 1, text);
    panel["packdeck.profile.switch"]({ name: "Work", enabled: false });
    assert.equal(read().totals.loaded, loadedAfterOff, text);
    panel["packdeck.profile.switch"]({ name: "Work", enabled: true });
  }
  write(config, '{"plugins":{"pd-work":{"other":1,"other":2,"enabled":false}}}');
  assert.equal(read().totals.loaded, 0);
  write(config, '{/* invalid in config.json */ "plugins":{}}');
  const malformed = computeLoadout(homes, homes.packdeck);
  assert.equal(malformed.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
  assert.ok(malformed.warnings.some((w) => w.path === config && w.message.includes("invalid JSON")));
});

// Antigravity takes an entry whose enabled is null as no switch, so the copy follows its own manifest.
test("Antigravity copy hooks load under a null switch without a warning, and empty groups add none", (t) => {
  const { homes, panel, write, declared } = openLoadoutFixture(t);
  panel["packdeck.profile.create"]({ name: "Work" });
  const copy = path.join(homes.gemini, "plugins", "pd-work");
  const config = path.join(homes.gemini, "config.json");
  write(path.join(copy, "plugin.json"), "{}");
  write(config, JSON.stringify({ plugins: { "pd-work": { enabled: null } } }));
  for (const hooks of [[], [{ command: "echo one" }, { command: "echo two" }]]) {
    write(path.join(copy, "hooks.json"), declared(hooks));
    const report = computeLoadout(homes, homes.packdeck);
    const warnings = report.warnings.filter((w) => w.path === config);
    assert.deepEqual(warnings, []);
    assert.equal(report.agents.find((a) => a.harness === "antigravity")!.totals.loaded, hooks.length);
  }
});

test("Antigravity copy reader anchors routes below gemini home, bounds traversal, redacts inline MCP commands, enforces native manifest/winner/agent/server rules, preserves former hookless copies and handles malformed state.json", (t) => {
  const root = scratchFolder(t, "packdeck-loadout-agy-hardening-");
  const home = path.join(root, "home");
  const homes = defaultHomes(home);
  for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok, homes.agents]) fs.mkdirSync(dir, { recursive: true });
  const write = (file: string, content: string | object) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n", "utf8");
  };
  const skillDoc = (name: string, desc: string) => `---\nname: ${name}\ndescription: ${desc}\n---\n\n${desc}.\n`;

  const packDir = path.join(root, "pack");
  write(path.join(packDir, ".claude-plugin", "plugin.json"), { name: "pack", version: "1.0.0" });
  write(path.join(packDir, "skills", "checklist", "SKILL.md"), skillDoc("checklist", "Prepare a release"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const added = engine.add(packDir, []);
  engine.createProfile("Work");
  engine.addToProfile("Work", added.id);
  engine.on("Work");

  const pluginsDir = path.join(homes.gemini, "plugins");
  const copyDir = path.join(pluginsDir, "pd-work");
  const configPath = path.join(homes.gemini, "config.json");
  const linkedGemini = path.join(root, "linked-gemini");
  fs.symlinkSync(homes.gemini, linkedGemini, "junction");
  const linkedHomes = { ...homes, gemini: linkedGemini };

  const externalCopy = path.join(root, "external-copy");
  write(path.join(externalCopy, "plugin.json"), { name: "pd-work" });
  write(path.join(externalCopy, "skills", "leaked-copy", "SKILL.md"), skillDoc("leaked-copy", "Outside copy"));
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.symlinkSync(externalCopy, copyDir, "junction");
  const linkedCopyReport = computeLoadout(linkedHomes, homes.packdeck);
  assert.equal(linkedCopyReport.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
  assert.ok(linkedCopyReport.warnings.some((w) => w.path === path.join(linkedGemini, "plugins", "pd-work") && /link/i.test(w.message)));
  fs.rmSync(copyDir, { force: true });

  const externalPlugins = path.join(root, "external-plugins");
  write(path.join(externalPlugins, "pd-work", "plugin.json"), { name: "pd-work" });
  write(path.join(externalPlugins, "pd-work", "skills", "leaked-parent", "SKILL.md"), skillDoc("leaked-parent", "Outside plugins dir"));
  fs.rmSync(pluginsDir, { recursive: true, force: true });
  fs.symlinkSync(externalPlugins, pluginsDir, "junction");
  const linkedPluginsReport = computeLoadout(linkedHomes, homes.packdeck);
  assert.equal(linkedPluginsReport.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
  assert.ok(linkedPluginsReport.warnings.some((w) => w.path === path.join(linkedGemini, "plugins") && /link/i.test(w.message)));
  fs.rmSync(pluginsDir, { force: true });
  fs.mkdirSync(pluginsDir, { recursive: true });

  const schema = "https://agent-plugins.org/schemas/1.1.0/";
  const workspaceDir = path.join(root, "workspace");
  write(path.join(workspaceDir, ".mcp.json"), {
    mcpServers: {
      wsInline: { command: "node --token WS_INLINE_SECRET" },
      wsPathArg: { command: "node credentials/WS_PATH_SECRET" },
      wsFlag: { command: "--secret=WS_FLAG_SECRET" },
      wsFlagPath: { command: "--token=tenant/WS_FLAG_PATH_SECRET" },
    },
  });

  write(path.join(copyDir, "plugin.json"), { name: "pd-work" });
  write(path.join(copyDir, "mcp_config.json"), {
    mcpServers: {
      inlineCmd: { command: "node --token COPY_INLINE_SECRET" },
      interpPathArg: { command: "node credentials/INTERP_PATH_SECRET" },
      flagPathArg: { command: "/usr/bin/my-tool --token=tenant/FLAG_PATH_SECRET" },
      ambigPathArg: { command: "/usr/bin/my-tool credentials/AMBIG_PATH_SECRET" },
      ambigPosArg: { command: "/usr/bin/my-tool POS_ARG_SECRET" },
      ambigSpaces: { command: "C:\\Program Files\\nodejs\\node.exe" },
      quotedSpaces: { command: "\"C:\\Program Files\\nodejs\\node.exe\" credentials/QUOTED_SECRET" },
      flagOnly: { command: "--token=tenant/FLAG_ONLY_SECRET" },
      envCmd: { type: "stdio", command: "API_KEY=ENV_INLINE_SECRET /usr/bin/node server.js" },
      emptyObj: {},
      sseOnly: { type: "sse", url: "https://sse.example.test/events" },
      badUrl: { url: "ftp://files.example.test/share" },
    },
  });
  write(path.join(copyDir, "mcp.json"), {
    $schema: `${schema}mcp.schema.json`,
    mcpServers: { portableIgnored: { type: "http", url: "https://portable.example.test/mcp" } },
  });
  const legacyMcpReport = computeLoadout(linkedHomes, homes.packdeck, { workspaceDir });
  const legacyDump = JSON.stringify(legacyMcpReport) + formatLoadoutText(legacyMcpReport);
  for (const secret of [
    "WS_INLINE_SECRET", "WS_PATH_SECRET", "WS_FLAG_SECRET", "WS_FLAG_PATH_SECRET",
    "COPY_INLINE_SECRET", "INTERP_PATH_SECRET", "FLAG_PATH_SECRET", "AMBIG_PATH_SECRET",
    "POS_ARG_SECRET", "QUOTED_SECRET", "FLAG_ONLY_SECRET", "ENV_INLINE_SECRET",
  ]) {
    assert.ok(!legacyDump.includes(secret), `leaked ${secret}`);
  }
  const legacyAgyMcp = legacyMcpReport.agents.find((a) => a.harness === "antigravity")!.entries.filter((e) => e.kind === "mcp" && e.activeOnSession);
  assert.deepEqual(
    legacyAgyMcp.map((e) => [e.name, e.commandSummary, e.sourceLabel]),
    [
      ["ambigPathArg", "command", "gemini/plugins/pd-work/mcp_config.json"],
      ["ambigPosArg", "command", "gemini/plugins/pd-work/mcp_config.json"],
      ["ambigSpaces", "command", "gemini/plugins/pd-work/mcp_config.json"],
      ["envCmd", "node", "gemini/plugins/pd-work/mcp_config.json"],
      ["flagOnly", "command", "gemini/plugins/pd-work/mcp_config.json"],
      ["flagPathArg", "my-tool", "gemini/plugins/pd-work/mcp_config.json"],
      ["inlineCmd", "node", "gemini/plugins/pd-work/mcp_config.json"],
      ["interpPathArg", "node", "gemini/plugins/pd-work/mcp_config.json"],
      ["quotedSpaces", "node.exe", "gemini/plugins/pd-work/mcp_config.json"],
    ],
  );
  const claudeWs = legacyMcpReport.agents.find((a) => a.harness === "claude")!.entries.filter((e) => e.scope === "workspace" && e.kind === "mcp");
  assert.equal(claudeWs.find((e) => e.name === "wsInline")?.commandSummary, "node");
  assert.equal(claudeWs.find((e) => e.name === "wsPathArg")?.commandSummary, "node");
  assert.equal(claudeWs.find((e) => e.name === "wsFlag")?.commandSummary, "command");
  assert.equal(claudeWs.find((e) => e.name === "wsFlagPath")?.commandSummary, "command");

  write(path.join(copyDir, "plugin.json"), { name: "pd-work", $schema: `${schema}plugin.schema.json` });
  write(path.join(copyDir, "mcp_config.json"), {
    mcpServers: {
      legacyOnly: { type: "http", url: "https://legacy.example.test/mcp" },
      sharedSrv: { type: "http", url: "https://legacy-mask.example.test/mcp" },
    },
  });
  write(path.join(copyDir, "mcp.json"), {
    $schema: `${schema}mcp.schema.json`,
    mcpServers: {
      sharedSrv: { type: "streamable-http", url: "https://portable.example.test/SECRET_URL_PATH" },
      portableEmpty: {},
      portableSse: { type: "sse", url: "https://sse3.example.test/events" },
    },
  });
  const portableMcpReport = computeLoadout(linkedHomes, homes.packdeck);
  assert.ok(!(JSON.stringify(portableMcpReport) + formatLoadoutText(portableMcpReport)).includes("SECRET_URL_PATH"));
  const portableAgyMcp = portableMcpReport.agents.find((a) => a.harness === "antigravity")!.entries.filter((e) => e.kind === "mcp" && e.activeOnSession);
  assert.deepEqual(portableAgyMcp.map((e) => [e.name, e.sourceLabel, e.commandSummary]), [
    ["sharedSrv", "gemini/plugins/pd-work/mcp.json", "https://portable.example.test"],
  ]);

  fs.rmSync(path.join(copyDir, "mcp.json"), { force: true });
  const portableMissing = computeLoadout(linkedHomes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.equal(portableMissing.totals.loaded, 0);

  write(path.join(copyDir, "mcp.json"), "{ invalid");
  const portableMalformed = computeLoadout(linkedHomes, homes.packdeck);
  assert.equal(portableMalformed.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
  assert.ok(portableMalformed.warnings.some((w) => w.path === path.join(linkedGemini, "plugins", "pd-work", "mcp.json")));

  write(path.join(copyDir, "mcp.json"), `/* ok */ { "$schema": "${schema}mcp.schema.json", "mcpServers": { "loosePortable": { "url": "https://p.example.test/mcp", }, }, } // closed\n`);
  assert.deepEqual(
    computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!.entries.map((e) => e.name),
    ["loosePortable"],
  );
  write(path.join(copyDir, "mcp.json"), `/* empty */ null`);
  const portableNull = computeLoadout(homes, homes.packdeck);
  assert.equal(portableNull.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
  assert.ok(!portableNull.warnings.some((w) => w.path === path.join(copyDir, "mcp.json")));

  write(path.join(copyDir, "mcp.json"), `\uFEFF{ "$schema": "${schema}mcp.schema.json", "mcpServers": { "bomPortable": { "url": "https://p.example.test/mcp" } } }`);
  const portableBom = computeLoadout(homes, homes.packdeck);
  assert.equal(portableBom.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
  assert.ok(portableBom.warnings.some((w) => w.path === path.join(copyDir, "mcp.json")));

  write(path.join(copyDir, "mcp.json"), `{ "$schema": "${schema}mcp.schema.json", "mcpServers": { "unclosedPortable": { "url": "https://p.example.test/mcp" } } } // eof`);
  const portableUnclosed = computeLoadout(homes, homes.packdeck);
  assert.equal(portableUnclosed.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
  assert.ok(portableUnclosed.warnings.some((w) => w.path === path.join(copyDir, "mcp.json")));

  write(path.join(copyDir, "plugin.json"), { name: "pd-work" });
  write(path.join(copyDir, "mcp_config.json"), `\uFEFF/* ok */ { "mcpServers": { "bomLegacy": { "url": "https://l.example.test/mcp", }, }, } // closed\n`);
  assert.deepEqual(
    computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!.entries.map((e) => e.name),
    ["bomLegacy"],
  );
  write(path.join(copyDir, "mcp_config.json"), `/* empty */ null`);
  const legacyNull = computeLoadout(homes, homes.packdeck);
  assert.equal(legacyNull.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
  assert.ok(!legacyNull.warnings.some((w) => w.path === path.join(copyDir, "mcp_config.json")));

  write(path.join(copyDir, "mcp_config.json"), `{ "mcpServers": { "unclosedLegacy": { "url": "https://l.example.test/mcp" } } } // eof`);
  const legacyUnclosed = computeLoadout(homes, homes.packdeck);
  assert.equal(legacyUnclosed.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
  assert.ok(legacyUnclosed.warnings.some((w) => w.path === path.join(copyDir, "mcp_config.json")));

  fs.rmSync(copyDir, { recursive: true, force: true });
  write(path.join(copyDir, "plugin.json"), { name: "pd-work" });
  write(path.join(copyDir, "agents", "good-flat.md"), "---\nname: good-flat\ndescription: Valid flat\ntools:\n  - Read\n  - Grep\n---\nBody.\n");
  write(path.join(copyDir, "agents", "nested", "agent.md"), "---\ndescription: Nested agent\n---\nBody.\n");
  write(path.join(copyDir, "agents", "planner", "notes.md"), "---\nname: stray-notes\ndescription: Not agent.md\n---\nBody.\n");
  write(path.join(copyDir, "agents", "comma-tools.md"), "---\nname: comma-tools\ndescription: Skipped\ntools: Read, Grep\n---\nBody.\n");
  write(path.join(copyDir, "agents", "quoted-comma.md"), "---\nname: quoted-comma\ndescription: Skipped\ntools: \"Read, Grep\"\n---\nBody.\n");
  write(path.join(copyDir, "agents", "mcp-list.md"), "---\nname: mcp-list\ndescription: Skipped\nmcpServers:\n  - github\n---\nBody.\n");
  write(path.join(copyDir, "agents", "mcp-map.md"), "---\nname: mcp-map\ndescription: Skipped\nmcpServers:\n  github:\n    url: https://mcp.example.test\n---\nBody.\n");
  const defaultAgents = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!.entries.filter((e) => e.kind === "agent");
  assert.deepEqual(defaultAgents.map((e) => e.name).sort(), ["good-flat", "nested"]);

  write(path.join(copyDir, "plugin.json"), {
    name: "pd-work",
    agents: ["./agents/good-flat.md", "./agents/comma-tools.md", "./agents/mcp-list.md"],
  });
  const explicitAgents = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!.entries.filter((e) => e.kind === "agent");
  assert.deepEqual(explicitAgents.map((e) => e.name), ["good-flat"]);

  fs.rmSync(copyDir, { recursive: true, force: true });
  write(path.join(copyDir, "skills", "archive", "SKILL.md"), skillDoc("archive", "Find archived specs"));
  const noManifest = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.equal(noManifest.totals.loaded, 0);
  assert.equal(noManifest.entries.length, 0);

  write(path.join(copyDir, "plugin.json"), { name: "pd-work", version: 5 });
  const badVersion = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.equal(badVersion.totals.loaded, 0);
  assert.equal(badVersion.entries.length, 0);

  fs.rmSync(path.join(copyDir, "plugin.json"), { force: true });
  fs.mkdirSync(path.join(copyDir, "plugin.json"), { recursive: true });
  const dirManifest = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.equal(dirManifest.totals.loaded, 0);
  assert.equal(dirManifest.entries.length, 0);
  fs.rmSync(path.join(copyDir, "plugin.json"), { recursive: true, force: true });

  write(path.join(copyDir, "plugin.json"), "null");
  assert.equal(computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!.totals.loaded, 1);

  fs.rmSync(path.join(copyDir, "plugin.json"), { force: true });
  write(path.join(copyDir, "Plugin.json"), '\uFEFF// comment\n{ "name": "pd-work", "disabled": true, }\n');
  fs.rmSync(configPath, { force: true });
  const startsOff = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.equal(startsOff.totals.loaded, 0);
  assert.equal(startsOff.entries[0]?.resolution, "disabled");
  assert.equal(startsOff.entries[0]?.statusDetail, "Disabled in the plugin's own manifest");

  engine.off("Work");
  const { key: disKey, custody: disCustody } = grokCustodyOf(homes.packdeck, copyDir);
  assert.ok(disCustody);
  saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [disKey]: disCustody } });
  const startsOffProj = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.equal(startsOffProj.totals.loaded, 0);
  assert.equal(startsOffProj.profileImpacts[0].deltaLoadedCount, 1);

  write(configPath, { plugins: { "pd-work": { enabled: true } } });
  assert.equal(computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!.totals.loaded, 1);

  write(configPath, { plugins: { "pd-work": { enabled: null } } });
  const nullOnDisabledManifest = computeLoadout(homes, homes.packdeck);
  assert.equal(nullOnDisabledManifest.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
  assert.ok(!nullOnDisabledManifest.warnings.some((w) => w.path === configPath));

  write(configPath, { plugins: { "other-bad": { enabled: "bad" }, "pd-work": { enabled: true } } });
  const badSiblingKeepsManifestOff = computeLoadout(homes, homes.packdeck);
  assert.equal(badSiblingKeepsManifestOff.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
  assert.ok(badSiblingKeepsManifestOff.warnings.some((w) => w.path === configPath && w.message.includes("other-bad")));

  fs.rmSync(path.join(copyDir, "Plugin.json"), { force: true });
  write(path.join(copyDir, "plugin.json"), { name: "pd-work" });
  write(configPath, { plugins: { "pd-work": { enabled: null } } });
  const nullOnDefaultManifest = computeLoadout(homes, homes.packdeck);
  assert.equal(nullOnDefaultManifest.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 1);
  assert.ok(!nullOnDefaultManifest.warnings.some((w) => w.path === configPath));

  engine.on("Work");
  const { key: bareKey, custody: bareCustody } = grokCustodyOf(homes.packdeck, copyDir);
  assert.ok(bareCustody);
  saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [bareKey]: bareCustody } });
  write(configPath, { plugins: { "pd-work": false } });
  const bareFalseReport = computeLoadout(homes, homes.packdeck);
  assert.ok(bareFalseReport.warnings.some((w) => w.path === configPath && w.message.includes("pd-work")));
  const bareFalseAgy = bareFalseReport.agents.find((a) => a.harness === "antigravity")!;
  assert.equal(bareFalseAgy.totals.loaded, 1);
  assert.equal(bareFalseAgy.profileImpacts[0].deltaLoadedCount, -1);
  engine.off("Work");
  assert.equal(computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);

  engine.on("Work");
  write(configPath, { plugins: { "other-bad": false, "pd-work": { enabled: false } } });
  const badSiblingRefusesDisable = computeLoadout(homes, homes.packdeck);
  assert.ok(badSiblingRefusesDisable.warnings.some((w) => w.path === configPath && w.message.includes("other-bad")));
  const badSiblingAgy = badSiblingRefusesDisable.agents.find((a) => a.harness === "antigravity")!;
  assert.equal(badSiblingAgy.totals.loaded, 1);
  assert.equal(badSiblingAgy.profileImpacts[0].deltaLoadedCount, 0);
  saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: {} });

  fs.rmSync(pluginsDir, { recursive: true, force: true });
  fs.rmSync(configPath, { force: true });
  write(path.join(pluginsDir, "pd-work-1.0", "plugin.json"), { name: "pd-work" });
  write(path.join(copyDir, "plugin.json"), { name: "pd-work" });
  write(path.join(copyDir, "skills", "unique-skill", "SKILL.md"), skillDoc("unique-skill", "Only in later copy"));
  const blockedByEarlier = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.equal(blockedByEarlier.totals.loaded, 0);
  assert.equal(blockedByEarlier.entries[0]?.statusDetail, "Antigravity uses an earlier copy of this plugin");

  write(configPath, { plugins: { "pd-work-1.0": { enabled: false } } });
  assert.equal(computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!.totals.loaded, 1);

  fs.rmSync(pluginsDir, { recursive: true, force: true });
  fs.rmSync(configPath, { force: true });
  engine.createProfile("Alpha");
  engine.createProfile("Beta");
  engine.addToProfile("Alpha", added.id);
  engine.addToProfile("Beta", added.id);
  engine.on("Alpha");
  engine.on("Beta");
  const alphaDir = path.join(pluginsDir, "pd-alpha");
  const betaDir = path.join(pluginsDir, "pd-beta");
  write(path.join(alphaDir, "plugin.json"), { name: "shared-name" });
  write(path.join(alphaDir, "skills", "one", "SKILL.md"), skillDoc("one", "First skill"));
  write(path.join(betaDir, "plugin.json"), { name: "shared-name" });
  write(path.join(betaDir, "skills", "two", "SKILL.md"), skillDoc("two", "Second skill"));
  write(path.join(betaDir, "skills", "three", "SKILL.md"), skillDoc("three", "Third skill"));
  write(configPath, { plugins: { "pd-alpha": { enabled: true }, "pd-beta": { enabled: true } } });
  const { key: alphaKey, custody: alphaCustody } = grokCustodyOf(homes.packdeck, alphaDir);
  assert.ok(alphaCustody);
  saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [alphaKey]: alphaCustody } });

  const alphaOn = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.deepEqual(alphaOn.entries.filter((e) => e.activeOnSession).map((e) => e.name), ["one"]);
  const alphaImpactOff = alphaOn.profileImpacts.find((p) => p.name === "Alpha")!;
  assert.equal(alphaImpactOff.deltaLoadedCount, 1);
  assert.equal(alphaImpactOff.addedItems, 2);
  assert.equal(alphaImpactOff.removedItems, 1);

  engine.off("Alpha");
  const alphaOff = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.deepEqual(alphaOff.entries.filter((e) => e.activeOnSession).map((e) => e.name).sort(), ["three", "two"]);
  const alphaImpactOn = alphaOff.profileImpacts.find((p) => p.name === "Alpha")!;
  assert.equal(alphaImpactOn.deltaLoadedCount, -1);
  assert.equal(alphaImpactOn.addedItems, 1);
  assert.equal(alphaImpactOn.removedItems, 2);

  fs.rmSync(pluginsDir, { recursive: true, force: true });
  fs.rmSync(configPath, { force: true });
  engine.off("Beta");
  engine.deleteProfile("Alpha");
  engine.deleteProfile("Beta");
  engine.on("Work");
  write(path.join(copyDir, "plugin.json"), { name: "pd-work" });
  write(path.join(copyDir, "skills", "archive", "SKILL.md"), skillDoc("archive", "Find archived specs"));
  write(path.join(copyDir, "agents", "scribe.md"), skillDoc("scribe", "Summarise notes"));
  write(path.join(copyDir, "mcp_config.json"), { mcpServers: { notes: { url: "https://notes.example.test/mcp" } } });
  write(path.join(copyDir, PARTS_RECORD), { parts: [] });
  const { key: workKey, custody: workCustody } = grokCustodyOf(homes.packdeck, copyDir);
  assert.ok(workCustody);
  engine.off("Work");
  engine.renameProfile("Work", "Daily");
  engine.on("Daily");
  fs.rmSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), { recursive: true, force: true });
  saveState(homes.packdeck, { ...loadState(homes.packdeck), antigravityCopies: { [workKey]: workCustody } });

  const formerRenamed = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.deepEqual(formerRenamed.entries.filter((e) => e.activeOnSession).map((e) => e.name).sort(), ["archive", "notes", "scribe"]);
  assert.equal(formerRenamed.profileImpacts.find((p) => p.name === "Daily")?.deltaLoadedCount, 0);

  const statePath = path.join(homes.packdeck, "state.json");
  const savedStateText = fs.readFileSync(statePath, "utf8");
  write(statePath, "{broken");
  const badStateReport = computeLoadout(homes, homes.packdeck);
  assert.ok(badStateReport.warnings.some((w) => w.path === statePath && w.scope === "library"));
  const badStateAgy = badStateReport.agents.find((a) => a.harness === "antigravity")!;
  assert.deepEqual(badStateAgy.entries.filter((e) => e.activeOnSession).map((e) => e.name).sort(), ["archive", "notes", "scribe"]);
  assert.equal(badStateAgy.profileImpacts.find((p) => p.name === "Daily")?.deltaLoadedCount, 0);
  write(statePath, savedStateText);

  engine.off("Daily");
  engine.deleteProfile("Daily");
  const formerDeleted = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.deepEqual(formerDeleted.entries.filter((e) => e.activeOnSession).map((e) => e.name).sort(), ["archive", "notes", "scribe"]);

  engine.createProfile("Budget");
  const budgetDir = path.join(pluginsDir, "pd-budget");
  const manyPaths = Array.from({ length: 10005 }, (_, i) => `./missing/s-${i}`);
  manyPaths.push("./skills/");
  write(path.join(budgetDir, "plugin.json"), { name: "pd-budget", skills: manyPaths });
  write(path.join(budgetDir, "skills", "late", "SKILL.md"), skillDoc("late", "Beyond budget"));
  const budgetReport = computeLoadout(homes, homes.packdeck);
  assert.ok(budgetReport.warnings.some((w) => w.path === budgetDir && /10,000-file/.test(w.message)));
  assert.ok(!budgetReport.agents.find((a) => a.harness === "antigravity")!.entries.some((e) => e.name === "late"));

  fs.rmSync(pluginsDir, { recursive: true, force: true });
  fs.rmSync(configPath, { force: true });
  // Unique output and no budget warning are observable here, not the number of walks over a cached listing.
  write(path.join(budgetDir, "plugin.json"), {
    name: "pd-budget",
    agents: Array.from({ length: 15000 }, () => "./agents/"),
  });
  write(path.join(budgetDir, "agents", "single.md"), skillDoc("single", "Only once"));
  const repeatedAgentsReport = computeLoadout(homes, homes.packdeck);
  assert.ok(!repeatedAgentsReport.warnings.some((w) => w.path === budgetDir));
  assert.deepEqual(
    repeatedAgentsReport.agents.find((a) => a.harness === "antigravity")!.entries.filter((e) => e.kind === "agent").map((e) => e.name),
    ["single"],
  );

  fs.rmSync(pluginsDir, { recursive: true, force: true });
  const fileLinks = canLinkFiles(t, root);
  if (fileLinks) {
    const strangerDir = path.join(pluginsDir, "pd-stranger");
    const externalMarker = path.join(root, "external-parts.json");
    write(externalMarker, { parts: [] });
    write(path.join(strangerDir, "plugin.json"), { name: "pd-stranger" });
    write(path.join(strangerDir, "skills", "stranger-skill", "SKILL.md"), skillDoc("stranger-skill", "Unrelated"));
    fs.symlinkSync(externalMarker, path.join(strangerDir, PARTS_RECORD), "file");
    const linkedMarkerReport = computeLoadout(homes, homes.packdeck);
    assert.equal(linkedMarkerReport.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
    assert.ok(linkedMarkerReport.warnings.some((w) => w.path === path.join(strangerDir, PARTS_RECORD) && /link/i.test(w.message)));
    fs.rmSync(pluginsDir, { recursive: true, force: true });
  }

  fs.rmSync(configPath, { force: true });
  const takeoverPackDir = path.join(root, "aaa-team");
  write(path.join(takeoverPackDir, ".claude-plugin", "plugin.json"), { name: "aaa-team", version: "1.0.0" });
  write(path.join(takeoverPackDir, "skills", "lead", "SKILL.md"), skillDoc("lead", "Takeover pack skill"));
  const takeoverPack = engine.add(takeoverPackDir, []);
  engine.createProfile("Takeover");
  engine.addToProfile("Takeover", takeoverPack.id);
  const nativeWinnerDir = path.join(pluginsDir, "aaa-team");
  const laterCopyDir = path.join(pluginsDir, "pd-budget");
  write(path.join(nativeWinnerDir, "plugin.json"), { name: "shared-takeover" });
  write(path.join(laterCopyDir, "plugin.json"), { name: "shared-takeover" });
  write(path.join(laterCopyDir, "skills", "revealed", "SKILL.md"), skillDoc("revealed", "Shown once takeover turns off"));
  write(configPath, { plugins: { "aaa-team": { enabled: true }, "pd-budget": { enabled: true } } });
  engine.on("Takeover");

  const takeoverOn = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.equal(takeoverOn.totals.loaded, 0);
  assert.equal(takeoverOn.entries[0]?.statusDetail, "Antigravity uses an earlier copy of this plugin");
  const takeoverOffPreview = takeoverOn.profileImpacts.find((p) => p.name === "Takeover")!;
  assert.equal(takeoverOffPreview.deltaLoadedCount, 1);
  assert.equal(takeoverOffPreview.addedItems, 1);

  engine.off("Takeover");
  const takeoverOff = computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!;
  assert.deepEqual(takeoverOff.entries.filter((e) => e.activeOnSession).map((e) => e.name), ["revealed"]);
  const takeoverOnPreview = takeoverOff.profileImpacts.find((p) => p.name === "Takeover")!;
  assert.equal(takeoverOnPreview.deltaLoadedCount, -1);
  assert.equal(takeoverOnPreview.removedItems, 1);

  engine.on("Takeover");
  assert.equal(computeLoadout(homes, homes.packdeck).agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);

  fs.rmSync(pluginsDir, { recursive: true, force: true });
  fs.rmSync(configPath, { force: true });
  const extDir = path.join(root, "ext-unreadable-dir");
  fs.mkdirSync(extDir, { recursive: true });
  write(path.join(laterCopyDir, "plugin.json"), {
    name: "pd-budget",
    skills: ["./skills/", "./linked-skills/"],
    agents: ["./agents/", "./linked-agents/"],
  });
  write(path.join(laterCopyDir, "skills", "good-skill", "SKILL.md"), skillDoc("good-skill", "Readable skill"));
  fs.symlinkSync(extDir, path.join(laterCopyDir, "linked-skills"), "junction");
  write(path.join(laterCopyDir, "agents", "good-agent.md"), skillDoc("good-agent", "Readable agent"));
  const linkedAgent = path.join(laterCopyDir, "agents", "linked-agent.md");
  if (fileLinks) {
    const extAgent = path.join(root, "ext-agent.md");
    write(extAgent, skillDoc("ext-agent", "External"));
    fs.symlinkSync(extAgent, linkedAgent, "file");
  }
  fs.symlinkSync(extDir, path.join(laterCopyDir, "linked-agents"), "junction");
  const unreadableLinks = computeLoadout(homes, homes.packdeck);
  assert.deepEqual(
    unreadableLinks.agents.find((a) => a.harness === "antigravity")!.entries.filter((e) => e.activeOnSession).map((e) => e.name).sort(),
    ["good-agent", "good-skill"],
  );
  assert.ok(unreadableLinks.warnings.some((w) => w.path === path.join(laterCopyDir, "linked-skills")));
  assert.ok(unreadableLinks.warnings.some((w) => w.path === path.join(laterCopyDir, "linked-agents")));
  if (fileLinks) assert.ok(unreadableLinks.warnings.some((w) => w.path === linkedAgent));

  fs.symlinkSync(extDir, path.join(laterCopyDir, ".antigravity-plugin"), "junction");
  const unreadableManifestDir = computeLoadout(homes, homes.packdeck);
  assert.equal(unreadableManifestDir.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
  assert.ok(unreadableManifestDir.warnings.some((w) => w.path === path.join(laterCopyDir, ".antigravity-plugin")));
  fs.rmSync(path.join(laterCopyDir, ".antigravity-plugin"), { force: true });

  if (process.platform !== "win32" && !readsEverything) {
    const blockedSkillDir = path.join(laterCopyDir, "skills", "blocked-skill");
    const blockedAgentDir = path.join(laterCopyDir, "agents", "blocked-agent");
    const blockedAgentFile = path.join(laterCopyDir, "agents", "blocked.md");
    write(path.join(blockedSkillDir, "SKILL.md"), skillDoc("blocked-skill", "Hidden"));
    write(path.join(blockedAgentDir, "agent.md"), skillDoc("blocked-agent", "Hidden"));
    write(blockedAgentFile, skillDoc("blocked", "Hidden"));
    const restores = [denyRead(blockedSkillDir), denyRead(blockedAgentDir), denyRead(blockedAgentFile)];
    try {
      const permReport = computeLoadout(homes, homes.packdeck);
      assert.deepEqual(
        permReport.agents.find((a) => a.harness === "antigravity")!.entries.filter((e) => e.activeOnSession).map((e) => e.name).sort(),
        ["good-agent", "good-skill"],
      );
      assert.ok(permReport.warnings.some((w) => w.path === blockedSkillDir));
      assert.ok(permReport.warnings.some((w) => w.path === path.join(blockedAgentDir, "agent.md")));
      assert.ok(permReport.warnings.some((w) => w.path === blockedAgentFile));
    } finally {
      for (const restore of restores) restore();
    }
  }

  fs.rmSync(pluginsDir, { recursive: true, force: true });
  write(path.join(pluginsDir, "third-party-only", "plugin.json"), { name: "third-party-only" });
  write(configPath, { plugins: { "third-party-only": false } });
  const unrelatedOnly = computeLoadout(homes, homes.packdeck);
  assert.equal(unrelatedOnly.agents.find((a) => a.harness === "antigravity")!.totals.loaded, 0);
  assert.ok(!unrelatedOnly.warnings.some((w) => w.path === configPath));
});

// Intent: packdeck loadout and the Loadout page do not call a settings hook loaded or duplicate for Claude Code or
// Grok Build when that agent ignores the written event spelling, while documented Grok Build aliases still count and
// unknown events stay as they are.
// Rule: for every documented Claude Code or Grok Build hook event, Loadout counts an eligible settings hook as loaded
// or duplicate if and only if that agent accepts the written event spelling (including documented Grok Build aliases),
// keeps ignored spellings disabled with the written event name, and leaves coexisting approved profile hooks active
// beside ignored spellings while unknown events stay as they are.
test("bounded check: Loadout excludes ignored Claude Code and Grok Build settings hook event spellings across user, local, TOML, policy, shared and workspace files, preserves documented aliases and unknown events, and keeps coexisting profile hooks active", (t) => {
  const CLAUDE_DOC = new Set([
    "SessionStart", "Setup", "UserPromptSubmit", "UserPromptExpansion", "PreSkillShellCommand",
    "PreToolUse", "PermissionRequest", "PermissionDenied", "PostToolUse", "PostToolUseFailure",
    "PostToolBatch", "Notification", "MessageDisplay", "SubagentStart", "SubagentStop",
    "TaskCreated", "TaskCompleted", "Stop", "StopFailure", "Interrupt", "TeammateIdle",
    "InstructionsLoaded", "ConfigChange", "CwdChanged", "DirectoryAdded", "FileChanged",
    "WorktreeCreate", "WorktreeRemove", "PreCompact", "PostCompact", "PreModelSwitch",
    "PostModelSwitch", "Elicitation", "ElicitationResult", "SessionEnd",
  ]);
  const GROK_ACCEPTED = new Set([
    "session_start", "SessionStart", "sessionStart",
    "user_prompt_submit", "UserPromptSubmit", "beforeSubmitPrompt",
    "pre_tool_use", "PreToolUse", "preToolUse", "beforeShellExecution", "beforeMCPExecution", "beforeReadFile",
    "post_tool_use", "PostToolUse", "postToolUse", "afterShellExecution", "afterMCPExecution", "afterFileEdit", "afterAgentResponse", "afterAgentThought",
    "post_tool_use_failure", "PostToolUseFailure", "postToolUseFailure",
    "stop", "Stop",
    "stop_failure", "StopFailure", "stopFailure",
    "stop_cancelled", "StopCancelled", "stopCancelled",
    "notification", "Notification",
    "permission_denied", "PermissionDenied", "permissionDenied",
    "subagent_start", "SubagentStart", "subagentStart",
    "subagent_stop", "SubagentStop", "subagentStop",
    "subagent_end", "SubagentEnd", "subagentEnd",
    "pre_compact", "PreCompact", "preCompact",
    "post_compact", "PostCompact", "postCompact",
    "session_end", "SessionEnd", "sessionEnd",
  ]);
  assert.equal(CLAUDE_DOC.size, 35);
  assert.equal(GROK_ACCEPTED.size, 54);
  const wrongCaseOf = (event: string) =>
    /[A-Z]/.test(event.slice(1)) ? event[0] + event.slice(1).toLowerCase() : event.toUpperCase();
  const snakeOf = (event: string) => event.replace(/(?<!^)([A-Z])/g, "_$1").toLowerCase();
  const unknownEvents = ["CustomEvent", "BeforeTool", "AfterTool", "PreInvocation", "PostInvocation"];

  const { homes, panel, write, declared, add, allowAll, profileOn } = openLoadoutFixture(t);

  // 1. All 35 Claude Code events (wrong-case + snake_case + padded + exact) + 5 unknown events split across
  // settings.json and settings.local.json.
  const claudeMain: Array<{ event: string; matcher: string; command: string }> = [];
  const claudeLocal: Array<{ event: string; matcher: string; command: string }> = [];
  let idx = 0;
  for (const event of CLAUDE_DOC) {
    const dest = idx % 2 === 0 ? claudeMain : claudeLocal;
    dest.push(
      { event: wrongCaseOf(event), matcher: `W${idx}`, command: `echo w-${idx}` },
      { event: snakeOf(event), matcher: `S${idx}`, command: `echo s-${idx}` },
      { event: ` ${event} `, matcher: `P${idx}`, command: `echo p-${idx}` },
      { event, matcher: `E${idx}`, command: `echo e-${idx}` },
    );
    idx += 1;
  }
  for (const event of unknownEvents) {
    claudeMain.push({ event, matcher: `U${event}`, command: `echo u-${event}` });
  }
  const settingsJson = path.join(homes.claude, "settings.json");
  const settingsLocal = path.join(homes.claude, "settings.local.json");
  write(settingsJson, declared(claudeMain));
  write(settingsLocal, declared(claudeLocal));

  const claudeRep = computeLoadout(homes, homes.packdeck);
  const claudeAgent = claudeRep.agents.find((a) => a.harness === "claude")!;
  const grokSharedAgent = claudeRep.agents.find((a) => a.harness === "grok")!;
  assert.equal(claudeAgent.totals.loaded, 35 + unknownEvents.length);
  assert.equal(claudeAgent.totals.disabled, 35 * 3);
  const claudeHooks = claudeAgent.entries.filter((e) => e.kind === "hook");
  for (const item of [...claudeMain, ...claudeLocal]) {
    const row = claudeHooks.find((e) => e.matcher === item.matcher)!;
    const isExactOrUnknown = CLAUDE_DOC.has(item.event) || unknownEvents.includes(item.event);
    assert.equal(row.resolution, isExactOrUnknown ? "active" : "disabled", `claude ${JSON.stringify(item.event)}`);
    if (!isExactOrUnknown) {
      assert.equal(row.event, item.event, `claude preserves written event ${JSON.stringify(item.event)}`);
      const display = item.event.trim() !== item.event ? JSON.stringify(item.event) : item.event;
      assert.equal(row.statusDetail, `Claude Code ignores ${display} in settings`);
    }
  }
  // Shared Grok reading of ~/.claude/settings*.json: accepts snake_case of Grok events, rejects wrong-case/padded of Grok events.
  const grokSharedHooks = grokSharedAgent.entries.filter((e) => e.kind === "hook");
  const postIdx = [...CLAUDE_DOC].indexOf("PostToolUse");
  assert.equal(grokSharedHooks.find((e) => e.matcher === `S${postIdx}`)?.resolution, "active");
  assert.equal(grokSharedHooks.find((e) => e.matcher === `W${postIdx}`)?.resolution, "disabled");
  assert.equal(grokSharedHooks.find((e) => e.matcher === `W${postIdx}`)?.statusDetail, "Grok Build terminal ignores Posttooluse in settings");
  assert.equal(grokSharedHooks.find((e) => e.matcher === `P${postIdx}`)?.resolution, "disabled");
  assert.equal(grokSharedHooks.find((e) => e.matcher === `P${postIdx}`)?.statusDetail, 'Grok Build terminal ignores " PostToolUse " in settings');
  // Stashing an ignored Claude hook keeps its reversible-stash detail instead of overwriting with ignores detail.
  const ignoredClaudeHook = panel["packdeck.hooks.list"]({ sourceKind: "installed" }).find((h) => h.rootId === "claude" && h.rawEvent === "Posttooluse")!;
  panel["packdeck.hooks.toggle"]({ id: ignoredClaudeHook.id, enabled: false });
  const stashedClaudeRow = computeLoadout(homes, homes.packdeck).agents
    .find((a) => a.harness === "claude")!.entries
    .find((e) => e.matcher === ignoredClaudeHook.matcher)!;
  assert.equal(stashedClaudeRow.resolution, "disabled");
  assert.equal(stashedClaudeRow.statusDetail, "Disabled in Packdeck reversible stash");
  panel["packdeck.hooks.toggle"]({ id: ignoredClaudeHook.id, enabled: true });
  fs.rmSync(settingsJson);
  fs.rmSync(settingsLocal);

  // 2. Grok Build across ~/.grok/hooks/own.json (all 54 accepted spellings + ignored + unknown), ~/.grok/config.toml,
  // ~/.grok/requirements.toml (policy), and ~/.cursor/hooks.json.
  const grokAcceptedItems = [...GROK_ACCEPTED].map((event, i) => ({ event, matcher: `GA${i}`, command: `echo ga-${i}` }));
  const grokIgnoredItems = [
    { event: "Posttooluse", matcher: "GI0", command: "echo gi-0" },
    { event: "POST_TOOL_USE", matcher: "GI1", command: "echo gi-1" },
    { event: "post-tool-use", matcher: "GI2", command: "echo gi-2" },
    { event: "STOP", matcher: "GI3", command: "echo gi-3" },
    { event: "Stopcancelled", matcher: "GI4", command: "echo gi-4" },
    { event: "Subagentend", matcher: "GI5", command: "echo gi-5" },
    { event: "userPromptSubmit", matcher: "GI6", command: "echo gi-6" },
    { event: "AfterShellExecution", matcher: "GI7", command: "echo gi-7" },
    { event: " PostToolUse ", matcher: "GI8", command: "echo gi-8" },
  ];
  const grokUnknownItems = unknownEvents.map((event, i) => ({ event, matcher: `GU${i}`, command: `echo gu-${i}` }));
  write(path.join(homes.grok, "hooks", "own.json"), declared([...grokAcceptedItems, ...grokIgnoredItems, ...grokUnknownItems]));
  write(path.join(homes.grok, "config.toml"), [
    "[[hooks.Posttooluse]]",
    'matcher = "TomlIgn"',
    "[[hooks.Posttooluse.hooks]]",
    'type = "command"',
    'command = "echo toml-ign"',
    "",
    "[[hooks.post_tool_use]]",
    'matcher = "TomlOk"',
    "[[hooks.post_tool_use.hooks]]",
    'type = "command"',
    'command = "echo toml-ok"',
    "",
  ].join("\n"));
  write(path.join(homes.grok, "requirements.toml"), [
    "[[hooks.Posttooluse]]",
    'matcher = "PolIgn"',
    "[[hooks.Posttooluse.hooks]]",
    'type = "command"',
    'command = "echo pol-ign"',
    "",
    "[[hooks.PostToolUse]]",
    'matcher = "PolOk"',
    "[[hooks.PostToolUse.hooks]]",
    'type = "command"',
    'command = "echo pol-ok"',
    "",
  ].join("\n"));
  write(path.join(homes.cursor, "hooks.json"), declared([
    { event: "Posttooluse", matcher: "CurIgn", command: "echo cur-ign" },
    { event: "afterShellExecution", matcher: "CurOk", command: "echo cur-ok" },
  ]));

  const grokRep = computeLoadout(homes, homes.packdeck);
  const grokAgent = grokRep.agents.find((a) => a.harness === "grok")!;
  const grokEntries = grokAgent.entries.filter((e) => e.kind === "hook");
  for (const item of [...grokAcceptedItems, ...grokUnknownItems]) {
    assert.equal(grokEntries.find((e) => e.matcher === item.matcher)?.resolution, "active", `grok active ${item.event}`);
  }
  for (const item of grokIgnoredItems) {
    const row = grokEntries.find((e) => e.matcher === item.matcher)!;
    assert.equal(row.resolution, "disabled", `grok disabled ${JSON.stringify(item.event)}`);
    assert.equal(row.event, item.event);
    const display = item.event.trim() !== item.event ? JSON.stringify(item.event) : item.event;
    assert.equal(row.statusDetail, `Grok Build terminal ignores ${display} in settings`);
  }
  assert.equal(grokEntries.find((e) => e.matcher === "TomlIgn")?.resolution, "disabled");
  assert.equal(grokEntries.find((e) => e.matcher === "TomlIgn")?.statusDetail, "Grok Build terminal ignores Posttooluse in settings");
  assert.equal(grokEntries.find((e) => e.matcher === "TomlOk")?.resolution, "active");
  assert.equal(grokEntries.find((e) => e.matcher === "PolIgn")?.resolution, "disabled");
  assert.equal(grokEntries.find((e) => e.matcher === "PolIgn")?.statusDetail, "Grok Build terminal ignores Posttooluse in settings");
  assert.equal(grokEntries.find((e) => e.matcher === "PolOk")?.resolution, "active");
  assert.equal(grokEntries.find((e) => e.matcher === "CurIgn")?.resolution, "disabled");
  assert.equal(grokEntries.find((e) => e.matcher === "CurOk")?.resolution, "active");
  const grokText = formatLoadoutText(grokRep, "grok");
  assert.match(grokText, /\[DISABLED\] hook Posttooluse .*Grok Build terminal ignores Posttooluse in settings/);
  assert.doesNotMatch(grokText, /\[(?:ON|DUPLICATE)\] hook Posttooluse/);

  // Clean up installed Grok/Cursor files before workspace & coexisting profile checks.
  fs.rmSync(path.join(homes.grok, "hooks"), { recursive: true, force: true });
  fs.rmSync(path.join(homes.grok, "config.toml"));
  fs.rmSync(path.join(homes.grok, "requirements.toml"));
  fs.rmSync(path.join(homes.cursor, "hooks.json"));

  // 3. Workspace .claude/settings.json, .claude/settings.local.json and .cursor/hooks.json.
  const workspace = path.join(homes.userHome!, "repo");
  write(path.join(workspace, ".claude", "settings.json"), declared([
    { event: "Posttooluse", matcher: "WsWrong", command: "echo ws-wrong" },
    { event: "post_tool_use", matcher: "WsSnake", command: "echo ws-snake" },
    { event: "PostToolUse", matcher: "WsExact", command: "echo ws-exact" },
  ]));
  write(path.join(workspace, ".claude", "settings.local.json"), declared([
    { event: "STOP", matcher: "WsStop", command: "echo ws-stop" },
  ]));
  write(path.join(workspace, ".cursor", "hooks.json"), declared([
    { event: "Posttooluse", matcher: "WsCurIgn", command: "echo ws-cur-ign" },
    { event: "afterShellExecution", matcher: "WsCurOk", command: "echo ws-cur-ok" },
  ]));
  const wsRep = computeLoadout(homes, homes.packdeck, { workspaceDir: workspace });
  const wsClaude = wsRep.agents.find((a) => a.harness === "claude")!.entries.filter((e) => e.scope === "workspace" && e.kind === "hook");
  const wsGrok = wsRep.agents.find((a) => a.harness === "grok")!.entries.filter((e) => e.scope === "workspace" && e.kind === "hook");
  assert.equal(wsClaude.find((e) => e.matcher === "WsWrong")?.resolution, "disabled");
  assert.equal(wsClaude.find((e) => e.matcher === "WsWrong")?.statusDetail, "Claude Code ignores Posttooluse in settings");
  assert.equal(wsClaude.find((e) => e.matcher === "WsSnake")?.resolution, "disabled");
  assert.equal(wsClaude.find((e) => e.matcher === "WsSnake")?.statusDetail, "Claude Code ignores post_tool_use in settings");
  assert.equal(wsClaude.find((e) => e.matcher === "WsStop")?.resolution, "disabled");
  assert.equal(wsClaude.find((e) => e.matcher === "WsExact")?.resolution, "active");
  assert.equal(wsGrok.find((e) => e.matcher === "WsWrong")?.resolution, "disabled");
  assert.equal(wsGrok.find((e) => e.matcher === "WsSnake")?.resolution, "active");
  assert.equal(wsGrok.find((e) => e.matcher === "WsCurIgn")?.resolution, "disabled");
  assert.equal(wsGrok.find((e) => e.matcher === "WsCurOk")?.resolution, "active");

  // 4. Coexisting approved profile hooks stay active beside ignored settings hooks and become duplicate beside exact/alias hooks.
  add("guard", [
    { event: "PostToolUse", matcher: "IgnPair", command: "echo pair-ign" },
    { event: "PostToolUse", matcher: "SnakePair", command: "echo pair-snake" },
    { event: "PostToolUse", matcher: "ExactPair", command: "echo pair-exact" },
  ]);
  allowAll();
  profileOn("Work");
  write(settingsJson, declared([
    { event: "Posttooluse", matcher: "IgnPair", command: "echo pair-ign" },
    { event: "post_tool_use", matcher: "SnakePair", command: "echo pair-snake" },
    { event: "PostToolUse", matcher: "ExactPair", command: "echo pair-exact" },
  ]));
  const pairRep = computeLoadout(homes, homes.packdeck);
  const pairClaude = pairRep.agents.find((a) => a.harness === "claude")!;
  const pairGrok = pairRep.agents.find((a) => a.harness === "grok")!;
  assert.equal(pairClaude.entries.find((e) => e.scope === "profile" && e.matcher === "IgnPair")?.resolution, "active");
  assert.equal(pairClaude.entries.find((e) => e.scope === "installed" && e.matcher === "IgnPair")?.resolution, "disabled");
  assert.equal(pairClaude.entries.find((e) => e.scope === "profile" && e.matcher === "SnakePair")?.resolution, "active");
  assert.equal(pairClaude.entries.find((e) => e.scope === "installed" && e.matcher === "SnakePair")?.resolution, "disabled");
  assert.equal(pairClaude.entries.find((e) => e.scope === "profile" && e.matcher === "ExactPair")?.resolution, "duplicate");
  assert.equal(pairClaude.totals.loaded, 4);
  assert.equal(pairClaude.totals.active, 3);
  assert.equal(pairClaude.totals.duplicate, 1);
  assert.equal(pairClaude.totals.disabled, 2);

  assert.equal(pairGrok.entries.find((e) => e.scope === "profile" && e.matcher === "IgnPair")?.resolution, "active");
  assert.equal(pairGrok.entries.find((e) => e.scope === "installed" && e.matcher === "IgnPair")?.resolution, "disabled");
  assert.equal(pairGrok.entries.find((e) => e.scope === "profile" && e.matcher === "SnakePair")?.resolution, "duplicate");
  assert.equal(pairGrok.entries.find((e) => e.scope === "profile" && e.matcher === "ExactPair")?.resolution, "duplicate");
  assert.equal(pairGrok.totals.loaded, 5);
  assert.equal(pairGrok.totals.active, 3);
  assert.equal(pairGrok.totals.duplicate, 2);
  assert.equal(pairGrok.totals.disabled, 1);
});
