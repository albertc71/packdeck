// Intent: a report that a set of plugin changes which removes an agent whose skill folders Packdeck had moved away, and then
// switches or edits a profile, published that profile without its skills. The rule: after a set that removes one agent or two and
// has one such profile step, in any order, Claude Code and Codex each have every skill of the profile and no other from it, each
// with its text, and Codex's and Pi's off settings name the skill's own folder, once.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { removeTree } from "../src/remove-tree.ts";
import { scratchFolder } from "./scratch-folder.ts";

const SKILLS = [{ name: "changelog", root: "claude" }, { name: "deploy-checks", root: "agents" }] as const;
type Name = (typeof SKILLS)[number]["name"];
// Which agent each skill was moved away for: neither can switch a skill in its own settings. As a link, deploy-checks leads
// from the shared folder to one of the person's own.
type Start = { moved: Partial<Record<Name, "kimi" | "orbit">>; link: boolean };

const PROFILE_STEPS = {
  "switches Daily on": { on: false, holds: ["changelog", "deploy-checks"], step: { op: "switch", id: "profile:Daily", enabled: true }, then: ["changelog", "deploy-checks"] },
  "adds a skill to Daily": { on: true, holds: ["deploy-checks"], step: { op: "add-member", profile: "profile:Daily", pack: "pack:installed:claude", skill: "changelog" }, then: ["changelog", "deploy-checks"] },
  "takes a skill out of Daily": { on: true, holds: ["changelog", "deploy-checks"], step: { op: "remove-member", profile: "profile:Daily", pack: "pack:installed:claude", skill: "changelog" }, then: ["deploy-checks"] },
} as const;

function setup(root: string, { moved, link }: Start, { on, holds }: { on: boolean; holds: readonly Name[] }) {
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex, homes.pi!, homes.kimi!]) fs.mkdirSync(home, { recursive: true });
  const config = { home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false };
  const engine = openEngine(config);
  const rootPath = (id: string) => homes.skillRoots.find((item) => item.id === id)!.path;
  const places = Object.fromEntries(SKILLS.map(({ name, root: id }) => [name, path.join(rootPath(id), name)])) as Record<Name, string>;
  const teamFolder = path.join(root, "team", "deploy-checks");
  const linkTeamFolder = () => fs.symlinkSync(teamFolder, places["deploy-checks"], process.platform === "win32" ? "junction" : "dir");
  const text = (name: string) => `---\nname: ${name}\ndescription: How this team does ${name}\n---\n\nSteps for ${name}.\n`;
  for (const { name } of SKILLS) {
    const linked = link && name === "deploy-checks";
    const folder = linked ? teamFolder : places[name];
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), text(name));
    fs.mkdirSync(path.dirname(places[name]), { recursive: true });
    if (linked) linkTeamFolder();
  }
  const shared = ["claude", "agents"].map((id) => ({ path: rootPath(id), switch: "quarantine" }));
  engine.plugins.apply({ operations: [{ op: "add", id: "agent:orbit", manifest: { id: "orbit", name: "Orbit", reload: "open a fresh session", skills: shared } }] });
  engine.scan();
  const packOf = (name: Name) => `installed:${SKILLS.find((skill) => skill.name === name)!.root}`;
  const switchOff = (name: Name, harness: string) => engine.toggleInstalledSkill({ packId: packOf(name), relativePath: name, harness, enabled: false });
  engine.createProfile("Daily");
  for (const name of holds) engine.addToProfile("Daily", packOf(name), name);
  if (on) engine.on("Daily");
  for (const harness of ["codex", "pi"]) switchOff("deploy-checks", harness);
  for (const [name, harness] of Object.entries(moved)) switchOff(name as Name, harness);

  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  // The profile's published copy for one agent; a copy every agent needs is published once, in skills.
  const copies = (agent: string) => new Map(["skills", `${agent}-skills`].map((folder) => path.join(plugin, folder)).filter((folder) => fs.existsSync(folder))
    .flatMap((folder) => fs.readdirSync(folder).map((name) => [name, fs.readFileSync(path.join(folder, name, "SKILL.md"), "utf8")] as const)));
  const offSettings = () => ({
    codex: [...fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8").matchAll(/^path = ['"](.*)['"]$/gm)].map((match) => match[1].replaceAll("\\\\", "\\")),
    pi: JSON.parse(fs.readFileSync(path.join(homes.pi!, "settings.json"), "utf8")).skills,
  });
  return { homes, config, places, linkTeamFolder, text, copies, offSettings };
}

