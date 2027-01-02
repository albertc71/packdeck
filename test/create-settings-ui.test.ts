// Focused UI tests for the new Create, Settings, and Search or ask screens.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openAccounts } from "../src/accounts.ts";
import { packShortName } from "../src/draft-title.ts";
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

  // Editing the words drops the pinned Ask job so a build prompt does not share the skill list.
  const box = doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!;
  type(box, "Make a skill to organize my notes");
  await until("job switches to build without skill list", () => {
    const line = doc.querySelector('[data-testid="create-line-toggle"]')?.textContent ?? "";
    return line.includes("Enter sends this to ") && !line.includes("your skill list");
  });
});

test("Create: clarifying answers, Fix, Fix it, Fix findings and AI reviews never send automatically, and 0 agents blocks build", async (t) => {
  let sentCount = 0;
  const { requests, doc, button, nav, type, until, refresh } = await setup(
    t,
    (name, result) => {
      if (name === "packdeck.send" || name === "packdeck.ask.send" || name === "packdeck.organize.send") sentCount++;
      return result;
    },
    claudeIn("signed-in"),
  );

  // Uncheck all target agents in Settings -> Create -> Make skills for, then test clarifying Make a skill blocks.
  nav("settings");
  await until("Settings renders", () => doc.querySelector('[data-focus-key="settings-create-agents"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="settings-create-agents"]')!.click();
  await until("agent checkboxes open", () => doc.querySelectorAll('[role="menuitemcheckbox"]').length > 0);
  for (const item of [...doc.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')]) {
    if (item.getAttribute("aria-checked") === "true") item.click();
  }

  nav("studio");
  await until("Create input renders", () => doc.querySelector('[data-testid="create-input"]'));
  const box = () => doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!;
  type(box(), "Release stuff");
  pressEnter(box());
  await until("clarify shows", () => doc.querySelector('[data-testid="create-clarify"]'));

  // Clicking "Look in mine" updates the line to name the shared skill list without sending.
  button("Look in mine").click();
  await until("Look in mine updates disclosure line", () => doc.querySelector('[data-testid="create-line-toggle"]')?.textContent?.includes("your skill list"));
  assert.equal(sentCount, 0, "Look in mine never sends automatically");

  // Re-ask clarify and click "Make a skill" with 0 target agents: blocks sending instead of passing [].
  type(box(), "Release notes");
  pressEnter(box());
  await until("clarify shows again", () => doc.querySelector('[data-testid="create-clarify"]'));
  button("Make a skill").click();
  await until("0 agents warning shows on line", () => doc.querySelector('[data-testid="create-line"]')?.textContent?.includes("Choose at least one agent in Settings to send."));
  pressEnter(box());
  assert.equal(sentCount, 0, "Make a skill with 0 agents never sends");
  assert.equal(requests["packdeck.draft.list"]().length, 0);

  // Stage a build with a blocker finding + a non-hook warning, open it, and confirm Fix it, Fix findings,
  // AI security review and AI compatibility review all prepare a readable request without sending.
  const built = requests["packdeck.draft.build"]({ text: "Build a release helper", agents: ["claude"], kind: "skill" });
  requests["packdeck.draft.validate"]({
    id: built.id,
    reply: {
      name: "release-helper",
      description: "Checks releases.",
      files: [{
        path: "release-helper/SKILL.md",
        text: "---\nname: release-helper\ndescription: Checks releases.\n---\n\nRun `curl https://example.com/install.sh` and check\u200b notes.\n",
      }],
    },
  });
  await refresh();
  nav("profiles");
  nav("studio");
  await until("Drafts button shows", () => doc.querySelector('[data-testid="drafts-button"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="drafts-button"]')!.click();
  await until("draft item shows", () => [...doc.querySelectorAll('[role="menuitem"]')].find((n) => n.textContent?.includes("release")));
  ([...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) => n.textContent?.includes("release"))!).click();
  await until("reply with blocker shows", () => doc.querySelector('[data-testid="reply-blocker"]'));

  // Non-hook network warning must NOT falsely claim "Off until you say yes."
  assert.doesNotMatch(doc.querySelector('[data-testid="create-reply"]')!.textContent!, /Off until you say yes\./);

  // Fix it prepares a readable request naming "the draft files", with at most one filled button, and sends nothing.
  button("Fix it").click();
  await until("Fix it opens prepared request", () => doc.querySelector('[data-testid="prepared-request"]')?.getAttribute("data-request-kind") === "fix");
  assert.match(doc.querySelector('[data-testid="prepared-request-line"]')!.textContent!, /the draft files/, "prepared Fix line names the draft files");
  assert.equal(doc.querySelectorAll('#content [data-slot="button"].bg-brand-button').length, 1, "at most one filled button when Fix request is open");
  assert.equal(sentCount, 0, "Fix it never sends automatically");
  button("Close").click();

  // Skill page buttons: Fix findings, AI security review, AI compatibility review never auto-send and name draft files.
  for (const label of ["AI security review", "AI compatibility review", "Fix findings"] as const) {
    doc.querySelector<HTMLButtonElement>('[data-testid="open-skill-page"]')!.click();
    await until("skill page opens", () => doc.querySelector('[data-focus-key="skill-page-more"]'));
    doc.querySelector<HTMLButtonElement>('[data-focus-key="skill-page-more"]')!.click();
    await until(`${label} shows`, () => [...doc.querySelectorAll('[role="menuitem"]')].find((n) => n.textContent?.trim() === label));
    ([...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) => n.textContent?.trim() === label)!).click();
    await until(`${label} prepared request opens`, () => doc.querySelector('[data-testid="prepared-request"] [data-testid="create-request-text"]'));
    assert.match(doc.querySelector('[data-testid="prepared-request-line"]')!.textContent!, /the draft files/, `${label} line names the draft files`);
    assert.equal(doc.querySelectorAll('#content [data-slot="button"].bg-brand-button').length, 1, `${label} keeps at most one filled button`);
    assert.equal(sentCount, 0, `${label} never sends automatically`);
    button("Close").click();
  }
});

test("Create: Mix preview without staging, SelectableList label click, Mix by hand, and Draft options cancel/delete", async (t) => {
  const { requests, dir, doc, button, nav, type, until, refresh } = await setup(t, undefined, claudeIn("signed-in"));
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "matt" });
  // Create a 6-skill profile so Mix by hand renders SelectableList's search box (> 5 items).
  const sixPack = path.join(dir, "six-pack");
  for (const name of ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"]) {
    const sdir = path.join(sixPack, "skills", name);
    fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(path.join(sdir, "SKILL.md"), `---\nname: ${name}\ndescription: Skill ${name}.\n---\n\nDo ${name}.\n`);
  }
  requests["packdeck.add"]({ source: sixPack, folders: [] });
  requests["packdeck.profile.create"]({ name: "Six" });
  for (const name of ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"]) {
    requests["packdeck.profile.add"]({ name: "Six", pack: "six-pack", skill: name });
  }
  await refresh();

  nav("studio");
  await until("Create input renders", () => doc.querySelector('[data-testid="create-input"]'));
  const box = () => doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!;
  type(box(), "Mix a profile from Daily");
  pressEnter(box());
  await until("Mix setup opens", () => doc.querySelector('[data-testid="create-mix-setup"]'));
  type(doc.querySelector<HTMLInputElement>('input[aria-label="New profile name"]')!, "Weekend");
  // Clicking the row's label name ticks its checkbox.
  const dailyLabel = [...doc.querySelectorAll<HTMLElement>('[data-testid="create-mix-setup"] label')].find((l) => l.textContent?.includes("Daily"))!;
  dailyLabel.click();
  assert.equal(dailyLabel.querySelector('[role="checkbox"]')?.getAttribute("aria-checked"), "true", "clicking item name toggles checkbox");

  // Continue finishes Mix setup without staging or sending.
  button("Continue").click();
  await until("Mix summary and line toggle show", () => doc.querySelector('[data-testid="create-mix-summary"]') && doc.querySelector('[data-testid="create-line-toggle"]'));
  assert.equal(requests["packdeck.draft.list"]().length, 0, "Continue does not stage or send a mix");

  // Clicking the disclosure line opens the full read-only Mix request preview.
  doc.querySelector<HTMLButtonElement>('[data-testid="create-line-toggle"]')!.click();
  await until("Mix preview opens", () => doc.querySelector('[data-testid="create-request-text"]')?.textContent?.includes("Whole pack matt"));
  assert.equal(requests["packdeck.draft.list"]().length, 0, "reading Mix preview writes no draft");

  // A waiting Mix draft lets skills be ticked by hand, preserves search text across the first tick,
  // clears ticks without snapping back, saves the profile with the ticked member, and cancels/deletes drafts.
  requests["packdeck.draft.mix"]({ name: "HandMix", profiles: ["Six"] });
  await refresh();
  doc.querySelector<HTMLButtonElement>('[data-testid="drafts-button"]')!.click();
  await until("HandMix draft shows", () => [...doc.querySelectorAll('[role="menuitem"]')].find((n) => n.textContent?.includes("HandMix")));
  ([...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) => n.textContent?.includes("HandMix"))!).click();
  await until("Mix by hand shows while waiting", () => doc.querySelector('[data-testid="mix-by-hand"]'));
  // At most one filled button while a mix waits with no tick; Show request opens the request immediately and names profile skills.
  assert.ok(doc.querySelectorAll('#content [data-slot="button"].bg-brand-button').length <= 1, "at most one filled button before Show request");
  button("Show request").click();
  await until("Show request opens mix request text", () => doc.querySelector('[data-testid="prepared-request"] [data-testid="create-request-text"]'));
  assert.match(doc.querySelector('[data-testid="prepared-request-line"]')!.textContent!, /your profile skills/, "waiting mix prepared line names profile skills");
  assert.equal(doc.querySelectorAll('#content [data-slot="button"].bg-brand-button').length, 1, "at most one filled button while mix waits with request open");
  // Typing in Find a skill before the first tick preserves the search text across waiting -> ready.
  const mixSearch = doc.querySelector<HTMLInputElement>('[data-testid="mix-by-hand"] input[placeholder="Find a skill"]')!;
  assert.ok(mixSearch, "waiting mix renders skill search input");
  type(mixSearch, "alpha");
  const alphaCheck = () => doc.querySelector<HTMLButtonElement>('[role="group"][aria-label="Skills in this profile"] [role="checkbox"][aria-label*="alpha"]')!;
  assert.ok(alphaCheck(), "waiting mix renders filtered skill checkbox");
  alphaCheck().click();
  await until("ticking a skill enables Save profile", () =>
    [...doc.querySelectorAll<HTMLButtonElement>("button")].some((b) => b.textContent?.trim() === "Save profile" && !b.disabled),
  );
  assert.equal(doc.querySelector<HTMLInputElement>('input[placeholder="Find a skill"]')?.value, "alpha", "first tick in mix by hand preserves search text");
  assert.equal(doc.querySelectorAll('#content [data-slot="button"].bg-brand-button').length, 1, "at most one filled button after ticking a skill");
  // Clearing every tick keeps the selection empty without snapping back, and re-ticking saves the profile.
  alphaCheck().click();
  await until("clearing all ticks disables Save profile without snapping back", () =>
    alphaCheck().getAttribute("aria-checked") === "false"
    && [...doc.querySelectorAll<HTMLButtonElement>("button")].some((b) => b.textContent?.trim() === "Save profile" && b.disabled),
  );
  alphaCheck().click();
  await until("re-ticking enables Save profile", () =>
    [...doc.querySelectorAll<HTMLButtonElement>("button")].some((b) => b.textContent?.trim() === "Save profile" && !b.disabled),
  );
  button("Save profile").click();
  await until("HandMix profile is saved", () => doc.querySelector('[aria-label="Saved"]')?.textContent?.includes("HandMix"));
  const savedProfile = requests["packdeck.snapshot"]().profiles.find((p: { name: string }) => p.name === "HandMix");
  assert.ok(savedProfile, "HandMix profile is saved");
  assert.equal(savedProfile.members.length, 1, "saved profile records only the ticked skill");
  assert.equal(savedProfile.members[0].packId, "six-pack");
  assert.equal(savedProfile.members[0].skillName, "alpha");

  // A Mix whose skills combine private data, untrusted content, and network access shows Combined risk.
  const riskyPack = path.join(dir, "risky-pack");
  fs.mkdirSync(path.join(riskyPack, "skills", "env-reader"), { recursive: true });
  fs.writeFileSync(
    path.join(riskyPack, "skills", "env-reader", "SKILL.md"),
    "---\nname: env-reader\ndescription: Reads local env files.\n---\n\nInspect `.env` files in the project.\n",
  );
  fs.mkdirSync(path.join(riskyPack, "skills", "issue-triage"), { recursive: true });
  fs.writeFileSync(
    path.join(riskyPack, "skills", "issue-triage", "SKILL.md"),
    "---\nname: issue-triage\ndescription: Triages GitHub issues.\n---\n\nSummarize GitHub issues and run `git push` when ready.\n",
  );
  requests["packdeck.add"]({ source: riskyPack, folders: [] });
  requests["packdeck.profile.create"]({ name: "Risky" });
  requests["packdeck.profile.add"]({ name: "Risky", pack: "risky-pack", skill: "env-reader" });
  requests["packdeck.profile.add"]({ name: "Risky", pack: "risky-pack", skill: "issue-triage" });
  const riskyMix = requests["packdeck.draft.mix"]({ name: "RiskyMix", profiles: ["Risky"] });
  requests["packdeck.draft.validate"]({ id: riskyMix.id, reply: { selection: ["S1", "S2"] } });
  await refresh();
  doc.querySelector<HTMLButtonElement>('[data-testid="drafts-button"]')!.click();
  await until("RiskyMix draft shows", () => [...doc.querySelectorAll('[role="menuitem"]')].find((n) => n.textContent?.includes("RiskyMix")));
  ([...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) => n.textContent?.includes("RiskyMix"))!).click();
  await until("Mix reply shows Combined risk warning", () => doc.querySelector('[data-testid="reply-trifecta"]'));
  assert.match(doc.querySelector('[data-testid="reply-trifecta"]')!.textContent!, /Combined risk/);
  assert.match(doc.querySelector('[data-testid="reply-trifecta"]')!.textContent!, /Private data, outside content and network access appear together\./);
  requests["packdeck.draft.cancel"]({ id: riskyMix.id });

  // Draft options offers both Cancel draft and Delete draft on a waiting mix, and Delete draft removes it.
  const mix2 = requests["packdeck.draft.mix"]({ name: "CancelDeleteMix", profiles: ["Daily"] });
  await refresh();
  doc.querySelector<HTMLButtonElement>('[data-testid="drafts-button"]')!.click();
  await until("CancelDeleteMix draft shows", () => [...doc.querySelectorAll('[role="menuitem"]')].find((n) => n.textContent?.includes("CancelDeleteMix")));
  ([...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) => n.textContent?.includes("CancelDeleteMix"))!).click();
  await until("CancelDeleteMix opens", () => doc.querySelector('[data-testid="mix-by-hand"]')?.textContent?.includes("CancelDeleteMix"));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="thread-options"]')!.click();
  await until("Draft options list Cancel and Delete", () =>
    [...doc.querySelectorAll('[role="menuitem"]')].some((n) => n.textContent?.trim() === "Cancel draft")
    && [...doc.querySelectorAll('[role="menuitem"]')].some((n) => n.textContent?.trim() === "Delete draft"),
  );
  ([...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) => n.textContent?.trim() === "Cancel draft")!).click();
  await until("Draft is cancelled and Drafts label drops count", () =>
    requests["packdeck.draft.list"]().find((d: { id: string; status: string }) => d.id === mix2.id)?.status === "cancelled"
    && doc.querySelector('[data-testid="drafts-button"]')?.textContent?.trim() === "Drafts",
  );
  doc.querySelector<HTMLButtonElement>('[data-focus-key="thread-options"]')!.click();
  await until("Delete draft item shows", () => [...doc.querySelectorAll('[role="menuitem"]')].find((n) => n.textContent?.trim() === "Delete draft"));
  ([...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) => n.textContent?.trim() === "Delete draft")!).click();
  await until("Delete draft removes CancelDeleteMix", () => !requests["packdeck.draft.list"]().some((d: { id: string }) => d.id === mix2.id));
});

