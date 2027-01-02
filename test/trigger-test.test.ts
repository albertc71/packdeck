import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { agentName } from "../src/harness-registry.ts";
import { computeTriggerTest, judgeExpectation, routeRequest, type ExpectationInput, type TriggerReport, type TriggerSkill } from "../src/trigger-test.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { agentFolders, emptied } from "./agent-folders.ts";

// Intent: the goal "a packdeck trigger test command showing which skill a prompt routes to", with its spec's
// `--expect <skill>` routing checks, no model call, and "strictly read-only, modify no user settings".
const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));

function scratch(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-trigger-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function skill(home: string, root: string, name: string, description: string, extra = ""): void {
  const dir = path.join(home, root, "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n${extra}---\nSteps.\n`);
}

const RELEASE_NOTES = "Draft release notes from merged pull requests";
const CODE_REVIEW = "Review code changes for bugs, regressions and missing tests";
const CHANGELOG = "Keep the project changelog and its release history tidy";

function run(home: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [bin, "trigger", ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
}

function digest(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().map((name) => {
    const full = path.join(dir, name);
    const stat = fs.lstatSync(full, { bigint: true });
    return `${name} ${stat.mode} ${stat.mtimeNs} ${stat.isFile() ? createHash("sha256").update(fs.readFileSync(full)).digest("hex") : ""}`;
  });
}

test("trigger test names each agent's best-matching skill with the words that matched, and none for an unrelated request", (t) => {
  const home = scratch(t);
  skill(home, ".claude", "release-notes", RELEASE_NOTES);
  skill(home, ".claude", "code-review", CODE_REVIEW);
  skill(home, ".agents", "changelog", CHANGELOG);
  fs.mkdirSync(path.join(home, ".codex"));

  const text = run(home, ["test", "please draft the release notes"]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^Claude Code: release-notes \(\d+% match on draft, release, notes\)$/m);
  assert.match(text.stdout, /^Codex: no skill matches\n  names and locations only \(Codex omits descriptions unless \[features\] omit_skill_descriptions = false in config\.toml\)$/m);
  assert.match(text.stdout, /no model was asked/);

  const json = run(home, ["test", "reviewing my code changes", "--agent", "claude", "--json"]);
  const report = JSON.parse(json.stdout) as TriggerReport;
  assert.deepEqual(report.agents.map(({ harness, outcome, skills, considered, descriptionsOmitted }) => ({ harness, outcome, skills, considered, descriptionsOmitted })), [
    { harness: "claude", outcome: "routed", skills: ["code-review"], considered: 2, descriptionsOmitted: undefined },
  ]);

  // Three of these words are in one skill and two in the other.
  const both = run(home, ["test", "review the code in the draft release notes", "--agent", "claude"]);
  assert.match(both.stdout, /^Claude Code: release-notes \(.*\)\n  next closest: code-review \d+%$/m);

  const unrelated = JSON.parse(run(home, ["test", "what is the weather in Paris", "--json"]).stdout) as TriggerReport;
  assert.deepEqual(unrelated.agents.map(({ outcome, skills }) => ({ outcome, skills })), [{ outcome: "none", skills: [] }, { outcome: "none", skills: [] }]);
});

// Intent: PACK-1050 — Codex 0.176.0+ shows its model skill names and locations by default, omitting descriptions
// unless [features] omit_skill_descriptions = false is set in Codex config.toml.
test("Codex compares names and relative locations by default, and includes descriptions only when Codex settings turn them on", (t) => {
  const home = scratch(t);
  fs.mkdirSync(path.join(home, ".codex"));
  skill(home, ".agents", "changelog", CHANGELOG);
  const nestedDir = path.join(home, ".agents", "skills", "release-notes", "draft");
  fs.mkdirSync(nestedDir, { recursive: true });
  fs.writeFileSync(path.join(nestedDir, "SKILL.md"), "---\nname: draft\ndescription: Prepare a weekly summary\n---\nSteps.\n");

  // Default: descriptions are omitted, so changelog does not match "release" from its description,
  // while draft matches its name and relative folder location "release-notes/draft".
  const defaultMiss = run(home, ["test", "please draft the release notes", "--agent", "codex", "--expect", "changelog"]);
  assert.equal(defaultMiss.status, 2);
  assert.match(defaultMiss.stdout, /^Codex: draft \(\d+% match on draft, release, notes\)$/m);
  assert.match(defaultMiss.stdout, /^  names and locations only \(Codex omits descriptions unless \[features\] omit_skill_descriptions = false in config\.toml\)$/m);
  assert.match(defaultMiss.stdout, /^Expected changelog: no; Codex picks draft$/m);

  const defaultHit = run(home, ["test", "please draft the release notes", "--agent", "codex", "--expect", "draft"]);
  assert.equal(defaultHit.status, 0, defaultHit.stderr);

  // Boilerplate root/file words (home, agents, skills, SKILL.md) and omitted description words must not match.
  const noBoilerplate = computeTriggerTest(defaultHomes(home), path.join(home, ".packdeck"), "prepare weekly summary from agents skills", { agent: "codex" });
  assert.deepEqual(noBoilerplate.agents.map(({ outcome, skills, descriptionsOmitted }) => ({ outcome, skills, descriptionsOmitted })), [
    { outcome: "none", skills: [], descriptionsOmitted: true },
  ]);

  // Removing draft leaves only changelog; without descriptions, --expect changelog fails.
  fs.rmSync(path.join(home, ".agents", "skills", "release-notes"), { recursive: true, force: true });
  const onlyChangelogDefault = run(home, ["test", "please draft the release notes", "--agent", "codex", "--expect", "changelog"]);
  assert.equal(onlyChangelogDefault.status, 2);
  assert.match(onlyChangelogDefault.stdout, /^Expected changelog: no; Codex matches no skill$/m);

  // Turning descriptions back on in ~/.codex/config.toml restores description matching.
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), "[features]\nomit_skill_descriptions = false\n");
  const descriptionsOn = run(home, ["test", "please draft the release notes", "--agent", "codex", "--expect", "changelog"]);
  assert.equal(descriptionsOn.status, 0, descriptionsOn.stderr);
  assert.match(descriptionsOn.stdout, /^Codex: changelog \(\d+% match on release\)$/m);
  assert.doesNotMatch(descriptionsOn.stdout, /names and locations only/);
  assert.match(descriptionsOn.stdout, /^Expected changelog: yes$/m);

  const onJson = JSON.parse(run(home, ["test", "please draft the release notes", "--agent", "codex", "--json"]).stdout) as TriggerReport;
  assert.equal(onJson.agents[0].descriptionsOmitted, undefined);
});

// README, Testing which skill an agent picks: the names each agent shows its model. Codex lists a profile's skill as
// pd-<profile>:<name>, and only $ with that whole name calls it.
test("a profile's skill is compared, called and expected in Codex under the name Codex lists, and in Claude Code under its own", (t) => {
  const home = scratch(t);
  for (const dir of [".claude", ".codex"]) fs.mkdirSync(path.join(home, dir));
  skill(home, "kit", "changelog", CHANGELOG);
  skill(home, "kit", "notes", "Keep notes");
  skill(home, ".codex", "code-review", CODE_REVIEW);
  const homes = defaultHomes(home);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  const pack = engine.add(path.join(home, "kit"), []).id;
  for (const name of ["Release", "Daily"]) {
    engine.createProfile(name);
    engine.addToProfile(name, pack);
  }
  engine.on("Release");
  const route = (request: string, options: { agent?: string; expect?: string } = { agent: "codex" }) => {
    const { agents, expected } = computeTriggerTest(homes, homes.packdeck, request, options);
    return { ...Object.fromEntries(agents.map(({ harness, skills, named }) => [harness, [...skills, ...(named ? ["(named)"] : [])]])), ...(expected ? { passed: expected.passed, reasons: expected.reasons } : {}) };
  };

  assert.deepEqual(route("write the changelog"), { codex: ["pd-release:changelog"] });
  assert.deepEqual(route("use $pd-release:changelog"), { codex: ["pd-release:changelog", "(named)"] });
  assert.deepEqual(route("use $changelog"), { codex: ["pd-release:changelog"] });
  assert.deepEqual(route("$notes then $changelog"), { codex: ["pd-release:changelog", "pd-release:notes"] });
  assert.deepEqual(route("cut the release"), { codex: ["pd-release:changelog", "pd-release:notes"] }, "the profile's name counts");
  assert.deepEqual(route("explain pd"), { codex: [] }, "what every profile's name starts with does not");
  assert.deepEqual(route("review the code"), { codex: ["code-review"] });

  for (const expect of ["changelog", "pd-release:changelog", "PD-Release:Changelog"]) {
    assert.deepEqual(route("write the changelog", { agent: "codex", expect }), { codex: ["pd-release:changelog"], passed: true, reasons: [] });
  }
  assert.deepEqual(route("write the changelog", { expect: "changelog" }), { claude: ["changelog"], codex: ["pd-release:changelog"], passed: true, reasons: [] });
  assert.deepEqual(route("write the changelog", { agent: "codex", expect: "notes" }), { codex: ["pd-release:changelog"], passed: false, reasons: ["Codex picks pd-release:changelog"] });
  assert.deepEqual(route("write the changelog", { agent: "claude", expect: "pd-release:changelog" }), { claude: ["changelog"], passed: false, reasons: ["no agent checked has a skill named pd-release:changelog"] });

  // Codex lists the skill once for each profile that is on. Either copy is the skill a bare name asks for.
  engine.on("Daily");
  const both = ["pd-daily:changelog", "pd-release:changelog"];
  assert.deepEqual(route("write the changelog", { agent: "codex", expect: "changelog" }), { codex: both, passed: true, reasons: [] });
  assert.deepEqual(route("write the changelog", { agent: "codex", expect: "pd-daily:changelog" }), { codex: both, passed: false, reasons: [`Codex cannot tell apart ${both.join(", ")}`] });
  assert.deepEqual(route("write the daily changelog", { agent: "codex", expect: "pd-daily:changelog" }), { codex: ["pd-daily:changelog"], passed: true, reasons: [] });
});

test("Codex skips the unreadable-YAML description warning while descriptions are omitted, and warns once enabled", (t) => {
  const home = scratch(t);
  fs.mkdirSync(path.join(home, ".codex"));
  skill(home, ".agents", "code-review", "Reviews code: bugs and regressions");

  const omitted = computeTriggerTest(defaultHomes(home), path.join(home, ".packdeck"), "find regressions", { agent: "codex" });
  assert.deepEqual(omitted.warnings, []);

  fs.writeFileSync(path.join(home, ".codex", "config.toml"), "[features]\nomit_skill_descriptions = false\n");
  const enabled = computeTriggerTest(defaultHomes(home), path.join(home, ".packdeck"), "find regressions", { agent: "codex" });
  assert.deepEqual(enabled.warnings, [
    "~/.agents/skills/code-review has no description that reads as YAML text, so code-review was compared by its name and location only",
  ]);
});

// PACK-1050: a failed settings read must not let a Codex expectation pass in CI.
test("trigger test --expect exits 2 and names a malformed Codex config.toml", (t) => {
  const home = scratch(t);
  fs.mkdirSync(path.join(home, ".codex"));
  skill(home, ".agents", "release-notes", RELEASE_NOTES);
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), "[features\nomit_skill_descriptions = false\n");
  const result = run(home, ["test", "draft the release notes", "--agent", "codex", "--expect", "release-notes"]);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /^Codex: .*\n  not compared, because it could not be read: config\.toml$/m);
  assert.match(result.stdout, /^Expected release-notes: no; Codex could not be checked, because config\.toml could not be read$/m);
  assert.match(result.stdout, /^warning: \S+config\.toml: Could not parse config\.toml:/m);
});

