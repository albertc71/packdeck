import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  planGrokPdGuard,
  selectHarnessDedupe,
  type DedupeItem,
  type DedupeKind,
  type GrokCompatState,
} from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { HARNESSES } from "../src/harness-registry.ts";
import { defaultHomes } from "../src/paths.ts";
import type { GrokDedupeMode, HarnessId } from "../src/types.ts";

// Formal verification checks for cross-harness deduplication and Grok settings management:
// Rule 1 (property test): Zero duplicate user-root or same-profile emissions per harness against an independent
//                         precedence reference, with canonical identity checked for every omission.
// Rule 2 (exhaustive bounded check): Explicit Grok pd-* guard across all 110,592 states for 3 slugs (including
//                         currentlyEnabledInGrok) leaves zero Claude fallback leaks and zero contradictions.
// Rule 3 (exhaustive bounded check): All 104 discrete Grok compat TOML shapes (96 editable + 8 conflicting
//                         dotted/inline/array shapes) preserve comments, unrelated keys, line endings, and
//                         hand-edits across repeated applies and restore, checked with an independent TOML reader.

const SCALE = Math.max(1, Number(process.env.PACKDECK_PROPERTY_SCALE ?? 1));

function makeRng(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const int = (limit: number) => Math.floor(next() * limit);
  const pick = <T>(values: readonly T[]) => values[int(values.length)];
  return { int, pick, chance: (share = 0.5) => next() < share };
}

const SUPPORTED_HARNESSES: HarnessId[] = HARNESSES.filter((spec) => spec.id !== "custom").map((spec) => spec.id);
const ALL_ROOTS = ["grok", "agents", "claude", "cursor", "cursor-system", "codex", "gemini", "pi", "copilot", "kimi", "kimi-code", "config-agents", "opencode"];
const NAMES = ["alpha", "beta", "gamma", "delta", "Alpha", "hook-a", "agent-x"];
const HASHES = ["h1", "h2", "h3", "h4", "h5"];
const REAL_PATHS = [null, "/real/p1", "/real/p2", "/real/p3"];

// Independent specification of per-harness root precedence (not derived from selectHarnessDedupe).
const SPEC_SKILL_ROOTS: Record<string, string[]> = {
  grok: ["grok", "agents", "claude", "cursor"],
  claude: ["claude"],
  codex: ["agents", "codex"],
  antigravity: ["agents", "gemini"],
  cursor: ["cursor", "claude", "codex", "grok", "agents", "cursor-system"],
  copilot: ["copilot", "agents"],
  kimi: ["kimi", "kimi-code", "config-agents", "agents", "claude", "codex"],
  pi: ["pi", "agents"],
  opencode: ["opencode", "agents"],
};
// This app loads a skill from every folder it reads, same name or not; folders that resolve to one place load once.
const SPEC_LOADS_EVERY_SKILL_COPY: HarnessId[] = ["cursor"];
const SPEC_HOOK_ROOTS: Record<string, string[]> = {
  grok: ["grok", "claude", "cursor"],
  claude: ["claude"],
  codex: ["codex"],
  antigravity: ["gemini"],
  cursor: ["cursor"],
  copilot: ["copilot"],
  kimi: ["kimi", "kimi-code"],
  pi: ["pi"],
  opencode: ["opencode"],
};
const SPEC_AGENT_ROOTS: Record<string, string[]> = {
  grok: ["grok", "claude"],
  claude: ["claude"],
  codex: ["codex"],
  antigravity: ["gemini"],
  cursor: ["cursor"],
  copilot: ["copilot"],
  kimi: ["kimi", "kimi-code"],
  pi: ["pi"],
  opencode: ["opencode"],
};