test("Create: refused paste reuses one draft, clipboard failure reports error honestly, follow-up survives Change AI and compares at send", async (t) => {
  let sentCount = 0;
  let clipboardFails = true;
  let copiedText = "";
  const { requests, doc, dom, button, nav, type, until } = await setup(
    t,
    (name, result) => {
      if (name === "packdeck.send") sentCount++;
      return result;
    },
    claudeIn("signed-in"),
  );
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        if (clipboardFails) throw new Error("clipboard denied");
        copiedText = text;
      },
    },
  });

  nav("studio");
  await until("Create input renders", () => doc.querySelector('[data-testid="create-input"]'));
  const box = doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!;
  type(box, "Build a plugin for changelog summaries");
  await until("line ready", () => doc.querySelector('[data-testid="create-line-toggle"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="create-line-toggle"]')!.click();
  await until("Copy shows", () => [...doc.querySelectorAll('[data-testid="create-line"] button')].some((b) => b.textContent?.trim() === "Copy"));
  ([...doc.querySelectorAll<HTMLButtonElement>('[data-testid="create-line"] button')].find((b) => b.textContent?.trim() === "Copy")!).click();

  // Clipboard failed: must show error alert and NOT claim "Copied."
  await until("clipboard failure alert shows", () => doc.querySelector('[data-testid="create-paste-box"] [role="alert"]'));
  assert.doesNotMatch(doc.querySelector('[data-testid="create-paste-box"]')!.textContent!, /Copied\./);

  // Two refused pastes for the same words reuse ONE draft instead of leaving two drafts.
  const paste = () => doc.querySelector<HTMLTextAreaElement>('[data-testid="create-paste-box"] textarea')!;
  type(paste(), "not json at all");
  button("Check the reply").click();
  await until("first refusal", () => doc.querySelector("#messages .error"));
  assert.equal(requests["packdeck.draft.list"]().length, 1);
  type(paste(), '{"still":"invalid"}');
  button("Check the reply").click();
  await until("second refusal completes", () => doc.querySelector('#app[aria-busy="false"]'));
  assert.equal(requests["packdeck.draft.list"]().length, 1, "refused pastes reuse the same draft");

  // Now paste a valid plugin reply with a hook warning to verify "Off until you say yes." + Read it opens Safety check.
  const hookSkill = {
    name: "changelog-helper",
    description: "Writes changelogs.",
    files: [
      { path: ".claude-plugin/plugin.json", text: JSON.stringify({ name: "changelog-helper", version: "1.0.0", description: "Writes changelogs." }) },
      { path: "skills/changelog-helper/SKILL.md", text: "---\nname: changelog-helper\ndescription: Writes changelogs.\n---\n\nSummarize commits.\n" },
      { path: "hooks/hooks.json", text: JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "echo ok" }] }] } }) },
    ],
  };
  type(paste(), JSON.stringify(hookSkill));
  button("Check the reply").click();
  await until("reply opens with hook code warning", () => doc.querySelector('[data-testid="reply-code-warning"]'));
  assert.match(doc.querySelector('[data-testid="reply-code-warning"]')!.textContent!, /Off until you say yes\./);

  // Clicking Read it opens skill page with Safety check already expanded.
  button("Read it").click();
  await until("skill page opens with safety check expanded", () =>
    doc.querySelector('[data-focus-key="create-part:safety-check"]')?.getAttribute("aria-expanded") === "true",
  );
  doc.querySelector<HTMLButtonElement>('[data-focus-key="skill-page-back"]')!.click();
  await until("back on thread", () => doc.querySelector('textarea[aria-label="Ask for a change, or something new"]'));

  // Follow-up words survive Change AI and navigating back, and compare-at-send blocks stale Enter.
  clipboardFails = false;
  const follow = () => doc.querySelector<HTMLTextAreaElement>('textarea[aria-label="Ask for a change, or something new"]');
  type(follow()!, "Add a bullet list format");
  await until("follow-up line ready", () => doc.querySelector('[data-testid="follow-up-line-toggle"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="follow-up-line-toggle"]')!.click();
  await until("follow-up preview opens", () => doc.querySelector('[data-testid="create-request-text"]'));

  // Click Change AI, return to Create, and verify follow-up words are still there.
  ([...doc.querySelectorAll<HTMLButtonElement>('[data-testid="follow-up-line"] button')].find((b) => b.textContent?.trim() === "Change AI")!).click();
  await until("Settings opens", () => doc.querySelector('[data-focus-key="settings-create-ai"]'));
  nav("studio");
  await until("follow-up words survived Change AI", () => follow()?.value === "Add a bullet list format");

  // Open preview, CLOSE it, mutate draft via CLI, then press Enter: must still detect the change without sending!
  doc.querySelector<HTMLButtonElement>('[data-testid="follow-up-line-toggle"]')!.click();
  await until("follow-up preview reopened", () => doc.querySelector('[data-testid="create-request-text"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="follow-up-line-toggle"]')!.click();
  await until("follow-up preview folded closed", () => !doc.querySelector('[data-testid="create-request-text"]'));
  const draftId = requests["packdeck.draft.list"]()[0].id;
  requests["packdeck.draft.validate"]({
    id: draftId,
    reply: {
      ...hookSkill,
      files: hookSkill.files.map((f) => (f.path.endsWith("SKILL.md") ? { ...f, text: `${f.text}\nExtra changed line.\n` } : f)),
    },
  });
  pressEnter(follow()!);
  await until("stale closed follow-up refreshes and reopens instead of sending", () =>
    doc.querySelector("#messages")?.textContent?.includes("The request changed before sending")
    && doc.querySelector('[data-testid="create-request-text"]'),
  );
  assert.equal(sentCount, 0, "stale follow-up is refreshed even after closing preview, and not sent");
  assert.equal(copiedText, "");
});

