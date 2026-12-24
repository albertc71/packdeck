import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { HARNESSES } from "../src/harness-registry.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

// The ask: the desktop app that was Cursor and the terminal version of Grok Build show their two chosen names, the
// command line still finds them by the old ones, and the desktop app lists every skills folder it reads.
const DESKTOP = "Grok Build desktop";
const TERMINAL = "Grok Build terminal";

const cli = fileURLToPath(new URL("../src/bin.js", import.meta.url));

function skill(root: string, folder: string, name = path.basename(folder), body = folder) {
  const directory = path.join(root, folder);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: Helps with ${name}.\n---\n\n${body}\n`);
}

function setup(t: TestContext) {
  const root = scratchFolder(t, "packdeck-grok-build-apps-");
  const homes = defaultHomes(root);
  for (const home of [".cursor", ".grok", ".claude", ".codex", ".agents"]) fs.mkdirSync(path.join(root, home, "skills"), { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  return { root, homes, engine };
}

test("both Grok Build apps go by their chosen names, and the old name shows only as the desktop app's former one", () => {
  const names = (id: string) => HARNESSES.filter((spec) => spec.id === id).map(({ display, label, short, formerly }) => ({ display, label, short, formerly }));
  assert.deepEqual(names("grok"), [{ display: TERMINAL, label: TERMINAL, short: TERMINAL, formerly: undefined }]);
  assert.deepEqual(names("cursor"), [{ display: DESKTOP, label: DESKTOP, short: DESKTOP, formerly: "Cursor" }]);
});

test("the loadout command finds the desktop app by its id, its new name and its old one, and prints the new name", (t) => {
  const { root } = setup(t);
  skill(root, ".cursor/skills/release-notes");
  const ask = (agent: string) => {
    const result = spawnSync(process.execPath, [cli, "loadout", "--agent", agent], { cwd: root, env: fileOnlyEnv(root), encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const answer = ask("cursor");
  const listed = (text: string) => [...text.matchAll(/^(\S.*) \[active\]/gm)].map((match) => match[1]);
  assert.deepEqual(listed(answer), [DESKTOP]);
  for (const name of ["Cursor", DESKTOP, DESKTOP.toLowerCase()]) assert.equal(ask(name), answer, name);
  const terminal = ask("grok");
  assert.deepEqual(listed(terminal), [TERMINAL]);
  assert.equal(ask("Grok Build CLI"), terminal);
});

test("the desktop app loads a project's skills from each of the five folders it reads", (t) => {
  const { root, engine } = setup(t);
  const project = path.join(root, "work", "shop");
  for (const folder of [".cursor", ".claude", ".codex", ".grok", ".agents"]) skill(project, `${folder}/skills/from-${folder.slice(1)}`);
  const app = engine.loadout({ workspaceDir: project }).agents.find((agent) => agent.harness === "cursor")!;
  assert.deepEqual(app.entries.filter((entry) => entry.scope === "workspace" && entry.activeOnSession).map((entry) => entry.name).sort(),
    ["from-agents", "from-claude", "from-codex", "from-cursor", "from-grok"]);
});

test("a skill the desktop app passes over is not listed for it, in a hidden folder or under a name Codex brings", (t) => {
  const { root, engine } = setup(t);
  for (const folder of [".codex/skills/skill-creator", ".codex/skills/.system/imagegen", ".codex/skills/review-pr", ".claude/skills/skill-creator"]) skill(root, folder);
  engine.scan();
  const listed = engine.installed().filter((item) => item.harnesses.includes("cursor")).map((item) => `${item.packId} ${item.relativePath}`).sort();
  assert.deepEqual(listed, ["installed:claude skill-creator", "installed:codex review-pr"]);
});

test("copies of one name in two folders are reported as loading twice in the desktop app, and a link to one copy loads once", (t) => {
  const { root, engine } = setup(t);
  skill(root, ".claude/skills/tdd");
  skill(root, ".agents/skills/tdd");
  skill(root, ".agents/skills/lint");
  fs.symlinkSync(path.join(root, ".agents/skills/lint"), path.join(root, ".claude/skills/lint"), "junction");
  engine.scan();
  const twice = engine.dedupe().activeDuplicates.filter((item) => item.harness === "cursor");
  assert.deepEqual(twice.map((item) => item.name), ["tdd"]);
  assert.match(twice[0].detail, /loads every copy of a skill: tdd loads from claude and from agents/);
  const entries = engine.loadout().agents.find((agent) => agent.harness === "cursor")!.entries;
  const loads = (name: string) => entries.filter((entry) => entry.name === name && entry.activeOnSession).length;
  assert.deepEqual([loads("tdd"), loads("lint")], [2, 1]);
});

test("a moved copy of a skill the desktop app still loads is listed as on for it, never off, and switching its folder on puts the copy back", (t) => {
  const { root, engine } = setup(t);
  // Without the terminal the desktop app is the only reader of the moved copy, so nothing else asks for it back.
  fs.rmSync(path.join(root, ".grok"), { recursive: true });
  for (const folder of [".cursor/skills/review-pr", ".codex/skills/review-pr"]) skill(root, folder);
  engine.scan();
  const copy = path.join(root, ".cursor/skills/review-pr/SKILL.md");
  const listed = (status: string) => engine.installed({ harness: "cursor", status }).map((item) => item.packId).sort();
  engine.toggleInstalledMany({ items: [{ packId: "installed:cursor", relativePath: "review-pr", harness: "all" }], enabled: false });
  assert.equal(fs.existsSync(copy), false, "the copy is moved away");
  assert.deepEqual({ on: listed("on"), off: listed("off") }, { on: ["installed:codex", "installed:cursor"], off: [] });
  engine.packSwitch("installed:cursor", true);
  assert.equal(fs.existsSync(copy), true, "the copy is back");
});
