import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { grokCustodyOf } from "../src/apply.ts";
import { defaultHomes } from "../src/paths.ts";
import { PARTS_RECORD } from "../src/plugin-parts.ts";
import { loadState, saveState } from "../src/store.ts";
import { scopeExecutableSearch, scopeHomeFolder, writeExecutableStandIn } from "./executable-stand-in.ts";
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
// An emptied one: a later report that the app still counted what an agent loads while the folder Packdeck wrote in was empty.
const outOfReach = [
  {
    how: "cannot be opened", skip: readsEverything || passesThrough, leave: denyRead,
    short: "Can't open", title: "Claude Code (Packdeck cannot open its folder)", cell: "Unknown: Packdeck can't open Claude Code's folder",
    state: "Can't open its folder", why: "Packdeck could not open this agent's folder, so what it loads is unknown",
    notice: { label: "Agent folders Packdeck could not open", says: /1 agent folder could not be opened\./ },
  },
  {
    how: "is found empty", skip: false, leave: (folder: string) => {
      fs.renameSync(folder, `${folder}.away`);
      fs.mkdirSync(folder);
      return () => { fs.rmdirSync(folder); fs.renameSync(`${folder}.away`, folder); };
    },
    short: "Folder empty", title: "Claude Code (its folder is empty)", cell: "Unknown: Claude Code's folder is empty",
    state: "Its folder is empty", why: "Packdeck found this agent's folder empty, so what it loads is unknown",
    notice: { label: "Agent folders Packdeck found empty", says: /1 agent folder is empty\..* change nothing in it until the files are back\. If you emptied it yourself, put any file in it/ },
  },
];
for (const { how, skip, leave, short, title, cell, state, why, notice } of outOfReach) test(`the Library, Settings and the Loadout keep an agent whose folder ${how} and say so, instead of calling it not found or counting what it loads`, { skip }, async (t) => {
  const { dir, doc, nav, requests } = await setup(t);
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });
  nav("settings");
  await waitForDom(doc, "the Loadout switch", () => doc.querySelector('[aria-label="Loadout view"]'));
  doc.querySelector<HTMLElement>('[aria-label="Loadout view"]')!.click();
  await waitForDom(doc, "Loadout in the sidebar", () => doc.querySelector('[data-focus-key="nav:loadout"]'));

  // Opened again before the test ends, because the scratch folder's cleanup cannot remove a closed folder.
  const reopen = leave(path.join(dir, "claude"));
  try {
    nav("skills");
    await waitForDom(doc, "the View menu's button", () => doc.querySelector("#library-view"));
    await chooseMenu(doc, "View", "Who has what");
    await chooseMenu(doc, "View", "Refresh");
    const column = (id: string) => doc.querySelector(`[data-testid="coverage-matrix"] th[data-matrix-harness="${id}"]`);
    await waitForDom(doc, "the agent's column", () => column("claude")?.textContent?.includes(short));
    const [named, ...others] = doc.querySelectorAll('section[aria-label^="Agent folders"]');
    assert.deepEqual([named.getAttribute("aria-label"), others.length], [notice.label, 0]);
    const said = named.textContent!;
    assert.match(said, notice.says);
    assert.ok(said.includes(path.join(dir, "claude")), said);
    assert.equal(column("claude")!.getAttribute("title"), title);
    assert.equal(column("codex")!.getAttribute("title"), "Codex (detected)");
    assert.deepEqual([...new Set([...doc.querySelectorAll('[data-matrix-cell$="::claude"]')].map((cell) => cell.getAttribute("title")))], [cell]);
    doc.querySelector<HTMLButtonElement>('[data-testid="matrix-show-all-agents"]')!.click();
    await waitForDom(doc, "an agent that is not here", () => column("cursor"));
    const absent = [...doc.querySelectorAll('th[data-matrix-harness]')].filter((head) => head.textContent?.includes("Not found")).length;
    doc.querySelector<HTMLButtonElement>('[data-testid="matrix-show-all-agents"]')!.click();
    await waitForDom(doc, "only the agents here", () => !column("cursor"));
    assert.equal(doc.querySelector('[data-testid="matrix-show-all-agents"]')!.textContent, `Agents not found (${absent})`);

    nav("settings");
    await waitForDom(doc, "Settings Agents row", () => doc.querySelector('[data-testid="settings-open-agents"]'));
    doc.querySelector<HTMLButtonElement>('[data-testid="settings-open-agents"]')!.click();
    await waitForDom(doc, "the agent in Settings", () => doc.querySelector('[data-settings-agent="claude"]')?.textContent?.includes(state));

    nav("loadout");
    const tab = () => doc.querySelector<HTMLButtonElement>('[data-testid="loadout-agent-tab:claude"]');
    await waitForDom(doc, "the agent's tab", tab);
    assert.equal(tab()!.textContent, `Claude Code${short}`);
    tab()!.click();
    await waitForDom(doc, "the agent's loadout", () => doc.querySelector('[data-testid="loadout-agent-panel:claude"]'));
    assert.equal(doc.querySelector('[data-testid="loadout-agent-panel:claude"]')!.textContent, `Claude Code${state}${why}`);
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
    const works = /Switches, profile changes, Undo and Restore still work for your other agents and change nothing in it/;
    assert.match(agents(), works);
    reopen.push(denyRead(reviewer));
    await chooseMenu(doc, "View", "Refresh");
    await waitForDom(doc, "the closed subagent folder", subagents);
    assert.match(subagents(), /Switches, profile changes, Undo and Restore still work for everything outside it and change nothing in it until you can open it again/);
    assert.match(agents(), works);
  } finally {
    for (const open of reopen) open();
  }
});

