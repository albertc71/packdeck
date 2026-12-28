import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { denyRead, readsEverything } from "./deny-read.ts";
import { defaultHomes } from "../src/paths.ts";
import { scopeExecutableSearch, scopeHomeFolder, writeExecutableStandIn } from "./executable-stand-in.ts";
import { setup, waitForDom } from "./panel-setup.ts";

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
  const { dir, doc, button, nav } = await setup(t);
  nav("settings");
  await waitForDom(doc, "the Loadout switch", () => doc.querySelector('[aria-label="Loadout view"]'));
  doc.querySelector<HTMLElement>('[aria-label="Loadout view"]')!.click();
  await waitForDom(doc, "Loadout in the sidebar", () => doc.querySelector('[data-focus-key="nav:loadout"]'));

  // Opened again before the test ends, because the scratch folder's cleanup cannot remove a closed folder.
  const reopen = denyRead(path.join(dir, "claude"));
  try {
    nav("skills");
    await waitForDom(doc, "the layouts", () => doc.querySelector('[data-focus-key="skills-layout:matrix"]'));
    doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-layout:matrix"]')!.click();
    button("Refresh").click();
    const column = (id: string) => doc.querySelector(`[data-testid="coverage-matrix"] th[data-matrix-harness="${id}"]`);
    await waitForDom(doc, "the closed agent's column", () => column("claude")?.textContent?.includes("Can't open"));
    assert.equal(column("claude")!.getAttribute("title"), "Claude Code (Packdeck cannot open its folder)");
    assert.equal(column("codex")!.getAttribute("title"), "Codex (detected)");
    assert.deepEqual([...new Set([...doc.querySelectorAll('[data-matrix-cell$="::claude"]')].map((cell) => cell.getAttribute("title")))], ["Unknown: Packdeck can't open Claude Code's folder"]);
    doc.querySelector<HTMLButtonElement>('[data-testid="matrix-show-all-agents"]')!.click();
    await waitForDom(doc, "an agent that is not here", () => column("cursor"));
    const absent = [...doc.querySelectorAll('th[data-matrix-harness]')].filter((head) => head.textContent?.includes("Not found")).length;
    doc.querySelector<HTMLButtonElement>('[data-testid="matrix-show-all-agents"]')!.click();
    await waitForDom(doc, "only the agents here", () => !column("cursor"));
    assert.equal(doc.querySelector('[data-testid="matrix-show-all-agents"]')!.textContent, `Show all agents (+${absent})`);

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
  const { dir, doc, button, nav } = await setup(t);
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
    button("Refresh").click();
    await waitForDom(doc, "the closed agent folder", agents);
    assert.match(agents(), /switches, All off and Restore still work for your other agents/);
    reopen.push(denyRead(reviewer));
    button("Refresh").click();
    await waitForDom(doc, "the closed subagent folder", subagents);
    assert.match(subagents(), /Skill and profile switches, All off and Restore still work for everything outside it and change nothing in it until you can open it again/);
    assert.match(agents(), /switches, All off and Restore still work for your other agents/);
  } finally {
    for (const open of reopen) open();
  }
});

// Intent: Loadout view shows an Antigravity pack hook with Antigravity's tool name and marks it Duplicate
// against run_command in Antigravity's settings, not against Bash.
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
  assert.ok(doc.querySelector('[data-testid="loadout-summary-loaded"]')!.textContent?.includes("1 dup"));
  const runCmdRows = hookRows();
  const profileDupRow = runCmdRows.find((row) => row.textContent?.includes("profile:Work"));
  const installedRunCmdRow = runCmdRows.find((row) => row.textContent?.includes("gemini/hooks.json"));
  assert.ok(profileDupRow);
  assert.ok(installedRunCmdRow);
  assert.equal(profileDupRow.getAttribute("data-testid"), "loadout-entry:hook:PreToolUse (run_command) · echo");
  assert.equal(profileDupRow.getAttribute("data-resolution"), "duplicate");
  assert.ok(profileDupRow.textContent?.includes("gemini/hooks.json"));
  assert.equal(installedRunCmdRow.getAttribute("data-resolution"), "active");

  writeAgyMatcher("Bash");
  doc.querySelector<HTMLButtonElement>('[aria-label="Reload loadout preview"]')!.click();
  await waitForDom(doc, "Antigravity panel reloads with Bash settings hook", () =>
    hookRows().some((row) => row.textContent?.includes("gemini/hooks.json") && row.getAttribute("data-testid") === "loadout-entry:hook:PreToolUse (Bash) · echo"),
  );

  assert.ok(!doc.querySelector('[data-testid="loadout-summary-loaded"]')!.textContent?.includes("dup"));
  const bashRows = hookRows();
  const profileActiveRow = bashRows.find((row) => row.textContent?.includes("profile:Work"));
  const installedBashRow = bashRows.find((row) => row.textContent?.includes("gemini/hooks.json"));
  assert.ok(profileActiveRow);
  assert.ok(installedBashRow);
  assert.equal(profileActiveRow.getAttribute("data-testid"), "loadout-entry:hook:PreToolUse (run_command) · echo");
  assert.equal(profileActiveRow.getAttribute("data-resolution"), "active");
  assert.equal(installedBashRow.getAttribute("data-resolution"), "active");
});

