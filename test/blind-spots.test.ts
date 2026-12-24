import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { scanAgents } from "../src/agents.ts";
import { agentName } from "../src/harness-registry.ts";
import { computeBlindSpots } from "../src/blind-spots.ts";
import { openEngine } from "../src/engine.ts";
import { SKILL_MD_BYTES } from "../src/front-matter.ts";
import { computeLoadout } from "../src/loadout.ts";
import type { Homes } from "../src/types.ts";
import { computeTriggerTest } from "../src/trigger-test.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { plainFolder } from "./scratch-folder.ts";

const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));
const toolkit = fileURLToPath(new URL("fixtures/toolkit/", import.meta.url));

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function writeSkill(dir: string, name: string, description: string): void {
  writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\nRead the project instructions before making changes.\n`);
}

function treeDigest(base: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(dir, entry.name);
      const stat = fs.lstatSync(full, { bigint: true });
      hash.update(`${path.relative(base, full)}|${stat.mode}|${stat.mtimeNs}\n`);
      if (entry.isDirectory()) walk(full);
      else hash.update(fs.readFileSync(full));
    }
  };
  walk(base);
  return hash.digest("hex");
}

// Only Claude Code and Codex exist on this computer; every other agent folder is absent, so its findings are none.
function makeFixture(t: test.TestContext, inactiveAgents: Homes["inactiveAgents"] = []) {
  const tmp = plainFolder("packdeck-blind-spots-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dir = (name: string) => path.join(tmp, name);
  for (const name of ["claude", "codex", "agents"]) fs.mkdirSync(dir(name), { recursive: true });
  const homes: Homes = {
    userHome: tmp,
    packdeck: dir("packdeck"),
    claude: dir("claude"),
    codex: dir("codex"),
    gemini: dir("gemini"),
    grok: dir("grok"),
    pi: dir("pi"),
    copilot: dir("copilot"),
    opencode: dir("opencode"),
    cursor: dir("cursor"),
    agents: dir("agents"),
    inactiveAgents,
    skillRoots: [
      { id: "claude", path: path.join(dir("claude"), "skills"), harnesses: ["claude", "grok", "kimi"], configHarnesses: ["claude", "grok"] },
      { id: "agents", path: path.join(dir("agents"), "skills"), harnesses: ["codex", "antigravity", "grok", "pi", "copilot", "kimi", "opencode"], configHarnesses: ["codex", "grok", "pi"] },
      { id: "codex", path: path.join(dir("codex"), "skills"), harnesses: ["codex"], configHarnesses: ["codex"] },
    ],
  };
  return { tmp, homes };
}

test("a skill only one shared folder holds is reported as skipped by the agent that does not read that folder", (t) => {
  const { homes } = makeFixture(t);
  writeSkill(path.join(homes.agents, "skills", "agents-only"), "agents-only", "Lives in ~/.agents/skills");
  writeSkill(path.join(homes.claude, "skills", "claude-only"), "claude-only", "Lives in ~/.claude/skills");
  writeSkill(path.join(homes.claude, "skills", "both"), "both", "Same name in both folders");
  writeSkill(path.join(homes.agents, "skills", "both"), "both", "Same name in both folders");

  const audit = computeBlindSpots(homes, homes.packdeck);

  assert.deepEqual(
    audit.skippedFolders.map(({ display, folder, skills, readBy }) => ({ display, folder, skills, readBy })),
    [
      { display: "Claude Code", folder: path.join(homes.agents, "skills"), skills: ["agents-only"], readBy: ["Codex"] },
      { display: "Codex", folder: path.join(homes.claude, "skills"), skills: ["claude-only"], readBy: ["Claude Code"] },
    ],
  );
});

test("a paused agent is not reported as skipping a folder", (t) => {
  const { homes } = makeFixture(t, ["codex"]);
  writeSkill(path.join(homes.claude, "skills", "claude-only"), "claude-only", "Lives in ~/.claude/skills");

  assert.deepEqual(computeBlindSpots(homes, homes.packdeck).skippedFolders, []);
});

test("a skill quarantined, or switched off in every detected agent that reads its folder, is not reported as skipped", (t) => {
  const { homes, tmp } = makeFixture(t);
  // Antigravity reads ~/.agents/skills and switches a skill there off by moving its folder into quarantine.
  fs.mkdirSync(homes.gemini, { recursive: true });
  writeSkill(path.join(homes.agents, "skills", "parked"), "parked", "Set aside until the next release");
  writeSkill(path.join(homes.claude, "skills", "claude-off"), "claude-off", "Switched off in Claude Code");
  writeSkill(path.join(homes.claude, "skills", "claude-on"), "claude-on", "Still on in Claude Code");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [tmp], registerWithCli: false });
  engine.scan();
  engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "parked", harness: "antigravity", enabled: false });
  engine.skillSwitch("claude-off", false, "installed:claude", { harness: "claude" });
  assert.equal(fs.existsSync(path.join(homes.agents, "skills", "parked")), false, "parked is quarantined");

  const audit = computeBlindSpots(homes, homes.packdeck);

  assert.deepEqual(
    audit.skippedFolders.map(({ display, folder, skills, readBy }) => ({ display, folder, skills, readBy })),
    [
      { display: "Antigravity", folder: path.join(homes.claude, "skills"), skills: ["claude-on"], readBy: ["Claude Code"] },
      { display: "Codex", folder: path.join(homes.claude, "skills"), skills: ["claude-on"], readBy: ["Claude Code"] },
    ],
  );
});

test("a workspace skills folder one detected agent does not read is reported with the folder name", (t) => {
  const { homes, tmp } = makeFixture(t);
  const workspace = path.join(tmp, "repo");
  writeSkill(path.join(workspace, ".agents", "skills", "repo-skill"), "repo-skill", "Repo-local skill");

  const audit = computeBlindSpots(homes, homes.packdeck, { workspaceDir: workspace });

  assert.deepEqual(
    audit.skippedFolders.map(({ display, folder, skills }) => ({ display, folder, skills })),
    [{ display: "Claude Code", folder: ".agents/skills", skills: ["repo-skill"] }],
  );
});

test("descriptions are reported only past each agent's own cap, and an agent with no documented cap reports none", (t) => {
  const { homes } = makeFixture(t);
  // Grok Build reads both folders below but documents no description cap.
  fs.mkdirSync(homes.grok, { recursive: true });
  const listed = "Review a pull request for regressions, missing tests, and accessibility issues. ".repeat(25);
  const description = (chars: number) => `${listed.slice(0, chars - 1)}.`;
  for (const chars of [1535, 1536, 1537]) writeSkill(path.join(homes.claude, "skills", `review-${chars}`), `review-${chars}`, description(chars));
  for (const chars of [1024, 1025]) writeSkill(path.join(homes.agents, "skills", `review-${chars}`), `review-${chars}`, description(chars));
  writeFile(path.join(homes.claude, "skills", "review-on-request", "SKILL.md"),
    `---\nname: review-on-request\ndescription: ${JSON.stringify(description(1520))}\nwhen_to_use: Before merging code\n---\n\nCheck the final diff.\n`);

  const audit = computeBlindSpots(homes, homes.packdeck);

  // Codex omits descriptions by default (0.176.0+), so its 1,025-char description is not clipped until turned back on.
  assert.deepEqual(
    audit.clippedDescriptions.map(({ display, skill, chars, capChars }) => ({ display, skill, chars, capChars })),
    [
      { display: "Claude Code", skill: "review-on-request", chars: 1540, capChars: 1536 },
      { display: "Claude Code", skill: "review-1537", chars: 1537, capChars: 1536 },
    ],
  );

  writeFile(path.join(homes.codex, "config.toml"), "[features]\nomit_skill_descriptions = false\n");
  const withDescriptions = computeBlindSpots(homes, homes.packdeck);
  assert.deepEqual(
    withDescriptions.clippedDescriptions.map(({ display, skill, chars, capChars }) => ({ display, skill, chars, capChars })),
    [
      { display: "Claude Code", skill: "review-on-request", chars: 1540, capChars: 1536 },
      { display: "Claude Code", skill: "review-1537", chars: 1537, capChars: 1536 },
      { display: "Codex", skill: "review-1025", chars: 1025, capChars: 1024 },
    ],
  );
});

// Intent: PACK-1050 — Codex 0.176.0+ omits skill descriptions from its initial list by default, showing only names and
// locations unless [features] omit_skill_descriptions = false is set in Codex config.toml.
test("Codex budgets names and locations by default, and adds descriptions when Codex settings turn them back on", (t) => {
  const { homes } = makeFixture(t);
  const prefix = "Review a pull request for regressions and check all changed tests. ".repeat(8);
  const desc500 = `${prefix.slice(0, 499)}.`;
  const desc1025 = `${prefix.repeat(3).slice(0, 1024)}.`;
  const names: string[] = [];
  for (let index = 0; index < 20; index++) {
    const name = `check-${String(index).padStart(2, "0")}`;
    names.push(name);
    writeSkill(path.join(homes.agents, "skills", name), name, desc500);
  }
  names.push("review-1025");
  writeSkill(path.join(homes.agents, "skills", "review-1025"), "review-1025", desc1025);

  const expectedLocationTotal = names.reduce(
    (sum, name) => sum + name.length + path.join(homes.agents, "skills", name, "SKILL.md").length,
    0,
  );
  const expectedWithDescriptionsTotal = expectedLocationTotal + 20 * 500 + 1024;

  // Default Codex: stays well under the 8,000-character fallback budget and reports no clipped descriptions.
  const defaultFallback = computeBlindSpots(homes, homes.packdeck);
  assert.equal(defaultFallback.clippedDescriptions.filter((item) => item.harness === "codex").length, 0);
  assert.equal(defaultFallback.listingBudgets.filter((item) => item.harness === "codex").length, 0);

  // Under a tight context window (10,000 tokens -> 2% = 200 tokens = 800 chars), Codex overflows from names + paths alone.
  const tightDefault = computeBlindSpots(homes, homes.packdeck, { contextWindowTokens: 10_000 });
  const codexTight = tightDefault.listingBudgets.find((item) => item.harness === "codex");
  assert.deepEqual(
    codexTight && { totalChars: codexTight.totalChars, budgetChars: codexTight.budgetChars, overBy: codexTight.overBy, budgetBasis: codexTight.budgetBasis },
    {
      totalChars: expectedLocationTotal,
      budgetChars: 800,
      overBy: expectedLocationTotal - 800,
      budgetBasis: "2% of a 10000-token window at about 4 characters per token; names and locations only",
    },
  );

  // Enlarging a description changes nothing while Codex omits descriptions.
  writeSkill(path.join(homes.agents, "skills", "review-1025"), "review-1025", "x".repeat(4000));
  const afterLongerDesc = computeBlindSpots(homes, homes.packdeck, { contextWindowTokens: 10_000 });
  assert.equal(afterLongerDesc.listingBudgets.find((item) => item.harness === "codex")?.totalChars, expectedLocationTotal);
  assert.equal(afterLongerDesc.clippedDescriptions.filter((item) => item.harness === "codex").length, 0);

  // Turning descriptions back on in config.toml restores the 1,024-char cap and counts descriptions in the budget.
  writeSkill(path.join(homes.agents, "skills", "review-1025"), "review-1025", desc1025);
  writeFile(path.join(homes.codex, "config.toml"), "[features]\nomit_skill_descriptions = false\n");
  const enabledFallback = computeBlindSpots(homes, homes.packdeck);
  assert.deepEqual(
    enabledFallback.clippedDescriptions.map(({ harness, skill, chars, capChars }) => ({ harness, skill, chars, capChars })),
    [{ harness: "codex", skill: "review-1025", chars: 1025, capChars: 1024 }],
  );
  const codexEnabled = enabledFallback.listingBudgets.find((item) => item.harness === "codex");
  assert.deepEqual(
    codexEnabled && { totalChars: codexEnabled.totalChars, budgetChars: codexEnabled.budgetChars, overBy: codexEnabled.overBy, budgetBasis: codexEnabled.budgetBasis },
    {
      totalChars: expectedWithDescriptionsTotal,
      budgetChars: 8000,
      overBy: expectedWithDescriptionsTotal - 8000,
      budgetBasis: "Codex fallback when the context window is unknown; descriptions enabled in Codex config.toml",
    },
  );
});

// README: the estimate counts each Codex skill as Codex lists it. For a profile's skills and commands that is
// pd-<profile>:<name> at the path of Codex's own copy of the plugin, and the skills Codex itself made from the commands.
function profileFixture(t: test.TestContext) {
  const { homes, tmp } = makeFixture(t);
  const command = (file: string, description: string) => writeFile(file, `---\ndescription: ${description}\n---\n\nCheck the release.\n`);
  const pack = path.join(tmp, "release-kit");
  const other = path.join(tmp, "tools-kit");
  for (const folder of [pack, other]) writeFile(path.join(folder, ".claude-plugin", "plugin.json"), JSON.stringify({ name: path.basename(folder), version: "1.0.0" }));
  writeSkill(path.join(pack, "skills", "changelog"), "changelog", "Draft release notes");
  // Claude Code has this skill already, so the plugin holds a copy for each other agent.
  for (const root of [pack, homes.claude]) writeSkill(path.join(root, "skills", "review"), "review", "Review changes");
  // This one is switched off for Codex below, which leaves its name to the command there.
  writeSkill(path.join(pack, "skills", "audit"), "audit", "Audit dependencies");
  command(path.join(pack, "commands", "audit.md"), "Audit the release");
  // This one is off for Antigravity, so its command is a skill there and nothing in Codex.
  fs.mkdirSync(homes.gemini);
  writeSkill(path.join(pack, "skills", "tag"), "tag", "Pick a version");
  command(path.join(pack, "commands", "tag.md"), "Tag the release");
  command(path.join(pack, "commands", "ops", "verify.md"), "Check the published manifest");
  command(path.join(other, "commands", "tidy.md"), "Tidy the release branch");
  command(path.join(other, "commands", "unpicked.md"), "Not in the profile");
  command(path.join(homes.claude, "commands", "ship.md"), "Ship the release");
  writeSkill(path.join(homes.codex, "skills", "notes"), "notes", "Keep notes");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [tmp], registerWithCli: false });
  const [whole, partial] = [pack, other].map((folder) => engine.add(folder, []).id);
  engine.skillSwitchMany([{ packId: whole, name: "audit", harness: "codex", enabled: false }, { packId: whole, name: "tag", harness: "antigravity", enabled: false }]);
  engine.createProfile("Release");
  engine.addToProfile("Release", whole);
  engine.addToProfile("Release", partial, undefined, undefined, { kind: "command", memberName: "tidy" });
  const own = engine.commands().find((item) => item.id === "claude:command:ship.md")!;
  engine.addToProfile("Release", own.packId, undefined, undefined, { kind: "command", memberId: own.id });
  const generated = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-release");
  const cached = (...rel: string[]) => path.join(homes.codex, "plugins", "cache", "packdeck", "pd-release", JSON.parse(fs.readFileSync(path.join(generated, ".codex-plugin", "plugin.json"), "utf8")).version, ...rel);
  const codex = () => {
    const audit = computeBlindSpots(homes, homes.packdeck, { contextWindowTokens: 50 });
    return { audit, listing: audit.listingBudgets.find((item) => item.harness === "codex")! };
  };
  return { homes, tmp, engine, whole, generated, cached, codex };
}

test("blind-spots counts a profile's skills and commands under the names and paths Codex lists, and nothing of a profile that is off", (t) => {
  const { homes, engine, generated, cached, codex } = profileFixture(t);
  engine.on("Release");
  const made = cached(".codex-plugin", "migrated-command-skills", "source-command-ship", "SKILL.md");
  const madeText = `Ship ${"é".repeat(1100)}`;
  const own: Array<[string, string, number]> = [["notes", path.join(homes.codex, "skills", "notes", "SKILL.md"), "Keep notes".length]];
  const profile: Array<[string, string, number]> = [
    ["pd-release:changelog", cached("skills", "changelog", "SKILL.md"), "Draft release notes".length],
    ["pd-release:review", cached("codex-skills", "review", "SKILL.md"), "Review changes".length],
    ["pd-release:audit", cached("codex-skills", "audit", "SKILL.md"), "Audit the release".length],
    ["pd-release:tag", cached("codex-skills", "tag", "SKILL.md"), "Pick a version".length],
    ["pd-release:ops-verify", cached("command-skills", "ops-verify", "SKILL.md"), "Check the published manifest".length],
    ["pd-release:tidy", cached("command-skills", "tidy", "SKILL.md"), "Tidy the release branch".length],
    ["pd-release:ship", cached("command-skills", "ship", "SKILL.md"), "Ship the release".length],
  ];
  const fromCodex: Array<[string, string, number]> = [["pd-release:source-command-ship", made, 1024]];

  for (const described of [false, true]) {
    if (described) writeFile(path.join(homes.codex, "config.toml"), `${fs.existsSync(path.join(homes.codex, "config.toml")) ? fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8") : ""}\n[features]\nomit_skill_descriptions = false\n`);
    for (const madeByCodex of [false, true]) {
      if (madeByCodex) {
        fs.cpSync(generated, cached(), { recursive: true });
        writeFile(made, `---\nname: "source-command-ship"\ndescription: "${madeText}"\n---\n`);
      } else {
        fs.rmSync(cached(), { recursive: true, force: true });
      }
      for (const on of [true, false]) {
        if (on) engine.on("Release");
        else engine.off("Release");
        const state = JSON.stringify({ described, madeByCodex, on });
        const skills = [...own, ...(on ? [...profile, ...(madeByCodex ? fromCodex : [])] : [])];
        const sizes = skills.map(([skill, file, chars]) => ({ skill, chars: skill.length + Array.from(file).length + (described ? chars : 0) }));
        const { audit, listing } = codex();
        assert.equal(listing.totalChars, sizes.reduce((sum, { chars }) => sum + chars, 0), state);
        assert.deepEqual(listing.largest, sizes.sort((a, b) => b.chars - a.chars || a.skill.localeCompare(b.skill)).slice(0, 5), state);
        assert.deepEqual(audit.clippedDescriptions.map(({ harness, skill, source, chars }) => ({ harness, skill, source, chars })), described && madeByCodex && on
          ? [{ harness: "codex", skill: "pd-release:source-command-ship", source: "profile:Release (made by Codex from a command)", chars: madeText.length }] : [], state);
        assert.deepEqual(audit.warnings, [], state);
        assert.deepEqual(audit.listingBudgets.find((item) => item.harness === "claude")?.largest.filter(({ skill }) => skill.includes(":")), [], state);
      }
    }
  }
});