function specActiveRoots(
  harness: HarnessId,
  grokMode: GrokDedupeMode,
  rootItems: readonly DedupeItem[],
  grokCompat?: GrokCompatState,
): DedupeItem[] {
  const compat = grokCompat ?? {
    claude: { skills: grokMode !== "disable-compat", agents: grokMode !== "disable-compat", hooks: grokMode !== "disable-compat" },
    cursor: { skills: grokMode !== "disable-compat", agents: grokMode !== "disable-compat", hooks: grokMode !== "disable-compat" },
    dottedConflict: false,
  };
  const orderFor = (kind: DedupeKind): string[] => {
    const base = kind === "skill" ? SPEC_SKILL_ROOTS[harness] : kind === "hook" ? SPEC_HOOK_ROOTS[harness] : SPEC_AGENT_ROOTS[harness];
    if (harness !== "grok" || kind === "agent") return base ?? [];
    const flagKey = kind === "skill" ? "skills" : "hooks";
    return (base ?? []).filter((root) => (root !== "claude" || compat.claude[flagKey]) && (root !== "cursor" || compat.cursor[flagKey]));
  };
  const active: DedupeItem[] = [];
  for (const kind of ["skill", "hook", "agent"] as const) {
    const seenNames = new Set<string>();
    for (const rootId of orderFor(kind)) {
      for (const item of rootItems) {
        if (item.kind !== kind || item.root !== rootId || item.disabledIn?.includes(harness)) continue;
        if (kind === "hook") {
          active.push(item);
          continue;
        }
        if (kind === "skill" && SPEC_LOADS_EVERY_SKILL_COPY.includes(harness)) {
          const { realPath } = item.identity;
          if (realPath === null || !active.some((prior) => prior.kind === kind && prior.identity.realPath === realPath)) active.push(item);
          continue;
        }
        const key = item.name.toLowerCase();
        if (seenNames.has(key)) continue;
        seenNames.add(key);
        active.push(item);
      }
    }
  }
  return active;
}

function sameIdentity(a: DedupeItem, b: DedupeItem): boolean {
  if (a.identity.sha256 === b.identity.sha256) return true;
  if (a.identity.realPath !== null && b.identity.realPath !== null && a.identity.realPath === b.identity.realPath) return true;
  return false;
}

