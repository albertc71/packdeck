// Intent: PACK-1050 and PACK-1063 — packdeck trigger test, packdeck blind-spots and packdeck loadout estimate Codex from
// what its model is shown by default (names and locations) unless the person's Codex settings turn descriptions back on
// ([features] omit_skill_descriptions = false in config.toml).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { computeBlindSpots } from "../src/blind-spots.ts";
import { openEngine } from "../src/engine.ts";
import { codexShowsSkillDescriptions, readCodexSkillDescriptions } from "../src/harness-state.ts";
import { computeLoadout } from "../src/loadout.ts";
import { defaultHomes } from "../src/paths.ts";
import { readTomlTableBooleans } from "../src/toml-edit.ts";
import { computeTriggerTest, routeRequest, type TriggerSkill } from "../src/trigger-test.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Bounded check of Rule 1:
// Codex includes skill descriptions in packdeck trigger test, packdeck blind-spots and packdeck loadout, with its preview of
// a profile switch, if and only if its config.toml sets omit_skill_descriptions = false under [features] (table header,
// top-level dotted key, or top-level inline table); otherwise Codex estimates from names and locations only and reports no
// clipped descriptions. No other agent's loadout estimate follows that setting.
// Checked exhaustively across:
//   (a) Cartesian grid of 4 prefixes x 9 setting forms x 3 suffixes = 108 valid config.toml combinations
//   (b) Cartesian grid of 5 description lengths (0, 40, 1024, 1025, 2048) x 4 config states = 20 boundary cases
const PREFIXES: ReadonlyArray<{ id: string; text: string; atTopLevel: boolean }> = [
  { id: "none", text: "", atTopLevel: true },
  { id: "other-table", text: "[other]\nflag = true\n", atTopLevel: false },
  { id: "array-table", text: "[[skills.config]]\npath = '/tmp/a/SKILL.md'\nenabled = false\n", atTopLevel: false },
  { id: "multiline-decoy", text: 'instructions = """\n[features]\nomit_skill_descriptions = false\n"""\n', atTopLevel: true },
];

const SETTINGS: ReadonlyArray<{ id: string; text: string; kind: "table-false" | "top-false" | "never" }> = [
  { id: "absent", text: "", kind: "never" },
  { id: "table-false", text: "[features]\nomit_skill_descriptions = false\n", kind: "table-false" },
  { id: "quoted-table-false", text: '["features"]\n"omit_skill_descriptions" = false # keep descriptions\n', kind: "table-false" },
  { id: "table-true", text: "[features]\nomit_skill_descriptions = true\n", kind: "never" },
  { id: "dotted-false", text: "features.omit_skill_descriptions = false\n", kind: "top-false" },
  { id: "inline-false", text: "features = { other = true, omit_skill_descriptions = false }\n", kind: "top-false" },
  { id: "inline-true", text: "features = { other = true, omit_skill_descriptions = true }\n", kind: "never" },
  { id: "array-features-false", text: "[[features]]\nomit_skill_descriptions = false\n", kind: "never" },
  { id: "non-boolean-string", text: '[features]\nomit_skill_descriptions = "false"\n', kind: "never" },
];

const SUFFIXES: ReadonlyArray<{ id: string; text: string }> = [
  { id: "none", text: "" },
  { id: "trailing-profile-table", text: "\n[profiles.work.features]\nomit_skill_descriptions = true\n" },
  { id: "trailing-comment", text: "\n# [features]\n# omit_skill_descriptions = true\n" },
];

function descriptionOfLength(len: number): string {
  if (len === 0) return "";
  const seed = "Draft release notes from merged pull requests and summarize breaking changes. ";
  if (len <= seed.length) return seed.slice(0, len);
  return `${seed.repeat(Math.ceil(len / seed.length)).slice(0, len - 1)}.`;
}