// Each kind alone is larger than the memory the audit gets here, so it must let go of one text before it reads the next.
test("blind-spots measures skills and commands that together do not fit in its memory", (t) => {
  const { homes, tmp, engine, cached, codex } = profileFixture(t);
  engine.on("Release");
  const before = codex().listing.totalChars;
  const large = (name: string, file: string, bytes: number) => {
    writeFile(file, `---\ndescription: Large\n---\n`);
    fs.truncateSync(file, bytes);
    return name.length + Array.from(file).length;
  };
  let added = 0;
  for (let n = 0; n < 360; n += 1) added += large(`large-${n}`, path.join(homes.codex, "skills", `large-${n}`, "SKILL.md"), SKILL_MD_BYTES);
  for (let n = 0; n < 90; n += 1) added += large(`pd-release:source-command-${n}`, cached(".codex-plugin", "migrated-command-skills", `source-command-${n}`, "SKILL.md"), 1_000_000);
  const result = spawnSync(process.execPath, ["--max-old-space-size=64", bin, "blind-spots", "--context-window", "50", "--json"], { env: fixtureEnv(homes, tmp), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr.slice(0, 2000));
  const listing = JSON.parse(result.stdout).listingBudgets.find((item: { harness: string }) => item.harness === "codex");
  assert.equal(listing.totalChars, before + added);
});

// VISION.md, "Failures are named, never guessed": what the total may be missing is named, and only then.
test("blind-spots names the commands it could not read for Codex, and only for a profile that published some", (t) => {
  const { homes, engine, whole, generated, cached, codex } = profileFixture(t);
  engine.on("Release");
  const record = path.join(generated, ".packdeck-commands.json");
  const list = fs.readFileSync(record);
  const cache = path.dirname(cached());
  const releaseUnverified = "Could not verify command publication for Release on Claude Code, Codex";
  const auditUnverified = "Could not verify command publication for Audit on Claude Code, Codex";
  const names = () => codex().audit.warnings.map((warning) => {
    if (warning.path !== undefined) {
      assert.ok(!warning.message.includes(warning.path), `the report prints the path once: ${warning.message}`);
      return warning.path;
    }
    return warning.message;
  });
  assert.deepEqual(names(), []);

  const row = { id: "x", file: "commands/x.md", sha256: "0".repeat(64), skillSha256: "0".repeat(64) };
  const misplaced = ["command-skills", "codex-skills/x", "skills/x/SKILL.md", "command-skills/x/y/SKILL.md", "command-skills/x\\y/SKILL.md", ""].map((skillFile) => ({ ...row, skillFile }));
  for (const damaged of ["{", "{}", ...[{ ...row, file: "../x" }, ...misplaced].map((item) => JSON.stringify({ commands: [item] }))]) {
    fs.writeFileSync(record, damaged);
    assert.deepEqual(names(), [releaseUnverified, record], damaged);
  }
  fs.rmSync(record);
  assert.deepEqual(names(), [releaseUnverified, record], "a missing list beside published commands");
  fs.writeFileSync(record, list);

  const published = path.join(generated, "command-skills", "ops-verify", "SKILL.md");
  const text = fs.readFileSync(published);
  fs.rmSync(published);
  assert.deepEqual(names(), [releaseUnverified, published]);
  fs.writeFileSync(published, text);

  const made = cached(".codex-plugin", "migrated-command-skills");
  fs.mkdirSync(path.join(made, "source-command-ship"), { recursive: true });
  assert.deepEqual(names(), [releaseUnverified, path.join(made, "source-command-ship", "SKILL.md")]);
  // A link to itself is a folder that is there and cannot be listed, whoever runs the test. Windows may refuse to make one.
  if (process.platform !== "win32") {
    for (const place of [made, cache]) {
      fs.rmSync(place, { recursive: true });
      fs.symlinkSync(place, place);
      // The hook scan visits and names a closed Codex plugin cache copy before command publications run.
      assert.deepEqual(names(), place === cache ? [place, releaseUnverified] : [releaseUnverified, place]);
      fs.rmSync(place);
      fs.mkdirSync(place, { recursive: true });
    }
  }

  engine.off("Release");
  // Here the skill that is switched off for Codex leaves its command a skill in the folder for Codex alone.
  engine.createProfile("Audit");
  engine.addToProfile("Audit", whole, "audit");
  engine.addToProfile("Audit", whole, undefined, undefined, { kind: "command", memberName: "audit" });
  engine.on("Audit");
  const audit = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-audit");
  assert.deepEqual([names(), ["codex-skills", "command-skills"].map((folder) => fs.existsSync(path.join(audit, folder)))], [[], [true, false]]);
  assert.ok(codex().listing.largest.some(({ skill }) => skill === "pd-audit:audit"));
  fs.rmSync(path.join(audit, ".packdeck-commands.json"));
  assert.deepEqual(names(), [auditUnverified, path.join(audit, ".packdeck-commands.json")]);
  engine.off("Audit");

  // This profile holds only a copy for Codex of a skill Claude Code has, and no command.
  engine.createProfile("Skills");
  engine.addToProfile("Skills", whole, "review");
  engine.on("Skills");
  assert.ok(fs.existsSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-skills", "codex-skills", "review", "SKILL.md")));
  assert.deepEqual(names(), []);
});

// README: switched-off skills are never picked, even when another setting cannot be parsed.
test("both audits keep a Codex skill switched off beside a malformed setting", (t) => {
  const { homes } = makeFixture(t);
  const review = path.join(homes.agents, "skills", "review");
  writeSkill(review, "review", "Review changes");
  writeSkill(path.join(homes.agents, "skills", "changelog"), "changelog", "Draft release notes");
  const config = path.join(homes.codex, "config.toml");
  writeFile(config, `model = gpt-5\n[[skills.config]]\npath = ${JSON.stringify(path.join(review, "SKILL.md"))}\nenabled = false\n`);
  const trigger = computeTriggerTest(homes, homes.packdeck, "review", { agent: "codex", expect: "review" });
  const audit = computeBlindSpots(homes, homes.packdeck, { contextWindowTokens: 100 });
  const listed = audit.listingBudgets.find((item) => item.harness === "codex")?.largest.map((item) => item.skill);
  assert.deepEqual({ picked: trigger.agents[0].skills, listed }, { picked: [], listed: ["changelog"] });
  assert.deepEqual(trigger.agents[0].unread, ["config.toml"]);
  assert.equal(trigger.expected?.passed, false);
  assert.ok(audit.warnings.some((warning) => warning.path === config && warning.message.includes("Could not parse")));
});

// VISION.md: the inline agent scan must not silently drop agents on a malformed header.
test("loadout warns when a Codex inline agent header cannot be decoded", (t) => {
  const { homes } = makeFixture(t);
  const config = path.join(homes.codex, "config.toml");
  writeFile(config, '[agents."review\\q"]\n');
  const loadout = computeLoadout(homes, homes.packdeck);
  assert.ok(loadout.warnings.some(({ message }) => message.includes(config) && message.includes("invalid TOML escape")));
  assert.throws(() => scanAgents(homes, homes.packdeck), /invalid TOML escape/);
});

// PACK-1050 and VISION.md: both estimates name unreadable settings instead of treating them as known.
test("both audits name an unreadable, malformed, or non-UTF-8 Codex config.toml", (t) => {
  const cases: Array<{ label: string; setup: (configPath: string) => void; cleanup?: (configPath: string) => void; skip?: boolean; pattern: RegExp }> = [
    {
      label: "non-UTF-8",
      setup: (file) => fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("\n[features]\nomit_skill_descriptions = false\n")])),
      pattern: /not valid UTF-8/,
    },
    {
      label: "directory",
      setup: (file) => fs.mkdirSync(file, { recursive: true }),
      pattern: /Could not read config\.toml/,
    },
    {
      label: "bad TOML header escape",
      setup: (file) => fs.writeFileSync(file, '["\\q"]\nomit_skill_descriptions = false\n'),
      pattern: /Could not parse config\.toml/,
    },
    {
      label: "unclosed table header",
      setup: (file) => fs.writeFileSync(file, "[features\nomit_skill_descriptions = false\n"),
      pattern: /Could not parse config\.toml/,
    },
    {
      label: "unreadable EACCES",
      skip: process.platform === "win32" || process.getuid?.() === 0,
      setup: (file) => {
        fs.writeFileSync(file, "[features]\nomit_skill_descriptions = false\n");
        fs.chmodSync(file, 0);
      },
      cleanup: (file) => fs.chmodSync(file, 0o600),
      pattern: /Could not read config\.toml: EACCES/,
    },
  ];
  for (const item of cases) {
    if (item.skip) continue;
    const { homes } = makeFixture(t);
    writeSkill(path.join(homes.agents, "skills", "review"), "review", "Review changes for bugs and missing tests. ".repeat(40).trimEnd());
    const configFile = path.join(homes.codex, "config.toml");
    item.setup(configFile);
    try {
      const audit = computeBlindSpots(homes, homes.packdeck);
      assert.equal(audit.clippedDescriptions.length, 0, item.label);
      const named = audit.warnings.filter((warning) => warning.path === configFile).map((warning) => warning.message);
      assert.equal(named.length, 1, `${item.label}: ${JSON.stringify(audit.warnings)}`);
      assert.match(named[0], item.pattern, item.label);
      const trigger = computeTriggerTest(homes, homes.packdeck, "review the changes", { agent: "codex", expect: "review" });
      assert.deepEqual(trigger.agents[0]?.unread, ["config.toml"], item.label);
      assert.equal(trigger.expected?.passed, false, item.label);
      assert.ok(trigger.warnings.some((warning) => warning.includes(configFile) && item.pattern.test(warning)), item.label);
    } finally {
      item.cleanup?.(configFile);
    }
  }
});

