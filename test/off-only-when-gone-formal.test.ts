import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Rule, from the ask that a skill never shows as off for the Grok Build desktop app while a folder it reads still holds
// it: Packdeck shows a skill as off for an agent only when no folder that agent reads still holds it, and switching the
// skill off, then on for every agent, puts every folder back.
// Bounded check: one skill in every combination of the six folders the desktop app reads, as separate copies and as links
// to the shared copy, switched off through each route a person has. It covers the agents Packdeck can only switch by
// moving folders; an agent switched by its own settings goes by those settings.

const DESKTOP_FOLDERS = [".cursor/skills", ".claude/skills", ".codex/skills", ".grok/skills", ".agents/skills", ".cursor/skills-cursor"] as const;
const PACKS: Record<string, string> = {
  ".cursor/skills": "installed:cursor", ".claude/skills": "installed:claude", ".codex/skills": "installed:codex",
  ".grok/skills": "installed:grok", ".agents/skills": "installed:agents", ".cursor/skills-cursor": "installed:cursor-system",
};
// Where each agent looks, typed from what each was seen loading, so a wrong registry entry fails here.
const READS: Record<string, readonly string[]> = {
  cursor: DESKTOP_FOLDERS,
  kimi: [".agents/skills", ".claude/skills", ".codex/skills"],
  copilot: [".agents/skills"],
  opencode: [".agents/skills"],
};
const OFF = ["off-packdeck", "off-external", "quarantined"];
const SHARED = ".agents/skills";
const SYSTEM = ".cursor/skills-cursor";

type Engine = ReturnType<typeof openEngine>;
type Route = { name: string; off: (engine: Engine, folder: string) => unknown; eachFolder: boolean };
const ROUTES: Route[] = [
  { name: "one copy for every agent", eachFolder: true, off: (engine, folder) => engine.toggleInstalledSkill({ packId: PACKS[folder], relativePath: "tdd", enabled: false }) },
  { name: "one copy for the desktop app", eachFolder: true, off: (engine, folder) => engine.toggleInstalledSkill({ packId: PACKS[folder], relativePath: "tdd", harness: "cursor", enabled: false }) },
  { name: "one folder's pack", eachFolder: true, off: (engine, folder) => engine.packSwitch(PACKS[folder], false) },
  { name: "every copy by name", eachFolder: false, off: (engine) => engine.toggleInstalledMany({ names: ["tdd"], enabled: false }) },
  { name: "Turn off all skills", eachFolder: false, off: (engine) => engine.allPacksOff() },
];

function combinations(): string[][] {
  let out: string[][] = [[]];
  for (const folder of DESKTOP_FOLDERS) out = [...out, ...out.map((set) => [...set, folder])];
  return out.filter((set) => set.length);
}

function contents(root: string): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const key = path.relative(root, full);
      if (entry.isSymbolicLink()) found[key] = `link to ${fs.readlinkSync(full)}`;
      else if (entry.isDirectory()) { found[key] = "folder"; walk(full); }
      else found[key] = fs.readFileSync(full, "utf8");
    }
  };
  for (const folder of DESKTOP_FOLDERS) walk(path.join(root, folder));
  return found;
}

function check(root: string, folders: string[], linked: boolean, route: Route, target: string) {
  for (const name of fs.readdirSync(root)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  const homes = defaultHomes(root);
  for (const home of [...DESKTOP_FOLDERS, ".gemini", ".copilot", ".kimi", ".config/opencode"]) fs.mkdirSync(path.join(root, home), { recursive: true });
  for (const folder of folders) {
    const skill = path.join(root, folder, "tdd");
    if (linked && folder !== SHARED) { fs.symlinkSync(path.join(root, SHARED, "tdd"), skill, "junction"); continue; }
    fs.mkdirSync(skill);
    fs.writeFileSync(path.join(skill, "SKILL.md"), `---\nname: tdd\ndescription: Test-driven development, one test at a time.\n---\n\nThe copy in ${folder}.\n`);
  }
  const before = contents(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const says = `${folders.join(" + ")}${linked ? ", linked" : ""}: ${route.name}${route.eachFolder ? ` in ${target}` : ""}`;

  // A copy that a link leads to cannot be moved while the link stays, so such a switch is refused or leaves it in place.
  const movable = (folder: string) => folder !== SYSTEM && !(linked && folder === SHARED);
  const moves = route.eachFolder ? movable(target) : folders.some(movable);
  engine.scan();
  try {
    route.off(engine, target);
  } catch (error) {
    if (moves || !/Targeted by linked skill/.test(String(error))) throw error;
  }
  for (const [agent, reads] of Object.entries(READS)) {
    const holding = reads.filter((folder) => fs.existsSync(path.join(root, folder, "tdd", "SKILL.md")));
    for (const item of engine.installed()) {
      const state = item.states.find((each) => each.harness === agent);
      if (!state) continue;
      assert.equal(OFF.includes(state.status), holding.length === 0, `${says}: ${agent} shows ${item.packId} as ${state.status} while ${holding.join(", ") || "no folder"} holds the skill`);
    }
  }
  assert.equal(JSON.stringify(contents(root)) !== JSON.stringify(before), moves, `${says}: ${moves ? "a folder moves" : "every folder stays"}`);

  engine.toggleInstalledMany({ names: ["tdd"], enabled: true });
  assert.deepEqual(contents(root), before, `${says}: switching it on again puts every folder back`);
}

for (const linked of [false, true]) for (const route of ROUTES) {
  test(`${route.name}, ${linked ? "links to the shared copy" : "separate copies"}: off only while no folder read holds the skill, and on again puts every folder back`, (t) => {
    const root = scratchFolder(t, "packdeck-off-only-");
    let cases = 0;
    for (const folders of combinations()) {
      if (linked && !(folders.includes(SHARED) && folders.length > 1)) continue;
      // The app's own folder is read-only, so no route switches a copy there by itself.
      const targets = folders.filter((folder) => folder !== SYSTEM);
      for (const target of route.eachFolder ? targets : targets.slice(0, 1)) {
        cases++;
        check(root, folders, linked, route, target);
      }
    }
    assert.equal(cases, route.eachFolder ? (linked ? 95 : 160) : (linked ? 31 : 62));
    t.diagnostic(`${cases} cases`);
  });
}
