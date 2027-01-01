// Intent: a report that the app's switch for one agent switched a subagent for every agent that reads the same file,
// without saying so. Wherever the window offers that switch it must first name each of those agents, change nothing until
// the person confirms, and ask again when another agent starts reading the file in between. A switch that reaches one agent,
// and the subagent's main switch, which stands for every agent, go at once.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { harnessSpec } from "../src/harness-registry.ts";
import { defaultHomes } from "../src/paths.ts";
import { passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { chooseFilter, chooseMenu, itemPanel, openItem, openPart, setup, waitForDom } from "./panel-setup.ts";
import { scratchFolder } from "./scratch-folder.ts";

const md = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\nList each problem.\n`;
const FILES = {
  ".claude/agents/planner.md": md("planner", "Splits a feature into small steps"),
  ".claude/agents/reviewer.md": md("reviewer", "Reviews a pull request before it is merged"),
  ".codex/agents/coder.md": md("coder", "Writes the change the plan asks for"),
  ".grok/config.toml": "",
};
const CLAUDE = harnessSpec("claude")!.display, CODEX = harnessSpec("codex")!.display, COPILOT = harnessSpec("copilot")!.display, GROK = harnessSpec("grok")!.display;

async function subagents(t: TestContext, more: Record<string, string> = {}) {
  const world = await setup(t, undefined, (dir) => {
    for (const [file, text] of Object.entries({ ...FILES, ...more })) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    return { homes: defaultHomes(dir) };
  });
  const { dir, doc, dom } = world;
  const at = (file: string) => path.join(dir, file);
  const press = (selector: string) => {
    const found = doc.querySelector<HTMLElement>(selector);
    assert.ok(found, `${selector} is drawn`);
    found.focus();
    found.click();
  };
  const idle = () => waitForDom(doc, "the window to finish", () => doc.querySelector("#app[aria-busy=false]"));
  const question = () => doc.querySelector('[role="dialog"][data-testid="shared-subagent-confirm-dialog"]');
  const said = async (title: string) => {
    await waitForDom(doc, title, () => question()?.querySelector('[data-slot="dialog-title"]')?.textContent === title);
    return question()!;
  };
  const named = (within: Element) => [...within.querySelectorAll("[data-shared-reader]")].map((item) => item.textContent!.trim());
  // Each subagent of a selection's question: its name, the file it comes from and the agents that read it.
  const listed = (asked: Element) => [...asked.querySelectorAll("code")].map((file) => [file.previousElementSibling!.textContent!, file.textContent!, named(file.parentElement!)]).sort();
  const confirm = () => question()!.querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-subagent"]')!;
  const answer = async (choice: "Cancel" | "Switch" | "Escape") => {
    if (choice === "Escape") (doc.activeElement ?? doc.body).dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    else if (choice === "Switch") confirm().click();
    else [...question()!.querySelectorAll("button")].find((item) => item.textContent === choice)!.click();
    await waitForDom(doc, `${choice} closes the question`, () => !question());
    await idle();
  };
  // Every subagent file, so a switch that moved another one shows too.
  const present = () => Object.fromEntries(Object.keys(FILES).filter((file) => file.endsWith(".md")).map((file) => [path.basename(file, ".md"), fs.existsSync(at(file))]));
  // One agent's switch stands under Agents in the subagent's panel, which stays open beside the list.
  const agentSwitches = async (id: string) => {
    await openItem(doc, doc.querySelector(`[data-focus-key="agent-inspect:${id}"]`));
    await openPart(doc, "agents");
  };
  const undo = async (what: string) => {
    const message = () => doc.querySelector('[data-testid="undo-message"]');
    assert.equal(message()?.textContent, `${what}Undo`);
    message()!.querySelector("button")!.click();
    await waitForDom(doc, "the undone switch", () => !message() && doc.querySelector("#app[aria-busy=false]"));
    assert.ok(!question(), "Undo asks nothing again");
  };
  const batch = async (choice: "Turn on" | "Turn off") => {
    const button = () => [...doc.querySelectorAll<HTMLButtonElement>(".batch-toolbar button")].find((item) => item.textContent === choice);
    await waitForDom(doc, `${choice} in the selection bar`, button);
    button()!.click();
  };
  press('#nav [data-focus-key="nav:skills"]');
  press('[data-focus-key="hub-tab:agents"]');
  await waitForDom(doc, "the subagents", () => doc.querySelector('[data-focus-key="agent-switch:claude:agent:agents/reviewer.md"]'));
  return { ...world, at, press, idle, question, said, named, listed, confirm, answer, agentSwitches, batch, undo, present };
}

const REVIEWER = "claude:agent:agents/reviewer.md", PLANNER = "claude:agent:agents/planner.md", CODER = "codex:agent:agents/coder.md";
const ALL_ON = { planner: true, reviewer: true, coder: true };

type World = Awaited<ReturnType<typeof subagents>>;
const forClaude = '[data-item-panel] [data-focus-key="agent-switch:claude"]';
const claudeCell = `[data-matrix-cell="${REVIEWER}::claude"] button`;
const PLACES: Record<string, { open: (world: World) => Promise<void>; control: string }> = {
  "the switch in the subagent's panel": { open: ({ agentSwitches }) => agentSwitches(REVIEWER), control: forClaude },
  "the cell in Who has what": { open: ({ doc }) => chooseMenu(doc, "View", "Who has what"), control: claudeCell },
};

for (const [place, { open, control }] of Object.entries(PLACES)) {
  test(`${place} for one agent names every agent that reads the subagent before it switches anything`, async (t) => {
    const world = await subagents(t);
    const { doc, at, press, idle, said, named, answer, present } = world;
    await open(world);
    await waitForDom(doc, control, () => doc.querySelector(control));
    const file = at(".claude/agents/reviewer.md");
    for (const [turn, on] of [["off", true], ["on", false]] as const) {
      for (const choice of ["Cancel", "Escape", "Switch"] as const) {
        press(control);
        const asked = await said(`Switch subagent ${turn} for all 2 agents?`);
        assert.equal(asked.querySelector('[data-testid="shared-subagent-name"]')!.textContent, "reviewer");
        assert.deepEqual(named(asked), [CLAUDE, GROK]);
        assert.equal(asked.querySelector("code")!.textContent, file, "the file it comes from is named");
        assert.deepEqual(present(), { ...ALL_ON, reviewer: on }, `${turn}: nothing moves before the answer`);
        await answer(choice);
        assert.ok(doc.querySelector(control), `${choice} closes only the question`);
        assert.deepEqual(present(), { ...ALL_ON, reviewer: choice === "Switch" ? !on : on }, choice);
      }
      await idle();
    }
    assert.equal(fs.readFileSync(file, "utf8"), FILES[".claude/agents/reviewer.md"]);
  });
}

test("a switch that reaches one agent goes at once and leaves the others' files alone, and so does the main switch for every agent", async (t) => {
  const { doc, at, press, idle, question, agentSwitches, present } = await subagents(t);
  const goes = async (control: string, then: () => boolean) => {
    press(control);
    await waitForDom(doc, `${control} to switch`, () => question() || (doc.querySelector("#app[aria-busy=false]") && then()));
    assert.ok(!question(), `${control} asks nothing`);
    await idle();
  };
  const grokOff = () => /^reviewer = false$/m.test(fs.readFileSync(at(".grok/config.toml"), "utf8"));
  await agentSwitches(REVIEWER);
  await goes(`[data-item-panel] [data-focus-key="agent-switch:grok"]`, grokOff);
  assert.deepEqual(present(), ALL_ON, `${GROK} keeps its own list`);
  await goes(`[data-item-panel] [data-focus-key="agent-switch:grok"]`, () => !grokOff());
  await agentSwitches(CODER);
  await goes(`[data-item-panel] [data-focus-key="agent-switch:codex"]`, () => !present().coder);
  assert.deepEqual(present(), { ...ALL_ON, coder: false }, `only ${CODEX} reads it`);
  await goes(`[data-item-panel] [data-focus-key="agent-switch:codex"]`, () => present().coder);
  await goes(`[data-focus-key="agent-switch:${REVIEWER}"]`, () => !present().reviewer);
  await openItem(doc, doc.querySelector(`[data-focus-key="agent-inspect:${REVIEWER}"]`));
  await goes('[data-item-panel] [role="switch"][aria-label="Switch agent reviewer"]', () => present().reviewer);
  assert.deepEqual(present(), ALL_ON);
});

test("a selection filtered to one agent names each shared subagent and its agents once, before it switches any of them", async (t) => {
  const { doc, at, press, said, listed, answer, batch, present } = await subagents(t);
  await chooseFilter(doc, "Filter by agent", "claude");
  await waitForDom(doc, "only its subagents", () => !doc.querySelector(`[data-focus-key="agent-switch:${CODER}"]`));
  for (const id of [REVIEWER, PLANNER]) press(`[data-focus-key="agent-select:${id}"]`);
  for (const choice of ["Cancel", "Switch"] as const) {
    await batch("Turn off");
    const asked = await said("Switch 2 shared subagents off for every reading agent?");
    assert.deepEqual(listed(asked), [["planner", at(".claude/agents/planner.md"), [CLAUDE, GROK]], ["reviewer", at(".claude/agents/reviewer.md"), [CLAUDE, GROK]]]);
    assert.deepEqual(present(), ALL_ON);
    await answer(choice);
  }
  assert.deepEqual(present(), { planner: false, reviewer: false, coder: true });
});

test("a selection says which file a shared subagent comes from when the one agent has another with that name", async (t) => {
  const mine = ".codex/agents/reviewer.md", team = ".agents/agents/reviewer.md";
  const { doc, at, press, idle, said, listed, answer, batch } = await subagents(t, { [mine]: md("reviewer", "Reviews a pull request before it is merged"), [team]: md("reviewer", "Reviews a pull request before it is merged") });
  await chooseFilter(doc, "Filter by agent", "codex");
  const ids = ["codex:agent:agents/reviewer.md", "agents:agent:agents/reviewer.md"];
  await waitForDom(doc, `${CODEX}'s subagents`, () => ids.every((id) => doc.querySelector(`[data-focus-key="agent-select:${id}"]`)));
  for (const id of ids) press(`[data-focus-key="agent-select:${id}"]`);
  await batch("Turn off");
  const asked = await said("Switch 1 shared subagent off for every reading agent?");
  assert.deepEqual(listed(asked).map(([name, file]) => [name, file]), [["reviewer", at(team)]]);
  assert.ok(asked.textContent!.includes(`The other 1 selected subagent will switch off for ${CODEX} only.`));
  assert.ok(fs.existsSync(at(mine)) && fs.existsSync(at(team)));
  await answer("Switch");
  await idle();
  assert.ok(!fs.existsSync(at(mine)) && !fs.existsSync(at(team)));
});