// A regression blocks in a synchronous read; run the commands out of process so the failure has a deadline.
test("both audits and the loadout return when Codex config.toml is a named pipe", (t) => {
  if (process.platform === "win32") return;
  const { homes, tmp } = makeFixture(t);
  const config = path.join(homes.codex, "config.toml");
  const fifo = spawnSync("mkfifo", [config], { encoding: "utf8" });
  assert.equal(fifo.status, 0, fifo.stderr);
  writeSkill(path.join(homes.agents, "skills", "review"), "review", "Review changes for bugs and missing tests.");
  for (const [command, expectedExit] of [
    [["blind-spots"], 0],
    [["loadout", "--agent", "codex"], 0],
    [["trigger", "test", "review the changes", "--agent", "codex", "--expect", "review"], 2],
  ] as const) {
    const result = spawnSync(process.execPath, [bin, ...command], { env: fixtureEnv(homes, tmp), encoding: "utf8", timeout: 30_000 });
    assert.ifError(result.error);
    assert.equal(result.status, expectedExit, `${command[0]}: ${result.stderr}`);
    assert.match(result.stdout, /Could not read config\.toml: not a regular file/);
  }
});

test("a SKILL.md longer than the read limit is still measured by its front matter", (t) => {
  const { homes } = makeFixture(t);
  const listed = "Look up an endpoint in the bundled API reference before calling it. ".repeat(25);
  const description = `${listed.slice(0, 1599)}.`;
  const row = "| GET | /v1/items/{id} | Read one item |\n";
  const reference = row.repeat(Math.ceil(SKILL_MD_BYTES / row.length) + 1);
  writeFile(path.join(homes.claude, "skills", "api-reference", "SKILL.md"), `---\nname: api-reference\ndescription: ${JSON.stringify(description)}\n---\n\n${reference}`);
  assert.ok(fs.statSync(path.join(homes.claude, "skills", "api-reference", "SKILL.md")).size > SKILL_MD_BYTES);

  const audit = computeBlindSpots(homes, homes.packdeck);

  assert.deepEqual(
    audit.clippedDescriptions.map(({ display, skill, chars }) => ({ display, skill, chars })),
    [{ display: "Claude Code", skill: "api-reference", chars: 1600 }],
  );
});