test("--expect exits 0 only when the skill is the route, and names what was found instead", (t) => {
  const home = scratch(t);
  skill(home, ".claude", "release-notes", RELEASE_NOTES);
  skill(home, ".claude", "code-review", CODE_REVIEW);
  const request = "draft the release notes";

  const right = run(home, ["test", request, "--expect", "release-notes"]);
  assert.equal(right.status, 0, right.stderr);
  assert.match(right.stdout, /^Expected release-notes: yes$/m);

  const wrong = run(home, ["test", request, "--expect", "code-review"]);
  assert.equal(wrong.status, 2);
  assert.match(wrong.stdout, /^Expected code-review: no; Claude Code picks release-notes$/m);

  const misspelled = run(home, ["test", request, "--expect", "release-note"]);
  assert.equal(misspelled.status, 2);
  assert.match(misspelled.stdout, /^Expected release-note: no; no agent checked has a skill named release-note$/m);
});

test("trigger test refuses arguments it does not know, naming the usage, and an agent that is not here", (t) => {
  const home = scratch(t);
  skill(home, ".claude", "release-notes", RELEASE_NOTES);
  for (const args of [[], ["test"], ["test", "draft", "notes"], ["test", "draft notes", "--expects", "release-notes"], ["tset", "draft notes"]]) {
    const refused = run(home, args);
    assert.equal(refused.status, 64, args.join(" "));
    assert.match(refused.stderr, /usage: packdeck trigger test "<request>" \[--expect <skill>\]/, args.join(" "));
  }
  for (const [args, reason, code] of [
    [["test", "draft notes", "--expect"], /--expect needs a skill name/, 64],
    [["test", "draft notes", "--expect", "a", "--expect", "b"], /--expect is given more than once/, 64],
    [["test", "draft notes", "--agent", "codex"], /codex is not set up here, or is paused; agents to test here: claude/, 64],
  ] as const) {
    const refused = run(home, [...args]);
    assert.equal(refused.status, code);
    assert.match(refused.stderr, reason);
  }
});

