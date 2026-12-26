import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadSettings, saveSettings } from "../src/store.ts";
import { canLinkFiles } from "./link-swap.ts";
import { setup, waitForDom } from "./panel-setup.ts";

// The README promises that Deduplicate leaves a person's own files in place. Each offer is checked against the warning
// left after a real regeneration.
test("bounded check: the Agent Inspector offers Deduplicate only for a warning that regeneration changes", async (t) => {
  const { dir, doc, button, nav, requests, until } = await setup(t, undefined, (scratch) => {
    fs.renameSync(path.join(scratch, "grok"), path.join(scratch, "grok-elsewhere"));
    fs.symlinkSync(path.join(scratch, "grok-elsewhere"), path.join(scratch, "grok"), "junction");
    return {};
  });
  const home = path.join(dir, "packdeck");
  const config = path.join(dir, "grok/config.toml");
  const put = (root: string, name: string, body: string) => {
    const folder = path.join(dir, root, "agents");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `${name}.md`), body);
    return `${root.replace(".", "")}:agent:agents/${name}.md`;
  };
  const named = "---\nname: review\n---\n";
  const cases = {
    "two Claude Code files with one name": [put("claude", "review", named), put("claude", "second", named)],
    "a Claude Code file behind Grok Build's": [put("claude", "plan", "Plan in Claude Code")],
    "Claude Code twins with a Cursor copy the warning does not name": [put("claude", "alpha", "Write notes"), put("claude", "beta", "Write notes")],
    "the Cursor copy of those twins": [put(".cursor", "gamma", "Write notes")],
    "a Cursor file behind Grok Build's": [put(".cursor", "check", "Check in Cursor")],
    "a Grok Build and a Cursor file with the same words": [put("grok", "left", "Compare notes"), put(".cursor", "right", "Compare notes")],
  };
  put("grok", "plan", "Plan in Grok Build");
  put("grok", "check", "Check in Grok Build");
  if (canLinkFiles(t, dir)) {
    const target = put("claude", "linked", "Read only");
    for (const root of ["claude", ".cursor"]) fs.symlinkSync(path.join(dir, "claude/agents/linked.md"), path.join(dir, root, "agents/alias.md"));
    Object.assign(cases, { "links to one file": [target, "claude:agent:agents/alias.md", "cursor:agent:agents/alias.md"] });
  }
  const fixable = new Set([cases["the Cursor copy of those twins"], cases["a Cursor file behind Grok Build's"], cases["a Grok Build and a Cursor file with the same words"]].flat());
  const warnings = () => new Map(requests["packdeck.agents.list"]({}).map(({ id, duplicateStatus: { status, detail } }) => [id, status === "unique" ? "" : `${status}: ${detail}`]));
  const inspect = async (id: string, detail: string) => {
    doc.querySelector<HTMLButtonElement>(`[data-focus-key="agent-inspect:${id}"]`)!.click();
    const overview = () => doc.querySelector('[data-testid="agent-overview"]');
    await waitForDom(doc, `the warning for ${id}`, () => overview()?.textContent?.includes(detail));
    const offered = [...overview()!.querySelectorAll("button")].some((item) => item.textContent?.trim() === "Deduplicate");
    button("Close inspector").click();
    await waitForDom(doc, "the Inspector closes", () => !overview());
    return offered;
  };
  nav("skills");
  const stages: Array<[string, () => void]> = [
    ["compatibility stays on", () => {}],
    ["a dotted key Packdeck leaves alone", () => {
      saveSettings(home, { ...loadSettings(home), grokDedupeMode: "disable-compat" });
      fs.writeFileSync(config, "compat.cursor.agents = true\n");
    }],
    ["not yet written", () => fs.writeFileSync(config, "[compat.cursor]\nagents = true\n")],
    ["edited by hand since", () => fs.writeFileSync(config, fs.readFileSync(config, "utf8").replace(/(\[compat\.cursor\][^[]*agents = )false/, "$1true"))],
    ["deleted since, in a Grok home reached through a link", () => fs.rmSync(config)],
  ];
  for (const [stage, arrange] of stages) {
    arrange();
    button("Refresh").click();
    await until("the refreshed subagents", () => doc.querySelector('#app[aria-busy="false"] [data-focus-key="hub-tab:agents"]'));
    doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:agents"]')!.click();
    const before = warnings();
    const offers = new Map<string, boolean>();
    for (const id of Object.values(cases).flat()) {
      assert.ok(before.get(id), `${stage}: ${id} has a warning`);
      offers.set(id, await inspect(id, before.get(id)!.replace(/^[^:]+: /, "")));
    }
    requests["packdeck.dedupe"]({ fix: true });
    const after = warnings();
    for (const [where, ids] of Object.entries(cases)) {
      for (const id of ids) {
        const changed = before.get(id) !== after.get(id);
        assert.equal(changed, stage === "not yet written" && fixable.has(id), `${stage}: regeneration and the warning on ${where}, ${id}`);
        assert.equal(offers.get(id), changed, `${stage}: ${where}, ${id}`);
      }
    }
  }
});
