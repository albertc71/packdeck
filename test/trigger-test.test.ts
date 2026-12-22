import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { computeTriggerTest, judgeExpectation, routeRequest, type ExpectationInput, type TriggerReport, type TriggerSkill } from "../src/trigger-test.ts";
import { defaultHomes } from "../src/paths.ts";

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
  assert.match(text.stdout, /^Codex: changelog \(\d+% match on release\)$/m);
  assert.match(text.stdout, /no model was asked/);

  const json = run(home, ["test", "reviewing my code changes", "--agent", "claude", "--json"]);
  const report = JSON.parse(json.stdout) as TriggerReport;
  assert.deepEqual(report.agents.map(({ harness, outcome, skills, considered }) => ({ harness, outcome, skills, considered })), [
    { harness: "claude", outcome: "routed", skills: ["code-review"], considered: 2 },
  ]);

  // Three of these words are in one skill and two in the other.
  const both = run(home, ["test", "review the code in the draft release notes", "--agent", "claude"]);
  assert.match(both.stdout, /^Claude Code: release-notes \(.*\)\n  next closest: code-review \d+%$/m);

  const unrelated = JSON.parse(run(home, ["test", "what is the weather in Paris", "--json"]).stdout) as TriggerReport;
  assert.deepEqual(unrelated.agents.map(({ outcome, skills }) => ({ outcome, skills })), [{ outcome: "none", skills: [] }, { outcome: "none", skills: [] }]);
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
    assert.equal(refused.status, 1, args.join(" "));
    assert.match(refused.stderr, /usage: packdeck trigger test "<request>" \[--expect <skill>\]/, args.join(" "));
  }
  for (const [args, reason] of [
    [["test", "draft notes", "--expect"], /--expect needs a skill name/],
    [["test", "draft notes", "--expect", "a", "--expect", "b"], /--expect is given more than once/],
    [["test", "draft notes", "--agent", "codex"], /codex is not set up here, or is paused; agents to test here: claude/],
  ] as const) {
    const refused = run(home, [...args]);
    assert.equal(refused.status, 1);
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
  assert.deepEqual(ask("draft the release notes").expected, { skill: "release-notes", passed: false, reasons: ["Codex runs release-notes only when you type its name"] });
  const typed = ask("$release-notes for this week");
  assert.equal(typed.agents[0].named, true);
  assert.equal(typed.expected?.passed, true);
});

test("a skill whose description is not valid YAML is named as compared by its name only", (t) => {
  const home = scratch(t);
  skill(home, ".claude", "code-review", "Reviews code: bugs and regressions");
  const report = computeTriggerTest(defaultHomes(home), path.join(home, ".packdeck"), "find regressions");
  assert.deepEqual(report.warnings, ["claude/code-review has no description that reads as YAML text, so code-review was compared by its name only"]);
});

// Rule: a skill that is switched off, or kept for typing only, is never the route an agent takes by itself. Bounded
// check: every pair of states two matching skills can be in for Claude Code, on real folders and settings.
test("rule: only a skill Claude Code may pick by itself is its route, in every pair of states", (t) => {
  const states = {
    on: { pickable: true, extra: "", override: undefined },
    explicitlyOn: { pickable: true, extra: "disable-model-invocation: false\n", override: "on" },
    typedOnly: { pickable: false, extra: "disable-model-invocation: true\n", override: undefined },
    hiddenBySetting: { pickable: false, extra: "", override: "user-invocable-only" },
    off: { pickable: false, extra: "", override: "off" },
  };
  for (const [best, bestState] of Object.entries(states)) {
    for (const [second, secondState] of Object.entries(states)) {
      const home = scratch(t);
      skill(home, ".claude", "release-notes", RELEASE_NOTES, bestState.extra);
      skill(home, ".claude", "changelog", CHANGELOG, secondState.extra);
      fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ skillOverrides: { "release-notes": bestState.override, changelog: secondState.override } }));
      const [agent] = computeTriggerTest(defaultHomes(home), path.join(home, ".packdeck"), "draft the release notes").agents;
      assert.deepEqual(agent.skills, bestState.pickable ? ["release-notes"] : secondState.pickable ? ["changelog"] : [], `release-notes ${best}, changelog ${second}`);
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
    { name: "release-notes", description: RELEASE_NOTES, automatic: true },
    { name: "notes-release", description: RELEASE_NOTES, automatic: true },
    { name: "code-review", description: CODE_REVIEW, automatic: true },
    { name: "Code-Review", description: "Review code for security bugs before a release", automatic: true },
    { name: "changelog", description: CHANGELOG, automatic: true },
    { name: "ship", description: "Ship a release after code review and draft its notes", automatic: false },
  ];
  const seen = new Map<string, string>();
  let checked = 0;
  for (const order of orders(pool)) {
    const set = pool.filter((item) => order.includes(item)).map((item) => item.name).join();
    const result = JSON.stringify(["draft the release notes", "review code before the release", "use /ship then $changelog"].map((request) => routeRequest(request, order)));
    assert.equal(result, seen.get(set) ?? result, `${set} given as ${order.map((item) => item.name)}`);
    seen.set(set, result);
    checked++;
  }
  assert.equal(checked, 1957);
  const equal = routeRequest("draft the release notes", pool.slice(0, 3));
  assert.deepEqual({ outcome: equal.outcome, skills: equal.skills }, { outcome: "tied", skills: ["notes-release", "release-notes"] });
});

// Rule: --expect passes exactly when at least one agent loads the skill and every agent that loads it routes the
// request to it alone. Bounded check: every mix of these states over one, two and three agents.
test("rule: --expect passes only when every agent that loads the skill routes to it alone", () => {
  const loads = { loaded: true, automatic: true };
  const states: { counts: "ignored" | "right" | "wrong"; route: ExpectationInput["route"]; has: ExpectationInput["has"] }[] = [
    { counts: "ignored", route: { outcome: "routed", skills: ["code-review"] }, has: null },
    { counts: "ignored", route: { outcome: "none", skills: [] }, has: { loaded: false, automatic: false, detail: "Switched off in Packdeck" } },
    { counts: "right", route: { outcome: "routed", skills: ["Release-Notes"] }, has: loads },
    { counts: "right", route: { outcome: "routed", skills: ["release-notes"] }, has: { loaded: true, automatic: false } },
    { counts: "wrong", route: { outcome: "routed", skills: ["code-review"] }, has: loads },
    { counts: "wrong", route: { outcome: "tied", skills: ["release-notes", "ship"] }, has: loads },
    { counts: "wrong", route: { outcome: "none", skills: [] }, has: loads },
    { counts: "wrong", route: { outcome: "none", skills: [] }, has: { loaded: true, automatic: false } },
  ];
  let checked = 0;
  const check = (agents: typeof states): void => {
    if (agents.length > 0) {
      const counts = agents.map((agent) => agent.counts);
      const verdict = judgeExpectation("release-notes", agents.map(({ route, has }, at) => ({ display: `Agent ${at + 1}`, route, has })));
      assert.equal(verdict.passed, counts.includes("right") && !counts.includes("wrong"), JSON.stringify(agents));
      assert.ok(verdict.passed || verdict.reasons.length > 0, "a failed check says why");
      checked++;
    }
    if (agents.length < 3) for (const state of states) check([...agents, state]);
  };
  check([]);
  assert.equal(checked, 8 + 64 + 512);
});
