// Intent (PACK-749, approved plan "Show one notice for skills that are off elsewhere but still load in the app, with a
// button to switch them off there too", and "Show which skills the app gets through Claude Code's saved copy of a
// profile"): the Library shows the notice and moves nothing until its button is pressed, and a skill's panel says which
// profile still gives the desktop app the skill, with the commands that take it out. Its words never read as off for that
// app, and they go once the copy is renewed.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { closePanel, fixtures, openItem, openPart, setup, skillRow, waitForDom } from "./panel-setup.ts";

test("the desktop app's notice and a saved copy's skill in the Library", async (t) => {
  let off = "";
  let pack = "";
  // What `claude plugin install` leaves behind (Claude Code 2.1.358): a copy of the plugin folder and its record.
  let install = () => {};
  const { doc, nav, refresh, requests } = await setup(t, undefined, (dir) => {
    const home = path.join(dir, "home");
    const homes = { ...defaultHomes(home), packdeck: path.join(dir, "packdeck") };
    for (const folder of [homes.claude, homes.cursor!]) fs.mkdirSync(folder, { recursive: true });
    off = path.join(homes.claude, "skills", "meeting-notes");
    fs.mkdirSync(off, { recursive: true });
    fs.writeFileSync(path.join(off, "SKILL.md"), "---\nname: meeting-notes\ndescription: Meeting notes.\n---\nNotes.\n");

    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
    const matt = engine.add(path.join(fixtures, "matt"));
    pack = matt.id;
    engine.createProfile("Daily");
    engine.addToProfile("Daily", matt.id, "tdd");
    engine.addToProfile("Daily", matt.id, "grill-with-docs");
    engine.on("Daily");
    const copy = path.join(homes.claude, "plugins", "cache", "packdeck", "pd-daily", "0.0.0");
    install = () => {
      fs.rmSync(copy, { recursive: true, force: true });
      fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily"), copy, { recursive: true });
      fs.writeFileSync(path.join(homes.claude, "plugins", "installed_plugins.json"), JSON.stringify({
        version: 2, plugins: { "pd-daily@packdeck": [{ scope: "user", installPath: copy, version: "0.0.0" }] },
      }));
    };
    install();
    engine.removeFromProfile("Daily", matt.id, "grill-with-docs");
    engine.skillSwitch("tdd", false, matt.id);
    engine.installed();
    engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "meeting-notes", harness: "claude", enabled: false });
    return { homes };
  });

  await nav("installed");
  const notice = () => doc.querySelector<HTMLElement>('section[aria-label="Skills still on in Grok Build desktop"]');
  await waitForDom(doc, "the notice", notice);
  assert.match(notice()!.textContent!, /meeting-notes is off in your other agents but still loads in Grok Build desktop\./);
  assert.ok(fs.existsSync(path.join(off, "SKILL.md")), "nothing moves before the press");

  const results = doc.querySelector<HTMLElement>(".library-list")!;
  Object.defineProperties(results, { clientWidth: { value: 1000 }, clientHeight: { value: 1200 }, scrollTop: { value: 0, writable: true } });
  results.dispatchEvent(new doc.defaultView!.Event("scroll"));
  const key = `${pack}:skills/tdd`;
  await waitForDom(doc, "the profile's skill", () => skillRow(doc, key));
  await openItem(doc, skillRow(doc, key));
  const agents = await openPart(doc, "agents");
  const renew = agents.querySelector('[data-testid="saved-refresh"]');
  assert.ok(renew, agents.textContent!);
  assert.match(renew.textContent!, /saved copy of Daily still holds tdd\./);
  assert.match(renew.textContent!, /claude plugin uninstall pd-daily@packdeck --scope user --keep-data\nclaude plugin install pd-daily@packdeck --scope user/);
  assert.match(agents.textContent!, /On through the Daily profile/);
  assert.match(agents.querySelector('[data-testid="switch-reason"]')!.textContent!, /^Packdeck switched it off, but Grok Build desktop still has tdd$/);
  await closePanel(doc);

  // In no profile that is on, and never switched off.
  const removed = `${pack}:skills/grill-with-docs`;
  await waitForDom(doc, "the removed skill", () => skillRow(doc, removed));
  const panel = await openItem(doc, skillRow(doc, removed));
  assert.match(panel.querySelector('[data-testid="skill-state"]')!.textContent!, /^Still on in Grok Build desktop/);
  assert.match((await openPart(doc, "agents")).querySelector('[data-testid="switch-reason"]')!.textContent!, /^No Packdeck switch: profiles decide, but Grok Build desktop still has grill-with-docs$/);
  await closePanel(doc);

  // Renewing the copy changes nothing else the Library reads.
  install();
  await refresh();
  await waitForDom(doc, "the renewed copy", () => skillRow(doc, key) && !skillRow(doc, key)!.textContent!.includes("Grok Build desktop kept on"));

  const sent: unknown[] = [];
  const toggleMany = requests["packdeck.installed.toggleMany"];
  requests["packdeck.installed.toggleMany"] = (input) => { sent.push(input); return toggleMany(input); };
  notice()!.querySelector<HTMLButtonElement>('[data-focus-key="desktop-switch-off"]')!.click();
  await waitForDom(doc, "the notice to go", () => !notice() && doc.querySelector("#app[aria-busy=false]"));
  // The engine reads a missing `enabled` as off too, so the request itself is checked.
  assert.equal(JSON.stringify(sent), JSON.stringify([{ items: [{ packId: "installed:claude", relativePath: "meeting-notes", harness: "cursor" }], enabled: false }]));
  assert.equal(fs.existsSync(off), false, "the press moves the folder aside");
});

