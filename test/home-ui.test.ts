import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { createSnapshotHolder } from "../src/snapshot-parts.ts";
import type { Homes } from "../src/types.ts";
import { installStandIns } from "./agent-env.ts";
import { passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { chooseFilter, chooseMenu, confirmButton, confirmProfileImpact, confirmRestore, fixtures, itemPanel, openItem, openPart, openProfile, panelWindow, profileSwitch, reloadSteps, restoreButton, setup, tick, waitForDom, type Answer } from "./panel-setup.ts";
import { restoreAgentRunner, writeRestoreToolkitPack, writeSkillFolder } from "./restore-leftovers-fixture.ts";

const DESKTOP = agentName("cursor");

// The approved plan for a calmer app gives the intent of every test here: its new Home, its two-press first minute, and
// its list of where each feature goes.

installStandIns("echo");

function tree(dir: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
    const file = path.join(entry.parentPath, entry.name);
    return [path.relative(dir, file), fs.readFileSync(file, "base64")];
  }));
}

function writeSkill(root: string, name: string) {
  fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: Helps with ${name.replaceAll("-", " ")}.\n---\n\nRead the staged changes first.\n`);
}

// Someone's computer with six agents, whose skills sit in three of their folders. Profiles reach the first four agents.
async function withSkills(t: TestContext, answer?: Answer) {
  const found: { agents: string } = { agents: "" };
  const panel = await setup(t, answer, (dir) => {
    const homes = { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") };
    for (const home of [homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi!, homes.cursor!]) fs.mkdirSync(home, { recursive: true });
    writeSkill(path.join(homes.claude, "skills"), "commit-message");
    writeSkill(path.join(homes.claude, "skills"), "release-notes");
    writeSkill(path.join(homes.codex, "skills"), "api-review");
    fs.mkdirSync(path.join(homes.claude, "agents"));
    fs.writeFileSync(path.join(homes.claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews a change.\n---\n\nRead the staged changes first.\n");
    found.agents = path.join(dir, "home");
    return { homes };
  });
  for (const pack of ["matt", "pstack"]) panel.requests["packdeck.pack.remove"]({ pack });
  await panel.refresh();
  await waitForDom(panel.doc, "the first screen with its skills", () => panel.doc.querySelector('#app[aria-busy=false] [data-testid="first-open"] table'));
  return { ...panel, agents: found.agents };
}

const dots = (doc: Document) => Object.fromEntries([...doc.querySelectorAll('table[aria-label="Which agent has which skill"] tbody tr')].map((row) =>
  [row.querySelector("th")!.textContent, [...row.querySelectorAll('[role="img"][aria-label]')].map((node) => node.getAttribute("aria-label"))]));

test("two presses share installed skills with every agent a profile reaches, and nothing is written before Turn on", async (t) => {
  const { doc, button, requests, agents, dir } = await withSkills(t);
  assert.match(doc.querySelector("#content h1")!.textContent!, /3 skills/);
  // Claude Code, Codex, Antigravity and the Grok Build terminal, which reads Claude Code's folder beside its own.
  assert.deepEqual(dots(doc), {
    "api-review": ["does not have it", "has it", "does not have it", "does not have it"],
    "commit-message": ["has it", "does not have it", "does not have it", "has it"],
    "release-notes": ["has it", "does not have it", "does not have it", "has it"],
  });
  assert.ok(doc.querySelector("#content")!.textContent!.includes(`${DESKTOP} gets your profiles through Claude Code. Profiles do not reach Pi. It keeps what it has.`));

  const before = tree(agents), library = tree(path.join(dir, "packdeck"));
  button("Save my current setup").click();
  await waitForDom(doc, "the read-only preview", () => doc.querySelector<HTMLButtonElement>('[data-focus-key="first-turn-on"]:not([disabled])'));
  assert.match(doc.querySelector("#content")!.textContent!, /Nothing is written until you turn it on\./);
  assert.deepEqual(dots(doc)["api-review"], ["will get it", "has it", "will get it", "will get it"]);
  assert.deepEqual(tree(agents), before, "the preview writes no agent file");
  assert.deepEqual(tree(path.join(dir, "packdeck")), library, "the preview writes nothing in Packdeck's own folder");
  assert.deepEqual(requests["packdeck.snapshot"]().profiles, []);

  button("Turn on").click();
  await waitForDom(doc, "the last screen", () => doc.querySelector('#app[aria-busy=false] [data-testid="first-done"]'));
  assert.equal(doc.querySelector("#content h1")!.textContent, "All 3 skills now work in all 4 agents");
  assert.deepEqual(new Set(Object.values(dots(doc)).flat()), new Set(["has it"]));
  assert.deepEqual(requests["packdeck.snapshot"]().profiles.map((profile) => [profile.name, profile.on, profile.members.length]), [["Current setup", true, 4]]);
});

test("after the first switch the gain comes first, then the agents to reload, then what was skipped in a fold", async (t) => {
  const { doc, button } = await withSkills(t);
  button("Save my current setup").click();
  await waitForDom(doc, "the read-only preview", () => doc.querySelector<HTMLButtonElement>('[data-focus-key="first-turn-on"]:not([disabled])'));
  button("Turn on").click();
  await waitForDom(doc, "the last screen", () => doc.querySelector('#app[aria-busy=false] [data-testid="first-done"]'));
  const screen = doc.querySelector('[data-testid="first-done"]')!;
  const text = screen.textContent!;
  const order = ["now work in all 4 agents", "/reload-plugins", "What stayed as it was"].map((words) => text.indexOf(words));
  assert.ok(order.every((at) => at >= 0), `each part is on the screen: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  const fold = [...screen.querySelectorAll("details")].find((node) => node.querySelector("summary")!.textContent === "What stayed as it was")!;
  assert.equal(fold.open, false);
  assert.match(fold.textContent!, /Pi/);
  assert.ok(!doc.querySelector('[data-need="reload"]'), "the steps on this screen are not listed a second time");

  button("Done").click();
  await waitForDom(doc, "Home", () => doc.querySelector('[data-focus-key="profile:Current setup"]'));
  assert.equal(doc.querySelector("#content h1")!.textContent, "1 profile on");
});

test("with no skills found the first screen leads with Add a link or folder and Create a profile", async (t) => {
  const { doc, requests, refresh } = await setup(t);
  for (const pack of ["matt", "pstack"]) requests["packdeck.pack.remove"]({ pack });
  await refresh();
  await waitForDom(doc, "the empty first screen", () => doc.querySelector("#content h1")?.textContent === "No skills found yet");
  assert.deepEqual([...doc.querySelectorAll('[data-testid="first-open"] button')].map((node) => node.textContent), ["Add a link or folder", "Create a profile", "Other ways to start"]);
});

