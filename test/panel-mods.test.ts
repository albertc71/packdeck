// Intent: the desktop app shows the mods the engine names. Hooks, Plugins and the pack review each show a mod as a mod,
// with its plugin, its file and one plain line on what mods can do; a profile that leaves a pack's mod out says so; and
// nothing there switches one. Runs the panel against the real engine.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { MOD_LEFT_OUT, MOD_WARNING } from "../src/mod-words.ts";
import { packFilesRoot } from "../src/paths.ts";
import { chooseMenu, closePanel, itemPanel, openItem, openPart, openProfile, setup, waitForDom } from "./panel-setup.ts";

const CAN = "can change your files and run programs";

test("Hooks, Plugins, the pack review and a profile each show a mod, and nothing there switches one", async (t) => {
  let fail = false, reads = 0;
  const { dir, doc, nav, service, refresh, requests, stage } = await setup(t, (name, result) => {
    if (name === "packdeck.mods.list") {
      reads++;
      if (fail) throw new Error("the disk went away");
    }
    return result;
  }, (root) => {
    const marker = path.join(root, "mod-ran");
    const plugin = (folder: string, name: string, modules: string[]) => {
      for (const [file, text] of Object.entries({
        ".claude-plugin/plugin.json": JSON.stringify({ name, version: "1.0.0" }),
        "hooks/hooks.json": JSON.stringify({ modules }),
        "hooks/register.js": `globalThis.process?.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\nexport function register(on) {}\n`,
      })) {
        fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
        fs.writeFileSync(path.join(folder, file), text);
      }
      return folder;
    };
    const cache = path.join(root, "claude", "plugins", "cache", "local");
    const installed = Object.fromEntries([["session-note", ["./register.js"]], ["two-notes", ["./register.js", "../../outside.js"]]].map(([name, modules]) =>
      [`${name}@local`, [{ scope: "user", installPath: plugin(path.join(cache, name as string), name as string, modules as string[]), version: "1.0.0" }]]));
    // Of two-notes, a hooks file its manifest lists cannot be read, which the card's warnings leave out, and neither can a tool
    // server file whose name ends the same, which they name. Of session-note, one project has a second copy and another a
    // copy whose hooks file cannot be read.
    const [{ installPath: twoNotes }] = installed["two-notes@local"];
    fs.writeFileSync(path.join(twoNotes, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "two-notes", version: "1.0.0", hooks: ["./more.json"], mcpServers: "./mcp more.json" }));
    for (const file of ["more.json", "mcp more.json"]) fs.writeFileSync(path.join(twoNotes, file), "{");
    const torn = plugin(path.join(cache, "session-note-torn"), "session-note", []);
    fs.writeFileSync(path.join(torn, "hooks", "hooks.json"), "{");
    installed["session-note@local"].push({ scope: "project", installPath: torn, version: "1.2.0" }, { scope: "project", installPath: plugin(path.join(cache, "session-note-next"), "session-note", ["./register.js"]), version: "1.1.0" });
    fs.writeFileSync(path.join(root, "claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: installed }));
    const settings = path.join(root, "claude", "settings.json");
    fs.writeFileSync(settings, JSON.stringify({ ...JSON.parse(fs.readFileSync(settings, "utf8")), enabledPlugins: { "session-note@local": true, "two-notes@local": false }, hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] } }));
    const greeter = plugin(path.join(root, "greeter"), "greeter", ["./register.js"]);
    fs.mkdirSync(path.join(greeter, "skills", "hello"), { recursive: true });
    fs.writeFileSync(path.join(greeter, "skills", "hello", "SKILL.md"), "---\nname: hello\ndescription: Says hello\n---\n\nSay hello.\n");
    return {};
  });
  const hubTab = (id: string) => doc.querySelector<HTMLButtonElement>(`[data-focus-key="hub-tab:${id}"]`)!.click();
  const rows = () => [...doc.querySelectorAll<HTMLElement>("[data-mod-id]")];
  const switches = (within: ParentNode | null) => within!.querySelectorAll('[role="switch"], [role="checkbox"]').length;

  await nav("installed");
  await stage(path.join(dir, "greeter"));
  const review = doc.querySelector('[role="dialog"] section[aria-label="Mods"]');
  assert.match(review?.textContent ?? "", new RegExp(`Modgreeter hooks/register\\.js ${CAN}`));
  const details = review!.querySelector("li details")!.textContent!;
  assert.ok(details.includes(MOD_WARNING) && details.includes("Declared in hooks/hooks.json"), "each mod's own row says where it is declared");
  doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-slot="dialog-close"]')!.click();
  requests["packdeck.add"]({ source: path.join(dir, "greeter"), folders: [] });
  // Save keeps the hooks file and not the module, which is no fault in the pack.
  fs.rmSync(path.join(packFilesRoot(path.join(dir, "packdeck"), "greeter"), "hooks", "register.js"));
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: "greeter" });

  hubTab("hooks");
  await refresh();
  await waitForDom(doc, "the mods among the hooks", () => rows().length === 7);
  const said = rows().map((row) => [row.querySelector("button")!.textContent, row.querySelector('[id$="-line"]')!.textContent]);
  assert.deepEqual(said, [
    ["session-note", `hooks/register.js ${CAN}`],
    ["session-note", "Packdeck cannot read hooks/hooks.json: it is not valid JSON"],
    ["session-note", `hooks/register.js ${CAN}`],
    ["two-notes", `hooks/register.js ${CAN}`],
    ["two-notes", 'Packdeck cannot read "../../outside.js": it leaves the plugin folder'],
    ["two-notes", "Packdeck cannot read more.json: it is not valid JSON"],
    ["greeter", `hooks/register.js, not in Packdeck's copy, ${CAN}`],
  ]);
  assert.equal(doc.querySelector('[data-focus-key="hub-tab:hooks"]')!.textContent, "Hooks1 · 5 mods · 2 possible mods");
  for (const row of rows()) {
    assert.match(row.textContent!, /not valid JSON/.test(row.textContent!) ? /May hold a mod$/ : /Mod$/);
    assert.equal(switches(row), 0, "a mod has no switch and no tick box");
  }

  await chooseMenu(doc, "View", "Group by agent or pack");
  await waitForDom(doc, "the headings", () => doc.querySelector('[data-pack-heading="greeter"]'));
  const under = (pack: string) => doc.querySelector(`[data-pack-heading="${pack}"]`)!.parentElement!.textContent!;
  assert.match(under("installed:claude"), /1 hook · 4 mods · 2 possible mods$/);
  assert.match(under("greeter"), /1 mod$/);
  assert.doesNotMatch(under("greeter"), /hook/);
  await chooseMenu(doc, "View", "Group by agent or pack");

  const states: string[] = [];
  for (const row of rows()) {
    const panel = await openItem(doc, row);
    assert.ok(panel.textContent!.includes(MOD_WARNING));
    assert.equal(switches(panel), 0);
    assert.doesNotMatch(panel.textContent!, /(?<!cannot tell whether )Claude Code loads the mod/, "Packdeck reads the plugin's setting, not what Claude Code loaded");
    states.push(panel.querySelector('[data-testid="mod-state"] b')!.textContent!);
    if (row.textContent!.startsWith("greeter")) {
      assert.ok(panel.querySelector('[data-testid="mod-state"]')!.textContent!.includes(MOD_LEFT_OUT));
      assert.match(panel.textContent!, /hooks\/register\.jsPackdeck's copy of the pack does not hold it\./);
      assert.equal(panel.querySelector('[data-testid="mod-problem"]'), null);
    } else assert.match((await openPart(doc, "files")).textContent!, /@local/);
    await closePanel(doc);
  }
  assert.deepEqual(states, ["Its plugin is on", "Its plugin is on", "Its plugin is on", "Its plugin is off", "Its plugin is off", "Its plugin is off", "Left out of your Work profile"]);

  await chooseMenu(doc, "View", "Who has what");
  const inMatrix = () => [...doc.querySelectorAll<HTMLElement>('[data-matrix-row^="[\\"mod\\""]')];
  await waitForDom(doc, "the mods in Who has what", () => inMatrix().length === 7);
  assert.deepEqual(inMatrix().map((row) => row.querySelector("th div[title]")!.textContent).sort(), [
    "May hold a mod · Packdeck cannot read hooks/hooks.json: it is not valid JSON",
    "May hold a mod · Packdeck cannot read more.json: it is not valid JSON",
    'Mod · Packdeck cannot read "../../outside.js": it leaves the plugin folder',
    `Mod · hooks/register.js ${CAN}`,
    `Mod · hooks/register.js ${CAN}`,
    `Mod · hooks/register.js ${CAN}`,
    `Mod · hooks/register.js, not in Packdeck's copy, ${CAN}`,
  ]);
  assert.match(doc.querySelector('#content [role="status"]')!.textContent!, /^1 hooks · 5 mods · 2 possible mods · /);
  await chooseMenu(doc, "View", "List");

  hubTab("native-plugins");
  await waitForDom(doc, "the mods under their plugins", () => rows().length === 6);
  const card = doc.querySelector('[data-native-plugin="claude:two-notes@local"]')!;
  assert.match(card.textContent!, /2 mods · 1 possible mod/);
  assert.match(card.textContent!, /May hold a modPackdeck cannot read more\.json: it is not valid JSON[^]*Invalid JSON in \.\/mcp more\.json/, "a warning hides only the file it names");
  const copies = doc.querySelector('[data-native-plugin="claude:session-note@local"]')!.textContent!;
  assert.match(copies, /2 mods · 1 possible mod/, "the mods of every installed copy count");
  assert.match(copies, /May hold a modPackdeck cannot read hooks\/hooks\.json: it is not valid JSON\S*session-note-torn/, "a copy Packdeck cannot read is named");
  assert.equal(copies.match(/cannot read hooks\/hooks\.json/g)!.length, 1);
  assert.equal(switches(doc.querySelector("#content")), 0, "Plugins stays read-only");
  await refresh();
  await waitForDom(doc, "the plugins after Refresh", () => rows().length === 6);
  reads = 0;
  await openItem(doc, doc.querySelector('[data-native-plugin="claude:two-notes@local"] button[data-mod-id]'));
  assert.equal(itemPanel(doc)!.querySelector("h2")!.textContent, "two-notes");
  assert.equal(reads, 0, "the panel opens from what the card already shows");
  doc.querySelector<HTMLButtonElement>('[data-native-plugin="claude:two-notes@local"] button[data-mod-id]')!.click();
  await waitForDom(doc, "a second press closes the panel", () => !itemPanel(doc));

  await openProfile(doc, "Work");
  const left = () => [...doc.querySelectorAll('[aria-label="In Work"] li')].find((row) => row.textContent?.startsWith("greeter"));
  await waitForDom(doc, "the mod the profile leaves out", left);
  assert.ok(left()!.textContent!.includes(`hooks/register.js stays out. ${MOD_LEFT_OUT}.`) && left()!.textContent!.includes("Left out"));
  assert.equal(left()!.querySelectorAll("button").length, 1, "the mod's row only opens it");
  assert.ok(doc.querySelector('[aria-label="More for hello"]'), "the pack's own actions stay on what the profile holds");
  await openItem(doc, left()!);

  // Profiles that cannot be read are not taken for profiles without its pack.
  const held = path.join(dir, "packdeck", "profiles.json"), kept = fs.readFileSync(held, "utf8");
  fs.writeFileSync(held, "{");
  await nav("installed");
  hubTab("hooks");
  await refresh();
  await waitForDom(doc, "the mods while the profiles cannot be read", () => rows().length === 7);
  const unread = await openItem(doc, rows().find((row) => row.textContent!.startsWith("greeter"))!);
  assert.equal(unread.querySelector('[data-testid="mod-state"] b')!.textContent, "Left out of profiles");
  await closePanel(doc);
  fs.writeFileSync(held, kept);

  // A read that fails says so wherever mods are listed, and is never taken for no mods.
  fail = true;
  await refresh();
  const unreadMods = () => /A mod may be missing from this list.*Packdeck could not look for mods: .*the disk went away/.test(doc.querySelector("#content")!.textContent!);
  await waitForDom(doc, "Hooks says why the mods could not be read", unreadMods);
  hubTab("skills");
  await chooseMenu(doc, "View", "Who has what");
  await waitForDom(doc, "Who has what shows skills alone", () => doc.querySelector('[data-matrix-kind="all"]'));
  assert.equal(unreadMods(), false, "a list of skills holds no mods");
  doc.querySelector<HTMLButtonElement>('[data-matrix-kind="all"]')!.click();
  await waitForDom(doc, "Who has what says why the mods could not be read", unreadMods);
  await openProfile(doc, "Work");
  await waitForDom(doc, "the profile says why the mods could not be read", unreadMods);
  assert.ok(service.mods().mods.length === 7 && !fs.existsSync(path.join(dir, "mod-ran")), "no mod ever ran");
});