// Antigravity calls Bash run_command, but a matching profile is not an installation (docs/plugin-parts.md).
test("Loadout view Antigravity tab matches a pack's Bash hook with run_command in settings and not with Bash", async (t) => {
  const { dir, doc, nav, requests } = await setup(t);
  const bin = path.join(dir, "stand-in-bin");
  writeExecutableStandIn(bin, "echo");
  const restorePath = scopeExecutableSearch(bin);
  t.after(restorePath);

  const packDir = path.join(dir, "guard");
  fs.mkdirSync(path.join(packDir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }), "utf8");
  fs.writeFileSync(
    path.join(packDir, "hooks", "hooks.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] }] } }),
    "utf8",
  );
  const added = requests["packdeck.add"]({ source: packDir, folders: [] }) as { id: string };
  const [hook] = requests["packdeck.hooks.list"]({ sourceKind: "library" }).filter((h) => h.packId === added.id);
  assert.ok(hook?.approvalHash);
  requests["packdeck.part.allow"]({ id: hook.id, hash: hook.approvalHash });
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: added.id });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });

  const agyHooksPath = path.join(dir, "gemini", "hooks.json");
  const writeAgyMatcher = (matcher: string) => {
    fs.writeFileSync(
      agyHooksPath,
      JSON.stringify({ hooks: { PreToolUse: [{ matcher, hooks: [{ type: "command", command: "echo hi" }] }] } }),
      "utf8",
    );
  };
  writeAgyMatcher("run_command");

  nav("settings");
  await waitForDom(doc, "Loadout view switch renders", () => doc.querySelector('[aria-label="Loadout view"]'));
  doc.querySelector<HTMLElement>('[aria-label="Loadout view"]')!.click();
  await waitForDom(doc, "Loadout nav appears", () => Boolean(doc.querySelector('[data-focus-key="nav:loadout"]')));
  nav("loadout");
  await waitForDom(doc, "Antigravity tab appears", () => doc.querySelector('[data-testid="loadout-agent-tab:antigravity"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="loadout-agent-tab:antigravity"]')!.click();
  await waitForDom(doc, "Antigravity panel renders two hook rows", () =>
    Boolean(doc.querySelector('[data-testid="loadout-agent-panel:antigravity"]')) &&
    doc.querySelectorAll('[data-testid^="loadout-entry:hook:"]').length === 2,
  );

  const hookRows = () => [...doc.querySelectorAll('[data-testid^="loadout-entry:hook:"]')];
  assert.ok(!doc.querySelector('[data-testid="loadout-summary-loaded"]')!.textContent?.includes("dup"));
  const agentPanel = doc.querySelector('[data-testid="loadout-agent-panel:antigravity"]')!;
  assert.match(agentPanel.textContent!, /All \(1\)/);
  assert.match(agentPanel.querySelector('[data-testid="loadout-kind-filter:hook"]')!.textContent!, /1 · /);
  const runCmdRows = hookRows();
  const matched = runCmdRows.find((row) => row.textContent?.includes("profile:Work"));
  const installedRunCmdRow = runCmdRows.find((row) => row.textContent?.includes("gemini/hooks.json"));
  assert.ok(matched);
  assert.ok(installedRunCmdRow);
  assert.equal(matched.getAttribute("data-testid"), "loadout-entry:hook:PreToolUse (run_command) · echo");
  assert.equal(matched.getAttribute("data-resolution"), "comparison");
  assert.match(matched.textContent!, /Comparison/);
  assert.match(matched.textContent!, /Matches gemini\/hooks\.json/);
  assert.match(matched.textContent!, /Packdeck does not install/);
  assert.doesNotMatch(matched.textContent!, /runs twice|Duplicate|Active/);
  assert.equal(installedRunCmdRow.getAttribute("data-resolution"), "active");

  const filter = (label: string) => [...doc.querySelectorAll("button")].find((button) => button.textContent === label)!;
  filter("Loaded (1)").click();
  await waitForDom(doc, "only the installed hook is loaded", () => hookRows().length === 1);
  assert.match(hookRows()[0].textContent!, /gemini\/hooks\.json/);
  assert.doesNotMatch(hookRows()[0].textContent!, /profile:Work/);
  filter("All").click();
  await waitForDom(doc, "comparison visible again", () => hookRows().length === 2);

  writeAgyMatcher("Bash");
  doc.querySelector<HTMLButtonElement>('[aria-label="Reload loadout preview"]')!.click();
  await waitForDom(doc, "Antigravity panel reloads with Bash settings hook", () =>
    hookRows().some((row) => row.textContent?.includes("gemini/hooks.json") && row.getAttribute("data-testid") === "loadout-entry:hook:PreToolUse (Bash) · echo"),
  );

  assert.ok(!doc.querySelector('[data-testid="loadout-summary-loaded"]')!.textContent?.includes("dup"));
  const bashRows = hookRows();
  const unmatched = bashRows.find((row) => row.textContent?.includes("profile:Work"));
  const installedBashRow = bashRows.find((row) => row.textContent?.includes("gemini/hooks.json"));
  assert.ok(unmatched);
  assert.ok(installedBashRow);
  assert.equal(unmatched.getAttribute("data-testid"), "loadout-entry:hook:PreToolUse (run_command) · echo");
  assert.equal(unmatched.getAttribute("data-resolution"), "comparison");
  assert.match(unmatched.textContent!, /Packdeck does not install/);
  assert.doesNotMatch(unmatched.textContent!, /Matches|gemini\/hooks\.json|Active/);
  assert.equal(installedBashRow.getAttribute("data-resolution"), "active");
});

