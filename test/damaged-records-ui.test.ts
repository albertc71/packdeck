// Built panel against the real engine while profiles.json or state.json holds valid JSON of the wrong kind.
// Intent: the report that {} in profiles.json at start showed an empty library under "profiles.flatMap is not a function",
// and while Packdeck was open left Loadout on "profiles is not iterable" and Plugins without a list; and the ask that such
// a file shows an error naming it while the rest of the window stays usable. VISION.md: "Failures are named, never
// guessed": no screen calls a pack's part inactive or asks for a first profile while the profiles are only unread.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { hookedLibrary } from "./hooked-library.ts";
import { chooseFilter, chooseMenu, closePanel, openItem, openPart, panelWindow, showDetails, skillRow, waitForDom } from "./panel-setup.ts";

for (const [name, notice, what] of [["profiles.json", "profiles-error", "a list of profiles"], ["state.json", "state-error", "a record of changed agent settings"]] as const) {
  test(`a ${name} of the wrong kind is named above every screen, at start and while open, and all shows again once it is back`, async (t) => {
    const { dom, mount } = panelWindow(t);
    const doc = dom.window.document;
    let tell = (_event: { paths: string[]; at: number }) => {};
    Object.assign(dom.window, { packdeckWatch: { onChange: (listener: typeof tell) => { tell = listener; return () => {}; } } });
    const { engine, requests, pack, at, hook } = hookedLibrary(t);
    engine.setLoadoutView("on");
    const tickets = engine.mcpServers().find((item) => item.packId === pack.id)!;
    engine.allowPart(tickets.id, tickets.approvalHash!);
    const file = at(name), saved = fs.readFileSync(file, "utf8");
    const write = (text: string) => { fs.writeFileSync(file, text); tell({ paths: [file], at: Date.now() }); };
    const content = () => doc.querySelector("#content")?.textContent ?? "";
    const said = () => doc.querySelector(`[data-testid="${notice}"]`)?.textContent ?? "";
    const button = (text: string) => [...doc.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === text);
    const shown = (screen: string, words: string) => waitForDom(doc, `${screen} shows ${words}`, () => doc.querySelector("#app[aria-busy=false]") && content().includes(words));
    const open = async (view: string, words: string) => {
      doc.querySelector<HTMLButtonElement>(`#nav [data-focus-key="nav:${view === "plugins" ? "settings" : view}"]`)!.click();
      if (view === "plugins") {
        await waitForDom(doc, "Settings leads to Plugins", () => button("Open Plugins and History"));
        button("Open Plugins and History")!.click();
      }
      await shown(view, words);
    };
    const unread = name === "profiles.json";
    const press = async (selector: string) => {
      await waitForDom(doc, selector, () => doc.querySelector(selector));
      doc.querySelector<HTMLElement>(selector)!.click();
    };
    // What the window says of the pack's skill, hook and tool server, which only the profiles tell to be on or not:
    // `names` are the places that must say why they cannot tell, `others` the rest, `listed` the filters that show the skill.
    const activity = async () => {
      const skill = '[data-skill-key="team:skills/test-first"]', cell = '[data-matrix-cell="team:skills/test-first::claude"]';
      const row = async (selector: string) => {
        await waitForDom(doc, selector, () => doc.querySelector(selector));
        return doc.querySelector(selector)!;
      };
      const panelOf = async (selector: string) => {
        const panel = await openItem(doc, await row(selector));
        for (const part of ["agents", "files"]) await openPart(doc, part);
        const words = panel.textContent!;
        await closePanel(doc);
        return words;
      };
      const names = [(await row(`${skill} [role="switch"]`)).getAttribute("title") ?? "", await panelOf(skill)];
      const listed: string[] = [];
      const offered = [...(await chooseFilter(doc, "Filter by status", "all")).options].map((option) => option.value);
      for (const status of ["on", "off", "idle"].filter((value) => offered.includes(value))) {
        await chooseFilter(doc, "Filter by status", status);
        if (doc.querySelector(skill)) listed.push(status);
      }
      doc.querySelector<HTMLElement>('[aria-label="Close filters"]')!.click();
      await chooseMenu(doc, "View", "Who has what");
      names.push((await row(`${cell} [aria-label]`)).getAttribute("aria-label")!);
      await chooseMenu(doc, "View", "List");
      await chooseMenu(doc, "View", "Group by agent or pack");
      await row('[data-pack-heading="team"]');
      const others = [content()];
      await chooseMenu(doc, "View", "Group by agent or pack");
      for (const [tab, selector] of [["hooks", `[data-hook-id="${hook("Stop").id}"]`], ["mcp", `[data-mcp-id="${tickets.id}"]`]]) {
        doc.querySelector<HTMLElement>(`[data-focus-key="hub-tab:${tab}"]`)!.click();
        names.push(await panelOf(selector));
        others.push(content());
      }
      doc.querySelector<HTMLElement>('[data-focus-key="hub-tab:skills"]')!.click();
      await row(skill);
      return { names, others, listed };
    };
    const heading = () => doc.querySelector("#content h1")?.textContent?.trim() ?? "";

    fs.writeFileSync(file, "{}\n");
    mount(async (request, input) => requests[request](input));
    for (const text of ["{}\n", "[null]\n"]) {
      write(text);
      await waitForDom(doc, `${text} is named`, () => said().startsWith(`${name} is not ${what}; fix it or put back a working copy in the Packdeck folder.`));
      await showDetails(doc);
      await open("skills", "code-review");
      const { names, others, listed } = await activity();
      assert.deepEqual(listed, unread ? [] : ["on"]);
      for (const words of names) assert.equal(words.includes("Your profiles could not be read"), unread, words);
      for (const words of [...names, ...others]) {
        assert.ok(!/inactive|not (?:currently )?active|not present|not in use|not placed in[^.]*profile|no profile|(?:add it to|turn) [^.]*profile/i.test(words), words);
        if (unread) assert.ok(!/active in profile/i.test(words), words);
      }
      assert.ok(!button("New profile"), "no screen asks for a first profile");
      await open("loadout", "code-review");
      await open("plugins", "team");
      await open("settings", "Restore");
      await open("studio", "Your drafts and replies will appear here.");
      await open("profiles", unread ? "Your profiles cannot be shown" : "Daily");
      assert.ok(said(), "the last screen keeps the error in sight");
      assert.equal(heading(), unread ? "Your profiles cannot be shown" : "1 profile on");
      assert.ok(!button("Create a profile") && !button("Save my current setup"), "the window does not say there are no profiles");
      assert.ok(!doc.querySelector('[data-need="duplicates"]'), "Home's duplicate check does not name the file a second time");

      write(saved);
      await waitForDom(doc, "the error goes once the file is back", () => said() === "");
      await shown("Home", "Review");
      assert.equal(heading(), "1 profile on");
    }
  });
}

