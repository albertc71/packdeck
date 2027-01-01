// Intent: the desktop app shows the mods the engine names. Hooks, Plugins and the pack review each show a mod as a mod,
// with its plugin, its file and one plain line on what mods can do; a profile that leaves a pack's mod out says so; and
// nothing there switches one. Runs the panel against the real engine.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { MOD_LEFT_OUT, MOD_WARNING } from "../src/mods.ts";
import { packFilesRoot } from "../src/paths.ts";
import { chooseMenu, closePanel, itemPanel, openItem, openPart, openProfile, setup, waitForDom } from "./panel-setup.ts";

const CAN = "can change your files and run programs";

test("Hooks, Plugins, the pack review and a profile each show a mod, and nothing there switches one", async (t) => {
  let fail = false;
  const { dir, doc, nav, service, refresh, requests, stage } = await setup(t, (name, result) => {
    if (fail && name === "packdeck.mods.list") throw new Error("the disk went away");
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
  assert.ok(review!.querySelector("details")!.textContent!.includes(MOD_WARNING));
  doc.querySelector<HTMLButtonElement>('[role="dialog"] [data-slot="dialog-close"]')!.click();
  requests["packdeck.add"]({ source: path.join(dir, "greeter"), folders: [] });
  // Save keeps the hooks file and not the module, which is no fault in the pack.
  fs.rmSync(path.join(packFilesRoot(path.join(dir, "packdeck"), "greeter"), "hooks", "register.js"));
  requests["packdeck.profile.create"]({ name: "Work" });
  requests["packdeck.profile.add"]({ name: "Work", pack: "greeter", skill: "hello" });

  hubTab("hooks");
  await refresh();
  await waitForDom(doc, "the mods among the hooks", () => rows().length === 4);
  const said = rows().map((row) => [row.querySelector("button")!.textContent, row.querySelector('[id$="-line"]')!.textContent]);
  assert.deepEqual(said, [
    ["session-note", `hooks/register.js ${CAN}`],
    ["two-notes", `hooks/register.js ${CAN}`],
    ["two-notes", 'Packdeck cannot read "../../outside.js": it leaves the plugin folder'],
    ["greeter", `hooks/register.js ${CAN}`],
  ]);
  for (const row of rows()) {
    assert.match(row.textContent!, /Mod$/);
    assert.equal(switches(row), 0, "a mod has no switch and no tick box");
  }

  await chooseMenu(doc, "View", "Group by agent or pack");
  await waitForDom(doc, "the headings", () => doc.querySelector('[data-pack-heading="greeter"]'));
  const under = (pack: string) => doc.querySelector(`[data-pack-heading="${pack}"]`)!.parentElement!.textContent!;
  assert.match(under("installed:claude"), /1 hook · 3 mods$/);
  assert.match(under("greeter"), /1 mod$/);
  assert.doesNotMatch(under("greeter"), /hook/);
  await chooseMenu(doc, "View", "Group by agent or pack");

  const states: string[] = [];
  for (const row of rows()) {
    const panel = await openItem(doc, row);
    assert.ok(panel.textContent!.includes(MOD_WARNING));
    assert.equal(switches(panel), 0);
    states.push(panel.querySelector('[data-testid="mod-state"] b')!.textContent!);
    if (row.textContent!.startsWith("greeter")) {
      assert.ok(panel.querySelector('[data-testid="mod-state"]')!.textContent!.includes(MOD_LEFT_OUT));
      assert.match(panel.textContent!, /hooks\/register\.jsPackdeck's copy of the pack does not hold it\./);
      assert.equal(panel.querySelector('[data-testid="mod-problem"]'), null);
    } else assert.match((await openPart(doc, "files")).textContent!, /@local/);
    await closePanel(doc);
  }
  assert.deepEqual(states, ["On", "Off", "Off", "Left out of your Work profile"]);

  await chooseMenu(doc, "View", "Who has what");
  await waitForDom(doc, "the mods in Who has what", () => doc.querySelectorAll('[data-matrix-row^="[\\"mod\\""]').length === 4);
  await chooseMenu(doc, "View", "List");

  hubTab("native-plugins");
  await waitForDom(doc, "the mods under their plugins", () => rows().length === 3);
  const card = doc.querySelector('[data-native-plugin="claude:two-notes@local"]')!;
  assert.match(card.textContent!, /2 mods/);
  assert.equal(switches(doc.querySelector("#content")), 0, "Plugins stays read-only");
  await openItem(doc, card.querySelector("button[data-mod-id]"));
  assert.equal(itemPanel(doc)!.querySelector("h2")!.textContent, "two-notes");
  card.querySelector<HTMLButtonElement>("button[data-mod-id]")!.click();
  await waitForDom(doc, "a second press closes the panel", () => !itemPanel(doc));

  await openProfile(doc, "Work");
  const left = () => [...doc.querySelectorAll('[aria-label="In Work"] li')].find((row) => row.textContent?.startsWith("greeter"));
  await waitForDom(doc, "the mod the profile leaves out", left);
  assert.ok(left()!.textContent!.includes(`hooks/register.js stays out. ${MOD_LEFT_OUT}.`) && left()!.textContent!.includes("Left out"));
  await openItem(doc, left()!);

  // Profiles that cannot be read are not taken for profiles without its pack.
  const held = path.join(dir, "packdeck", "profiles.json"), kept = fs.readFileSync(held, "utf8");
  fs.writeFileSync(held, "{");
  await nav("installed");
  hubTab("hooks");
  await refresh();
  await waitForDom(doc, "the mods while the profiles cannot be read", () => rows().length === 4);
  const unread = await openItem(doc, rows().find((row) => row.textContent!.startsWith("greeter"))!);
  assert.equal(unread.querySelector('[data-testid="mod-state"] b')!.textContent, "Left out of profiles");
  await closePanel(doc);
  fs.writeFileSync(held, kept);

  // A read that fails says so and is never taken for no mods.
  fail = true;
  await refresh();
  await waitForDom(doc, "why the mods could not be read", () => /Packdeck could not look for mods: .*the disk went away/.test(doc.querySelector("#content")!.textContent!));
  assert.ok(service.mods().mods.length === 4 && !fs.existsSync(path.join(dir, "mod-ran")), "no mod ever ran");
});