test("Loadout view marks matching ~/ and full-path hooks Duplicate until Apply leaves the pack copy out", { skip: process.platform === "win32" && "tests POSIX ~/ expansion" }, async (t) => {
  const { dir, doc, nav, requests } = await setup(t, undefined, (root) => {
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.claude, { recursive: true });
    return { homes };
  });
  const bin = path.join(dir, "stand-in-bin");
  for (const name of ["echo", "sh"]) writeExecutableStandIn(bin, name);
  const restorePath = scopeExecutableSearch(bin);
  const restoreHome = scopeHomeFolder(dir);
  t.after(() => {
    restoreHome();
    restorePath();
  });

  const claudeDir = path.join(dir, ".claude");
  const claudeSettings = path.join(claudeDir, "settings.json");
  fs.writeFileSync(
    claudeSettings,
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "sh ~/hooks/check.sh --strict" }] },
          { matcher: "Glob", hooks: [{ type: "command", command: "echo '~/literal'" }, { type: "command", command: `echo "${dir}/literal"` }] },
        ],
      },
    }, null, 2),
    "utf8",
  );
  fs.writeFileSync(
    path.join(claudeDir, "settings.local.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: `sh "${dir}/hooks/check.sh" --strict` }] },
        ],
      },
    }, null, 2),
    "utf8",
  );

  const packDir = path.join(dir, "guard");
  fs.mkdirSync(path.join(packDir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }), "utf8");
  fs.writeFileSync(
    path.join(packDir, "hooks", "hooks.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "echo ~/notes.txt" }] }],
      },
    }, null, 2),
    "utf8",
  );
  const added = requests["packdeck.add"]({ source: packDir, folders: [] }) as { id: string };
  const [libHook] = requests["packdeck.hooks.list"]({ sourceKind: "library" }).filter((h) => h.packId === added.id);
  assert.ok(libHook?.approvalHash);
  requests["packdeck.part.allow"]({ id: libHook.id, hash: libHook.approvalHash });
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: added.id });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });
  // Add the settings copy after Apply so both copies really still load on the first read.
  const settings = JSON.parse(fs.readFileSync(claudeSettings, "utf8"));
  settings.hooks.PreToolUse.push({ matcher: "Write", hooks: [{ type: "command", command: `echo "${dir}/notes.txt"` }] });
  fs.writeFileSync(claudeSettings, JSON.stringify(settings), "utf8");

  nav("settings");
  await waitForDom(doc, "Loadout view switch renders", () => doc.querySelector('[aria-label="Loadout view"]'));
  doc.querySelector<HTMLElement>('[aria-label="Loadout view"]')!.click();
  await waitForDom(doc, "Loadout nav appears", () => Boolean(doc.querySelector('[data-focus-key="nav:loadout"]')));
  nav("loadout");
  await waitForDom(doc, "Claude Code tab renders", () => doc.querySelector('[data-testid="loadout-agent-tab:claude"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="loadout-agent-tab:claude"]')!.click();
  await waitForDom(doc, "Claude Code panel renders all 6 hook rows", () =>
    Boolean(doc.querySelector('[data-testid="loadout-agent-panel:claude"]')) &&
    doc.querySelectorAll('[data-testid^="loadout-entry:hook:"]').length === 6,
  );

  const hookRows = () => [...doc.querySelectorAll('[data-testid^="loadout-entry:hook:"]')];
  assert.ok(doc.querySelector('[data-testid="loadout-summary-loaded"]')!.textContent?.includes("2 dup"));

  const bashRows = hookRows().filter((row) => row.getAttribute("data-testid") === "loadout-entry:hook:PreToolUse (Bash) · sh");
  assert.equal(bashRows.length, 2);
  assert.equal(bashRows.find((r) => r.textContent?.includes("claude/settings.json"))?.getAttribute("data-resolution"), "active");
  assert.equal(bashRows.find((r) => r.textContent?.includes("claude/settings.local.json"))?.getAttribute("data-resolution"), "duplicate");

  const writeRows = hookRows().filter((row) => row.getAttribute("data-testid") === "loadout-entry:hook:PreToolUse (Write) · echo");
  assert.equal(writeRows.length, 2);
  assert.equal(writeRows.find((r) => r.textContent?.includes("claude/settings.json"))?.getAttribute("data-resolution"), "active");
  assert.equal(writeRows.find((r) => r.textContent?.includes("profile:Work"))?.getAttribute("data-resolution"), "duplicate");

  const globRows = hookRows().filter((row) => row.getAttribute("data-testid") === "loadout-entry:hook:PreToolUse (Glob) · echo");
  assert.equal(globRows.length, 2);
  assert.deepEqual(globRows.map((r) => r.getAttribute("data-resolution")), ["active", "active"]);

  const dupFilter = [...doc.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "Shadow / Dup (2)");
  assert.ok(dupFilter, "Shadow / Dup (2) filter button must render");
  dupFilter.click();
  await waitForDom(doc, "Shadow / Dup filter shows only the 2 duplicate rows", () => hookRows().length === 2);
  assert.deepEqual(hookRows().map((r) => r.getAttribute("data-resolution")), ["duplicate", "duplicate"]);

  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });
  doc.querySelector<HTMLButtonElement>('[aria-label="Reload loadout preview"]')!.click();
  const off = () => [...doc.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "Off / left out (1)");
  await waitForDom(doc, "Apply leaves one copy out", off);
  off()!.click();
  await waitForDom(doc, "the left-out filter shows the pack's copy", () => hookRows().some((row) => row.getAttribute("data-resolution") === "left-out"));
  assert.equal(hookRows().length, 1);
  assert.match(hookRows()[0].textContent!, /Left out/);
  assert.doesNotMatch(hookRows()[0].textContent!, /runs twice/);
  assert.ok([...doc.querySelectorAll("button")].some((btn) => btn.textContent?.trim() === "Loaded (5)"));
});