// Intent (PACK-749, "Correct Home's sentence that profiles do not reach Cursor: they reach the app through Claude Code
// when Claude Code has the profile"): the row for skills the app cannot see says so too.
test("a skill the desktop app cannot see is not said to be out of a profile's reach", async (t) => {
  const { doc, requests, refresh } = await setup(t, undefined, (dir) => {
    const homes = { ...defaultHomes(path.join(dir, "home")), packdeck: path.join(dir, "packdeck") };
    for (const folder of [homes.claude, homes.cursor!, homes.pi!]) fs.mkdirSync(folder, { recursive: true });
    fs.mkdirSync(path.join(homes.pi!, "skills", "docs"), { recursive: true });
    fs.writeFileSync(path.join(homes.pi!, "skills", "docs", "SKILL.md"), "---\nname: docs\ndescription: Docs notes.\n---\nNotes.\n");
    return { homes };
  });
  requests["packdeck.profile.create"]({ name: "Daily" });
  refresh();
  const row = () => [...doc.querySelectorAll<HTMLElement>('[data-need="unseen"]')].find((item) => item.textContent!.startsWith("Grok Build desktop cannot see"));
  await waitForDom(doc, "the desktop app's row", row);
  [...row()!.querySelectorAll("button")].find((button) => button.textContent === "Show")!.click();
  await waitForDom(doc, "its next step", () => row()?.textContent!.includes("into a folder it reads"));
  assert.match(row()!.textContent!, /Grok Build desktop gets profiles through Claude Code, from the copy saved when each was installed\. Copy it into a folder it reads\./);
  assert.doesNotMatch(row()!.textContent!, /Profiles do not reach/);
});

// Intent (PACK-749, "a skill never shows as off for the desktop app while ... an enabled saved profile copy still holds
// it"): profiles.json being unreadable changes nothing Claude Code saved, and what the other agents load is then unknown.
test("with unreadable profiles, a saved copy's skill still names the desktop app and no notice guesses", async (t) => {
  let pack = "";
  let profilesFile = "";
  const { doc, nav, refresh } = await setup(t, undefined, (dir) => {
    const home = path.join(dir, "home");
    const homes = { ...defaultHomes(home), packdeck: path.join(dir, "packdeck") };
    for (const folder of [homes.claude, homes.cursor!]) fs.mkdirSync(folder, { recursive: true });
    const notes = path.join(homes.claude, "skills", "meeting-notes");
    fs.mkdirSync(notes, { recursive: true });
    fs.writeFileSync(path.join(notes, "SKILL.md"), "---\nname: meeting-notes\ndescription: Meeting notes.\n---\nNotes.\n");

    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
    const matt = engine.add(path.join(fixtures, "matt"));
    pack = matt.id;
    engine.createProfile("Daily");
    engine.addToProfile("Daily", matt.id, "tdd");
    engine.on("Daily");
    const copy = path.join(homes.claude, "plugins", "cache", "packdeck", "pd-daily", "0.0.0");
    fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily"), copy, { recursive: true });
    fs.writeFileSync(path.join(homes.claude, "plugins", "installed_plugins.json"), JSON.stringify({
      version: 2, plugins: { "pd-daily@packdeck": [{ scope: "user", installPath: copy, version: "0.0.0" }] },
    }));
    engine.installed();
    engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "meeting-notes", harness: "claude", enabled: false });
    profilesFile = path.join(homes.packdeck, "profiles.json");
    return { homes };
  });

  await nav("installed");
  const results = doc.querySelector<HTMLElement>(".library-list")!;
  Object.defineProperties(results, { clientWidth: { value: 1000 }, clientHeight: { value: 1200 }, scrollTop: { value: 0, writable: true } });
  results.dispatchEvent(new doc.defaultView!.Event("scroll"));
  const key = `${pack}:skills/tdd`;
  await waitForDom(doc, "the profile's skill", () => skillRow(doc, key));
  const notice = () => doc.querySelector('section[aria-label="Skills still on in Grok Build desktop"]');
  await waitForDom(doc, "the notice", notice);
  // The file breaks while Packdeck is open, as a hand edit does.
  fs.writeFileSync(profilesFile, "{");
  await refresh();
  await waitForDom(doc, "the row to name the app", () => skillRow(doc, key)?.textContent!.includes("Grok Build desktop kept on"));
  assert.ok(!notice(), "no notice says what the other agents have off");
  assert.match((await openItem(doc, skillRow(doc, key))).querySelector('[data-testid="skill-state"]')!.textContent!, /^Still on in Grok Build desktop/);
});