// Intent: a switch beside a folder Packdeck cannot open goes on for the rest, so the question must not promise to switch
// the subagent in that folder.
test("a selection's question counts only the subagents that will switch and names a closed folder that keeps one out", { skip: readsEverything || passesThrough }, async (t) => {
  const team = ".agents/agents/release-notes.md", shared = "agents:agent:agents/release-notes.md";
  const { doc, at, press, said, answer, batch, undo } = await subagents(t, { [team]: md("release-notes", "Drafts release notes from merged changes") });
  await chooseFilter(doc, "Filter by agent", "codex");
  for (const id of [CODER, shared]) {
    await waitForDom(doc, id, () => doc.querySelector(`[data-focus-key="agent-select:${id}"]`));
    press(`[data-focus-key="agent-select:${id}"]`);
  }
  const reopen = denyRead(at(".codex"));
  try {
    await batch("Turn off");
    const asked = await said("Switch 1 shared subagent off for every reading agent?");
    const text = asked.textContent!;
    assert.ok(text.includes(`You asked to switch 2 subagents off for ${CODEX} only. One of them is read`), text);
    assert.ok(text.includes(`1 selected subagent will not switch: Packdeck could not open ${at(".codex")} (EACCES).`), text);
    assert.doesNotMatch(text, /The other \d+ selected/);
    assert.ok(text.includes("Switch 1 subagent off"), text);
    await answer("Switch");
    assert.ok(!fs.existsSync(at(team)));
    // Undo covers what was switched, while the closed folder is still closed.
    await undo("Switched off 1 subagent");
  } finally {
    reopen();
  }
  assert.ok(fs.existsSync(at(team)));
  assert.equal(fs.readFileSync(at(".codex/agents/coder.md"), "utf8"), FILES[".codex/agents/coder.md"]);
});

