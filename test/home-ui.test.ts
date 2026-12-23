import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { defaultHomes } from "../src/paths.ts";
import { chooseMenu, confirmButton, confirmProfileImpact, openProfile, profileSwitch, reloadSteps, setup, waitForDom } from "./panel-setup.ts";

// The approved plan for a calmer app gives the intent of every test here: its new Home, its two-press first minute, and
// its list of where each feature goes.

function tree(dir: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
    const file = path.join(entry.parentPath, entry.name);
    return [path.relative(dir, file), fs.readFileSync(file, "base64")];
  }));
}

function writeSkill(root: string, name: string) {
  fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: Helps with ${name.replaceAll("-", " ")}.\n---\n\nRead the staged changes first.\n`);
}

// Someone's computer with six agents, whose skills sit in three of their folders. Profiles reach the first four agents.
async function withSkills(t: TestContext) {
  const found: { agents: string } = { agents: "" };
  const panel = await setup(t, undefined, (dir) => {
    const homes = { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") };
    for (const home of [homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi!, homes.cursor!]) fs.mkdirSync(home, { recursive: true });
    writeSkill(path.join(homes.claude, "skills"), "commit-message");
    writeSkill(path.join(homes.claude, "skills"), "release-notes");
    writeSkill(path.join(homes.codex, "skills"), "api-review");
    found.agents = path.join(dir, "home");
    return { homes };
  });
  for (const pack of ["matt", "pstack"]) panel.requests["packdeck.pack.remove"]({ pack });
  panel.refresh();
  await waitForDom(panel.doc, "the first screen with its skills", () => panel.doc.querySelector('#app[aria-busy=false] [data-testid="first-open"] table'));
  return { ...panel, agents: found.agents };
}

const dots = (doc: Document) => Object.fromEntries([...doc.querySelectorAll('table[aria-label="Which agent has which skill"] tbody tr')].map((row) =>
  [row.querySelector("th")!.textContent, [...row.querySelectorAll('[role="img"][aria-label]')].map((node) => node.getAttribute("aria-label"))]));

test("two presses share installed skills with every agent a profile reaches, and nothing is written before Turn on", async (t) => {
  const { doc, button, requests, agents, dir } = await withSkills(t);
  assert.match(doc.querySelector("#content h1")!.textContent!, /3 skills/);
  // Claude Code, Codex, Antigravity and Grok Build, which reads Claude Code's folder beside its own.
  assert.deepEqual(dots(doc), {
    "api-review": ["does not have it", "has it", "does not have it", "does not have it"],
    "commit-message": ["has it", "does not have it", "does not have it", "has it"],
    "release-notes": ["has it", "does not have it", "does not have it", "has it"],
  });
  assert.match(doc.querySelector("#content")!.textContent!, /Profiles do not reach (Pi and Cursor|Cursor and Pi)\. They keep what they have\./);

  const before = tree(agents), library = tree(path.join(dir, "packdeck"));
  button("Save my current setup").click();
  await waitForDom(doc, "the read-only preview", () => doc.querySelector<HTMLButtonElement>('[data-focus-key="first-turn-on"]:not([disabled])'));
  assert.match(doc.querySelector("#content")!.textContent!, /Nothing is written until you turn it on\./);
  assert.deepEqual(dots(doc)["api-review"], ["will get it", "has it", "will get it", "will get it"]);
  assert.deepEqual(tree(agents), before, "the preview writes no agent file");
  assert.deepEqual(tree(path.join(dir, "packdeck")), library, "the preview writes nothing in Packdeck's own folder");
  assert.deepEqual(requests["packdeck.snapshot"]().profiles, []);

  button("Turn on").click();
  await waitForDom(doc, "the last screen", () => doc.querySelector('#app[aria-busy=false] [data-testid="first-done"]'));
  assert.equal(doc.querySelector("#content h1")!.textContent, "All 3 skills now work in all 4 agents");
  assert.deepEqual(new Set(Object.values(dots(doc)).flat()), new Set(["has it"]));
  assert.deepEqual(requests["packdeck.snapshot"]().profiles.map((profile) => [profile.name, profile.on, profile.members.length]), [["Current setup", true, 3]]);
});

test("after the first switch the gain comes first, then the agents to reload, then what was skipped in a fold", async (t) => {
  const { doc, button } = await withSkills(t);
  button("Save my current setup").click();
  await waitForDom(doc, "the read-only preview", () => doc.querySelector<HTMLButtonElement>('[data-focus-key="first-turn-on"]:not([disabled])'));
  button("Turn on").click();
  await waitForDom(doc, "the last screen", () => doc.querySelector('#app[aria-busy=false] [data-testid="first-done"]'));
  const screen = doc.querySelector('[data-testid="first-done"]')!;
  const text = screen.textContent!;
  const order = ["now work in all 4 agents", "/reload-plugins", "What stayed as it was"].map((words) => text.indexOf(words));
  assert.ok(order.every((at) => at >= 0), `each part is on the screen: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  const fold = [...screen.querySelectorAll("details")].find((node) => node.querySelector("summary")!.textContent === "What stayed as it was")!;
  assert.equal(fold.open, false);
  assert.match(fold.textContent!, /Pi/);
  assert.ok(!doc.querySelector('[data-need="reload"]'), "the steps on this screen are not listed a second time");

  button("Done").click();
  await waitForDom(doc, "Home", () => doc.querySelector('[data-focus-key="profile:Current setup"]'));
  assert.equal(doc.querySelector("#content h1")!.textContent, "1 profile on");
});

