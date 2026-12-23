import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { HARNESSES } from "../src/harness-registry.ts";
import { LIBRARY_AGENTS } from "../desktop/src/panel/skill-switches.ts";
import { defaultHomes } from "../src/paths.ts";
import { chooseFilter, fixtures, openAgentSwitches, openItem, reloadSteps, setup, showDetails, skillRow, waitForDom } from "./panel-setup.ts";

// Intent (skill switches and absent agents): a skill offers switches only for agents whose folder Packdeck found,
// so its switch acts for them alone, and a folder no found agent reads says so instead of offering a switch. One Packdeck
// moved earlier can still be put back, from every view that lists it.
test("on a computer with Claude Code alone, skills offer and switch Claude Code only", async (t) => {
  let homes = defaultHomes("");
  const { doc, nav, button } = await setup(t, undefined, (dir) => {
    homes = { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") };
    fs.mkdirSync(homes.claude, { recursive: true });
    fs.writeFileSync(path.join(homes.claude, "settings.json"), "{}\n");
    fs.cpSync(path.join(fixtures, "ub", "skills", "ub-mode"), path.join(homes.claude, "skills", "ub-mode"), { recursive: true });
    fs.cpSync(path.join(fixtures, "toolkit", "skills", "review-pr"), path.join(homes.agents!, "skills", "review-pr"), { recursive: true });
    return { homes };
  });
  await showDetails(doc);
  await nav("installed");
  const results = doc.querySelector<HTMLElement>(".library-list")!;
  Object.defineProperties(results, { clientWidth: { value: 1000 }, clientHeight: { value: 1200 }, scrollTop: { value: 0, writable: true } });
  results.dispatchEvent(new doc.defaultView!.Event("scroll"));
  const card = (key: string) => results.querySelector<HTMLElement>(`[data-skill-key="${key}"]`);
  await waitForDom(doc, "the skill cards", () => card("installed:claude:ub-mode") && card("installed:agents:review-pr") && card("matt:skills/grill-with-docs"));

  const claudeFolder = card("installed:claude:ub-mode")!;
  assert.deepEqual((await openAgentSwitches(doc, claudeFolder)).switches().map((node) => node.getAttribute("aria-label")), ["Toggle ub-mode for Claude"]);
  button("Close panel").click();
  assert.doesNotMatch(claudeFolder.textContent!, /moves a shared folder/);

  const library = card("matt:skills/grill-with-docs")!;
  assert.deepEqual([...library.querySelectorAll('[data-testid="row-details"] [data-slot="badge"]')].map((node) => node.textContent), [], "an agent not found is not named as an exception");

  const shared = card("installed:agents:review-pr")!;
  assert.equal(shared.querySelector<HTMLButtonElement>('button[role="switch"]')!.disabled, true);
  assert.ok(shared.querySelector('[title="No agent found on this computer reads this folder."] button[role="switch"]'), "the locked switch says why");
  await openItem(doc, shared);
  assert.match(doc.querySelector('[data-testid="skill-state"]')!.textContent!, /No agent found on this computer reads this folder\./);
  button("Close panel").click();

  claudeFolder.querySelector<HTMLButtonElement>('button[role="switch"]')!.click();
  await waitForDom(doc, "the switch to finish", () => doc.querySelector("#app[aria-busy=false]") && claudeFolder.querySelector('button[role="switch"][aria-checked="false"]'));
  const steps = (await reloadSteps(doc)).map((step) => step.split(": ")[0]);
  assert.deepEqual(steps, [HARNESSES.find((spec) => spec.id === "claude")!.display]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides, { "ub-mode": "off" });
  assert.ok(fs.existsSync(path.join(homes.claude, "skills", "ub-mode", "SKILL.md")), "the folder stays where Claude Code reads it");
  for (const missing of [homes.codex, homes.gemini, homes.grok, homes.kimi!]) assert.equal(fs.existsSync(missing), false, `${missing} is not created`);
});

// The shared folder's review-pr, moved for Kimi Code CLI, which reads that folder, before Kimi's own folder went: now no
// agent Packdeck finds reads it, and only putting it back is left.
async function movedForGoneAgent(t: import("node:test").TestContext) {
  let folder = "";
  const panel = await setup(t, undefined, (dir) => {
    const homes = { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") };
    fs.mkdirSync(homes.claude, { recursive: true });
    fs.writeFileSync(path.join(homes.claude, "settings.json"), "{}\n");
    folder = path.join(homes.agents!, "skills", "review-pr");
    fs.cpSync(path.join(fixtures, "toolkit", "skills", "review-pr"), folder, { recursive: true });
    fs.mkdirSync(homes.kimi!, { recursive: true });
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
    engine.installed();
    engine.skillSwitch("review-pr", false, "installed:agents", { harness: "kimi" });
    fs.rmSync(homes.kimi!, { recursive: true });
    assert.equal(fs.existsSync(folder), false, "the folder was moved for Kimi Code CLI");
    return { homes };
  });
  const { doc, nav } = panel;
  const results = () => {
    const list = doc.querySelector<HTMLElement>(".library-list")!;
    Object.defineProperties(list, { clientWidth: { value: 1000 }, clientHeight: { value: 1200 }, scrollTop: { value: 0, writable: true } });
    list.dispatchEvent(new doc.defaultView!.Event("scroll"));
    return list;
  };
  const offCard = async () => {
    await nav("installed");
    await chooseFilter(doc, "Filter by status", "off");
    const list = results();
    await waitForDom(doc, "the moved folder under Off", () => list.querySelector('[data-skill-key="installed:agents:review-pr"]'));
    return list.querySelector<HTMLElement>('[data-skill-key="installed:agents:review-pr"]')!;
  };
  const packRow = async () => {
    await nav("library");
    const line = () => doc.querySelector('[data-pack-heading="installed:agents"]') && skillRow(doc, "installed:agents:review-pr");
    await waitForDom(doc, "the moved folder's row under its heading", line);
    return line()!;
  };
  const back = () => panel.until("the folder is back", () => fs.existsSync(path.join(folder, "SKILL.md")));
  return { ...panel, offCard, packRow, back };
}

test("a folder moved for an agent that has since gone is listed under Off and switched back on from its agent's group", async (t) => {
  const { doc, offCard, packRow, back } = await movedForGoneAgent(t);
  await showDetails(doc);
  await offCard();
  const line = await packRow();
  assert.match(line.textContent!, /No agent/);
  const toggle = line.querySelector<HTMLButtonElement>('button[role="switch"]')!;
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  assert.equal(toggle.disabled, false);
  toggle.click();
  await back();
});

test("a folder moved for an agent that has since gone is switched back on from its panel", async (t) => {
  const { doc, packRow, back, until } = await movedForGoneAgent(t);
  await openItem(doc, await packRow());
  const toggle = () => doc.querySelector<HTMLButtonElement>('[data-item-panel] [data-focus-key="panel-switch"]');
  // The panel's switch waits while it loads the skill's files.
  await until("the panel's switch is ready", () => toggle() && !toggle()!.disabled);
  assert.equal(toggle()!.getAttribute("aria-checked"), "false");
  toggle()!.click();
  await back();
});

test("a folder moved for an agent that has since gone is switched back on by Turn on for the selected rows", async (t) => {
  const { doc, offCard, back } = await movedForGoneAgent(t);
  (await offCard()).querySelector<HTMLButtonElement>('[role="checkbox"]')!.click();
  const enable = [...doc.querySelectorAll<HTMLButtonElement>(".batch-toolbar button")].find((node) => node.textContent?.trim() === "Turn on")!;
  assert.equal(enable.disabled, false);
  enable.click();
  await back();
});

test("a folder moved for an agent that has since gone is switched back on by its pack's switch", async (t) => {
  const { doc, nav, back } = await movedForGoneAgent(t);
  await nav("library");
  const toggle = () => doc.querySelector<HTMLButtonElement>('[aria-label="Switch Shared agents"]');
  await waitForDom(doc, "the pack's switch", toggle);
  assert.equal(toggle()!.getAttribute("aria-checked"), "false");
  toggle()!.click();
  await back();
});

// Grok Build's folder, which an added Agent also read and moved review-pr out of, before both of their folders went.
test("a folder moved out of Grok Build's folder is switched back on from its agent's group after Grok Build has gone", async (t) => {
  let folder = "";
  const { doc, nav, until } = await setup(t, undefined, (dir) => {
    const homes = { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") };
    fs.mkdirSync(homes.claude, { recursive: true });
    fs.writeFileSync(path.join(homes.claude, "settings.json"), "{}\n");
    folder = path.join(homes.skillRoots.find((root) => root.id === "grok")!.path, "review-pr");
    fs.cpSync(path.join(fixtures, "toolkit", "skills", "review-pr"), folder, { recursive: true });
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
    engine.plugins.apply({ operations: [{ op: "add", id: "agent:deepseek", manifest: {
      id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session", skills: [{ path: "~/.grok/skills", switch: "quarantine" }],
    } }] });
    engine.installed();
    engine.skillSwitch("review-pr", false, "installed:grok", { harness: "deepseek" });
    fs.rmSync(homes.grok, { recursive: true });
    assert.equal(fs.existsSync(folder), false, "the folder was moved for the added Agent");
    return { homes };
  });
  await showDetails(doc);
  await nav("library");
  const line = () => doc.querySelector('[data-pack-heading="installed:grok"]') && skillRow(doc, "installed:grok:review-pr");
  await waitForDom(doc, "the moved folder's row under its heading", line);
  assert.match(line()!.textContent!, /No agent/);
  line()!.querySelector<HTMLButtonElement>('button[role="switch"]')!.click();
  await until("the folder is back", () => fs.existsSync(path.join(folder, "SKILL.md")));
});

test("of two folders named review-pr moved for an agent that has since gone, a row's switch puts back its own alone", async (t) => {
  const folders: string[] = [];
  const sent: string[] = [];
  const answer = (name: string, result: unknown, input: { path: string }) => {
    if (name === "packdeck.installed.toggle") sent.push(input.path);
    return result;
  };
  const { doc, nav, until } = await setup(t, answer, (dir) => {
    const homes = { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") };
    fs.mkdirSync(homes.claude, { recursive: true });
    fs.writeFileSync(path.join(homes.claude, "settings.json"), "{}\n");
    for (const relativePath of ["review-pr", "team/review-pr"]) {
      folders.push(path.join(homes.agents!, "skills", relativePath));
      fs.cpSync(path.join(fixtures, "toolkit", "skills", "review-pr"), folders.at(-1)!, { recursive: true });
    }
    fs.mkdirSync(homes.kimi!, { recursive: true });
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
    engine.installed();
    for (const relativePath of ["review-pr", "team/review-pr"]) engine.toggleInstalledSkill({ packId: "installed:agents", relativePath, harness: "kimi", enabled: false });
    fs.rmSync(homes.kimi!, { recursive: true });
    assert.deepEqual(folders.filter((folder) => fs.existsSync(folder)), [], "both folders were moved for Kimi Code CLI");
    return { homes };
  });
  await nav("library");
  const lines = () => [...doc.querySelectorAll<HTMLElement>('[data-skill-key^="installed:agents:"]')].filter((node) => /(^|\/)review-pr$/.test(node.dataset.skillKey!.slice("installed:agents:".length)));
  await waitForDom(doc, "both moved folders' rows", () => lines().length === 2);
  const switches = () => lines().map((line) => line.querySelector<HTMLButtonElement>('button[role="switch"]')!);
  switches()[0].click();
  // The engine answers a request in one turn, so a switch that named the skill would have put both back by now.
  await until("a folder is back", () => folders.some((folder) => fs.existsSync(path.join(folder, "SKILL.md"))));
  assert.equal(sent.length, 1);
  const [chosen, other] = sent[0] === "review-pr" ? folders : [...folders].reverse();
  assert.ok(fs.existsSync(path.join(chosen, "SKILL.md")), `${sent[0]} is back`);
  assert.equal(fs.existsSync(other), false, "the other folder stays where Packdeck moved it");
  await until("the row reads on", () => switches()[0].getAttribute("aria-checked") === "true");
  assert.equal(switches()[1].getAttribute("aria-checked"), "false");
  await openItem(doc, lines()[0]);
  const toggle = () => doc.querySelector<HTMLButtonElement>('[data-item-panel] [data-focus-key="panel-switch"]');
  await until("the panel reads it on", () => toggle()?.getAttribute("aria-checked") === "true");
});

test("with no agent found, a library skill switched off for every agent is listed under Off", async (t) => {
  const { doc, nav, until } = await setup(t, undefined, (dir) => ({ homes: { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") } }));
  await nav("library");
  const switchOf = (name: string) => skillRow(doc, `matt:skills/${name}`)?.querySelector<HTMLButtonElement>('button[role="switch"]');
  await waitForDom(doc, "tdd's switch", () => switchOf("tdd"));
  switchOf("tdd")!.click();
  await until("tdd is switched off", () => switchOf("tdd")?.getAttribute("aria-checked") === "false");
  await chooseFilter(doc, "Filter by status", "off");
  await waitForDom(doc, "the skills under Off", () => !switchOf("grill-with-docs"));
  assert.deepEqual([...doc.querySelectorAll<HTMLElement>("[data-pack-heading]")].map((node) => node.dataset.packHeading), ["matt"]);
  assert.deepEqual([...doc.querySelectorAll<HTMLElement>("[data-skill-key]")].map((node) => node.dataset.skillKey), ["matt:skills/tdd"]);
});

test("with every agent switched off in Plugins and no switch saved, Off lists no library skill", async (t) => {
  const { doc, nav } = await setup(t, undefined, (dir) => {
    const homes = { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") };
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
    engine.plugins.apply({ operations: LIBRARY_AGENTS.map((agent) => ({ op: "switch" as const, id: `agent:${agent}`, enabled: false })) });
    return { homes };
  });
  await nav("library");
  const skills = () => [...doc.querySelectorAll<HTMLElement>("[data-skill-key]")].map((node) => node.dataset.skillKey);
  await waitForDom(doc, "the library's skills", () => skills().includes("matt:skills/tdd"));
  await chooseFilter(doc, "Filter by status", "off");
  await waitForDom(doc, "the skills under Off", () => !skills().includes("matt:skills/tdd"));
  assert.deepEqual(skills(), []);
});
