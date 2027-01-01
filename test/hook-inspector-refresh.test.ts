// The defect: an inline hook's ID changes with every edit of its script, and an edit that landed between a background
// refresh's two reads, the hook list and then the open hook, left the open panel on Hook not found until it was reopened.
// These drive the built panel and the real engine, and choose only the moment of each edit.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { closePanel, fixtures, itemPanel, openItem, openPart, panelWindow, waitForDom } from "./panel-setup.ts";

type WatchListener = (event: { paths: string[]; at: number }) => void;
const command = (file: string) => `${JSON.stringify(process.execPath)} ${JSON.stringify(file)}`;

async function openPanel(t: import("node:test").TestContext) {
  const { dir, dom, mount } = panelWindow(t);
  let notify: WatchListener = () => assert.fail("the panel listens for file changes");
  Object.assign(dom.window, { packdeckWatch: { onChange: (listener: WatchListener) => { notify = listener; return () => undefined; } } });
  const homes = { userHome: dir, packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"), gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"), cursor: path.join(dir, "cursor-absent"), skillRoots: [] };
  for (const [home, file, fixture] of [[homes.claude, "settings.json", "claude-settings.json"], [homes.codex, "config.toml", "codex-config.toml"], [homes.gemini, "config.json", "gemini-config.json"], [homes.grok, "config.toml", "grok-config.toml"]]) {
    fs.mkdirSync(home, { recursive: true });
    fs.copyFileSync(path.join(fixtures, "settings", fixture), path.join(home, file));
  }
  const ran = path.join(dir, "hook-ran.txt");
  const script = path.join(homes.claude, "hooks", "guard.mjs");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  let version = 0;
  const source = () => `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(ran)}, "ran");\nprocess.exit(2);\n// version ${version}\n`;
  const edit = () => { version++; fs.writeFileSync(script, source()); };
  edit();
  const settings = path.join(homes.claude, "settings.json");
  const base = JSON.parse(fs.readFileSync(settings, "utf8"));
  let refreshes = 0;
  // A second hook waits for a tool named after the number of the refresh, so its row shows when that refresh was drawn. The
  // refresh draws the list and the open hook in one update.
  const writeSettings = () => fs.writeFileSync(settings, JSON.stringify({
    ...base,
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: command(script) }] }],
      PostToolUse: [{ matcher: `Refresh${refreshes}`, hooks: [{ type: "command", command: "echo" }] }],
    },
  }));
  writeSettings();
  const requests = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false }));
  let afterList = () => {};
  mount(async (name, input) => {
    const result = await requests[name](input);
    if (name === "packdeck.snapshot") {
      const act = afterList;
      afterList = () => {};
      act();
    }
    return result;
  });
  const doc = dom.window.document;
  const panel = () => itemPanel(doc);
  const panelButton = (text: string) => [...panel()?.querySelectorAll<HTMLButtonElement>("button") ?? []].find((node) => node.textContent?.trim() === text);
  await waitForDom(doc, "the first screen", () => doc.querySelector('#app[aria-busy="false"] #nav button'));
  doc.querySelector<HTMLElement>('#nav [data-focus-key="nav:skills"]')!.click();
  await waitForDom(doc, "the Hooks button", () => doc.querySelector('[data-focus-key="hub-tab:hooks"]'));
  doc.querySelector<HTMLElement>('[data-focus-key="hub-tab:hooks"]')!.click();
  const row = '[data-hook-id*="PreToolUse"]';
  await waitForDom(doc, "the hook's row", () => doc.querySelector(row));
  return {
    doc, ran, requests, edit, source, script, panel, panelButton,
    show: async () => {
      await openItem(doc, doc.querySelector(row));
      await openPart(doc, "try");
      await waitForDom(doc, "the open hook", () => panelButton("Preview saved cases"));
    },
    close: () => closePanel(doc),
    refresh: async (betweenReads = () => {}) => {
      refreshes++;
      writeSettings();
      afterList = betweenReads;
      notify({ paths: [script, settings], at: Date.now() });
      await waitForDom(doc, `refresh ${refreshes}`, () => new RegExp(`Refresh${refreshes}\\b`).test(doc.querySelector('[data-hook-id*="PostToolUse"]')?.textContent ?? ""));
    },
    shown: () => (panel()?.textContent?.includes("Hook not found") ? "Hook not found" : panelButton("Preview saved cases") ? "the hook" : "something else"),
  };
}