// Intent: the Undo message covers subagent and batch switches (asked for with scoped Restore), and VISION.md, no
// surprises: it reverses the whole switch the person confirmed, and names no single agent for it.
test("Undo after a confirmed shared switch puts each subagent back for every agent that reads it", async (t) => {
  const { doc, press, said, answer, agentSwitches, batch, undo, present } = await subagents(t);
  await agentSwitches(REVIEWER);
  press(forClaude);
  await said("Switch subagent off for all 2 agents?");
  assert.equal(doc.querySelector('[data-testid="undo-message"]'), null, "nothing to undo before the answer");
  await answer("Switch");
  assert.deepEqual(present(), { ...ALL_ON, reviewer: false });
  await undo("Switched off reviewer");
  assert.deepEqual(present(), ALL_ON);

  await chooseFilter(doc, "Filter by agent", "claude");
  await waitForDom(doc, "only its subagents", () => !doc.querySelector(`[data-focus-key="agent-switch:${CODER}"]`));
  for (const id of [REVIEWER, PLANNER]) press(`[data-focus-key="agent-select:${id}"]`);
  await batch("Turn off");
  await said("Switch 2 shared subagents off for every reading agent?");
  await answer("Switch");
  await undo("Switched off 2 subagents");
  assert.deepEqual(present(), ALL_ON);
});