// The review of this first minute asked for the tests below: what it says when no agent can be reached, when its second
// write is refused, and how often it checks a name.
test("with only an agent no profile can reach, the first screen promises no sharing", async (t) => {
  const { doc, requests, refresh } = await setup(t, undefined, (dir) => {
    const homes = { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") };
    fs.mkdirSync(homes.pi!, { recursive: true });
    writeSkill(path.join(homes.pi!, "skills"), "commit-message");
    return { homes };
  });
  for (const pack of ["matt", "pstack"]) requests["packdeck.pack.remove"]({ pack });
  await refresh();
  await waitForDom(doc, "the first screen", () => doc.querySelector('#app[aria-busy=false] [data-testid="first-open"] h1')?.textContent === "You already have 1 skill");
  assert.match(doc.querySelector("#content")!.textContent!, /no agent that a profile can reach yet/);
  assert.match(doc.querySelector("#content")!.textContent!, /Profiles do not reach Pi\./);
  assert.deepEqual([...doc.querySelectorAll('[data-testid="first-open"] button')].map((node) => node.textContent), ["Add a link or folder", "Create a profile", "Other ways to start"]);
});

test("the last screen claims no agent when none can be reached any more", async (t) => {
  let gone = false;
  // An answer may carry only what changed, so the whole library is put together before its agents are taken out of reach.
  const held = createSnapshotHolder<any>();
  const { doc, button } = await withSkills(t, (name, result) => {
    if (name !== "packdeck.snapshot") return result;
    const whole = "stamp" in result ? held.take(result)! : result;
    return gone ? { ...whole, agents: whole.agents.map((agent: object) => ({ ...agent, profile: "none" })) } : result;
  });
  button("Save my current setup").click();
  await waitForDom(doc, "the read-only preview", () => doc.querySelector<HTMLButtonElement>('[data-focus-key="first-turn-on"]:not([disabled])'));
  gone = true;
  button("Turn on").click();
  await waitForDom(doc, "the last screen", () => doc.querySelector('#app[aria-busy=false] [data-testid="first-done"]'));
  assert.equal(doc.querySelector("#content h1")!.textContent, "Current setup is on");
  assert.doesNotMatch(doc.querySelector('[data-testid="first-done"]')!.textContent!, /now work|are shared|pick them up/);
});

test("a refused second write is named beside the reload steps of the first, and the profile stays on", async (t) => {
  const { doc, button, requests } = await withSkills(t, (name, result) => {
    if (name === "packdeck.profile.addMany") throw new Error("the profiles file is locked");
    return result;
  });
  button("Save my current setup").click();
  await waitForDom(doc, "the read-only preview", () => doc.querySelector<HTMLButtonElement>('[data-focus-key="first-turn-on"]:not([disabled])'));
  assert.match(doc.querySelector("#content")!.textContent!, /Also saved: subagent reviewer\./);
  button("Turn on").click();
  await waitForDom(doc, "the last screen", () => doc.querySelector('#app[aria-busy=false] [data-testid="first-done"]'));
  assert.equal(requests["packdeck.snapshot"]().profiles[0].on, true);
  assert.match(doc.querySelector('[data-testid="first-done"]')!.textContent!, /\/reload-plugins/);
  assert.match(doc.querySelector("#messages .notice")!.textContent!, /Current setup is on, but subagent reviewer did not join it: the profiles file is locked/);
});

// The Grok Build terminal reads ~/.claude/skills and ~/.cursor/skills unless its own settings say not to.
test("the grid leaves the Grok Build terminal out of a folder its settings stop it reading", async (t) => {
  const { doc } = await setup(t, undefined, (dir) => {
    const homes = { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") };
    for (const home of [homes.claude, homes.grok, homes.cursor!]) fs.mkdirSync(home, { recursive: true });
    writeSkill(path.join(homes.claude, "skills"), "commit-message");
    writeSkill(path.join(homes.grok, "skills"), "log-triage");
    writeSkill(path.join(homes.cursor!, "skills"), "cursor-tips");
    fs.writeFileSync(path.join(homes.grok, "config.toml"), "[compat.claude]\nskills = false\n\n[compat.cursor]\nskills = false\n");
    return { homes };
  });
  await waitForDom(doc, "the first screen", () => doc.querySelector('#app[aria-busy=false] [data-testid="first-open"] table'));
  assert.deepEqual(dots(doc), {
    "commit-message": ["has it", "does not have it"],
    "cursor-tips": ["does not have it", "does not have it"],
    "log-triage": ["does not have it", "has it"],
  });
});

test("two refusals on the first check are each said once, on the screen itself", async (t) => {
  const { doc, button, type, requests } = await withSkills(t);
  const refused = "the set is refused and nothing changed: settings.json was not written";
  requests["packdeck.plugins.apply"] = () => { throw new Error(refused); };
  const reasons = () => [...doc.querySelectorAll('[data-testid="first-check"] [role="alert"]')].map((node) => node.textContent);
  button("Save my current setup").click();
  await waitForDom(doc, "the read-only preview", () => doc.querySelector<HTMLButtonElement>('[data-focus-key="first-turn-on"]:not([disabled])'));
  button("Turn on").click();
  await waitForDom(doc, "the refused press", () => doc.querySelector("#app[aria-busy=false]") && reasons().length === 1);
  type(doc.querySelector<HTMLInputElement>('[aria-label="Profile name"]')!, "My setup ".repeat(12));
  await waitForDom(doc, "the refused name", () => reasons().length === 2);
  assert.match(reasons()[0]!, /is not a profile name/);
  assert.equal(reasons()[1], refused);
  assert.ok(!doc.querySelector("#messages .error"), "nothing above the screen says it again");
});

test("quick typing in the name asks for one check", async (t) => {
  const asked: string[] = [];
  const { doc, button, type } = await withSkills(t, (name, result, input) => {
    if (name === "packdeck.plugins.check") asked.push(input.set.operations[0].id);
    return result;
  });
  button("Save my current setup").click();
  const ready = () => doc.querySelector<HTMLButtonElement>('[data-focus-key="first-turn-on"]:not([disabled])');
  await waitForDom(doc, "the read-only preview", ready);
  asked.length = 0;
  const name = doc.querySelector<HTMLInputElement>('input[aria-label="Profile name"]')!;
  for (const value of ["W", "Wo", "Wor", "Work"]) {
    type(name, value);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(!ready(), "Turn on waits for the check of the new name");
  await waitForDom(doc, "the check of the new name", ready);
  assert.deepEqual(asked, ["profile:Work"]);
});

// Holds the panel's six-second timer, so the test fires it instead of waiting for it.
function holdUndoTimer(window: Window & typeof globalThis) {
  const real = window.setTimeout.bind(window);
  const waiting: Array<() => void> = [];
  window.setTimeout = ((run: () => void, ms?: number) => (ms! > 5000 && ms! <= 6000 ? waiting.push(run) : real(run, ms))) as typeof window.setTimeout;
  return Object.assign(() => { for (const run of waiting.splice(0)) run(); }, { waiting });
}

test("a switch shows Undo for 6 seconds, and Undo is the opposite switch", async (t) => {
  const { doc, dom, requests, until, refresh } = await setup(t);
  const sixSeconds = holdUndoTimer(dom.window as unknown as Window & typeof globalThis);
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "matt", skill: "tdd" });
  await refresh();
  await waitForDom(doc, "Home", () => doc.querySelector('#app[aria-busy=false] [data-focus-key="profile-switch:Daily"]'));
  const on = () => requests["packdeck.snapshot"]().profiles[0].on;
  const message = () => doc.querySelector('[data-testid="undo-message"]');
  profileSwitch(doc, "Daily").click();
  await confirmProfileImpact(doc, until);
  await waitForDom(doc, "Undo", message);
  assert.equal(message()!.textContent, "Daily is onUndo");

  // Confirmed before and unchanged, so neither the switch nor its Undo asks again.
  doc.querySelector<HTMLButtonElement>('[data-focus-key="undo"]')!.click();
  await waitForDom(doc, "the undone switch", () => message()?.textContent === "Daily is offUndo" && doc.querySelector("#app[aria-busy=false]"));
  assert.equal(on(), false);

  sixSeconds();
  await waitForDom(doc, "the message leaves", () => !message());
});

async function skillCard(t: TestContext, key: string, root = "claude") {
  const panel = await setup(t, undefined, (dir) => {
    const homes = { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") };
    for (const home of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(home, { recursive: true });
    writeSkill(homes.skillRoots.find((item) => item.id === root)!.path, "commit-message");
    return { homes };
  });
  const sixSeconds = holdUndoTimer(panel.dom.window as unknown as Window & typeof globalThis);
  await panel.refresh();
  await panel.nav("installed");
  const card = () => panel.doc.querySelector(`#app[aria-busy=false] [data-skill-key="${key}"]`)!;
  await waitForDom(panel.doc, "the skill's card", card);
  return { ...panel, sixSeconds, card };
}

test("Undo in a library skill's open panel puts it back, and its 6 seconds run on when the panel closes", async (t) => {
  const { doc, button, requests, sixSeconds, card } = await skillCard(t, "matt:skills/tdd");
  const off = () => requests["packdeck.snapshot"]().switches.some((item) => item.packId === "matt" && item.name === "tdd" && !item.enabled);
  card().querySelector<HTMLButtonElement>('[data-focus-key^="skill-inspect:"]')!.click();
  const drawer = () => doc.querySelector("[data-item-panel]");
  const message = () => doc.querySelector("#app[aria-busy=false]") && doc.querySelector('[data-testid="undo-message"]')?.textContent;
  await waitForDom(doc, "the skill's panel", () => doc.querySelector("#app[aria-busy=false]") && drawer()?.querySelector('button[role="switch"]'));
  assert.equal(off(), false);
  drawer()!.querySelector<HTMLButtonElement>('button[role="switch"]')!.click();
  await waitForDom(doc, "Undo beside the open panel", () => drawer() && message() === "tdd is offUndo");
  assert.equal(off(), true);
  doc.querySelector<HTMLButtonElement>('[data-focus-key="undo"]')!.click();
  await waitForDom(doc, "the undone switch", () => message() === "tdd is onUndo");
  assert.equal(off(), false);

  const running = sixSeconds.waiting.length;
  button("Close panel").click();
  await waitForDom(doc, "the panel closes", () => !drawer());
  assert.equal(message(), "tdd is onUndo");
  assert.equal(sixSeconds.waiting.length, running, "closing the panel starts no new 6 seconds");
  sixSeconds();
  await waitForDom(doc, "the message leaves", () => !doc.querySelector('[data-testid="undo-message"]'));
});

test("Undo of an installed skill's switch puts it back", async (t) => {
  const { doc, requests, sixSeconds, card } = await skillCard(t, "installed:claude:commit-message");
  const status = () => requests["packdeck.snapshot"]().installed.find((item) => item.name === "commit-message")!.states.map((state) => state.status);
  const message = () => doc.querySelector("#app[aria-busy=false]") && doc.querySelector('[data-testid="undo-message"]')?.textContent;
  // Claude Code and the Grok Build terminal both read Claude Code's folder.
  assert.deepEqual(status(), ["on", "on"]);
  card().querySelector<HTMLButtonElement>('button[role="switch"]')!.click();
  await waitForDom(doc, "Undo", () => message() === "commit-message is offUndo");
  assert.deepEqual(status(), ["off-packdeck", "off-packdeck"]);
  doc.querySelector<HTMLButtonElement>('[data-focus-key="undo"]')!.click();
  await waitForDom(doc, "the undone switch", () => message() === "commit-message is onUndo");
  assert.deepEqual(status(), ["on", "on"]);
  sixSeconds();
  await waitForDom(doc, "the message leaves", () => !doc.querySelector('[data-testid="undo-message"]'));
});

async function underHeading(doc: Document) {
  doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:profiles"]')!.click();
  await waitForDom(doc, "Home", () => doc.querySelector('ul[aria-label="Profiles"]'));
  return doc.querySelector("#content h1 + p")!.textContent;
}

// The bug behind these two: the message called a skill off while agents still had it, from a second folder or because,
// as README.md says, a profile that is on gives its copy in the step that switches the person's own one off.
test("switching off one of two copies of a skill says which agents still have the other", async (t) => {
  const { dir, doc, requests, refresh, card } = await skillCard(t, "installed:claude:commit-message");
  writeSkill(path.join(dir, "home", ".codex", "skills"), "commit-message");
  await refresh();
  await waitForDom(doc, "both copies", () => doc.querySelector('#app[aria-busy=false] [data-skill-key="installed:codex:commit-message"]'));
  card().querySelector<HTMLButtonElement>('button[role="switch"]')!.click();
  await waitForDom(doc, "Undo", () => doc.querySelector('#app[aria-busy=false] [data-testid="undo-message"]'));
  assert.deepEqual(requests["packdeck.snapshot"]().skillsLoaded.codex, ["commit-message"]);
  assert.equal(doc.querySelector('[data-testid="undo-message"]')!.textContent, "commit-message is off here, but Codex still has itUndo");
});

// The Grok Build terminal's own setting goes by the skill's name and Antigravity's by its folder's name, so each holds off the
// profile's copy too, and only for the agent whose setting the switch changed.
for (const [root, keeps, said] of [
  ["claude", ["claude", "codex", "antigravity"], "Claude Code, Codex and Antigravity keep it"],
  ["gemini", ["claude", "codex", "grok"], `Claude Code, Codex and ${agentName("grok")} keep it`],
] as const) test(`switching off your own copy in the ${root} folder names the profile that still gives the skill and the agents that keep it`, async (t) => {
  const { doc, requests, refresh, card } = await skillCard(t, `installed:${root}:commit-message`, root);
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: `installed:${root}`, skill: "commit-message" });
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  await refresh();
  await waitForDom(doc, "the card", () => card()?.querySelector('button[role="switch"]:not([disabled])'));
  card().querySelector<HTMLButtonElement>('button[role="switch"]')!.click();
  const message = () => doc.querySelector("#app[aria-busy=false]") && doc.querySelector('[data-testid="undo-message"]')?.textContent;
  await waitForDom(doc, "Undo", message);
  const { installed, skillsLoaded } = requests["packdeck.snapshot"]();
  assert.deepEqual(new Set(installed.find((item) => item.name === "commit-message")!.states.map((state) => state.status)), new Set(["off-packdeck"]));
  assert.deepEqual((["claude", "codex", "antigravity", "grok"] as const).filter((agent) => skillsLoaded[agent]?.includes("commit-message")), keeps);
  assert.equal(message(), `Your own copy of commit-message is off. Daily still gives it, so ${said}.Undo`);

  await openProfile(doc, "Daily");
  const marks = () => doc.querySelector('[aria-label="In Daily"] li [role="img"]')!;
  await waitForDom(doc, "the agents beside the skill", marks);
  assert.equal(marks().getAttribute("aria-label"), said.replace(" keep it", "").replace(" and ", ", "));
  assert.doesNotMatch(marks().className, /opacity-35|grayscale/, "marks of agents that have the skill are not dimmed");
  assert.equal(await underHeading(doc), "1 skill ready in your agents", "Home counts the skill the profile still gives");
});

// Intent: a library skill switched off leaves every agent, also while a profile that is on holds it, as the person asked.
// Antigravity goes by the folder the library has the skill in, and the profile's copy sits in one named after the skill.
for (const { folder, name } of [{ folder: "plan-first", name: "plan-first" }, { folder: "planning", name: "plan-ahead" }])
  test(`switching off the library skill ${name}, kept in the folder ${folder}, takes it from every agent a profile gives it to`, async (t) => {
    const { dir, doc, requests, refresh } = await skillCard(t, "installed:claude:commit-message");
    const pack = path.join(dir, "team-skills");
    fs.mkdirSync(path.join(pack, folder), { recursive: true });
    fs.writeFileSync(path.join(pack, folder, "SKILL.md"), `---\nname: ${name}\ndescription: Writes a short plan first.\n---\n\nWrite the plan before any code.\n`);
    const added = requests["packdeck.add"]({ source: pack, folders: [] }) as { id: string };
    requests["packdeck.profile.create"]({ name: "Daily" });
    requests["packdeck.profile.add"]({ name: "Daily", pack: added.id, skill: name });
    requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });
    await refresh();
    await openProfile(doc, "Daily");
    const marks = () => doc.querySelector('#app[aria-busy=false] [aria-label="In Daily"] li [role="img"]')?.getAttribute("aria-label");
    const everyAgent = `Claude Code, Codex, Antigravity, ${agentName("grok")}`;
    await waitForDom(doc, "every agent beside the skill", () => marks() === everyAgent);
    const message = () => doc.querySelector("#app[aria-busy=false]") && doc.querySelector('[data-testid="undo-message"]')?.textContent;
    doc.querySelector<HTMLButtonElement>('[aria-label="In Daily"] li button[role="switch"]')!.click();
    await waitForDom(doc, "Undo", message);
    assert.equal(message(), `${name} is offUndo`);
    assert.equal(marks(), "No agent yet", "the marks on the profile's page");
    doc.querySelector<HTMLButtonElement>('[data-focus-key="undo"]')!.click();
    await waitForDom(doc, "the undone switch", () => message() === `${name} is onUndo`);
    assert.equal(marks(), everyAgent, "Undo gives it back");
    doc.querySelector<HTMLButtonElement>('[aria-label="In Daily"] li button[role="switch"]')!.click();
    await waitForDom(doc, "the skill off again", () => message() === `${name} is offUndo`);
    assert.equal(await underHeading(doc), "No skills ready in your agents");
  });

// Intent: the window says plainly which agents keep a skill, as the person asked. A Packdeck whose library switches did not
// reach profiles left this skill in Daily's plugin, and it stays there until the next switch writes the plugin again.
test("a library skill an earlier version left in a profile's plugin counts for the agents that load it until the next switch", async (t) => {
  const { dir, requests } = await skillCard(t, "installed:claude:commit-message");
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "matt" });
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  const plugins = path.join(dir, "packdeck", "generated", "marketplace", "plugins");
  fs.cpSync(path.join(plugins, "pd-daily"), path.join(dir, "earlier"), { recursive: true });
  const loaded = () => { const { skillsLoaded } = requests["packdeck.snapshot"](); return (["claude", "codex", "antigravity", "grok"] as const).filter((agent) => skillsLoaded[agent]?.includes("tdd")); };
  assert.deepEqual(loaded(), ["claude", "codex", "antigravity", "grok"]);
  requests["packdeck.skill.switch"]({ pack: "matt", name: "tdd", enabled: false });
  assert.deepEqual(loaded(), []);
  fs.rmSync(path.join(plugins, "pd-daily"), { recursive: true });
  fs.cpSync(path.join(dir, "earlier"), path.join(plugins, "pd-daily"), { recursive: true });
  assert.deepEqual(loaded(), ["claude", "codex"]);
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  assert.deepEqual(loaded(), []);
});

