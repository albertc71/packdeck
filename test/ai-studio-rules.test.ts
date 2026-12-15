// Intent: the captain asked that skills and plugins be built, reviewed and applied with security ensured, and the
// approved AI Studio plan says Save stays disabled while a blocker stands and a follow-up reply replaces only the
// skill files its request showed. Each rule here is checked on every case up to a named bound.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { saveAllowed, type SaveKind } from "../desktop/src/panel/save-rule.ts";
import { sendMenu, sendRoutes } from "../desktop/src/panel/send-rule.ts";
import { sendableAgents } from "../src/ai-runner.ts";
import { engineFromEnv } from "../src/engine.ts";

// Rule: Save is offered only when a checks report exists, holds no blocker and, for an import or a mix, covers exactly
// the choices now ticked. Bound: every kind, every report state, every checked selection (or none) and every ticked
// set over three choice codes.
test("Save is offered only on a blocker-free report that covers the ticked choices, on every case over three choices", () => {
  const codes = ["S1", "S2", "S3"];
  const subsets: string[][] = [];
  for (let mask = 0; mask < 1 << codes.length; mask++) subsets.push(codes.filter((_, i) => mask & (1 << i)));
  // Each set also in reverse order, since the order things were ticked in is not part of what is saved.
  const orders = subsets.flatMap((set) => (set.length > 1 ? [set, [...set].reverse()] : [set]));
  let cases = 0;
  for (const kind of ["build", "import", "mix"] as SaveKind[]) {
    for (const report of [null, { blocked: true }, { blocked: false }]) {
      for (const checked of [null, ...orders]) {
        for (const chosen of orders) {
          const sameChoices = checked !== null && new Set(checked).size === new Set(chosen).size && checked.every((code) => chosen.includes(code));
          const expected = report !== null && !report.blocked && (kind === "build" || sameChoices);
          assert.equal(saveAllowed(kind, report, checked, chosen), expected, JSON.stringify({ kind, report, checked, chosen }));
          cases++;
        }
      }
    }
  }
  assert.equal(cases, 3 * 3 * 13 * 12);
});

function skillText(name: string, body: string) {
  return `---\nname: ${name}\ndescription: Writes release notes. Use when preparing a release.\n---\n\n# ${name}\n\n${body}`;
}

// Rule: a revise reply is accepted for a file only when that file lies in a skill folder whose files the revise
// request showed, and never for a file the request left out. Bound: each of eleven paths covering every part kind a
// plugin holds (manifest, command, hook, agent, MCP config, top-level file, the shown skill's own files, a new file
// in it, and a second skill folder), each written alone beside the shown SKILL.md.
test("a revise reply writes a file only inside a skill folder the request showed, on every path of a plugin", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-revise-rule-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const env = { ...process.env, PACKDECK_HOME: path.join(dir, "library"), PACKDECK_CLAUDE_HOME: path.join(dir, "claude"), PACKDECK_CODEX_HOME: path.join(dir, "codex"), PACKDECK_GEMINI_HOME: path.join(dir, "gemini"), PACKDECK_GROK_HOME: path.join(dir, "grok"), PACKDECK_AGENTS_SKILLS: path.join(dir, "agents"), PACKDECK_GEMINI_SKILLS: path.join(dir, "gemini-skills"), PACKDECK_CURSOR_SKILLS: path.join(dir, "cursor"), PACKDECK_CURSOR_SYSTEM_SKILLS: path.join(dir, "cursor-system"), PACKDECK_PI_SKILLS: path.join(dir, "pi"), PACKDECK_REGISTER_CLI: "0" };
  const engine = engineFromEnv(env);
  const plugin = { name: "release-tools", description: "Release helpers.", files: [
    { path: ".claude-plugin/plugin.json", text: JSON.stringify({ name: "release-tools", description: "Release helpers.", version: "0.1.0" }) },
    { path: "commands/notes.md", text: "Write release notes for the current branch.\n" },
    { path: "README.md", text: "# Release tools\n" },
    { path: "skills/release-notes/SKILL.md", text: skillText("release-notes", "Group the log by type.\n") },
    { path: "skills/release-notes/reference/format.md", text: "# Format\n" },
    { path: "skills/changelog/SKILL.md", text: skillText("changelog", "Keep a changelog.\n") },
  ] };
  // Each path and whether the rule accepts it: the request shows both skill folders, so only files inside them are.
  const candidates: [string, boolean][] = [
    [".claude-plugin/plugin.json", false], ["commands/notes.md", false], ["commands/new.md", false], ["hooks/hooks.json", false],
    ["agents/helper.md", false], [".mcp.json", false], ["README.md", false],
    ["skills/release-notes/reference/format.md", true], ["skills/release-notes/reference/new.md", true],
    ["skills/changelog/SKILL.md", true], ["skills/changelog/notes.md", true],
  ];
  for (const [candidate, expected] of candidates) {
    const draft = engine.stageBuild("Release tools", [], "plugin") as { id: string };
    engine.validateDraft(draft.id, JSON.stringify(plugin));
    const request = engine.draftRequest(draft.id, "Mention the tag", { revise: true }) as { shared: { path: string }[] };
    assert.deepEqual(request.shared.map((file) => file.path).sort(), ["skills/changelog/SKILL.md", "skills/release-notes/SKILL.md", "skills/release-notes/reference/format.md"]);
    const text = candidate.endsWith("SKILL.md") ? skillText("changelog", "Name the tag.\n") : candidate.endsWith(".json") ? "{}\n" : "Name the tag first.\n";
    const reply = { fix: true, name: "release-tools", description: "Release helpers.", files: [
      { path: "skills/release-notes/SKILL.md", text: skillText("release-notes", "Name the tag first.\n") },
      { path: candidate, text },
    ] };
    let accepted = true;
    try { engine.validateDraft(draft.id, JSON.stringify(reply)); } catch (error) {
      assert.match(String((error as Error).message), /a fix reply writes only skill files, and files\[1\] is not one/, candidate);
      accepted = false;
    }
    assert.equal(accepted, expected, candidate);
    engine.cancelDraft(draft.id);
  }
});