test("a hook opened from a current list stays open when its script changes between a refresh's two reads", async (t) => {
  const { show, edit, refresh, shown } = await openPanel(t);
  await show();
  edit();
  await refresh(edit);
  const first = shown();
  await refresh();
  assert.deepEqual([first, shown()], ["the hook", "the hook"]);
});

test("a hook opened from an outdated list stays open when its script changes between a refresh's two reads", async (t) => {
  const { show, edit, refresh, shown } = await openPanel(t);
  edit();
  await show();
  await refresh(edit);
  const first = shown();
  await refresh();
  assert.deepEqual([first, shown()], ["the hook", "the hook"]);
});

test("a script that changes and changes back is read from its first page", async (t) => {
  const { doc, show, refresh, script, panel } = await openPanel(t);
  const long = (mark: string) => "process.exit(2);\n".repeat(1_500) + `// ${mark}\n`;
  fs.writeFileSync(script, long("first"));
  await refresh();
  await show();
  await openPart(doc, "says");
  const part = () => panel()!.querySelector<HTMLElement>('[data-part="says"]')!;
  await waitForDom(doc, "the script's pages", () => part().textContent!.includes("Page 1 of 2"));
  part().querySelector<HTMLButtonElement>('[aria-label="Next lines"]')!.click();
  await waitForDom(doc, "the second page", () => part().textContent!.includes("Page 2 of 2"));
  for (const mark of ["second", "first"]) {
    fs.writeFileSync(script, long(mark));
    await refresh();
    await waitForDom(doc, `the ${mark} script`, () => part().textContent!.includes("Page "));
  }
  assert.ok(part().textContent!.includes("Page 1 of 2"), part().textContent!.match(/Page \d+ of \d+/)?.[0]);
});

// The rule: while its settings entry stays as it was, an open hook stays in its panel whenever its script changes,
// and a refresh with no edit under it shows the newest script and leaves no failed load in Saved guardrails.
test("formal: an open hook stays open through every order of edits around opening it and two refreshes (32 orders)", async (t) => {
  const { doc, show, close, edit, source, refresh, shown, panel } = await openPanel(t);
  const moments = ["before opening", "before refresh 1", "inside refresh 1", "before refresh 2", "inside refresh 2"];
  for (let order = 0; order < 2 ** moments.length; order++) {
    const edits = moments.filter((_, bit) => order & (1 << bit));
    const at = (moment: string) => { if (edits.includes(moment)) edit(); };
    const label = `edited ${edits.join(", ") || "never"}`;
    at("before opening");
    await show();
    for (const number of [1, 2]) {
      at(`before refresh ${number}`);
      await refresh(() => at(`inside refresh ${number}`));
      assert.equal(shown(), "the hook", `${label}: after refresh ${number}`);
    }
    await refresh();
    assert.equal(shown(), "the hook", `${label}: after a quiet refresh`);
    await waitForDom(doc, `${label}: saved guardrails without an error`, () => panel()?.textContent?.includes("No guardrails saved for this hook.") && !panel()?.querySelector('[role="alert"]'));
    await openPart(doc, "says");
    await waitForDom(doc, `${label}: the newest script under Read the file`, () => panel()?.textContent?.includes(source()));
    await close();
  }
});

test("PACK-393 an old guardrail preview is refused, and runs nothing, when the script changed before any refresh", async (t) => {
  const { doc, requests, ran, edit, show, panelButton, refresh, panel } = await openPanel(t);
  const hook = requests["packdeck.snapshot"]().hooks.find((item: { event: string }) => item.event === "PreToolUse");
  const saveCase = (name: string) => requests["packdeck.hook.guardrail.save"]({ id: hook.id, input: { name, expect: "deny", event: "PreToolUse", dialect: "claude", stdinJson: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git push --force" } }) } });
  saveCase("Block force push");
  await show();
  await waitForDom(doc, "the saved case", () => panelButton("Preview saved cases")?.disabled === false);
  panelButton("Preview saved cases")!.click();
  await waitForDom(doc, "the old preview", () => panelButton("Verify saved cases")?.disabled === false);
  edit();
  panelButton("Verify saved cases")!.click();
  const refusal = () => doc.querySelector('[aria-label="Saved guardrails"] [role="alert"]')?.textContent?.includes("changed since preview");
  await waitForDom(doc, "the refusal", refusal);
  assert.equal(fs.existsSync(ran), false);
  saveCase("Block reset");
  await refresh();
  await waitForDom(doc, "the cases loaded again", () => panel()?.textContent?.includes("Block reset · Expect deny"));
  assert.ok(refusal(), "the refusal stays after the refresh loads the cases again");
});