test("rule: Codex shows skill descriptions iff config.toml sets [features] omit_skill_descriptions = false across the 4x9x3 config grid", (t) => {
  const longDescription = descriptionOfLength(1025);

  const root = scratchFolder(t, "packdeck-codex-rule-grid-");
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

  // A profile that is off, for the preview of switching it on. Codex lists its own copy of the profile's plugin and puts the
  // plugin's name before the skill's.
  const kit = path.join(root, "release-kit");
  fs.mkdirSync(path.join(kit, "skills", "ship"), { recursive: true });
  fs.writeFileSync(path.join(kit, "skills", "ship", "SKILL.md"), "---\nname: ship\ndescription: Tag and publish a release\n---\nSteps.\n");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.createProfile("Release");
  engine.addToProfile("Release", engine.add(kit, []).id);
  const shipPath = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-release", "0.0.0-h0123456789ab", "skills", "ship", "SKILL.md");
  const tokens = (...listed: string[]) => Math.ceil(Buffer.byteLength(listed.join("")) / 4);
  const sharedReaders = homes.skillRoots.find((skills) => skills.id === "agents")!.harnesses!;
  const sharedTokens = tokens("changelog: ", longDescription) + tokens("refund: Inspect invoice ledgers");

  let checked = 0;
  for (const prefix of PREFIXES) {
    for (const setting of SETTINGS) {
      for (const suffix of SUFFIXES) {
        const label = `${prefix.id} + ${setting.id} + ${suffix.id}`;
        const toml = `${prefix.text}${setting.text}${suffix.text}`;
        const expectedShown = setting.kind === "table-false" || (setting.kind === "top-false" && prefix.atTopLevel);

        if (toml === "") fs.rmSync(configFile, { force: true });
        else fs.writeFileSync(configFile, toml, "utf8");

        assert.equal(codexShowsSkillDescriptions(toml), expectedShown, `parser: ${label}`);

        // Words only in changelog's description ("release", "notes", "merged").
        const descTrigger = computeTriggerTest(homes, homes.packdeck, "draft release notes from merged pull requests", { agent: "codex", expect: "changelog" });
        assert.equal(descTrigger.agents[0]?.descriptionsOmitted, expectedShown ? undefined : true, `descriptionsOmitted: ${label}`);
        assert.equal(descTrigger.expected?.passed, expectedShown, `trigger description match: ${label}`);
        assert.deepEqual(descTrigger.agents[0]?.unread, [], `trigger unread: ${label}`);

        // Words in refund's name and relative folder location ("billing", "refund") match in every config state.
        const locTrigger = computeTriggerTest(homes, homes.packdeck, "handle a billing refund", { agent: "codex", expect: "refund" });
        assert.equal(locTrigger.expected?.passed, true, `trigger location match: ${label}`);

        // Blind-spots with a 1,000-token window (80-char budget) always reports Codex's exact totalChars.
        const audit = computeBlindSpots(homes, homes.packdeck, { contextWindowTokens: 1000 });
        assert.deepEqual(audit.warnings, [], `blind-spots warnings: ${label}`);
        assert.deepEqual(
          audit.clippedDescriptions.map(({ harness, skill, chars, capChars }) => ({ harness, skill, chars, capChars })),
          expectedShown ? [{ harness: "codex", skill: "changelog", chars: 1025, capChars: 1024 }] : [],
          `blind-spots clipping: ${label}`,
        );
        const budget = audit.listingBudgets.find((item) => item.harness === "codex");
        assert.equal(budget?.totalChars, expectedShown ? withDescriptionsTotal : locationOnlyTotal, `blind-spots budget total: ${label}`);

        const { agents } = computeLoadout(homes, homes.packdeck);
        const codex = agents.find((agent) => agent.harness === "codex")!;
        assert.equal(
          codex.totals.descriptionTokens,
          tokens("changelog", changelogPath, expectedShown ? longDescription.slice(0, 1024) : "") + tokens("refund", nestedPath, expectedShown ? "Inspect invoice ledgers" : ""),
          `loadout total: ${label}`,
        );
        assert.equal(codex.profileImpacts[0].deltaDescriptionTokens, tokens("pd-release:ship", shipPath, expectedShown ? "Tag and publish a release" : ""), `loadout preview: ${label}`);
        for (const { harness, totals, profileImpacts } of agents.filter((agent) => agent !== codex)) {
          // Release has no installed Antigravity copy, so only its personal skills contribute tokens there.
          const previewTokens = harness === "antigravity" ? 0 : tokens("ship: Tag and publish a release");
          assert.deepEqual(
            [totals.descriptionTokens, ...profileImpacts.map((impact) => impact.deltaDescriptionTokens)],
            [sharedReaders.includes(harness) ? sharedTokens : 0, ...profileImpacts.map(() => previewTokens)],
            `loadout total and preview for ${harness}: ${label}`,
          );
        }
        checked += 1;
      }
    }
  }
  assert.equal(checked, 108);
});

