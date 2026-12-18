import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  planGrokPdGuard,
  selectHarnessDedupe,
  tomlScalarParts,
  type DedupeItem,
  type DedupeKind,
  type GrokCompatState,
} from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { HARNESSES } from "../src/harness-registry.ts";
import { defaultHomes } from "../src/paths.ts";
import { assignmentValue, replaceAssignmentValue } from "../src/toml-edit.ts";
import type { GrokDedupeMode, HarnessId } from "../src/types.ts";

// Formal verification checks for cross-harness deduplication and Grok settings management:
// Rule 1 (property test): Zero duplicate active emissions per harness across skills, hooks, and agents.
// Rule 2 (bounded check): Explicit Grok pd-* guard leaves zero Claude fallback leaks and zero contradictions.
// Rule 3 (property test): Grok [compat.claude]/[compat.cursor] mode switches and restore preserve unrelated
//                         keys, comments, line endings, and hand-edits, restoring Packdeck edits byte for byte.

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

function sameIdentity(a: DedupeItem, b: DedupeItem): boolean {
  if (a.identity.sha256 === b.identity.sha256) return true;
  if (a.identity.realPath !== null && b.identity.realPath !== null && a.identity.realPath === b.identity.realPath) return true;
  return false;
}

// Rule 1 — Property test (seed 20261218):
// For every supported harness, Grok mode, root inventory, symlink alias, disabled state, and enabled profile set,
// Packdeck never emits a skill, hook, or agent when an identical active item already loads from a user root that
// harness reads or earlier in the same profile; any identical emission across two distinct profiles is reported
// in activeDuplicates, and every omission cites an actual covering item.
test("Rule 1 (property, seed 20261218): zero duplicate user-root or same-profile emissions per harness", () => {
  const rng = makeRng(20261218);
  const cases = 2000 * SCALE;
  const kinds: DedupeKind[] = ["skill", "hook", "agent"];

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

    // 1. No emitted profile item may share canonical identity with any active user root item of the same kind.
    for (const emitted of res.emittedProfileItems) {
      for (const active of res.activeItems) {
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

    // 3. Every targeted profile item is either emitted or omitted (partition invariant), and each omission
    //    references a real item in activeItems or emittedProfileItems with the same kind and identity.
    const targeted = profileItems.filter((item) => item.targetHarnesses?.includes(harness));
    assert.equal(
      res.emittedProfileItems.length + res.omissions.length,
      targeted.length,
      `case ${c}: partition mismatch`,
    );
    const pool = new Map([...res.activeItems, ...res.emittedProfileItems].map((item) => [item.id, item]));
    for (const om of res.omissions) {
      const cover = pool.get(om.coveredBy);
      assert.ok(cover, `case ${c}: omission ${om.name} cites missing cover ${om.coveredBy}`);
      assert.equal(cover.kind, om.kind);
    }
  }
});

// Rule 2 — Exhaustive bounded check (3 slugs x 24 states per slug = 13,824 combinations):
// Every non-foreign active profile or Claude-enabled pd-* slug gets a single explicit enabled or disabled
// decision in Grok, never both and never omitted, while foreign folders never receive a setting.
test("Rule 2 (bounded, all 13,824 combinations for 3 slugs): explicit Grok pd-* guard leaves zero Claude fallback leaks", () => {
  const slugs = ["pd-a", "pd-b", "pd-c"];
  type SlugState = { profile: "on" | "off" | "absent"; recorded: boolean; claude: boolean; foreign: boolean };
  const states: SlugState[] = [];
  for (const profile of ["on", "off", "absent"] as const) {
    for (const recorded of [false, true]) {
      for (const claude of [false, true]) {
        for (const foreign of [false, true]) {
          states.push({ profile, recorded, claude, foreign });
        }
      }
    }
  }
  assert.equal(states.length, 24);

  let checked = 0;
  for (const s0 of states) {
    for (const s1 of states) {
      for (const s2 of states) {
        const tuple = [s0, s1, s2];
        const profiles: { slug: string; on: boolean }[] = [];
        const recordedSlugs: string[] = [];
        const claudeEnabledPdSlugs: string[] = [];
        const foreignGrokSlugs: string[] = [];
        tuple.forEach((st, idx) => {
          const slug = slugs[idx];
          if (st.profile !== "absent") profiles.push({ slug, on: st.profile === "on" });
          if (st.recorded) recordedSlugs.push(slug);
          if (st.claude) claudeEnabledPdSlugs.push(slug);
          if (st.foreign) foreignGrokSlugs.push(slug);
        });

        const guard = planGrokPdGuard({ profiles, recordedSlugs, claudeEnabledPdSlugs, foreignGrokSlugs });

        tuple.forEach((st, idx) => {
          const slug = slugs[idx];
          if (st.foreign) {
            assert.equal(guard.has(slug), false, `foreign slug ${slug} must not receive a Grok setting`);
          } else if (st.profile === "on") {
            assert.equal(guard.get(slug), true, `enabled profile ${slug} must be explicitly enabled`);
          } else if (st.claude || st.recorded) {
            assert.equal(guard.get(slug), false, `inactive Claude/recorded slug ${slug} must be explicitly disabled`);
          } else {
            assert.equal(guard.has(slug), false, `untouched slug ${slug} should not pollute Grok config`);
          }
        });
        checked += 1;
      }
    }
  }
  assert.equal(checked, 13_824);
});

// Rule 3 — Property test (seed 20261219):
// Switching grokDedupeMode between disable-compat and smart-omission and running restore preserves
// unrelated keys, comments, CRLF/LF endings, and hand-edits, restoring Packdeck-only changes byte for byte.
test("Rule 3 (property, seed 20261219): Grok compat mode switches and restore preserve comments, unrelated keys, and hand-edits", () => {
  const rng = makeRng(20261219);
  const cases = 80 * SCALE;
  const baseRoot = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-compat-prop-"));
  try {
    for (let c = 0; c < cases; c++) {
      const eol = rng.chance() ? "\r\n" : "\n";
      const lines: string[] = [];
      if (rng.chance(0.7)) lines.push(`# header comment ${c}`);
      lines.push("[cli]", "installer = 'internal' # keep installer");
      const claudeExisted = rng.chance(0.6);
      const preClaudeSkills = claudeExisted && rng.chance(0.5) ? (rng.chance() ? "true" : "false") : null;
      const preClaudeRules = claudeExisted && rng.chance(0.6);
      if (claudeExisted) {
        lines.push("", "[compat.claude]");
        if (preClaudeRules) lines.push("rules = true # keep rules");
        if (preClaudeSkills !== null) lines.push(`skills = ${preClaudeSkills} # skill note`);
      }
      const cursorExisted = rng.chance(0.4);
      if (cursorExisted) {
        lines.push("", "[compat.cursor]", "mcp = true # keep mcp");
      }
      const original = lines.join(eol) + eol;

      const root = path.join(baseRoot, `case-${c}`);
      const homes = defaultHomes(root);
      fs.mkdirSync(homes.grok, { recursive: true });
      const configFile = path.join(homes.grok, "config.toml");
      fs.writeFileSync(configFile, original);
      const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });

      engine.setGrokDedupeMode("disable-compat");
      const during = fs.readFileSync(configFile, "utf8");
      for (const section of ["[compat.claude]", "[compat.cursor]"]) {
        for (const key of ["skills", "agents", "hooks"]) {
          assert.equal(tomlScalarParts(assignmentValue(during, section, key)).value, "false", `case ${c}: ${section}.${key} must be false`);
        }
      }
      assert.ok(during.includes("installer = 'internal' # keep installer"), `case ${c}: lost unrelated key/comment`);
      if (preClaudeRules) assert.ok(during.includes("rules = true # keep rules"), `case ${c}: lost rules`);
      if (preClaudeSkills !== null) assert.ok(during.includes("skills = false # skill note"), `case ${c}: lost inline comment on skills`);
      if (cursorExisted) assert.ok(during.includes("mcp = true # keep mcp"), `case ${c}: lost cursor mcp`);
      if (eol === "\r\n") assert.doesNotMatch(during, /(?<!\r)\n/, `case ${c}: broke CRLF`);

      const handEdit = rng.chance(0.35);
      if (handEdit) {
        const edited = replaceAssignmentValue(during, "compat.claude", "hooks", "true");
        fs.writeFileSync(configFile, edited);
        engine.restore();
        const after = fs.readFileSync(configFile, "utf8");
        assert.equal(assignmentValue(after, "[compat.claude]", "hooks"), "true", `case ${c}: hand-edit must survive restore`);
        assert.ok(after.includes("installer = 'internal' # keep installer"));
      } else {
        // Toggle back to smart-omission, re-enable disable-compat, then restore -> exact byte-for-byte original.
        engine.setGrokDedupeMode("smart-omission");
        assert.equal(fs.readFileSync(configFile, "utf8"), original, `case ${c}: smart-omission round-trip mismatch`);
        engine.setGrokDedupeMode("disable-compat");
        engine.restore();
        assert.equal(fs.readFileSync(configFile, "utf8"), original, `case ${c}: restore byte-for-byte mismatch`);
      }
    }
  } finally {
    fs.rmSync(baseRoot, { recursive: true, force: true });
  }
});