test("Loadout view lists and counts hooks in a renamed or deleted profile's Antigravity copy and omits unrelated pd-* plugins", async (t) => {
  const { dir, doc, nav, requests } = await setup(t);
  const packdeckHome = path.join(dir, "packdeck");
  const geminiHome = path.join(dir, "gemini");
  const bin = path.join(dir, "bin");
  for (const name of ["echo", "sh"]) writeExecutableStandIn(bin, name);
  t.after(scopeExecutableSearch(bin));
  t.after(scopeHomeFolder(dir));

  const packDir = path.join(dir, "guard");
  fs.mkdirSync(path.join(packDir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }), "utf8");
  fs.writeFileSync(
    path.join(packDir, "hooks", "hooks.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo guard" }] }] } }),
    "utf8",
  );
  const added = requests["packdeck.add"]({ source: packDir, folders: [] }) as { id: string };
  const [libHook] = requests["packdeck.hooks.list"]({ sourceKind: "library" }).filter((h) => h.packId === added.id);
  assert.ok(libHook?.approvalHash);
  requests["packdeck.part.allow"]({ id: libHook.id, hash: libHook.approvalHash });
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: added.id });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });

  const generatedWork = path.join(packdeckHome, "generated", "marketplace", "plugins", "pd-work");
  const copy = path.join(geminiHome, "plugins", "pd-work");
  fs.cpSync(generatedWork, copy, { recursive: true });
  // Rename Work -> Daily before recording ownership so Work's switch-off leaves pd-work enabled in Antigravity.
  requests["packdeck.profile.switch"]({ name: "Work", enabled: false });
  requests["packdeck.profile.rename"]({ name: "Work", nextName: "Daily" });
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });

  const { key, custody } = grokCustodyOf(packdeckHome, copy);
  assert.ok(custody);
  saveState(packdeckHome, { ...loadState(packdeckHome), antigravityCopies: { [key]: custody } });

  const writtenHooks = JSON.parse(fs.readFileSync(path.join(copy, "hooks.json"), "utf8"));
  const [partId] = Object.keys(writtenHooks);
  fs.writeFileSync(
    path.join(geminiHome, "hooks.json"),
    JSON.stringify({ hooks: { PreToolUse: [writtenHooks[partId].PreToolUse[0]] } }),
    "utf8",
  );
  const unrelated = path.join(geminiHome, "plugins", "pd-vendor");
  fs.mkdirSync(unrelated, { recursive: true });
  fs.writeFileSync(
    path.join(unrelated, "hooks.json"),
    JSON.stringify({ vendor: { PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "echo vendor" }] }] } }),
    "utf8",
  );

  nav("settings");
  await waitForDom(doc, "Loadout view switch renders", () => doc.querySelector('[aria-label="Loadout view"]'));
  doc.querySelector<HTMLElement>('[aria-label="Loadout view"]')!.click();
  await waitForDom(doc, "Loadout nav appears", () => Boolean(doc.querySelector('[data-focus-key="nav:loadout"]')));
  nav("loadout");
  await waitForDom(doc, "Antigravity tab renders", () => doc.querySelector('[data-testid="loadout-agent-tab:antigravity"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="loadout-agent-tab:antigravity"]')!.click();
  const hookRows = () => [...doc.querySelectorAll('[data-testid^="loadout-entry:hook:"]')];
  await waitForDom(doc, "Antigravity panel shows settings, pd-work duplicate, and Daily comparison", () =>
    Boolean(doc.querySelector('[data-testid="loadout-agent-panel:antigravity"]')) &&
    hookRows().some((r) => r.textContent?.includes("gemini/plugins/pd-work/hooks.json")),
  );

  assert.equal(hookRows().length, 3);
  const workRow = hookRows().find((r) => r.textContent?.includes("gemini/plugins/pd-work/hooks.json"));
  assert.equal(workRow?.getAttribute("data-resolution"), "duplicate");
  assert.ok(workRow?.textContent?.includes("Both hooks may run."));
  assert.equal(hookRows().find((r) => r.textContent?.includes("profile:Daily"))?.getAttribute("data-resolution"), "comparison");
  assert.ok(!hookRows().some((r) => r.textContent?.includes("pd-vendor")));
  assert.ok(doc.querySelector('[data-testid="loadout-impact:Daily"]')?.textContent?.includes("No net change"));

  fs.writeFileSync(path.join(geminiHome, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: false } } }), "utf8");
  const reloadBtn = () => doc.querySelector<HTMLButtonElement>('[aria-label="Reload loadout preview"]')!;
  reloadBtn().click();
  await waitForDom(doc, "pd-work row switches to disabled", () =>
    hookRows().find((r) => r.textContent?.includes("gemini/plugins/pd-work/hooks.json"))?.getAttribute("data-resolution") === "disabled",
  );
  assert.ok(hookRows().find((r) => r.textContent?.includes("gemini/plugins/pd-work/hooks.json"))?.textContent?.includes("Plugin disabled in config.json"));

  requests["packdeck.profile.switch"]({ name: "Daily", enabled: false });
  requests["packdeck.profile.delete"]({ name: "Daily" });
  requests["packdeck.pack.remove"]({ pack: added.id });
  fs.rmSync(generatedWork, { recursive: true, force: true });
  saveState(packdeckHome, { ...loadState(packdeckHome), antigravityCopies: {} });
  fs.rmSync(path.join(geminiHome, "hooks.json"), { force: true });
  fs.rmSync(path.join(geminiHome, "config.json"), { force: true });
  assert.ok(fs.existsSync(path.join(copy, PARTS_RECORD)));
  reloadBtn().click();
  await waitForDom(doc, "pd-work renders active with 0 profiles remaining", () =>
    hookRows().length === 1 &&
    hookRows()[0].getAttribute("data-resolution") === "active" &&
    Boolean(hookRows()[0].textContent?.includes("gemini/plugins/pd-work/hooks.json")),
  );
  assert.ok(!hookRows().some((r) => r.textContent?.includes("pd-vendor")));
  assert.ok(doc.querySelector('[data-testid="loadout-profile-impacts"]')?.textContent?.includes("No profiles created yet."));
});

