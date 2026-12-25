// Built panel against the real engine while switches.json is damaged from outside and put back.
// Intent: the report that {} in switches.json left the desktop window blank, also after the file was put back, and the
// ask that such a file shows a named error while the rest of the window stays usable.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { panelWindow, waitForDom } from "./panel-setup.ts";

test("a switches.json that is no list of switches is named above every screen, and the saved switches show again once it is back", async (t) => {
  const { dir, dom, mount } = panelWindow(t);
  const doc = dom.window.document;
  let tell = (_event: { paths: string[]; at: number }) => {};
  Object.assign(dom.window, { packdeckWatch: { onChange: (listener: typeof tell) => { tell = listener; return () => {}; } } });
  const homes = defaultHomes(dir);
  const skill = (folder: string, name: string, description: string) => {
    fs.mkdirSync(path.join(folder, name), { recursive: true });
    fs.writeFileSync(path.join(folder, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nRead the project's instructions first.\n`);
  };
  skill(path.join(homes.claude, "skills"), "code-review", "Reviews a pull request for regressions");
  skill(path.join(dir, "work", "team", "skills"), "sql-review", "Checks a migration for locks and lost data");
  fs.mkdirSync(homes.packdeck, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [dir], registerWithCli: false });
  engine.scan();
  const pack = engine.add(path.join(dir, "work", "team"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id);
  engine.skillSwitch("sql-review", false, pack.id);
  const requests = createPanelRequests(engine);
  mount(async (name, input) => requests[name](input));

  const switches = path.join(homes.packdeck, "switches.json");
  const saved = fs.readFileSync(switches, "utf8");
  const write = (text: string) => { fs.writeFileSync(switches, text); tell({ paths: [switches], at: Date.now() }); };
  const nav = (view: string) => doc.querySelector<HTMLButtonElement>(`#nav [data-focus-key="nav:${view}"]`)!.click();
  const button = (text: string) => [...doc.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.trim() === text)!;
  const shown = (what: string, words: string) => waitForDom(doc, `${what} shows ${words}`, () => doc.querySelector("#app[aria-busy=false]") && doc.querySelector("#content")?.textContent?.includes(words));
  const notice = () => doc.querySelector('[data-testid="switches-error"]')?.textContent ?? "";
  const master = () => doc.querySelector('[data-skill-key*="sql-review"] [role="switch"]')?.getAttribute("aria-checked");
  await waitForDom(doc, "the first screen is drawn", () => doc.querySelector("#app[aria-busy=false] #content button"));
  nav("skills");
  button("All Skills").click();
  await shown("Skills", "code-review");
  await waitForDom(doc, "the saved switch shows off", () => master() === "false");
  assert.equal(notice(), "");

  for (const text of ["{}", "[null]"]) {
    write(text);
    await waitForDom(doc, `${text} is named`, () => notice().includes("switches.json is not a list of skill switches"));
    await shown("Skills", "code-review");
    for (const [view, words] of [["profiles", "Daily"], ["settings", "Restore"], ["studio", "Your drafts and replies will appear here."], ["skills", "sql-review"]]) {
      nav(view);
      await shown(view, words);
      assert.ok(notice(), `${view} keeps the error in sight`);
      if (view === "profiles") assert.ok(!doc.querySelector('[data-need="duplicates"]'), "Home's duplicate check does not name the file a second time");
    }
    write(saved);
    await waitForDom(doc, "the error goes once the list is back", () => notice() === "");
    await waitForDom(doc, "the saved switch shows off again", () => master() === "false");
  }
});