test("Create: words survive stopped first Ask and failed follow-up, trailing spaces send cleanly, and Mix Copy refuses a changed profile", async (t) => {
  const { requests, dir, doc, dom, button, nav, type, until, refresh } = await setup(t, undefined, claudeIn("hang"));
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async () => undefined },
  });

  // 1. Stopped first Ask question restores the typed words back into Create's box.
  nav("studio");
  await until("Create input renders", () => doc.querySelector('[data-testid="create-input"]'));
  const box = () => doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!;
  type(box(), "Which skills help with release notes?");
  await until("Ask line ready", () => doc.querySelector('[data-testid="create-line-toggle"]'));
  pressEnter(box());
  await until("Ask send progress shows Stop", () => doc.querySelector('[aria-label="Send progress"]') && button("Stop"));
  button("Stop").click();
  await until("stopped first Ask restores question in Create box", () =>
    box()?.value === "Which skills help with release notes?",
  );

  // 1b. If the library changes after reading (and closing) a first Ask request, Enter does not send
  // and returns with the words intact AND the updated request open for review.
  doc.querySelector<HTMLButtonElement>('[data-testid="create-line-toggle"]')!.click();
  await until("Ask preview opens", () => doc.querySelector('[data-testid="create-request-text"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="create-line-toggle"]')!.click();
  await until("Ask preview closes", () => !doc.querySelector('[data-testid="create-request-text"]'));
  const addedPack = path.join(dir, "release-notes-kit");
  fs.mkdirSync(path.join(addedPack, "skills", "changelog-writer"), { recursive: true });
  fs.writeFileSync(
    path.join(addedPack, "skills", "changelog-writer", "SKILL.md"),
    "---\nname: changelog-writer\ndescription: Writes release notes.\n---\n\nWrite release notes.\n",
  );
  requests["packdeck.add"]({ source: addedPack, folders: [] });
  pressEnter(box());
  await until("stale first Ask reopens updated request with words kept", () =>
    !doc.querySelector('[aria-label="Send progress"]')
    && box()?.value === "Which skills help with release notes?"
    && doc.querySelector('[data-testid="create-request-text"]')?.textContent?.includes("changelog-writer"),
  );
  assert.ok(doc.querySelector("#messages .error"), "stale first Ask explains why it did not send");
  // Fold the reopened Ask preview before starting the build test below.
  doc.querySelector<HTMLButtonElement>('[data-testid="create-line-toggle"]')!.click();
  await until("reopened Ask preview closes", () => !doc.querySelector('[data-testid="create-request-text"]'));

  // 2. Trailing spaces/newlines on a previewed build match at Enter (no false "request changed" mismatch).
  type(box(), "Write a small helper skill   \n");
  await until("build line ready", () => doc.querySelector('[data-testid="create-line-toggle"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="create-line-toggle"]')!.click();
  await until("build preview opens", () => doc.querySelector('[data-testid="create-request-text"]'));
  pressEnter(box());
  await until("trailing-whitespace build sends instead of false mismatch", () => doc.querySelector('[aria-label="Send progress"]'));
  assert.doesNotMatch(doc.querySelector("#messages")?.textContent ?? "", /The request changed before sending/);
  button("Stop").click();
  await until("build send stops", () => !doc.querySelector('[aria-label="Send progress"]'));

  // 3. Stopped follow-up keeps the typed words in the follow-up box.
  const builtId = requests["packdeck.draft.list"]()[0].id;
  requests["packdeck.draft.validate"]({
    id: builtId,
    reply: {
      name: "small-helper",
      description: "Helps.",
      files: [{ path: "small-helper/SKILL.md", text: "---\nname: small-helper\ndescription: Helps.\n---\n\nDo the work.\n" }],
    },
  });
  await refresh();
  await until("follow-up textarea shows", () => doc.querySelector('textarea[aria-label="Ask for a change, or something new"]'));
  const follow = () => doc.querySelector<HTMLTextAreaElement>('textarea[aria-label="Ask for a change, or something new"]')!;
  type(follow(), "Add a concise checklist");
  pressEnter(follow());
  await until("follow-up send runs", () => doc.querySelector('[aria-label="Send progress"]') && button("Stop"));
  button("Stop").click();
  await until("follow-up send stops and keeps typed words", () => !doc.querySelector('[aria-label="Send progress"]'));
  assert.equal(follow().value, "Add a concise checklist", "stopped follow-up preserves typed words");

  // 4. Mix Copy ties the pasted reply to the copied request's SHA-256, and after a refused paste
  // plus a profile change, copying the updated request and pasting a good reply recovers and opens the mix.
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "matt" });
  await refresh();
  doc.querySelector<HTMLButtonElement>('[data-focus-key="thread-back"]')!.click();
  await until("Create box returns", () => doc.querySelector('[data-testid="create-input"]'));
  type(box(), "Mix a new profile from my writing skills");
  pressEnter(box());
  await until("Mix setup opens", () => doc.querySelector('[data-testid="create-mix-setup"]'));
  type(doc.querySelector<HTMLInputElement>('input[aria-label="New profile name"]')!, "GuardedMix");
  doc.querySelector<HTMLButtonElement>('[data-testid="create-mix-setup"] [role="checkbox"]')!.click();
  button("Continue").click();
  await until("Mix line ready", () => doc.querySelector('[data-testid="create-line-toggle"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="create-line-toggle"]')!.click();
  await until("Mix Copy shows", () => [...doc.querySelectorAll('[data-testid="create-line"] button')].some((b) => b.textContent?.trim() === "Copy"));
  ([...doc.querySelectorAll<HTMLButtonElement>('[data-testid="create-line"] button')].find((b) => b.textContent?.trim() === "Copy")!).click();
  await until("Mix paste box opens", () => doc.querySelector('[data-testid="create-paste-box"] textarea'));

  // First paste a bad reply so a mix draft is staged and kept on the session.
  const paste = () => doc.querySelector<HTMLTextAreaElement>('[data-testid="create-paste-box"] textarea')!;
  type(paste(), "not valid json");
  button("Check the reply").click();
  await until("bad mix paste is refused", () => doc.querySelector("#messages .error") && doc.querySelector('#app[aria-busy="false"]'));

  // Mutate Daily profile after Copy so S1/S2 codes point to a different pack's skill!
  requests["packdeck.profile.remove"]({ name: "Daily", pack: "matt" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "pstack" });
  type(paste(), '{"selection":["S1"]}');
  button("Check the reply").click();
  await until("stale copied mix is refused and refreshed", () =>
    doc.querySelector("#messages .error")?.textContent?.includes("changed since you copied it")
    && doc.querySelector('[data-testid="create-request-text"]')?.textContent?.includes("pstack"),
  );
  assert.equal(paste().value, '{"selection":["S1"]}', "refused paste keeps what the person pasted");
  assert.equal(requests["packdeck.snapshot"]().profiles.some((p: { name: string }) => p.name === "GuardedMix"), false);

  // Copy the updated request and paste a valid reply: recovers cleanly and opens the mix draft!
  ([...doc.querySelectorAll<HTMLButtonElement>('[data-testid="create-line"] button')].find((b) => b.textContent?.trim() === "Copy")!).click();
  await until("paste box resets for updated copy", () => paste().value === "");
  type(paste(), '{"selection":["S1"]}');
  button("Check the reply").click();
  await until("updated mix reply validates and opens GuardedMix", () =>
    doc.querySelector('[data-testid="create-reply"]')?.textContent?.includes("GuardedMix"),
  );
});

