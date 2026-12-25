import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { denyRead, readsEverything } from "./deny-read.ts";
import { defaultHomes } from "../src/paths.ts";
import { chooseMenu, setup, waitForDom } from "./panel-setup.ts";

test("Loadout view stays hidden behind a default-off Settings switch and renders per-agent cost, profile deltas, and workspace badges when enabled", async (t) => {
  const { dir, doc, dom, nav, requests } = await setup(t);
  const fullWorkspace = path.join(dir, "repo-full");
  for (const rel of [".claude/skills/repo-skill", ".agents/skills/shared-ws", ".cursor/skills/cursor-ws", ".github/skills/gh-ws", ".opencode/skills/oc-ws"]) {
    const folder = path.join(fullWorkspace, ...rel.split("/"));
    fs.mkdirSync(folder, { recursive: true });
    const name = path.basename(folder);
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: Repo override for ${name}\n---\n\nDetails.\n`, "utf8");
  }
  const claudeOnlyWorkspace = path.join(dir, "repo-claude-only");
  fs.mkdirSync(path.join(claudeOnlyWorkspace, ".claude", "skills", "only-claude"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeOnlyWorkspace, ".claude", "skills", "only-claude", "SKILL.md"),
    "---\nname: only-claude\ndescription: Single folder workspace\n---\n\nDetails.\n",
    "utf8",
  );

  let nextWorkspace = fullWorkspace;
  let pickedCalls = 0;
  dom.window.packdeckPickDirectory = async () => {
    pickedCalls++;
    return nextWorkspace;
  };

  // Default state: Loadout is hidden from the sidebar and command palette.
  assert.equal(requests["packdeck.snapshot"]().loadoutView, "off");
  assert.equal(Boolean(doc.querySelector('[data-focus-key="nav:loadout"]')), false, "Loadout nav must be hidden by default");
  const openPalette = doc.querySelector<HTMLButtonElement>('[data-focus-key="open-palette"]')!;
  assert.ok(openPalette);
  openPalette.click();
  await waitForDom(doc, "Palette opens", () => doc.querySelector('[aria-label="Command palette search"]'));
  const paletteInput = doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!;
  const setInputValue = (el: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(el, value);
    el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  };
  setInputValue(paletteInput, "Loadout");
  await waitForDom(doc, "Palette filters", () => doc.querySelector(".command-palette [role=listbox]")?.getAttribute("aria-busy") === "false");
  assert.ok(![...doc.querySelectorAll(".command-palette [role=option]")].some((el) => el.textContent?.includes("Go to Loadout")));
  paletteInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await waitForDom(doc, "Palette closes", () => !doc.querySelector(".command-palette"));

  // Turn Loadout view on in Settings -> Display.
  nav("settings");
  await waitForDom(doc, "Loadout view switch renders", () => doc.querySelector('[aria-label="Loadout view"]'));
  const toggleOn = doc.querySelector<HTMLElement>('[aria-label="Loadout view"]')!;
  assert.equal(toggleOn.getAttribute("aria-checked"), "false");
  toggleOn.click();
  await waitForDom(doc, "Loadout nav appears after enabling switch", () =>
    Boolean(doc.querySelector('[data-focus-key="nav:loadout"]')) && requests["packdeck.snapshot"]().loadoutView === "on",
  );

  // Command palette now offers Go to Loadout.
  doc.querySelector<HTMLButtonElement>('[data-focus-key="open-palette"]')!.click();
  await waitForDom(doc, "Palette opens while Loadout enabled", () => doc.querySelector('[aria-label="Command palette search"]'));
  const paletteInputOn = doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!;
  setInputValue(paletteInputOn, "Loadout");
  await waitForDom(doc, "Palette shows Go to Loadout", () =>
    [...doc.querySelectorAll(".command-palette [role=option]")].some((el) => el.textContent?.includes("Go to Loadout")),
  );
  paletteInputOn.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await waitForDom(doc, "Palette closes after enabling", () => !doc.querySelector(".command-palette"));

  // Open Loadout and check metrics and workspace picker badges.
  nav("loadout");
  await waitForDom(doc, "Loadout view loads", () => doc.querySelector('[data-testid="loadout-view"] [data-testid="loadout-summary-tokens"]'));

  assert.ok(doc.querySelector('[data-testid="loadout-summary-loaded"]'));
  assert.ok(doc.querySelector('[data-testid="loadout-profile-impacts"]'));

  const pickBtn = doc.querySelector<HTMLButtonElement>('[data-testid="loadout-pick-workspace"]');
  assert.ok(pickBtn, "Browse folder button renders when packdeckPickDirectory is present");
  pickBtn.click();

  await waitForDom(doc, "Workspace preview detects all 5 folders", () =>
    doc.querySelectorAll('[data-testid="loadout-workspace-status"] [data-detected="true"]').length === 5,
  );
  assert.equal(pickedCalls, 1);
  const detectedAll = [...doc.querySelectorAll('[data-testid="loadout-workspace-status"] [data-detected="true"]')].map((el) => el.textContent?.trim());
  assert.deepEqual(detectedAll, [".claude", ".agents", ".cursor", ".github/skills", ".opencode"]);

  // Switch to a workspace with ONLY .claude and confirm only .claude reads data-detected="true"
  nextWorkspace = claudeOnlyWorkspace;
  pickBtn.click();
  await waitForDom(doc, "Workspace preview updates to only .claude detected", () =>
    doc.querySelectorAll('[data-testid="loadout-workspace-status"] [data-detected="true"]').length === 1,
  );
  const detectedOne = [...doc.querySelectorAll('[data-testid="loadout-workspace-status"] [data-detected="true"]')].map((el) => el.textContent?.trim());
  assert.deepEqual(detectedOne, [".claude"]);

  const clearBtn = doc.querySelector<HTMLButtonElement>('[data-testid="loadout-clear-workspace"]');
  assert.ok(clearBtn);
  clearBtn.click();
  await waitForDom(doc, "Workspace status clears", () => !doc.querySelector('[data-testid="loadout-workspace-status"]'));

  // Turn Loadout view back off and confirm sidebar hides it again.
  nav("settings");
  await waitForDom(doc, "Loadout view switch visible", () => doc.querySelector('[aria-label="Loadout view"]')?.getAttribute("aria-checked") === "true");
  doc.querySelector<HTMLElement>('[aria-label="Loadout view"]')!.click();
  await waitForDom(doc, "Loadout nav hides after disabling switch", () =>
    !doc.querySelector('[data-focus-key="nav:loadout"]') && requests["packdeck.snapshot"]().loadoutView === "off",
  );
});

// A closed agent folder: a report that the app showed only an error when it could not open an agent's own folder, and a
// review that then found the agent called not found, with the count of what it loads shown as if it were known.
test("the matrix and the Loadout keep an agent whose folder cannot be opened and say so, instead of calling it not found or counting what it loads", {
  skip: readsEverything || (process.platform === "win32" && "Windows lets a path pass through a folder it may not list"),
}, async (t) => {
  const { dir, doc, nav } = await setup(t);
  nav("settings");
  await waitForDom(doc, "the Loadout switch", () => doc.querySelector('[aria-label="Loadout view"]'));
  doc.querySelector<HTMLElement>('[aria-label="Loadout view"]')!.click();
  await waitForDom(doc, "Loadout in the sidebar", () => doc.querySelector('[data-focus-key="nav:loadout"]'));

  // Opened again before the test ends, because the scratch folder's cleanup cannot remove a closed folder.
  const reopen = denyRead(path.join(dir, "claude"));
  try {
    nav("skills");
    await waitForDom(doc, "the View menu's button", () => doc.querySelector("#library-view"));
    await chooseMenu(doc, "View", "Who has what");
    await chooseMenu(doc, "View", "Refresh");
    const column = (id: string) => doc.querySelector(`[data-testid="coverage-matrix"] th[data-matrix-harness="${id}"]`);
    await waitForDom(doc, "the closed agent's column", () => column("claude")?.textContent?.includes("Can't open"));
    assert.equal(column("claude")!.getAttribute("title"), "Claude Code (Packdeck cannot open its folder)");
    assert.equal(column("codex")!.getAttribute("title"), "Codex");
    assert.deepEqual([...new Set([...doc.querySelectorAll('[data-matrix-cell$="::claude"]')].map((cell) => cell.getAttribute("title")))], ["Unknown: Packdeck can't open Claude Code's folder"]);
    doc.querySelector<HTMLButtonElement>('[data-testid="matrix-show-all-agents"]')!.click();
    await waitForDom(doc, "an agent that is not here", () => column("cursor"));
    const absent = [...doc.querySelectorAll('th[data-matrix-harness]')].filter((head) => head.textContent?.includes("Not found")).length;
    doc.querySelector<HTMLButtonElement>('[data-testid="matrix-show-all-agents"]')!.click();
    await waitForDom(doc, "only the agents here", () => !column("cursor"));
    assert.equal(doc.querySelector('[data-testid="matrix-show-all-agents"]')!.textContent, `Agents not found (${absent})`);

    nav("loadout");
    const tab = () => doc.querySelector<HTMLButtonElement>('[data-testid="loadout-agent-tab:claude"]');
    await waitForDom(doc, "the closed agent's tab", tab);
    assert.equal(tab()!.textContent, "Claude CodeCan't open");
    tab()!.click();
    await waitForDom(doc, "the closed agent's loadout", () => doc.querySelector('[data-testid="loadout-agent-panel:claude"]'));
    assert.equal(doc.querySelector('[data-testid="loadout-agent-panel:claude"]')!.textContent, "Claude CodeCan't open its folderPackdeck could not open this agent's folder, so what it loads is unknown");
    for (const count of ["loadout-agent-tokens", "loadout-kind-filter:skill", "loadout-profile-impacts"]) assert.ok(!doc.querySelector(`[data-testid="${count}"]`), count);
  } finally {
    reopen();
  }
});

// The ask: every search finds the Grok Build apps by their old names too. Part of an agent's name is an ordinary search.
test("Loadout lists all an agent loads for its whole name, old ones included, and filters for part of one", async (t) => {
  const { doc, nav, type } = await setup(t, undefined, (dir) => {
    for (const folder of [".claude/skills/code-review", ".claude/skills/release-notes"]) {
      fs.mkdirSync(path.join(dir, folder), { recursive: true });
      fs.writeFileSync(path.join(dir, folder, "SKILL.md"), `---\nname: ${path.basename(folder)}\ndescription: Helps with ${path.basename(folder)}.\n---\n`);
    }
    fs.mkdirSync(path.join(dir, ".cursor"), { recursive: true });
    return { homes: defaultHomes(dir) };
  });
  nav("settings");
  await waitForDom(doc, "the Loadout switch", () => doc.querySelector('[aria-label="Loadout view"]'));
  doc.querySelector<HTMLElement>('[aria-label="Loadout view"]')!.click();
  await waitForDom(doc, "Loadout in the sidebar", () => doc.querySelector('[data-focus-key="nav:loadout"]'));
  nav("loadout");
  const listed = () => [...doc.querySelectorAll('[data-testid^="loadout-entry:skill:"]')].map((row) => row.getAttribute("data-testid")!.split(":")[2]).sort();
  const search = async (words: string, names: string[]) => {
    type(doc.querySelector<HTMLInputElement>('.loadout-view input[type="search"]')!, words);
    await waitForDom(doc, `"${words}" lists ${names.join(" and ")}`, () => listed().join() === names.join());
  };
  for (const [agent, name] of [["claude", "Claude Code"], ["cursor", "Cursor"]]) {
    await waitForDom(doc, `the ${agent} tab`, () => doc.querySelector(`[data-testid="loadout-agent-tab:${agent}"]`));
    doc.querySelector<HTMLButtonElement>(`[data-testid="loadout-agent-tab:${agent}"]`)!.click();
    await waitForDom(doc, `the ${agent} panel`, () => doc.querySelector(`[data-testid="loadout-agent-panel:${agent}"]`));
    await search("", ["code-review", "release-notes"]);
    await search("code", ["code-review"]);
    await search(name.toLowerCase(), ["code-review", "release-notes"]);
  }
  await search("curs", []);
});

// Intent: every switch goes on beside an agent's own closed folder and beside a closed folder of subagents, so neither
// notice may say that one is refused, also with both on screen.
test("the notices of a closed agent folder and a closed subagent folder both say that switches still work", {
  skip: readsEverything || (process.platform === "win32" && "Windows lets a path pass through a folder it may not list"),
}, async (t) => {
  const { dir, doc, nav } = await setup(t);
  const reviewer = path.join(dir, "claude", "agents", "reviewer");
  fs.mkdirSync(reviewer, { recursive: true });
  fs.writeFileSync(path.join(reviewer, "agent.md"), "---\nname: reviewer\ndescription: Reviews a change before it is merged\n---\n\nReport each problem with its line.\n");
  const notice = (label: string) => doc.querySelector(`section[aria-label="${label}"]`)?.textContent ?? "";
  const agents = () => notice("Agent folders Packdeck could not open");
  const subagents = () => notice("Subagent folders Packdeck could not open");

  // Opened again before the test ends, because the scratch folder's cleanup cannot remove a closed folder.
  const reopen = [denyRead(path.join(dir, "codex"))];
  try {
    nav("skills");
    await waitForDom(doc, "the View menu's button", () => doc.querySelector("#library-view"));
    await chooseMenu(doc, "View", "Refresh");
    await waitForDom(doc, "the closed agent folder", agents);
    assert.match(agents(), /switches, All off and Restore still work for your other agents/);
    reopen.push(denyRead(reviewer));
    await chooseMenu(doc, "View", "Refresh");
    await waitForDom(doc, "the closed subagent folder", subagents);
    assert.match(subagents(), /Skill and profile switches, All off and Restore still work for everything outside it and change nothing in it until you can open it again/);
    assert.match(agents(), /switches, All off and Restore still work for your other agents/);
  } finally {
    for (const open of reopen) open();
  }
});