test("the estimated skill list budget follows the stated context window", (t) => {
  const { homes } = makeFixture(t);
  const prefix = "Review a pull request for regressions and check all changed tests. ".repeat(8);
  for (let index = 0; index < 20; index++) {
    const name = `check-${String(index).padStart(2, "0")}`;
    writeSkill(path.join(homes.claude, "skills", name), name, `${prefix.slice(0, 499)}.`);
  }
  const listed = 20 * (500 + 8);

  const fallback = computeBlindSpots(homes, homes.packdeck);
  assert.deepEqual(
    fallback.listingBudgets.map(({ display, totalChars, budgetChars, overBy }) => ({ display, totalChars, budgetChars, overBy })),
    [{ display: "Claude Code", totalChars: listed, budgetChars: 8000, overBy: listed - 8000 }],
  );

  assert.equal(computeBlindSpots(homes, homes.packdeck, { contextWindowTokens: 1_000_000 }).listingBudgets.length, 0);
  // 1% of 100,000 tokens at four characters a token is 4,000 characters.
  assert.equal(computeBlindSpots(homes, homes.packdeck, { contextWindowTokens: 100_000 }).listingBudgets[0]?.budgetChars, 4000);
});

test("each plugin's servers list the skills of their own plugin wherever it sits in the pack, and a plugin without skills lists none", (t) => {
  const { homes, tmp } = makeFixture(t);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [tmp], registerWithCli: false });
  const suite = path.join(tmp, "suite");
  fs.cpSync(toolkit, path.join(suite, "plugins", "toolkit"), { recursive: true });
  const browserKit = path.join(suite, "plugins", "browser-kit");
  writeFile(path.join(browserKit, ".cursor-plugin", "plugin.json"), JSON.stringify({ name: "browser-kit", version: "0.3.0" }));
  writeFile(path.join(browserKit, ".mcp.json"), JSON.stringify({ mcpServers: { browser: { type: "http", url: "https://browser.example.test/mcp" } } }));
  writeSkill(path.join(browserKit, "skills", "testing", "visual-check"), "visual-check", "Compare a page screenshot before and after a change");
  const bare = path.join(tmp, "plugin-bare");
  writeFile(path.join(bare, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "plugin-bare", version: "1.0.0" }));
  writeFile(path.join(bare, ".mcp.json"), JSON.stringify({ mcpServers: { lonely: { type: "http", url: "https://lonely.example.test/mcp" } } }));
  const pack = engine.add(suite, []);
  engine.add(bare, []);

  const audit = computeBlindSpots(homes, homes.packdeck);

  const toolkitConfig = `${pack.id}/plugins/toolkit/.mcp.json`;
  assert.deepEqual(audit.bundledSkills.map(({ server, config, skills }) => ({ server, config, skills })), [
    { server: "browser", config: `${pack.id}/plugins/browser-kit/.mcp.json`, skills: ["visual-check"] },
    { server: "docs", config: toolkitConfig, skills: ["review-pr"] },
    { server: "github", config: toolkitConfig, skills: ["review-pr"] },
    { server: "linter", config: toolkitConfig, skills: ["review-pr"] },
    { server: "notes", config: toolkitConfig, skills: ["review-pr"] },
  ]);
  assert.ok(audit.notes.some((note) => /live skill list .* is unknown: this audit never connects to or starts a server/.test(note)));
});