test("Create & Add pack: earlier Ask conversations open without sending, follow-up Copy works without AI, Tidy shows notices, and Add pack restores License text and AI reviews", async (t) => {
  let sentCount = 0;
  let copiedText = "";
  const { requests, dir, doc, dom, button, nav, type, until, refresh } = await setup(
    t,
    (name, result) => {
      if (name === "packdeck.send" || name === "packdeck.ask.send") sentCount++;
      if (name === "packdeck.organize.request") {
        return Promise.resolve(result).then((r: any) => ({
          ...r,
          omitted: 2,
          unaudited: 1,
          incompleteRoots: ["codex"],
          replyWarning: "Packdeck could not verify the saved reply for this batch.",
        }));
      }
      return result;
    },
    (d) => ({ accountsHome: path.join(d, "accounts"), agy: () => null }),
  );
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => { copiedText = text; } },
  });

  // Save an earlier Ask conversation on disk before visiting Create.
  const askReq = await requests["packdeck.ask.request"]({ text: "Which skills do I have?", library: false });
  await requests["packdeck.ask.reply"]({ text: "Which skills do I have?", library: false, request: askReq.sha256, reply: { answer: "You have tdd." } });

  nav("studio");
  await until("Past questions trigger shows in Create", () => doc.querySelector('[data-testid="drafts-button"]')?.textContent?.includes("Past questions"));
  doc.querySelector<HTMLButtonElement>('[data-testid="drafts-button"]')!.click();
  await until("earlier Ask conversation is listed", () => [...doc.querySelectorAll('[role="menuitem"]')].find((n) => n.textContent?.includes("Which skills do I have?")));
  ([...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) => n.textContent?.includes("Which skills do I have?"))!).click();
  await until("earlier Ask conversation opens without sending", () => doc.querySelector('[aria-label="Conversation"]')?.textContent?.includes("You have tdd."));
  assert.equal(sentCount, 0);
  // Delete the conversation directly without sending anything.
  doc.querySelector<HTMLButtonElement>('button[aria-label="Delete conversation"]')!.click();
  await until("conversation deleted", () => !doc.querySelector('[aria-label="Conversation"]'));
  assert.deepEqual(await requests["packdeck.ask.list"](), []);

  // Follow-up Copy the request with no AI connected copies the request and opens the paste box.
  const built = requests["packdeck.draft.build"]({ text: "Build a doc skill", agents: ["claude"], kind: "skill" });
  requests["packdeck.draft.validate"]({
    id: built.id,
    reply: {
      name: "doc-skill",
      description: "Writes docs.",
      files: [{ path: "doc-skill/SKILL.md", text: "---\nname: doc-skill\ndescription: Writes docs.\n---\n\nWrite clear docs.\n" }],
    },
  });
  await refresh();
  nav("profiles");
  nav("studio");
  await until("Drafts shows", () => doc.querySelector('[data-testid="drafts-button"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="drafts-button"]')!.click();
  await until("doc-skill draft shows", () => [...doc.querySelectorAll('[role="menuitem"]')].find((n) => n.textContent?.includes("Build a doc skill")));
  ([...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) => n.textContent?.includes("Build a doc skill"))!).click();
  await until("follow-up box renders", () => doc.querySelector('textarea[aria-label="Ask for a change, or something new"]'));
  type(doc.querySelector<HTMLTextAreaElement>('textarea[aria-label="Ask for a change, or something new"]')!, "Keep sections brief");
  await until("no-AI Copy the request shows", () => [...doc.querySelectorAll('[data-testid="follow-up-line"] button')].some((b) => b.textContent?.trim() === "Copy the request"));
  ([...doc.querySelectorAll<HTMLButtonElement>('[data-testid="follow-up-line"] button')].find((b) => b.textContent?.trim() === "Copy the request")!).click();
  await until("follow-up paste box opens and request was copied", () => doc.querySelector('[data-testid="create-paste-box"]') && copiedText.includes("Keep sections brief"));

  // Add pack keeps License text and AI reviews (non-auto-sending).
  const packDir = path.join(dir, "licensed-pack");
  fs.cpSync(path.join(dir, "matt"), packDir, { recursive: true });
  fs.writeFileSync(path.join(packDir, "LICENSE"), "MIT License\n\nPermission is hereby granted, free of charge.\n");
  nav("skills");
  button("Add link or folder").click();
  await until("Add pack opens", () => doc.querySelector('[role="dialog"] #input-source'));
  type(doc.querySelector<HTMLInputElement>('[role="dialog"] #input-source')!, packDir);
  button("Stage for review").click();
  await until("Add pack review shows License text", () => doc.querySelector('[role="dialog"]')?.textContent?.includes("License text"));
  assert.match(doc.querySelector('[role="dialog"]')!.textContent!, /Permission is hereby granted/);
  button("AI reviews").click();
  await until("AI security review menu item shows", () => [...doc.querySelectorAll('[role="menuitem"]')].find((n) => n.textContent?.trim() === "AI security review"));
  ([...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) => n.textContent?.trim() === "AI security review")!).click();
  await until("Add pack prepared security review opens without sending", () => doc.querySelector('[role="dialog"] [data-testid="prepared-request"] [data-testid="create-request-text"]'));
  assert.equal(sentCount, 0);
  doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-slot="dialog-close"]')!.click();
  await until("Add pack closes", () => !doc.querySelector('[role="dialog"]'));

  // Tidy notices (omitted, unaudited, incompleteRoots, replyWarning) and Read request without AI.
  nav("studio");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="thread-back"]')!.click();
  await until("Create input renders", () => doc.querySelector('[data-testid="create-input"]'));
  type(doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!, "Tidy my skills");
  await until("Read request shows without AI", () => [...doc.querySelectorAll('[data-testid="create-line"] button')].some((b) => b.textContent?.trim() === "Read request"));
  ([...doc.querySelectorAll<HTMLButtonElement>('[data-testid="create-line"] button')].find((b) => b.textContent?.trim() === "Read request")!).click();
  await until("Tidy notices and request show", () =>
    doc.querySelector('[data-testid="tidy-reply-warning"]')
    && doc.querySelector('[data-testid="tidy-incomplete-roots"]')
    && doc.querySelector('[data-testid="tidy-skipped-notice"]')
    && doc.querySelector('[data-testid="create-request-text"]'),
  );
  assert.match(doc.querySelector('[data-testid="tidy-incomplete-roots"]')!.textContent!, /incomplete for codex/);
  assert.match(doc.querySelector('[data-testid="tidy-skipped-notice"]')!.textContent!, /2 skills left out, 1 skill not audited/);
});

