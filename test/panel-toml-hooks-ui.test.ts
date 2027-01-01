// Intent: parted Grok Build and read-only Codex config.toml hooks show in the Library's List, Tiles and Who has what,
// with their true matcher in the hook's panel, no switch and no off look on read-only Codex entries and only
// the selected declaration under Read the file.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { hookStatusLabel } from "../desktop/src/panel/hub-shared.ts";
import type { HookRecord } from "../src/types.ts";
import { chooseFilter, chooseMenu, closePanel, itemPanel, openItem, openPart, setup, waitForDom } from "./panel-setup.ts";

function makeReadOnlyHook(status: HookRecord["states"][number]["status"]): HookRecord {
  return {
    id: "codex:config.toml:PreToolUse:12345678",
    name: "PreToolUse:Read:npm run docs",
    kind: "command",
    storage: "inline-toml",
    sourceKind: "installed",
    rootId: "codex",
    packId: "installed:codex",
    event: "PreToolUse",
    rawEvent: "PreToolUse",
    matcher: "Read",
    command: "npm run docs",
    sourceFile: "/tmp/codex/config.toml",
    relativePath: "config.toml",
    harnesses: ["codex"],
    states: [{ harness: "codex", status, canToggle: false, mode: "read-only" }],
    sha256: "0".repeat(64),
    duplicateStatus: { status: "unique" },
  };
}

test("hookStatusLabel distinguishes Read-only from Off and Off in the agent's settings", () => {
  assert.equal(hookStatusLabel(makeReadOnlyHook("read-only")), "Read-only");
  assert.equal(hookStatusLabel(makeReadOnlyHook("off-external")), "Off in the agent's settings");
  assert.equal(hookStatusLabel(makeReadOnlyHook("off-packdeck")), "Off");
  assert.equal(hookStatusLabel(makeReadOnlyHook("on")), "On");
});

