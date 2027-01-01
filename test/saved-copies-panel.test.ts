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
