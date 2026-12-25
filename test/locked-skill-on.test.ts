// Intent: a report that the Grok Build desktop app's skill suite, which holds the skill suite/lint, showed as off in the Skills list while
// the app loaded it, and that Save current setup left it out without naming it. A skill its agent loads must read as on
// whatever keeps Packdeck from switching it, and saving the current setup must keep it or name it as left out.
// A later report: a skill inside a linked folder showed a switch in the list, though no press could switch it off.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { packSwitchState } from "../desktop/src/panel/hub-shared.ts";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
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

type Listed = { root: string; path: string };
// Each way a skill's folder can be kept in place: what the layout adds beside the skill suite, and the other skills the
// list then has. team is a folder the person added, which no agent's own setting reaches.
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
  { what: "a link in place of the skills folder", make: (skills, team) => {
    fs.renameSync(skills, path.join(team, "..", "shared"));
    link(path.join(team, "..", "shared"), skills);
    return [];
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
  { root: "claude", settings: ["claude", "grok"], folders: ["cursor", "kimi"] },
  { root: "agents", settings: ["codex", "grok"], folders: ["cursor", "kimi"] },
  { root: "grok", settings: ["grok"], folders: ["cursor"] },
];

function lay(t: TestContext, place: typeof places[number], layout: typeof layouts[number]) {
  const home = scratchFolder(t, "packdeck-locked-"), team = path.join(home, "team");
  const homes = withCustomSkillRoots(defaultHomes(home), [{ id: "team", path: team }]);
  for (const folder of [homes.claude, homes.codex, homes.grok, homes.cursor!, path.join(home, ".kimi"), team]) fs.mkdirSync(folder, { recursive: true });
  const skills = homes.skillRoots.find((item) => item.id === place.root)!.path;
  skill(path.join(skills, "suite"), "Runs every check the project has");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false });
  const made = layout.make(skills, team);
  // The agents each listed skill is on for.
  const shown = () => new Map(engine.installed()
    .map((item) => [item.key, item.states.filter((state) => state.status === "on").map((state) => state.harness).sort()] as const)
    .toSorted(([a], [b]) => a < b ? -1 : 1));
  return { engine, shown, others: typeof made === "function" ? [] : made, reopen: typeof made === "function" ? made : () => {} };
}

// Bounded check on the real engine: each layout, in each kind of skills folder, with every set of the agents that have a
// setting of their own for skills switched off for suite.
test("whatever keeps a skill's folder in place, each agent that loads the skill shows it as on, and saving the current setup keeps the skill or names it", (t) => {
  let tried = 0;
  for (const place of places) for (const layout of layouts) for (let step = 0; step < 2 ** place.settings.length; step += 1) {
    const off = place.settings.filter((_, index) => step & (1 << index));
    const label = `${place.root}, ${layout.what}, off for ${off.join(" and ") || "none"}`;
    const { engine, shown, others, reopen } = lay(t, place, layout);
    try {
      engine.scan();
      for (const harness of off) engine.toggleInstalledSkill({ packId: `installed:${place.root}`, relativePath: "suite", harness, enabled: false });

      const loaders = new Map([{ root: "", path: "suite" }, ...others].map((item) => [
        `installed:${item.root || place.root}:${item.path}`,
        item.root === "team" ? ["custom"] : [...place.settings.filter((agent) => item.path !== "suite" || !off.includes(agent)), ...place.folders].sort(),
      ]));
      assert.deepEqual(shown(), new Map([...loaders].toSorted(([a], [b]) => a < b ? -1 : 1)), `on: ${label}`);

      const loaded = [...loaders].filter(([, agents]) => agents.length).map(([key]) => key).sort();
      const preview = engine.previewCurrentStateProfile();
      const kept = preview.members.length ? engine.saveCurrentStateProfile("Now", preview.digest).profile.members.map((member) => `${member.packId}:${member.relativePath}`) : [];
      const named = preview.omitted.filter((item) => item.kind === "skill").map((item) => loaded.find((key) => key.endsWith(item.name) && item.detail.includes(` ${key.slice(0, key.lastIndexOf(":"))};`)));
      assert.deepEqual([...kept, ...named].sort(), loaded, `kept or named: ${label}`);
      tried += 1;
    } finally {
      reopen();
    }
  }
  assert.equal(tried, layouts.length * (2 + 4 + 4 + 2));
});

