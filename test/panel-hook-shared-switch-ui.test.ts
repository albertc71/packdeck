// Intent: in the desktop app, every single-agent hook switch (Hooks tab Card Grid & Compact List pills,
// Hook Inspector per-agent switches, Coverage Matrix hook cells, and Hooks single-agent Batch Toolbar) either changes
// only that agent or shows the shared file and every reading agent in a confirmation dialog before writing anything.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { homesFromEnv } from "../src/paths.ts";
import { loadSwitchReceipts } from "../src/store.ts";
import { canLinkFiles } from "./link-swap.ts";
import { panelWindow, waitForDom } from "./panel-setup.ts";
import { scratchFolder } from "./scratch-folder.ts";

const command = (name: string) => ({ type: "command", command: `echo ${name}` });
const bash = (...names: string[]) => `${JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: names.map(command) }] } }, null, 2)}\n`;

async function setupHookPanel(t: import("node:test").TestContext, opts: { withSymlink?: boolean; withCodexPair?: boolean; withTwoPiBundles?: boolean; withCursorHook?: boolean } = {}) {
  const { dir, dom, mount } = panelWindow(t);
  const at = (...parts: string[]) => path.join(dir, ...parts);
  for (const folder of [
    ".claude",
    ".codex",
    ".gemini/config",
    ".grok",
    ".pi/agent/extensions/bundle",
    ".copilot",
    ".kimi",
    ".config/opencode/plugins",
    ".cursor",
    ".agents",
    ".packdeck",
  ]) {
    fs.mkdirSync(at(folder), { recursive: true });
  }

  fs.writeFileSync(at(".claude/settings.json"), bash("guard", "log"), "utf8");
  fs.writeFileSync(at(".codex/hooks.json"), bash("codex"), "utf8");
  fs.writeFileSync(at(".codex/config.toml"), "", "utf8");
  fs.writeFileSync(at(".gemini/config/config.json"), "{}", "utf8");
  fs.writeFileSync(at(".gemini/config/skills.json"), JSON.stringify({ disabledSkills: [] }), "utf8");
  fs.writeFileSync(
    at(".gemini/config/hooks.json"),
    `${JSON.stringify({ style: { PreToolUse: [{ matcher: "*", hooks: [command("style")] }] } }, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(
    at(".grok/config.toml"),
    '[skills]\ndisabled = []\n\n[[hooks.pre_tool_use]]\nname = "grok-check"\nmatcher = "Bash"\ncommand = "echo grok-ok"\n',
    "utf8",
  );
  fs.writeFileSync(at(".agents/hooks.json"), bash("shared"), "utf8");
  if (opts.withCursorHook) {
    fs.writeFileSync(at(".cursor/hooks.json"), `${JSON.stringify({ version: 1, hooks: { beforeShellExecution: [{ command: "echo cursor" }] } }, null, 2)}\n`, "utf8");
  }
  fs.writeFileSync(at(".pi/agent/settings.json"), '{\n  "extensions": []\n}\n', "utf8");
  fs.writeFileSync(at(".config/opencode/plugins/notify.ts"), "export default function () {}\n", "utf8");
  if (opts.withSymlink) {
    fs.symlinkSync(at(".config/opencode/plugins/notify.ts"), at(".pi/agent/extensions/bundle/index.ts"), "file");
  }
  if (opts.withCodexPair) {
    fs.mkdirSync(at(".codex/hooks"), { recursive: true });
    fs.mkdirSync(at(".copilot/hooks"), { recursive: true });
    fs.writeFileSync(at(".codex/hooks/alpha.sh"), "#!/bin/sh\necho alpha\n", "utf8");
    fs.writeFileSync(at(".codex/hooks/beta.sh"), "#!/bin/sh\necho beta\n", "utf8");
    fs.symlinkSync(at(".codex/hooks/alpha.sh"), at(".copilot/hooks/linked.sh"), "file");
  }
  if (opts.withTwoPiBundles) {
    for (const name of ["a.ts", "b.ts", "c.ts", "d.ts"]) {
      fs.writeFileSync(at(`.config/opencode/plugins/${name}`), `export default function ${name[0]}() {}\n`, "utf8");
    }
    fs.mkdirSync(at(".pi/agent/extensions/bundle1"), { recursive: true });
    fs.mkdirSync(at(".pi/agent/extensions/bundle2"), { recursive: true });
    fs.symlinkSync(at(".config/opencode/plugins/a.ts"), at(".pi/agent/extensions/bundle1/index.ts"), "file");
    fs.symlinkSync(at(".config/opencode/plugins/b.ts"), at(".pi/agent/extensions/bundle1/index.js"), "file");
    fs.symlinkSync(at(".config/opencode/plugins/c.ts"), at(".pi/agent/extensions/bundle2/index.ts"), "file");
    fs.symlinkSync(at(".config/opencode/plugins/d.ts"), at(".pi/agent/extensions/bundle2/index.js"), "file");
  }

  const packdeckHome = at(".packdeck");
  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    PACKDECK_HOME: packdeckHome,
    PACKDECK_CLAUDE_HOME: at(".claude"),
    PACKDECK_CODEX_HOME: at(".codex"),
    PACKDECK_GEMINI_HOME: at(".gemini/config"),
    PACKDECK_GROK_HOME: at(".grok"),
    PACKDECK_GROK_SYSTEM_DIR: at("grok-system-absent"),
    PACKDECK_PI_HOME: at(".pi/agent"),
    PACKDECK_COPILOT_HOME: at(".copilot"),
    PACKDECK_KIMI_HOME: at(".kimi"),
    PACKDECK_KIMI_CODE_HOME: at(".kimi-code-absent"),
    PACKDECK_OPENCODE_HOME: at(".config/opencode"),
    PACKDECK_CURSOR_HOME: at(".cursor"),
    PACKDECK_AGENTS_HOME: at(".agents"),
    PACKDECK_CONFIG_AGENTS_SKILLS: at(".config/agents-absent/skills"),
  };
  const homes = homesFromEnv(env, dir);
  const service = openEngine({ home: packdeckHome, homes, allowRoots: [dir], registerWithCli: false, crewEnv: env });
  const requests = createPanelRequests(service);
  mount(async (name, input) => await (requests[name] as (arg: unknown) => unknown)(input));

  const doc = dom.window.document;
  const idle = () => waitForDom(doc, "panel idle", () => doc.querySelector('#app[aria-busy="false"]'));
  await idle();

  doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:skills"]')!.click();
  await idle();
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  await waitForDom(doc, "hook cards rendered", () => doc.querySelector(".hook-card"));
  await idle();

  const findCard = (text: string) =>
    [...doc.querySelectorAll<HTMLElement>(".hook-card")].find((node) => node.textContent?.includes(text))!;
  const findRow = (text: string) =>
    [...doc.querySelectorAll<HTMLTableRowElement>("tr[data-hook-id]")].find((node) => node.textContent?.includes(text))!;
  const dialog = () => doc.querySelector<HTMLElement>('[data-testid="shared-hook-confirm-dialog"]');
  const waitDialog = async () => {
    await waitForDom(doc, "shared hook confirm dialog", () => {
      const el = dialog();
      const busy = doc.querySelector("#app")?.getAttribute("aria-busy");
      return Boolean(el && busy === "false");
    });
    return dialog()!;
  };
  const waitNoDialog = () => waitForDom(doc, "shared hook dialog closed", () => !dialog() && doc.querySelector('#app[aria-busy="false"]'));
  const clickButton = (root: ParentNode, exact: string) => {
    const btn = [...root.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === exact);
    assert.ok(btn, `button "${exact}" exists`);
    btn.click();
  };

  return { dir, at, packdeckHome, doc, dom, requests, idle, findCard, findRow, dialog, waitDialog, waitNoDialog, clickButton };
}

test("Hooks tab Card Grid, Compact List, single-agent-only switches, and main switch obey shared-reader confirmation", async (t) => {
  const { at, packdeckHome, doc, idle, findCard, findRow, dialog, waitDialog, waitNoDialog, clickButton } = await setupHookPanel(t);
  const claudeFile = at(".claude/settings.json");
  const codexFile = at(".codex/hooks.json");
  const grokFile = at(".grok/config.toml");
  const geminiFile = at(".gemini/config/hooks.json");
  const claudeOrig = fs.readFileSync(claudeFile, "utf8");
  const codexOrig = fs.readFileSync(codexFile, "utf8");
  const grokOrig = fs.readFileSync(grokFile, "utf8");
  const geminiOrig = fs.readFileSync(geminiFile, "utf8");

  const guardCard = findCard("echo guard");
  const grokPill = guardCard.querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:grok:"]')!;
  assert.ok(grokPill);
  assert.match(grokPill.getAttribute("title") ?? "", /asks if another agent is affected/i);
  assert.doesNotMatch(grokPill.getAttribute("title") ?? "", /\(stash\)/);
  grokPill.click();
  const dlg = await waitDialog();
  assert.match(dlg.textContent!, /Claude Code/);
  assert.match(dlg.textContent!, /Grok Build terminal/);
  assert.match(dlg.textContent!, /settings\.json/);
  assert.doesNotMatch(dlg.querySelector('[data-slot="dialog-header"]')!.textContent!, /echo guard/, "full hook name stays out of non-shrinking header");
  assert.match(dlg.querySelector('[data-testid="shared-hook-name"]')!.textContent!, /echo guard/, "full hook name appears in scrollable body");
  assert.equal(dlg.querySelectorAll("[data-shared-reader] svg").length, 2, "each reader shows its logo");
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig, "disk untouched while dialog open");
  assert.equal(loadSwitchReceipts(packdeckHome).receipts.length, 0, "no receipt written before confirmation");

  clickButton(dlg, "Cancel");
  await waitNoDialog();
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig);
  assert.equal(loadSwitchReceipts(packdeckHome).receipts.length, 0);

  doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-layout:list"]')!.click();
  await waitForDom(doc, "compact rows", () => doc.querySelector("tr[data-hook-id]"));
  const guardRow = findRow("echo guard");
  guardRow.querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:grok:"]')!.click();
  const listDlg = await waitDialog();
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig);
  listDlg.querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitNoDialog();
  assert.equal(fs.readFileSync(claudeFile, "utf8").includes("echo guard"), false, "Confirm stashed shared hook");

  findRow("echo guard").querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:grok:"]')!.click();
  const backDlg = await waitDialog();
  assert.equal(fs.readFileSync(claudeFile, "utf8").includes("echo guard"), false, "still stashed before Confirm on");
  backDlg.querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitNoDialog();
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig, "exact original bytes restored");

  doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-layout:grid"]')!.click();
  await waitForDom(doc, "hook cards", () => doc.querySelector(".hook-card"));

  findCard("style").querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:antigravity:"]')!.click();
  await idle();
  assert.ok(!dialog(), "Antigravity native switch opens no dialog");
  assert.match(fs.readFileSync(geminiFile, "utf8"), /"enabled":\s*false/);
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig);
  findCard("style").querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:antigravity:"]')!.click();
  await idle();
  assert.deepEqual(JSON.parse(fs.readFileSync(geminiFile, "utf8")), JSON.parse(geminiOrig));

  findCard("echo grok-ok").querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:grok:"]')!.click();
  await idle();
  assert.ok(!dialog(), "Grok-only hook opens no dialog");
  assert.equal(fs.readFileSync(grokFile, "utf8").includes("echo grok-ok"), false);
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig);
  findCard("echo grok-ok").querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:grok:"]')!.click();
  await idle();
  assert.equal(fs.readFileSync(grokFile, "utf8"), grokOrig);

  findCard("echo codex").querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:codex:"]')!.click();
  await idle();
  assert.ok(!dialog(), "Codex-only hook opens no dialog");
  assert.equal(fs.readFileSync(codexFile, "utf8").includes("echo codex"), false);
  findCard("echo codex").querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:codex:"]')!.click();
  await idle();
  assert.equal(fs.readFileSync(codexFile, "utf8"), codexOrig);

  findCard("echo guard").querySelector<HTMLButtonElement>('[data-focus-key^="hook-switch:"]')!.click();
  await idle();
  assert.ok(!dialog(), "main hook switch opens no single-agent dialog");
  assert.equal(fs.readFileSync(claudeFile, "utf8").includes("echo guard"), false);
  findCard("echo guard").querySelector<HTMLButtonElement>('[data-focus-key^="hook-switch:"]')!.click();
  await idle();
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig);
});

test("Hook Inspector per-agent switch, Escape keeping Inspector open, 3-agent shared hook, and Coverage Matrix cells", async (t) => {
  const { at, doc, idle, findCard, dialog, waitDialog, waitNoDialog, clickButton } = await setupHookPanel(t);
  const claudeFile = at(".claude/settings.json");
  const grokFile = at(".grok/config.toml");
  const agentsFile = at(".agents/hooks.json");
  const claudeOrig = fs.readFileSync(claudeFile, "utf8");
  const grokOrig = fs.readFileSync(grokFile, "utf8");
  const agentsOrig = fs.readFileSync(agentsFile, "utf8");
  assert.equal(findCard("echo shared"), undefined, "~/.agents/hooks.json is not listed as an active personal hook");

  findCard("echo guard").querySelector<HTMLButtonElement>('[data-focus-key^="hook-inspect:"]')!.click();
  await waitForDom(doc, "hook overview", () => doc.querySelector('[data-testid="hook-overview"]'));
  assert.equal(doc.querySelectorAll('[data-testid="hook-shared-agents-note"]').length, 1, "one concise shared note under Per-agent status");
  assert.match(doc.querySelector('[data-testid="hook-shared-agents-note"]')!.textContent!, /checks current readers and asks if another agent is affected/);

  const inspGrokSwitch = () =>
    [...doc.querySelectorAll<HTMLButtonElement>('.inspector-drawer button[role="switch"]')].find((node) =>
      (node.getAttribute("aria-label") ?? "").includes("Grok Build terminal"),
    )!;
  assert.ok(inspGrokSwitch());
  inspGrokSwitch().click();
  const dlg = await waitDialog();
  assert.match(dlg.textContent!, /Claude Code/);
  assert.match(dlg.textContent!, /Grok Build terminal/);
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig);

  doc.dispatchEvent(new doc.defaultView!.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await waitNoDialog();
  assert.ok(doc.querySelector('[data-testid="hook-overview"]'), "Hook Inspector stays open after Escape");
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig);

  inspGrokSwitch().click();
  (await waitDialog()).querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitNoDialog();
  assert.equal(fs.readFileSync(claudeFile, "utf8").includes("echo guard"), false);

  // Verify changed-readers warning stays pinned outside the scrollable body in the nested Hook Inspector dialog too.
  inspGrokSwitch().click();
  const inspRetryDlg = await waitDialog();
  fs.writeFileSync(grokFile, `${grokOrig}\n[compat.claude]\nhooks = false\n`, "utf8");
  inspRetryDlg.querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitForDom(doc, "updated Inspector confirm dialog", () => {
    const el = dialog();
    const busy = doc.querySelector("#app")?.getAttribute("aria-busy");
    return Boolean(el && busy === "false" && el.querySelector('[data-testid="shared-hook-readers-changed"]'));
  });
  const updatedInspDlg = dialog()!;
  const inspAlert = updatedInspDlg.querySelector<HTMLElement>('[data-testid="shared-hook-readers-changed"]')!;
  const inspReaders = updatedInspDlg.querySelector<HTMLElement>('[data-testid="shared-hook-readers"]')!;
  const inspBody = updatedInspDlg.querySelector<HTMLElement>('[data-testid="shared-hook-dialog-body"]')!;
  const inspChips = [...updatedInspDlg.querySelectorAll<HTMLElement>("[data-shared-reader]")];
  assert.ok(inspReaders, "Inspector pinned readers section renders");
  assert.ok(inspChips.length >= 1, "Inspector reader badges render");
  assert.equal(inspBody.contains(inspAlert), false, "Inspector changed-readers warning stays outside scrollable body");
  assert.equal(inspBody.contains(inspReaders), false, "Inspector reader badges stay outside scrollable body");
  assert.equal(inspChips.every((chip) => !inspBody.contains(chip)), true, "every Inspector reader badge stays outside scrollable body");
  assert.equal(
    Boolean(inspAlert.compareDocumentPosition(inspReaders) & doc.defaultView!.Node.DOCUMENT_POSITION_FOLLOWING),
    true,
    "Inspector changed-readers warning sits above pinned reader badges",
  );
  assert.equal(
    Boolean(inspReaders.compareDocumentPosition(inspBody) & doc.defaultView!.Node.DOCUMENT_POSITION_FOLLOWING),
    true,
    "Inspector pinned reader badges sit above scrollable body",
  );
  assert.equal(fs.readFileSync(claudeFile, "utf8").includes("echo guard"), false, "stale Inspector Confirm did not mutate disk");
  fs.writeFileSync(grokFile, grokOrig, "utf8");
  clickButton(updatedInspDlg, "Cancel");
  await waitNoDialog();
  assert.ok(doc.querySelector('[data-testid="hook-overview"]'), "Hook Inspector stays open after Cancel");

  const headerSwitch = [...doc.querySelectorAll<HTMLButtonElement>('.inspector-drawer button[role="switch"]')].find((node) =>
    (node.getAttribute("aria-label") ?? "").startsWith("Switch hook "),
  )!;
  assert.ok(headerSwitch);
  headerSwitch.click();
  await idle();
  assert.ok(!dialog(), "Inspector header main switch opens no dialog");
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig);

  doc.querySelector<HTMLButtonElement>('[data-focus-key="close-inspector"]')!.click();
  await waitForDom(doc, "inspector closed", () => !doc.querySelector(".inspector-drawer"));
  assert.equal(fs.readFileSync(agentsFile, "utf8"), agentsOrig);

  if (canLinkFiles(t, scratchFolder(t, "packdeck-ui-3agent-probe-"))) {
    const copilotLink = at(".copilot/hooks.json");
    fs.symlinkSync(claudeFile, copilotLink, "file");
    findCard("echo guard").querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:claude:"]')!.click();
    const threeDlg = await waitDialog();
    for (const name of ["Claude Code", "Grok Build terminal", "GitHub Copilot CLI"]) {
      assert.ok(threeDlg.textContent!.includes(name), `3-agent dialog names ${name}`);
    }
    assert.equal(threeDlg.querySelectorAll("[data-shared-reader]").length, 3);
    assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig);
    clickButton(threeDlg, "Cancel");
    await waitNoDialog();
    fs.rmSync(copilotLink, { force: true });
  }

  doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-layout:matrix"]')!.click();
  await waitForDom(doc, "coverage matrix", () => doc.querySelector('[data-testid="coverage-matrix"]'));
  const guardMatrixRow = () =>
    [...doc.querySelectorAll<HTMLTableRowElement>('tr[data-matrix-row-kind="hook"]')].find((row) =>
      row.textContent?.includes("echo guard"),
    )!;
  const grokCellBtn = () => guardMatrixRow().querySelector<HTMLButtonElement>('td[data-matrix-cell$="::grok"] button')!;
  assert.match(grokCellBtn().getAttribute("aria-label") ?? "", /Listed for .*asks if another agent is affected/);
  grokCellBtn().click();
  const matDlg = await waitDialog();
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig);
  clickButton(matDlg, "Cancel");
  await waitNoDialog();
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig);

  grokCellBtn().click();
  (await waitDialog()).querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitNoDialog();
  assert.equal(fs.readFileSync(claudeFile, "utf8").includes("echo guard"), false);
  assert.equal(guardMatrixRow().querySelector('td[data-matrix-cell$="::claude"]')?.getAttribute("data-matrix-state"), "stashed");
  assert.equal(guardMatrixRow().querySelector('td[data-matrix-cell$="::grok"]')?.getAttribute("data-matrix-state"), "stashed");
});

test("Symlink reader, single-agent Batch Toolbar, and TOCTOU reader arrival while dialog is open", async (t) => {
  if (!canLinkFiles(t, scratchFolder(t, "packdeck-ui-link-probe-"))) return;
  const { at, doc, dom, idle, findCard, dialog, waitDialog, waitNoDialog, clickButton } = await setupHookPanel(t, { withSymlink: true });
  const claudeFile = at(".claude/settings.json");
  const grokFile = at(".grok/config.toml");
  const opencodePlugin = at(".config/opencode/plugins/notify.ts");
  const claudeOrig = fs.readFileSync(claudeFile, "utf8");
  const grokOrig = fs.readFileSync(grokFile, "utf8");
  const opencodeOrig = fs.readFileSync(opencodePlugin, "utf8");

  findCard("notify.ts").querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:opencode:"]')!.click();
  const symDlg = await waitDialog();
  assert.match(symDlg.textContent!, /Pi/);
  assert.match(symDlg.textContent!, /OpenCode/);
  assert.equal(fs.readFileSync(opencodePlugin, "utf8"), opencodeOrig);
  clickButton(symDlg, "Cancel");
  await waitNoDialog();
  assert.equal(fs.readFileSync(opencodePlugin, "utf8"), opencodeOrig);

  doc.querySelector<HTMLButtonElement>("button[data-filters-trigger]")!.click();
  await waitForDom(doc, "hook harness filter", () =>
    doc.querySelector<HTMLSelectElement>('select[aria-label="Filter hooks by agent"]'),
  );
  const harnessSelect = doc.querySelector<HTMLSelectElement>('select[aria-label="Filter hooks by agent"]')!;
  harnessSelect.value = "grok";
  harnessSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await idle();
  findCard("echo grok-ok").querySelector<HTMLElement>('[role="checkbox"]')!.click();
  findCard("echo guard").querySelector<HTMLElement>('[role="checkbox"]')!.click();
  await waitForDom(doc, "batch toolbar", () => doc.querySelector<HTMLElement>(".batch-toolbar"));
  const batchBar = doc.querySelector<HTMLElement>(".batch-toolbar")!;
  assert.match(batchBar.textContent!, /Grok Build terminal only/);

  clickButton(batchBar, "Disable");
  const batchDlg = await waitDialog();
  assert.match(batchDlg.textContent!, /Claude Code/);
  assert.match(batchDlg.textContent!, /Grok Build terminal/);
  assert.match(batchDlg.textContent!, /other 1 selected hook will switch off for Grok Build terminal only/);
  assert.equal(fs.readFileSync(grokFile, "utf8"), grokOrig, "Grok-only hook not mutated before Confirm");
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig, "Claude shared hook not mutated before Confirm");

  clickButton(batchDlg, "Cancel");
  await waitNoDialog();
  assert.equal(fs.readFileSync(grokFile, "utf8"), grokOrig);
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig);

  clickButton(batchBar, "Disable");
  (await waitDialog()).querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitNoDialog();
  assert.equal(fs.readFileSync(grokFile, "utf8").includes("echo grok-ok"), false);
  assert.equal(fs.readFileSync(claudeFile, "utf8").includes("echo guard"), false);

  clickButton(batchBar, "Enable");
  (await waitDialog()).querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitNoDialog();
  assert.equal(fs.readFileSync(grokFile, "utf8"), grokOrig);
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig);

  findCard("echo grok-ok").querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:grok:"]')!.click();
  await idle();
  assert.equal(fs.readFileSync(grokFile, "utf8").includes("echo grok-ok"), false);
  clickButton(batchBar, "Disable");
  const alreadyOffDlg = await waitDialog();
  assert.doesNotMatch(alreadyOffDlg.textContent!, /will switch off for Grok Build terminal only/);
  assert.match(alreadyOffDlg.textContent!, /Switch 1 hook off/);
  clickButton(alreadyOffDlg, "Cancel");
  await waitNoDialog();
  findCard("echo grok-ok").querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:grok:"]')!.click();
  await idle();
  assert.equal(fs.readFileSync(grokFile, "utf8"), grokOrig);

  findCard("echo guard").querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:grok:"]')!.click();
  const toctouDlg = await waitDialog();
  assert.equal(toctouDlg.querySelectorAll("[data-shared-reader]").length, 2);

  fs.symlinkSync(claudeFile, at(".copilot/hooks.json"), "file");
  toctouDlg.querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitForDom(doc, "updated TOCTOU dialog", () => {
    const el = doc.querySelector<HTMLElement>('[data-testid="shared-hook-confirm-dialog"]');
    const busy = doc.querySelector("#app")?.getAttribute("aria-busy");
    return Boolean(el && busy === "false" && el.textContent?.includes("GitHub Copilot CLI"));
  });
  const updatedDlg = dialog()!;
  const readersChangedAlert = updatedDlg.querySelector<HTMLElement>('[data-testid="shared-hook-readers-changed"]');
  const pinnedReaders = updatedDlg.querySelector<HTMLElement>('[data-testid="shared-hook-readers"]');
  const dialogBody = updatedDlg.querySelector<HTMLElement>('[data-testid="shared-hook-dialog-body"]');
  const readerChips = [...updatedDlg.querySelectorAll<HTMLElement>("[data-shared-reader]")];
  assert.ok(readersChangedAlert, "changed-readers warning alert renders");
  assert.ok(pinnedReaders, "pinned reader badges section renders");
  assert.ok(dialogBody, "scrollable dialog body renders");
  assert.equal(dialogBody.contains(readersChangedAlert), false, "changed-readers warning stays pinned outside the scrollable body");
  assert.equal(dialogBody.contains(pinnedReaders), false, "reader badges stay pinned outside the scrollable body");
  assert.equal(readerChips.every((chip) => !dialogBody.contains(chip)), true, "every single-hook reader badge stays outside the scrollable body");
  assert.equal(
    Boolean(readersChangedAlert.compareDocumentPosition(pinnedReaders) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING),
    true,
    "changed-readers warning sits directly above pinned reader badges",
  );
  assert.equal(
    Boolean(pinnedReaders.compareDocumentPosition(dialogBody) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING),
    true,
    "pinned reader badges sit above the scrollable body",
  );
  assert.match(readersChangedAlert.textContent!, /changed while this dialog was open/i);
  assert.equal(readerChips.length, 3);
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig, "disk still unchanged after stale Confirm");

  updatedDlg.querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitNoDialog();
  assert.equal(fs.readFileSync(claudeFile, "utf8").includes("echo guard"), false);

  // When Grok Build stops reading Claude Code's settings while the hook is stashed, re-enabling from Grok explains
  // that Grok Build terminal no longer reads the file and names the remaining reader (Claude Code) instead.
  fs.rmSync(at(".copilot/hooks.json"), { force: true });
  fs.writeFileSync(grokFile, `${grokOrig}\n[compat.claude]\nhooks = false\n`, "utf8");
  findCard("echo guard").querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:grok:"]')!.click();
  const stoppedDlg = await waitDialog();
  assert.match(stoppedDlg.textContent!, /Switch hook on for Claude Code\?/);
  assert.match(stoppedDlg.textContent!, /Grok Build terminal no longer reads this file/);
  assert.match(stoppedDlg.textContent!, /changes it for Claude Code instead/);
  assert.equal(stoppedDlg.querySelectorAll("[data-shared-reader]").length, 1);
  assert.equal(fs.readFileSync(claudeFile, "utf8").includes("echo guard"), false);
  clickButton(stoppedDlg, "Cancel");
  await waitNoDialog();
  assert.equal(fs.readFileSync(claudeFile, "utf8").includes("echo guard"), false);
  findCard("echo guard").querySelector<HTMLButtonElement>('[data-focus-key^="hook-agent:grok:"]')!.click();
  (await waitDialog()).querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitNoDialog();
  assert.equal(fs.readFileSync(claudeFile, "utf8"), claudeOrig);
});

test("Batch reprompt drops approvals from earlier prompts when a symlink moves A -> B -> A", async (t) => {
  if (!canLinkFiles(t, scratchFolder(t, "packdeck-ui-reprompt-probe-"))) return;
  const { at, doc, dom, idle, findCard, waitDialog, waitNoDialog, clickButton } = await setupHookPanel(t, { withCodexPair: true });
  const alphaFile = at(".codex/hooks/alpha.sh");
  const betaFile = at(".codex/hooks/beta.sh");
  const copilotLink = at(".copilot/hooks/linked.sh");

  doc.querySelector<HTMLButtonElement>("button[data-filters-trigger]")!.click();
  await waitForDom(doc, "hook harness filter", () => doc.querySelector<HTMLSelectElement>('select[aria-label="Filter hooks by agent"]'));
  const harnessSelect = doc.querySelector<HTMLSelectElement>('select[aria-label="Filter hooks by agent"]')!;
  harnessSelect.value = "codex";
  harnessSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await idle();

  findCard("alpha.sh").querySelector<HTMLElement>('[role="checkbox"]')!.click();
  findCard("beta.sh").querySelector<HTMLElement>('[role="checkbox"]')!.click();
  await waitForDom(doc, "batch toolbar", () => doc.querySelector<HTMLElement>(".batch-toolbar"));
  const batchBar = doc.querySelector<HTMLElement>(".batch-toolbar")!;

  clickButton(batchBar, "Disable");
  const dlg1 = await waitDialog();
  assert.match(dlg1.textContent!, /alpha\.sh/);
  assert.doesNotMatch(dlg1.textContent!, /beta\.sh/);

  fs.rmSync(copilotLink, { force: true });
  fs.symlinkSync(betaFile, copilotLink, "file");
  dlg1.querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitForDom(doc, "reprompt naming beta.sh", () => {
    const el = doc.querySelector<HTMLElement>('[data-testid="shared-hook-confirm-dialog"]');
    const busy = doc.querySelector("#app")?.getAttribute("aria-busy");
    return Boolean(el && busy === "false" && el.textContent?.includes("beta.sh") && !el.textContent?.includes("alpha.sh"));
  });
  assert.equal(fs.existsSync(alphaFile), true, "alpha.sh untouched after Prompt 1 reprompt");
  assert.equal(fs.existsSync(betaFile), true, "beta.sh untouched after Prompt 1 reprompt");

  // Move Copilot's symlink back to alpha.sh before confirming Prompt 2; Prompt 2 displayed alpha.sh as Codex-only,
  // so confirming Prompt 2 must not reuse Prompt 1's approval for alpha.sh.
  fs.rmSync(copilotLink, { force: true });
  fs.symlinkSync(alphaFile, copilotLink, "file");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitForDom(doc, "reprompt naming alpha.sh again", () => {
    const el = doc.querySelector<HTMLElement>('[data-testid="shared-hook-confirm-dialog"]');
    const busy = doc.querySelector("#app")?.getAttribute("aria-busy");
    return Boolean(el && busy === "false" && el.textContent?.includes("alpha.sh") && !el.textContent?.includes("beta.sh"));
  });
  assert.equal(fs.existsSync(alphaFile), true, "alpha.sh not silently switched via stale Prompt 1 approval");
  assert.equal(fs.existsSync(betaFile), true, "beta.sh still untouched before Prompt 3 confirmation");

  doc.querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitNoDialog();
  assert.equal(fs.existsSync(alphaFile), false);
  assert.equal(fs.existsSync(betaFile), false);
});

test("Two-bundle Pi fallback completes through the shared-switch question with confirmedInitialReaders", async (t) => {
  if (!canLinkFiles(t, scratchFolder(t, "packdeck-ui-two-bundle-probe-"))) return;
  const { at, doc, dom, idle, findCard, waitDialog, waitNoDialog, clickButton } = await setupHookPanel(t, { withTwoPiBundles: true });

  doc.querySelector<HTMLButtonElement>("button[data-filters-trigger]")!.click();
  await waitForDom(doc, "hook harness filter", () => doc.querySelector<HTMLSelectElement>('select[aria-label="Filter hooks by agent"]'));
  const harnessSelect = doc.querySelector<HTMLSelectElement>('select[aria-label="Filter hooks by agent"]')!;
  harnessSelect.value = "opencode";
  harnessSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await idle();

  for (const name of ["a.ts", "b.ts", "c.ts", "d.ts"]) {
    findCard(name).querySelector<HTMLElement>('[role="checkbox"]')!.click();
  }
  await waitForDom(doc, "batch toolbar", () => doc.querySelector<HTMLElement>(".batch-toolbar"));
  clickButton(doc.querySelector<HTMLElement>(".batch-toolbar")!, "Disable");

  const dlg1 = await waitDialog();
  assert.match(dlg1.textContent!, /a\.ts/);
  assert.match(dlg1.textContent!, /c\.ts/);
  assert.doesNotMatch(dlg1.textContent!, /b\.ts/);

  dlg1.querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitForDom(doc, "reprompt naming a, b, c", () => {
    const el = doc.querySelector<HTMLElement>('[data-testid="shared-hook-confirm-dialog"]');
    const busy = doc.querySelector("#app")?.getAttribute("aria-busy");
    return Boolean(el && busy === "false" && el.textContent?.includes("a.ts") && el.textContent?.includes("b.ts") && el.textContent?.includes("c.ts"));
  });

  doc.querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitForDom(doc, "reprompt retaining b alongside d", () => {
    const el = doc.querySelector<HTMLElement>('[data-testid="shared-hook-confirm-dialog"]');
    const busy = doc.querySelector("#app")?.getAttribute("aria-busy");
    return Boolean(
      el &&
        busy === "false" &&
        el.textContent?.includes("a.ts") &&
        el.textContent?.includes("b.ts") &&
        el.textContent?.includes("c.ts") &&
        el.textContent?.includes("d.ts"),
    );
  });

  doc.querySelector<HTMLButtonElement>('[data-focus-key="confirm-shared-hook"]')!.click();
  await waitNoDialog();
  for (const name of ["a.ts", "b.ts", "c.ts", "d.ts"]) {
    assert.equal(fs.existsSync(at(`.config/opencode/plugins/${name}`)), false, `${name} disabled after confirming all fallbacks`);
  }
});

// Intent: a switch beside a folder Packdeck cannot open goes on for the rest and names that folder. The confirmation
// comes before anything is written, so its count and its words must already leave the hook in that folder out.
test("the shared hook confirmation counts only the hooks that will switch and names a closed folder that keeps one out", { skip: readsEverything || passesThrough }, async (t) => {
  const { at, doc, dom, idle, findCard, waitDialog, waitNoDialog, clickButton } = await setupHookPanel(t, { withCursorHook: true });
  doc.querySelector<HTMLButtonElement>("button[data-filters-trigger]")!.click();
  await waitForDom(doc, "hook harness filter", () => doc.querySelector('select[aria-label="Filter hooks by agent"]'));
  const harnessSelect = doc.querySelector<HTMLSelectElement>('select[aria-label="Filter hooks by agent"]')!;
  harnessSelect.value = "grok";
  harnessSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await idle();
  findCard("echo cursor").querySelector<HTMLElement>('[role="checkbox"]')!.click();
  findCard("echo guard").querySelector<HTMLElement>('[role="checkbox"]')!.click();
  await waitForDom(doc, "batch toolbar", () => doc.querySelector(".batch-toolbar"));
  const cursorFile = fs.readFileSync(at(".cursor/hooks.json"), "utf8");

  const reopen = denyRead(at(".cursor"));
  try {
    clickButton(doc.querySelector<HTMLElement>(".batch-toolbar")!, "Disable");
    const asked = await waitDialog();
    assert.match(asked.textContent!, /You asked to switch 2 hooks off for Grok Build terminal only\. One of them is read/);
    assert.ok(asked.textContent!.includes(`1 selected hook will not switch: Packdeck could not open ${at(".cursor")} (EACCES).`), asked.textContent!);
    assert.doesNotMatch(asked.textContent!, /other \d+ selected hook/);
    clickButton(asked, "Switch 1 hook off");
    await waitNoDialog();
  } finally {
    reopen();
  }
  assert.equal(fs.readFileSync(at(".claude/settings.json"), "utf8").includes("echo guard"), false);
  assert.equal(fs.readFileSync(at(".cursor/hooks.json"), "utf8"), cursorFile);
});
