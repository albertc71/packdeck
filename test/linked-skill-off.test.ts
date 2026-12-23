import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileOnlyEnv } from "./agent-env.ts";
import { openAgentSwitches, root, setup } from "./panel-setup.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Intent: the maintainer's ruling on a skill whose folder only links to another skill: it is locked, and a person may
// still switch it off after a warning.

function skill(folder: string, description: string) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${path.basename(folder)}\ndescription: ${description}\n---\n\nStop at the first failure.\n`);
}
// suite links to lint beside it, by a relative path where the system has them; bundle holds a skill.
function skillsIn(folder: string) {
  skill(path.join(folder, "lint"), "Runs the linter alone");
  skill(path.join(folder, "suite"), "Runs every check the project has");
  const windows = process.platform === "win32";
  fs.symlinkSync(windows ? path.join(folder, "lint") : path.join("..", "lint"), path.join(folder, "suite", "related"), windows ? "junction" : "dir");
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
  const suite = path.join(skills, "suite");
  for (const args of [["suite"], ["suite", "--harness", "cursor"], ["suite", "--harness", "all"]]) {
    const { status, stderr } = packdeck("skill", "off", ...args);
    assert.equal(status, 1);
    assert.ok(stderr.startsWith(`${reason}. Switching suite off anyway moves its folder until you switch it on again.`), stderr);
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

test("every switch of a skill that links to another warns before it moves the folder, Cancel changes nothing, and Disable for several skills leaves it on and says why", async (t) => {
  const { dir, doc, nav, row, button, tick, until } = await setup(t, undefined, (dir) => {
    skillsIn(path.join(dir, "shared"));
    for (const agent of ["grok", "kimi"]) fs.mkdirSync(path.join(dir, agent), { recursive: true });
    return { homes: { userHome: dir, packdeck: path.join(dir, "packdeck"), claude: path.join(dir, "claude"), codex: path.join(dir, "codex"), gemini: path.join(dir, "gemini"), grok: path.join(dir, "grok"), kimi: path.join(dir, "kimi"),
      skillRoots: [{ id: "agents", path: path.join(dir, "shared"), harnesses: ["grok", "kimi"], configHarnesses: [] }] } };
  });
  const suite = path.join(dir, "shared", "suite");
  const dialog = () => [...doc.querySelectorAll('[role="dialog"]')].find((node) => node.textContent!.includes("Switch suite off anyway?"));
  const idle = () => doc.querySelector("#app[aria-busy=false]");
  const card = (name: string) => doc.querySelector(`.skill-card[data-skill-key="installed:agents:${name}"]`)!;
  const cardSwitch = (name: string) => card(name).querySelector<HTMLButtonElement>("button[role=switch]")!;
  nav("installed");
  await until("the skills are listed", () => card("suite"));
  assert.match(card("suite").textContent!, /Locked/);
  assert.match(card("bundle").textContent!, /Locked/);
  assert.ok(cardSwitch("bundle").disabled, "a skill that holds another cannot be switched off");

  const surfaces: Array<[string, () => Promise<HTMLButtonElement>, (() => void)?]> = [
    ["its card", async () => cardSwitch("suite")],
    ["the inspector's switch for one agent", async () => (await openAgentSwitches(doc, card("suite"))).find("Kimi")!],
    ["the inspector's main switch", async () => doc.querySelector<HTMLButtonElement>('.inspector-drawer button[role=switch][aria-label="Switch suite"]')!, () => button("Close inspector").click()],
    ["the coverage matrix", async () => {
      const cell = '[data-matrix-cell="installed:agents:suite::kimi"] button';
      doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-layout:matrix"]')!.click();
      await until("the matrix lists suite", () => doc.querySelector(cell));
      return doc.querySelector<HTMLButtonElement>(cell)!;
    }, () => doc.querySelector<HTMLButtonElement>('[data-focus-key="skills-layout:grid"]')!.click()],
    ["the Library's switch", async () => {
      nav("library");
      row("Shared agents").click(); await tick();
      return doc.querySelector<HTMLButtonElement>('.detail button[role=switch][aria-label="Switch suite"]')!;
    }],
  ];
  for (const [surface, find, leave] of surfaces) {
    for (const press of ["Cancel", "Switch off anyway"]) {
      (await find()).click();
      await until(`${surface} warns`, dialog);
      const text = dialog()!.textContent!;
      assert.ok(text.includes(`${reason}.`), text);
      assert.match(text, /links that lead through it may not work.*every agent that reads the folder: Grok, Kimi\./, surface);
      button(press).click();
      await until("the warning closes", () => !dialog() && idle());
      assert.equal(fs.existsSync(suite), press === "Cancel", `${press} from ${surface}`);
    }
    (await find()).click();
    await until(`${surface} puts it back`, () => idle() && fs.existsSync(path.join(suite, "related", "SKILL.md")));
    leave?.();
  }

  nav("installed");
  await until("the skills are listed again", () => card("suite") && idle());
  for (const name of ["lint", "suite"]) card(name).querySelector<HTMLElement>(`[aria-label="Select ${name}"]`)!.click();
  button("Disable").click();
  await until("lint is switched off", () => idle() && !fs.existsSync(path.join(dir, "shared", "lint")));
  assert.ok(fs.existsSync(suite));
  assert.ok(doc.querySelector("#messages")!.textContent!.includes(`${reason}.`));
});