// Intent: where an agent keeps the skill, the switch says plainly which one and why, as the person asked.
test("a library skill switched off names the agent whose own installed plugin still gives it", async (t) => {
  const { dir, doc, nav, requests, refresh } = await skillCard(t, "installed:claude:commit-message");
  const pack = path.join(dir, "handbook"), claude = path.join(dir, "home", ".claude"), installed = path.join(claude, "plugins", "cache", "acme", "handbook", "1.0.0");
  for (const root of [pack, installed]) {
    writeSkill(path.join(root, "skills"), "plan-first");
    fs.mkdirSync(path.join(root, ".claude-plugin"));
    fs.writeFileSync(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "handbook", version: "1.0.0", skills: "./skills/" }));
  }
  fs.writeFileSync(path.join(claude, "settings.json"), JSON.stringify({ enabledPlugins: { "handbook@acme": true } }));
  fs.writeFileSync(path.join(claude, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "handbook@acme": [{ scope: "user", installPath: installed, version: "1.0.0" }] } }));
  const added = requests["packdeck.add"]({ source: pack, folders: [] }) as { id: string };
  writeSkill(path.join(dir, "checklists"), "plan-first");
  const other = requests["packdeck.add"]({ source: path.join(dir, "checklists"), folders: [] }) as { id: string };
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: added.id });
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  await refresh();
  await nav("installed");
  const card = () => doc.querySelector(`#app[aria-busy=false] [data-skill-key="${added.id}:skills/plan-first"]`)!;
  await waitForDom(doc, "the library skill's card", card);
  assert.doesNotMatch(card().textContent!, /kept on/);
  card().querySelector<HTMLButtonElement>('button[role="switch"]')!.click();
  const message = () => doc.querySelector("#app[aria-busy=false]") && doc.querySelector('[data-testid="undo-message"]')?.textContent;
  await waitForDom(doc, "Undo", message);
  assert.equal(message(), "plan-first is off here, but Claude Code still has itUndo");
  assert.match(card().textContent!, /Claude kept on/);
  // Claude Code goes by skill name, so the switch also names the other pack's copy, which Claude Code has as much.
  assert.match(doc.querySelector(`[data-skill-key="${other.id}:plan-first"]`)!.textContent!, /Claude kept on/);
  const why = "Kept on: Claude's own plugin handbook@acme gives plan-first, and Packdeck switches an installed plugin only as a whole";
  // The bug: the Library's filters and Who has what went by the row's switch, so for Claude Code neither listed the skill as on.
  for (const [agent, on] of [["claude", true], ["codex", false]] as const) {
    await chooseFilter(doc, "Filter by agent", agent);
    await chooseMenu(doc, "View", "Only what is on");
    assert.equal(Boolean(card()), on, `Only what is on, for ${agent}`);
    await chooseMenu(doc, "View", "Only what is on");
    await chooseFilter(doc, "Filter by status", "on");
    assert.equal(Boolean(card()), on, `Status On, for ${agent}`);
    await chooseFilter(doc, "Filter by status", "off");
    assert.equal(Boolean(card()), !on, `Status Off, for ${agent}`);
    await chooseFilter(doc, "Filter by status", "all");
  }
  await chooseFilter(doc, "Filter by agent", "all");
  await chooseMenu(doc, "View", "Only what is on");
  assert.ok(card(), "Only what is on, for every agent together");
  await chooseMenu(doc, "View", "Only what is on");
  await chooseMenu(doc, "View", "Who has what");
  const cell = (agent: string) => doc.querySelector(`[data-matrix-cell="${added.id}:skills/plan-first::${agent}"]`);
  await waitForDom(doc, "the skill in Who has what", () => cell("claude"));
  await chooseFilter(doc, "Filter by state", "on");
  assert.equal(cell("claude")?.textContent, "On");
  assert.ok(cell("claude")!.querySelector("[aria-label]")!.getAttribute("aria-label")!.includes(why), "Claude Code's cell says why it keeps it");
  assert.equal(cell("codex")!.textContent, "Off");
  await chooseMenu(doc, "View", "List");
  await waitForDom(doc, "the list again", card);
  const panel = await openItem(doc, card());
  assert.ok(panel.textContent!.includes(`Still on in Claude${why}.`), "the panel opens with who still has it, and why");
  await openPart(doc, "agents");
  const claudeLine = () => itemPanel(doc)?.querySelector('[data-agent-line="claude"]')?.textContent;
  assert.ok(claudeLine()!.includes(why), "Claude Code's line says why it keeps it");
  const status = () => itemPanel(doc)?.querySelector('[data-testid="switch-reason"]')?.textContent;
  assert.equal(status(), "Packdeck switched it off, but Claude still has plan-first");
  requests["packdeck.skill.switchMany"]({ items: [{ packId: added.id, name: "plan-first", enabled: true, harness: "grok" }] });
  await refresh();
  await waitForDom(doc, "the Grok Build terminal with the skill again", () => doc.querySelector("#app[aria-busy=false]") && status() !== "Packdeck switched it off, but Claude still has plan-first");
  assert.equal(status(), "Off for Codex, Antigravity, but Claude still has plan-first. Profiles decide for other agents.");
  // Turned off, the profile switches the installed plugin off with it.
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: false });
  await refresh();
  await waitForDom(doc, "no agent keeping it", () => doc.querySelector("#app[aria-busy=false]") && claudeLine() && !claudeLine()!.includes("Kept on"));
  assert.doesNotMatch(card().textContent!, /kept on/);
});