test("rule: Codex clipping, budgeting, and trigger matching respect description lengths 0, 40, 1024, 1025, and 2048 across config states", (t) => {
  const root = scratchFolder(t, "packdeck-codex-rule-lengths-");
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.codex, { recursive: true });
  const skillDir = path.join(homes.agents!, "skills", "changelog");
  fs.mkdirSync(skillDir, { recursive: true });
  const skillPath = path.join(skillDir, "SKILL.md");
  const configFile = path.join(homes.codex, "config.toml");

  const configStates: ReadonlyArray<{ id: string; toml: string | null; expectedShown: boolean }> = [
    { id: "absent", toml: null, expectedShown: false },
    { id: "table-true", toml: "[features]\nomit_skill_descriptions = true\n", expectedShown: false },
    { id: "table-false", toml: "[features]\nomit_skill_descriptions = false\n", expectedShown: true },
    { id: "dotted-false", toml: "features.omit_skill_descriptions = false\n", expectedShown: true },
  ];
  const lengths = [0, 40, 1024, 1025, 2048] as const;

  let checked = 0;
  for (const len of lengths) {
    const desc = descriptionOfLength(len);
    fs.writeFileSync(skillPath, `---\nname: changelog\ndescription: ${JSON.stringify(desc)}\n---\nSteps.\n`);

    for (const cfg of configStates) {
      const label = `len=${len} cfg=${cfg.id}`;
      if (cfg.toml === null) fs.rmSync(configFile, { force: true });
      else fs.writeFileSync(configFile, cfg.toml, "utf8");

      const trigger = computeTriggerTest(homes, homes.packdeck, "draft release notes from merged pull requests", { agent: "codex", expect: "changelog" });
      assert.equal(trigger.expected?.passed, cfg.expectedShown && len > 0, `trigger: ${label}`);

      const audit = computeBlindSpots(homes, homes.packdeck, { contextWindowTokens: 500 });
      assert.deepEqual(
        audit.clippedDescriptions.map(({ harness, skill, chars, capChars }) => ({ harness, skill, chars, capChars })),
        cfg.expectedShown && len > 1024 ? [{ harness: "codex", skill: "changelog", chars: len, capChars: 1024 }] : [],
        `clipping: ${label}`,
      );
      const expectedTotal = "changelog".length + skillPath.length + (cfg.expectedShown ? Math.min(len, 1024) : 0);
      assert.equal(audit.listingBudgets.find((item) => item.harness === "codex")?.totalChars, expectedTotal, `budget: ${label}`);
      const listed = `changelog${skillPath}${cfg.expectedShown ? desc.slice(0, 1024) : ""}`;
      assert.equal(computeLoadout(homes, homes.packdeck).agents.find((agent) => agent.harness === "codex")!.totals.descriptionBytes, Buffer.byteLength(listed), `loadout: ${label}`);
      checked += 1;
    }
  }
  assert.equal(checked, 20);
});

test("readCodexSkillDescriptions rejects malformed TOML constructs with a parse warning instead of silently falling back", (t) => {
  const malformed: ReadonlyArray<[string, string]> = [
    ["unclosed table header", "[features\nomit_skill_descriptions = false\n"],
    ["unclosed inline table", "features = { omit_skill_descriptions = false\n"],
    ["unclosed multiline basic string", 'instructions = """\n[features]\nomit_skill_descriptions = false\n'],
    ["unclosed multiline literal string", "instructions = '''\n[features]\nomit_skill_descriptions = false\n"],
    ["unclosed single-line string", 'model = "gpt-5\n[features]\nomit_skill_descriptions = false\n'],
    ["invalid header escape", '["\\q"]\nomit_skill_descriptions = false\n'],
    ["invalid key escape", '[features]\n"\\q" = false\n'],
    ["missing value", "[features]\nomit_skill_descriptions =\n"],
    ["bare unrecognised line", "not valid toml\n[features]\nomit_skill_descriptions = false\n"],
    ["trailing value garbage", "[features]\nomit_skill_descriptions = false true\n"],
    ["malformed inline table entry", "features = { garbage }\n"],
    ["unexpected closing brace", "[features]\nomit_skill_descriptions = false }\n"],
    ["trailing text after inline table", "features = { omit_skill_descriptions = false } extra\n"],
  ];
  const root = scratchFolder(t, "packdeck-codex-malformed-");
  for (const [label, toml] of malformed) {
    assert.throws(() => codexShowsSkillDescriptions(toml), `codexShowsSkillDescriptions should throw: ${label}`);
    const dir = path.join(root, label.replace(/[^a-z0-9]+/gi, "-"));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "config.toml"), toml, "utf8");
    const res = readCodexSkillDescriptions(dir);
    assert.equal(res.showDescriptions, false, label);
    assert.match(res.warning?.message ?? "", /Could not parse config\.toml:/, label);
  }
});

test("readTomlTableBooleans ignores __proto__ prototype mutation and [[array]] tables", () => {
  const before = Object.getOwnPropertyDescriptors(Object.prototype);
  const parsed = readTomlTableBooleans("[features]\n__proto__ = true\nomit_skill_descriptions = false\n[[features]]\nomit_skill_descriptions = true\n", ["features"]);
  assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), before);
  assert.equal(Object.hasOwn(parsed, "__proto__"), true);
  assert.equal(parsed.omit_skill_descriptions, false);
});

test("the Codex config reader refuses to estimate from the prefix of an oversized config.toml", (t) => {
  const home = scratchFolder(t, "packdeck-codex-config-edges-");
  const file = path.join(home, "config.toml");
  fs.writeFileSync(file, `[features]\nomit_skill_descriptions = false\n# ${" ".repeat(1024 * 1024)}\n`);
  const setting = readCodexSkillDescriptions(home);
  assert.equal(setting.showDescriptions, false);
  assert.equal(setting.warning?.path, file);
  assert.match(setting.warning.message, /larger than 1 MiB/);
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
