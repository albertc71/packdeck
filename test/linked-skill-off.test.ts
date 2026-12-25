import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { agentName } from "../src/harness-registry.ts";
import { discoverSkills, linkedInsideDetail } from "../src/skills.ts";
import { saveProfiles } from "../src/store.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { chooseMenu, closePanel, openAgentSwitches, openItem, openProfile, root, setup, skillRow } from "./panel-setup.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Intent: the maintainer's ruling on a skill whose folder only links to another skill: it is locked, and a person may
// still switch it off after a warning.

function skill(folder: string, description: string, name = path.basename(folder)) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nStop at the first failure.\n`);
}
// suite, in a folder with a name of its own, links to lint beside it, by a relative path where the system has them; bundle
// holds a skill.
function skillsIn(folder: string) {
  skill(path.join(folder, "lint"), "Runs the linter alone");
  skill(path.join(folder, "run-all"), "Runs every check the project has", "suite");
  const windows = process.platform === "win32";
  fs.symlinkSync(windows ? path.join(folder, "lint") : path.join("..", "lint"), path.join(folder, "run-all", "related"), windows ? "junction" : "dir");
  skill(path.join(folder, "bundle"), "Drafts release notes from merged pull requests");
  skill(path.join(folder, "bundle", "changelog"), "Updates the changelog");
}
const reason = "suite links to another skill (lint), so Packdeck leaves its folder in place";

test("packdeck skill off warns before it switches off a skill that links to another, and does it with --anyway", (t) => {
  const home = scratchFolder(t, "packdeck-linked-");
  const skills = path.join(home, ".cursor", "skills");
  skillsIn(skills);
  const env = { ...fileOnlyEnv(home), PACKDECK_HOME: path.join(home, ".packdeck") };
  const packdeck = (...args: string[]) => spawnSync(process.execPath, [path.join(root, "src", "bin.js"), ...args], { cwd: home, env, encoding: "utf8" });
  assert.equal(packdeck("scan").status, 0);
  const suite = path.join(skills, "run-all");
  for (const args of [["suite"], ["suite", "--harness", "cursor"], ["suite", "--harness", "all"]]) {
    const { status, stderr } = packdeck("skill", "off", ...args);
    assert.equal(status, 1);
    const prefix = args.includes("cursor") ? "" : `suite was not switched for ${agentName("cursor")}: `;
    assert.ok(stderr.startsWith(`${prefix}${reason}. Switching suite off anyway moves its folder until you switch it on again.`), stderr);
    assert.match(stderr, /run the same command with --anyway\.\n$/);
    assert.ok(fs.existsSync(suite));
  }
  // The flag takes no value, wherever it stands.
  for (const args of [["suite", "--anyway"], ["--anyway", "suite", "--harness", "cursor"], ["suite", "--anyway", "--pack", "installed:cursor"]]) {
    const { status, stderr } = packdeck("skill", "off", ...args);
    assert.equal(status, 0, stderr);
    assert.ok(!fs.existsSync(suite), args.join(" "));
    assert.equal(packdeck("skill", "on", "suite").status, 0);
    assert.ok(fs.existsSync(path.join(suite, "related", "SKILL.md")), "its link leads there again");
  }
  assert.match(packdeck("skill", "off", "bundle", "--anyway").stderr, /contains nested skills/i);
  assert.ok(fs.existsSync(path.join(skills, "bundle", "changelog", "SKILL.md")));
  assert.match(packdeck("skill", "on", "suite", "--anyway").stderr, /^--anyway goes with skill off\n$/);
});

// A shared folder that two found agents read, switched only by moving a skill's folder.
const homesIn = (dir: string) => ({ userHome: dir, packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"), gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"), kimi: path.join(dir, "kimi"),
  skillRoots: [{ id: "agents", path: path.join(dir, "shared"), harnesses: ["grok" as const, "kimi" as const], configHarnesses: [] }] });
function sharedSkills(dir: string) {
  skillsIn(path.join(dir, "shared"));
  for (const agent of ["grok", "kimi", "packdeck"]) fs.mkdirSync(path.join(dir, agent), { recursive: true });
  return { homes: homesIn(dir) };
}

const pageSwitch = (doc: Document) => doc.querySelector<HTMLButtonElement>('[data-focus-key="profile-skill-switch:installed:agents:run-all"]');

test("every switch of a skill that links to another warns before it moves the folder, Cancel changes nothing, and Turn off for several skills leaves it on and says why", async (t) => {
  const { dir, doc, nav, button, until } = await setup(t, undefined, (dir) => {
    const options = sharedSkills(dir);
    // A profile can name a skill without the folder it lies in.
    saveProfiles(options.homes.packdeck, [{ name: "Release", on: false, members: [{ packId: "installed:agents", skillName: "suite" }] }]);
    return options;
  });
  const suite = path.join(dir, "shared", "run-all");
  const dialog = () => [...doc.querySelectorAll('[role="dialog"]')].find((node) => node.textContent!.includes("Switch suite off anyway?"));
  const idle = () => doc.querySelector("#app[aria-busy=false]");
  const listed = (name: string) => skillRow(doc, `installed:agents:${name === "suite" ? "run-all" : name}`)!;
  const rowSwitch = (name: string) => listed(name).querySelector<HTMLButtonElement>("button[role=switch]")!;
  const panelSwitch = () => doc.querySelector<HTMLButtonElement>('[data-focus-key="panel-switch"]')!;

  await nav("installed");
  await until("the skills are listed", () => listed("suite") && listed("bundle") && listed("lint"));
  const lockOf = (name: string) => rowSwitch(name).parentElement!;
  assert.ok(lockOf("suite").querySelector("svg") && lockOf("suite").getAttribute("title") === reason, "suite shows as locked");
  assert.ok(lockOf("bundle").querySelector("svg") && /contains nested skills/i.test(lockOf("bundle").getAttribute("title") ?? ""), "bundle shows as locked");
  assert.equal(lockOf("lint").querySelector("svg"), null, "lint is not locked");
  assert.equal(rowSwitch("suite").disabled, false, "a skill that only links to another can still be pressed");
  assert.equal(rowSwitch("bundle").disabled, true, "a skill that holds another cannot be switched off");

  const surfaces: Array<[string, () => Promise<HTMLButtonElement>, (() => Promise<void>)?]> = [
    ["its row", async () => {
      await nav("installed");
      await until("the skills are listed", () => listed("suite"));
      return rowSwitch("suite");
    }],
    ["its row under its agent", async () => {
      await nav("library");
      await until("the skills are grouped", () => doc.querySelector("[data-pack-heading]") && listed("suite"));
      return rowSwitch("suite");
    }],
    ["the panel's switch for one agent", async () => (await openAgentSwitches(doc, listed("suite"))).find("Kimi")!, () => closePanel(doc)],
    ["the panel's switch", async () => {
      await openItem(doc, listed("suite"));
      return panelSwitch();
    }, () => closePanel(doc)],
    ["Who has what", async () => {
      const cell = () => doc.querySelector<HTMLButtonElement>('[data-matrix-cell="installed:agents:run-all::kimi"] button');
      if (!cell()) await chooseMenu(doc, "View", "Who has what");
      await until("Who has what lists suite", cell);
      return cell()!;
    }, () => chooseMenu(doc, "View", "List")],
    ["the panel opened from a profile", async () => {
      await openProfile(doc, "Release");
      await openItem(doc, doc.querySelector('[data-focus-key="profile-reader:Release:installed:agents:suite"]'));
      return panelSwitch();
    }, () => closePanel(doc)],
    ["the profile's own page", async () => {
      await openProfile(doc, "Release");
      return pageSwitch(doc)!;
    }],
  ];
  for (const [surface, find, leave] of surfaces) {
    for (const press of ["Cancel", "Switch off anyway"]) {
      (await find()).click();
      await until(`${surface} warns`, dialog);
      const text = dialog()!.textContent!;
      assert.ok(text.includes(`${reason}.`), text);
      assert.match(text, new RegExp(`links that lead through it may not work.*every agent that reads the folder: ${agentName("grok")}, Kimi\\.`), surface);
      button(press).click();
      await until("the warning closes", () => !dialog() && idle());
      assert.equal(fs.existsSync(suite), press === "Cancel", `${press} from ${surface}`);
      await leave?.();
    }
    (await find()).click();
    await until(`${surface} puts it back`, () => idle() && fs.existsSync(path.join(suite, "related", "SKILL.md")));
    await leave?.();
  }

  await nav("installed");
  await until("the skills are listed again", () => listed("suite") && idle());
  for (const name of ["lint", "suite"]) doc.querySelector<HTMLElement>(`[aria-label="Select ${name}"]`)!.click();
  await until("Turn off is offered", () => doc.querySelector(".batch-toolbar"));
  button("Turn off").click();
  await until("lint is switched off", () => idle() && !fs.existsSync(path.join(dir, "shared", "lint")));
  assert.ok(fs.existsSync(suite));
  assert.ok(doc.querySelector("#messages")!.textContent!.includes(`${reason}.`));
});

// Intent: the approved new Home offers Undo after a switch, and Undo passes the same checks as any switch.
test("Undo puts back a skill switched off anyway, and undoing its switch on warns first", async (t) => {
  const { dir, doc, button, until } = await setup(t, undefined, (dir) => {
    const options = sharedSkills(dir);
    saveProfiles(options.homes.packdeck, [{ name: "Release", on: false, members: [{ packId: "installed:agents", skillName: "suite" }] }]);
    return options;
  });
  const suite = path.join(dir, "shared", "run-all");
  const idle = () => doc.querySelector("#app[aria-busy=false]");
  const message = () => doc.querySelector('[data-testid="undo-message"]')?.textContent;
  const warning = () => [...doc.querySelectorAll('[role="dialog"]')].some((node) => node.textContent!.includes("Switch suite off anyway?"));
  await openProfile(doc, "Release");
  await until("the switch is there", () => pageSwitch(doc)?.disabled === false);
  pageSwitch(doc)!.click();
  await until("the warning opens", warning);
  button("Switch off anyway").click();
  await until("the message offers Undo", () => idle() && message() === "suite is offUndo");
  assert.ok(!fs.existsSync(suite));
  button("Undo").click();
  await until("suite is back", () => idle() && message() === "suite is onUndo");
  assert.ok(fs.existsSync(path.join(suite, "related", "SKILL.md")));
  button("Undo").click();
  await until("the warning opens again", warning);
  assert.ok(fs.existsSync(suite));
});

test("the notice about a closed folder names only the skill it keeps in place, beside one that a link keeps in place", { skip: readsEverything }, async (t) => {
  let open = () => {};
  t.after(() => open());
  const { dir, doc, nav, until } = await setup(t, undefined, (dir) => {
    const options = sharedSkills(dir), closed = path.join(dir, "shared", "review", "private");
    skill(path.dirname(closed), "Reviews a pull request");
    fs.mkdirSync(closed);
    open = denyRead(closed);
    return options;
  });
  nav("installed");
  const notice = () => doc.querySelector('[aria-label="Skill folders Packdeck could not open"] li');
  await until("the notice is drawn", notice);
  const text = notice()!.textContent!;
  assert.ok(text.startsWith(path.join(dir, "shared", "review", "private")) && text.endsWith("), so Packdeck does not move review"), text);
  assert.ok(skillRow(doc, "installed:agents:run-all")!.querySelector(`[title="${reason}"] button[role=switch]`), "the linked skill's row says why it is locked");
});

test("a skill that links up to a skills folder that is itself a skill says which one keeps it in place", (t) => {
  const root = path.join(scratchFolder(t, "packdeck-linked-"), "skills");
  skill(root, "Lists every skill the team shares");
  skill(path.join(root, "suite"), "Runs every check the project has");
  fs.symlinkSync(root, path.join(root, "suite", "all"), process.platform === "win32" ? "junction" : "dir");
  const suite = discoverSkills(root, "installed:cursor", "local", true, undefined, { rootId: "cursor" }).find((found) => found.name === "suite")!;
  assert.equal(linkedInsideDetail(suite), "suite links to another skill (.), so Packdeck leaves its folder in place");
});