// Rule, from part 4 of the approved AI routes plan: a request's Send offers an agent only when that agent's route is
// ready; a request kept from before Send existed offers no Send; Antigravity is offered only for
// a build, plugin build or fix request of a build draft and a mix request of a mix draft, so never for a review or a
// revise; and
// the split button names the route the last Send took when it is offered, else the first ready one. Its menu lists
// every route with its state, and only the offered ones can be picked. Bound: every
// built-in prompt, every draft kind, every state of each of the four routes and every last route (or none).
test("Send offers only ready routes, and Antigravity only for builds, fixes and mixes, and its menu lists every route state, on every case", () => {
  const prompts = ["build-skill", "build-plugin", "fix-findings", "revise", "security-review", "compatibility-review", "mix", "send", "converse", "organize", "change-plan"];
  const agents = [["codex", "Codex", "codex"], ["grok", "Grok Build", "grok"], ["claude", "Claude Code", "claude-code"], ["antigravity", "Antigravity", "antigravity"]] as const;
  const states = ["ready", "off", "not set up"];
  const antigravityTakes = ["build-skill build", "build-plugin build", "fix-findings build", "mix mix"];
  let cases = 0;
  for (const prompt of prompts) {
    for (const draft of ["build", "import", "mix", "converse", "organize", "change-plan"]) {
      const sendable = sendableAgents({ prompt, draft });
      for (let mask = 0; mask < states.length ** agents.length; mask++) {
        const routes = agents.map(([agent, label, route], i) => ({ agent, label, route, state: states[Math.floor(mask / states.length ** i) % states.length], model: null }));
        const allowed = (agent: string) => agent !== "antigravity" || antigravityTakes.includes(`${prompt} ${draft}`);
        const ready = routes.filter((r) => r.state === "ready" && allowed(r.agent));
        for (const last of [undefined, ...agents.map(([, , route]) => route)]) {
          const offered = sendRoutes({ ask: {}, sendable }, routes, last ? [last] : []);
          const where = JSON.stringify({ prompt, draft, states: routes.map((r) => r.state), last });
          assert.deepEqual(offered.map((r) => r.agent).sort(), ready.map((r) => r.agent).sort(), where);
          const named = ready.find((r) => r.route === last) ?? ready[0];
          assert.equal(offered[0]?.agent, named?.agent, where);
          assert.deepEqual(sendRoutes({ sendable }, routes, last ? [last] : []), [], `a request with no ask has no Send: ${where}`);
          const menu = sendMenu({ ask: {}, sendable }, routes, last ? [last] : []);
          if (!ready.length) assert.deepEqual(menu, [], `no ready route, no menu: ${where}`);
          else {
            assert.deepEqual(menu.map((r) => r.agent).sort(), agents.map(([agent]) => agent).sort(), `the menu lists every route: ${where}`);
            for (const r of menu) assert.equal(r.status, !allowed(r.agent) ? "not offered" : r.state === "ready" ? "ready" : "off", where);
            assert.deepEqual(menu.filter((r) => r.status === "ready").map((r) => r.agent), offered.map((r) => r.agent), where);
          }
          cases++;
        }
      }
    }
  }
  assert.equal(cases, 11 * 6 * 81 * 5);
});

test("the split Send falls back to the next remembered route when newer routes are unavailable or ineligible", () => {
  const routes = [
    { agent: "codex", label: "Codex", route: "codex", state: "ready", model: null },
    { agent: "grok", label: "Grok Build", route: "grok", state: "off", model: null },
    { agent: "claude", label: "Claude Code", route: "claude-code", state: "ready", model: null },
    { agent: "antigravity", label: "Antigravity", route: "antigravity", state: "ready", model: null },
  ];
  const history = ["antigravity", "grok", "claude-code", "codex"];
  for (const kind of ["converse", "organize"]) {
    const message = { ask: {}, sendable: sendableAgents({ prompt: kind, draft: kind }) };
    assert.equal(sendRoutes(message, routes, history)[0]?.route, "claude-code");
    assert.equal(sendMenu(message, routes, history).find((row) => row.last)?.route, "claude-code");
  }
});