// Removing a pack or deleting an installed skill leaves it visible as on for Grok Build desktop in the Library with
// its renew commands until Claude Code's saved copy is renewed, and turning an edited profile back on shows the notice.
test("removed skills held only in a saved copy stay visible with renew commands and disappear after renew", async (t) => {
  let packId = "";
  let codexDir = "";
  let install = () => {};
  let engineRef!: ReturnType<typeof openEngine>;
  const { doc, nav, refresh, requests } = await setup(t, undefined, (dir) => {
    const home = path.join(dir, "home");
    const homes = { ...defaultHomes(home), packdeck: path.join(dir, "packdeck") };
    for (const folder of [homes.claude, homes.codex, homes.cursor!]) fs.mkdirSync(folder, { recursive: true });
    const kit = path.join(dir, "kit");
    fs.mkdirSync(path.join(kit, "skills", "notes"), { recursive: true });
    fs.writeFileSync(path.join(kit, "skills", "notes", "SKILL.md"), "---\nname: team:notes\ndescription: Team notes.\n---\nNotes.\n");
    codexDir = path.join(homes.codex, "skills", "codex-audit");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, "SKILL.md"), "---\nname: codex-audit\ndescription: Codex audit.\n---\nAudit.\n");

    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
    engineRef = engine;
    const added = engine.add(kit);
    packId = added.id;
    engine.scan();
    engine.createProfile("Daily");
    engine.addToProfile("Daily", added.id, "team:notes");
    engine.addToProfile("Daily", "installed:codex", "codex-audit");
    engine.on("Daily");
    const copy = path.join(homes.claude, "plugins", "cache", "packdeck", "pd-daily", "0.0.0");
    install = () => {
      fs.rmSync(copy, { recursive: true, force: true });
      fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily"), copy, { recursive: true });
      fs.writeFileSync(path.join(homes.claude, "plugins", "installed_plugins.json"), JSON.stringify({
        version: 2, plugins: { "pd-daily@packdeck": [{ scope: "user", installPath: copy, version: "0.0.0" }] },
      }));
    };
    install();
    return { homes };
  });

  const readCalls: unknown[] = [];
  const origRead = requests["packdeck.read"];
  requests["packdeck.read"] = (input) => { readCalls.push(input); return origRead(input); };

  await nav("installed");
  const results = doc.querySelector<HTMLElement>(".library-list")!;
  Object.defineProperties(results, { clientWidth: { value: 1000 }, clientHeight: { value: 1200 }, scrollTop: { value: 0, writable: true } });
  results.dispatchEvent(new doc.defaultView!.Event("scroll"));

  const origKey = `${packId}:skills/notes`;
  await waitForDom(doc, "original team:notes row", () => skillRow(doc, origKey));
  const skillsTabCount = () => Number(doc.querySelector('[data-focus-key="hub-tab:skills"]')!.textContent!.replace(/\D+/g, ""));
  const statusText = () => doc.querySelector('span[role="status"]')!.textContent!;
  const countBefore = skillsTabCount();
  assert.equal(statusText(), `${countBefore} skills`);
  await openItem(doc, skillRow(doc, origKey));

  engineRef.removeFromProfile("Daily", packId, "team:notes");
  engineRef.removePack(packId);
  fs.rmSync(codexDir, { recursive: true, force: true });
  engineRef.scan();

  await refresh();
  await waitForDom(doc, "open panel transitions to saved-copy renew view", () => doc.querySelector('[data-testid="saved-refresh"]'));
  assert.match(doc.querySelector('[data-testid="skill-state"]')!.textContent!, /^Still on in Grok Build desktop/);
  assert.match(doc.querySelector('[data-testid="saved-refresh"]')!.textContent!, /saved copy of Daily still holds team:notes\./);
  await closePanel(doc);

  const savedKey = "saved-copy:team-notes";
  const auditKey = "saved-copy:codex-audit";
  await waitForDom(doc, "saved-copy rows", () => skillRow(doc, savedKey) && skillRow(doc, auditKey));
  assert.equal(skillsTabCount(), countBefore, "Skills tab count still includes the two removed skills held by the saved copy");
  assert.equal(statusText(), `${countBefore} skills`, "screen-reader status count includes saved-copy-only rows");

  // While Daily still lists the deleted installed skill and has not rebuilt, the generated plugin still holds it,
  // so the panel explains that truthfully and gives the next step to bring up renew commands.
  const auditBeforeRebuild = await openItem(doc, skillRow(doc, auditKey));
  const beforeDetail = auditBeforeRebuild.querySelector('[data-testid="skill-state"]')!.textContent!;
  assert.match(beforeDetail, /That profile still gives this skill\./);
  assert.match(beforeDetail, /Take it out of the profile, or turn the profile off and on, to see the commands that renew Claude Code's saved copy\./);
  assert.doesNotMatch(beforeDetail, /Packdeck no longer holds this skill/);
  assert.equal(auditBeforeRebuild.querySelector('[data-testid="saved-refresh"]'), null);
  await closePanel(doc);

  engineRef.removeFromProfile("Daily", "installed:codex", "codex-audit");
  await refresh();
  await waitForDom(doc, "saved-copy rows after rebuild", () => skillRow(doc, savedKey) && skillRow(doc, auditKey));
  assert.ok(!skillRow(doc, savedKey)!.querySelector('[data-focus-key^="skill-terminal:"]'), "no Test button for removed skill");
  assert.ok(!skillRow(doc, savedKey)!.querySelector('[data-focus-key^="skill-select:"]'), "saved-copy-only row is not pickable");

  readCalls.length = 0;
  const panel = await openItem(doc, skillRow(doc, savedKey));
  assert.equal(readCalls.length, 0, `expected no packdeck.read for saved-copy row, got ${JSON.stringify(readCalls)}`);
  assert.match(panel.querySelector('[data-testid="saved-refresh"]')!.textContent!, /claude plugin uninstall pd-daily@packdeck --scope user --keep-data\nclaude plugin install pd-daily@packdeck --scope user/);
  await closePanel(doc);
  const auditPanel = await openItem(doc, skillRow(doc, auditKey));
  assert.match(auditPanel.querySelector('[data-testid="saved-refresh"]')!.textContent!, /saved copy of Daily still holds codex-audit\./);

  install();
  await refresh();
  await waitForDom(doc, "rows gone after renew", () => !skillRow(doc, savedKey) && !skillRow(doc, auditKey));
  assert.equal(skillsTabCount(), countBefore - 2, "Skills tab count drops by 2 after renewing the saved copy");
  assert.equal(statusText(), `${countBefore - 2} skills`, "screen-reader status count drops after renewing the saved copy");
  assert.match(doc.querySelector('[data-testid="skill-state"]')!.textContent!, /^No longer loaded/);
});

