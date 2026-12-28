import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { shellVariables } from "../src/hook-home.ts";
import {
  computeLoadout,
  computeProfileImpact,
  estimateTokens,
  formatLoadoutText,
  resolveLoadoutEntries,
  summarizeLoadoutEntries,
  type LoadoutItemKind,
  type LoadoutScope,
  type RawLoadoutEntry,
} from "../src/loadout.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { antigravityMatcher } from "../src/plugin-parts.ts";
import { scopeExecutableSearch, scopeHomeFolder, writeExecutableStandIn } from "./executable-stand-in.ts";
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

// Intent: Loadout view compares a pack's hook with Antigravity's settings hooks by Antigravity's own tool names,
// so run_command matches the pack's Bash and Bash does not.
// Rule: for Antigravity in Loadout, while its folder can be opened, an approved pack hook from an active profile is included
// only when Packdeck would write it for Antigravity, carries the matcher Packdeck writes for Antigravity (translated tool
// names on PreToolUse and PostToolUse, and no matcher on SessionStart and Stop), and is marked Duplicate exactly when an
// active hook in Antigravity's settings or an earlier approved active-profile hook shares its normalized event, command text,
// and Antigravity matcher (treating * and no matcher alike).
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
    add(name: string, hooks: FixtureHook[]) {
      const pack = path.join(root, name);
      write(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version: "1.0.0" }));
      write(path.join(pack, "hooks", "hooks.json"), declared(hooks));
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