// The bug behind this one: Home called a profile empty when its only skill was switched off.
test("Home tells a profile whose skill no agent has apart from an empty one", async (t) => {
  const { dir, doc, requests, refresh } = await setup(t, undefined, (dir) => {
    const homes = { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") };
    fs.mkdirSync(homes.gemini, { recursive: true });
    return { homes };
  });
  const pack = path.join(dir, "team-skills");
  writeSkill(pack, "plan-first");
  const added = requests["packdeck.add"]({ source: pack, folders: [] }) as { id: string };
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  await refresh();
  await waitForDom(doc, "Daily on", () => doc.querySelector('#app[aria-busy=false] .deck[data-on]'));
  assert.equal(await underHeading(doc), "No skills in it yet");
  requests["packdeck.profile.add"]({ name: "Daily", pack: added.id, skill: "plan-first" });
  requests["packdeck.skill.switch"]({ pack: added.id, name: "plan-first", enabled: false });
  await refresh();
  await waitForDom(doc, "the skill in Daily", () => doc.querySelector("#app[aria-busy=false] .deck")?.textContent?.includes("1 skill"));
  assert.equal(await underHeading(doc), "No skills ready in your agents");
});

// The bug behind this one: with an agent's folder empty, as a drive that drops out leaves it, Home still counted the agent as
// having the profile's skills. It leaves out one whose folder it cannot open too, and the sidebar names both kinds.
test("Home leaves out an agent whose folder was emptied after a switch, the sidebar says why, and both count it again once the files are back", async (t) => {
  const { dir, doc, requests, refresh } = await setup(t, undefined, (dir) => {
    const homes = { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") };
    for (const home of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(home, { recursive: true });
    return { homes };
  });
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "matt", skill: "tdd" });
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  const sidebar = () => doc.querySelector('[role="complementary"] button[aria-label*="agents ready"]');
  // The sidebar mentions agents only while one is left out.
  const allReady = "no agents row";
  const reads = (label: string) => waitForDom(doc, label, () => doc.querySelector('#app[aria-busy=false] .deck[data-on]') && (sidebar()?.getAttribute("aria-label") ?? allReady) === label);
  refresh();
  await reads(allReady);
  assert.equal(await underHeading(doc), "1 skill ready in all 4 agents");

  const grok = path.join(dir, "home", ".grok");
  fs.renameSync(grok, `${grok}.away`);
  fs.mkdirSync(grok);
  refresh();
  await reads("3 agents ready, 1 folder empty: Grok Build terminal");
  assert.equal(await underHeading(doc), "1 skill ready in all 3 agents");
  assert.equal(sidebar()!.textContent, "1 folder empty");

  if (!readsEverything && !passesThrough) {
    const reopen = denyRead(path.join(dir, "home", ".codex"));
    try {
      refresh();
      await reads("2 agents ready, 1 can't open: Codex, 1 folder empty: Grok Build terminal");
      assert.deepEqual([...sidebar()!.querySelectorAll('[data-slot="sidebar-menu-name"]')].map((name) => name.textContent), ["1 can't open", "1 folder empty"]);
      assert.equal(await underHeading(doc), "1 skill ready in all 2 agents");
    } finally {
      reopen();
    }
  }

  fs.rmdirSync(grok);
  fs.renameSync(`${grok}.away`, grok);
  refresh();
  await reads(allReady);
  assert.equal(await underHeading(doc), "1 skill ready in all 4 agents");

  // Antigravity's folder is inside Gemini CLI's, so one empty folder can leave out both.
  const gemini = path.join(dir, "home", ".gemini");
  fs.renameSync(gemini, `${gemini}.away`);
  fs.mkdirSync(gemini);
  refresh();
  await reads("3 agents ready, 1 folder empty: Antigravity and Gemini CLI");
  assert.equal(sidebar()!.textContent, "1 folder empty");
});

test("Undo of Use only this profile turns the others back on together", async (t) => {
  const { doc, requests, until, refresh } = await setup(t);
  for (const [name, skill] of [["Daily", "tdd"], ["Review", "grill-with-docs"]]) {
    requests["packdeck.profile.create"]({ name });
    requests["packdeck.profile.add"]({ name, pack: "matt", skill });
  }
  await refresh();
  await waitForDom(doc, "Home", () => doc.querySelector('#app[aria-busy=false] [data-focus-key="profile-switch:Daily"]'));
  const states = () => Object.fromEntries(requests["packdeck.snapshot"]().profiles.map((profile) => [profile.name, profile.on]));
  profileSwitch(doc, "Daily").click();
  await confirmProfileImpact(doc, until);
  await openProfile(doc, "Review");
  await chooseMenu(doc, "More for this profile", "Use only this profile");
  await confirmProfileImpact(doc, until);
  assert.deepEqual(states(), { Daily: false, Review: true });
  doc.querySelector<HTMLButtonElement>('[data-focus-key="undo"]')!.click();
  await waitForDom(doc, "both switches undone", () => !doc.querySelector("#app[aria-busy=true]") && states().Daily);
  assert.deepEqual(states(), { Daily: true, Review: false });
});

test("a profile that brings a hook and a tool server names both as waiting, on every switch and on Undo", async (t) => {
  const { dir, doc, requests, until, refresh } = await setup(t);
  const pack = path.join(dir, "guard-kit");
  writeSkill(path.join(pack, "skills"), "guard-guide");
  fs.mkdirSync(path.join(pack, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(pack, "hooks"));
  fs.mkdirSync(path.join(pack, "scripts"));
  fs.writeFileSync(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard-kit", version: "1.0.0" }));
  fs.writeFileSync(path.join(pack, "scripts", "check.mjs"), "process.exit(0);\n");
  fs.writeFileSync(path.join(pack, "hooks", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/check.mjs"' }] }] } }));
  fs.writeFileSync(path.join(pack, ".mcp.json"), JSON.stringify({ mcpServers: { "notes-search": { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/check.mjs"] } } }));
  requests["packdeck.add"]({ source: pack, folders: [] });
  requests["packdeck.profile.create"]({ name: "Shipping" });
  requests["packdeck.profile.add"]({ name: "Shipping", pack: "guard-kit" });
  await refresh();
  await waitForDom(doc, "Home", () => doc.querySelector('#app[aria-busy=false] [data-focus-key="profile-switch:Shipping"]'));
  for (const verb of ["Turn on", "Turn off", "Turn on"]) {
    profileSwitch(doc, "Shipping").click();
    await waitForDom(doc, `the preview of ${verb}`, () => confirmButton(doc)?.disabled === false);
    assert.equal(doc.querySelector('[role="dialog"] h2')!.textContent, `${verb} Shipping?`);
    const code = [...doc.querySelectorAll('[role="dialog"] [aria-label="Parts that run code"] li')].map((row) => row.textContent);
    assert.equal(code.length, 2, `${verb} names the hook and the tool server: ${code}`);
    assert.ok(code.some((row) => /^Hook: PreToolUse matching Bash/.test(row!)) && code.some((row) => /^Tool server: notes-search/.test(row!)), `${code}`);
    assert.ok(code.every((row) => /Off until you say yes/.test(row!)), `${code}`);
    await confirmProfileImpact(doc, until);
  }
  // Undo is a switch of the same profile, so it opens the same preview.
  await waitForDom(doc, "Undo", () => doc.querySelector('[data-focus-key="undo"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="undo"]')!.click();
  await waitForDom(doc, "the preview of Undo", () => confirmButton(doc)?.disabled === false);
  assert.equal(doc.querySelector('[role="dialog"] h2')!.textContent, "Turn off Shipping?");
  assert.equal(requests["packdeck.snapshot"]().profiles[0].on, true, "nothing is switched before the person confirms");
});

// The approved Home design distinguishes the page from a profile even when the sidebar hides its labels.
test("Home shows a house in the sidebar and a profile keeps its layers in search", async (t) => {
  const { doc, button, requests, refresh, type } = await setup(t);
  requests["packdeck.profile.create"]({ name: "Daily" });
  await refresh();
  await waitForDom(doc, "Daily on Home", () => doc.querySelector('[data-focus-key="profile:Daily"]'));
  assert.ok(button("Home").querySelector("svg.lucide-house"));

  button("Search or ask").click();
  const search = () => doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]');
  await waitForDom(doc, "search opens", search);
  type(search()!, "Daily");
  const daily = () => [...doc.querySelectorAll('[role="option"]')].find(row => row.textContent?.startsWith("Daily"));
  await waitForDom(doc, "Daily in search", daily);
  assert.ok(daily()!.querySelector("svg.lucide-layers"));
});

test("Hooks and approvals and Restore agent settings are in the sidebar on every screen and open what they name", async (t) => {
  const { doc, button, nav, requests, refresh } = await setup(t);
  const both = async (where: string) => {
    for (const name of ["Hooks and approvals", "Restore agent settings"]) assert.ok(button(name).closest('[role="complementary"]') && !button(name).closest("[hidden]"), `${name} is in the sidebar on ${where}`);
    button("Restore agent settings").click();
    await waitForDom(doc, `the restore dialog on ${where}`, () => doc.querySelector('[role="dialog"] h2')?.textContent === "Restore agent settings?");
    // VISION.md, nothing is guessed: the panel knows which agents are installed, not which of them Packdeck changed.
    assert.ok(doc.querySelector('[role="dialog"]')!.textContent!.includes("Puts back the settings Packdeck changed in your agents and lists anything it will leave as it is. Your skills stay on this computer."), `no number of agents is claimed on ${where}`);
    button("Cancel").click();
    await waitForDom(doc, "the dialog closes", () => !doc.querySelector('[role="dialog"]'));
  };
  await both("the first screen");
  requests["packdeck.profile.create"]({ name: "Daily" });
  await refresh();
  await waitForDom(doc, "Home", () => doc.querySelector('[data-focus-key="profile:Daily"]'));
  for (const view of ["profiles", "skills", "studio", "settings"]) {
    nav(view);
    await waitForDom(doc, view, () => doc.querySelector(`#nav [data-focus-key="nav:${view}"][aria-current=page]`));
    await both(view);
  }
  await openProfile(doc, "Daily");
  await both("a profile's page");
  button("Hooks and approvals").click();
  await waitForDom(doc, "the hooks", () => doc.querySelector('[data-focus-key="hub-tab:hooks"][aria-selected=true], [data-focus-key="hub-tab:hooks"][aria-pressed=true]'));
});

test("reload steps wait in Needs you until Done, and the sidebar's count follows", async (t) => {
  const { doc, requests, until, refresh, button } = await setup(t);
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "matt", skill: "tdd" });
  await refresh();
  await waitForDom(doc, "Home", () => doc.querySelector('#app[aria-busy=false] [data-focus-key="profile-switch:Daily"]'));
  const count = () => doc.querySelector('[data-testid="needs-count"]')?.textContent;
  assert.equal(count(), undefined);
  profileSwitch(doc, "Daily").click();
  await confirmProfileImpact(doc, until);
  assert.ok((await reloadSteps(doc)).includes("Claude Code: run /reload-plugins"));
  assert.equal(count(), "1");
  button("Done").click();
  await waitForDom(doc, "the row leaves", () => !doc.querySelector('[data-need="reload"]'));
  assert.equal(count(), undefined);
});

// The approved plan for health problems on Home gives the tests below: Needs you says what the doctor and the blind
// spots find, each row with one next step, without a value on screen and without slowing the opening. The review of it
// asked that skills an agent cannot see wait for the first profile, that a list of unread files has a next step too, and
// that open details close once the row's button no longer hides them.
async function withProblems(t: TestContext, { answer, profile = true, damaged = {} }: { answer?: Answer; profile?: boolean; damaged?: Record<string, string> } = {}) {
  const asked: string[] = [];
  const panel = await setup(t, (name, result, input) => {
    asked.push(name);
    return answer ? answer(name, result, input) : result;
  }, (dir) => {
    const homes = { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") };
    for (const home of [homes.claude, homes.codex, homes.pi!, homes.copilot!]) fs.mkdirSync(home, { recursive: true });
    writeSkill(path.join(homes.claude, "skills"), "commit-message");
    fs.mkdirSync(path.join(homes.claude, "skills", "test-first"));
    fs.writeFileSync(path.join(homes.claude, "skills", "test-first", "SKILL.md"), `---\nname: test-first\ndescription: ${"Write the failing test first. ".repeat(60).trim()}\n---\n\nRead the staged changes first.\n`);
    fs.writeFileSync(path.join(dir, "home", ".claude.json"), JSON.stringify({ mcpServers: { github: { command: "github-mcp-server", env: { PASSWORD: "offline-example-2386" } } } }));
    for (const [file, text] of Object.entries(damaged)) fs.writeFileSync(path.join(dir, "home", file), text);
    return { homes };
  });
  if (profile) {
    panel.requests["packdeck.profile.create"]({ name: "Daily" });
    panel.refresh();
  }
  await waitForDom(panel.doc, "Home", () => panel.doc.querySelector(`#app[aria-busy=false] ${profile ? '[data-focus-key="profile:Daily"]' : '[data-testid="first-open"] table'}`));
  const rows = () => [...panel.doc.querySelectorAll("[data-need]")].map((row) => row.getAttribute("data-need"));
  const press = async (kind: string, name: string) => {
    const found = [...panel.doc.querySelectorAll<HTMLButtonElement>(`[data-need="${kind}"] button`)].find((item) => item.textContent === name);
    assert.ok(found, `${name} on the ${kind} row`);
    found.click();
    await tick();
  };
  return { ...panel, asked, rows, press, count: () => panel.doc.querySelector('[data-testid="needs-count"]')?.textContent };
}

test("Home is drawn before it looks for problems, then lists each with one next step and never a saved password", async (t) => {
  const { dir, doc, asked, rows, press, count } = await withProblems(t);
  assert.deepEqual(rows(), []);
  assert.ok(!asked.includes("packdeck.doctor"), "the first screen does not wait for the look");
  const before = tree(path.join(dir, "home"));

  await waitForDom(doc, "the problems", () => rows().length);
  assert.deepEqual(rows(), ["unseen", "secret", "clipped", "smaller"]);
  assert.equal(count(), "4");
  const text = (kind: string) => doc.querySelector(`[data-need="${kind}"]`)!.textContent!;
  assert.match(text("unseen"), /^Codex cannot see 2 skills/);
  assert.match(text("secret"), /^A password is saved in a file.*github tool server, Claude Code/);
  assert.match(text("clipped"), /^A description is cut short.*test-first, in Claude Code/);

  await press("unseen", "Show");
  assert.match(text("unseen"), /commit-message and test-first.*Add them to a profile and turn it on, and Codex gets them too\./);
  await press("clipped", "Show");
  assert.match(text("clipped"), /1,799 characters.*reads the first 1,536\. Shorten the description/);
  assert.ok(!/commit-message and test-first/.test(text("unseen")), "one row is open at a time");
  await press("clipped", "Hide");
  assert.ok(!/1,799 characters/.test(text("clipped")));

  await press("smaller", "2 smaller things");
  assert.deepEqual(rows(), ["unseen", "secret", "clipped", "smaller", "unseen", "unseen"]);
  assert.equal(count(), "4", "opening the fold adds nothing to what waits");
  await press("smaller", "2 smaller things");
  assert.equal(rows().length, 4);

  await press("secret", "Open");
  await waitForDom(doc, "the tool server's settings", () => doc.querySelector('[data-testid="mcp-config"] [role="alert"]'));
  assert.match(doc.querySelector('[data-testid="mcp-config"] [role="alert"]')!.textContent!, /env\.PASSWORD is written out in ~\/\.claude\.json\. Put it in an environment variable/);
  assert.ok(!doc.documentElement.outerHTML.includes("offline-example-2386"));
  assert.equal(asked.filter((name) => name === "packdeck.doctor").length, 1, "opening rows asks nothing again");
  assert.deepEqual(tree(path.join(dir, "home")), before, "no file of the person's agents changed");
});

// Home's one-row rule: the health check can finish after the Library already named the closed folder.
for (const [what, folder] of [["Grok Build plugins folder", ".grok/plugins"], ["copy of a profile's plugin", ".gemini/config/plugins/pd-daily"]]) {
  test(`Home does not count the closed ${what} already named in the Library`, { skip: readsEverything || passesThrough }, async (t) => {
    const { dir, doc, requests, refresh, rows } = await withProblems(t);
    const closed = path.join(dir, "home", folder);
    fs.mkdirSync(closed, { recursive: true });
    const reopen = denyRead(closed);
    try {
      assert.deepEqual(requests["packdeck.snapshot"]().unopenedFolders?.map((item) => item.path), [closed]);
      refresh();
      await waitForDom(doc, "the health check with Daily saved", () => rows().includes("secret"));
      assert.ok(!rows().includes("unread"), doc.querySelector('[data-need="unread"]')?.textContent ?? "");
    } finally {
      reopen();
    }
  });
}

test("a failed look for problems says so, and Check again asks once more", async (t) => {
  let failing = true;
  const { doc, asked, rows, press, count } = await withProblems(t, { answer: (name, result) => {
    if (name === "packdeck.doctor" && failing) throw new Error("Packdeck's files are being changed. Try again.");
    return result;
  } });
  await waitForDom(doc, "the failed look", () => rows().length);
  assert.deepEqual(rows(), ["unchecked"]);
  assert.match(doc.querySelector('[data-need="unchecked"]')!.textContent!, /^Packdeck could not look for problemsPackdeck's files are being changed\. Try again\./);
  assert.equal(count(), "1");
  failing = false;
  await press("unchecked", "Check again");
  await waitForDom(doc, "the problems", () => rows().includes("secret"));
  assert.deepEqual(rows(), ["unseen", "secret", "clipped", "smaller"]);
  assert.equal(asked.filter((name) => name === "packdeck.doctor").length, 2);
});

test("the first screen lists every problem but skills an agent cannot see, a list of unread files says to fix them and check again, and a list left with one entry closes", async (t) => {
  const { dir, doc, rows, press, count } = await withProblems(t, { profile: false, damaged: {
    ".codex/config.toml": '[mcp_servers.search]\ncommand = "search"\nargs = ["--api-key" "offline-example-7741"]\n',
    ".copilot/mcp-config.json": '{ "mcpServers": ',
  } });
  await waitForDom(doc, "the problems", () => rows().length);
  assert.deepEqual(rows(), ["secret", "clipped", "unread"]);
  assert.equal(count(), "3");

  await press("unread", "Show");
  const text = doc.querySelector('[data-need="unread"]')!.textContent!;
  assert.match(text, /^Packdeck could not read 2 files or folders/);
  for (const file of ["~/.codex/config.toml", "~/.copilot/mcp-config.json"]) assert.ok(text.includes(file), file);
  assert.match(text, /Fix that, then check again\./);
  assert.ok(!doc.documentElement.outerHTML.includes("offline-example-"));

  const settings = (args: string) => fs.writeFileSync(path.join(dir, "home", ".codex/config.toml"), `[mcp_servers.search]\ncommand = "search"\nargs = [${args}]\n`);
  const words = (kind: string) => doc.querySelector(`[data-need="${kind}"]`)!.textContent!;
  const buttons = (kind: string) => [...doc.querySelectorAll(`[data-need="${kind}"] button`)].map((node) => node.textContent);
  settings('"--api-key", "offline-example-7741"');
  await press("unread", "Check again");
  await waitForDom(doc, "one file left", () => words("unread").startsWith("Packdeck could not read ~/.copilot/mcp-config.json"));
  assert.equal(words("unread").split("mcp-config.json").length, 2, "the file is named once");
  assert.deepEqual(buttons("unread"), ["Check again"]);

  // The repaired file can be checked now, and it holds a key of its own.
  await press("secret", "Show");
  assert.match(words("secret"), /github and search tool servers/);
  assert.ok(buttons("secret").length > 1);
  settings('"--region", "eu"');
  fs.writeFileSync(path.join(dir, "home", ".copilot/mcp-config.json"), '{ "mcpServers": {} }');
  await press("unread", "Check again");
  await waitForDom(doc, "the files read", () => !rows().includes("unread"));
  assert.deepEqual(rows(), ["secret", "clipped"]);
  assert.deepEqual(buttons("secret"), ["Open"]);
  assert.ok(!doc.documentElement.outerHTML.includes("offline-example-"));
});

// The task: before Restore runs, the Restore window lists the person's own items it will act on, and if something
// changes in between, Restore says so before writing.
test("the Restore window lists what Restore will do, and says so instead of writing once that changes", async (t) => {
  const { dir, doc, requests, refresh, button } = await setup(t);
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "matt", skill: "tdd" });
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  refresh();
  await waitForDom(doc, "Daily is on", () => doc.querySelector('#app[aria-busy=false] [data-focus-key="profile-switch:Daily"][aria-checked="true"]'));
  const settings = path.join(dir, "claude", "settings.json");
  const list = () => doc.querySelector('[data-testid="restore-list"]')?.textContent ?? "";
  button("Restore agent settings").click();
  await waitForDom(doc, "the list", list);
  assert.match(list(), /Profiles turned offDaily/);
  assert.match(list(), /enabledPlugins\.pd-daily@packdeck/);
  assert.doesNotMatch(list(), /Left as they are/);

  const value = JSON.parse(fs.readFileSync(settings, "utf8")) as { enabledPlugins: Record<string, boolean> };
  value.enabledPlugins["pd-daily@packdeck"] = false;
  fs.writeFileSync(settings, JSON.stringify(value, null, 2) + "\n");
  const edited = fs.readFileSync(settings, "utf8");
  restoreButton(doc)!.click();
  await waitForDom(doc, "the refusal and the new list", () => /has changed since that list, so it changed nothing/.test(doc.querySelector('[role="dialog"]')!.textContent!) && /Left as they are/.test(list()));
  assert.equal(fs.readFileSync(settings, "utf8"), edited);
  assert.equal(requests["packdeck.snapshot"]().profiles[0].on, true);
  assert.match(list(), /you changed it after Packdeck wrote it/);

  await confirmRestore(doc);
  assert.equal(requests["packdeck.snapshot"]().profiles[0].on, false);
});

test("Restore says settings are back only when nothing was left undone", async (t) => {
  const left = "Packdeck could not restore stashed MCP servers: the file changed";
  let trouble = true;
  const { doc, button } = await setup(t, (name, result) => (name === "packdeck.restore" && trouble ? { ...result, effects: [...result.effects, left] } : result));
  const restore = async () => {
    button("Restore agent settings").click();
    await confirmRestore(doc);
  };
  await restore();
  assert.match(doc.querySelector("#messages .notice")!.textContent!, /could not restore stashed MCP servers/);
  assert.ok(!doc.querySelector('[data-testid="undo-message"]'), "no message says all is back");
  trouble = false;
  await restore();
  assert.equal(doc.querySelector('[data-testid="undo-message"]')?.textContent, "Agent settings are back to before Packdeck");
});

// Intent: when Restore finishes with leftovers, the Restore window shows one short summary with each
// leftover folder named once, keeping the title and buttons readable, and the full detail stays available.
async function setupRestoreLeftovers(
  t: TestContext,
  { blockedSkill = true, secondProfile = false, unverifiedInsideCache = false, refused = { agent: "" } } = {},
) {
  const panel = await setup(t, undefined, (root) => {
    const cursorSkills = path.join(root, "cursor", "skills");
    if (blockedSkill) writeSkillFolder(cursorSkills, "mine");
    const homes: Homes = {
      packdeck: path.join(root, "packdeck"),
      claude: path.join(root, "claude"),
      codex: path.join(root, "codex"),
      gemini: path.join(root, "gemini"),
      grok: path.join(root, "grok"),
      cursor: path.join(root, "cursor"),
      skillRoots: [{ id: "cursor", path: cursorSkills, harnesses: ["cursor"], configHarnesses: [] }],
    };
    return {
      registerWithCli: true,
      homes,
      runner: restoreAgentRunner(homes, refused),
    };
  });
  const { dir, doc, requests, refresh } = panel;
  const pack = path.join(dir, "toolkit");
  writeRestoreToolkitPack(pack);
  requests["packdeck.add"]({ source: pack, folders: [] });
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "toolkit" });
  if (secondProfile) {
    const packWork = path.join(dir, "toolkit-work");
    writeRestoreToolkitPack(packWork, { name: "toolkit-work", skill: "check-docs", guardScript: "lint.js", formatScript: "check.js", serverName: "docs-srv" });
    requests["packdeck.add"]({ source: packWork, folders: [] });
    requests["packdeck.profile.create"]({ name: "Work" });
    requests["packdeck.profile.add"]({ name: "Work", pack: "toolkit-work" });
  }
  for (const part of requests["packdeck.parts"]({})) if ("hash" in part && part.hash) requests["packdeck.part.allow"]({ id: part.id, hash: part.hash });
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  if (secondProfile) requests["packdeck.profile.switch"]({ name: "Work", enabled: true });

  let mineDir: string | undefined;
  if (blockedSkill) {
    const mine = requests["packdeck.snapshot"]().installed.find((item: { name: string }) => item.name === "mine");
    assert.ok(mine);
    requests["packdeck.installed.toggle"]({ pack: mine.packId, path: mine.relativePath, enabled: false });
    mineDir = writeSkillFolder(path.join(dir, "cursor", "skills"), "mine", "Replacement.");
  }
  const cacheDir = path.join(dir, "claude", "plugins", "cache", "packdeck");
  const dailyCopy = path.join(cacheDir, "pd-daily", "0.0.0");
  const workCopy = path.join(cacheDir, "pd-work", "0.0.0");
  const linkedCopy = unverifiedInsideCache ? path.join(cacheDir, "linked-copy") : undefined;
  if (linkedCopy) fs.symlinkSync(pack, linkedCopy, process.platform === "win32" ? "junction" : "dir");
  refresh();
  await waitForDom(doc, "Daily is on", () => doc.querySelector('#app[aria-busy=false] [data-focus-key="profile-switch:Daily"][aria-checked="true"]'));
  return { ...panel, mineDir, cacheDir, dailyCopy, workCopy, linkedCopy };
}

test("the Restore window summarizes leftovers once per folder and keeps full details expandable", async (t) => {
  const { doc, button, mineDir, cacheDir, dailyCopy, workCopy } = await setupRestoreLeftovers(t, { secondProfile: true });

  button("Restore agent settings").click();
  await waitForDom(doc, "Restore list ready", () => restoreButton(doc)?.disabled === false);
  const body = doc.querySelector<HTMLElement>('[data-testid="sheet-body"]')!;
  body.scrollTop = 300;
  restoreButton(doc)!.click();
  await waitForDom(doc, "leftover summary appears", () => doc.querySelector('#app[aria-busy=false]') && doc.querySelector('[data-testid="restore-leftovers"]'));

  const dialog = doc.querySelector('[role="dialog"]')!;
  assert.equal(body.scrollTop, 0, "the result starts at the top even after reading the preview to the end");
  const heading = dialog.querySelector("h2")!;
  const cancelBtn = [...dialog.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Cancel")!;
  const confirmBtn = restoreButton(doc)!;
  assert.equal(heading.textContent, "Restore agent settings?");
  assert.ok(cancelBtn);
  assert.ok(confirmBtn);
  assert.ok(!body.contains(heading), "dialog title stays outside scrolling body");
  assert.ok(!body.contains(cancelBtn), "Cancel stays outside scrolling body");
  assert.ok(!body.contains(confirmBtn), "Restore stays outside scrolling body");
  assert.ok(!doc.querySelector("#messages .error"), "Notices behind the dialog does not repeat the refusal");

  const paths = [...dialog.querySelectorAll('[data-testid="restore-leftover-folders"] [data-leftover-path]')].map((el) => el.getAttribute("data-leftover-path"));
  assert.equal(paths.length, 3, `expected 3 distinct leftover folders, got ${JSON.stringify(paths)}`);
  assert.equal(new Set(paths).size, 3);
  assert.ok(paths.includes(mineDir!));
  assert.ok(paths.includes(dailyCopy));
  assert.ok(paths.includes(workCopy));
  const cacheGroup = dialog.querySelector('[data-leftover-cache]')!;
  assert.ok(cacheGroup, "two copies under one clean cache share a common cache group");
  assert.equal(cacheGroup.getAttribute("data-leftover-cache"), cacheDir);
  assert.ok(cacheGroup.textContent!.includes(path.join("pd-daily", "0.0.0")));
  assert.ok(cacheGroup.textContent!.includes(path.join("pd-work", "0.0.0")));
  assert.equal(cacheGroup.textContent!.match(/delete this cache folder/g)?.length, 1);
  const summaryRowsText = [...dialog.querySelectorAll('[data-testid="restore-leftover-folders"] li')].map((el) => el.textContent ?? "").join("\n");
  assert.doesNotMatch(summaryRowsText, /Packdeck has no verified plugin to replace that copy with/);

  const details = dialog.querySelector<HTMLDetailsElement>('[data-testid="restore-leftovers-details"]')!;
  assert.ok(details);
  assert.equal(details.open, false, "Full details starts collapsed");
  const summary = details.querySelector("summary")!;
  assert.match(summary.textContent!, /^Full details \(\d+ notices\)$/);
  summary.click();
  assert.equal(details.open, true, "clicking Full details opens the disclosure");
  const detailLines = [...details.querySelectorAll("li")].map((li) => li.textContent ?? "");
  assert.ok(detailLines.length >= 30, `expected >= 30 full notices, got ${detailLines.length}`);
  assert.ok(detailLines.some((line) => line.includes(mineDir!) && line.includes("already exists")));
  assert.ok(detailLines.some((line) => line.includes("Claude Code clears old plugin copies")));
  assert.ok(detailLines.some((line) => line.includes("hooks.json") && line.includes("Packdeck has no verified plugin")));
  assert.ok(detailLines.some((line) => line.includes(".mcp.json") && line.includes("Packdeck has no verified plugin")));
});

test("the Restore window stays open with the short summary when Restore completes normally with leftovers", async (t) => {
  const { doc, button, dailyCopy, cacheDir } = await setupRestoreLeftovers(t, { blockedSkill: false });

  button("Restore agent settings").click();
  await waitForDom(doc, "Restore list ready", () => restoreButton(doc)?.disabled === false);
  restoreButton(doc)!.click();
  await waitForDom(doc, "leftover summary appears on normal return", () => doc.querySelector('#app[aria-busy=false]') && doc.querySelector('[data-testid="restore-leftovers"]'));

  const dialog = doc.querySelector('[role="dialog"]')!;
  assert.equal(dialog.querySelector("h2")?.textContent, "Restore agent settings?");
  assert.ok(!doc.querySelector("#messages .notice"), "Notices behind the dialog does not dump the raw leftover wall");
  assert.ok(!doc.querySelector('[data-testid="undo-message"]'), "clean-success message stays hidden when leftovers remain");

  const paths = [...dialog.querySelectorAll('[data-testid="restore-leftover-folders"] [data-leftover-path]')].map((el) => el.getAttribute("data-leftover-path"));
  assert.deepEqual(paths, [dailyCopy]);
  const group = dialog.querySelector("[data-leftover-cache]");
  assert.ok(group && group.textContent && group.textContent.includes(cacheDir));
  assert.ok(group.textContent.includes(path.join("pd-daily", "0.0.0")));
  assert.equal(group.textContent.match(/delete this cache folder/g)?.length, 1);
  const details = dialog.querySelector<HTMLDetailsElement>('[data-testid="restore-leftovers-details"]')!;
  assert.equal(details.open, false);
  details.querySelector("summary")!.click();
  assert.equal(details.open, true);
  assert.ok(details.querySelectorAll("li").length >= 19);

  // Closing the dialog preserves the Claude Code reload step in Needs you.
  [...dialog.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Cancel")!.click();
  await waitForDom(doc, "Restore window closes", () => !doc.querySelector('[role="dialog"]'));
  assert.ok((await reloadSteps(doc)).includes("Claude Code: run /reload-plugins"), "reload step stays recorded after normal return with leftovers");
});

test("the Restore window never advises removing an unverified folder inside Claude Code's cache", async (t) => {
  const { doc, button, mineDir, cacheDir, linkedCopy } = await setupRestoreLeftovers(t, { unverifiedInsideCache: true });

  button("Restore agent settings").click();
  await waitForDom(doc, "Restore list ready", () => restoreButton(doc)?.disabled === false);
  restoreButton(doc)!.click();
  await waitForDom(doc, "leftover summary appears", () => doc.querySelector('#app[aria-busy=false]') && doc.querySelector('[data-testid="restore-leftovers"]'));

  const rows = [...doc.querySelectorAll('[data-testid="restore-leftover-folders"] [data-leftover-path]')].map((li) => ({
    summary: li.querySelector("span")?.textContent ?? "",
    folder: li.getAttribute("data-leftover-path") ?? "",
  }));
  assert.equal(new Set(rows.map((r) => r.folder)).size, rows.length, "each folder named once");
  for (const unsafe of [mineDir!, cacheDir, linkedCopy!]) {
    const row = rows.find((r) => r.folder === unsafe);
    assert.ok(row, `row exists for ${unsafe}`);
    assert.doesNotMatch(row.summary, /\b(?:remove|delete|reinstall)\b/i, `${unsafe}: ${row.summary}`);
  }
  const details = doc.querySelector<HTMLDetailsElement>('[data-testid="restore-leftovers-details"]')!;
  details.querySelector("summary")!.click();
  const earlier = [...details.querySelectorAll("li")].find((item) => item.textContent?.includes("you can delete that folder"));
  assert.ok(earlier && earlier.textContent && earlier.textContent.includes(cacheDir));
  assert.match(earlier.textContent, /^Keep this folder\..*no longer applies\..*you can delete that folder/s);
  assert.ok(!doc.querySelector("#messages .error"));
  const cancel = [...doc.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.trim() === "Cancel") as HTMLButtonElement;
  cancel.click();
  await waitForDom(doc, "Notices shows the refusal after Cancel", () => doc.querySelector("#messages .error"));
  const notice = doc.querySelector("#messages .error")!.textContent!;
  assert.ok(notice.includes(cacheDir));
  assert.match(notice, /Keep this folder\..*no longer applies\..*you can delete that folder/s);
  assert.equal(notice.match(/you can delete that folder/g)?.length, 1);
});

test("the Restore window keeps additional instructions in Full details, not in the summary", async (t) => {
  const refused = { agent: "" };
  const { doc, button } = await setupRestoreLeftovers(t, { refused });
  refused.agent = "claude";
  button("Restore agent settings").click();
  await waitForDom(doc, "Restore list ready", () => restoreButton(doc)?.disabled === false);
  restoreButton(doc)!.click();
  await waitForDom(doc, "leftover summary appears", () => doc.querySelector('#app[aria-busy=false]') && doc.querySelector('[data-testid="restore-leftovers"]'));
  const alert = doc.querySelector('[data-testid="restore-leftovers"]')!;
  const details = alert.querySelector("details")!;
  const collapsed = alert.textContent!.replace(details.textContent!, "");
  assert.match(collapsed, /other notice/);
  assert.doesNotMatch(collapsed, /claude plugin uninstall/);
  details.querySelector("summary")!.click();
  assert.match(details.textContent!, /claude plugin uninstall pd-daily@packdeck/);
});

test("Restore dialog scope selector is calm and runs single-agent and switched-off scopes without wiping profiles or approvals", async (t) => {
  const { doc, dir, button, requests } = await setup(t, undefined, (root) => {
    const claudeSettings = path.join(root, "claude", "settings.json");
    const codexConfig = path.join(root, "codex", "config.toml");
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
    fs.mkdirSync(path.dirname(codexConfig), { recursive: true });
    fs.writeFileSync(claudeSettings, JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo own-hook" }] }] },
    }, null, 2) + "\n");
    fs.writeFileSync(codexConfig, '[mcp_servers.notes]\ncommand = "node"\nargs = ["notes.js"]\n');
    return {};
  });
  requests["packdeck.add"]({ source: path.join(fixtures, "toolkit"), folders: [] });
  const library = requests["packdeck.hooks.list"]({ sourceKind: "library" }).find((row) => row.packId === "toolkit" && row.approvalStatus === "needs-yes")!;
  requests["packdeck.part.allow"]({ id: library.id, hash: library.approvalHash! });
  const ledger = () => fs.readFileSync(path.join(dir, "packdeck", "approvals.json"), "utf8");
  const approved = ledger();
  assert.ok(JSON.parse(approved).approvals.length > 0);
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "matt" });
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  const hook = requests["packdeck.hooks.list"]({ harness: "claude" }).find((item: any) => /own-hook/.test(item.command ?? ""));
  const mcp = requests["packdeck.mcp.list"]({ harness: "codex" }).find((item: any) => item.name === "notes");
  requests["packdeck.hooks.toggle"]({ id: hook.id, enabled: false, harness: "claude" });
  requests["packdeck.mcp.toggle"]({ id: mcp.id, enabled: false, harness: "codex" });

  const select = () => doc.querySelector<HTMLSelectElement>('#restore-scope');
  const changeScope = (value: string) => {
    const node = select()!;
    const setter = Object.getOwnPropertyDescriptor(node.ownerDocument.defaultView!.HTMLSelectElement.prototype, "value")!.set!;
    setter.call(node, value);
    node.dispatchEvent(new node.ownerDocument.defaultView!.Event("change", { bubbles: true }));
  };

  button("Restore agent settings").click();
  await waitForDom(doc, "scope dropdown and list", () => select() && doc.querySelector('[data-testid="restore-list"]'));
  const dialog = doc.querySelector('[role="dialog"]')!;
  assert.deepEqual([...select()!.options].map((opt) => opt.value), ["all", "switched-off", "agent:claude", "agent:codex", "agent:antigravity", "agent:grok"]);
  assert.ok(!dialog.querySelector('[role="tablist"]'), "no stacked mode tabs");
  const rows = dialog.querySelectorAll('[data-testid="restore-list"] li');
  assert.ok(rows.length > 0);
  for (const row of rows) assert.doesNotMatch(row.className, /border|ring-|outline-/, "list rows are borderless");
  assert.doesNotMatch(dialog.textContent!, /--agent|--switched-off|--dry-run/, "no CLI flag badges in dialog");
  assert.match(doc.querySelector('[data-testid="restore-list"]')!.textContent!, /Reverts|Returns/);

  // Scope to Codex only and edit Codex config before clicking Restore Codex to verify stale refusal.
  changeScope("agent:codex");
  await waitForDom(doc, "Codex plan loaded", () => restoreButton(doc)?.textContent === "Restore Codex" && restoreButton(doc)?.disabled === false);
  assert.match(doc.querySelector('[data-testid="restore-untouched"]')!.textContent!, /Other agents.*Daily profile.*stay untouched\./);
  const codexFile = path.join(dir, "codex", "config.toml");
  const codexBefore = fs.readFileSync(codexFile, "utf8");
  const edited = codexBefore.replace('command = "node"', 'command = "deno"');
  assert.notEqual(edited, codexBefore);
  fs.writeFileSync(codexFile, edited);
  const claudeBefore = fs.readFileSync(path.join(dir, "claude", "settings.json"), "utf8");
  restoreButton(doc)!.click();
  await waitForDom(doc, "scoped refusal", () => /has changed since that list, so it changed nothing/.test(dialog.textContent!) && /Left alone/.test(doc.querySelector('[data-testid="restore-list"]')?.textContent ?? ""));
  assert.equal(fs.readFileSync(codexFile, "utf8"), edited);
  assert.equal(requests["packdeck.snapshot"]().profiles[0].on, true);

  await confirmRestore(doc);
  assert.equal(ledger(), approved);
  assert.equal(fs.readFileSync(codexFile, "utf8"), '[mcp_servers.notes]\nenabled = false\ncommand = "deno"\nargs = ["notes.js"]\n', "hand-edited MCP server stays untouched while Codex plugin entries revert");
  assert.equal(fs.readFileSync(path.join(dir, "claude", "settings.json"), "utf8"), claudeBefore);
  assert.equal(requests["packdeck.snapshot"]().profiles[0].on, true);

  // Return switched-off items puts back the stashed Claude hook without turning Daily off, and withholds the all-back
  // toast while Codex's hand-edited MCP server remains stashed.
  button("Restore agent settings").click();
  await waitForDom(doc, "scope dropdown reopened", () => select());
  changeScope("switched-off");
  await waitForDom(doc, "switched-off plan loaded", () => restoreButton(doc)?.textContent === "Return items" && restoreButton(doc)?.disabled === false);
  await confirmRestore(doc);
  assert.equal(ledger(), approved);
  assert.equal(requests["packdeck.snapshot"]().profiles[0].on, true);
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, "claude", "settings.json"), "utf8")).hooks.PreToolUse.length === 1);
  assert.ok(!doc.querySelector('[data-testid="undo-message"]'), "no all-back message while a hand-edited stash stays left alone");
  assert.match(doc.querySelector("#messages .notice")!.textContent!, /notes/);

  // Once nothing is left alone, Return switched-off items shows its quiet completion toast.
  fs.writeFileSync(codexFile, fs.readFileSync(codexFile, "utf8").replace('command = "deno"', 'command = "node"'));
  button("Restore agent settings").click();
  await waitForDom(doc, "scope dropdown reopened cleanly", () => select());
  changeScope("switched-off");
  await waitForDom(doc, "clean switched-off plan loaded", () => restoreButton(doc)?.textContent === "Return items" && restoreButton(doc)?.disabled === false);
  await confirmRestore(doc);
  assert.equal(ledger(), approved);
  assert.equal(doc.querySelector('[data-testid="undo-message"]')?.textContent, "Switched-off items are back");
});