test("trigger test changes no file, and creates no Packdeck folder or compile cache", (t) => {
  const home = scratch(t);
  skill(home, ".claude", "release-notes", RELEASE_NOTES);
  const request = ["test", "draft the release notes", "--expect", "release-notes"];
  const before = digest(home);
  assert.equal(run(home, request).status, 0);
  assert.deepEqual(digest(home), before);
  // An existing Packdeck home is where the other commands keep a compile cache.
  fs.mkdirSync(path.join(home, ".packdeck"));
  const withFolder = digest(home);
  assert.equal(run(home, request).status, 0);
  assert.deepEqual(digest(home), withFolder);
});

test("a copy another folder's skill replaces is never the route", (t) => {
  const home = scratch(t);
  // Grok Build reads its own folder before the shared one, so the shared copy never loads there.
  skill(home, ".grok", "notes", "Summarise meetings into decisions and owners");
  skill(home, ".agents", "notes", RELEASE_NOTES);
  const report = computeTriggerTest(defaultHomes(home), path.join(home, ".packdeck"), "draft release notes from merged pull requests", { agent: "grok" });
  assert.deepEqual(report.agents.map(({ outcome, considered }) => ({ outcome, considered })), [{ outcome: "none", considered: 1 }]);
});

test("a skill Codex may not pick by itself is not its route, though typing its name still runs it", (t) => {
  const home = scratch(t);
  skill(home, ".agents", "release-notes", RELEASE_NOTES);
  fs.mkdirSync(path.join(home, ".codex"));
  fs.mkdirSync(path.join(home, ".agents", "skills", "release-notes", "agents"));
  fs.writeFileSync(path.join(home, ".agents", "skills", "release-notes", "agents", "openai.yaml"), "policy:\n  allow_implicit_invocation: false\n");
  const ask = (request: string) => computeTriggerTest(defaultHomes(home), path.join(home, ".packdeck"), request, { agent: "codex", expect: "release-notes" });
  assert.deepEqual(ask("draft the release notes").expected, { skill: "release-notes", passed: false, reasons: ["Codex may not pick release-notes by itself, only when you type $release-notes"] });
  const typed = ask("$release-notes for this week");
  assert.equal(typed.agents[0].named, true);
  assert.equal(typed.expected?.passed, true);
});