test("two active servers of one capability in one agent compete; one per agent, or different capabilities, do not", (t) => {
  const { homes } = makeFixture(t);
  writeFile(path.join(homes.userHome, ".claude.json"), JSON.stringify({
    mcpServers: {
      web: { command: "npx", args: ["-y", "@playwright/mcp@latest"] },
      devtools: { command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] },
      pg: { command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres"] },
      search: { command: "npx", args: ["-y", "tavily-mcp"] },
    },
  }));
  writeFile(path.join(homes.codex, "config.toml"), '[mcp_servers.pup]\ncommand = "npx"\nargs = ["-y", "puppeteer-mcp-server"]\n\n[mcp_servers.devtools]\ncommand = "npx"\nargs = ["-y", "@modelcontextprotocol/server-postgres"]\n\n[mcp_servers.playwright]\ncommand = "npx"\nargs = ["-y", "@playwright/mcp"]\nenabled = false\n');

  const audit = computeBlindSpots(homes, homes.packdeck);

  assert.deepEqual(
    audit.competingServers.map(({ display, group, servers }) => ({ display, group, names: servers.map((s) => s.name) })),
    [{ display: "Claude Code", group: "browser", names: ["devtools", "web"] }],
  );
});

test("a project server is classed by the package it starts and replaces the user server of the same name", (t) => {
  const { homes, tmp } = makeFixture(t);
  writeFile(path.join(tmp, ".claude.json"), JSON.stringify({
    mcpServers: {
      devtools: { command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] },
      web: { command: "npx", args: ["-y", "tavily-mcp"] },
      brave: { command: "npx", args: ["-y", "@modelcontextprotocol/server-brave-search"] },
    },
  }));
  const workspace = path.join(tmp, "repo");
  writeFile(path.join(workspace, ".mcp.json"), JSON.stringify({ mcpServers: { web: { command: "npx", args: ["-y", "@playwright/mcp@latest"] } } }));

  const audit = computeBlindSpots(homes, homes.packdeck, { workspaceDir: workspace });

  assert.deepEqual(
    audit.competingServers.map(({ display, group, servers }) => ({ display, group, servers })),
    [{ display: "Claude Code", group: "browser", servers: [{ name: "devtools", source: path.join(tmp, ".claude.json") }, { name: "web", source: ".mcp.json" }] }],
  );
});