test("the Library's list, tiles, Who has what and hook panel show parted Grok and read-only Codex config.toml hooks cleanly", async (t) => {
  const { dir, doc, refresh } = await setup(t, undefined, (root) => ({
    homes: {
      packdeck: path.join(root, "packdeck"),
      claude: path.join(root, "claude"),
      codex: path.join(root, "codex"),
      gemini: path.join(root, "gemini"),
      grok: path.join(root, "grok"),
      skillRoots: [],
      userHome: root,
    },
  }));

  const grokConfig = [
    "[[hooks.PreToolUse]]",
    'matcher = "Bash"',
    "",
    "[ui]",
    'theme = "dark"',
    "",
    "[[hooks.PreToolUse.hooks]]",
    'type = "command"',
    'command = "npm run audit"',
    "",
    "[[hooks.PostToolUse]]",
    'matcher = "Edit"',
    "[[hooks.PostToolUse.hooks]]",
    'type = "command"',
    'command = "npm run lint"',
    "",
    "[[hooks.SessionEnd]]",
    "[[hooks.SessionEnd.hooks]]",
    'type = "command"',
    'command = "npm run tidy"',
    "",
    "[[hooks.Stop]]",
    "enforced = true",
    "[[hooks.Stop.hooks]]",
    'type = "command"',
    'command = "npm run policy-guard"',
    "",
  ].join("\n");
  const codexConfig = [
    "[mcp_servers.secret]",
    'command = "secret-mcp"',
    "",
    "# Read docs group",
    "[[hooks.PreToolUse]]",
    'matcher = "Read"',
    "",
    "# Comment above ui",
    "[ui]",
    'theme = "dark"',
    "",
    "# Run docs check",
    "[[hooks.PreToolUse.hooks]]",
    'type = "command"',
    'command = "npm run docs"',
    "",
  ].join("\n");
  const codexJson = JSON.stringify({
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: "npm run start" }] }],
    },
  });

  fs.writeFileSync(path.join(dir, "grok", "config.toml"), grokConfig);
  fs.writeFileSync(path.join(dir, "grok", "disabled-hooks"), "user:session_end[0].hooks[0]\n");
  fs.writeFileSync(path.join(dir, "codex", "config.toml"), codexConfig);
  fs.writeFileSync(path.join(dir, "codex", "hooks.json"), codexJson);

  await refresh();
  doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:skills"]')!.click();
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  const row = (command: string) => [...doc.querySelectorAll<HTMLElement>("[data-hook-id]")].find((el) => el.querySelector(`[title*="${command}"]`))!;
  const switches = (el: ParentNode) => el.querySelectorAll<HTMLButtonElement>('[role="switch"]');
  const faded = (command: string, agent: string) => row(command).querySelector(`[role="img"][aria-label="${agent}"]`)!.classList.contains("grayscale");
  const showsEach = (layout: string) => {
    assert.ok(row("npm run audit"), `${layout} lists the separated hook`);
    assert.equal(switches(row("npm run audit"))[0]?.disabled, true, `${layout}: the separated hook cannot be switched off`);
    assert.equal(switches(row("npm run lint"))[0]?.disabled, false, `${layout}: the hook beside it can`);
    assert.match(row("npm run docs").textContent!, /Read-only/, layout);
    assert.equal(switches(row("npm run docs")).length, 0, `${layout}: nothing to switch in Codex's config.toml`);
    assert.equal(switches(row("npm run start")).length, 1, `${layout}: Codex's hooks.json keeps its switch`);
    assert.equal(switches(row("npm run tidy"))[0]?.getAttribute("aria-checked"), "false", `${layout}: this hook is off`);
    assert.equal(faded("npm run tidy", "Grok Build terminal"), true, `${layout}: a hook that is off fades its agents`);
    assert.equal(faded("npm run docs", "Codex"), false, `${layout}: a hook Packdeck only reads does not look off`);
    // A hook a policy enforces says so in words, unlike one that Packdeck only reads.
    assert.match(row("npm run policy-guard").textContent!, /Always on/, layout);
  };
  await waitForDom(doc, "parted hooks rendered", () => row("npm run audit"));
  showsEach("List");
  await chooseMenu(doc, "View", "Tiles");
  await waitForDom(doc, "tiles rendered", () => row("npm run audit")?.style.height);
  showsEach("Tiles");

  const openHook = async (command: string) => {
    await openItem(doc, row(command).querySelector('[data-focus-key^="hook-inspect:"]'));
    return itemPanel(doc)!;
  };
  const grokPanel = await openHook("npm run audit");
  assert.match(grokPanel.textContent!, /Runs before each shell command/);
  await openPart(doc, "when");
  assert.match(itemPanel(doc)!.textContent!, /For these toolsBash/);
  await closePanel(doc);

  const codexPanel = await openHook("npm run docs");
  assert.match(codexPanel.textContent!, /Runs before each use of Read/);
  const box = codexPanel.querySelector('[data-testid="hook-state"]')!;
  assert.match(box.textContent!, /Read-only/);
  assert.match(box.textContent!, /Defined in config\.toml; edit it there/);
  await openPart(doc, "agents");
  assert.equal(switches(itemPanel(doc)!).length, 0);
  await openPart(doc, "says");
  const source = () => itemPanel(doc)?.querySelector('[data-part="says"] pre')?.textContent ?? "";
  await waitForDom(doc, "Codex hook source loaded", () => source().includes("npm run docs"));
  const sourceText = source();
  assert.match(sourceText, /# Read docs group/);
  assert.match(sourceText, /matcher = "Read"/);
  assert.match(sourceText, /# Run docs check/);
  assert.match(sourceText, /npm run docs/);
  assert.doesNotMatch(sourceText, /\[ui\]|mcp_servers|Comment above ui/);
  await closePanel(doc);

  await chooseMenu(doc, "View", "Who has what");
  const matrixRow = (command: string) => [...doc.querySelectorAll<HTMLElement>('[data-matrix-row-kind="hook"]')].find((el) => el.textContent?.includes(command));
  await waitForDom(doc, "matrix rendered", () => matrixRow("npm run audit"));
  assert.match(matrixRow("npm run audit")!.textContent!, /^npm run auditPreToolUse/);
  const codexMatrixRow = matrixRow("npm run docs")!;
  assert.match(codexMatrixRow.textContent!, /^npm run docsPreToolUse/);
  const codexMatrixCell = codexMatrixRow.querySelector<HTMLElement>('td[data-matrix-state="read-only"]')!;
  assert.ok(codexMatrixCell, "Codex config.toml matrix cell has read-only state");
  assert.equal(codexMatrixCell.querySelector("button"), null);
  assert.equal(codexMatrixCell.textContent?.trim(), "Read-only");

  await chooseMenu(doc, "View", "List");
  await waitForDom(doc, "list restored", () => row("npm run lint"));
  fs.writeFileSync(path.join(dir, "grok", "disabled-hooks"), "user:session_end[0].hooks[0]\nuser:post_tool_use[0].hooks[0]\n");
  await refresh();
  await waitForDom(doc, "disabled Grok hook reflected", () =>
    doc.querySelector('#app[aria-busy="false"]') && switches(row("npm run lint"))[0]?.getAttribute("aria-checked") === "false");
  await chooseFilter(doc, "Filter by status", "off");
  await waitForDom(doc, "Off filter shows only off hooks", () => row("npm run lint") && !row("npm run docs"));
});