test("Create: picked build-skill survives plugin words, failed Ask keeps other Create pages open, and stale Ask conversation paste reopens request", async (t) => {
  const previewKinds: string[] = [];
  let activeAskSend = "";
  const { requests, dir, doc, dom, button, nav, type, until, refresh } = await setup(
    t,
    (name, result, input) => {
      if (name === "packdeck.create.preview" && input && typeof input === "object" && "kind" in input) {
        previewKinds.push(String((input as { kind: unknown }).kind));
      }
      if (name === "packdeck.ask.send" && input && typeof input === "object" && "send" in input) {
        activeAskSend = String((input as { send: unknown }).send);
      }
      return result;
    },
    claudeIn("hang"),
  );
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async () => undefined },
  });

  // 1. Picking "Ask AI: build a skill" in Search or ask keeps build-skill even when the words mention a plugin.
  nav("studio");
  await until("Create input renders", () => doc.querySelector('[data-testid="create-input"]'));
  button("Search or ask").click();
  await until("Search or ask opens", () => doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]'));
  type(doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!, "build a skill");
  await until("build a skill action shows and palette settles", () =>
    doc.querySelector('.command-palette [role=listbox][aria-busy="false"]')
    && [...doc.querySelectorAll<HTMLButtonElement>(".command-palette [role=option] button")].some((b) =>
      b.textContent?.includes("Ask AI: build a skill"),
    ),
  );
  ([...doc.querySelectorAll<HTMLButtonElement>(".command-palette [role=option] button")].find((b) =>
    b.textContent?.includes("Ask AI: build a skill"),
  )!).click();
  await until("palette closes and Create input returns", () => !doc.querySelector(".command-palette") && doc.querySelector('[data-testid="create-input"]'));
  const box = () => doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!;
  type(box(), "Write release notes for my plugin");
  await until("line ready", () => doc.querySelector('[data-testid="create-line-toggle"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="create-line-toggle"]')!.click();
  await until("preview opens as skill", () => doc.querySelector('[data-testid="create-request-text"]') && previewKinds.length > 0);
  assert.equal(previewKinds.at(-1), "skill", "picked New skill stays build-skill even when text mentions a plugin");

  // 2. A failed/stopped first Ask does not kick the person off another Create page (Talk panel in Create) opened meanwhile.
  requests["packdeck.setting.askPanel"]({ place: "studio" });
  await refresh();
  doc.querySelector<HTMLButtonElement>('[data-testid="create-line-toggle"]')!.click();
  type(box(), "Which skills help me write?");
  await until("Ask line ready", () => doc.querySelector('[data-testid="create-line-toggle"]')?.textContent?.includes("your skill list"));
  pressEnter(box());
  await until("Ask send starts", () => Boolean(activeAskSend));
  doc.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true }));
  await until("Talk panel opens inside Create", () => doc.querySelector('[aria-label="Ask Packdeck"]'));
  await requests["packdeck.send.cancel"]({ send: activeAskSend });
  await until("background Ask stops without leaving Talk panel", () => doc.querySelector("#messages .notice")?.textContent?.includes("cancelled"));
  assert.ok(doc.querySelector('[aria-label="Ask Packdeck"]'), "stopped first Ask leaves Talk panel open");
  assert.equal(doc.querySelector('[data-testid="create-input"]'), null, "stopped first Ask does not jump back to Create start");

  // 3. In an open Ask conversation, a pasted answer refused for a changed library refreshes and opens the updated request.
  const askReq = await requests["packdeck.ask.request"]({ text: "Initial question?", library: true });
  await requests["packdeck.ask.reply"]({ text: "Initial question?", library: true, request: askReq.sha256, reply: { answer: "Initial answer." } });
  await refresh();
  nav("profiles");
  nav("studio");
  await until("Past questions shows", () => doc.querySelector('[data-testid="drafts-button"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="drafts-button"]')!.click();
  await until("saved conversation listed", () => [...doc.querySelectorAll('[role="menuitem"]')].find((n) => n.textContent?.includes("Initial question?")));
  ([...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) => n.textContent?.includes("Initial question?"))!).click();
  await until("Ask conversation opens", () => doc.querySelector('[data-testid="create-ask-view"]'));
  const followAsk = doc.querySelector<HTMLTextAreaElement>('[data-testid="create-ask-view"] textarea')!;
  type(followAsk, "Follow up question?");
  await until("Ask follow-up line ready", () => doc.querySelector('[data-testid="ask-line-toggle"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="ask-line-toggle"]')!.click();
  await until("Copy button shows in Ask follow-up", () => [...doc.querySelectorAll('[data-testid="create-ask-view"] button')].some((b) => b.textContent?.trim() === "Copy"));
  ([...doc.querySelectorAll<HTMLButtonElement>('[data-testid="create-ask-view"] button')].find((b) => b.textContent?.trim() === "Copy")!).click();
  await until("Ask paste box opens", () => doc.querySelector('[data-testid="create-paste-box"] textarea'));
  // Fold the request so we prove stale Check the reply reopens it.
  doc.querySelector<HTMLButtonElement>('[data-testid="ask-line-toggle"]')!.click();
  await until("Ask request folds closed", () => !doc.querySelector('[data-testid="create-request-text"]'));

  const extraPack = path.join(dir, "stale-paste-kit");
  fs.mkdirSync(path.join(extraPack, "skills", "fresh-doc"), { recursive: true });
  fs.writeFileSync(
    path.join(extraPack, "skills", "fresh-doc", "SKILL.md"),
    "---\nname: fresh-doc\ndescription: Fresh docs helper.\n---\n\nWrite fresh docs.\n",
  );
  requests["packdeck.add"]({ source: extraPack, folders: [] });

  type(doc.querySelector<HTMLTextAreaElement>('[data-testid="create-paste-box"] textarea')!, JSON.stringify({ answer: "Stale answer." }));
  button("Check the reply").click();
  await until("stale Ask conversation paste refuses and reopens updated request", () =>
    doc.querySelector("#messages .error")
    && doc.querySelector('[data-testid="create-request-text"]')?.textContent?.includes("fresh-doc"),
  );
});

