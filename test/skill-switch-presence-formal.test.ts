import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { HARNESSES, reloadLine } from "../src/harness-registry.ts";
import { defaultHomes } from "../src/paths.ts";
import type { HarnessId, Homes } from "../src/types.ts";
import { plainFolder } from "./scratch-folder.ts";

// Rule (skill switches and absent agents): switching a skill already on this computer, for one named agent or for all,
// changes settings or moves its folder only for agents whose folder Packdeck found. A switch for an agent not found, or
// for all when no found agent reads the folder, is refused and changes nothing; no switch creates a missing agent's
// folder, and the skill's listed agents and the switch's reload steps name only found agents.
// Bounded check: a skill in each skill folder Packdeck scans, except the read-only system one, with every set of found
// agents among the agents that read that folder, each switched off for all and for each reader, through the command
// line's routes for one name and for names, and the desktop panel's routes for one installed skill, a batch of them and
// skills by name.

// The folders that make each agent found, and that a switch must not create for an agent that is not.
const agentHomes = (homes: Homes): Record<string, string[]> => ({
  claude: [homes.claude], codex: [homes.codex], antigravity: [homes.gemini], grok: [homes.grok], pi: [homes.pi!],
  copilot: [homes.copilot!], kimi: [homes.kimi!, homes.kimiCode!], opencode: [homes.opencode!], cursor: [homes.cursor!],
  // Gemini CLI shares its folder with Antigravity, so its own settings files, not the folder, make it found.
  "gemini-cli": [path.join(homes.geminiCli!, "settings.json"), path.join(homes.geminiCli!, "GEMINI.md")],
});

// Every file under the home with its bytes, Packdeck's own records of saved switches and moved folders included.
function files(dir: string, out = new Map<string, string>()): Map<string, string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { out.set(full, "dir"); files(full, out); }
    else out.set(full, fs.readFileSync(full, "utf8"));
  }
  return out;
}

function subsets<T>(items: T[]): T[][] {
  const out: T[][] = [[]];
  for (const item of items) for (const set of [...out]) out.push([...set, item]);
  return out;
}

const routes = ["command line", "command line by names", "panel", "panel batch", "panel by name"] as const;
type Request = { route: (typeof routes)[number]; harness?: HarnessId };

function check(rootId: string, found: HarnessId[], request: Request) {
  const root = plainFolder("packdeck-presence-");
  try {
    const homes = defaultHomes(root);
    const owned = agentHomes(homes);
    for (const id of found) fs.mkdirSync(owned[id][0], { recursive: true });
    if (found.includes("claude")) fs.writeFileSync(path.join(homes.claude, "settings.json"), "{}\n");
    const folder = path.join(homes.skillRoots.find((item) => item.id === rootId)!.path, "commit-message");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), "---\nname: commit-message\ndescription: Writes a commit message from the staged diff.\n---\n\n# Commit message\n");
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const packId = `installed:${rootId}`;
    const readers = HARNESSES.filter((spec) => spec.reads.includes(rootId)).map((spec) => spec.id);
    const absent = readers.filter((id) => !found.includes(id));
    // Every built-in agent not found, whether or not it reads this folder: a switch must not reach any of them.
    const missing = HARNESSES.filter((spec) => spec.id !== "custom" && !found.includes(spec.id));
    const name = `${rootId} folder, found ${found.join("+") || "none"}, ${request.route} switch for ${request.harness ?? "all"}`;

    const listed = engine.installed().find((item) => item.packId === packId && item.relativePath === "commit-message");
    assert.ok(listed, `${name}: the skill is listed`);
    assert.deepEqual(listed.harnesses, readers.filter((id) => found.includes(id)), `${name}: the skill lists only found agents`);
    assert.deepEqual(listed.states.map((state) => state.harness), listed.harnesses, `${name}: the skill has a switch only for found agents`);

    const foundReaders = readers.filter((id) => found.includes(id));
    const refused = request.harness ? absent.includes(request.harness) : !foundReaders.length;
    const movesFolder = (id: HarnessId) => !HARNESSES.find((spec) => spec.id === id)!.configRoots.includes(rootId);
    // Switching for all moves the folder when a found reader cannot switch it by settings; switching by name for all
    // uses settings whenever a found reader can, and moves the folder only when none can.
    const moved = !refused && (request.harness ? movesFolder(request.harness)
      : request.route === "panel by name" ? foundReaders.every(movesFolder) : foundReaders.some(movesFolder));
    const before = files(root);
    const run = () => request.route === "command line"
      ? engine.skillSwitch("commit-message", false, packId, request.harness ? { harness: request.harness } : undefined)
      : request.route === "command line by names"
      ? engine.toggleInstalledMany({ names: ["commit-message"], pack: packId, harness: request.harness ?? "all", enabled: false })
      : request.route === "panel batch"
      ? engine.toggleInstalledMany({ items: [{ packId, relativePath: "commit-message", harness: request.harness ?? "all" }], enabled: false })
      : request.route === "panel"
      ? engine.toggleInstalledSkill({ packId, relativePath: "commit-message", enabled: false, ...(request.harness ? { harness: request.harness } : {}) })
      : engine.skillSwitchMany([{ packId, relativePath: "commit-message", name: "commit-message", enabled: false, ...(request.harness ? { harness: request.harness } : {}) }]);
    if (refused) {
      assert.throws(run, /Packdeck found no .* folder on this computer|no agent Packdeck found on this computer reads/, `${name}: refused`);
      assert.deepEqual(files(root), before, `${name}: a refused switch changes nothing, its saved switches and moved folders included`);
      return;
    }
    const report = run();
    assert.equal(fs.existsSync(folder), !moved, `${name}: the folder ${moved ? "moves" : "stays"}`);
    for (const spec of missing) {
      for (const dir of owned[spec.id]) assert.equal(fs.existsSync(dir), false, `${name}: no folder of ${spec.id} is created`);
      assert.ok(!report.effects.includes(reloadLine(spec)), `${name}: no reload step for ${spec.id}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("a skill switch acts only for agents whose folder Packdeck found, for every set of found agents in the bound", (t) => {
  let cases = 0;
  const scratch = defaultHomes(path.join(os.tmpdir(), "layout"));
  const owned = agentHomes(scratch);
  for (const { id: rootId, path: folder, system } of scratch.skillRoots) {
    if (system) continue;
    const readers = HARNESSES.filter((spec) => spec.reads.includes(rootId)).map((spec) => spec.id);
    // A skill folder that belongs to an agent, or sits inside its home, makes that agent found.
    const own = readers.filter((id) => HARNESSES.find((spec) => spec.id === id)!.own.includes(rootId) || owned[id].some((dir) => folder.startsWith(dir + path.sep)));
    for (const set of subsets(readers.filter((id) => !own.includes(id)))) {
      for (const route of routes) {
        for (const harness of [undefined, ...readers]) {
          check(rootId, [...own, ...set], { route, harness });
          cases++;
        }
      }
    }
  }
  t.diagnostic(`${cases} cases`);
});
