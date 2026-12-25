// Intent: PACK-1050 — packdeck trigger test and packdeck blind-spots estimate Codex from what its model is shown by
// default (names and locations) unless the person's Codex settings turn descriptions back on ([features]
// omit_skill_descriptions = false in config.toml).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { computeBlindSpots } from "../src/blind-spots.ts";
import { codexShowsSkillDescriptions, readCodexSkillDescriptions } from "../src/harness-state.ts";
import { defaultHomes } from "../src/paths.ts";
import { readTomlTableBooleans } from "../src/toml-edit.ts";
import { computeTriggerTest, routeRequest, type TriggerSkill } from "../src/trigger-test.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Bounded check of Rule 1:
// Codex includes skill descriptions in packdeck trigger test and packdeck blind-spots if and only if its config.toml
// sets omit_skill_descriptions = false under [features] (table header, dotted key, or inline table); otherwise,
// regardless of other tables, comments, multiline strings, array tables, or description length, Codex estimates from
// names and locations only and reports no clipped descriptions.
const CONFIG_FORMS: ReadonlyArray<{ label: string; toml: string | null; expectedShown: boolean }> = [
  { label: "absent config.toml", toml: null, expectedShown: false },
  { label: "empty config.toml", toml: "", expectedShown: false },
  { label: "unrelated [features] flag", toml: "[features]\nplugins = true\n", expectedShown: false },
  { label: "[features] true", toml: "[features]\nomit_skill_descriptions = true\n", expectedShown: false },
  { label: "[features] false", toml: "[features]\nomit_skill_descriptions = false\n", expectedShown: true },
  { label: "quoted table and key with comment", toml: '["features"]\n"omit_skill_descriptions" = false # keep descriptions\n', expectedShown: true },
  { label: "single-quoted key after [[skills.config]]", toml: "[[skills.config]]\npath = '/tmp/a/SKILL.md'\nenabled = false\n\n['features']\n'omit_skill_descriptions' = false\n", expectedShown: true },
  { label: "dotted key false", toml: "features.omit_skill_descriptions = false\n", expectedShown: true },
  { label: "dotted key true", toml: "features.omit_skill_descriptions = true\n", expectedShown: false },
  { label: "inline table false", toml: "features = { other = true, omit_skill_descriptions = false }\n", expectedShown: true },
  { label: "inline table true", toml: "features = { other = true, omit_skill_descriptions = true }\n", expectedShown: false },
  { label: "top-level key outside [features]", toml: "omit_skill_descriptions = false\n", expectedShown: false },
  { label: "other table", toml: "[other]\nomit_skill_descriptions = false\n", expectedShown: false },
  { label: "profile subtable", toml: "[profiles.work.features]\nomit_skill_descriptions = false\n", expectedShown: false },
  { label: "array-of-tables [[features]]", toml: "[[features]]\nomit_skill_descriptions = false\n", expectedShown: false },
  { label: "commented out", toml: "# [features]\n# omit_skill_descriptions = false\n", expectedShown: false },
  { label: "inside multiline string", toml: 'instructions = """\n[features]\nomit_skill_descriptions = false\n"""\n', expectedShown: false },
  { label: "non-boolean string value", toml: '[features]\nomit_skill_descriptions = "false"\n', expectedShown: false },
  { label: "multiline string inside [features] before false", toml: '[features]\nnote = """\n[other]\nomit_skill_descriptions = true\n"""\nomit_skill_descriptions = false\n', expectedShown: true },
];

test("rule: Codex shows skill descriptions in trigger test and blind-spots iff config.toml sets [features] omit_skill_descriptions = false", (t) => {
  const longDescription = `${"Draft release notes from merged pull requests and summarize breaking changes. ".repeat(15).slice(0, 1024)}.`;
  assert.equal(longDescription.length, 1025);

  const root = scratchFolder(t, "packdeck-codex-rule-");
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.codex, { recursive: true });
  const changelogDir = path.join(homes.agents!, "skills", "changelog");
  const nestedDir = path.join(homes.agents!, "skills", "billing", "refund");
  fs.mkdirSync(changelogDir, { recursive: true });
  fs.mkdirSync(nestedDir, { recursive: true });
  fs.writeFileSync(path.join(changelogDir, "SKILL.md"), `---\nname: changelog\ndescription: ${JSON.stringify(longDescription)}\n---\nSteps.\n`);
  fs.writeFileSync(path.join(nestedDir, "SKILL.md"), "---\nname: refund\ndescription: Inspect invoice ledgers\n---\nSteps.\n");

  const changelogPath = path.join(changelogDir, "SKILL.md");
  const nestedPath = path.join(nestedDir, "SKILL.md");
  const locationOnlyTotal = "changelog".length + changelogPath.length + "refund".length + nestedPath.length;
  const withDescriptionsTotal = locationOnlyTotal + 1024 + "Inspect invoice ledgers".length;
  const configFile = path.join(homes.codex, "config.toml");

  for (const { label, toml, expectedShown } of CONFIG_FORMS) {
    if (toml === null) fs.rmSync(configFile, { force: true });
    else fs.writeFileSync(configFile, toml, "utf8");

    assert.equal(codexShowsSkillDescriptions(toml ?? ""), expectedShown, `parser: ${label}`);

    // Request whose words appear only in changelog's description ("release", "notes", "merged").
    const descTrigger = computeTriggerTest(homes, homes.packdeck, "draft release notes from merged pull requests", { agent: "codex", expect: "changelog" });
    assert.equal(descTrigger.agents[0]?.descriptionsOmitted, expectedShown ? undefined : true, `descriptionsOmitted: ${label}`);
    assert.equal(descTrigger.expected?.passed, expectedShown, `trigger description match: ${label}`);

    // Request whose words match refund's name and folder location ("billing", "refund") in every config state.
    const locTrigger = computeTriggerTest(homes, homes.packdeck, "handle a billing refund", { agent: "codex", expect: "refund" });
    assert.equal(locTrigger.expected?.passed, true, `trigger location match: ${label}`);

    // Blind-spots with a 1,000-token window (80-char budget) always reports Codex's exact totalChars.
    const audit = computeBlindSpots(homes, homes.packdeck, { contextWindowTokens: 1000 });
    assert.deepEqual(
      audit.clippedDescriptions.map(({ harness, skill, chars, capChars }) => ({ harness, skill, chars, capChars })),
      expectedShown ? [{ harness: "codex", skill: "changelog", chars: 1025, capChars: 1024 }] : [],
      `blind-spots clipping: ${label}`,
    );
    const budget = audit.listingBudgets.find((item) => item.harness === "codex");
    assert.equal(budget?.totalChars, expectedShown ? withDescriptionsTotal : locationOnlyTotal, `blind-spots budget total: ${label}`);
  }
});