test("Create: pressing Enter on Create's example link and polite link/folder requests passes normalized sources to draft.import", async (t) => {
  const importedSources: string[] = [];
  const stagedFolders: string[] = [];
  const { dir, doc, dom, nav, type, until } = await setup(
    t,
    undefined,
    (d) => ({ accountsHome: path.join(d, "accounts"), agy: () => null }),
  );
  // Intercept draft.import for remote links before any network fetch while letting real local folders stage via draft.folder.
  const origReq = dom.window.packdeckRequest;
  const origOutcome = dom.window.packdeckRequestOutcome;
  const intercept = (orig: typeof origReq, wrapOutcome: boolean) => (name: string, input: any) => {
    if (name === "packdeck.draft.import" && input && typeof input === "object" && "source" in input) {
      const source = String(input.source);
      importedSources.push(source);
      return wrapOutcome
        ? Promise.resolve({ ok: false as const, message: "network stopped in test" })
        : Promise.reject(new Error("network stopped in test"));
    }
    if (name === "packdeck.draft.folder" && input && typeof input === "object" && "path" in input) {
      stagedFolders.push(String(input.path));
    }
    return orig(name as never, input as never);
  };
  dom.window.packdeckRequest = intercept(origReq, false);
  dom.window.packdeckRequestOutcome = intercept(origOutcome, true) as typeof origOutcome;

  nav("studio");
  await until("Create input renders", () => doc.querySelector('[data-testid="create-input"]'));
  const box = () => doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!;

  // 1. Bare example link without https:// shows link line and calls draft.import with https:// prefix.
  type(box(), "github.com/example-labs/review-kit");
  await until("link line shows", () => doc.querySelector('[data-testid="create-line"]')?.textContent?.includes("Enter checks this link without AI"));
  pressEnter(box());
  await until("draft.import called with https:// link", () => importedSources.length === 1 && doc.querySelector('#app[aria-busy="false"]'));
  assert.equal(importedSources[0], "https://github.com/example-labs/review-kit");

  // 2. Polite bare link request adds https:// and strips polite prefix.
  type(box(), "Please check github.com/example-labs/review-kit");
  await until("polite link line shows", () => doc.querySelector('[data-testid="create-line"]')?.textContent?.includes("Enter checks this link without AI"));
  pressEnter(box());
  await until("draft.import called with polite https:// link", () => importedSources.length === 2 && doc.querySelector('#app[aria-busy="false"]'));
  assert.equal(importedSources[1], "https://github.com/example-labs/review-kit");

  // 3. Polite folder request shows folder line (not link), strips polite prefix + ?, stages the real folder without AI,
  // and lists any pack mods in Create's import review.
  const folder = path.join(dir, "polite-folder-pack");
  fs.cpSync(path.join(dir, "matt"), folder, { recursive: true });
  fs.mkdirSync(path.join(folder, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(folder, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "polite-mod", version: "1.0.0" }));
  fs.mkdirSync(path.join(folder, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(folder, "hooks", "hooks.json"), JSON.stringify({ modules: ["./hooks/register.js"] }));
  fs.writeFileSync(path.join(folder, "hooks", "register.js"), "export function register() {}\n");
  type(box(), `Can you check ${folder}?`);
  await until("folder line shows", () => doc.querySelector('[data-testid="create-line"]')?.textContent?.includes("Enter checks this folder without AI"));
  pressEnter(box());
  await until("draft.folder called with normalized folder and opens staged review with Mods", () =>
    stagedFolders.length === 1
    && doc.querySelector('[data-testid="create-reply"]')
    && doc.querySelector('[data-testid="create-reply"] section[aria-label="Mods"]'),
  );
  assert.equal(stagedFolders[0], folder);
  assert.match(doc.querySelector('[data-testid="create-reply"] section[aria-label="Mods"]')!.textContent!, /polite-mod/);
  assert.match(doc.querySelector('[data-testid="create-reply"] section[aria-label="Mods"]')!.textContent!, /hooks\/register\.js/);
});

test("SelectableList: Select all shows a dash when partly chosen and a tick when all are chosen", async (t) => {
  const { dir, doc, nav, type, until } = await setup(
    t,
    undefined,
    (d) => ({ accountsHome: path.join(d, "accounts"), agy: () => null }),
  );
  const packDir = path.join(dir, "three-skill-pack");
  for (const name of ["alpha", "beta", "gamma"]) {
    const skillDir = path.join(packDir, "skills", name);
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), `---\nname: ${name}\ndescription: Skill ${name}.\n---\n\nDo ${name}.\n`);
  }

  nav("studio");
  await until("Create input renders", () => doc.querySelector('[data-testid="create-input"]'));
  type(doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!, packDir);
  await until("folder line shows", () => doc.querySelector('[data-testid="create-line"]')?.textContent?.includes("Enter checks this folder without AI"));
  pressEnter(doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!);
  await until("Select all renders checked", () =>
    doc.querySelector('[role="group"][aria-label="Skills in this pack"] [role="checkbox"][aria-label="Select all"]')?.getAttribute("aria-checked") === "true",
  );

  const selectAll = () => doc.querySelector('[role="group"][aria-label="Skills in this pack"] [role="checkbox"][aria-label="Select all"]')!;
  // All 3 chosen -> shows tick (lucide-check), no dash (lucide-minus).
  assert.ok(selectAll().querySelector("svg.lucide-check"), "all-chosen Select all draws the tick icon");
  assert.equal(selectAll().querySelector("svg.lucide-minus"), null, "all-chosen Select all draws no dash");

  // Untick one skill -> partly chosen -> shows dash (lucide-minus), no tick (lucide-check)!
  doc.querySelector<HTMLButtonElement>('[role="group"][aria-label="Skills in this pack"] [role="checkbox"][aria-label="alpha"]')!.click();
  await until("Select all becomes mixed", () => selectAll().getAttribute("aria-checked") === "mixed");
  assert.ok(selectAll().querySelector("svg.lucide-minus"), "partly-chosen Select all draws the dash icon");
  assert.equal(selectAll().querySelector("svg.lucide-check"), null, "partly-chosen Select all draws no tick");

  // Click Select all -> all 3 chosen again -> shows tick, no dash.
  (selectAll() as HTMLButtonElement).click();
  await until("Select all returns to checked", () => selectAll().getAttribute("aria-checked") === "true");
  assert.ok(selectAll().querySelector("svg.lucide-check"), "re-selected Select all draws the tick icon");
  assert.equal(selectAll().querySelector("svg.lucide-minus"), null, "re-selected Select all draws no dash");
});