test("servers added to a switched-on profile one at a time compete like any other active server", (t) => {
  const { homes, tmp } = makeFixture(t);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [tmp], registerWithCli: false });
  const kit = path.join(tmp, "browser-kit");
  writeFile(path.join(kit, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "browser-kit", version: "1.0.0" }));
  writeFile(path.join(kit, ".mcp.json"), JSON.stringify({
    mcpServers: {
      browserbase: { type: "http", url: "https://mcp.browserbase.example.test/mcp" },
      playwright: { type: "http", url: "https://playwright.example.test/mcp" },
    },
  }));
  const pack = engine.add(kit, []);
  engine.createProfile("Browse");
  for (const server of engine.mcpServers().filter((item) => item.packId === pack.id)) {
    engine.allowPart(server.id, server.approvalHash!);
    engine.addToProfile("Browse", pack.id, undefined, undefined, { kind: "mcp", memberId: server.id, memberName: server.name });
  }
  engine.on("Browse");

  const audit = computeBlindSpots(homes, homes.packdeck);

  assert.deepEqual(
    audit.competingServers.filter((item) => item.display === "Claude Code").map(({ group, servers }) => ({ group, names: servers.map((server) => server.name) })),
    [{ group: "browser", names: ["browserbase", "playwright"] }],
  );
});