test("readTomlTableBooleans ignores __proto__ prototype mutation and [[array]] tables", () => {
  const before = Object.getOwnPropertyDescriptors(Object.prototype);
  const parsed = readTomlTableBooleans("[features]\n__proto__ = true\nomit_skill_descriptions = false\n[[features]]\nomit_skill_descriptions = true\n", ["features"]);
  assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), before);
  assert.equal(Object.hasOwn(parsed, "__proto__"), true);
  assert.equal(parsed.omit_skill_descriptions, false);
});

test("readCodexSkillDescriptions warns on directory, >1 MiB, invalid UTF-8, and invalid TOML header escape", (t) => {
  const root = scratchFolder(t, "packdeck-codex-config-edges-");
  const cases: Array<[string, () => void, RegExp]> = [
    ["dir", () => fs.mkdirSync(path.join(root, "dir", "config.toml"), { recursive: true }), /Could not read/],
    ["big", () => {
      fs.mkdirSync(path.join(root, "big"), { recursive: true });
      fs.writeFileSync(path.join(root, "big", "config.toml"), `${" ".repeat(1024 * 1024 + 1)}\n[features]\nomit_skill_descriptions = false\n`);
    }, /larger than 1 MiB/],
    ["bad-utf8", () => {
      fs.mkdirSync(path.join(root, "bad-utf8"), { recursive: true });
      fs.writeFileSync(path.join(root, "bad-utf8", "config.toml"), Buffer.from([0xff, 0xfe]));
    }, /not valid UTF-8/],
    ["bad-escape", () => {
      fs.mkdirSync(path.join(root, "bad-escape"), { recursive: true });
      fs.writeFileSync(path.join(root, "bad-escape", "config.toml"), '["\\q"]\nomit_skill_descriptions = false\n');
    }, /Could not parse/],
  ];
  for (const [sub, setup, pattern] of cases) {
    setup();
    const res = readCodexSkillDescriptions(path.join(root, sub));
    assert.equal(res.showDescriptions, false, sub);
    assert.equal(res.warning?.path, path.join(root, sub, "config.toml"), sub);
    assert.match(res.warning?.message ?? "", pattern, sub);
  }
});

function* orders<T>(items: readonly T[]): Generator<T[]> {
  yield [];
  for (const [at, first] of items.entries()) for (const rest of orders(items.toSpliced(at, 1))) yield [first, ...rest];
}

// Bounded check of Rule 2:
// With location words beside skill names (and omitted descriptions), routeRequest returns the exact same route
// regardless of the order skills arrive in. Checked across all 1,957 subsets and permutations of 6 skills.
test("rule: routeRequest with skill locations and omitted descriptions does not depend on skill order", () => {
  const pool: TriggerSkill[] = [
    { name: "release-notes", location: "draft/release-notes", call: "$release-notes", description: "", automatic: true },
    { name: "notes-release", location: "draft/notes-release", call: "$notes-release", description: "", automatic: true },
    { name: "refund", location: "billing/refund", call: "$refund", description: "", automatic: true },
    { name: "Refund", location: "payments/refund", call: "$Refund", description: "", automatic: true },
    { name: "changelog", location: "changelog", call: "$changelog", description: "", automatic: true },
    { name: "ship", location: "release-notes/ship", call: "$ship", description: "", automatic: false },
  ];
  const seen = new Map<string, string>();
  let checked = 0;
  for (const order of orders(pool)) {
    const set = pool.filter((item) => order.includes(item)).map((item) => item.name).join();
    const result = JSON.stringify(
      ["draft the release notes", "billing refund request", "use $ship then $changelog"].map((request) => routeRequest(request, order)),
    );
    assert.equal(result, seen.get(set) ?? result, `${set} given as ${order.map((item) => item.name)}`);
    seen.set(set, result);
    checked++;
  }
  assert.equal(checked, 1957);
  const tie = routeRequest("draft the release notes", pool.slice(0, 3));
  assert.deepEqual({ outcome: tie.outcome, skills: tie.skills }, { outcome: "tied", skills: ["notes-release", "release-notes"] });
});