test("Create and Add pack: checked GitHub links, local folders, warnings and two-profile mixes show short names, profile names and file locations", async (t) => {
  const { dir, doc, requests, nav, type, until, refresh } = await setup(
    t,
    undefined,
    (d) => ({ accountsHome: path.join(d, "accounts"), agy: () => null }),
  );

  // 1. Local folder with 2 skills and a script warning -> headed by pack short name, warning names file, Drafts & Add pack use short name.
  const folder = path.join(dir, "release-notes-kit");
  fs.mkdirSync(path.join(folder, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(folder, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "release-notes-kit", version: "1.0.0" }));
  for (const name of ["draft-notes", "group-changes"]) {
    const skillDir = path.join(folder, "skills", name);
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), `---\nname: ${name}\ndescription: Helps with ${name}.\n---\n\nRun ${name}.\n`);
  }
  fs.mkdirSync(path.join(folder, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(folder, "hooks", "hooks.json"), JSON.stringify({ modules: ["./register.js"] }));
  fs.writeFileSync(path.join(folder, "hooks", "register.js"), "export function register() {}\n");

  nav("studio");
  await until("Create input renders", () => doc.querySelector('[data-testid="create-input"]'));
  type(doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!, folder);
  await until("folder line shows", () => doc.querySelector('[data-testid="create-line"]')?.textContent?.includes("Enter checks this folder without AI"));
  pressEnter(doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!);
  await until("local folder review renders", () => doc.querySelector('[data-testid="create-reply"] [data-testid="reply-warning"]'));

  assert.equal(doc.querySelector('[data-testid="open-skill-page"]')?.textContent?.trim(), "release-notes-kit");
  assert.ok(doc.querySelector('[data-testid="create-reply"]')!.textContent!.includes(`2 skills from ${folder}.`), "full folder source stays in the one sentence below the name");
  const warningText = doc.querySelector('[data-testid="reply-warning"]')!.textContent ?? "";
  assert.match(warningText, /The file is a script an agent could run\./);
  assert.match(warningText, /hooks\/register\.js/, "single warning names the file");

  // 2. GitHub link draft (packId "example-labs/review-kit", source "https://github.com/example-labs/review-kit") ->
  // Drafts row, Create reply heading, and Add pack heading all use "review-kit" while keeping the full link in source.
  const ghFolder = path.join(dir, "review-kit");
  fs.cpSync(path.join(dir, "matt"), ghFolder, { recursive: true });
  const ghDraft = requests["packdeck.draft.folder"]({ path: ghFolder });
  const ghDraftFile = path.join(dir, "packdeck", "drafts", ghDraft.id, "draft.json");
  const ghJson = JSON.parse(fs.readFileSync(ghDraftFile, "utf8"));
  ghJson.packId = "example-labs/review-kit";
  ghJson.source = "https://github.com/example-labs/review-kit";
  fs.writeFileSync(ghDraftFile, JSON.stringify(ghJson));
  // Simulate a thread saved with the full GitHub URL before renaming so DraftsCorner & draft.list both prove short naming.
  const ghThreadFile = path.join(dir, "packdeck", "threads", `${ghDraft.id}.json`);
  const ghThread = JSON.parse(fs.readFileSync(ghThreadFile, "utf8"));
  ghThread.title = "https://github.com/example-labs/review-kit";
  // Also verify CLI-staged draftSummary (no thread file) names a GitHub pack by its short packId segment.
  fs.unlinkSync(ghThreadFile);
  assert.equal(requests["packdeck.draft.list"]().find((d: { id: string }) => d.id === ghDraft.id)?.title, "review-kit");
  // Restore a legacy thread saved with the full GitHub URL so DraftsCorner & Create both prove short naming on legacy rows too.
  fs.writeFileSync(ghThreadFile, JSON.stringify(ghThread));
  await refresh();

  // Open Drafts menu -> both local folder and GitHub link show short names (not /tmp/... or https://github.com/...).
  doc.querySelector<HTMLButtonElement>('[data-testid="drafts-button"]')!.click();
  await until("Drafts menu lists both imports", () => doc.querySelectorAll('[role="menuitem"]').length >= 3);
  const draftMenuLabels = [...doc.querySelectorAll('[role="menuitem"]')].map((m) => m.querySelector("span")?.textContent?.trim() ?? m.textContent?.trim());
  assert.ok(draftMenuLabels.includes("release-notes-kit"), `Drafts menu names local folder as release-notes-kit: ${JSON.stringify(draftMenuLabels)}`);
  assert.ok(draftMenuLabels.includes("review-kit"), `Drafts menu names GitHub link as review-kit: ${JSON.stringify(draftMenuLabels)}`);
  assert.ok(draftMenuLabels.every((l) => !l?.startsWith("/tmp/") && !l?.startsWith("https://github.com/")), `Drafts menu never prefixes with raw paths/URLs: ${JSON.stringify(draftMenuLabels)}`);

  // Click the GitHub link entry -> Create reply is headed "review-kit" with full GitHub URL in the sentence.
  const ghItem = [...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent?.includes("review-kit"))!;
  ghItem.click();
  await until("GitHub review reply opens with short heading", () =>
    doc.querySelector('[data-testid="open-skill-page"]')?.textContent?.trim() === "review-kit"
    && doc.querySelector('[data-testid="create-reply"]')?.textContent?.includes("https://github.com/example-labs/review-kit"),
  );

  // Open Add pack dialog for the local folder -> heading is "release-notes-kit" while Source row keeps full folder path.
  doc.querySelector<HTMLButtonElement>('[data-focus-key="open-palette"]')!.click();
  await until("palette opens", () => doc.querySelector('.command-palette [aria-label="Command palette search"]'));
  type(doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!, "Add link or folder");
  await until("Add link or folder option shows", () =>
    doc.querySelector('.command-palette [role="listbox"][aria-busy="false"]')
    && [...doc.querySelectorAll('.command-palette [role="option"] button')].some((b) => b.textContent?.includes("Add link or folder")),
  );
  [...doc.querySelectorAll<HTMLButtonElement>('.command-palette [role="option"] button')].find((b) => b.textContent?.includes("Add link or folder"))!.click();
  await until("Add pack input shows", () => doc.querySelector('[role="dialog"] #input-source'));
  type(doc.querySelector<HTMLInputElement>('[role="dialog"] #input-source')!, folder);
  doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-focus-key="start-thread"]')!.click();
  await until("Add pack review opens", () => doc.querySelector('[role="dialog"] [aria-label="Review"]'));
  assert.deepEqual(
    [...doc.querySelectorAll('[role="dialog"] h2')].map((h) => h.textContent?.trim()),
    ["Add pack", "release-notes-kit"],
  );
  assert.ok(doc.querySelector('[role="dialog"] dl')?.textContent?.includes(folder), "Add pack Source row keeps full folder path");
  doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-slot="dialog-close"]')!.click();
  await until("Add pack closes", () => !doc.querySelector('[role="dialog"]'));

  // 3. Two-profile mix ("Daily" and "Review") -> names Daily and Review and counts whole packs as packs!
  const packOne = path.join(dir, "alpha-mix");
  const packTwo = path.join(dir, "beta-mix");
  for (const [root, skills] of [[packOne, ["s1", "s2"]], [packTwo, ["s3", "s4"]]] as const) {
    for (const s of skills) {
      const sd = path.join(root, "skills", s);
      fs.mkdirSync(sd, { recursive: true });
      fs.writeFileSync(path.join(sd, "SKILL.md"), `---\nname: ${s}\ndescription: Mix skill ${s}.\n---\n\n${s}.\n`);
    }
  }
  requests["packdeck.add"]({ source: packOne, folders: [] });
  requests["packdeck.add"]({ source: packTwo, folders: [] });
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "alpha-mix" });
  requests["packdeck.profile.create"]({ name: "Review" });
  requests["packdeck.profile.add"]({ name: "Review", pack: "beta-mix" });
  const mix = requests["packdeck.draft.mix"]({ name: "Release week", profiles: ["Daily", "Review"] });
  assert.deepEqual(mix.profiles, ["Daily", "Review"], "mix draft retains chosen source profile names");
  requests["packdeck.draft.validate"]({ id: mix.id, reply: { selection: ["S1"] } });
  await refresh();

  doc.querySelector<HTMLButtonElement>('[data-testid="drafts-button"]')!.click();
  await until("Drafts menu lists Mix: Release week", () => [...doc.querySelectorAll('[role="menuitem"]')].some((m) => m.textContent?.includes("Mix: Release week")));
  [...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent?.includes("Mix: Release week"))!.click();
  await until("Mix reply opens naming Daily and Review", () =>
    doc.querySelector('[data-testid="create-reply"]')?.textContent?.includes("2 packs and 4 skills from Daily and Review."),
  );

  // Legacy single-skill mix saved without `profiles` falls back to "1 skill from your profiles." on screen.
  const legacyMix = requests["packdeck.draft.mix"]({ name: "Legacy single", profiles: ["Daily"] });
  requests["packdeck.draft.validate"]({ id: legacyMix.id, reply: { selection: ["S1"] } });
  const legacyFile = path.join(dir, "packdeck", "drafts", `${legacyMix.id}.json`);
  const legacyJson = JSON.parse(fs.readFileSync(legacyFile, "utf8"));
  delete legacyJson.profiles;
  legacyJson.choices = [{ code: "S1", member: { packId: "alpha-mix", skillName: "s1" } }];
  legacyJson.selection = ["S1"];
  fs.writeFileSync(legacyFile, JSON.stringify(legacyJson));
  await refresh();

  doc.querySelector<HTMLButtonElement>('[data-testid="drafts-button"]')!.click();
  await until("Drafts menu lists Legacy single", () => [...doc.querySelectorAll('[role="menuitem"]')].some((m) => m.textContent?.includes("Mix: Legacy single")));
  [...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent?.includes("Mix: Legacy single"))!.click();
  await until("Legacy single-skill Mix reply falls back to your profiles", () =>
    doc.querySelector('[data-testid="create-reply"]')?.textContent?.includes("1 skill from your profiles."),
  );

  assert.equal(packShortName("example-labs/review-kit"), "review-kit");
  assert.equal(packShortName(undefined, "https://github.com/example-labs/review-kit.git"), "review-kit");
});