// Intent: a stale one-agent preview must never make the next click a full Restore.
test("Restore dialog scope selector stays on the empty agent after a stale refusal", async (t) => {
  const { doc, button, requests } = await setup(t);
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "matt" });
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  button("Restore agent settings").click();
  await waitForDom(doc, "scopes", () => doc.querySelector('#restore-scope option[value="agent:codex"]'));
  const select = doc.querySelector<HTMLSelectElement>("#restore-scope")!;
  select.value = "agent:codex";
  select.dispatchEvent(new doc.defaultView!.Event("change", { bubbles: true }));
  await waitForDom(doc, "Codex only", () => restoreButton(doc)?.textContent === "Restore Codex" && !restoreButton(doc)?.disabled);
  requests["packdeck.restore"]({ scope: { kind: "agent", agent: "codex" } });
  restoreButton(doc)!.click();
  const text = () => doc.querySelector('[role="dialog"]')?.textContent ?? "";
  await waitForDom(doc, "refreshed after refusal", () => text().includes("has changed since that list") && doc.querySelector('#app[aria-busy=false]') && !text().includes("Reading what Restore"));
  assert.equal(select.value, "agent:codex");
  assert.equal(restoreButton(doc)?.disabled, true);
  assert.match(text(), /nothing to put back for Codex/);
  assert.match(text(), /Profiles and approvals stay in place\./);
  assert.doesNotMatch(text(), /clears their approvals|turns off profiles/);
  assert.equal(requests["packdeck.snapshot"]().profiles[0].on, true);
});