test("an unreadable SKILL.md, skill folder or agent's own folder is named, and --expect fails for the agent that reads it instead of passing on another", {
  skip: (process.platform === "win32" && "POSIX access bits to deny reads") || (process.getuid?.() === 0 && "root reads files whatever their permissions"),
}, (t) => {
  for (const [locked, unread, warning] of [
    ["release-notes/SKILL.md", "claude/release-notes", /^warning: \S+release-notes\/SKILL\.md: Could not read SKILL\.md: EACCES/m],
    ["release-notes", "the claude skill folder", /^warning: \S+skills\/release-notes: Could not open a folder in claude skills: EACCES/m],
    [".", "the claude skill folder", /^warning: \S+\.claude\/skills: Could not open a folder in claude skills: EACCES/m],
    ["..", "its own folder", /^warning: \S+\.claude: Could not open an agent's folder: EACCES/m],
  ] as const) {
    const home = scratch(t);
    fs.mkdirSync(path.join(home, ".codex"));
    skill(home, ".agents", "release-notes", RELEASE_NOTES);
    skill(home, ".claude", "release-notes", RELEASE_NOTES);
    const target = path.join(home, ".claude", "skills", locked);
    fs.chmodSync(target, 0);
    const result = run(home, ["test", "draft the release notes", "--expect", "release-notes"]);
    fs.chmodSync(target, 0o700);
    assert.equal(result.status, 2, `${locked}: ${result.stderr}`);
    assert.match(result.stdout, /^Codex: release-notes /m, locked);
    assert.match(result.stdout, new RegExp(`^Claude Code: .*\\n  not compared, because it could not be read: ${unread}$`, "m"), locked);
    assert.match(result.stdout, new RegExp(`^Expected release-notes: no; Claude Code could not be checked, because ${unread} could not be read$`, "m"), locked);
    assert.match(result.stdout, warning, locked);
  }
});

// A review found an emptied folder said to be unreadable, right above the warning that calls it empty. The Grok Build
// terminal reads Claude Code's skills too, so it says the same of them.
test("a folder found empty after Packdeck changed something in it is called empty by each agent that reads it, and --expect fails for them", (t) => {
  const { home, engine } = agentFolders(t);
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: false });
  emptied([path.join(home, ".claude")], () => {
    const { status, stdout, stderr } = run(home, ["test", "run the checks this deploy needs", "--expect", "deploy-checks"]);
    assert.equal(status, 2, stderr);
    assert.match(stdout, /^Codex: deploy-checks .*\n(?!  not compared)/m);
    assert.match(stdout, /^Claude Code: .*\n  not compared, because it is empty: its own folder$/m);
    assert.match(stdout, /^Grok Build terminal: .*\n  not compared, because it is empty: the claude skill folder$/m);
    assert.match(stdout, /^Expected deploy-checks: no; Claude Code could not be checked, because its own folder is empty; Grok Build terminal could not be checked, because the claude skill folder is empty; /m);
    assert.match(stdout, /^warning: \S+\.claude: Found an agent's folder empty, though Packdeck changed something in it before$/m);
    assert.doesNotMatch(stdout, /could not be read/);
  });
});