// Independent TOML table reader for Rule 3 assertions (never calls code-under-test helpers).
function independentTomlValue(text: string, sectionHeader: string, key: string): string | null {
  let current = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[")) {
      current = trimmed.replace(/\s+#.*$/, "");
      continue;
    }
    if (current !== sectionHeader) continue;
    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(trimmed);
    if (match && match[1] === key) {
      return match[2].replace(/\s*#.*$/, "").trim();
    }
  }
  return null;
}

function independentSetTomlKey(text: string, sectionHeader: string, key: string, newValue: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let current = "";
  let replaced = false;
  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      current = trimmed.replace(/\s+#.*$/, "");
      return line;
    }
    if (!replaced && current === sectionHeader) {
      const m = /^(\s*)([A-Za-z0-9_-]+)(\s*=\s*)([^#]*)(#.*)?$/.exec(line);
      if (m && m[2] === key) {
        replaced = true;
        return `${m[1]}${m[2]}${m[3]}${newValue}${m[5] ? ` ${m[5]}` : ""}`;
      }
    }
    return line;
  });
  assert.equal(replaced, true, `expected ${sectionHeader}.${key} in config`);
  return out.join(eol);
}

// Rule 1 — Property test (seed 20261218):
// For every supported harness, Grok mode, root inventory, symlink alias, disabled state, and enabled profile set,
// Packdeck never emits a skill, hook, or agent when an identical active item already loads from a user root that
// harness reads or earlier in the same profile; any identical emission across two distinct profiles is reported
// in activeDuplicates, and every omission cites an actual covering item. A later skill of a name the profile already gives
// the agent is neither emitted nor omitted, unless a user root covers it or both are one skill: the plugin writer names it.
test("Rule 1 (property, seed 20261218): zero duplicate user-root or same-profile emissions per harness", () => {
  const rng = makeRng(20261218);
  const cases = 2000 * SCALE;
  const kinds: DedupeKind[] = ["skill", "hook", "agent"];
  let namesTaken = 0;

  for (let c = 0; c < cases; c++) {
    const harness = rng.pick(SUPPORTED_HARNESSES);
    const grokMode: GrokDedupeMode = rng.chance() ? "smart-omission" : "disable-compat";
    const grokCompat: GrokCompatState | undefined = harness === "grok" && rng.chance(0.5)
      ? {
          claude: { skills: rng.chance(), agents: rng.chance(), hooks: rng.chance() },
          cursor: { skills: rng.chance(), agents: rng.chance(), hooks: rng.chance() },
          dottedConflict: false,
        }
      : undefined;

    const rootCount = rng.int(10);
    const rootItems: DedupeItem[] = [];
    for (let i = 0; i < rootCount; i++) {
      const kind = rng.pick(kinds);
      const root = rng.pick(ALL_ROOTS);
      const name = rng.pick(NAMES);
      const sha256 = rng.pick(HASHES);
      const realPath = kind === "hook" ? null : rng.pick(REAL_PATHS);
      const disabledIn = rng.chance(0.25) ? [harness] : undefined;
      rootItems.push({
        id: `root:${root}:${kind}:${i}`,
        kind,
        name,
        root,
        sourceKind: "root",
        path: `/${root}/${name}-${i}`,
        identity: { realPath, sha256, isSymlink: realPath !== null && rng.chance(0.4) },
        ...(disabledIn ? { disabledIn } : {}),
      });
    }

    const profileCount = rng.int(8);
    const profileItems: DedupeItem[] = [];
    for (let i = 0; i < profileCount; i++) {
      const kind = rng.pick(kinds);
      const name = rng.pick(NAMES);
      const sha256 = rng.pick(HASHES);
      const realPath = kind === "hook" ? null : rng.pick(REAL_PATHS);
      const slug = `pd-p${rng.int(3)}`;
      const targets = rng.chance(0.85) ? [harness] : [rng.pick(SUPPORTED_HARNESSES)];
      profileItems.push({
        id: `profile:${slug}:${kind}:${i}`,
        kind,
        name,
        root: `profile:${slug}`,
        sourceKind: "profile",
        profileName: slug,
        slug,
        path: `/lib/${slug}/${name}-${i}`,
        identity: { realPath, sha256, isSymlink: false },
        targetHarnesses: targets,
      });
    }

    const res = selectHarnessDedupe(harness, grokMode, rootItems, profileItems, grokCompat);
    const independentActive = specActiveRoots(harness, grokMode, rootItems, grokCompat);
    assert.deepEqual(
      res.activeItems.map((item) => item.id),
      independentActive.map((item) => item.id),
      `case ${c} (${harness}/${grokMode}): active root set diverged from independent precedence specification`,
    );

    // 1. No emitted profile item may share canonical identity with any independent active user root item.
    for (const emitted of res.emittedProfileItems) {
      for (const active of independentActive) {
        if (active.kind !== emitted.kind) continue;
        assert.equal(
          sameIdentity(emitted, active),
          false,
          `case ${c} (${harness}/${grokMode}): emitted ${emitted.id} duplicates active root ${active.id}`,
        );
      }
    }

    // 2. No two emitted items within the same profile may share canonical identity; any identical pair
    //    across two distinct profiles must be reported in activeDuplicates.
    for (let i = 0; i < res.emittedProfileItems.length; i++) {
      for (let j = i + 1; j < res.emittedProfileItems.length; j++) {
        const left = res.emittedProfileItems[i];
        const right = res.emittedProfileItems[j];
        if (left.kind !== right.kind) continue;
        if (left.slug === right.slug) {
          assert.equal(
            sameIdentity(left, right),
            false,
            `case ${c} (${harness}/${grokMode}): emitted ${left.id} and ${right.id} duplicate within ${left.slug}`,
          );
        } else if (sameIdentity(left, right)) {
          assert.ok(
            res.activeDuplicates.some((dup) => dup.kind === right.kind && dup.items[1].id === right.id),
            `case ${c} (${harness}/${grokMode}): cross-profile duplicate ${right.id} missing from activeDuplicates`,
          );
        }
      }
    }

    // 3. Every targeted profile item is emitted, omitted or left to the writer for its name (partition invariant), and each omission
    //    references a real item in independentActive or emittedProfileItems with the same kind AND identity.
    const targeted = profileItems.filter((item) => item.targetHarnesses?.includes(harness));
    const emittedIds = new Set(res.emittedProfileItems.map((item) => item.id));
    const sameFolder = (a: DedupeItem, b: DedupeItem) => a.identity.realPath !== null && a.identity.realPath === b.identity.realPath;
    const leftToWriter = targeted.filter((item, at) => {
      if (item.kind !== "skill" || independentActive.some((active) => active.kind === "skill" && sameIdentity(item, active))) return false;
      const first = targeted.slice(0, at).find((prior) =>
        emittedIds.has(prior.id) && prior.kind === "skill" && prior.slug === item.slug && prior.name.toLowerCase() === item.name.toLowerCase());
      return first !== undefined && !sameFolder(first, item);
    });
    namesTaken += leftToWriter.length;
    for (const item of leftToWriter) assert.ok(!emittedIds.has(item.id), `case ${c}: ${item.id} emitted under a taken name`);
    assert.equal(
      res.emittedProfileItems.length + res.omissions.length + leftToWriter.length,
      targeted.length,
      `case ${c}: partition mismatch`,
    );
    const omittedItems = targeted.filter((item) => !emittedIds.has(item.id) && !leftToWriter.includes(item));
    assert.equal(omittedItems.length, res.omissions.length, `case ${c}: omitted item count mismatch`);
    const pool = new Map([...independentActive, ...res.emittedProfileItems].map((item) => [item.id, item]));
    for (const om of res.omissions) {
      const cover = pool.get(om.coveredBy);
      assert.ok(cover, `case ${c}: omission ${om.name} cites missing cover ${om.coveredBy}`);
      assert.equal(cover.kind, om.kind);
      const matchingOmitted = omittedItems.find(
        (candidate) =>
          candidate.kind === om.kind &&
          candidate.slug === om.slug &&
          candidate.name === om.name &&
          sameIdentity(candidate, cover),
      );
      assert.ok(matchingOmitted, `case ${c}: omission ${om.name} cover ${om.coveredBy} does not share canonical identity`);
    }
  }
  assert.ok(namesTaken > 0, "no case gave a profile a second skill of one name");
});

// Rule 2 — Exhaustive bounded check (3 slugs x 48 states per slug = 110,592 combinations):
// Every non-foreign active profile, recorded slug, Claude-enabled pd-* slug, or stale Grok-enabled
// inactive profile slug gets a single explicit enabled or disabled decision in Grok, while foreign
// folders never receive a setting.
test("Rule 2 (bounded, all 110,592 combinations for 3 slugs): explicit Grok pd-* guard leaves zero Claude fallback leaks", () => {
  const slugs = ["pd-a", "pd-b", "pd-c"];
  type SlugState = { profile: "on" | "off" | "absent"; recorded: boolean; claude: boolean; foreign: boolean; grokEnabled: boolean };
  const states: SlugState[] = [];
  for (const profile of ["on", "off", "absent"] as const) {
    for (const recorded of [false, true]) {
      for (const claude of [false, true]) {
        for (const foreign of [false, true]) {
          for (const grokEnabled of [false, true]) {
            states.push({ profile, recorded, claude, foreign, grokEnabled });
          }
        }
      }
    }
  }
  assert.equal(states.length, 48);

  let checked = 0;
  for (const s0 of states) {
    for (const s1 of states) {
      for (const s2 of states) {
        const tuple = [s0, s1, s2];
        const profiles: { slug: string; on: boolean }[] = [];
        const recordedSlugs: string[] = [];
        const claudeEnabledPdSlugs: string[] = [];
        const foreignGrokSlugs: string[] = [];
        const currentlyEnabledInGrok: string[] = [];
        tuple.forEach((st, idx) => {
          const slug = slugs[idx];
          if (st.profile !== "absent") profiles.push({ slug, on: st.profile === "on" });
          if (st.recorded) recordedSlugs.push(slug);
          if (st.claude) claudeEnabledPdSlugs.push(slug);
          if (st.foreign) foreignGrokSlugs.push(slug);
          if (st.grokEnabled) currentlyEnabledInGrok.push(slug);
        });

        const guard = planGrokPdGuard({ profiles, recordedSlugs, claudeEnabledPdSlugs, foreignGrokSlugs, currentlyEnabledInGrok });

        tuple.forEach((st, idx) => {
          const slug = slugs[idx];
          if (st.foreign) {
            assert.equal(guard.has(slug), false, `foreign slug ${slug} must not receive a Grok setting`);
          } else if (st.profile === "on") {
            assert.equal(guard.get(slug), true, `enabled profile ${slug} must be explicitly enabled`);
          } else if (st.claude || st.recorded || (st.profile === "off" && st.grokEnabled)) {
            assert.equal(guard.get(slug), false, `inactive Claude/recorded/stale slug ${slug} must be explicitly disabled`);
          } else {
            assert.equal(guard.has(slug), false, `untouched slug ${slug} should not pollute Grok config`);
          }
        });
        checked += 1;
      }
    }
  }
  assert.equal(checked, 110_592);
});

// Rule 3 — Exhaustive bounded check (all 104 discrete Grok compat config shapes):
// 96 editable combinations (2 eol x 2 header x 6 compat.claude shapes x 2 compat.cursor shapes x 2 hand-edit)
// plus 8 conflicting TOML syntax shapes (dotted, inline table, array-of-tables x 2 eol).
test("Rule 3 (bounded, all 104 discrete config shapes): Grok compat mode switches, repeated apply, and restore preserve comments, unrelated keys, and hand-edits", () => {
  const baseRoot = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-compat-bounded-"));
  try {
    let checked = 0;
    const claudeShapes = [
      "absent",
      "rules-only",
      "skills-true",
      "skills-false",
      "rules-and-skills-true",
      "rules-and-skills-false",
    ] as const;

    for (const eol of ["\n", "\r\n"] as const) {
      for (const hasHeader of [false, true]) {
        for (const claudeShape of claudeShapes) {
          for (const cursorExisted of [false, true]) {
            for (const handEdit of [false, true]) {
              const lines: string[] = [];
              if (hasHeader) lines.push(`# header comment ${checked}`);
              lines.push("[cli]", "installer = 'internal' # keep installer");
              const preClaudeRules = claudeShape === "rules-only" || claudeShape === "rules-and-skills-true" || claudeShape === "rules-and-skills-false";
              const preClaudeSkills = claudeShape === "skills-true" || claudeShape === "rules-and-skills-true"
                ? "true"
                : claudeShape === "skills-false" || claudeShape === "rules-and-skills-false"
                  ? "false"
                  : null;
              if (claudeShape !== "absent") {
                lines.push("", "[compat.claude]");
                if (preClaudeRules) lines.push("rules = true # keep rules");
                if (preClaudeSkills !== null) lines.push(`skills = ${preClaudeSkills} # skill note`);
              }
              if (cursorExisted) {
                lines.push("", "[compat.cursor]", "mcp = true # keep mcp");
              }
              const original = lines.join(eol) + eol;

              const root = path.join(baseRoot, `editable-${checked}`);
              const homes = defaultHomes(root);
              fs.mkdirSync(homes.grok, { recursive: true });
              const configFile = path.join(homes.grok, "config.toml");
              fs.writeFileSync(configFile, original);
              const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });

              engine.setGrokDedupeMode("disable-compat");
              const during = fs.readFileSync(configFile, "utf8");
              for (const section of ["[compat.claude]", "[compat.cursor]"]) {
                for (const key of ["skills", "agents", "hooks"]) {
                  assert.equal(independentTomlValue(during, section, key), "false", `case ${checked}: ${section}.${key} must be false`);
                }
              }
              assert.ok(during.includes("installer = 'internal' # keep installer"), `case ${checked}: lost unrelated key/comment`);
              if (preClaudeRules) assert.ok(during.includes("rules = true # keep rules"), `case ${checked}: lost rules`);
              if (preClaudeSkills !== null) assert.ok(during.includes("skills = false # skill note"), `case ${checked}: lost inline comment on skills`);
              if (cursorExisted) assert.ok(during.includes("mcp = true # keep mcp"), `case ${checked}: lost cursor mcp`);
              if (eol === "\r\n") assert.doesNotMatch(during, /(?<!\r)\n/, `case ${checked}: broke CRLF`);

              if (handEdit) {
                const edited = independentSetTomlKey(during, "[compat.claude]", "hooks", "true");
                fs.writeFileSync(configFile, edited);
                // A second apply under disable-compat must leave the user's hand-edit intact.
                engine.dedupe({ fix: true });
                assert.equal(independentTomlValue(fs.readFileSync(configFile, "utf8"), "[compat.claude]", "hooks"), "true", `case ${checked}: second apply overwrote hand-edit`);
                engine.restore();
                const after = fs.readFileSync(configFile, "utf8");
                assert.equal(independentTomlValue(after, "[compat.claude]", "hooks"), "true", `case ${checked}: restore removed hand-edit`);
                assert.ok(after.includes("installer = 'internal' # keep installer"));
              } else {
                engine.setGrokDedupeMode("smart-omission");
                assert.equal(fs.readFileSync(configFile, "utf8"), original, `case ${checked}: smart-omission round-trip mismatch`);
                engine.setGrokDedupeMode("disable-compat");
                engine.restore();
                assert.equal(fs.readFileSync(configFile, "utf8"), original, `case ${checked}: restore byte-for-byte mismatch`);
              }
              checked += 1;
            }
          }
        }
      }

      for (const conflict of [
        "[compat]" + eol + "claude.skills = false" + eol,
        "compat.claude.skills = false" + eol,
        "[compat]" + eol + "claude = { skills = false }" + eol,
        "[[compat.claude]]" + eol + "skills = true" + eol,
      ]) {
        const root = path.join(baseRoot, `conflict-${checked}`);
        const homes = defaultHomes(root);
        fs.mkdirSync(homes.grok, { recursive: true });
        const configFile = path.join(homes.grok, "config.toml");
        fs.writeFileSync(configFile, conflict);
        const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
        engine.setGrokDedupeMode("disable-compat");
        assert.equal(fs.readFileSync(configFile, "utf8"), conflict, `case ${checked}: conflicting TOML syntax was modified`);
        checked += 1;
      }
    }

    assert.equal(checked, 104);
  } finally {
    fs.rmSync(baseRoot, { recursive: true, force: true });
  }
});
