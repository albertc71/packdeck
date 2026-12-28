// Intent (PACK-749, approved plan "Show one notice for skills that are off elsewhere but still load in the app, with a
// button to switch them off there too", and "Show which skills the app gets through Claude Code's saved copy of a
// profile"): the Library shows the notice and moves nothing until its button is pressed, and a skill's panel says which
// profile still gives the desktop app the skill, with the commands that take it out.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { fixtures, openItem, openPart, setup, skillRow, waitForDom } from "./panel-setup.ts";

test("the desktop app's notice and a saved copy's skill in the Library", async (t) => {
  let off = "";
  let pack = "";
  const { doc, nav } = await setup(t, undefined, (dir) => {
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
    engine.on("Daily");
    // What `claude plugin install` leaves behind (Claude Code 2.1.358): a copy of the plugin folder and its record.
    const copy = path.join(homes.claude, "plugins", "cache", "packdeck", "pd-daily", "0.0.0");
    fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily"), copy, { recursive: true });
    fs.writeFileSync(path.join(homes.claude, "plugins", "installed_plugins.json"), JSON.stringify({
      version: 2, plugins: { "pd-daily@packdeck": [{ scope: "user", installPath: copy, version: "0.0.0" }] },
    }));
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
  const refresh = agents.querySelector('[data-testid="saved-refresh"]');
  assert.ok(refresh, agents.textContent!);
  assert.match(refresh.textContent!, /saved copy of Daily still holds tdd\./);
  assert.match(refresh.textContent!, /claude plugin uninstall pd-daily@packdeck --scope user --keep-data\nclaude plugin install pd-daily@packdeck --scope user/);
  assert.match(agents.textContent!, /On through the Daily profile/);
  doc.querySelector<HTMLButtonElement>('[data-item-panel] [aria-label="Close panel"]')!.click();

  notice()!.querySelector<HTMLButtonElement>('[data-focus-key="desktop-switch-off"]')!.click();
  await waitForDom(doc, "the notice to go", () => !notice() && doc.querySelector("#app[aria-busy=false]"));
  assert.equal(fs.existsSync(off), false, "the press moves the folder aside");
});