// Each row is one key from that agent's skill documentation, read 2026-12-22.
test("each agent's own key for a typed-only skill keeps it from being that agent's route", (t) => {
  for (const [agent, root, extra, route] of [
    ["claude", ".claude", "disable-model-invocation: true\n", []],
    ["kimi", ".claude", "disable-model-invocation: true\n", []],
    ["kimi", ".kimi", "disableModelInvocation: true\n", []],
    ["kimi", ".kimi", "type: flow\n", []],
    ["grok", ".grok", "user-invocable: false\n", []],
    ["grok", ".grok", "user-invocable: yes\n", []],
    ["grok", ".grok", "user-invocable: true\n", ["release-notes"]],
    ["claude", ".claude", "user-invocable: false\n", ["release-notes"]],
    ["pi", ".agents", "disable-model-invocation: true\n", []],
    ["copilot", ".agents", "disable-model-invocation: true\n", []],
    ["cursor", ".cursor", "disable-model-invocation: true\n", []],
    ["opencode", ".agents", "disable-model-invocation: true\n", []],
    ["opencode", ".agents", "metadata:\n  opencode/autoinvoke: false\n", []],
    ["opencode", ".agents", "disable-model-invocation: true\nmetadata:\n  opencode/autoinvoke: true\n", ["release-notes"]],
    ["antigravity", ".agents", "disable-model-invocation: true\n", ["release-notes"]],
  ] as const) {
    const home = scratch(t);
    for (const folder of [".pi/agent", ".copilot", ".config/opencode", ".gemini/config", ".kimi"]) fs.mkdirSync(path.join(home, folder), { recursive: true });
    skill(home, root, "release-notes", RELEASE_NOTES, extra);
    const [tested] = computeTriggerTest(defaultHomes(home), path.join(home, ".packdeck"), "draft the release notes", { agent }).agents;
    assert.deepEqual(tested.skills, route, `${agent}: ${extra}`);
  }
});