const removal = (agent: string) => ({ op: "remove", id: `agent:${agent}` });
const ORDERS = [
  ["kimi", "profile"], ["profile", "kimi"], ["orbit", "profile"], ["profile", "orbit"],
  ["kimi", "orbit", "profile"], ["kimi", "profile", "orbit"], ["orbit", "kimi", "profile"],
  ["orbit", "profile", "kimi"], ["profile", "kimi", "orbit"], ["profile", "orbit", "kimi"],
];
const OWNERS = [undefined, "kimi", "orbit"] as const;
const STARTS: Start[] = [false, true].flatMap((link) => OWNERS.flatMap((changelog) => OWNERS.map((deploy) => ({ link, moved: { ...(changelog ? { changelog } : {}), ...(deploy ? { "deploy-checks": deploy } : {}) } }))));

for (const [what, change] of Object.entries(PROFILE_STEPS)) {
  test(`a set that removes one agent or two and ${what} publishes the profile's skills for Claude Code and Codex and names their own folders in Codex's and Pi's settings, in every order and wherever the folders were moved`, (t) => {
    const scratch = scratchFolder(t, "packdeck-removal-");
    // Packdeck's records name absolute paths, so every order starts from a copy of the same state at the same place.
    const [root, start] = ["home", "start"].map((name) => path.join(scratch, name));
    for (const from of STARTS) {
      const { moved } = from;
      const { homes, config, places, linkTeamFolder, text, copies, offSettings } = setup(root, from, change);
      // Node's copy leaves out a Windows junction whose target is missing, as the team's folder is while the start is copied.
      const linked = from.link && !moved["deploy-checks"];
      if (linked) fs.unlinkSync(places["deploy-checks"]);
      fs.renameSync(root, start);
      for (const order of ORDERS) {
        fs.cpSync(start, root, { recursive: true });
        if (linked) linkTeamFolder();
        const label = `${JSON.stringify(from)}, steps ${order.join(", ")}`;
        const said = openEngine(config).plugins.apply({ operations: order.map((step) => step === "profile" ? change.step : removal(step)) }).effects;
        const inPlace = (name: Name) => moved[name] === undefined || order.includes(moved[name]);
        for (const { name } of SKILLS) assert.equal(fs.existsSync(places[name]), inPlace(name), `${name}, ${label}`);
        const members: readonly Name[] = change.then;
        // Claude Code loads changelog from its own folder. Codex reads deploy-checks' folder, but has that skill switched off.
        for (const [agent, loadsItself] of [["claude", inPlace("changelog") ? ["changelog"] : []], ["codex", []]] as [string, Name[]][]) {
          const published = copies(agent);
          for (const [name, copy] of published) assert.equal(copy, members.includes(name as Name) ? text(name) : undefined, `${agent}'s copy of ${name}, ${label}`);
          assert.deepEqual(members.filter((name) => !published.has(name) && !loadsItself.includes(name)), [], `skills ${agent} goes without, ${label}`);
        }
        assert.deepEqual(offSettings(), { codex: [path.join(places["deploy-checks"], "SKILL.md")], pi: [`-${places["deploy-checks"]}`] }, label);
        assert.deepEqual(said.filter((line) => line.includes(path.join(homes.packdeck, "disabled"))), [], label);
        removeTree(root);
      }
      removeTree(start);
    }
  });
}

// VISION.md: "A switch that fails part way is undone, or its error names each copy that still holds the change".
test("a set that fails after an agent's skill folder went back leaves every file as it was, and applies once the cause is gone", (t) => {
  const root = scratchFolder(t, "packdeck-removal-");
  const change = PROFILE_STEPS["switches Daily on"];
  const { homes, config, places, text, copies } = setup(root, { moved: { changelog: "kimi", "deploy-checks": "kimi" }, link: false }, change);
  const files = () => Object.fromEntries(fs.readdirSync(root, { recursive: true, encoding: "utf8" }).sort().map((name) => [name, path.join(root, name)])
    .filter(([, file]) => fs.statSync(file).isFile()).map(([name, file]) => [name, fs.readFileSync(file, "utf8")]));
  const before = files();
  const set = { operations: [removal("kimi"), change.step] };
  let wentBack = false;
  const failing = openEngine({ ...config, beforeWrite: (file) => {
    if (file !== path.join(homes.claude, "settings.json")) return;
    wentBack = fs.existsSync(places.changelog);
    throw new Error("simulated concurrent edit");
  } });
  assert.throws(() => failing.plugins.apply(set), /simulated concurrent edit/);
  assert.equal(wentBack, true, "the set failed after the folder went back");
  assert.deepEqual(files(), before);
  openEngine(config).plugins.apply(set);
  assert.deepEqual([...copies("codex")].sort(), SKILLS.map(({ name }) => [name, text(name)]));
});