test("turning a profile back on after removing a skill while off shows the renew notice in the panel", async (t) => {
  const { doc, refresh } = await setup(t, undefined, (dir) => {
    const home = path.join(dir, "home");
    const homes = { ...defaultHomes(home), packdeck: path.join(dir, "packdeck") };
    for (const folder of [homes.claude, homes.codex, homes.cursor!]) fs.mkdirSync(folder, { recursive: true });
    const kit = path.join(dir, "kit");
    for (const [folder, name] of [["notes", "team:notes"], ["plain", "plain"]]) {
      fs.mkdirSync(path.join(kit, "skills", folder), { recursive: true });
      fs.writeFileSync(path.join(kit, "skills", folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}.\n---\nNotes.\n`);
    }
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
    const added = engine.add(kit);
    engine.createProfile("Daily");
    engine.addToProfile("Daily", added.id, "team:notes");
    engine.addToProfile("Daily", added.id, "plain");
    engine.on("Daily");
    const copy = path.join(homes.claude, "plugins", "cache", "packdeck", "pd-daily", "0.0.0");
    fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily"), copy, { recursive: true });
    fs.writeFileSync(path.join(homes.claude, "plugins", "installed_plugins.json"), JSON.stringify({
      version: 2, plugins: { "pd-daily@packdeck": [{ scope: "user", installPath: copy, version: "0.0.0" }] },
    }));
    engine.off("Daily");
    engine.removeFromProfile("Daily", added.id, "team:notes");
    return { homes };
  });

  await refresh();
  await waitForDom(doc, "Daily switch on Home", () => doc.querySelector<HTMLButtonElement>('[data-focus-key="profile-switch:Daily"]'));
  doc.querySelector<HTMLButtonElement>('[data-focus-key="profile-switch:Daily"]')!.click();
  await waitForDom(doc, "renew notice after turning Daily on", () => {
    const confirm = doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-focus-key="confirm-switch"]');
    if (confirm && !confirm.disabled) confirm.click();
    return doc.body.textContent!.includes("Grok Build desktop still loads team:notes from Claude Code's saved copy of Daily.");
  });
  assert.match(doc.body.textContent!, /claude plugin uninstall pd-daily@packdeck --scope user --keep-data/);
});