test("library servers that reach Grok Build only through its generated plugin compete when their profile is on", (t) => {
  const { homes, tmp } = makeFixture(t);
  fs.mkdirSync(homes.grok, { recursive: true });
  writeFile(path.join(homes.grok, "config.toml"), '[mcp_servers.devtools]\ncommand = "npx"\nargs = ["-y", "chrome-devtools-mcp@latest"]\n');
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [tmp], registerWithCli: false });
  const kit = path.join(tmp, "browser-kit");
  writeFile(path.join(kit, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "browser-kit", version: "1.0.0" }));
  writeFile(path.join(kit, ".mcp.json"), JSON.stringify({
    mcpServers: {
      browserbase: { type: "http", url: "https://mcp.browserbase.example.test/mcp" },
      playwright: { type: "http", url: "https://playwright.example.test/mcp" },
      puppeteer: { type: "http", url: "https://puppeteer.example.test/mcp" },
    },
  }));
  const pack = engine.add(kit, []);
  for (const server of engine.mcpServers().filter((item) => item.packId === pack.id && item.name !== "puppeteer")) {
    engine.allowPart(server.id, server.approvalHash!);
  }
  engine.createProfile("Browse");
  engine.addToProfile("Browse", pack.id);
  engine.on("Browse");

  assert.equal(fs.existsSync(path.join(homes.grok, "plugins", "pd-browse", ".mcp.json")), true);
  const grokCompeting = () =>
    computeBlindSpots(homes, homes.packdeck).competingServers
      .filter((item) => item.display === agentName("grok"))
      .map(({ group, servers }) => ({ group, servers }));

  assert.deepEqual(grokCompeting(), [{
    group: "browser",
    servers: [
      { name: "browserbase", source: `${pack.id}/.mcp.json` },
      { name: "devtools", source: path.join(homes.grok, "config.toml") },
      { name: "playwright", source: `${pack.id}/.mcp.json` },
    ],
  }]);

  // VISION.md, "Failures are named, never guessed": the written plugins tell what loads while the yeses cannot be read.
  const ledger = path.join(homes.packdeck, "approvals.json"), yeses = fs.readFileSync(ledger, "utf8");
  for (const text of [yeses, "null\n"]) {
    fs.writeFileSync(ledger, text);
    const names = new Map(computeBlindSpots(homes, homes.packdeck).competingServers.map(({ display, servers }) => [display, servers.map((server) => server.name)]));
    assert.deepEqual([names.get("Claude Code"), names.get(agentName("grok"))], [["browserbase", "playwright"], ["browserbase", "devtools", "playwright"]], text);
  }
  fs.writeFileSync(ledger, yeses);

  engine.off("Browse");
  assert.equal(fs.existsSync(path.join(homes.grok, "plugins", "pd-browse")), false);
  assert.deepEqual(grokCompeting(), []);
});