test("with no skills found the first screen leads with Add a link or folder and Create a profile", async (t) => {
  const { doc, requests, refresh } = await setup(t);
  for (const pack of ["matt", "pstack"]) requests["packdeck.pack.remove"]({ pack });
  refresh();
  await waitForDom(doc, "the empty first screen", () => doc.querySelector("#content h1")?.textContent === "No skills found yet");
  assert.deepEqual([...doc.querySelectorAll('[data-testid="first-open"] button')].map((node) => node.textContent), ["Add a link or folder", "Create a profile", "Other ways to start"]);
});

// Holds the panel's six-second timer, so the test fires it instead of waiting for it.
function holdUndoTimer(window: Window & typeof globalThis) {
  const real = window.setTimeout.bind(window);
  const waiting: Array<() => void> = [];
  window.setTimeout = ((run: () => void, ms?: number) => (ms === 6000 ? waiting.push(run) : real(run, ms))) as typeof window.setTimeout;
  return () => { for (const run of waiting.splice(0)) run(); };
}

test("a switch shows Undo for 6 seconds, and Undo is the opposite switch", async (t) => {
  const { doc, dom, requests, until, refresh } = await setup(t);
  const sixSeconds = holdUndoTimer(dom.window as unknown as Window & typeof globalThis);
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "matt", skill: "tdd" });
  refresh();
  await waitForDom(doc, "Home", () => doc.querySelector('#app[aria-busy=false] [data-focus-key="profile-switch:Daily"]'));
  const on = () => requests["packdeck.snapshot"]().profiles[0].on;
  const message = () => doc.querySelector('[data-testid="undo-message"]');
  profileSwitch(doc, "Daily").click();
  await confirmProfileImpact(doc, until);
  await waitForDom(doc, "Undo", message);
  assert.equal(message()!.textContent, "Daily is onUndo");

  // Confirmed before and unchanged, so neither the switch nor its Undo asks again.
  doc.querySelector<HTMLButtonElement>('[data-focus-key="undo"]')!.click();
  await waitForDom(doc, "the undone switch", () => message()?.textContent === "Daily is offUndo" && doc.querySelector("#app[aria-busy=false]"));
  assert.equal(on(), false);

  sixSeconds();
  await waitForDom(doc, "the message leaves", () => !message());
});

test("Undo of Use only this profile turns the others back on together", async (t) => {
  const { doc, requests, until, refresh } = await setup(t);
  for (const [name, skill] of [["Daily", "tdd"], ["Review", "grill-with-docs"]]) {
    requests["packdeck.profile.create"]({ name });
    requests["packdeck.profile.add"]({ name, pack: "matt", skill });
  }
  refresh();
  await waitForDom(doc, "Home", () => doc.querySelector('#app[aria-busy=false] [data-focus-key="profile-switch:Daily"]'));
  const states = () => Object.fromEntries(requests["packdeck.snapshot"]().profiles.map((profile) => [profile.name, profile.on]));
  profileSwitch(doc, "Daily").click();
  await confirmProfileImpact(doc, until);
  await openProfile(doc, "Review");
  await chooseMenu(doc, "More for this profile", "Use only this profile");
  await confirmProfileImpact(doc, until);
  assert.deepEqual(states(), { Daily: false, Review: true });
  doc.querySelector<HTMLButtonElement>('[data-focus-key="undo"]')!.click();
  await waitForDom(doc, "both switches undone", () => !doc.querySelector("#app[aria-busy=true]") && states().Daily);
  assert.deepEqual(states(), { Daily: true, Review: false });
});