// Intent: the Loadout page must not call Codex settings hooks on ignored event names loaded or duplicates,
// while preserving Active and Duplicate marks for events Codex runs.
test("Loadout view marks ignored Codex settings events Disabled with written spelling and zero loaded/duplicate counts while keeping Stop duplicates", async (t) => {
  const { dir, doc, nav } = await setup(t, undefined, (root) => {
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.codex, { recursive: true });
    return { homes };
  });
  const bin = path.join(dir, "stand-in-bin");
  writeExecutableStandIn(bin, "echo");
  const restorePath = scopeExecutableSearch(bin);
  t.after(restorePath);

  const codexHooksFile = path.join(dir, ".codex", "hooks.json");
  fs.writeFileSync(
    codexHooksFile,
    JSON.stringify({
      hooks: {
        Notification: [
          { hooks: [{ type: "command", command: "echo notify-guard" }] },
          { hooks: [{ type: "command", command: "echo notify-guard" }] },
        ],
        pre_tool_use: [
          { matcher: "Bash", hooks: [{ type: "command", command: "echo tool-guard" }] },
        ],
        " PreToolUse ": [
          { matcher: "Write", hooks: [{ type: "command", command: "echo padded-guard" }] },
        ],
      },
    }, null, 2),
    "utf8",
  );

  nav("settings");
  await waitForDom(doc, "Loadout view switch renders", () => doc.querySelector('[aria-label="Loadout view"]'));
  doc.querySelector<HTMLElement>('[aria-label="Loadout view"]')!.click();
  await waitForDom(doc, "Loadout nav appears", () => Boolean(doc.querySelector('[data-focus-key="nav:loadout"]')));
  nav("loadout");
  await waitForDom(doc, "Codex tab appears", () => doc.querySelector('[data-testid="loadout-agent-tab:codex"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="loadout-agent-tab:codex"]')!.click();
  await waitForDom(doc, "Codex panel renders 4 ignored hook rows", () =>
    Boolean(doc.querySelector('[data-testid="loadout-agent-panel:codex"]')) &&
    doc.querySelectorAll('[data-testid^="loadout-entry:hook:"]').length === 4,
  );

  const hookRows = () => [...doc.querySelectorAll('[data-testid^="loadout-entry:hook:"]')];
  const filterButton = (label: string) => [...doc.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === label);

  assert.equal(doc.querySelector('[data-testid="loadout-summary-loaded"]')!.textContent?.trim(), "00 shadowed");
  assert.ok(!doc.querySelector('[data-testid="loadout-summary-loaded"]')!.textContent?.includes("dup"));
  assert.match(doc.querySelector('[data-testid="loadout-agent-tab:codex"]')!.textContent!, /0 · ~0 tok/);
  assert.match(doc.querySelector('[data-testid="loadout-kind-filter:hook"]')!.textContent!, /0 · 0 B cfg/);

  const notifRows = hookRows().filter((r) => r.getAttribute("data-testid") === "loadout-entry:hook:Notification · echo");
  const preRows = hookRows().filter((r) => r.getAttribute("data-testid") === "loadout-entry:hook:pre_tool_use (Bash) · echo");
  const paddedRows = hookRows().filter((r) => r.getAttribute("data-testid") === "loadout-entry:hook: PreToolUse  (Write) · echo");
  assert.equal(notifRows.length, 2);
  assert.equal(preRows.length, 1);
  assert.equal(paddedRows.length, 1);
  for (const row of notifRows) {
    assert.equal(row.getAttribute("data-resolution"), "disabled");
    assert.match(row.textContent!, /Codex ignores Notification in settings/);
    assert.doesNotMatch(row.textContent!, /Duplicate|Active/);
  }
  assert.equal(preRows[0].getAttribute("data-resolution"), "disabled");
  assert.match(preRows[0].textContent!, /Codex ignores pre_tool_use in settings/);
  assert.doesNotMatch(preRows[0].textContent!, /PreToolUse|Duplicate|Active/);
  assert.equal(paddedRows[0].getAttribute("data-resolution"), "disabled");
  assert.ok(paddedRows[0].textContent!.includes('Codex ignores " PreToolUse " in settings'));
  assert.doesNotMatch(paddedRows[0].textContent!, /Duplicate|Active/);

  // Alternate empty and non-empty filters so every click triggers an observable row-count change.
  filterButton("Loaded (0)")!.click();
  await waitForDom(doc, "Loaded filter is empty for ignored Codex events", () => hookRows().length === 0);
  filterButton("Disabled (4)")!.click();
  await waitForDom(doc, "Disabled filter shows all 4 ignored Codex hooks", () => hookRows().length === 4);
  filterButton("Shadow / Dup (0)")!.click();
  await waitForDom(doc, "Shadow / Dup filter is empty for ignored Codex events", () => hookRows().length === 0);
  filterButton("All")!.click();
  await waitForDom(doc, "All filter shows 4 rows again", () => hookRows().length === 4);

  // Switch to two Stop hooks (an event Codex runs) and reload Loadout preview.
  fs.writeFileSync(
    codexHooksFile,
    JSON.stringify({
      hooks: {
        Stop: [
          { hooks: [{ type: "command", command: "echo stop-guard" }] },
          { hooks: [{ type: "command", command: "echo stop-guard" }] },
        ],
      },
    }, null, 2),
    "utf8",
  );
  doc.querySelector<HTMLButtonElement>('[aria-label="Reload loadout preview"]')!.click();
  await waitForDom(doc, "Codex panel reloads with 2 Stop rows", () =>
    hookRows().length === 2 && hookRows().every((r) => r.getAttribute("data-testid") === "loadout-entry:hook:Stop · echo"),
  );
  assert.ok(doc.querySelector('[data-testid="loadout-summary-loaded"]')!.textContent?.includes("1 dup"));
  assert.deepEqual(hookRows().map((r) => r.getAttribute("data-resolution")).sort(), ["active", "duplicate"]);
  filterButton("Shadow / Dup (1)")!.click();
  await waitForDom(doc, "Shadow / Dup filter shows 1 duplicate Stop hook", () => hookRows().length === 1);
  assert.equal(hookRows()[0].getAttribute("data-resolution"), "duplicate");
});