test("a request calls a skill only in the spelling its agent documents, and never one the agent refuses to run when typed", (t) => {
  const called = (agent: string, root: string, request: string, extra = ""): boolean => {
    const home = scratch(t);
    for (const folder of [".codex", ".grok", ".kimi", ".pi/agent", ".copilot", ".config/opencode", ".gemini/config"]) fs.mkdirSync(path.join(home, folder), { recursive: true });
    skill(home, root, "release-notes", RELEASE_NOTES, extra);
    return computeTriggerTest(defaultHomes(home), path.join(home, ".packdeck"), request, { agent }).agents[0].named;
  };
  for (const [agent, root, spelling] of [["claude", ".claude", "/"], ["grok", ".claude", "/"], ["antigravity", ".agents", "/"], ["cursor", ".cursor", "/"], ["copilot", ".agents", "/"], ["codex", ".agents", "$"], ["pi", ".agents", "/skill:"], ["kimi", ".claude", "/skill:"], ["opencode", ".agents", null]] as const) {
    for (const prefix of ["/", "$", "/skill:"]) assert.equal(called(agent, root, `${prefix}release-notes for May`), prefix === spelling, `${agent} ${prefix}`);
  }
  assert.equal(called("claude", ".claude", "/release-notes for May", "user-invocable: false\n"), false);
  assert.equal(called("antigravity", ".agents", "/release-notes for May", "disable-slash-command: true\n"), false);
  assert.equal(called("claude", ".claude", "/release-notes-draft"), false);
});

test("--expect does not say a skill runs when typed where the agent refuses a typed call", (t) => {
  const home = scratch(t);
  skill(home, ".grok", "release-notes", RELEASE_NOTES, "user-invocable: false\n");
  const report = computeTriggerTest(defaultHomes(home), path.join(home, ".packdeck"), "draft the release notes", { agent: "grok", expect: "release-notes" });
  assert.deepEqual(report.expected?.reasons, [`${agentName("grok")} may not pick release-notes by itself`]);
});