// The platform check exports PACKDECK_*_SKILLS for the whole suite, and the spawned audit would read those folders instead of this fixture's.
function fixtureEnv(homes: Homes, tmp: string): NodeJS.ProcessEnv {
  const inherited = stripAgentEnv();
  return {
    ...inherited,
    ...Object.fromEntries(homes.skillRoots.map((root) => [`PACKDECK_${root.id.toUpperCase().replace(/-/g, "_")}_SKILLS`, root.path])),
    HOME: tmp,
    USERPROFILE: tmp,
    XDG_CONFIG_HOME: path.join(tmp, "config"),
    NODE_DISABLE_COMPILE_CACHE: undefined,
    NODE_COMPILE_CACHE: undefined,
    PACKDECK_HOME: homes.packdeck,
    PACKDECK_CLAUDE_HOME: homes.claude,
    PACKDECK_CODEX_HOME: homes.codex,
    PACKDECK_GEMINI_HOME: homes.gemini,
    PACKDECK_GROK_HOME: homes.grok,
    PACKDECK_PI_HOME: homes.pi,
    PACKDECK_COPILOT_HOME: homes.copilot,
    PACKDECK_OPENCODE_HOME: homes.opencode,
    PACKDECK_CURSOR_HOME: homes.cursor,
    PACKDECK_AGENTS_HOME: homes.agents,
    PACKDECK_CURSOR_SYSTEM_SKILLS: path.join(tmp, "cursor-system-empty"),
    PACKDECK_KIMI_HOME: path.join(tmp, "kimi-empty"),
    PACKDECK_KIMI_CODE_HOME: path.join(tmp, "kimi-code-empty"),
    PACKDECK_CONFIG_AGENTS_SKILLS: path.join(tmp, "config-agents-empty"),
    PACKDECK_GROK_SYSTEM_DIR: "",
    PACKDECK_REGISTER_CLI: "0",
  };
}

test("the public audit command leaves the tree unchanged with or without a library or configured server", (t) => {
  for (const hasLibrary of [false, true]) {
    for (const hasMcp of [false, true]) {
      const { homes, tmp } = makeFixture(t);
      if (hasLibrary) fs.mkdirSync(path.join(homes.packdeck, "library"), { recursive: true });
      if (hasMcp) {
        const marker = path.join(tmp, "server-started");
        writeFile(path.join(tmp, ".claude.json"), JSON.stringify({
          mcpServers: { playwright: { command: process.execPath, args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'unexpected')", marker] } },
        }));
      }
      writeSkill(path.join(homes.agents, "skills", "review"), "review", "Review a pull request for regressions.");
      const before = treeDigest(tmp);
      const env = fixtureEnv(homes, tmp);
      for (const format of [[], ["--json"]]) {
        const label = `library: ${hasLibrary}, MCP: ${hasMcp}, ${format.length ? "json" : "text"}`;
        const result = spawnSync(process.execPath, [bin, ...format, "blind-spots"], { env, encoding: "utf8" });
        assert.equal(result.status, 0, `${label}: ${result.stderr}`);
        assert.equal(treeDigest(tmp), before, label);
        if (format.length) {
          assert.deepEqual(JSON.parse(result.stdout).skippedFolders.map(({ harness, skills }: { harness: string; skills: string[] }) => ({ harness, skills })), [
            { harness: "claude", skills: ["review"] },
          ]);
        } else assert.match(result.stdout, /Claude Code does not read .*skills \(1: review\)/);
      }
    }
  }
});

test("a missing or invalid window does not run the audit", (t) => {
  const { homes, tmp } = makeFixture(t);
  for (const value of [[], ["0"], ["1.5"], ["9007199254740992"]]) {
    const result = spawnSync(process.execPath, [bin, "blind-spots", "--context-window", ...value], { env: fixtureEnv(homes, tmp), encoding: "utf8" });
    assert.equal(result.status, 64);
    assert.match(result.stderr, /needs a positive whole number of tokens/);
    assert.equal(result.stdout, "");
  }
});

test("the audit refuses an option it does not know or a value given the wrong way", (t) => {
  const { homes, tmp } = makeFixture(t);
  const cases: Array<[string[], RegExp]> = [
    [["--verbose"], /unknown option for blind-spots: --verbose/],
    [["repo"], /blind-spots takes no "repo"; pass a folder with --workspace/],
    [["--context-window=100000"], /--context-window takes its value as the next argument, after a space/],
    [["--workspace=repo"], /--workspace takes its value as the next argument, after a space/],
    [["--workspace", "  "], /--workspace needs a folder/],
    [["--workspace", tmp, "--workspace", tmp], /--workspace is given more than once/],
    [["--context-window", "100000", "--context-window", "200000"], /--context-window is given more than once/],
  ];
  for (const [args, message] of cases) {
    const result = spawnSync(process.execPath, [bin, "blind-spots", ...args], { env: fixtureEnv(homes, tmp), encoding: "utf8" });
    assert.equal(result.status, 64, args.join(" "));
    assert.match(result.stderr, message);
    assert.equal(result.stdout, "", args.join(" "));
  }
});