test("Loadout view marks an Antigravity copy without a manifest Disabled and counts it Duplicate only once a loaded manifest is present", async (t) => {
  const { dir, doc, nav, requests } = await setup(t);
  const bin = path.join(dir, "stand-in-bin");
  writeExecutableStandIn(bin, "echo");
  const restorePath = scopeExecutableSearch(bin);
  t.after(restorePath);

  const packDir = path.join(dir, "guard");
  fs.mkdirSync(path.join(packDir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(packDir, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard", version: "1.0.0" }), "utf8");
  fs.writeFileSync(
    path.join(packDir, "hooks", "hooks.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] }] } }),
    "utf8",
  );
  const added = requests["packdeck.add"]({ source: packDir, folders: [] }) as { id: string };
  const [hook] = requests["packdeck.hooks.list"]({ sourceKind: "library" }).filter((h) => h.packId === added.id);
  requests["packdeck.part.allow"]({ id: hook.id, hash: hook.approvalHash! });
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: added.id });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });

  const copy = path.join(dir, "gemini", "plugins", "pd-work");
  fs.cpSync(path.join(dir, "packdeck", "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });
  const original = JSON.parse(fs.readFileSync(path.join(copy, "hooks.json"), "utf8"));
  const [hookId] = Object.keys(original);
  const command: string = original[hookId].PreToolUse[0].hooks[0].command;
  fs.writeFileSync(
    path.join(dir, "gemini", "hooks.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command }] }] } }),
    "utf8",
  );
  fs.rmSync(path.join(copy, "plugin.json"), { force: true });
  fs.writeFileSync(path.join(dir, "gemini", "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: true } } }), "utf8");

  nav("settings");
  await waitForDom(doc, "Loadout view switch renders", () => doc.querySelector('[aria-label="Loadout view"]'));
  doc.querySelector<HTMLElement>('[aria-label="Loadout view"]')!.click();
  await waitForDom(doc, "Loadout nav appears", () => Boolean(doc.querySelector('[data-focus-key="nav:loadout"]')));
  nav("loadout");
  await waitForDom(doc, "Antigravity tab appears", () => doc.querySelector('[data-testid="loadout-agent-tab:antigravity"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="loadout-agent-tab:antigravity"]')!.click();
  await waitForDom(doc, "Antigravity panel renders copy row", () =>
    Boolean(doc.querySelector('[data-testid="loadout-agent-panel:antigravity"]')) &&
    doc.querySelectorAll('[data-testid^="loadout-entry:hook:"]').length === 3,
  );

  const hookRows = () => [...doc.querySelectorAll('[data-testid^="loadout-entry:hook:"]')];
  const copyRow = () => hookRows().find((row) => row.textContent?.includes("gemini/plugins/pd-work/hooks.json"))!;
  assert.ok(!doc.querySelector('[data-testid="loadout-summary-loaded"]')!.textContent?.includes("dup"));
  assert.match(doc.querySelector('[data-testid="loadout-agent-panel:antigravity"]')!.textContent!, /All \(1\)/);
  assert.equal(copyRow().getAttribute("data-resolution"), "disabled");
  assert.match(copyRow().textContent!, /No Antigravity plugin manifest in this folder/);

  // Object { enabled: true } in config.json overrides disabled: true in the manifest.
  fs.writeFileSync(path.join(copy, "plugin.json"), JSON.stringify({ name: "pd-work", disabled: true }), "utf8");
  doc.querySelector<HTMLButtonElement>('[aria-label="Reload loadout preview"]')!.click();
  await waitForDom(doc, "Antigravity copy switches to duplicate after valid manifest", () =>
    copyRow().getAttribute("data-resolution") === "duplicate",
  );
  assert.ok(doc.querySelector('[data-testid="loadout-summary-loaded"]')!.textContent?.includes("1 dup"));
  assert.match(doc.querySelector('[data-testid="loadout-agent-panel:antigravity"]')!.textContent!, /All \(2\)/);
  assert.match(copyRow().textContent!, /Both hooks may run/);
});

// Intent: when Codex refuses ~/.codex/hooks.json as a whole, the Loadout page must show its hooks as Disabled
// with the file-level reason and zero loaded/duplicate counts, while keeping Active and Duplicate for a valid file.
test("Loadout view marks hooks from a refused Codex hooks.json Disabled with the file reason and zero loaded/duplicate counts while keeping valid file duplicates", async (t) => {
  const { dir, doc, nav } = await setup(t, undefined, (root) => {
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.codex, { recursive: true });
    return { homes };
  });
  const bin = path.join(dir, "stand-in-bin");
  writeExecutableStandIn(bin, "echo");
  const restorePath = scopeExecutableSearch(bin);
  t.after(restorePath);

  const codexHooksFile = path.join(dir, ".codex", "hooks.json");
  fs.writeFileSync(
    codexHooksFile,
    JSON.stringify({
      $schema: "https://example.com/hooks.json",
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "echo refused-guard" }] },
          { matcher: "Bash", hooks: [{ type: "command", command: "echo refused-guard" }] },
          { hooks: null },
        ],
      },
    }, null, 2),
    "utf8",
  );

  nav("settings");
  await waitForDom(doc, "Loadout view switch renders", () => doc.querySelector('[aria-label="Loadout view"]'));
  doc.querySelector<HTMLElement>('[aria-label="Loadout view"]')!.click();
  await waitForDom(doc, "Loadout nav appears", () => Boolean(doc.querySelector('[data-focus-key="nav:loadout"]')));
  nav("loadout");
  await waitForDom(doc, "Codex tab appears", () => doc.querySelector('[data-testid="loadout-agent-tab:codex"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="loadout-agent-tab:codex"]')!.click();
  await waitForDom(doc, "Codex panel renders 2 refused hook rows", () =>
    Boolean(doc.querySelector('[data-testid="loadout-agent-panel:codex"]')) &&
    doc.querySelectorAll('[data-testid^="loadout-entry:hook:"]').length === 2,
  );

  const hookRows = () => [...doc.querySelectorAll('[data-testid^="loadout-entry:hook:"]')];
  assert.equal(doc.querySelector('[data-testid="loadout-summary-loaded"]')!.textContent?.trim(), "00 shadowed");
  assert.ok(!doc.querySelector('[data-testid="loadout-summary-loaded"]')!.textContent?.includes("dup"));
  for (const row of hookRows()) {
    assert.equal(row.getAttribute("data-resolution"), "disabled");
    assert.ok(row.textContent!.includes(`Codex could not read ${codexHooksFile}`), `row names refused file: ${row.textContent}`);
    assert.doesNotMatch(row.textContent!, /Duplicate|Active|ignores PreToolUse/);
  }

  // Control: fix the file and reload Loadout preview -> Active and Duplicate return.
  fs.writeFileSync(
    codexHooksFile,
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "echo refused-guard" }] },
          { matcher: "Bash", hooks: [{ type: "command", command: "echo refused-guard" }] },
        ],
      },
    }, null, 2),
    "utf8",
  );
  doc.querySelector<HTMLButtonElement>('[aria-label="Reload loadout preview"]')!.click();
  await waitForDom(doc, "Codex panel reloads with active and duplicate rows", () =>
    hookRows().length === 2 && hookRows().some((r) => r.getAttribute("data-resolution") === "duplicate"),
  );
  assert.ok(doc.querySelector('[data-testid="loadout-summary-loaded"]')!.textContent?.includes("1 dup"));
  assert.deepEqual(hookRows().map((r) => r.getAttribute("data-resolution")).sort(), ["active", "duplicate"]);
});