// Intent: the window calls an agent the person added by the name they gave it, never by its id.
test("Restore dialog names an added agent in its choice, description, button, progress, empty and done text", async (t) => {
  let doc: Document;
  let working = "";
  const panel = await setup(t, (name, result) => {
    if (name === "packdeck.restore") working = doc.body.textContent!;
    return result;
  }, (dir) => ({ homes: { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") } }));
  ({ doc } = panel);
  const { dir, button, requests, refresh } = panel;
  const skills = path.join(dir, "home", ".orbit", "skills");
  writeSkill(skills, "draft");
  requests["packdeck.plugins.apply"]({ set: { operations: [{ op: "add", id: "agent:orbit", manifest: {
    id: "orbit", name: "Orbit Studio", skills: [{ path: skills, switch: "quarantine" }], reload: "restart Orbit Studio",
  } }] } });
  const draft = requests["packdeck.snapshot"]().installed.find((item) => item.directory === path.join(skills, "draft"))!;
  const text = () => doc.querySelector('[role="dialog"]')!.textContent!;
  const choose = async () => {
    requests["packdeck.installed.toggle"]({ pack: draft.packId, path: draft.relativePath, harness: "orbit", enabled: false });
    refresh();
    button("Restore agent settings").click();
    await waitForDom(doc, "the added agent's choice", () => doc.querySelector('#restore-scope option[value="agent:orbit"]')?.textContent === "Orbit Studio only");
    const select = doc.querySelector<HTMLSelectElement>("#restore-scope")!;
    select.value = "agent:orbit";
    select.dispatchEvent(new doc.defaultView!.Event("change", { bubbles: true }));
    await waitForDom(doc, "its list", () => restoreButton(doc)?.textContent === "Restore Orbit Studio" && !restoreButton(doc)!.disabled);
    assert.match(text(), /Puts back what Packdeck changed in Orbit Studio\./);
  };
  await choose();
  requests["packdeck.restore"]({ scope: { kind: "agent", agent: "orbit" } });
  restoreButton(doc)!.click();
  await waitForDom(doc, "the emptied list", () => /Restore has nothing to put back for Orbit Studio\./.test(text()) && doc.querySelector("#app[aria-busy=false]"));
  button("Cancel").click();
  await choose();
  await confirmRestore(doc);
  assert.match(working, /Restoring Orbit Studio/);
  assert.equal(doc.querySelector('[data-testid="undo-message"]')?.textContent, "Orbit Studio settings are back to before Packdeck");
});

test("quiet Undo toast covers hooks, MCP servers, subagents, commands, and batches without re-approving library parts", async (t) => {
  const { doc, dir, nav, requests, refresh } = await setup(t, undefined, (root) => {
    const claudeDir = path.join(root, "claude");
    const codexDir = path.join(root, "codex");
    fs.mkdirSync(path.join(claudeDir, "agents"), { recursive: true });
    fs.mkdirSync(path.join(claudeDir, "commands"), { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, "settings.json"), JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "echo deploy-one" }, { type: "command", command: "echo deploy-three" }] },
          { matcher: "Edit", hooks: [{ type: "command", command: "echo deploy-two" }] },
        ],
      },
    }, null, 2) + "\n");
    fs.writeFileSync(path.join(claudeDir, "agents", "planner.md"), "---\nname: planner\ndescription: Plans work.\n---\nBody.\n");
    fs.writeFileSync(path.join(claudeDir, "commands", "ship.md"), "---\ndescription: Ships work.\n---\nBody.\n");
    fs.writeFileSync(path.join(codexDir, "config.toml"), '[mcp_servers.notes]\ncommand = "node"\nargs = ["notes.js"]\n');
    return {};
  });
  const undoBtn = () => [...doc.querySelectorAll<HTMLButtonElement>('[data-testid="undo-message"] button')].find((node) => node.textContent === "Undo");
  const clickUndo = async () => {
    await waitForDom(doc, "Undo button", undoBtn);
    const message = () => doc.querySelector('[data-testid="undo-message"]')?.textContent;
    const before = message();
    undoBtn()!.click();
    await waitForDom(doc, "undo finishes", () => message() !== before && doc.querySelector('#app[aria-busy=false]'));
  };

  nav("skills");
  const openTab = async (id: string) => {
    await waitForDom(doc, `${id} tab`, () => doc.querySelector<HTMLElement>(`[data-focus-key="hub-tab:${id}"]`));
    doc.querySelector<HTMLElement>(`[data-focus-key="hub-tab:${id}"]`)!.click();
  };
  await openTab("hooks");
  const one = requests["packdeck.hooks.list"]({ harness: "claude" }).find((h: any) => /deploy-one/.test(h.command ?? ""));
  await waitForDom(doc, "hook row", () => doc.querySelector(`[data-hook-id="${one.id}"] [role="switch"]`));
  doc.querySelector<HTMLElement>(`[data-hook-id="${one.id}"] [role="switch"]`)!.click();
  await waitForDom(doc, "hook undo toast", () => /Switched off/.test(doc.querySelector('[data-testid="undo-message"]')?.textContent ?? ""));
  // Claude Code and Grok Build both read this file, so the message names neither.
  assert.equal(doc.querySelector('[data-testid="undo-message"]')!.textContent, "Switched off echo deploy-oneUndo");
  assert.equal(requests["packdeck.hooks.list"]({ harness: "claude" }).find((h: any) => h.id === one.id).stashed, true);
  await clickUndo();
  const hooks = () => requests["packdeck.hooks.list"]({ harness: "claude" });
  const isOn = (id: string) => hooks().some((hook) => hook.id === id && hook.states.some((s) => s.harness === "claude" && s.status === "on"));
  assert.ok(isOn(one.id));

  requests["packdeck.add"]({ source: path.join(fixtures, "toolkit"), folders: [] });
  const library = hooks().find((h) => h.sourceKind === "library" && h.packId === "toolkit" && h.approvalStatus === "needs-yes")!;
  const two = hooks().find((h) => /deploy-two/.test(h.command ?? ""))!;
  const three = hooks().find((h) => /deploy-three/.test(h.command ?? ""))!;
  const approvals = () => JSON.parse(fs.readFileSync(path.join(dir, "packdeck", "approvals.json"), "utf8")).approvals;
  requests["packdeck.part.allow"]({ id: library.id, hash: library.approvalHash! });
  requests["packdeck.part.deny"]({ id: library.id });
  assert.deepEqual(approvals(), []);
  await refresh();
  await waitForDom(doc, "library hook to review", () => doc.querySelector('#app[aria-busy=false]') && doc.querySelector(`[data-focus-key="hook-review:${library.id}"]`));
  for (const id of [one.id, two.id, three.id, library.id]) {
    doc.querySelector<HTMLElement>(`[data-focus-key="hook-select:${id}"]`)!.click();
  }
  await waitForDom(doc, "the selection bar", () => doc.querySelector('[aria-label="Batch actions"]')?.textContent?.includes("4 selected"));
  // A switch from another client after selection is deliberately not refreshed into the panel.
  requests["packdeck.hooks.toggle"]({ id: two.id, enabled: false, harness: "claude" });
  const settings = () => fs.readFileSync(path.join(dir, "claude", "settings.json"), "utf8");
  const beforeBatch = settings();
  [...doc.querySelectorAll<HTMLButtonElement>('[aria-label="Batch actions"] button')].find((b) => b.textContent === "Turn off")!.click();
  await waitForDom(doc, "batch hook undo toast", () => doc.querySelector('[data-testid="undo-message"] button'));
  assert.match(doc.querySelector('[data-testid="undo-message"]')!.textContent!, /Switched off 2 hooks/);
  await clickUndo();
  assert.ok(isOn(one.id) && isOn(three.id));
  assert.ok(hooks().some((h) => h.id === two.id && h.stashed));
  assert.equal(settings(), beforeBatch, "Undo restores both entries in the same matcher in their original order");
  assert.deepEqual(approvals(), [], "Undo cannot grant a library hook a new yes");

  await openTab("mcp");
  const mcp = requests["packdeck.mcp.list"]({ harness: "codex" }).find((m) => m.sourceKind === "installed" && m.name === "notes")!;
  await waitForDom(doc, "MCP switch", () => doc.querySelector(`[data-mcp-id="${mcp.id}"] [role="switch"]`));
  doc.querySelector<HTMLElement>(`[data-mcp-id="${mcp.id}"] [role="switch"]`)!.click();
  await waitForDom(doc, "MCP undo toast", () => /Switched off notes/.test(doc.querySelector('[data-testid="undo-message"]')?.textContent ?? ""));
  await clickUndo();
  await waitForDom(doc, "MCP back on", () => requests["packdeck.mcp.list"]({ harness: "codex" }).find((m: any) => m.id === mcp.id)?.enabled === true);

  await openTab("agents");
  const sub = requests["packdeck.agents.list"]({ harness: "claude" }).find((a: any) => a.name === "planner");
  await waitForDom(doc, "subagent switch", () => doc.querySelector(`[data-agent-id="${sub.id}"] [role="switch"]`));
  doc.querySelector<HTMLElement>(`[data-agent-id="${sub.id}"] [role="switch"]`)!.click();
  await waitForDom(doc, "subagent undo toast", () => /Switched off planner/.test(doc.querySelector('[data-testid="undo-message"]')?.textContent ?? ""));
  assert.equal(doc.querySelector('[data-testid="undo-message"]')!.textContent, "Switched off plannerUndo", "moving the file switches it for every agent that reads it");
  await clickUndo();
  await waitForDom(doc, "subagent back on", () => requests["packdeck.agents.list"]({ harness: "claude" }).find((a: any) => a.id === sub.id)?.quarantined === false);
  // Grok Build's own setting leaves the file, and Claude Code, alone.
  await openItem(doc, doc.querySelector(`[data-agent-id="${sub.id}"]`));
  (await openPart(doc, "agents")).querySelector<HTMLElement>('[data-focus-key="agent-switch:grok"]')!.click();
  await waitForDom(doc, "Grok Build's undo toast", () => doc.querySelector('[data-testid="undo-message"]')?.textContent === "Switched off planner for Grok Build terminalUndo");
  await clickUndo();

  await openTab("commands");
  const cmd = requests["packdeck.commands.list"]({ harness: "claude" }).find((c: any) => c.name === "ship");
  await waitForDom(doc, "command switch", () => doc.querySelector(`[data-command-id="${cmd.id}"] [role="switch"]`));
  doc.querySelector<HTMLElement>(`[data-command-id="${cmd.id}"] [role="switch"]`)!.click();
  await waitForDom(doc, "command undo toast", () => /Switched off \/ship/.test(doc.querySelector('[data-testid="undo-message"]')?.textContent ?? ""));
  await clickUndo();
  await waitForDom(doc, "command back on", () => requests["packdeck.commands.list"]({ harness: "claude" }).find((c: any) => c.id === cmd.id)?.quarantined === false);
  // Enabling the command leaves an Undo for that file, not for its replacement at the same path.
  const replacement = "---\ndescription: Ships a different release.\n---\nCheck the new build.\n";
  await waitForDom(doc, "Undo for returned command", undoBtn);
  fs.writeFileSync(cmd.sourceFile, replacement);
  await clickUndo();
  assert.equal(fs.readFileSync(cmd.sourceFile, "utf8"), replacement);
  assert.ok(doc.body.textContent?.includes(`Cannot undo ${cmd.id}`));
});

