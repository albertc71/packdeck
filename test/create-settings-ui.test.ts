// Focused UI tests for the new Create, Settings, and Search or ask screens.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openAccounts } from "../src/accounts.ts";
import type { EngineOptions } from "../src/engine.ts";
import { getPrompt } from "../src/prompts.ts";
import { setup, waitForDom } from "./panel-setup.ts";

const claudeStandIn = path.join(path.dirname(new URL(import.meta.url).pathname), "claude-stand-in.ts");
const claudeIn = (mode: string) => (dir: string): Partial<EngineOptions> => ({
  accountsHome: path.join(dir, "accounts"),
  claude: {
    command: [process.execPath, "--experimental-strip-types", "--no-warnings", claudeStandIn],
    env: { ...process.env, CLAUDE_STAND_IN: mode, CLAUDE_STAND_IN_RECORD: path.join(dir, "claude-run.json") },
  },
});

const withReplyFile = (dir: string): Partial<EngineOptions> => {
  const base = claudeIn("signed-in")(dir);
  const claude = base.claude as any;
  return { ...base, claude: { ...claude, env: { ...claude.env, CLAUDE_STAND_IN_REPLY_FILE: path.join(dir, "reply.txt") } } };
};

function fakeCodexAccess() {
  const encode = (obj: object) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode({ "https://api.openai.com/auth": { chatgpt_account_id: "4f0c2d1e-9a8b-4c7d-8e6f-5a4b3c2d1e0f" } })}.sig`;
}

function pressEnter(el: HTMLElement, shiftKey = false) {
  const win = el.ownerDocument.defaultView!;
  el.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", shiftKey, bubbles: true, cancelable: true }));
}

test("Create: calm start, icon-rail sidebar, cycling examples, no drafts button when empty, and unopened agent warning stays", async (t) => {
  const { doc, nav, until } = await setup(t, undefined, claudeIn("signed-in"));
  // On Home, sidebar is expanded.
  assert.equal(doc.querySelector('[data-slot="sidebar"]')?.getAttribute("data-state"), "expanded");

  nav("studio");
  await until("Create start renders", () => doc.querySelector('[data-testid="create-input"]'));
  assert.equal(doc.querySelector('[data-slot="sidebar"]')?.getAttribute("data-state"), "collapsed", "sidebar shrinks to icon rail on Create");
  assert.equal(doc.querySelector("#content h1")?.textContent, "What do you want to do?");
  assert.equal(doc.querySelector("#top h1"), null, "no duplicate Create header above the page heading");
  assert.equal(doc.querySelector('[data-testid="drafts-button"]'), null, "Drafts button stays hidden when there are no drafts");

  // Keeps Hooks and approvals and Restore agent settings in sidebar; hides ready-agents row on Create when all agents open.
  assert.ok(doc.querySelector('button[aria-label="Hooks and approvals"]'));
  assert.ok(doc.querySelector('button[aria-label="Restore agent settings"]'));
  assert.equal(doc.querySelector('button[aria-label*="ready"]'), null, "ready-agents row leaves Create when every agent opens");

  // Screen reader hint names both Enter and Shift+Enter, and no Send button replaces Enter.
  const box = doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!;
  const hintId = box.getAttribute("aria-describedby")!;
  const hintText = doc.getElementById(hintId)?.textContent ?? "";
  assert.match(hintText, /Enter/i);
  assert.match(hintText, /Shift\+Enter/i);
  assert.equal([...doc.querySelectorAll("#content button")].some((b) => /^Send$/i.test(b.textContent?.trim() ?? "")), false);

  // Cycling example changes when leaving Create empty and returning.
  const firstPlaceholder = box.placeholder;
  assert.ok(firstPlaceholder.startsWith("Try:"));
  nav("profiles");
  nav("studio");
  await until("Create returns", () => doc.querySelector('[data-testid="create-input"]'));
  const secondPlaceholder = doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!.placeholder;
  assert.notEqual(secondPlaceholder, firstPlaceholder, "gray example changes each visit");
});

test("Create: line states, full request with five-line note, Change AI keeps typed words, Enter gates, and paste box only after Copy", async (t) => {
  const { requests, doc, dom, nav, type, until } = await setup(t, undefined, claudeIn("signed-in"));
  let copiedText = "";
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => { copiedText = text; } },
  });

  nav("studio");
  await until("Create renders", () => doc.querySelector('[data-testid="create-input"]'));
  const box = () => doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!;

  // Password/key blocks Enter and warns on the line.
  type(box(), "Deploy with key sk-ant-1234567890abcdefghij12345");
  await until("credential warning shows", () => doc.querySelector('[data-testid="create-line"]')?.textContent?.includes("Take out the password or key to send."));
  pressEnter(box());
  assert.equal(requests["packdeck.draft.list"]().length, 0, "Enter with credential writes no draft");

  // Unclear input asks one question and sends nothing.
  type(box(), "Release stuff");
  await until("unclear line shows", () => doc.querySelector('[data-testid="create-line"]')?.textContent?.includes("Enter asks you one question first"));
  pressEnter(box());
  await until("clarifying question opens", () => doc.querySelector('[data-testid="create-clarify"]'));
  assert.match(doc.querySelector('[data-testid="create-clarify"]')!.textContent!, /Make a new skill, or look in the ones you have\?/);
  assert.equal(requests["packdeck.draft.list"]().length, 0);

  // Clear build prompt shows line with AI name, opens full request in normal text including five-line note, writes zero drafts!
  type(box(), "Write release notes from merged changes");
  await until("line names Claude Code", () => doc.querySelector('[data-testid="create-line-toggle"]')?.textContent?.includes("Claude Code"));
  assert.equal(doc.querySelector('[data-testid="create-paste-box"]'), null, "paste box stays hidden before Copy");

  doc.querySelector<HTMLButtonElement>('[data-testid="create-line-toggle"]')!.click();
  await until("full request opens", () => doc.querySelector('[data-testid="create-request-text"]'));
  const reqRegion = doc.querySelector('[data-testid="create-request-text"]')!;
  assert.equal(reqRegion.tagName, "DIV", "rendered as normal text container, not monospace pre");
  assert.equal(reqRegion.querySelector("mark")?.textContent, "Write release notes from merged changes");
  assert.ok(reqRegion.textContent!.includes(getPrompt("send").text), "includes the fixed five-line note added at sending");
  assert.equal(requests["packdeck.draft.list"]().length, 0, "opening the request preview writes no draft to disk");

  // Change AI opens Settings at Create's AI control, and returning keeps typed words!
  const changeAi = [...doc.querySelectorAll<HTMLButtonElement>('[data-testid="create-line"] button')].find((b) => b.textContent?.trim() === "Change AI")!;
  changeAi.click();
  await until("Settings opens with Create AI control", () => doc.querySelector('[data-focus-key="settings-create-ai"]'));
  nav("studio");
  await until("typed words survive leaving and coming back", () => doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')?.value === "Write release notes from merged changes");

  // Copy copies request and reveals paste box only then.
  const copyBtn = [...doc.querySelectorAll<HTMLButtonElement>('[data-testid="create-line"] button')].find((b) => b.textContent?.trim() === "Copy")!;
  copyBtn.click();
  await until("paste box appears after Copy", () => doc.querySelector('[data-testid="create-paste-box"]'));
  assert.ok(copiedText.includes("Write release notes from merged changes"));
  assert.match(doc.querySelector('[data-testid="create-paste-box"]')!.textContent!, /Copied\. Paste the AI’s whole reply here\./);
});

test("Create: frameless reply, Save to Library, skill page opens on words with only working rows, and Drafts appears", async (t) => {
  const { dir, doc, button, nav, type, until } = await setup(t, undefined, withReplyFile);
  const skillReply = {
    name: "release-notes",
    description: "Turns merged changes into short release notes.",
    files: [{
      path: "release-notes/SKILL.md",
      text: "---\nname: release-notes\ndescription: Use for release notes and weekly changelogs.\n---\n\n1. List merged changes.\n2. Group them.\n",
    }],
  };
  fs.writeFileSync(path.join(dir, "reply.txt"), JSON.stringify(skillReply));

  nav("studio");
  await until("Create renders", () => doc.querySelector('[data-testid="create-input"]'));
  const box = doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!;
  type(box, "Write release notes from merged changes");
  await until("Claude Code ready", () => doc.querySelector('[data-testid="create-line-toggle"]')?.textContent?.includes("Claude Code"));
  pressEnter(box);

  await until("frameless reply opens", () => doc.querySelector('[data-testid="create-reply"]'));
  assert.ok(doc.querySelector('[data-testid="drafts-button"]')?.textContent?.includes("1 draft"), "Drafts shows once a draft exists");
  assert.ok(button("Save to Library"), "main button says Save to Library");

  // Click skill name to open its own page on its read-only words.
  doc.querySelector<HTMLButtonElement>('[data-testid="open-skill-page"]')!.click();
  await until("skill page loads SKILL.md words", () => doc.querySelector('[data-testid="skill-page-when"]')?.textContent?.includes("Use for release notes"));
  assert.match(doc.querySelector('[data-testid="skill-page-when"]')!.textContent!, /Use for release notes and weekly changelogs\./);
  assert.match(doc.querySelector('[data-testid="skill-page-instructions"]')!.textContent!, /1\. List merged changes\./);
  assert.ok(doc.querySelector('[data-part="safety-check"]'), "Safety check row is present");
  assert.equal(doc.querySelector('[data-testid="create-skill-page"]')?.textContent?.includes("Which agents use it"), false, "unbuilt pick check row is omitted");
  assert.equal(doc.querySelector('[data-testid="create-skill-page"]')?.textContent?.includes("Test in terminal"), false, "unbuilt draft terminal test button is omitted");
});

test("Settings: short first page with Create group, sub-pages, and paused connected AI still shows Disconnect", async (t) => {
  const { requests, doc, button, nav, until } = await setup(t, undefined, (dir) => {
    const accounts = openAccounts(path.join(dir, "accounts"), path.join(dir, "packdeck"));
    accounts.save({
      route: "codex",
      access: fakeCodexAccess(),
      refresh: "rt_paused",
      accountId: "4f0c2d1e-9a8b-4c7d-8e6f-5a4b3c2d1e0f",
      label: "paused@example.com",
      expires: Date.now() + 3_600_000,
      connectedAt: Date.now(),
    });
    return { accountsHome: path.join(dir, "accounts"), ...claudeIn("signed-in")(dir) };
  });

  // Pause route:codex in Plugins while its saved account remains.
  requests["packdeck.plugins.apply"]({ set: { operations: [{ op: "switch", id: "route:codex", enabled: false }] } });

  nav("settings");
  await until("Settings first page renders", () => doc.querySelector('[data-focus-key="settings-create-ai"]'));
  const firstPage = doc.querySelector(".settings")!.textContent ?? "";
  assert.ok(firstPage.includes("Create"));
  assert.ok(firstPage.includes("Make skills for"));
  assert.ok(firstPage.includes("Text size"));
  assert.ok(firstPage.includes("Show details"));
  assert.ok(firstPage.includes("Talk panel"));
  assert.ok(firstPage.includes("Loadout view"));
  assert.ok(firstPage.includes("Restore agent settings"));
  assert.equal(firstPage.includes("Model"), false, "unbuilt Model row is omitted");
  assert.equal(firstPage.includes("Text Packdeck adds"), false, "dropped Text Packdeck adds row is omitted");

  // Open AI connections sub-page and verify paused connected Codex shows Disconnect!
  doc.querySelector<HTMLButtonElement>('[data-testid="settings-open-connections"]')!.click();
  await until("AI connections sub-page loads routes", () => doc.querySelector('tr[aria-label="Codex"]'));
  const codexRow = doc.querySelector('tr[aria-label="Codex"]')!;
  assert.match(codexRow.textContent!, /off/);
  assert.match(codexRow.textContent!, /paused@example\.com/);
  const codexButtons = [...codexRow.querySelectorAll("button")].map((b) => b.textContent?.trim());
  assert.deepEqual(codexButtons, ["Disconnect"], "paused connected AI shows Disconnect instead of Connect");

  // Back to Settings, open Advanced and verify all options remain.
  doc.querySelector<HTMLButtonElement>('[data-focus-key="settings-back"]')!.click();
  await until("back on Settings first page", () => doc.querySelector('[data-testid="settings-open-advanced"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="settings-open-advanced"]')!.click();
  await until("Advanced sub-page renders", () => doc.querySelector('[data-focus-key="fingerprints"]'));
  const advText = doc.querySelector(".settings")!.textContent ?? "";
  assert.ok(advText.includes("Open Plugins and History"));
  assert.ok(advText.includes("Single-skill plugin takeover"));
  assert.ok(advText.includes("Batch switch library skills"));
  assert.ok(advText.includes("Allow package runners"));
  assert.ok(advText.includes("Live reply"));
  assert.ok(advText.includes("Skill fingerprints"));
  assert.ok(button("Inspect"));
});

test("Search or ask offers Ask with typed words, opens Create request for review, and sends nothing", async (t) => {
  let sentCount = 0;
  const { doc, button, type, until } = await setup(
    t,
    (name, result) => {
      if (name === "packdeck.ask.send" || name === "packdeck.send") sentCount++;
      return result;
    },
    claudeIn("signed-in"),
  );

  button("Search or ask").click();
  await waitForDom(doc, "palette opens", () => doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]'));
  const input = doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!;
  type(input, "which skills help me write?");
  await waitForDom(doc, "Ask option appears", () =>
    [...doc.querySelectorAll<HTMLButtonElement>(".command-palette [role=option] button")].find((b) =>
      b.textContent?.includes("Ask: “which skills help me write?”"),
    ),
  );
  const askOption = [...doc.querySelectorAll<HTMLButtonElement>(".command-palette [role=option] button")].find((b) =>
    b.textContent?.includes("Ask: “which skills help me write?”"),
  )!;
  askOption.click();

  await until("Create opens with Ask request open for review", () => doc.querySelector('[data-testid="create-request-text"]'));
  assert.equal(doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')?.value, "which skills help me write?");
  assert.ok(doc.querySelector('[data-testid="create-request-text"]')?.textContent?.includes("which skills help me write?"));
  assert.equal(sentCount, 0, "Search or ask never sends automatically");
});