test("Loadout view Antigravity tab excludes undelivered profile parts and shows installed copy parts and verified switch delta", async (t) => {
  const { dir, doc, nav, requests } = await setup(t);
  const packDir = path.join(dir, "team");
  const write = (file: string, content: string | object) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n", "utf8");
  };
  const skillDoc = (name: string, desc: string) => `---\nname: ${name}\ndescription: ${desc}\n---\n\n${desc}.\n`;
  write(path.join(packDir, ".claude-plugin", "plugin.json"), { name: "team", version: "1.0.0" });
  write(path.join(packDir, "skills", "checklist", "SKILL.md"), skillDoc("checklist", "Prepare a release"));
  write(path.join(packDir, "commands", "ship.md"), "---\ndescription: Check the version\n---\nReview notes.\n");
  write(path.join(packDir, "agents", "editor.md"), skillDoc("editor", "Review the draft"));
  write(path.join(packDir, ".mcp.json"), {
    mcpServers: {
      issues: { type: "http", url: "https://issues.example.test/api" },
      pending: { type: "http", url: "https://pending.example.test/api" },
    },
  });

  const added = requests["packdeck.add"]({ source: packDir, folders: [] }) as { id: string };
  const issues = requests["packdeck.mcp.list"]({ sourceKind: "library" }).find((s) => s.name === "issues")!;
  requests["packdeck.part.allow"]({ id: issues.id, hash: issues.approvalHash! });
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: added.id });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });

  nav("settings");
  await waitForDom(doc, "Loadout view switch renders", () => doc.querySelector('[aria-label="Loadout view"]'));
  doc.querySelector<HTMLElement>('[aria-label="Loadout view"]')!.click();
  await waitForDom(doc, "Loadout nav appears", () => Boolean(doc.querySelector('[data-focus-key="nav:loadout"]')));
  nav("loadout");
  await waitForDom(doc, "Antigravity tab appears", () => doc.querySelector('[data-testid="loadout-agent-tab:antigravity"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="loadout-agent-tab:antigravity"]')!.click();
  await waitForDom(doc, "Antigravity panel renders", () => doc.querySelector('[data-testid="loadout-agent-panel:antigravity"]'));

  const entries = () => [...doc.querySelectorAll('[data-testid^="loadout-entry:"]')];
  const impact = () => doc.querySelector('[data-testid="loadout-impact:Work"]')?.textContent ?? "";
  const reload = () => doc.querySelector<HTMLButtonElement>('[aria-label="Reload loadout preview"]')!.click();

  assert.equal(entries().length, 0);
  assert.equal(doc.querySelector('[data-testid="loadout-agent-tokens"]')?.textContent, "~0 tok");
  assert.match(impact(), /0 items/);
  assert.match(impact(), /No net change/);
  assert.match(doc.querySelector('[data-testid="loadout-agent-panel:antigravity"]')!.textContent!, /All \(0\)/);

  const copyDir = path.join(dir, "gemini", "plugins", "pd-work");
  const configPath = path.join(dir, "gemini", "config.json");
  write(path.join(copyDir, "plugin.json"), { name: "pd-work", version: "0.0.0", skills: ["./skills/", "./command-skills/"] });
  write(path.join(copyDir, "skills", "archive", "SKILL.md"), skillDoc("archive", "Find archived specifications"));
  write(path.join(copyDir, "command-skills", "audit", "SKILL.md"), skillDoc("audit", "Check a report"));
  write(path.join(copyDir, "agents", "scribe.md"), skillDoc("scribe", "Summarise a meeting"));
  write(path.join(copyDir, "mcp_config.json"), {
    mcpServers: {
      notes: { url: "https://notes.example.test/PRIVATE", headers: { Authorization: "PRIVATE" } },
      cli: { command: "node credentials/INLINE_PRIVATE" },
      flag: { command: "--token=tenant/FLAG_PRIVATE" },
    },
  });
  write(configPath, { plugins: { "pd-work": { enabled: true } } });

  reload();
  await waitForDom(doc, "Installed copy renders 6 active rows", () => entries().length === 6);
  assert.deepEqual(
    entries().map((row) => [row.getAttribute("data-testid"), row.getAttribute("data-resolution")]),
    [
      ["loadout-entry:skill:archive", "active"],
      ["loadout-entry:skill:audit", "active"],
      ["loadout-entry:agent:scribe", "active"],
      ["loadout-entry:mcp:cli", "active"],
      ["loadout-entry:mcp:flag", "active"],
      ["loadout-entry:mcp:notes", "active"],
    ],
  );
  assert.ok(!doc.body.textContent!.includes("PRIVATE"));
  assert.ok(!doc.body.textContent!.includes("INLINE_PRIVATE"));
  assert.ok(!doc.body.textContent!.includes("FLAG_PRIVATE"));
  assert.match(impact(), /0 items/);
  assert.match(impact(), /No net change/);

  write(configPath, { plugins: { "pd-work": { enabled: false } } });
  reload();
  await waitForDom(doc, "Disabled copy updates rows to disabled", () =>
    entries().length === 6 && entries().every((row) => row.getAttribute("data-resolution") === "disabled"),
  );
  assert.equal(doc.querySelector('[data-testid="loadout-agent-tokens"]')?.textContent, "~0 tok");
  const loadedBtn = [...doc.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Loaded (0)")!;
  loadedBtn.click();
  await waitForDom(doc, "Loaded filter hides disabled copy rows", () => entries().length === 0);

  write(configPath, { plugins: { "pd-work": { enabled: true } } });
  const packdeckHome = path.join(dir, "packdeck");
  const { key, custody } = grokCustodyOf(packdeckHome, copyDir);
  assert.ok(custody);
  saveState(packdeckHome, { ...loadState(packdeckHome), antigravityCopies: { [key]: custody } });
  reload();
  await waitForDom(doc, "Recorded copy previews -6 items", () => impact().includes("-6 items"));
  assert.match(impact(), /-6 removed/);
});