test("bounded check: Antigravity Loadout carries the matcher Packdeck writes and marks a pack hook duplicate against Antigravity settings exactly when the matchers match (every one or two of 10 tools and both wildcards across 3 settings naming modes)", (t) => {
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
    let expectedDuplicates = 0;
    for (let index = 0; index < matchers.length; index++) {
      const packMatcher = matchers[index];
      const partId = idByIndex.get(index)!;
      const entry = byPartId.get(partId);
      if (!known(packMatcher)) {
        assert.equal(entry, undefined, `unwritten hook ${packMatcher} must be absent (${mode.label})`);
      } else {
        const expectedMatcher = written.get(partId)!;
        const shouldDup = mode.matches(packMatcher);
        if (shouldDup) expectedDuplicates++;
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
        assert.equal(entry.resolution, shouldDup ? "duplicate" : "active", `resolution for ${packMatcher} (${mode.label})`);
        if (shouldDup) assert.match(entry.winnerReason ?? "", /gemini\/hooks\.json/);
      }
      checked++;
    }
    assert.equal(agy.totals.duplicate, expectedDuplicates, `duplicate total (${mode.label})`);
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
      (grouped[event] ??= []).push(
        matcher === undefined && (event === "SessionStart" || event === "Stop")
          ? { type: "command", command }
          : { ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command }] },
      );
    }
    return { hooks: grouped };
  };

  const settingsCases = cases.filter((c) => !c.sameProfileTwin);
  const states: Array<{
    label: string;
    doc: Record<string, unknown>;
    expectedDuplicate: (c: HookCase) => boolean;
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
      expectedDuplicate: (c) => c.writtenForAntigravity && !c.unapproved,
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
      expectedDuplicate: (c) => c.writtenForAntigravity && !c.unapproved && (c.claudeMatchesAntigravity || Boolean(c.sameProfileTwin)),
    },
    {
      label: "empty Antigravity settings",
      doc: { hooks: {} },
      expectedDuplicate: (c) => Boolean(c.sameProfileTwin),
    },
    {
      label: "disabled Antigravity settings group",
      doc: {
        "disabled-group": {
          enabled: false,
          PreToolUse: [{ matcher: matcherFor(cases[0]), hooks: [{ type: "command", command: "echo pre-bash" }] }],
        },
      },
      expectedDuplicate: (c) => Boolean(c.sameProfileTwin),
    },
  ];

  let checked = 0;
  for (const state of states) {
    writeAgySettings(state.doc);
    const report = computeLoadout(homes, homes.packdeck);
    const agy = report.agents.find((agent) => agent.harness === "antigravity")!;
    const agyProfileHooks = agy.entries.filter((entry) => entry.kind === "hook" && entry.scope === "profile");
    const byPartId = new Map(agyProfileHooks.map((entry) => [entry.id.split(":").at(-1)!, entry]));

    let expectedDuplicates = 0;
    for (const c of cases) {
      const entry = byPartId.get(idByTag.get(c.tag)!);
      if (!c.writtenForAntigravity) {
        assert.equal(entry, undefined, `unwritten hook ${c.tag} must stay absent (${state.label})`);
      } else {
        assert.ok(entry, `written hook ${c.tag} must be present (${state.label})`);
        assert.equal(entry.matcher ?? "", matcherFor(c), `matcher for ${c.tag} (${state.label})`);
        const shouldDup = !c.unapproved && state.expectedDuplicate(c);
        if (shouldDup) expectedDuplicates++;
        const expectedRes = c.unapproved ? "needs-approval" : shouldDup ? "duplicate" : "active";
        assert.equal(entry.resolution, expectedRes, `resolution for ${c.tag} (${state.label})`);
        if (c.sameProfileTwin && (state.label === "empty Antigravity settings" || state.label === "disabled Antigravity settings group")) {
          assert.match(entry.winnerReason ?? "", /profile:Work \(guard\)/, `twin duplicates earlier profile hook (${state.label})`);
        }
      }
      checked++;
    }
    assert.equal(agy.totals.duplicate, expectedDuplicates, `duplicate total (${state.label})`);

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
    panel["packdeck.profile.add"]({ name: "Work", pack: addedTwin.id });
    panel["packdeck.profile.switch"]({ name: "Work", enabled: true });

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
    assert.deepEqual(
      agy.entries.filter((e) => e.scope === "profile" && e.matcher === "find_by_name").map((e) => e.resolution).sort(),
      ["active", "duplicate"],
      `${homeName} / antigravity: same pack script across two packs must report Duplicate`,
    );
    if (homeName === "plain") {
      // Plain home has no spaces so Antigravity writes Bash, Write, Grep, Glob, WebFetch and unquoted Task.
      assert.equal(agy.totals.duplicate, 4, "plain / antigravity: Bash, Write, Glob and WebFetch match via Antigravity tool names");
      assert.equal(agy.entries.find((e) => e.scope === "profile" && e.matcher === "run_command")?.resolution, "duplicate");
      assert.equal(agy.entries.find((e) => e.scope === "profile" && e.matcher === "write_to_file|write_file")?.resolution, "duplicate");
      assert.equal(agy.entries.find((e) => e.scope === "profile" && e.matcher === "grep_search")?.resolution, "active");
      assert.deepEqual(
        agy.entries.filter((e) => e.scope === "profile" && e.matcher === "read_url_content").map((e) => e.resolution).sort(),
        ["active", "duplicate"],
      );
    } else {
      // Spaced home requires quoting on home-path hooks, leaving only unquoted Glob (2) and unquoted Task (1).
      assert.equal(agy.totals.duplicate, 1, "spaced / antigravity: only unquoted Glob script duplicates");
      assert.equal(agy.entries.filter((e) => e.scope === "profile").length, 3, "spaced / antigravity skips quoted commands");
    }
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

// Intent: Loadout calls hooks from two packs one hook that runs twice only when the pack files they start hold
// the same bytes through the same launcher and take the same arguments (keeping per-pack plugin-root file
// arguments distinct across packs).
// Rule: for two approved pack hooks targeting the same agent, event, and matcher, Loadout marks the second
// Duplicate (runs twice) iff they start pack scripts with identical bytes through the same launcher with identical
// arguments, or start the same installed program with identical arguments (with pack-root paths scoped per pack).
test("bounded check: Loadout marks two packs' hooks Duplicate iff started pack scripts hold the same bytes through the same launcher with the same arguments (36-pair Cartesian matrix + ruby, shebang, empty-file, pack-root arg, ~/ arg, cross-profile, unapproved, and Antigravity checks)", (t) => {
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
  const treeDigest = (dirs: string[]) => {
    const hash = createHash("sha256");
    const walk = (base: string, dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(base, full);
        const st = fs.lstatSync(full);
        hash.update(`${rel}|${st.isDirectory() ? "D" : st.isSymbolicLink() ? "L" : "F"}|${st.size}\n`);
        if (st.isDirectory()) walk(base, full);
        else if (st.isFile()) hash.update(fs.readFileSync(full));
      }
    };
    for (const dir of dirs) {
      hash.update(`===${dir}===\n`);
      if (fs.existsSync(dir)) walk(dir, dir);
    }
    return hash.digest("hex");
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

  // Unapproved second pack hook with identical bytes must stay needs-approval, never duplicate.
  alphaHooks.push({ event: "PreToolUse", matcher: "UnapprovedTwin", command: `sh "${ROOT}/hooks/shared.sh" --pending` });
  betaHooks.push({ event: "PreToolUse", matcher: "UnapprovedTwin", command: `sh "${ROOT}/hooks/shared.sh" --pending` });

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
    if (h.packId === b.id && h.matcher === "UnapprovedTwin") continue;
    panel["packdeck.part.allow"]({ id: h.id, hash: h.approvalHash! });
  }

  panel["packdeck.profile.create"]({ name: "Work" });
  panel["packdeck.profile.add"]({ name: "Work", pack: a.id });
  panel["packdeck.profile.add"]({ name: "Work", pack: b.id });
  panel["packdeck.profile.switch"]({ name: "Work", enabled: true });

  panel["packdeck.profile.create"]({ name: "GammaProfile" });
  panel["packdeck.profile.add"]({ name: "GammaProfile", pack: g.id });
  panel["packdeck.profile.switch"]({ name: "GammaProfile", enabled: true });

  panel["packdeck.profile.create"]({ name: "DeltaProfile" });
  panel["packdeck.profile.add"]({ name: "DeltaProfile", pack: d.id });
  panel["packdeck.profile.switch"]({ name: "DeltaProfile", enabled: true });

  panel["packdeck.profile.create"]({ name: "GammaCopy" });
  panel["packdeck.profile.add"]({ name: "GammaCopy", pack: g.id });
  panel["packdeck.profile.switch"]({ name: "GammaCopy", enabled: true });

  const tracked = [homes.packdeck, homes.claude, homes.codex, homes.gemini, homes.grok];
  const beforeDigest = treeDigest(tracked);

  const report = computeLoadout(homes, homes.packdeck);
  assert.equal(treeDigest(tracked), beforeDigest, "computeLoadout must remain strictly read-only");

  const jsonText = JSON.stringify(report);
  const plainText = formatLoadoutText(report);
  for (const sentinel of SENTINELS) {
    assert.ok(!jsonText.includes(sentinel), `JSON leaked ${sentinel}`);
    assert.ok(!plainText.includes(sentinel), `text leaked ${sentinel}`);
  }

  const byHarness = new Map(report.agents.map((agent) => [agent.harness, agent]));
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
        (e) => e.kind === "hook" && e.profileName === "Work" && e.event === exp.event && (e.matcher ?? undefined) === expectedMatcher,
      );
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

  // Same-pack duplicate with pack-root data argument + unapproved twin + cross-profile checks.
  for (const harness of ["claude", "codex", "grok"] as const) {
    const agent = byHarness.get(harness)!;
    assert.deepEqual(
      agent.entries.filter((e) => e.kind === "hook" && e.matcher === "SamePackData").map((e) => e.resolution).sort(),
      ["active", "duplicate"],
      `${harness}: same pack sharing pack-root data arg must still mark Duplicate`,
    );
    assert.deepEqual(
      agent.entries.filter((e) => e.kind === "hook" && e.matcher === "UnapprovedTwin").map((e) => e.resolution).sort(),
      ["active", "needs-approval"],
      `${harness}: unapproved second pack hook stays needs-approval`,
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
    // Same pack (pack-gamma) in two enabled profiles with pack-root data arg shares alias -> Duplicate.
    const crossSamePack = agent.entries.filter((e) => e.kind === "hook" && e.matcher === "CrossSamePack");
    assert.deepEqual(crossSamePack.map((e) => e.resolution).sort(), ["active", "duplicate"], `${harness}: same pack across two profiles with pack-root arg`);
  }

  // Antigravity: Read + Read|Read collapse to view_file|read_file and share bytes -> Active + Duplicate.
  const agy = byHarness.get("antigravity")!;
  const agyReadRows = agy.entries.filter((e) => e.kind === "hook" && e.event === "PreToolUse" && e.matcher === "view_file|read_file");
  assert.deepEqual(agyReadRows.map((e) => e.resolution).sort(), ["active", "duplicate"], "antigravity: Read and Read|Read with same bytes collapse to Duplicate");
  const agyStopRows = agy.entries.filter((e) => e.kind === "hook" && e.event === "Stop");
  assert.deepEqual(agyStopRows.map((e) => e.resolution).sort(), ["active", "active", "duplicate"], "antigravity: Stop cross-profile");
  assert.equal(agyStopRows.find((e) => e.packId === d.id)?.resolution, "active", "antigravity: pack-delta Stop different bytes stays active");
  const agyWriteRows = agy.entries.filter((e) => e.kind === "hook" && e.event === "PreToolUse" && e.matcher === "write_to_file|write_file");
  assert.deepEqual(agyWriteRows.map((e) => e.resolution).sort(), ["active", "duplicate", "duplicate"], "antigravity: Write cross-profile same bytes");
});