// A pack with one item of each kind. Two such packs share every name, and their files differ.
function addKit({ dir, requests }: Pick<Awaited<ReturnType<typeof setup>>, "dir" | "requests">, name: string) {
  const pack = path.join(dir, name);
  writeSkill(path.join(pack, "skills"), "tidy");
  const files = {
    ".claude-plugin/plugin.json": JSON.stringify({ name, version: "1.0.0" }),
    "hooks/hooks.json": JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] }] } }),
    "agents/reviewer.md": `---\nname: reviewer\ndescription: Reviews a change, from ${name}.\n---\n\nRead the staged changes first.\n`,
    "commands/ship.md": `---\ndescription: Ships a release, from ${name}.\n---\n\nRead the staged changes first.\n`,
    ".mcp.json": JSON.stringify({ mcpServers: { notes: { command: "echo", args: [name] } } }),
  };
  for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(pack, file)), { recursive: true }); fs.writeFileSync(path.join(pack, file), text); }
  requests["packdeck.add"]({ source: pack, folders: [] });
  // A profile gives a hook or a tool server only once it is approved, so an unapproved one is in no clash.
  for (const part of requests["packdeck.parts"]({})) if ("hash" in part) requests["packdeck.part.allow"]({ id: part.id, hash: part.hash });
}

async function clashing(t: TestContext, daily: string, review: string, kits: string[] = []) {
  const panel = await setup(t);
  for (const kit of kits) addKit(panel, kit);
  for (const [name, pack] of [["Daily", daily], ["Review", review]]) {
    panel.requests["packdeck.profile.create"]({ name });
    panel.requests["packdeck.profile.add"]({ name, pack });
    panel.requests["packdeck.profile.switch"]({ name, enabled: true });
  }
  await panel.refresh();
  await waitForDom(panel.doc, "the clash", () => panel.doc.querySelector('#app[aria-busy=false] [data-need="clash"]'));
  return panel;
}
const clashRows = (doc: Document) => [...doc.querySelectorAll('[data-need="clash"] p')].map((node) => [node.firstChild!.textContent, node.querySelector("span")!.textContent]);
const badges = (doc: Document) => [...doc.querySelectorAll('[data-testid="profile-page"] [data-slot="state-word"]')].map((node) => node.textContent);

test("one skill in two profiles asks which keeps it, and names the whole pack the choice takes apart", async (t) => {
  const { doc, button, requests } = await clashing(t, "pstack", "pstack");
  button("Choose which profile keeps tdd").click();
  await waitForDom(doc, "the choice", () => doc.querySelector('[role="dialog"] h2')?.textContent === "Which profile should keep tdd?");
  const words = doc.querySelector('[role="dialog"]')!.textContent!;
  assert.doesNotMatch(words, /version|the other one/i);
  assert.match(words, /A profile that lets go of it keeps the pack's other skills, but no longer gets new ones: pstack in Daily and Review\./);
  button("Keep tdd in Daily").click();
  await waitForDom(doc, "the choice is made", () => doc.querySelector("#app[aria-busy=false]") && !doc.querySelector('[role="dialog"]'));
  assert.deepEqual(requests["packdeck.snapshot"]().profiles.map((profile) => [profile.name, profile.members.map((member) => member.skillName ?? "whole pack")]), [["Daily", ["whole pack"]], ["Review", ["blast-radius"]]]);
});

test("two different skills with one name are named as versions", async (t) => {
  const { doc, button } = await clashing(t, "matt", "pstack");
  assert.deepEqual([...doc.querySelectorAll('[data-need="clash"] p')].map((node) => node.textContent), ["Two versions of tddDaily and Review each have one. Agents load every one they get."]);
  button("Choose a version of tdd").click();
  await waitForDom(doc, "the choice", () => doc.querySelector('[role="dialog"] h2')?.textContent === "Which tdd should your agents use?");
  assert.ok(button("Use the one from Daily") && button("Use the one from Review"));
  button("Decide later").click();
  await waitForDom(doc, "the dialog closes", () => !doc.querySelector('[role="dialog"]'));
  await openProfile(doc, "Daily");
  assert.deepEqual(badges(doc), ["Two versions"]);
});

// A clash row once said agents use only one of two hooks, which Claude Code 2.1.356, Codex 0.179.0 and the Grok Build
// terminal 2.0.15 all run, so a person could leave a hook running twice. With two such packs, only Codex and the Grok Build
// terminal used one tool server.
test("a clash says what agents do with each kind of item, on Home, in the skill's panel and in the switch preview", async (t) => {
  const { doc, nav } = await clashing(t, "first-kit", "second-kit", ["first-kit", "second-kit"]);
  assert.deepEqual(clashRows(doc), [
    ["Two versions of tidy", "Daily and Review each have one. Agents load every one they get."],
    ["Two versions of hook pretooluse:Bash:echo hi", "Daily and Review each have one. Agents run every one they get."],
    ["Two versions of subagent reviewer", "Daily and Review each have one. Agents load every one they get."],
    ["Two versions of tool server notes", "Daily and Review each have one. Claude Code uses each different one. Codex and Grok Build terminal use only one."],
    ["Two versions of command ship", "Daily and Review each have one. Agents load every one they get."],
  ]);
  await nav("installed");
  const panel = await openItem(doc, doc.querySelector('[data-skill-key="first-kit:skills/tidy"]'));
  assert.ok(panel.textContent!.includes("Two versions are onAgents load every one they get."), "the skill's panel");
  await nav("profiles");
  profileSwitch(doc, "Review").click();
  await waitForDom(doc, "the preview", () => confirmButton(doc)?.disabled === false);
  assert.equal(doc.querySelector('[role="dialog"] p.text-warning-foreground')?.textContent, [
    "Daily also has tidy. Agents load every one they get.",
    "Daily also has pretooluse:Bash:echo hi. Agents run every one they get.",
    "Daily also has reviewer. Agents load every one they get.",
    "Daily also has notes. Claude Code uses each different one. Codex and Grok Build terminal use only one.",
    "Daily also has ship. Agents load every one they get.",
  ].join(" "));
});

// A hook that two profiles share runs once for each, and the duplicates row on the same screen counts it twice, so its row
// must not say agents need it once. A second copy of any other kind runs nothing, and those rows keep that sentence.
// The row once called the shared hook two versions, and the profile's page did not mark it: the engine named it by the
// command the pack writes, and the app by the full path of the program that command starts.
test("a hook that two profiles share is said to run in each, and the other kinds to be needed once", async (t) => {
  const { doc } = await clashing(t, "first-kit", "first-kit", ["first-kit"]);
  assert.deepEqual(clashRows(doc), [
    ["Two profiles hold tidy", "Daily and Review hold the same one. Agents need it once."],
    ["Two profiles hold hook pretooluse:Bash:echo hi", "Daily and Review hold the same one. Agents run every one they get."],
    ["Two profiles hold subagent reviewer", "Daily and Review hold the same one. Agents need it once."],
    ["Two profiles hold tool server notes", "Daily and Review hold the same one. Agents need it once."],
    ["Two profiles hold command ship", "Daily and Review hold the same one. Agents need it once."],
  ]);
  await openProfile(doc, "Daily");
  const row = [...doc.querySelectorAll('[data-testid="profile-page"] li')].find((item) => item.textContent!.includes("Hook, runs on PreToolUse"))!;
  assert.deepEqual([...row.querySelectorAll('[data-slot="state-word"]')].map((badge) => badge.textContent), ["Also in Review", "Allowed"]);
});

test("a whole pack that brings nothing still has a row that can remove it", async (t) => {
  const { dir, doc, requests, refresh } = await setup(t);
  const pack = path.join(dir, "bare-kit");
  fs.mkdirSync(path.join(pack, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "bare-kit", version: "1.0.0" }));
  requests["packdeck.add"]({ source: pack, folders: [] });
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "bare-kit" });
  await refresh();
  await openProfile(doc, "Daily");
  const members = [...doc.querySelectorAll('[aria-label="In Daily"] > li')].map((row) => row.textContent!);
  assert.equal(members.length, 1);
  assert.match(members[0], /^bare-kit/);
  await chooseMenu(doc, "More for bare-kit", "Remove bare-kit from Daily");
  await waitForDom(doc, "the pack leaves", () => doc.querySelector("#app[aria-busy=false]") && !doc.querySelector('[aria-label="In Daily"]'));
  assert.deepEqual(requests["packdeck.snapshot"]().profiles[0].members, []);
});

// A launch that shows the last library and holds the check of the files until endCheck, which then fails until pass.
function launch(t: TestContext, fill: (requests: ReturnType<typeof createPanelRequests>, home: string) => void) {
  let endCheck!: () => void, failing = true;
  const checked = new Promise<void>((resolve) => { endCheck = resolve; });
  t.after(() => endCheck());
  const { dir, dom, mount } = panelWindow(t);
  const home = path.join(dir, "home"), homes = { ...defaultHomes(home), packdeck: path.join(dir, "packdeck") };
  const requests = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false }));
  fill(requests, home);
  const text = JSON.stringify(requests["packdeck.snapshot"]());
  (dom.window as any).packdeckLastLibrary = async () => text;
  mount(async (name, input) => {
    if (name === "packdeck.snapshot") { await checked; if (failing) throw new Error("The scan failed"); }
    return structuredClone(requests[name](input));
  });
  const doc = dom.window.document;
  const press = (key: string) => doc.querySelector<HTMLButtonElement>(`[data-focus-key="${key}"]`)!.click();
  const failedCheck = () => {
    endCheck();
    return waitForDom(doc, "the failed check", () => doc.querySelector("#app[aria-busy=false]") && doc.querySelector("#messages")?.textContent?.includes("The scan failed"));
  };
  return { dom, doc, press, failedCheck, pass: () => { failing = false; } };
}