// VISION.md: an unreadable journal leaves ownership unknown, not the disabled setting the agent still reads.
test("Off still finds disabled hooks, subagents and library skills without attributing them to someone else", async (t) => {
  const { engine, requests, homes, at } = hookedLibrary(t);
  const grok = (...names: string[]) => path.join(homes.grok, ...names);
  fs.mkdirSync(grok("agents"), { recursive: true });
  fs.writeFileSync(grok("agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews a patch for regressions.\n---\nCheck the diff.\n");
  // A matching installed skill makes Grok's own settings decide the library skill as well.
  fs.mkdirSync(grok("skills", "test-first"), { recursive: true });
  fs.writeFileSync(grok("skills", "test-first", "SKILL.md"), "---\nname: test-first\ndescription: Run a failing test first.\n---\nRead the test plan.\n");
  fs.writeFileSync(grok("config.toml"), '[skills]\ndisabled = ["test-first"]\n[subagents.toggle]\nreviewer = false\n[[hooks.pre_tool_use]]\nmatcher = "Shell"\nhooks = [{ type = "command", command = "npm run verify" }]\n');
  fs.writeFileSync(grok("disabled-hooks"), "user:pre_tool_use[0].hooks[0]\n");
  engine.scan();
  fs.writeFileSync(at("state.json"), "{}");
  const hook = engine.hooks().find((h) => h.command === "npm run verify")!;
  const agent = engine.agents().find((a) => a.name === "reviewer")!;
  const { dom, mount } = panelWindow(t);
  const doc = dom.window.document;
  mount(async (request, input) => requests[request](input));
  await waitForDom(doc, "the journal warning", () => doc.querySelector('[data-testid="state-error"]'));
  const click = (key: string) => doc.querySelector<HTMLButtonElement>(`[data-focus-key="${key}"]`)!.click();
  click("nav:skills");
  const skill = '[data-skill-key="team:skills/test-first"]';
  await waitForDom(doc, "the library skill", () => doc.querySelector(skill));
  await chooseFilter(doc, "Filter by agent", "grok");
  await chooseFilter(doc, "Filter by status", "off");
  assert.ok(doc.querySelector(skill), "Off includes the library copy");
  await chooseFilter(doc, "Filter by status", "external-off");
  assert.ok(!doc.querySelector(skill), "External off does not include the library copy");
  for (const [tab, selector] of [["hooks", `[data-hook-id="${hook.id}"]`], ["agents", `[data-agent-id="${agent.id}"]`]]) {
    click(`hub-tab:${tab}`);
    await waitForDom(doc, tab, () => doc.querySelector(selector));
    await chooseFilter(doc, "Filter by status", "off");
    const row = doc.querySelector(selector);
    assert.ok(row, `Off includes ${tab}`);
    assert.doesNotMatch(row.textContent!, /External off/);
  }
});

const PICKED = ["installed:cursor:api-changelog", "installed:cursor:incident-report", "team:skills/test-first"];

// The Library with these skills picked, over the engine's real answers.
async function pickSkills(t: TestContext, requests: ReturnType<typeof hookedLibrary>["requests"], ...picked: string[]) {
  const { dom, mount } = panelWindow(t);
  const doc = dom.window.document;
  const row = (key: string) => skillRow(doc, key);
  const pick = async () => {
    doc.querySelector<HTMLElement>('[data-focus-key="nav:skills"]')!.click();
    await waitForDom(doc, "the skills", () => picked.every(row));
    for (const key of picked) {
      const box = row(key)!.querySelector<HTMLElement>('[role="checkbox"]')!;
      if (box.getAttribute("aria-checked") !== "true") box.click();
    }
    await waitForDom(doc, "the batch bar", () => doc.querySelector(".batch-toolbar"));
  };
  mount(async (request, input) => requests[request](input));
  await waitForDom(doc, "the window", () => doc.querySelector('#app[aria-busy=false] [data-focus-key="nav:skills"]'));
  await pick();
  return {
    doc,
    pick,
    on: (key: string) => row(key)?.querySelector('[role="switch"]')?.getAttribute("aria-checked") === "true",
    press: async (action: string) => {
      [...doc.querySelectorAll<HTMLButtonElement>(".batch-toolbar button")].find((node) => node.textContent?.trim() === action)!.click();
      await waitForDom(doc, `${action} ends`, () => doc.querySelector("#app[aria-busy=false]"));
      return doc.querySelector("#messages .error")?.textContent ?? "";
    },
  };
}

// VISION.md: "A switch that fails part way is undone, or its error names each copy that still holds the change." The
// window asks for the agents' own skills first and the library's second, and a Grok Build desktop skill only needs its folder moved.
test("Turn off or Turn on that a damaged state.json stops half way names the skills that press switched, not one that stays on or was already off, and keeps their reload step", async (t) => {
  const { engine, requests, homes, at } = hookedLibrary(t);
  fs.rmSync(homes.grok, { recursive: true });
  const cursorSkills = path.join(homes.cursor, "skills");
  for (const [skill, use] of [["api-changelog", "Lists the API changes since the last release"], ["incident-report", "Writes up an incident from its timeline"]]) {
    fs.mkdirSync(path.join(cursorSkills, skill), { recursive: true });
    fs.writeFileSync(path.join(cursorSkills, skill, "SKILL.md"), `---\nname: ${skill}\ndescription: ${use}\n---\n\nRead the project's instructions first.\n`);
  }
  engine.scan();
  const file = at("state.json"), saved = fs.readFileSync(file, "utf8");
  const own = "installed:cursor:incident-report", other = "installed:cursor:api-changelog", library = "team:skills/test-first";

  fs.writeFileSync(file, "{}\n");
  const { doc, pick, on, press } = await pickSkills(t, requests, other, own, library);
  const refused = "state.json is not a record of changed agent settings; fix it or put back a working copy in the Packdeck folder";
  for (const [action, now, there] of [["Turn off", "off", []], ["Turn on", "on", ["api-changelog", "incident-report"]]] as const) {
    assert.equal(await press(action), `api-changelog, incident-report are now ${now}, but the selected library skills did not switch: ${refused}`);
    assert.deepEqual(fs.readdirSync(cursorSkills), there);
    assert.deepEqual([on(other), on(own), on(library)], [now === "on", now === "on", true], "each row shows what its skill is now");
    doc.querySelector<HTMLElement>('#nav [data-focus-key="nav:profiles"]')!.click();
    await waitForDom(doc, "Home shows the reload step", () => doc.querySelector('[data-need="reload"]'));
    assert.ok(doc.querySelector('[data-need="reload"]')?.textContent?.includes("Tell Grok Build desktop about the change"));
    doc.querySelector<HTMLElement>('[data-focus-key="reload-steps"]')!.click();
    await waitForDom(doc, "the reload instructions open", () => doc.querySelector('[aria-label="How to tell each agent"]'));
    assert.deepEqual(
      [...doc.querySelectorAll('[aria-label="How to tell each agent"] li > span:last-child')].map((node) => [node.firstChild?.textContent, node.querySelector("span")?.textContent]),
      [["Grok Build desktop", "start a new session"]],
    );
    doc.querySelector<HTMLElement>('[data-focus-key="reload-steps"]')!.click();
    await waitForDom(doc, "no reload step", () => !doc.querySelector('[data-need="reload"]'));
    await pick();
  }
  // Its folder cannot move to a place that is taken, so it stays on and is not called switched.
  const taken = at("disabled/cursor/incident-report");
  fs.mkdirSync(taken, { recursive: true });
  for (const named of ["api-changelog is now off, but the selected library skills did not switch: ", ""]) {
    assert.equal(await press("Turn off"), named + refused);
    assert.deepEqual([on(other), on(own)], [false, true]);
  }
  fs.rmdirSync(taken);
  for (const named of ["incident-report is now off, but the selected library skills did not switch: ", ""]) {
    assert.equal(await press("Turn off"), named + refused);
    assert.deepEqual([on(other), on(own)], [false, false]);
  }
  fs.writeFileSync(file, saved);
  assert.equal(await press("Turn off"), "");
  assert.deepEqual([on(other), on(own), on(library)], [false, false, false]);
});

// Undo sends the same two requests, so a second half refused then must name what the first put back and leave that an Undo.
test("Undo of a mixed batch that a damaged state.json stops half way names the skills it put back and offers to undo just those", async (t) => {
  const { engine, requests, homes, at } = hookedLibrary(t);
  fs.rmSync(homes.grok, { recursive: true });
  const cursorSkills = path.join(homes.cursor, "skills");
  for (const skill of ["api-changelog", "incident-report"]) {
    fs.mkdirSync(path.join(cursorSkills, skill), { recursive: true });
    fs.writeFileSync(path.join(cursorSkills, skill, "SKILL.md"), `---\nname: ${skill}\ndescription: Project notes\n---\n\nRead the project's instructions first.\n`);
  }
  engine.scan();
  const { doc, on, press } = await pickSkills(t, requests, ...PICKED);
  const said = () => doc.querySelector('[data-testid="undo-message"]')?.textContent ?? "";
  const undo = async () => {
    doc.querySelector<HTMLButtonElement>('[data-focus-key="undo"]')!.click();
    await waitForDom(doc, "Undo ends", () => doc.querySelector("#app[aria-busy=false]"));
    return doc.querySelector("#messages .error")?.textContent ?? "";
  };
  assert.equal(await press("Turn off"), "");
  assert.match(said(), /^Switched off 3 skills/);

  fs.writeFileSync(at("state.json"), "{}\n");
  assert.equal(await undo(), "api-changelog, incident-report are now on, but the selected library skills did not switch: state.json is not a record of changed agent settings; fix it or put back a working copy in the Packdeck folder");
  assert.deepEqual(PICKED.map(on), [true, true, false]);
  assert.match(said(), /^Switched on 2 skills/);
  assert.equal(await undo(), "");
  assert.deepEqual(PICKED.map(on), [false, false, false]);
});

// The same sentence of VISION.md, for a folder two agents read: Claude Code switches its skills in its own settings, and
// Kimi Code only stops loading one whose folder is moved away. Claude Code has release-notes off from the start.
test("Turn off that stops half way names the skill Claude Code stops loading though Kimi Code still does, not one Claude Code had off already", async (t) => {
  const { engine, requests, homes, pack, at } = hookedLibrary(t);
  fs.rmSync(homes.grok, { recursive: true });
  fs.mkdirSync(path.join(homes.userHome!, ".kimi"));
  const names = ["code-review", "release-notes"];
  for (const name of names) fs.mkdirSync(at("disabled", "claude", name), { recursive: true });
  engine.scan();
  const { doc, press } = await pickSkills(t, requests, ...names.map((name) => `installed:claude:${name}`), "team:skills/test-first");
  const states = () => names.map((name) => Object.fromEntries(engine.installed().find((item) => item.name === name)!.states.map((state) => [state.harness, state.status])));
  assert.deepEqual(states(), [{ claude: "on", kimi: "on" }, { claude: "off-packdeck", kimi: "on" }]);
  // The packdeck command takes the pack out while the window still lists its skill.
  engine.removeFromProfile("Daily", pack.id);
  engine.removeFromProfile("Review", pack.id, "test-first");
  engine.skillSwitch("sql-review", true, pack.id);
  engine.removePack(pack.id);
  assert.equal(await press("Turn off"), "code-review is now off, but the selected library skills did not switch: no skill test-first in team");
  for (const name of names) assert.ok(doc.querySelector("#messages")!.textContent!.includes(`${name} stays on for Kimi Code CLI: `), name);
  assert.deepEqual(states(), [{ claude: "off-packdeck", kimi: "on" }, { claude: "off-packdeck", kimi: "on" }]);
});