// Intent: as above, while a folder Packdeck cannot open belongs to an agent that reads the file: Grok Build also loads
// Claude Code's subagents.
test("a subagent switched while Grok Build's folder is closed still gets an Undo", { skip: readsEverything || passesThrough }, async (t) => {
  const { at, press, idle, batch, undo, present } = await subagents(t);
  const reopen = denyRead(at(".grok"));
  try {
    press(`[data-focus-key="agent-switch:${REVIEWER}"]`);
    await idle();
    assert.deepEqual(present(), { ...ALL_ON, reviewer: false });
    await undo("Switched off reviewer");
    assert.deepEqual(present(), ALL_ON);
    for (const id of [REVIEWER, PLANNER]) press(`[data-focus-key="agent-select:${id}"]`);
    await batch("Turn off");
    await idle();
    assert.deepEqual(present(), { planner: false, reviewer: false, coder: true });
    await undo("Switched off 2 subagents");
    assert.deepEqual(present(), ALL_ON);
  } finally {
    reopen();
  }
});

test("a selection with no agent filter is for every agent, so it goes at once", async (t) => {
  const { doc, press, idle, question, batch, present } = await subagents(t);
  for (const id of [REVIEWER, CODER]) press(`[data-focus-key="agent-select:${id}"]`);
  for (const [choice, on] of [["Turn off", false], ["Turn on", true]] as const) {
    await batch(choice);
    await waitForDom(doc, choice, () => question() || (doc.querySelector("#app[aria-busy=false]") && present().reviewer === on && present().coder === on));
    assert.ok(!question(), `${choice} asks nothing`);
    await idle();
    assert.deepEqual(present(), { planner: true, reviewer: on, coder: on });
  }
});

test("the question is shown over a skill opened while the switch was under way", async (t) => {
  const { doc, press, idle, said, answer, holdSnapshot, present } = await subagents(t, { ".claude/skills/deploy-check/SKILL.md": md("deploy-check", "Checks a release before it goes out") });
  await chooseMenu(doc, "View", "Who has what");
  const control = claudeCell, skill = '[data-matrix-row="installed:claude:deploy-check"] button';
  await waitForDom(doc, "the matrix", () => doc.querySelector(control));
  press('[data-matrix-kind="all"]');
  await waitForDom(doc, "its skills", () => doc.querySelector(skill));
  const inspector = () => itemPanel(doc)?.querySelector("h2")?.textContent === "deploy-check";
  for (const choice of ["Cancel", "Escape", "Switch"] as const) {
    const release = holdSnapshot();
    press(control);
    press(skill);
    await waitForDom(doc, "the skill's panel", inspector);
    assert.ok(doc.querySelector("#app[aria-busy=true]"), "the switch is still under way");
    release();
    await said("Switch subagent off for all 2 agents?");
    assert.deepEqual(present(), ALL_ON);
    await answer(choice);
    assert.ok(inspector(), `${choice} leaves the skill open`);
    assert.deepEqual(present(), { ...ALL_ON, reviewer: choice !== "Switch" }, choice);
    press('[data-item-panel] [aria-label="Close panel"]');
    await waitForDom(doc, "the panel to close", () => !inspector());
    await idle();
  }
});

test("the window's shortcuts wait until the question is answered", async (t) => {
  const { doc, dom, press, said, question, answer, agentSwitches } = await subagents(t);
  const taken = (key: string) => {
    const event = new dom.window.KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true });
    doc.body.dispatchEvent(event);
    return event.defaultPrevented;
  };
  await agentSwitches(REVIEWER);
  press(forClaude);
  await said("Switch subagent off for all 2 agents?");
  assert.deepEqual(["f", "j", "k"].filter(taken), []);
  assert.ok(question());
  await answer("Cancel");
  assert.deepEqual(["f", "j", "k"].filter(taken), ["f", "j", "k"], "search, Ask Packdeck and the command palette");
});

test("an agent that starts reading the subagent while the question is open is named before anything is switched", async (t) => {
  if (!canLinkFiles(t, scratchFolder(t, "packdeck-panel-subagent-link-"))) return;
  const { at, press, said, named, confirm, answer, agentSwitches, present } = await subagents(t);
  await agentSwitches(REVIEWER);
  press(forClaude);
  await said("Switch subagent off for all 2 agents?");
  fs.mkdirSync(at(".copilot/agents"), { recursive: true });
  fs.symlinkSync(at(".claude/agents/reviewer.md"), at(".copilot/agents/reviewer.md"), "file");
  confirm().click();
  const asked = await said("Switch subagent off for all 3 agents?");
  assert.deepEqual(named(asked), [CLAUDE, GROK, COPILOT]);
  assert.match(asked.textContent!, /agents reading this copy changed while this dialog was open/);
  assert.deepEqual(present(), ALL_ON);
  await answer("Switch");
  assert.deepEqual(present(), { ...ALL_ON, reviewer: false });
});