// Intent: the last library shows at launch, locked while the files are checked, and a failed check takes it away. The
// person can still look around meanwhile, and Home says nothing about a library it could not read.
test("while the files are checked New profile, Restore and a clash's choice can be closed, and a failed check is not called an empty library", async (t) => {
  const { dom, doc, press, failedCheck, pass } = launch(t, (requests) => {
    for (const [name, source] of [["Daily", "matt"], ["Review", "pstack"]]) {
      requests["packdeck.add"]({ source: path.join(fixtures, source), folders: [] });
      requests["packdeck.profile.create"]({ name });
      requests["packdeck.profile.add"]({ name, pack: source });
      requests["packdeck.profile.switch"]({ name, enabled: true });
    }
  });
  const inDialog = (name: string) => [...doc.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((node) => node.textContent === name);
  await waitForDom(doc, "the last library", () => doc.querySelector('[data-focus-key="new-profile-tile"]'));
  for (const [opener, act] of [["new-profile-tile", "Create"], ["restore-settings", "Restore"]]) {
    press(opener);
    await waitForDom(doc, `${act} in its dialog`, () => inDialog(act));
    assert.equal(inDialog(act)!.disabled, true, `${act} waits for the check`);
    inDialog("Cancel")!.click();
    await waitForDom(doc, `${act}'s dialog closes`, () => !doc.querySelector('[role="dialog"]'));
  }
  doc.querySelector<HTMLButtonElement>('[aria-label="Choose a version of tdd"]')!.click();
  await waitForDom(doc, "the versions to choose from", () => inDialog("Use this"));
  const versions = [...doc.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].filter((node) => node.textContent === "Use this");
  assert.deepEqual(versions.map((node) => node.disabled), [true, true], "choosing waits for the check");
  assert.equal(inDialog("Decide later")!.disabled, false);
  inDialog("Decide later")!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await waitForDom(doc, "the versions close", () => !doc.querySelector('[role="dialog"]'));

  await failedCheck();
  assert.equal(doc.querySelector("#content h1")?.textContent, "Packdeck could not read your library");
  assert.deepEqual([...doc.querySelectorAll("#content button")].map((node) => node.textContent), ["Try again"]);
  pass();
  press("read-again");
  await waitForDom(doc, "the library read again", () => doc.querySelector('[data-focus-key="profile:Daily"]'));
});

// The approved first minute goes from New to a named profile without a press in between, and a profile's page renames and
// copies it the same way. A menu closes only after the form it opened is drawn, and took the keyboard back to its own
// button, so the name typed next reached no field.
test("a form opened from a menu keeps the keyboard in its field once the menu has closed", async (t) => {
  const { doc, requests, refresh, until } = await setup(t);
  requests["packdeck.profile.create"]({ name: "Daily" });
  refresh();
  await until("Home is drawn", () => doc.querySelector('[data-focus-key="home-new"]'));
  const keeps = async (menu: string, choice: string, field: string) => {
    await chooseMenu(doc, menu, choice);
    await until(`the menu closes behind ${choice}`, () => doc.querySelector(field) && !doc.querySelector('[role="menu"]'));
    await tick();
    const at = doc.activeElement === doc.querySelector(field) ? field : doc.activeElement?.getAttribute("data-focus-key") ?? doc.activeElement?.tagName;
    doc.querySelector(field)!.dispatchEvent(new doc.defaultView!.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await until(`${choice} closes`, () => !doc.querySelector(field));
    return `${choice}: ${at}`;
  };
  assert.deepEqual([await keeps("New", "New profile", "#input-name"), await keeps("New", "Add a link or folder", "#input-source")],
    ["New profile: #input-name", "Add a link or folder: #input-source"]);
  await openProfile(doc, "Daily");
  const [rename, copy] = ['[aria-label="New profile name"]', '[aria-label="Name of copy"]'];
  assert.deepEqual([await keeps("More for this profile", "Rename", rename), await keeps("More for this profile", "Duplicate", copy)],
    [`Rename: ${rename}`, `Duplicate: ${copy}`]);

  const more = doc.querySelector<HTMLButtonElement>('[data-focus-key="profile-more"]')!;
  more.click();
  await until("the menu has the keyboard", () => doc.activeElement?.closest('[role="menu"]'));
  doc.activeElement!.dispatchEvent(new doc.defaultView!.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await until("the menu closes with nothing chosen", () => !doc.querySelector('[role="menu"]'));
  await until("the keyboard is back at the menu's button", () => doc.activeElement === more);
});

// The live check of the new Home gives the intent: a name typed as soon as New profile was chosen reached no field.
test("a form opened from a menu has the keyboard at once, while the menu is still fading out", async (t) => {
  const { doc, requests, refresh, until } = await setup(t);
  requests["packdeck.profile.create"]({ name: "Daily" });
  refresh();
  await until("Home is drawn", () => doc.querySelector('[data-focus-key="home-new"]'));
  // jsdom runs no animations, so the menu's fade is held open here until the keyboard has been read.
  const view = doc.defaultView!;
  let fade: Promise<void>;
  Object.assign(view.Element.prototype, {
    getAnimations(this: Element) {
      return this.matches('[role="menu"][data-closed]') ? [{ playState: "running", effect: { getTiming: () => ({ duration: 100, iterations: 1 }) }, finished: fade }] : [];
    },
  });
  const atOnce = async (menu: string, choice: string, field: string) => {
    let faded = () => {};
    fade = new Promise((done) => { faded = done; });
    await chooseMenu(doc, menu, choice);
    const at = doc.activeElement === doc.querySelector(field) ? field : doc.activeElement?.textContent;
    const fading = Boolean(doc.querySelector('[role="menu"][data-closed]'));
    faded();
    await until(`the menu closes behind ${choice}`, () => !doc.querySelector('[role="menu"]'));
    doc.querySelector(field)!.dispatchEvent(new view.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await until(`${choice} closes`, () => !doc.querySelector(field));
    return { choice, at, fading };
  };
  const [rename, copy] = ['[aria-label="New profile name"]', '[aria-label="Name of copy"]'];
  assert.deepEqual([await atOnce("New", "New profile", "#input-name"), await atOnce("New", "Add a link or folder", "#input-source")],
    [{ choice: "New profile", at: "#input-name", fading: true }, { choice: "Add a link or folder", at: "#input-source", fading: true }]);
  await openProfile(doc, "Daily");
  assert.deepEqual([await atOnce("More for this profile", "Rename", rename), await atOnce("More for this profile", "Duplicate", copy)],
    [{ choice: "Rename", at: rename, fading: true }, { choice: "Duplicate", at: copy, fading: true }]);
});

// Intent: the Library, too, says a library could not be read instead of calling it empty, on every type and in Who has
// what. An item open beside it is locked while the files are checked and goes with the last library.
test("after a failed check the Library says it could not read the library, whatever was open in it", async (t) => {
  for (const type of ["skills", "hooks", "agents", "mcp", "commands", "who has what"]) {
    const { doc, press, failedCheck, pass } = launch(t, (requests, home) => {
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
      requests["packdeck.add"]({ source: path.join(fixtures, "toolkit"), folders: [] });
    });
    const tab = `hub-tab:${type === "who has what" ? "skills" : type}`;
    await waitForDom(doc, "the sidebar", () => doc.querySelector('[data-focus-key="nav:skills"]'));
    press("nav:skills");
    await waitForDom(doc, `the last library's ${type}`, () => doc.querySelector(`[data-focus-key="${tab}"]`));
    press(tab);
    if (type === "who has what") await chooseMenu(doc, "View", "Who has what");
    const item = () => doc.querySelector<HTMLButtonElement>('#content [data-focus-key*="-inspect:"], #content [data-testid="coverage-matrix"] tbody th button');
    await waitForDom(doc, `an item under ${type}`, item);
    item()!.click();
    await waitForDom(doc, "its panel", () => itemPanel(doc)?.querySelector("h2"));
    if (type === "hooks") await waitForDom(doc, "Allow for a hook that waits for a yes", () => doc.querySelector('[data-focus-key="hook-approve"]'));
    const working = [...doc.querySelectorAll<HTMLButtonElement>('[role="switch"], [data-focus-key$="-approve"]')].filter((control) => !control.disabled);
    assert.deepEqual(working.map((control) => control.getAttribute("aria-label") ?? control.textContent), [], `every switch and Allow waits for the check under ${type}`);

    await failedCheck();
    assert.equal(doc.querySelector('[data-testid="library-unread"]')!.textContent, "Packdeck could not read your libraryYour skills, hooks and tool servers show here once it can.Try again", type);
    assert.equal(Boolean(doc.querySelector("#skills-search")), false, `no unusable search box while snapshot failed under ${type}`);
    const addButton = doc.querySelector<HTMLButtonElement>("#open-add");
    assert.ok(addButton && !addButton.className.includes("bg-brand"), `Add stays outline beside filled Try again under ${type}`);
    const shownTabs = [...doc.querySelectorAll('[data-focus-key^="hub-tab:"]')].map((node) => node.getAttribute("data-focus-key")!.slice("hub-tab:".length));
    const expectedTabs = ["skills", "hooks", ...(type === "agents" || type === "mcp" || type === "commands" ? [type] : [])];
    assert.deepEqual(shownTabs, expectedTabs, `only Skills, Hooks and the open type stay while snapshot failed under ${type}`);
    assert.equal([...doc.querySelectorAll('[data-focus-key^="hub-tab:"]')].some((node) => /\d/.test(node.textContent ?? "")), false, `no type button shows a count under ${type}`);
    assert.doesNotMatch(doc.querySelector("#content")!.textContent ?? "", /No (skills|hooks|subagents|tool servers|commands)|0 /, `no empty library or zero count under ${type}`);
    assert.ok(!itemPanel(doc), `no item stays open under ${type}`);
    pass();
    press("read-again");
    await waitForDom(doc, `${type} read again`, item);
  }
});

// The ask for agents' proposals on Home: one Needs you row names what the person's coding agent staged, or counts
// several, opens the existing review, applies nothing itself and goes once every set is decided.
test("sets a coding agent staged share one Needs you row that opens their review and leaves once each is decided", async (t) => {
  const asked: string[] = [];
  const { doc, dom, service, requests, refresh, nav, until } = await setup(t, (name, result) => { asked.push(name); return result; });
  requests["packdeck.profile.create"]({ name: "Daily" });
  await refresh();
  const rows = () => [...doc.querySelectorAll('[data-need="staged"]')].map((node) => node.querySelector("p")!.firstChild!.textContent);
  const count = () => doc.querySelector('[data-testid="needs-count"]')?.textContent;
  const members = () => requests["packdeck.snapshot"]().profiles.find((profile: { name: string }) => profile.name === "Daily").members.map((member: { skillName: string }) => member.skillName);
  // The agent stages from outside the app, which reads the sets again when its window is focused.
  const focus = () => dom.window.dispatchEvent(new dom.window.Event("focus"));
  const stage = (name: string, set: unknown) => service.stagedSets.stage({ name, text: JSON.stringify(set) });
  const review = async () => {
    doc.querySelector<HTMLButtonElement>('[data-need="staged"] button')!.click();
    await until("the review has the keyboard", () => doc.activeElement?.hasAttribute("data-staged"));
    return doc.activeElement!.getAttribute("data-staged");
  };
  const press = async (id: string, text: string) => {
    const found = () => [...doc.querySelectorAll<HTMLButtonElement>(`[data-staged="${id}"] button`)].find((node) => node.textContent?.trim() === text && !node.disabled);
    await until(`${text} is ready`, found);
    found()!.click();
  };
  assert.deepEqual(rows(), []);

  const first = await stage("daily.json", { title: "Daily with tdd", operations: [{ op: "add-member", profile: "profile:Daily", pack: "pack:matt", skill: "tdd" }] });
  focus();
  await until("the row shows", () => rows().length);
  assert.deepEqual(rows(), ["Your coding agent staged “Daily with tdd”"]);
  assert.equal(count(), "1");

  // Sets are listed newest first, so each later one needs a later time.
  const later = () => new Promise((resolve) => setTimeout(resolve, 5));
  await later();
  const second = await stage("hide-create.json", { operations: [{ op: "switch", id: "view:studio", enabled: false }] });
  focus();
  await until("the row counts both", () => rows()[0]?.includes("2"));
  assert.deepEqual(rows(), ["Your coding agent staged 2 change sets"]);
  assert.equal(count(), "1");

  assert.equal(await review(), second.id, "the newest set that waits has the keyboard");
  assert.deepEqual(asked.filter((name) => /\.(decide|apply|undo|close)$/.test(name)), [], "Home's Review decides nothing");
  assert.deepEqual(members(), []);
  await press(second.id, "Apply");
  await until("the newer set is applied", () => doc.querySelector(`[data-staged="${second.id}"]`)?.textContent?.includes("Applied"));
  nav("profiles");
  await until("the row names the set left", () => rows()[0]?.includes("Daily with tdd"));
  assert.equal(await review(), first.id, "the set that waits, not the applied one above it, has the keyboard");

  await later();
  const third = await stage("grok-off.json", { title: "No Grok Build Send", operations: [{ op: "switch", id: "route:grok", enabled: false }] });
  nav("profiles");
  await until("going to Home reads the new set, with no focus event", () => rows()[0]?.includes("2"));
  assert.equal(await review(), third.id);
  await press(third.id, "Discard");
  await until("the discarded set is gone", () => !doc.querySelector(`[data-staged="${third.id}"]`));
  nav("profiles");
  await until("a discarded set no longer counts", () => rows()[0]?.includes("Daily with tdd"));

  assert.equal(await review(), first.id);
  await press(first.id, "Apply");
  await until("the set is applied", () => doc.querySelector(`[data-staged="${first.id}"]`)?.textContent?.includes("Applied"));
  nav("profiles");
  await until("Home is back", () => doc.querySelector('[data-focus-key="profile:Daily"]'));
  assert.deepEqual(rows(), [], "an applied set keeps its card but no longer waits");
  assert.equal(count(), undefined);
  assert.deepEqual(members(), ["tdd"]);
});

// VISION.md: a file Packdeck cannot read is named. A staged set that waits must not vanish from Home when the read fails.
test("Home says when the staged sets cannot be read, and its Review opens the reason", async (t) => {
  let unreadable = false;
  const reason = "EACCES: permission denied, scandir 'staged-sets'";
  const { doc, dom, service, requests, refresh, until } = await setup(t, (name, result) => {
    if (unreadable && name === "packdeck.plugins.staged") throw new Error(reason);
    return result;
  });
  requests["packdeck.profile.create"]({ name: "Daily" });
  await refresh();
  const row = () => [...(doc.querySelector('[data-need="staged"] p')?.childNodes ?? [])].map((node) => node.textContent);
  const focus = () => dom.window.dispatchEvent(new dom.window.Event("focus"));
  await service.stagedSets.stage({ name: "hide-create.json", text: JSON.stringify({ operations: [{ op: "switch", id: "view:studio", enabled: false }] }) });
  focus();
  await until("the row shows", () => row().length);

  unreadable = true;
  focus();
  await until("the failure is said", () => row()[0]?.includes("could not be read"));
  assert.deepEqual(row(), ["The sets your coding agent staged could not be read", reason]);
  assert.equal(doc.querySelector('[data-testid="needs-count"]')?.textContent, "1");
  doc.querySelector<HTMLButtonElement>('[data-need="staged"] button')!.click();
  await until("the reason has the keyboard", () => doc.activeElement?.getAttribute("data-testid") === "staged-sets");
  assert.equal(doc.activeElement!.textContent, `The sets your coding agent staged could not be read: ${reason}`);
});

// The sidebar counts the rows Home draws, and Home draws none for a library it could not read.
test("the sidebar counts no staged set while the library is unread", async (t) => {
  let unread = true, reads = 0;
  const { doc, dom, service, until, button } = await setup(t, (name, result) => {
    if (name === "packdeck.plugins.staged") reads++;
    if (unread && name === "packdeck.snapshot") throw new Error("The scan failed");
    return result;
  });
  await service.stagedSets.stage({ name: "hide-create.json", text: JSON.stringify({ operations: [{ op: "switch", id: "view:studio", enabled: false }] }) });
  const before = reads;
  dom.window.dispatchEvent(new dom.window.Event("focus"));
  await until("the staged set is read", () => reads > before);
  for (let turn = 0; turn < 5; turn++) await tick();
  assert.equal(doc.querySelector('[data-testid="needs-count"]')?.textContent, undefined, "an unread library does not show a Needs you count");

  unread = false;
  button("Try again").click();
  await until("the count shows with the row", () => doc.querySelector('[data-need="staged"]'));
  assert.equal(doc.querySelector('[data-testid="needs-count"]')?.textContent, "1");
});
