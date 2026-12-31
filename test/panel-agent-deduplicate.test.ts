import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { PARTS_RECORD } from "../src/plugin-parts.ts";
import { loadSettings, saveSettings } from "../src/store.ts";
import { agents } from "./agent-commands.ts";
import { closed, passesThrough } from "./agent-folders.ts";
import { readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { setup, waitForDom } from "./panel-setup.ts";
import { scratchFolder } from "./scratch-folder.ts";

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
    const file = path.join(dir, root, "agents", `${name}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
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
    "a personal copy beside one a former profile left in Antigravity": ["gemini:agent:agents/release"],
  };
  put("gemini", "release/agent", named);
  put("gemini/plugins/pd-former", "release/agent", named);
  fs.writeFileSync(path.join(dir, "gemini/plugins/pd-former/plugin.json"), JSON.stringify({ name: "pd-former", agents: ["./agents/release/agent.md"] }));
  fs.writeFileSync(path.join(dir, "gemini/plugins/pd-former", PARTS_RECORD), '{"parts":[]}');
  put("grok", "plan", "Plan in Grok Build");
  put("grok", "check", "Check in Grok Build");
  if (canLinkFiles(t, dir)) {
    const target = put("claude", "linked", "Read only");
    for (const root of ["claude", ".cursor"]) fs.symlinkSync(path.join(dir, "claude/agents/linked.md"), path.join(dir, root, "agents/alias.md"));
    Object.assign(cases, { "links to one file": [target, "claude:agent:agents/alias.md", "cursor:agent:agents/alias.md"] });
  }
  const fixable = new Set([cases["the Cursor copy of those twins"], cases["a Cursor file behind Grok Build's"], cases["a Grok Build and a Cursor file with the same words"]].flat());
  const warnings = () => new Map(requests["packdeck.snapshot"]().subagents.map(({ id, duplicateStatus: { status, detail } }) => [id, status === "unique" ? "" : `${status}: ${detail}`]));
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

// The README says one closed plugin folder stops the whole fix, and docs/agent-commands.md that one Codex copy Packdeck
// cannot verify does while agent commands are on. The setting then still waits to be written to Grok's config.
test("the Agent Inspector offers no Deduplicate while something refuses the whole fix", { skip: readsEverything || passesThrough }, (t) => {
  const root = scratchFolder(t, "pd-agent-refused-");
  const homes = defaultHomes(root);
  for (const folder of [homes.grok, homes.cursor!, homes.codex, homes.gemini]) fs.mkdirSync(path.join(folder, "agents"), { recursive: true });
  const open = (registerWithCli: boolean) => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli, runner: agents(homes, {}, []) });
  const engine = open(false);
  const pack = path.join(root, "guard");
  fs.mkdirSync(path.join(pack, "skills/review"), { recursive: true });
  fs.writeFileSync(path.join(pack, "skills/review/SKILL.md"), "---\nname: review\ndescription: Reviews a change\n---\n");
  engine.createProfile("Work");
  engine.addToProfile("Work", engine.add(pack).id);
  engine.on("Work");
  const generated = path.join(homes.packdeck, "generated/marketplace/plugins/pd-work");
  const antigravity = path.join(homes.gemini, "plugins/pd-work");
  const cache = path.join(homes.codex, "plugins/cache/packdeck/pd-work");
  for (const copy of [antigravity, path.join(cache, "0.0.0")]) fs.cpSync(generated, copy, { recursive: true });
  fs.writeFileSync(path.join(homes.grok, "agents/left.md"), "Compare notes");
  fs.writeFileSync(path.join(homes.cursor!, "agents/right.md"), "Compare notes");
  saveSettings(homes.packdeck, { ...loadSettings(homes.packdeck), grokDedupeMode: "disable-compat" });
  const config = path.join(homes.grok, "config.toml");
  const waiting = fs.readFileSync(config, "utf8");
  const offers = (commands = false) => {
    const pair = createPanelRequests(open(commands))["packdeck.snapshot"]().subagents;
    assert.deepEqual(pair.map(({ duplicateStatus }) => duplicateStatus.status), ["active-duplicate", "active-duplicate"]);
    assert.equal(pair[0].canDeduplicate, pair[1].canDeduplicate);
    return Boolean(pair[0].canDeduplicate);
  };
  for (const folder of [path.join(homes.grok, "plugins"), antigravity]) closed([folder], () => {
    assert.equal(offers(), false, folder);
    assert.throws(() => engine.dedupe({ fix: true }), /and changed nothing/, folder);
  });
  assert.equal(offers(true), false, "agent commands on beside an unverified Codex copy");
  assert.throws(() => open(true).dedupe({ fix: true }), /cannot verify it installed/);
  assert.equal(fs.readFileSync(config, "utf8"), waiting);
  closed([path.dirname(cache)], () => assert.equal(offers(), true, "a closed folder the fix leaves out"));
  assert.equal(offers(), true, "agent commands off");
  engine.dedupe({ fix: true });
  assert.notEqual(fs.readFileSync(config, "utf8"), waiting);
  assert.deepEqual(engine.agents().map(({ duplicateStatus }) => duplicateStatus.status), ["unique", "unique"]);
});
