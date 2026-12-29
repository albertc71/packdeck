// Intent: parted Grok Build and read-only Codex config.toml hooks show their true matcher across Card Grid,
// Compact List, Coverage Matrix, and Hook Inspector, with no switch on read-only Codex entries and only the
// selected declaration in Source.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { hookStatusLabel } from "../desktop/src/panel/hub-shared.ts";
import type { HookRecord } from "../src/types.ts";
import { chooseFilter, setup, waitForDom } from "./panel-setup.ts";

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

test("hookStatusLabel distinguishes Read-only from Off and External off", () => {
  assert.equal(hookStatusLabel(makeReadOnlyHook("read-only")), "Read-only");
  assert.equal(hookStatusLabel(makeReadOnlyHook("off-external")), "External off");
  assert.equal(hookStatusLabel(makeReadOnlyHook("off-packdeck")), "Off");
  assert.equal(hookStatusLabel(makeReadOnlyHook("on")), "On");
});

test("Hooks tab, Coverage Matrix, and Hook Inspector show parted Grok and read-only Codex config.toml hooks cleanly", async (t) => {
  const { dir, doc, button, refresh } = await setup(t, undefined, (root) => ({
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
  fs.writeFileSync(path.join(dir, "codex", "config.toml"), codexConfig);
  fs.writeFileSync(path.join(dir, "codex", "hooks.json"), codexJson);

  refresh();
  doc.querySelector<HTMLButtonElement>('#nav [data-focus-key="nav:skills"]')!.click();
  doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  const audit = (selector: string) => [...doc.querySelectorAll<HTMLElement>(selector)]
    .find((el) => el.textContent?.includes("npm run audit"));
  await waitForDom(doc, "parted hooks rendered", () => audit(".hook-card"));

  const grokCard = audit(".hook-card")!;
  assert.match(grokCard.textContent!, /PreToolUse:Bash:npm run audit/);
  assert.ok(grokCard.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled, "Separated hook cannot be switched off");
  const lintCard = [...doc.querySelectorAll<HTMLElement>(".hook-card")].find((el) => el.textContent?.includes("npm run lint"))!;
  assert.equal(lintCard.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled, false);

  const codexTomlCard = [...doc.querySelectorAll<HTMLElement>(".hook-card")].find((el) => el.textContent?.includes("npm run docs"))!;
  assert.ok(codexTomlCard, "Codex config.toml card rendered");
  assert.match(codexTomlCard.textContent!, /PreToolUse:Read:npm run docs/);
  assert.match(codexTomlCard.textContent!, /Read-only/);
  assert.equal(codexTomlCard.querySelectorAll('[role="switch"]').length, 0);

  const codexJsonCard = [...doc.querySelectorAll<HTMLElement>(".hook-card")].find((el) => el.textContent?.includes("npm run start"))!;
  assert.ok(codexJsonCard, "Codex hooks.json card still rendered");
  assert.equal(codexJsonCard.querySelectorAll('[role="switch"]').length, 1);

  // Enforced non-read-only hook keeps its disabled switch, unlike read-only Codex config.toml entries.
  const enforcedCard = [...doc.querySelectorAll<HTMLElement>(".hook-card")].find((el) => el.textContent?.includes("npm run policy-guard"))!;
  assert.ok(enforcedCard, "Enforced Grok hook card rendered");
  const enforcedSwitch = enforcedCard.querySelector<HTMLButtonElement>('[role="switch"]');
  assert.ok(enforcedSwitch && enforcedSwitch.disabled, "Enforced hook keeps its disabled switch");

  const overviewField = (label: string) => {
    const overview = doc.querySelector('[data-testid="hook-overview"]')!;
    const heading = [...overview.querySelectorAll("div")].find(
      (el) => el.childElementCount === 0 && el.textContent?.trim() === label,
    );
    return heading?.nextElementSibling?.textContent?.trim();
  };

  // Hook Inspector for Grok parted hook shows Matcher Bash.
  grokCard.querySelector<HTMLButtonElement>('[data-focus-key^="hook-inspect:"]')!.click();
  await waitForDom(doc, "Grok inspector overview", () => doc.querySelector('[data-testid="hook-overview"]'));
  assert.equal(overviewField("Matcher"), "Bash");
  button("Close inspector").click();
  await waitForDom(doc, "Grok inspector closed", () => !doc.querySelector(".inspector-drawer"));

  // Hook Inspector for Codex config.toml hook shows Matcher Read, Read-only with no switch, and isolated Source.
  codexTomlCard.querySelector<HTMLButtonElement>('[data-focus-key^="hook-inspect:"]')!.click();
  await waitForDom(doc, "Codex inspector overview", () => doc.querySelector('[data-testid="hook-overview"]'));
  const drawer = doc.querySelector(".inspector-drawer")!;
  assert.equal(overviewField("Matcher"), "Read");
  assert.match(drawer.textContent!, /Read-only/);
  assert.match(drawer.textContent!, /Defined in config\.toml; edit it there/);
  assert.equal(drawer.querySelectorAll('[role="switch"]').length, 0);

  doc.querySelector<HTMLButtonElement>('[data-focus-key="inspector-tab:source"]')!.click();
  await waitForDom(doc, "Codex hook source loaded", () => doc.querySelector(".inspector-drawer pre")?.textContent?.includes("npm run docs"));
  const sourceText = doc.querySelector(".inspector-drawer pre")!.textContent!;
  assert.match(sourceText, /# Read docs group/);
  assert.match(sourceText, /matcher = "Read"/);
  assert.match(sourceText, /# Run docs check/);
  assert.match(sourceText, /npm run docs/);
  assert.doesNotMatch(sourceText, /\[ui\]|mcp_servers|Comment above ui/);
  button("Close inspector").click();
  await waitForDom(doc, "Codex inspector closed", () => !doc.querySelector(".inspector-drawer"));

  // Compact List preserves titles and omits the switch on the read-only Codex config.toml row.
  doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-layout:list"]')!.click();
  await waitForDom(doc, "compact list rendered", () => audit("tr[data-hook-id]"));
  assert.match(audit("tr[data-hook-id]")!.textContent!, /PreToolUse:Bash:npm run audit/);
  const codexRow = [...doc.querySelectorAll<HTMLElement>("tr[data-hook-id]")].find((el) => el.textContent?.includes("npm run docs"))!;
  assert.ok(codexRow);
  assert.match(codexRow.textContent!, /Read-only/);
  assert.equal(codexRow.querySelectorAll('[role="switch"]').length, 0);

  // Coverage Matrix lists the parted Grok hook and shows the Codex config.toml hook as Read-only.
  doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-layout:matrix"]')!.click();
  await waitForDom(doc, "matrix rendered", () => audit('[data-matrix-row-kind="hook"]'));
  assert.match(audit('[data-matrix-row-kind="hook"]')!.textContent!, /PreToolUse:Bash:npm run audit/);
  const codexMatrixRow = [...doc.querySelectorAll<HTMLElement>('[data-matrix-row-kind="hook"]')].find((el) => el.textContent?.includes("npm run docs"))!;
  assert.ok(codexMatrixRow);
  assert.match(codexMatrixRow.textContent!, /PreToolUse:Read:npm run docs/);
  const codexMatrixCell = codexMatrixRow.querySelector<HTMLElement>('td[data-matrix-state="read-only"]')!;
  assert.ok(codexMatrixCell, "Codex config.toml matrix cell has read-only state");
  assert.equal(codexMatrixCell.querySelector("button"), null);
  assert.equal(codexMatrixCell.textContent?.trim(), "Read");

  // Filtering by Off status in Hooks view shows an off hook and hides the read-only Codex config.toml hook.
  doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-layout:grid"]')!.click();
  await waitForDom(doc, "grid restored", () => doc.querySelector(".hook-card"));
  fs.writeFileSync(path.join(dir, "grok", "disabled-hooks"), "user:post_tool_use[0].hooks[0]\n");
  refresh();
  await waitForDom(doc, "disabled Grok hook reflected", () => {
    const lintCard = [...doc.querySelectorAll(".hook-card")].find((el) => el.textContent?.includes("npm run lint"));
    return doc.querySelector('#app[aria-busy="false"]') && lintCard?.textContent?.includes("External off");
  });
  await chooseFilter(doc, "Filter hooks by status", "off");
  await waitForDom(doc, "Off filter shows only off hooks", () => {
    const cards = [...doc.querySelectorAll(".hook-card")];
    return cards.some((el) => el.textContent?.includes("npm run lint"))
      && !cards.some((el) => el.textContent?.includes("npm run docs"));
  });
  const offCards = [...doc.querySelectorAll(".hook-card")];
  assert.equal(offCards.some((el) => el.textContent?.includes("npm run lint")), true);
  assert.equal(offCards.some((el) => el.textContent?.includes("npm run docs")), false);
});