// Intent: Loadout view marks a hook repeated with ~/ and its full home path as Duplicate and counts it in
// the duplicate filter, while keeping a quoted tilde separate.
test("Loadout view marks matching ~/ and full-path hooks Duplicate, counts them in Shadow / Dup, and leaves quoted tilde Active", { skip: process.platform === "win32" && "tests POSIX ~/ expansion" }, async (t) => {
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
  fs.writeFileSync(
    path.join(claudeDir, "settings.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "sh ~/hooks/check.sh --strict" }] },
          { matcher: "Write", hooks: [{ type: "command", command: `echo "${dir}/notes.txt"` }] },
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
});

// Intent: Loadout view keeps two packs' different hook scripts Active even when they share a relative path,
// and marks Duplicate (runs twice) only when both packs start identical script bytes with identical arguments.
test("Loadout view separates two packs' different hook scripts at the same path and marks identical-bytes scripts Duplicate", async (t) => {
  const { dir, doc, nav, requests } = await setup(t, undefined, (root) => {
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.claude, { recursive: true });
    return { homes };
  });
  const bin = path.join(dir, "stand-in-bin");
  for (const name of ["sh", "node"]) writeExecutableStandIn(bin, name);
  const restorePath = scopeExecutableSearch(bin);
  t.after(restorePath);

  const ROOT = "${CLAUDE_PLUGIN_ROOT}";
  const writeExec = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { encoding: "utf8", mode: 0o755 });
  };
  const makePack = (name: string, hooks: Record<string, unknown[]>, files: Record<string, string>) => {
    const packDir = path.join(dir, name);
    writeExec(path.join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version: "1.0.0" }, null, 2));
    writeExec(path.join(packDir, "hooks", "hooks.json"), JSON.stringify({ hooks }, null, 2));
    for (const [rel, content] of Object.entries(files)) writeExec(path.join(packDir, rel), content);
    return requests["packdeck.add"]({ source: packDir, folders: [] }) as { id: string };
  };

  const sameScript = "#!/bin/sh\n# shared hook\nexit 0\n";
  const a = makePack(
    "pack-alpha",
    {
      SessionStart: [{ hooks: [{ type: "command", command: `"${ROOT}/hooks/session-start.sh"` }] }],
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: `node "${ROOT}/hooks/guard.mjs" --token SECRET_UI_ARG_VAL` }] },
        { matcher: "Write", hooks: [{ type: "command", command: `"${ROOT}/hooks/same-a.sh" --strict` }] },
        { matcher: "Read", hooks: [{ type: "command", command: `"${ROOT}/hooks/arg-check.sh" --strict` }] },
      ],
    },
    {
      "hooks/session-start.sh": "#!/bin/sh\n# SECRET_UI_ALPHA_BODY\nexit 0\n",
      "hooks/guard.mjs": "// SECRET_UI_ALPHA_BODY\nprocess.exit(0);\n",
      "hooks/same-a.sh": sameScript,
      "hooks/arg-check.sh": sameScript,
    },
  );
  const b = makePack(
    "pack-beta",
    {
      SessionStart: [{ hooks: [{ type: "command", command: `"${ROOT}/hooks/session-start.sh"` }] }],
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: `node "${ROOT}/hooks/guard.mjs" --token SECRET_UI_ARG_VAL` }] },
        { matcher: "Write", hooks: [{ type: "command", command: `"${ROOT}/scripts/same-b.sh" --strict` }] },
        { matcher: "Read", hooks: [{ type: "command", command: `"${ROOT}/hooks/arg-check.sh" --loose` }] },
      ],
    },
    {
      "hooks/session-start.sh": "#!/bin/sh\n# SECRET_UI_BETA_BODY\nexit 0\n",
      "hooks/guard.mjs": "// SECRET_UI_BETA_BODY\nprocess.exit(0);\n",
      "scripts/same-b.sh": sameScript,
      "hooks/arg-check.sh": sameScript,
    },
  );
  for (const h of requests["packdeck.hooks.list"]({ sourceKind: "library" })) {
    assert.equal(h.refused, null, `unexpected refusal on ${h.command}: ${h.refused}`);
    requests["packdeck.part.allow"]({ id: h.id, hash: h.approvalHash! });
  }
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: a.id });
  requests["packdeck.profile.add"]({ name: "Work", pack: b.id });
  requests["packdeck.profile.switch"]({ name: "Work", enabled: true });

  nav("settings");
  await waitForDom(doc, "Loadout view switch renders", () => doc.querySelector('[aria-label="Loadout view"]'));
  doc.querySelector<HTMLElement>('[aria-label="Loadout view"]')!.click();
  await waitForDom(doc, "Loadout nav appears", () => Boolean(doc.querySelector('[data-focus-key="nav:loadout"]')));
  nav("loadout");
  await waitForDom(doc, "Claude Code tab renders", () => doc.querySelector('[data-testid="loadout-agent-tab:claude"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="loadout-agent-tab:claude"]')!.click();
  await waitForDom(doc, "Claude Code panel renders all 8 hook rows", () =>
    Boolean(doc.querySelector('[data-testid="loadout-agent-panel:claude"]')) &&
    doc.querySelectorAll('[data-testid^="loadout-entry:hook:"]').length === 8,
  );

  const bodyText = doc.body.textContent ?? "";
  for (const secret of ["SECRET_UI_ALPHA_BODY", "SECRET_UI_BETA_BODY", "SECRET_UI_ARG_VAL"]) {
    assert.ok(!bodyText.includes(secret), `Loadout DOM must redact ${secret}`);
  }
  // All 4 profile-capable agents (Claude Code, Codex, Grok Build, Antigravity) have 1 duplicate each = 4 dup total.
  assert.ok(doc.querySelector('[data-testid="loadout-summary-loaded"]')!.textContent?.includes("4 dup"));

  const hookRows = () => [...doc.querySelectorAll('[data-testid^="loadout-entry:hook:"]')];
  const byTestId = (id: string) => hookRows().filter((r) => r.getAttribute("data-testid") === id);
  assert.deepEqual(byTestId("loadout-entry:hook:SessionStart · session-start.sh").map((r) => r.getAttribute("data-resolution")), ["active", "active"]);
  assert.deepEqual(byTestId("loadout-entry:hook:PreToolUse (Bash) · node").map((r) => r.getAttribute("data-resolution")), ["active", "active"]);
  assert.deepEqual(byTestId("loadout-entry:hook:PreToolUse (Read) · arg-check.sh").map((r) => r.getAttribute("data-resolution")), ["active", "active"]);

  const writeRows = hookRows().filter((r) => r.getAttribute("data-testid")?.startsWith("loadout-entry:hook:PreToolUse (Write)"));
  assert.equal(writeRows.length, 2);
  assert.deepEqual(writeRows.map((r) => r.getAttribute("data-resolution")).sort(), ["active", "duplicate"]);
  const dupRow = writeRows.find((r) => r.getAttribute("data-resolution") === "duplicate")!;
  assert.match(dupRow.textContent ?? "", /runs twice/);
  assert.match(dupRow.textContent ?? "", /pack-alpha/);

  const dupFilter = [...doc.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === "Shadow / Dup (1)");
  assert.ok(dupFilter, "Shadow / Dup (1) filter button must render");
  dupFilter.click();
  await waitForDom(doc, "Shadow / Dup filter shows only the 1 genuine duplicate row", () => hookRows().length === 1);
  assert.equal(hookRows()[0].getAttribute("data-testid"), "loadout-entry:hook:PreToolUse (Write) · same-b.sh");
  assert.equal(hookRows()[0].getAttribute("data-resolution"), "duplicate");
});