test("a profile that brings a hook and a tool server names both as waiting, on every switch and on Undo", async (t) => {
  const { dir, doc, requests, until, refresh } = await setup(t);
  const pack = path.join(dir, "guard-kit");
  writeSkill(path.join(pack, "skills"), "guard-guide");
  fs.mkdirSync(path.join(pack, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(pack, "hooks"));
  fs.mkdirSync(path.join(pack, "scripts"));
  fs.writeFileSync(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "guard-kit", version: "1.0.0" }));
  fs.writeFileSync(path.join(pack, "scripts", "check.mjs"), "process.exit(0);\n");
  fs.writeFileSync(path.join(pack, "hooks", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/check.mjs"' }] }] } }));
  fs.writeFileSync(path.join(pack, ".mcp.json"), JSON.stringify({ mcpServers: { "notes-search": { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/check.mjs"] } } }));
  requests["packdeck.add"]({ source: pack, folders: [] });
  requests["packdeck.profile.create"]({ name: "Shipping" });
  requests["packdeck.profile.add"]({ name: "Shipping", pack: "guard-kit" });
  refresh();
  await waitForDom(doc, "Home", () => doc.querySelector('#app[aria-busy=false] [data-focus-key="profile-switch:Shipping"]'));
  for (const verb of ["Turn on", "Turn off", "Turn on"]) {
    profileSwitch(doc, "Shipping").click();
    await waitForDom(doc, `the preview of ${verb}`, () => confirmButton(doc)?.disabled === false);
    assert.equal(doc.querySelector('[role="dialog"] h2')!.textContent, `${verb} Shipping?`);
    const code = [...doc.querySelectorAll('[role="dialog"] [aria-label="Parts that run code"] li')].map((row) => row.textContent);
    assert.equal(code.length, 2, `${verb} names the hook and the tool server: ${code}`);
    assert.ok(code.some((row) => /^Hook: PreToolUse matching Bash/.test(row!)) && code.some((row) => /^Tool server: notes-search/.test(row!)), `${code}`);
    assert.ok(code.every((row) => /Off until you say yes/.test(row!)), `${code}`);
    await confirmProfileImpact(doc, until);
  }
  // Undo is a switch of the same profile, so it opens the same preview.
  await waitForDom(doc, "Undo", () => doc.querySelector('[data-focus-key="undo"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="undo"]')!.click();
  await waitForDom(doc, "the preview of Undo", () => confirmButton(doc)?.disabled === false);
  assert.equal(doc.querySelector('[role="dialog"] h2')!.textContent, "Turn off Shipping?");
  assert.equal(requests["packdeck.snapshot"]().profiles[0].on, true, "nothing is switched before the person confirms");
});

test("Hooks and approvals and Restore agent settings are in the sidebar on every screen and open what they name", async (t) => {
  const { doc, button, nav, requests, refresh } = await setup(t);
  const both = (where: string) => {
    for (const name of ["Hooks and approvals", "Restore agent settings"]) assert.ok(button(name).closest('[role="complementary"]') && !button(name).closest("[hidden]"), `${name} is in the sidebar on ${where}`);
  };
  both("the first screen");
  requests["packdeck.profile.create"]({ name: "Daily" });
  refresh();
  await waitForDom(doc, "Home", () => doc.querySelector('[data-focus-key="profile:Daily"]'));
  for (const view of ["profiles", "skills", "studio", "settings"]) {
    nav(view);
    await waitForDom(doc, view, () => doc.querySelector(`#nav [data-focus-key="nav:${view}"][aria-current=page]`));
    both(view);
  }
  await openProfile(doc, "Daily");
  both("a profile's page");
  button("Restore agent settings").click();
  await waitForDom(doc, "the restore dialog", () => doc.querySelector('[role="dialog"] h2')?.textContent === "Restore agent settings?");
  button("Cancel").click();
  await waitForDom(doc, "the dialog closes", () => !doc.querySelector('[role="dialog"]'));
  button("Hooks and approvals").click();
  await waitForDom(doc, "the hooks", () => doc.querySelector('[data-focus-key="hub-tab:hooks"][aria-selected=true], [data-focus-key="hub-tab:hooks"][aria-pressed=true]'));
});

test("reload steps wait in Needs you until Done, and the sidebar's count follows", async (t) => {
  const { doc, requests, until, refresh, button } = await setup(t);
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "matt", skill: "tdd" });
  refresh();
  await waitForDom(doc, "Home", () => doc.querySelector('#app[aria-busy=false] [data-focus-key="profile-switch:Daily"]'));
  const count = () => doc.querySelector('[data-testid="needs-count"]')?.textContent;
  assert.equal(count(), undefined);
  profileSwitch(doc, "Daily").click();
  await confirmProfileImpact(doc, until);
  assert.ok((await reloadSteps(doc)).includes("Claude Code: run /reload-plugins"));
  assert.equal(count(), "1");
  button("Done").click();
  await waitForDom(doc, "the row leaves", () => !doc.querySelector('[data-need="reload"]'));
  assert.equal(count(), undefined);
});
