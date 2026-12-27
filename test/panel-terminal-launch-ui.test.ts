// Panel JSDOM interaction tests for "Test in terminal" buttons on Skill cards/rows,
// Agent cards/rows, Skill Inspector, Agent Inspector, and the TerminalLaunchDialog flow
// (8 harness CLIs, detected vs absent Copy fallback, workspace validation + Browse picker,
// editable prompt/command sync + Reset, and detached stand-in native terminal launch).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv } from "../src/paths.ts";
import { TERMINAL_HARNESSES } from "../src/terminal-command.ts";
import { panelWindow, tick, waitForDom } from "./panel-setup.ts";
import { assertLaunch, launchFolder, macos, makeCli, standInTerminal, windows } from "./terminal-stand-ins.ts";

async function setupTerminalPanel(
  t: test.TestContext,
  opts: { detectedClis?: string[]; localBinClis?: string[]; includeTerminal?: boolean } = {},
) {
  const { dir, dom, mount } = panelWindow(t);
  const detectedClis = opts.detectedClis ?? ["grok", "claude", "codex", "agy", "pi"];
  const localBinClis = opts.localBinClis ?? [];
  const includeTerminal = opts.includeTerminal ?? true;

  // Apart from the panel's folder, whose removal does not wait for Windows to let go of what a launch touched.
  const launches = launchFolder(t, "packdeck-panel-launch-");
  const binDir = path.join(launches, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  for (const bin of detectedClis) makeCli(binDir, bin);
  const localBin = path.join(dir, ".local", "bin");
  for (const bin of localBinClis) makeCli(localBin, bin);

  const launchLog = path.join(launches, "launch-log.json");
  const terminalEnv = includeTerminal ? standInTerminal(binDir, launchLog) : {};

  const workspace = path.join(launches, "my-workspace");
  const pickedWorkspace = path.join(launches, "picked-workspace");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(pickedWorkspace, { recursive: true });

  const claudeHome = path.join(dir, ".claude");
  const codexHome = path.join(dir, ".codex");
  const geminiHome = path.join(dir, ".gemini", "config");
  const grokHome = path.join(dir, ".grok");
  const piHome = path.join(dir, ".pi", "agent");
  const agentsHome = path.join(dir, ".agents");
  const packdeckHome = path.join(dir, ".packdeck");
  for (const folder of [claudeHome, codexHome, geminiHome, grokHome, piHome, agentsHome, packdeckHome]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  fs.writeFileSync(path.join(claudeHome, "settings.json"), JSON.stringify({ enabledPlugins: {} }));
  fs.writeFileSync(path.join(codexHome, "config.toml"), "");
  fs.writeFileSync(path.join(geminiHome, "config.json"), "{}");
  fs.writeFileSync(path.join(geminiHome, "skills.json"), JSON.stringify({ disabledSkills: [] }));
  fs.writeFileSync(path.join(grokHome, "config.toml"), "[skills]\ndisabled = []\n");
  fs.writeFileSync(path.join(piHome, "settings.json"), JSON.stringify({ skills: [] }));

  fs.mkdirSync(path.join(claudeHome, "skills", "ub-mode"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeHome, "skills", "ub-mode", "SKILL.md"),
    "---\nname: ub-mode\ndescription: Concise review mode.\n---\n\n# ub-mode\n",
  );
  fs.mkdirSync(path.join(claudeHome, "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(claudeHome, "agents", "code-reviewer.md"),
    "---\nname: code-reviewer\ndescription: Reviews diffs.\nmodel: claude-sonnet-4-5\ntools:\n  - Read\n---\n\nInspect diffs carefully.\n",
  );

  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    PATH: binDir,
    PACKDECK_CLI_SYSTEM_DIRS: "",
    ...terminalEnv,
    // Windows PowerShell is found in the Windows folder; one without it leaves Windows with no terminal.
    ...(windows && !includeTerminal ? { SystemRoot: path.join(dir, "windows") } : {}),
    PACKDECK_HOME: packdeckHome,
    PACKDECK_CLAUDE_HOME: claudeHome,
    PACKDECK_CODEX_HOME: codexHome,
    PACKDECK_GEMINI_HOME: geminiHome,
    PACKDECK_GROK_HOME: grokHome,
    PACKDECK_PI_HOME: piHome,
    PACKDECK_CLAUDE_SKILLS: path.join(claudeHome, "skills"),
    PACKDECK_AGENTS_SKILLS: path.join(agentsHome, "skills"),
    PACKDECK_GROK_SKILLS: path.join(grokHome, "skills"),
    PACKDECK_CODEX_SKILLS: path.join(codexHome, "skills"),
    PACKDECK_GEMINI_SKILLS: path.join(geminiHome, "skills"),
    PACKDECK_PI_SKILLS: path.join(piHome, "skills"),
    PACKDECK_CURSOR_SKILLS: path.join(dir, "cursor-skills"),
    PACKDECK_CURSOR_SYSTEM_SKILLS: path.join(dir, "cursor-sys-skills"),
    PACKDECK_COPILOT_SKILLS: path.join(dir, "copilot-skills"),
    PACKDECK_KIMI_SKILLS: path.join(dir, "kimi-skills"),
    PACKDECK_KIMI_CODE_SKILLS: path.join(dir, "kimi-code-skills"),
    PACKDECK_CONFIG_AGENTS_SKILLS: path.join(dir, "config-agents-skills"),
    PACKDECK_OPENCODE_SKILLS: path.join(dir, "opencode-skills"),
  };

  const homes = homesFromEnv(env, dir);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false, crewEnv: env });
  const handlers = createPanelRequests(engine);
  handlers["packdeck.scan"]();

  const copied: string[] = [];
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => { copied.push(text); },
    },
  });
  let pickerCalls = 0;
  (dom.window as unknown as Record<string, unknown>).packdeckPickDirectory = async () => {
    pickerCalls += 1;
    return pickedWorkspace;
  };

  // Each launch request as it is sent, so a second one counts even while the first is still starting the terminal.
  const terminalLaunches: Promise<{ pid: number | null }>[] = [];
  mount(async (name, input) => {
    const fn = (handlers as Record<string, (arg: unknown) => unknown>)[name];
    if (!fn) throw new Error(`Unknown request: ${name}`);
    const result = (async () => fn(input))();
    if (name === "packdeck.terminal.launch") terminalLaunches.push(result as Promise<{ pid: number | null }>);
    return result;
  });

  const doc = dom.window.document;
  for (let i = 0; !doc.querySelector("#app[aria-busy=false] #content button"); i += 1) {
    assert.ok(i < 500, "panel renders initial screen");
    await new Promise((r) => setTimeout(r, 2));
  }

  const navSkills = doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:skills"]');
  assert.ok(navSkills, "nav:skills button exists");
  navSkills.click();
  await waitForDom(doc, "skill cards", () => doc.querySelector('[data-focus-key^="skill-terminal:"]'));

  const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const proto = el.tagName === "TEXTAREA"
      ? dom.window.HTMLTextAreaElement.prototype
      : dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    el.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  };

  return { dir, dom, doc, workspace, pickedWorkspace, launchLog, terminalLaunches, copied, type, getPickerCalls: () => pickerCalls };
}