test("the extra trigger phrases each agent documents are compared, and another agent's are not", (t) => {
  const matches = (agent: string, key: string): boolean => {
    const home = scratch(t);
    for (const folder of [".codex", ".grok", ".kimi"]) fs.mkdirSync(path.join(home, folder));
    if (agent === "codex") fs.writeFileSync(path.join(home, ".codex", "config.toml"), "[features]\nomit_skill_descriptions = false\n");
    skill(home, agent === "codex" ? ".agents" : ".claude", "changelog", "Keep the project history tidy", `${key}: When someone asks to announce a new version\n`);
    return computeTriggerTest(defaultHomes(home), path.join(home, ".packdeck"), "announce the new version", { agent }).agents[0].outcome === "routed";
  };
  for (const [agent, keys] of [["claude", ["when_to_use"]], ["grok", ["when-to-use", "when_to_use"]], ["kimi", ["whenToUse", "when-to-use", "when_to_use"]], ["codex", []]] as const) {
    for (const key of ["when_to_use", "when-to-use", "whenToUse"]) assert.equal(matches(agent, key), (keys as readonly string[]).includes(key), `${agent} ${key}`);
  }
});

test("a skill whose description is not valid YAML is named as compared by its name only", (t) => {
  const home = scratch(t);
  skill(home, ".claude", "code-review", "Reviews code: bugs and regressions");
  const report = computeTriggerTest(defaultHomes(home), path.join(home, ".packdeck"), "find regressions");
  assert.deepEqual(report.warnings, ["claude/code-review has no description that reads as YAML text, so code-review was compared by its name only"]);
});

// Rule: a skill that is switched off, or kept for typing only, is never the route an agent takes by itself. Bounded
// check: every pair of these states for two skills in Claude Code, on real folders and settings. A name-only skill
// can still be picked, by its name: "release" and "notes" are in one name, and no word of the request in the other.
test("rule: only a skill Claude Code may pick by itself is its route, in every pair of these states", (t) => {
  const states = {
    on: { first: true, second: true, extra: "", override: undefined },
    explicitlyOn: { first: true, second: true, extra: "disable-model-invocation: false\n", override: "on" },
    nameOnly: { first: true, second: false, extra: "", override: "name-only" },
    typedOnly: { first: false, second: false, extra: "disable-model-invocation: true\n", override: undefined },
    hiddenBySetting: { first: false, second: false, extra: "", override: "user-invocable-only" },
    off: { first: false, second: false, extra: "", override: "off" },
  };
  for (const [best, bestState] of Object.entries(states)) {
    for (const [second, secondState] of Object.entries(states)) {
      const home = scratch(t);
      skill(home, ".claude", "release-notes", RELEASE_NOTES, bestState.extra);
      skill(home, ".claude", "changelog", CHANGELOG, secondState.extra);
      fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ skillOverrides: { "release-notes": bestState.override, changelog: secondState.override } }));
      const [agent] = computeTriggerTest(defaultHomes(home), path.join(home, ".packdeck"), "draft the release notes").agents;
      assert.deepEqual(agent.skills, bestState.first ? ["release-notes"] : secondState.second ? ["changelog"] : [], `release-notes ${best}, changelog ${second}`);
    }
  }
});

function* orders<T>(items: readonly T[]): Generator<T[]> {
  yield [];
  for (const [at, first] of items.entries()) for (const rest of orders(items.toSpliced(at, 1))) yield [first, ...rest];
}