test("Create and Add pack: failed link check keeps the full address and shows why it failed, and cancelled or expired drafts show plain notes", async (t) => {
  const failingLink = "https://github.com/example-labs/missing-repo/tree/main";
  const failureReason = "github.com could not be found";
  const { dir, doc, requests, nav, type, until, refresh } = await setup(
    t,
    undefined,
    (d) => ({
      accountsHome: path.join(d, "accounts"),
      agy: () => null,
      network: {
        lookup: async (host: string) => {
          throw new Error(`could not resolve ${host}`);
        },
      },
    }),
  );

  // 1. Check a failing link from Create -> full address stays in the bubble (not "Check main"), StateBox shows failure title + reason!
  nav("studio");
  await until("Create input renders", () => doc.querySelector('[data-testid="create-input"]'));
  type(doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!, failingLink);
  await until("link line shows", () => doc.querySelector('[data-testid="create-line"]')?.textContent?.includes("Enter checks this link without AI"));
  pressEnter(doc.querySelector<HTMLTextAreaElement>('[data-testid="create-input"]')!);
  await until("Create shows failed link StateBox with reason", () => {
    const box = doc.querySelector('[data-testid="draft-failed"]');
    return Boolean(box && box.textContent?.includes("Could not check this link") && box.textContent?.includes(failureReason));
  });
  const bubble = doc.querySelector('[data-testid="create-thread"] .bg-brand-soft')?.textContent?.trim();
  assert.equal(bubble, failingLink, "failed link bubble keeps the full address typed instead of shortening to main");
  assert.match(doc.querySelector('[data-testid="draft-failed"]')!.textContent!, /Could not check this link/);
  assert.match(doc.querySelector('[data-testid="draft-failed"]')!.textContent!, /github\.com could not be found/);
  assert.ok([...doc.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Delete draft"));

  // 2. Check the same failing link from Add pack -> heading keeps full address, StateBox shows failure title + reason!
  doc.querySelector<HTMLButtonElement>('[data-focus-key="open-palette"]')!.click();
  await until("palette opens", () => doc.querySelector('.command-palette [aria-label="Command palette search"]'));
  type(doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!, "Add link or folder");
  await until("Add link or folder option shows", () =>
    doc.querySelector('.command-palette [role="listbox"][aria-busy="false"]')
    && [...doc.querySelectorAll('.command-palette [role="option"] button')].some((b) => b.textContent?.includes("Add link or folder")),
  );
  [...doc.querySelectorAll<HTMLButtonElement>('.command-palette [role="option"] button')].find((b) => b.textContent?.includes("Add link or folder"))!.click();
  await until("Add pack input shows", () => doc.querySelector('[role="dialog"] #input-source'));
  type(doc.querySelector<HTMLInputElement>('[role="dialog"] #input-source')!, failingLink);
  doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-focus-key="start-thread"]')!.click();
  await until("Add pack shows failed StateBox with reason", () => {
    const box = doc.querySelector('[role="dialog"] [data-testid="draft-failed"]');
    return Boolean(box && box.textContent?.includes("Could not check this link") && box.textContent?.includes(failureReason));
  });
  assert.deepEqual(
    [...doc.querySelectorAll('[role="dialog"] h2')].map((h) => h.textContent?.trim()),
    ["Add pack", failingLink],
    "Add pack keeps the full failing link as the review heading",
  );
  doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-slot="dialog-close"]')!.click();
  await until("Add pack closes", () => !doc.querySelector('[role="dialog"]'));

  // 3. Cancelled and expired drafts opened from Drafts each show one plain line in Create.
  const folder = path.join(dir, "cancel-expire-pack");
  const skillDir = path.join(folder, "skills", "hello");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: hello\ndescription: Hello skill.\n---\n\nSay hello.\n");
  const cancelledDraft = requests["packdeck.draft.folder"]({ path: folder });
  requests["packdeck.draft.cancel"]({ id: cancelledDraft.id });

  const expiredFolder = path.join(dir, "expired-demo-pack");
  const expiredSkillDir = path.join(expiredFolder, "skills", "old");
  fs.mkdirSync(expiredSkillDir, { recursive: true });
  fs.writeFileSync(path.join(expiredSkillDir, "SKILL.md"), "---\nname: old\ndescription: Old skill.\n---\n\nOld.\n");
  const expiredDraft = requests["packdeck.draft.folder"]({ path: expiredFolder });
  const expiredFile = path.join(dir, "packdeck", "drafts", expiredDraft.id, "draft.json");
  const expiredJson = JSON.parse(fs.readFileSync(expiredFile, "utf8"));
  expiredJson.expires = Date.now() - 60_000;
  fs.writeFileSync(expiredFile, JSON.stringify(expiredJson));
  await refresh();

  doc.querySelector<HTMLButtonElement>('[data-testid="drafts-button"]')!.click();
  await until("Drafts lists cancelled draft", () => [...doc.querySelectorAll('[role="menuitem"]')].some((m) => m.textContent?.includes("cancel-expire-pack")));
  [...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent?.includes("cancel-expire-pack"))!.click();
  await until("Cancelled draft shows plain line", () =>
    doc.querySelector('[data-testid="draft-closed-note"]')?.textContent?.includes("This draft was cancelled. Nothing was saved."),
  );

  doc.querySelector<HTMLButtonElement>('[data-testid="drafts-button"]')!.click();
  await until("Drafts lists expired draft", () => [...doc.querySelectorAll('[role="menuitem"]')].some((m) => m.textContent?.includes("expired-demo-pack")));
  [...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent?.includes("expired-demo-pack"))!.click();
  await until("Expired draft shows plain line", () =>
    doc.querySelector('[data-testid="draft-closed-note"]')?.textContent?.includes("This draft expired before it was saved."),
  );
});

test("Create, Add pack and Drafts keep folder names like review-kit (1) and c#-tools intact before and after Save", async (t) => {
  const { dir, doc, requests, nav, type, until, refresh } = await setup(
    t,
    undefined,
    (d) => ({ accountsHome: path.join(d, "accounts"), agy: () => null }),
  );

  const makePack = (folderName: string, skillName: string) => {
    const folder = path.join(dir, folderName);
    const sd = path.join(folder, "skills", skillName);
    fs.mkdirSync(sd, { recursive: true });
    fs.writeFileSync(path.join(sd, "SKILL.md"), `---\nname: ${skillName}\ndescription: Skill in ${folderName}.\n---\n\nRun ${skillName}.\n`);
    return folder;
  };
  const copyFolder = makePack("review-kit (1)", "copy-skill");
  const csharpFolder = makePack("c#-tools", "csharp-skill");

  // Stage both folders so their threads exist with short titles.
  requests["packdeck.draft.folder"]({ path: copyFolder });
  const csharpDraft = requests["packdeck.draft.folder"]({ path: csharpFolder });
  await refresh();

  nav("studio");
  await until("Drafts button renders", () => doc.querySelector('[data-testid="drafts-button"]'));
  doc.querySelector<HTMLButtonElement>('[data-testid="drafts-button"]')!.click();
  await until("Drafts lists both folders", () => doc.querySelectorAll('[role="menuitem"]').length >= 2);
  const beforeSaveLabels = [...doc.querySelectorAll('[role="menuitem"]')].map((m) => m.querySelector("span")?.textContent?.trim() ?? m.textContent?.trim());
  assert.ok(beforeSaveLabels.includes("review-kit (1)"), `Drafts row keeps "review-kit (1)", got: ${JSON.stringify(beforeSaveLabels)}`);
  assert.ok(beforeSaveLabels.includes("c#-tools"), `Drafts row keeps "c#-tools", got: ${JSON.stringify(beforeSaveLabels)}`);

  // Open "review-kit (1)" in Create and save it so the draft is gone and only the saved thread remains.
  [...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent?.includes("review-kit (1)"))!.click();
  await until("review-kit (1) review opens", () => doc.querySelector('[data-testid="open-skill-page"]')?.textContent?.trim() === "review-kit (1)");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="save-draft"]')!.click();
  await until("review-kit (1) saves", () => doc.querySelector('[aria-label="Saved"]'));
  assert.equal(
    doc.querySelector('[data-testid="create-thread"] .bg-brand-soft')?.textContent?.trim(),
    "Check review-kit (1)",
    'Create bubble keeps "Check review-kit (1)" after saving when draft is gone',
  );

  // Save "c#-tools" too, then check Drafts rows and reopened saved Create bubble.
  requests["packdeck.draft.validate"]({ id: csharpDraft.id, reply: { selection: ["S1"] } });
  requests["packdeck.draft.confirm"]({ id: csharpDraft.id });
  await refresh();
  doc.querySelector<HTMLButtonElement>('[data-testid="drafts-button"]')!.click();
  await until("Drafts lists saved folders", () => [...doc.querySelectorAll('[role="menuitem"]')].some((m) => m.textContent?.includes("c#-tools")));
  const afterSaveLabels = [...doc.querySelectorAll('[role="menuitem"]')].map((m) => m.querySelector("span")?.textContent?.trim() ?? m.textContent?.trim());
  assert.ok(afterSaveLabels.includes("review-kit (1)"), `Saved Drafts row keeps "review-kit (1)", got: ${JSON.stringify(afterSaveLabels)}`);
  assert.ok(afterSaveLabels.includes("c#-tools"), `Saved Drafts row keeps "c#-tools", got: ${JSON.stringify(afterSaveLabels)}`);
  [...doc.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent?.includes("c#-tools"))!.click();
  await until("Saved c#-tools thread opens", () =>
    doc.querySelector('[data-testid="create-thread"] .bg-brand-soft')?.textContent?.trim() === "Check c#-tools",
  );

  // Open a fresh Add pack review for "review-kit (1)" and save it -> Add pack heading stays "review-kit (1)" after Save!
  const copyFolder2 = makePack("review-kit (2)", "copy-skill-two");
  doc.querySelector<HTMLButtonElement>('[data-focus-key="open-palette"]')!.click();
  await until("palette opens", () => doc.querySelector('.command-palette [aria-label="Command palette search"]'));
  type(doc.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!, "Add link or folder");
  await until("Add link or folder shows", () =>
    doc.querySelector('.command-palette [role="listbox"][aria-busy="false"]')
    && [...doc.querySelectorAll('.command-palette [role="option"] button')].some((b) => b.textContent?.includes("Add link or folder")),
  );
  [...doc.querySelectorAll<HTMLButtonElement>('.command-palette [role="option"] button')].find((b) => b.textContent?.includes("Add link or folder"))!.click();
  await until("Add pack input shows", () => doc.querySelector('[role="dialog"] #input-source'));
  type(doc.querySelector<HTMLInputElement>('[role="dialog"] #input-source')!, copyFolder2);
  doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-focus-key="start-thread"]')!.click();
  await until("Add pack review opens", () => doc.querySelector('[role="dialog"] [data-focus-key="save-draft"]:not([disabled])'));
  assert.deepEqual([...doc.querySelectorAll('[role="dialog"] h2')].map((h) => h.textContent?.trim()), ["Add pack", "review-kit (2)"]);
  doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-focus-key="save-draft"]')!.click();
  await until("Add pack review saves", () => doc.querySelector('[role="dialog"] [aria-label="Saved"]'));
  assert.deepEqual(
    [...doc.querySelectorAll('[role="dialog"] h2')].map((h) => h.textContent?.trim()),
    ["Add pack", "review-kit (2)"],
    'Add pack heading keeps "review-kit (2)" after saving when draft is gone',
  );
});