// Intent: a review of this change found that a folder's switch stayed on, and every press switched off again, once a
// skill in it was off for each agent that has a setting for it but still on for an agent that only moving it would reach.
test("a folder's switch reads off once it has switched off all it can, and the next press switches the skill back on", (t) => {
  const locks = layouts.filter(({ what }) => ["a link elsewhere that leads to it", "a link in place of the skills folder", "a folder in it that cannot be opened"].includes(what));
  for (const place of places.filter(({ folders }) => folders.length)) for (const layout of locks) {
    const { engine, shown, reopen } = lay(t, place, layout);
    const id = `installed:${place.root}`, everyone = [...place.settings, ...place.folders].sort();
    const drawn = () => packSwitchState({ id, author: "", source: "", skills: [] }, engine.installed(), () => assert.fail("a found folder is read from its skills"));
    const press = () => {
      engine.packSwitch(id, !drawn().checked);
      return [drawn().checked, drawn().statusText, shown().get(`${id}:suite`)];
    };
    try {
      engine.scan();
      assert.deepEqual(press(), [false, "Off", place.folders], `first press: ${place.root}, ${layout.what}`);
      assert.deepEqual(press(), [true, "1/1 on", everyone], `second press: ${place.root}, ${layout.what}`);
    } finally {
      reopen();
    }
  }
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
    skill(at("team", "changelog"), "Lists what changed since the last release");
    link(at("team"), at("shared", "team"));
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

  const nested = "Contains nested skills; cannot quarantine", grokOff = "Disabled in ~/.grok/config.toml";
  const locked: Array<[key: string, on: string, reasons: string[]]> = [
    ["agents:suite", "true", [nested]],
    ["agents:house-style", "true", ["Targeted by linked skill (installed:grok:house-style)"]],
    ["agents:review", "true", [`${agentName("grok")}: ${grokOff}`, `Kimi: ${nested}`]],
    ["agents:team/changelog", "true", [`changelog is inside a linked folder (${path.join(dir, "shared", "team")}), so Packdeck leaves it in place`]],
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

// Intent: a report that Disable for several skills stopped at one inside a linked folder and left the others on.
test("Disable for a selection with a skill inside a linked folder switches the others off and names that one", async (t) => {
  const { dir, doc, nav, button, until } = await setup(t, undefined, (dir) => {
    const at = (...parts: string[]) => path.join(dir, ...parts);
    skill(at("shared", "release-notes"), "Drafts release notes from merged pull requests");
    skill(at("team", "changelog"), "Lists what changed since the last release");
    link(at("team"), at("shared", "team"));
    fs.mkdirSync(at("kimi"), { recursive: true });
    return { homes: { userHome: dir, packdeck: at("packdeck"), claude: at("claude"), codex: at("codex"), gemini: at("gemini"), grok: at("grok"), kimi: at("kimi"), skillRoots: [
      { id: "agents", path: at("shared"), harnesses: ["kimi" as const], configHarnesses: [] },
    ] } };
  });
  nav("installed");
  const select = (name: string) => doc.querySelector<HTMLElement>(`[aria-label="Select ${name}"]`)!;
  await until("the skills are listed", () => select("changelog"));
  for (const name of ["changelog", "release-notes"]) select(name).click();
  button("Disable").click();
  await until("release-notes is switched off", () => doc.querySelector("#app[aria-busy=false]") && !fs.existsSync(path.join(dir, "shared", "release-notes")));
  assert.ok(fs.existsSync(path.join(dir, "shared", "team", "changelog", "SKILL.md")));
  const said = doc.querySelector("#messages")!.textContent!;
  assert.ok(said.includes(`changelog is inside a linked folder (${path.join(dir, "shared", "team")}), so Packdeck leaves it in place.`), said);
});