// Rule: the route does not depend on the order the skills are given in. Bounded check: every set of up to 6 of these
// skills, in every order. The set holds two equal matches, a name kept twice and a typed-only skill.
test("rule: the route is the same in whatever order the skills come", () => {
  const pool: TriggerSkill[] = [
    { name: "release-notes", call: "/release-notes", description: RELEASE_NOTES, automatic: true },
    { name: "notes-release", call: "/notes-release", description: RELEASE_NOTES, automatic: true },
    { name: "code-review", call: "/code-review", description: CODE_REVIEW, automatic: true },
    { name: "Code-Review", call: "/Code-Review", description: "Review code for security bugs before a release", automatic: true },
    { name: "changelog", call: "/changelog", description: CHANGELOG, automatic: true },
    { name: "ship", call: "/ship", description: "Ship a release after code review and draft its notes", automatic: false },
  ];
  const seen = new Map<string, string>();
  let checked = 0;
  for (const order of orders(pool)) {
    const set = pool.filter((item) => order.includes(item)).map((item) => item.name).join();
    const result = JSON.stringify(["draft the release notes", "review code before the release", "use /ship then /changelog"].map((request) => routeRequest(request, order)));
    assert.equal(result, seen.get(set) ?? result, `${set} given as ${order.map((item) => item.name)}`);
    seen.set(set, result);
    checked++;
  }
  assert.equal(checked, 1957);
  const equal = routeRequest("draft the release notes", pool.slice(0, 3));
  assert.deepEqual({ outcome: equal.outcome, skills: equal.skills }, { outcome: "tied", skills: ["notes-release", "release-notes"] });
});

// Rule: --expect passes exactly when at least one agent loads the skill and every agent that loads it routes the
// request to it alone, with all its skills read. Bounded check: every mix of these states over one, two and three agents.
test("rule: --expect passes only when every agent that loads the skill routes to it alone", () => {
  const loads = { loaded: true, names: ["release-notes"], automatic: true, call: "/release-notes" };
  const twice = { loaded: true, names: ["pd-daily:release-notes", "pd-work:release-notes"], automatic: true, call: "$pd-daily:release-notes" };
  const states: { counts: "ignored" | "right" | "wrong"; unread?: string[]; route: ExpectationInput["route"]; has: ExpectationInput["has"] }[] = [
    { counts: "ignored", route: { outcome: "routed", skills: ["code-review"] }, has: null },
    { counts: "ignored", route: { outcome: "none", skills: [] }, has: { loaded: false, names: [], automatic: false, call: null, detail: "Switched off in Packdeck" } },
    { counts: "right", route: { outcome: "routed", skills: ["Release-Notes"] }, has: loads },
    { counts: "right", route: { outcome: "routed", skills: ["release-notes"] }, has: { ...loads, automatic: false } },
    { counts: "right", route: { outcome: "routed", skills: ["pd-work:release-notes"] }, has: twice },
    { counts: "right", route: { outcome: "tied", skills: ["pd-daily:release-notes", "pd-work:release-notes"] }, has: twice },
    { counts: "wrong", route: { outcome: "tied", skills: ["pd-daily:release-notes", "ship"] }, has: twice },
    { counts: "wrong", route: { outcome: "routed", skills: ["release-notes"] }, has: twice },
    { counts: "wrong", route: { outcome: "routed", skills: ["code-review"] }, has: loads },
    { counts: "wrong", route: { outcome: "tied", skills: ["release-notes", "ship"] }, has: loads },
    { counts: "wrong", route: { outcome: "none", skills: [] }, has: loads },
    { counts: "wrong", route: { outcome: "none", skills: [] }, has: { ...loads, automatic: false } },
    { counts: "wrong", route: { outcome: "none", skills: [] }, has: null, unread: ["the claude skill folder"] },
    { counts: "wrong", route: { outcome: "routed", skills: ["release-notes"] }, has: loads, unread: ["claude/ship"] },
  ];
  let checked = 0;
  const check = (agents: typeof states): void => {
    if (agents.length > 0) {
      const counts = agents.map((agent) => agent.counts);
      const verdict = judgeExpectation("release-notes", agents.map(({ route, has, unread = [] }, at) => ({ display: `Agent ${at + 1}`, route, has, unread })));
      assert.equal(verdict.passed, counts.includes("right") && !counts.includes("wrong"), JSON.stringify(agents));
      assert.ok(verdict.passed || verdict.reasons.length > 0, "a failed check says why");
      checked++;
    }
    if (agents.length < 3) for (const state of states) check([...agents, state]);
  };
  check([]);
  assert.equal(checked, 14 + 14 ** 2 + 14 ** 3);
});
