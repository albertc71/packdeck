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
import { packDir } from "../src/paths.ts";
import { listPrompts } from "../src/prompts.ts";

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

function scratchEnv(dir: string): NodeJS.ProcessEnv {
  return { ...process.env, PACKDECK_HOME: path.join(dir, "library"), PACKDECK_CLAUDE_HOME: path.join(dir, "claude"), PACKDECK_CODEX_HOME: path.join(dir, "codex"), PACKDECK_GEMINI_HOME: path.join(dir, "gemini"), PACKDECK_GROK_HOME: path.join(dir, "grok"), PACKDECK_AGENTS_SKILLS: path.join(dir, "agents"), PACKDECK_GEMINI_SKILLS: path.join(dir, "gemini-skills"), PACKDECK_CURSOR_SKILLS: path.join(dir, "cursor"), PACKDECK_CURSOR_SYSTEM_SKILLS: path.join(dir, "cursor-system"), PACKDECK_PI_SKILLS: path.join(dir, "pi"), PACKDECK_REGISTER_CLI: "0" };
}

// Intent: the reported fault that a pack holding a hook and no skill could never be saved from Add pack, and the
// README's rule that a draft is validated before it is confirmed.
// Rule: Save is offered, and confirm saves, exactly when no blocker stands in a file Save would keep and the pack
// either holds no skill or had its ticked skills checked; and a draft that waits for that check always has a skill to
// tick, which is what the review draws Check choices beside.
// Bound: every set of the four plugin parts with none, one or two skills, all ticked, with a hidden character in no
// file, in any one part's or skill's text, or in a text no part names and Save leaves behind, confirmed as staged and,
// when there are skills, again after the check.
test("Save is offered and saves for a pack with no skill as staged, and for one with skills only once they are checked, on every set of parts", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-save-rule-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const engine = engineFromEnv(scratchEnv(dir)), library = path.join(dir, "library");
  // The checks look for hidden characters only in text an agent reads, so the hook and the tool server each name one.
  // ~ marks where a text holds the character, when it is the one that does.
  const parts: Record<string, string>[] = [
    { "hooks/hooks.json": JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: 'cat "${CLAUDE_PLUGIN_ROOT}/reminders/release.md"' }] }] } }), "reminders/release.md": "Tag the ~release first.\n" },
    { ".mcp.json": JSON.stringify({ mcpServers: { docs: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server.mjs", "${CLAUDE_PLUGIN_ROOT}/guides/docs.md"] } } }), "server.mjs": "process.stdin.resume();\n", "guides/docs.md": "Search the ~changelog.\n" },
    { "agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews a change before it is merged.\n---\n\nList each ~defect.\n" },
    { "commands/release-notes.md": "---\ndescription: Drafts release notes.\n---\n\nList what ~changed since the last tag.\n" },
  ];
  const skills = ["release-notes", "changelog"].map((name) => ({ [`skills/${name}/SKILL.md`]: skillText(name, "Group the ~log by type.\n") }));
  const leftBehind = "docs/history.md";
  let cases = 0;
  for (let mask = 0; mask < 1 << parts.length; mask++) {
    for (let held = 0; held <= skills.length; held++) {
      const kept: Record<string, string> = Object.assign({}, ...parts.filter((_, i) => mask & (1 << i)), ...skills.slice(0, held));
      const marked = Object.keys(kept).filter((file) => kept[file]!.includes("~"));
      for (const hidden of [null, leftBehind, ...marked]) {
        const where = JSON.stringify({ files: Object.keys(kept), hidden });
        const id = `pack-${cases}`, folder = path.join(dir, id);
        const manifest = JSON.stringify({ name: id, description: "Release helpers.", version: "0.1.0" });
        for (const [file, text] of Object.entries({ ".claude-plugin/plugin.json": manifest, [leftBehind]: "How the ~project began.\n", ...kept })) {
          fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
          fs.writeFileSync(path.join(folder, file), text.replace("~", file === hidden ? "\u200b" : ""));
        }
        const blocked = hidden !== null && hidden !== leftBehind;
        const draft = engine.stageFolder(folder);
        const ticked = draft.choices.map((choice) => choice.code);
        assert.equal(ticked.length, held, where);
        assert.ok(draft.selection !== null || held > 0, `a draft that waits for the check has a skill to tick: ${where}`);
        const saves = (when: string, checks: typeof draft.checks, selection: string[] | null, expected: boolean) => {
          assert.equal(saveAllowed("import", checks, selection, ticked), expected, `${when}, the review offers Save: ${where}`);
          let saved = true;
          try { engine.confirmDraft(draft.id); } catch (error) {
            assert.match(String((error as Error).message), /^(validate the draft first$|fix or drop the blockers first: hidden-character)/, where);
            saved = false;
          }
          assert.equal(saved, expected, `${when}, confirm saves: ${where}`);
          assert.equal(fs.existsSync(packDir(library, id)), expected, `${when}, the library holds it: ${where}`);
        };
        saves("as staged", draft.checks, draft.selection, held === 0 && !blocked);
        if (held > 0) {
          const checked = engine.validateDraft(draft.id, { selection: ticked }) as typeof draft;
          saves("after the check", checked.checks, checked.selection, !blocked);
        }
        fs.rmSync(packDir(library, id), { recursive: true, force: true });
        cases++;
      }
    }
  }
  // 16 sets of parts with each of 0 to 2 skills: with no hidden character, with one left behind, and with one in each
  // text Save keeps, which over all the sets is 96 texts of parts and 48 of skills.
  assert.equal(cases, 48 + 48 + 96 + 48);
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
  const engine = engineFromEnv(scratchEnv(dir));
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
  const prompts = listPrompts().map((prompt) => prompt.id);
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
  assert.equal(cases, prompts.length * 6 * 81 * 5);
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
