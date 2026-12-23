// Intent: a report that Cursor's skill suite, which holds the skill suite/lint, showed as off in the Skills list while
// Cursor loaded it, and that Save current setup left it out without naming it. A skill its agent loads must read as on
// whatever keeps Packdeck from switching it, and saving the current setup must keep it or name it as left out.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, withCustomSkillRoots } from "../src/paths.ts";
import type { HarnessId } from "../src/types.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { setup } from "./panel-setup.ts";
import { scratchFolder } from "./scratch-folder.ts";

function skill(folder: string, description: string) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${path.basename(folder)}\ndescription: ${description}\n---\n\nStop at the first failure.\n`);
}
const link = (target: string, at: string) => {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
};

// Bounded check on the real engine: each way a skill's folder can be kept in place, in each kind of skills folder, with
// every set of the agents that have a setting of their own for skills switched off for it.
test("whatever keeps a skill's folder in place, each agent that loads the skill shows it as on, and saving the current setup keeps the skill or names it", (t) => {
  type Listed = { root: string; path: string };
  // What each layout adds beside the skill suite, and the other skills the list then has. team is a folder the person
  // added, which no agent's own setting reaches.
  const layouts: Array<{ what: string; make: (skills: string, team: string) => Listed[] | (() => void) }> = [
    { what: "nothing", make: () => [] },
    { what: "a skill inside it", make: (skills) => {
      skill(path.join(skills, "suite", "lint"), "Runs the linter alone");
      return [{ root: "", path: "suite/lint" }];
    } },
    { what: "a skill inside it that a link beside it leads to", make: (skills) => {
      skill(path.join(skills, "suite", "lint"), "Runs the linter alone");
      link(path.join(skills, "suite", "lint"), path.join(skills, "a-lint"));
      return [{ root: "", path: "a-lint" }];
    } },
    { what: "a link elsewhere that leads to it", make: (skills, team) => {
      link(path.join(skills, "suite"), path.join(team, "suite"));
      return [{ root: "team", path: "suite" }];
    } },
    { what: "a link in it to another skill", make: (skills) => {
      skill(path.join(skills, "lint"), "Runs the linter alone");
      link(path.join(skills, "lint"), path.join(skills, "suite", "related"));
      return [{ root: "", path: "lint" }];
    } },
    ...(readsEverything ? [] : [{ what: "a folder in it that cannot be opened", make: (skills: string) => {
      const folder = path.join(skills, "suite", "private");
      fs.mkdirSync(folder);
      return denyRead(folder);
    } }]),
  ];
  // The agents found here that read each skills folder: those that switch a skill in their own settings, then those that
  // can only have its folder moved.
  const places: Array<{ root: string; settings: HarnessId[]; folders: HarnessId[] }> = [
    { root: "cursor", settings: ["grok"], folders: ["cursor"] },
    { root: "claude", settings: ["claude", "grok"], folders: ["kimi"] },
    { root: "agents", settings: ["codex", "grok"], folders: ["kimi"] },
    { root: "grok", settings: ["grok"], folders: [] },
  ];

  let tried = 0;
  for (const place of places) for (const layout of layouts) for (let step = 0; step < 2 ** place.settings.length; step += 1) {
    const off = place.settings.filter((_, index) => step & (1 << index));
    const label = `${place.root}, ${layout.what}, off for ${off.join(" and ") || "none"}`;
    const home = scratchFolder(t, "packdeck-locked-"), team = path.join(home, "team");
    const homes = withCustomSkillRoots(defaultHomes(home), [{ id: "team", path: team }]);
    for (const folder of [homes.claude, homes.codex, homes.grok, homes.cursor!, path.join(home, ".kimi"), team]) fs.mkdirSync(folder, { recursive: true });
    const skills = homes.skillRoots.find((item) => item.id === place.root)!.path;
    skill(path.join(skills, "suite"), "Runs every check the project has");
    const made = layout.make(skills, team);
    try {
      const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
      engine.scan();
      for (const harness of off) engine.toggleInstalledSkill({ packId: `installed:${place.root}`, relativePath: "suite", harness, enabled: false });

      const loaders = new Map([{ root: "", path: "suite" }, ...(typeof made === "function" ? [] : made)].map((item) => [
        `installed:${item.root || place.root}:${item.path}`,
        item.root === "team" ? ["custom"] : [...place.settings.filter((agent) => item.path !== "suite" || !off.includes(agent)), ...place.folders].sort(),
      ]));
      const shown = engine.installed().map((item) => [item.key, item.states.filter((state) => state.status === "on").map((state) => state.harness).sort()] as const);
      assert.deepEqual(new Map(shown.toSorted(([a], [b]) => a < b ? -1 : 1)), new Map([...loaders].toSorted(([a], [b]) => a < b ? -1 : 1)), `on: ${label}`);

      const loaded = [...loaders].filter(([, agents]) => agents.length).map(([key]) => key).sort();
      const preview = engine.previewCurrentStateProfile();
      const kept = preview.members.length ? engine.saveCurrentStateProfile("Now", preview.digest).profile.members.map((member) => `${member.packId}:${member.relativePath}`) : [];
      const named = preview.omitted.filter((item) => item.kind === "skill").map((item) => loaded.find((key) => key.endsWith(item.name) && item.detail.includes(` ${key.slice(0, key.lastIndexOf(":"))};`)));
      assert.deepEqual([...kept, ...named].sort(), loaded, `kept or named: ${label}`);
      tried += 1;
    } finally {
      if (typeof made === "function") made();
    }
  }
  assert.equal(tried, layouts.length * (2 + 4 + 4 + 2));
});

test("a skill no switch reaches is drawn as its agents load it, and its inspector's switch cannot be pressed and says why on every tab", async (t) => {
  const { dir, doc, nav, button, until } = await setup(t, undefined, (dir) => {
    const at = (...parts: string[]) => path.join(dir, ...parts);
    skill(at("shared", "suite"), "Runs every check the project has");
    skill(at("shared", "suite", "lint"), "Runs the linter alone");
    skill(at("shared", "house-style"), "Applies the team's writing style");
    link(at("shared", "house-style"), at("own", "house-style"));
    skill(at("shared", "review"), "Reviews a pull request");
    skill(at("shared", "review", "checklist"), "Lists what a review looks for");
    skill(at("shared", "release-notes"), "Drafts release notes from merged pull requests");
    skill(at("own", "deploy"), "Ships the app after a review");
    for (const agent of ["grok", "kimi"]) fs.mkdirSync(at(agent), { recursive: true });
    fs.writeFileSync(at("grok", "config.toml"), '[skills]\nignore = ["review", "deploy"]\n');
    return { homes: { userHome: dir, packdeck: at("packdeck"), claude: at("claude"), codex: at("codex"), gemini: at("gemini"), grok: at("grok"), kimi: at("kimi"), skillRoots: [
      { id: "agents", path: at("shared"), harnesses: ["grok" as const, "kimi" as const], configHarnesses: [] },
      { id: "grok", path: at("own"), harnesses: ["grok" as const], configHarnesses: ["grok" as const] },
    ] } };
  });
  const idle = () => doc.querySelector("#app[aria-busy=false]");
  const card = (key: string) => doc.querySelector(`.skill-card[data-skill-key="installed:${key}"]`)!;
  const mainSwitch = () => doc.querySelector<HTMLButtonElement>('.inspector-drawer button[role=switch][aria-label^="Switch "]')!;
  const lock = () => [...doc.querySelectorAll('[data-testid="inspector-lock"] p')].map((line) => line.textContent);
  nav("installed");
  await until("the skills are listed", () => card("agents:suite"));

  const nested = "Contains nested skills; cannot quarantine", grokOff = "Disabled in Grok config.toml";
  const locked: Array<[key: string, on: string, reasons: string[]]> = [
    ["agents:suite", "true", [nested]],
    ["agents:house-style", "true", ["Targeted by linked skill (installed:grok:house-style)"]],
    ["agents:review", "true", [`Grok: ${grokOff}`, `Kimi: ${nested}`]],
    ["grok:deploy", "false", [grokOff]],
  ];
  for (const [key, on, reasons] of locked) {
    assert.match(card(key).textContent!, /Locked/, key);
    assert.equal(card(key).querySelector("button[role=switch]")!.getAttribute("aria-checked"), on, `${key} in the list`);
    card(key).querySelector<HTMLButtonElement>('[data-focus-key^="skill-inspect:"]')!.click();
    await until(`${key} opens`, () => mainSwitch() && idle());
    const tabs = [...doc.querySelectorAll<HTMLButtonElement>('.inspector-drawer [role="tab"]')];
    assert.equal(tabs.length, 5);
    for (const tab of tabs) {
      tab.click();
      await until(`${tab.textContent} is shown`, () => tab.getAttribute("aria-selected") === "true" && idle());
      assert.deepEqual([mainSwitch().getAttribute("aria-checked"), mainSwitch().disabled, lock()], [on, true, reasons], `${key}, ${tab.textContent}`);
    }
    button("Close inspector").click();
    await until("the inspector closes", () => !doc.querySelector(".inspector-drawer"));
  }

  card("agents:release-notes").querySelector<HTMLButtonElement>('[data-focus-key^="skill-inspect:"]')!.click();
  await until("a skill with a switch can still be pressed", () => mainSwitch()?.disabled === false);
  assert.deepEqual(lock(), []);
  mainSwitch().click();
  await until("it is switched off", () => idle() && !fs.existsSync(path.join(dir, "shared", "release-notes")));
});