test("Skill card, Compact List, Agent card, and Inspector drawers open Test in terminal dialog with editing, Copy fallback, Browse, and launch", async (t) => {
  const { doc, workspace, pickedWorkspace, launchLog, terminalLaunches, copied, type, getPickerCalls } = await setupTerminalPanel(t);

  // 1. Open from Skill card in Card Grid
  const skillTestBtn = doc.querySelector<HTMLButtonElement>('[data-focus-key^="skill-terminal:"][aria-label="Test ub-mode in terminal"]');
  assert.ok(skillTestBtn, "Skill card should render Test in terminal button");
  skillTestBtn.click();

  await waitForDom(doc, "command input", () => doc.querySelector('[data-testid="terminal-command-input"]'));
  // Verify all 8 harness CLIs are shown with exact detected/absent flags
  for (const id of ["grok", "claude", "codex", "antigravity", "pi"]) {
    const btn = doc.querySelector<HTMLButtonElement>(`[data-testid="terminal-harness:${id}"]`);
    assert.ok(btn, `expected harness button ${id}`);
    assert.equal(btn.dataset.detected, "true");
  }
  for (const id of ["copilot", "kimi", "opencode"]) {
    const btn = doc.querySelector<HTMLButtonElement>(`[data-testid="terminal-harness:${id}"]`);
    assert.ok(btn, `expected harness button ${id}`);
    assert.equal(btn.dataset.detected, "false");
  }

  // 2. Switch to absent CLI (copilot) -> Launch disabled, absent warning shown, Copy command works
  doc.querySelector<HTMLButtonElement>('[data-testid="terminal-harness:copilot"]')!.click();
  await waitForDom(doc, "absent CLI alert", () => doc.querySelector('[data-testid="terminal-cli-absent-alert"]'));
  const launchBtn = doc.querySelector<HTMLButtonElement>('[data-testid="terminal-launch-submit"]')!;
  assert.equal(launchBtn.disabled, true, "Launch must be disabled when selected CLI is absent");
  const cmdInput = doc.querySelector<HTMLTextAreaElement>('[data-testid="terminal-command-input"]')!;
  assert.match(cmdInput.value, /^copilot -i /);

  doc.querySelector<HTMLButtonElement>('[data-testid="terminal-copy-command"]')!.click();
  await tick();
  assert.equal(copied.at(-1), cmdInput.value);

  // 3. Switch back to detected agy (antigravity), edit prompt -> command auto-syncs
  doc.querySelector<HTMLButtonElement>('[data-testid="terminal-harness:antigravity"]')!.click();
  await waitForDom(doc, "agy command", () => doc.querySelector<HTMLTextAreaElement>('[data-testid="terminal-command-input"]')?.value.startsWith("agy -i ") ? true : null);
  const promptInput = doc.querySelector<HTMLTextAreaElement>('[data-testid="terminal-prompt-input"]')!;
  type(promptInput, "Verify ub-mode triggers cleanly");
  await waitForDom(doc, "synced command", () => doc.querySelector<HTMLTextAreaElement>('[data-testid="terminal-command-input"]')?.value.includes("Verify ub-mode triggers cleanly") ? true : null);

  // Direct command edit marks customized and Reset command restores auto-sync
  type(cmdInput, "agy -i 'Edited command'");
  await waitForDom(doc, "reset command btn", () => doc.querySelector('[data-testid="terminal-reset-command"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="terminal-reset-command"]')!.click();
  await waitForDom(doc, "reset synced command", () => doc.querySelector<HTMLTextAreaElement>('[data-testid="terminal-command-input"]')?.value.includes("Verify ub-mode triggers cleanly") ? true : null);

  // 4. Browse button uses native directory picker, invalid cwd disables Launch
  const cwdInput = doc.querySelector<HTMLInputElement>('[data-testid="terminal-cwd-input"]')!;
  type(cwdInput, path.join(workspace, "nonexistent-sub"));
  await waitForDom(doc, "cwd error", () => doc.querySelector('[data-testid="terminal-cwd-error"]'));
  assert.equal(doc.querySelector<HTMLButtonElement>('[data-testid="terminal-launch-submit"]')!.disabled, true);

  doc.querySelector<HTMLButtonElement>('[data-testid="terminal-cwd-browse"]')!.click();
  await waitForDom(doc, "picked cwd", () => doc.querySelector<HTMLInputElement>('[data-testid="terminal-cwd-input"]')?.value === pickedWorkspace ? true : null);
  assert.equal(getPickerCalls(), 1);
  await waitForDom(doc, "launch enabled", () => doc.querySelector<HTMLButtonElement>('[data-testid="terminal-launch-submit"]')?.disabled === false ? true : null);

  // 5. Launch terminal -> spawns detached stand-in terminal and closes dialog.
  // On macOS Packdeck opens iTerm2 or Terminal.app via osascript (ignoring PACKDECK_TERMINAL), so close the dialog
  // without pressing Launch to keep tests off the host terminal and real agy.
  if (macos) {
    const cancel = [...doc.querySelectorAll('[data-testid="terminal-launch-dialog"] button')].find((b) => b.textContent?.trim() === "Cancel") as HTMLButtonElement;
    cancel.click();
    await waitForDom(doc, "dialog closed", () => !doc.querySelector('[data-testid="terminal-launch-dialog"]') ? true : null);
    assert.equal(terminalLaunches.length, 0);
  } else {
    doc.querySelector<HTMLButtonElement>('[data-testid="terminal-launch-submit"]')!.click();
    await waitForDom(doc, "dialog closed", () => !doc.querySelector('[data-testid="terminal-launch-dialog"]') ? true : null);

    assert.equal(terminalLaunches.length, 1, "one submit asked for more than one launch");
    await assertLaunch(launchLog, (await terminalLaunches[0]).pid, pickedWorkspace, "agy -i 'Verify ub-mode triggers cleanly'");
  }

  // 6. Compact List mode also shows Test in terminal button on Skill row
  doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-layout:list"]')!.click();
  await waitForDom(doc, "compact skill test btn", () => doc.querySelector('table [data-focus-key^="skill-terminal:"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-layout:grid"]')!.click();
  await waitForDom(doc, "grid skill test btn", () => doc.querySelector('.skill-card [data-focus-key^="skill-terminal:"]'));

  // 7. Skill Inspector drawer has Test in terminal button outside role="tablist" and keeps Inspector open on Cancel and Escape
  doc.querySelector<HTMLButtonElement>('[data-focus-key^="skill-inspect:"][title="ub-mode"]')!.click();
  await waitForDom(doc, "inspector test btn", () => doc.querySelector('[data-testid="inspector-test-terminal"]'));
  const skillInspBtn = doc.querySelector<HTMLButtonElement>('[data-testid="inspector-test-terminal"]')!;
  assert.ok(!skillInspBtn.closest('[role="tablist"]'), "Test in terminal action button must sit outside role=tablist");
  skillInspBtn.click();
  await waitForDom(doc, "dialog opened from inspector", () => doc.querySelector('[data-testid="terminal-launch-dialog"]'));
  // Close terminal dialog via Escape -> Skill Inspector remains open behind it
  doc.dispatchEvent(new doc.defaultView!.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await waitForDom(doc, "dialog closed via Escape back to inspector", () => !doc.querySelector('[data-testid="terminal-launch-dialog"]') ? true : null);
  assert.ok(doc.querySelector(".inspector-drawer"), "Inspector drawer should stay open after pressing Escape in Test in terminal dialog");
  // Reopen and close via Cancel -> Skill Inspector still stays open
  skillInspBtn.click();
  await waitForDom(doc, "dialog reopened from inspector", () => doc.querySelector('[data-testid="terminal-launch-dialog"]'));
  const cancelBtn = [...doc.querySelectorAll('[data-testid="terminal-launch-dialog"] button')].find((b) => b.textContent?.trim() === "Cancel") as HTMLButtonElement;
  cancelBtn.click();
  await waitForDom(doc, "dialog closed back to inspector", () => !doc.querySelector('[data-testid="terminal-launch-dialog"]') ? true : null);
  assert.ok(doc.querySelector(".inspector-drawer"), "Inspector drawer should stay open after closing Test in terminal dialog");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="close-inspector"]')!.click();
  await waitForDom(doc, "inspector closed", () => !doc.querySelector(".inspector-drawer") ? true : null);

  // 8. Agents view (Agent card + Agent Inspector) also exposes Test in terminal outside role="tablist"
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:agents"]')!.click();
  await waitForDom(doc, "agent card test btn", () => doc.querySelector('[data-focus-key^="agent-terminal:"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key^="agent-inspect:"][title="code-reviewer"]')!.click();
  await waitForDom(doc, "agent overview", () => doc.querySelector('[data-testid="agent-overview"]'));
  const agentInspTerm = doc.querySelector<HTMLButtonElement>('[data-testid="inspector-test-terminal"]');
  assert.ok(agentInspTerm, "Agent Inspector should render Test in terminal button");
  assert.ok(!agentInspTerm.closest('[role="tablist"]'), "Agent Inspector Test in terminal button must sit outside role=tablist");
  agentInspTerm.click();
  await waitForDom(doc, "agent prompt prefilled", () => doc.querySelector<HTMLTextAreaElement>('[data-testid="terminal-prompt-input"]')?.value.includes("code-reviewer") ? true : null);

  // Close terminal dialog and Agent Inspector
  const closeTerm = [...doc.querySelectorAll('[data-testid="terminal-launch-dialog"] button')].find((b) => b.textContent?.trim() === "Cancel") as HTMLButtonElement;
  closeTerm.click();
  await waitForDom(doc, "agent terminal closed", () => !doc.querySelector('[data-testid="terminal-launch-dialog"]') ? true : null);
  doc.querySelector<HTMLButtonElement>('[data-focus-key="close-inspector"]')!.click();
  await waitForDom(doc, "agent inspector closed", () => !doc.querySelector(".inspector-drawer") ? true : null);
  assert.equal(terminalLaunches.length, macos ? 0 : 1, "a later dialog launched the terminal");
});

test("Unsaved staged draft opened in Skill Inspector hides Test in terminal button", async (t) => {
  const { dir, doc } = await setupTerminalPanel(t);
  const draftFolder = path.join(dir, "draft-src");
  fs.mkdirSync(path.join(draftFolder, "skills", "draft-only"), { recursive: true });
  fs.writeFileSync(
    path.join(draftFolder, "skills", "draft-only", "SKILL.md"),
    "---\nname: draft-only\ndescription: Unsaved draft.\n---\n\n# draft-only\n",
  );
  // Navigate to AI Studio -> Review a folder -> stage draft -> open Files in Inspector
  doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:studio"]')!.click();
  await waitForDom(doc, "studio view", () => doc.querySelector('[data-focus-key="compose:review"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="compose:review"]')!.click();
  await waitForDom(doc, "folder input", () => doc.querySelector('input[placeholder*="GitHub" i], input[placeholder*="folder" i]'));
  const srcInput = doc.querySelector<HTMLInputElement>('input[placeholder*="GitHub" i], input[placeholder*="folder" i]')!;
  const proto = doc.defaultView!.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(srcInput, draftFolder);
  srcInput.dispatchEvent(new doc.defaultView!.Event("input", { bubbles: true }));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="start-thread"]')!.click();
  await waitForDom(doc, "open draft files", () => [...doc.querySelectorAll("#content button")].find((b) => /Open files/i.test(b.textContent ?? "")) ?? null);
  const readBtn = [...doc.querySelectorAll("#content button")].find((b) => /Open files/i.test(b.textContent ?? "")) as HTMLButtonElement;
  readBtn.click();
  await waitForDom(doc, "draft inspector open", () => doc.querySelector(".inspector-drawer"));
  assert.ok(!doc.querySelector('[data-testid="inspector-test-terminal"]'), "unsaved draft Inspector must not show Test in terminal");
});

test("Zero detected CLIs and zero detected terminals still allow preview, edit, and Copy command fallback", async (t) => {
  const { doc, copied } = await setupTerminalPanel(t, { detectedClis: [], includeTerminal: false });

  doc.querySelector<HTMLButtonElement>('[data-focus-key^="skill-terminal:"]')!.click();
  await waitForDom(doc, "absent alert", () => doc.querySelector('[data-testid="terminal-cli-absent-alert"]'));
  // macOS always detects /System/Applications/Utilities/Terminal.app on disk regardless of PATH.
  if (!macos) assert.ok(doc.querySelector('[data-testid="terminal-none-alert"]'));
  assert.equal(doc.querySelector<HTMLButtonElement>('[data-testid="terminal-launch-submit"]')!.disabled, true);

  const cmdInput = doc.querySelector<HTMLTextAreaElement>('[data-testid="terminal-command-input"]')!;
  assert.ok(cmdInput.value.length > 0);
  doc.querySelector<HTMLButtonElement>('[data-testid="terminal-copy-command"]')!.click();
  await tick();
  assert.equal(copied.at(-1), cmdInput.value);
});

// Intent: the first render after a Test in terminal switch must show the selected agent’s hint, without a gap.
test("Skill installation hints follow the selected terminal agent immediately", async (t) => {
  const { doc } = await setupTerminalPanel(t, { detectedClis: TERMINAL_HARNESSES.map((item) => item.binary) });
  doc.querySelector<HTMLButtonElement>('[data-focus-key^="skill-terminal:"]')!.click();
  await waitForDom(doc, "terminal agent choices", () => doc.querySelector('[data-testid="terminal-command-input"]'));

  const launch = doc.querySelector<HTMLButtonElement>('[data-testid="terminal-launch-submit"]')!;
  const select = async (id: string) => {
    const button = doc.querySelector<HTMLButtonElement>(`[data-testid="terminal-harness:${id}"]`)!;
    button.click();
    await waitForDom(doc, `${id} selected`, () => button.getAttribute("aria-checked") === "true");
  };

  // Every CLI is available, so Launch distinguishes a settled source preview from the first render after a switch.
  for (const from of TERMINAL_HARNESSES) {
    for (const to of TERMINAL_HARNESSES) {
      if (from.id === to.id) continue;
      await select(from.id);
      await waitForDom(doc, `${from.label} preview`, () => !launch.disabled);
      await select(to.id);
      const shown = doc.querySelector('[data-testid="terminal-inactive-hint"]')?.textContent;
      const context = `${from.id} to ${to.id}: ${shown ?? "no hint"}`;
      // Only Claude and Grok among the configured agents read the fixture’s Claude skill folder.
      if (to.id === "claude" || to.id === "grok") assert.equal(shown, undefined, context);
      else assert.ok(shown?.endsWith(`not ${to.label}.`), context);
    }
  }
});

// Intent: Test in terminal dialog detects an agent installed in ~/.local/bin even when PATH omits it.
test("Test in terminal dialog detects ~/.local/bin agents when PATH is short", { skip: windows && "POSIX fallback folders" }, async (t) => {
  const { dir, doc } = await setupTerminalPanel(t, { detectedClis: [], localBinClis: ["agy"], includeTerminal: true });

  doc.querySelector<HTMLButtonElement>('[data-focus-key^="skill-terminal:"]')!.click();
  await waitForDom(doc, "agy detected status", () => doc.querySelector('[data-testid="terminal-cli-status"]'));

  const agyBtn = doc.querySelector<HTMLButtonElement>('[data-testid="terminal-harness:antigravity"]')!;
  assert.equal(agyBtn.dataset.detected, "true");
  assert.equal(doc.querySelector<HTMLButtonElement>('[data-testid="terminal-harness:copilot"]')!.dataset.detected, "false");
  assert.ok(doc.querySelector('[data-testid="terminal-cli-status"]')!.textContent!.includes(path.join(dir, ".local", "bin", "agy")));
  assert.equal(doc.querySelector<HTMLButtonElement>('[data-testid="terminal-launch-submit"]')!.disabled, false);
});
