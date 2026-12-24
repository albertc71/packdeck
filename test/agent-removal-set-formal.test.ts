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
type Start = { moved: Partial<Record<Name, "kimi" | "orbit">>; link: boolean; without?: "gemini"; off?: string };

const PROFILE_STEPS = {
  "switches Daily on": { on: false, holds: ["changelog", "deploy-checks"], step: { op: "switch", id: "profile:Daily", enabled: true }, then: ["changelog", "deploy-checks"] },
  "adds a skill to Daily": { on: true, holds: ["deploy-checks"], step: { op: "add-member", profile: "profile:Daily", pack: "pack:installed:claude", skill: "changelog" }, then: ["changelog", "deploy-checks"] },
  "takes a skill out of Daily": { on: true, holds: ["changelog", "deploy-checks"], step: { op: "remove-member", profile: "profile:Daily", pack: "pack:installed:claude", skill: "changelog" }, then: ["deploy-checks"] },
} as const;

function setup(root: string, { moved, link, without, off }: Start, { on, holds }: { on: boolean; holds: readonly Name[] }) {
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex, homes.grok, homes.pi!, homes.kimi!, ...(without === "gemini" ? [] : [homes.gemini])]) fs.mkdirSync(home, { recursive: true });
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
  // Claude Code and Grok Build load this subagent themselves, so Grok Build's copy differs from the plugin it is made from.
  fs.mkdirSync(path.join(homes.claude, "agents"));
  fs.writeFileSync(path.join(homes.claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reads a change before it is merged\n---\n\nRead the whole change.\n");
  const shared = ["claude", "agents"].map((id) => ({ path: rootPath(id), switch: "quarantine" }));
  engine.plugins.apply({ operations: [{ op: "add", id: "agent:orbit", manifest: { id: "orbit", name: "Orbit", reload: "open a fresh session", skills: shared } }] });
  engine.scan();
  const packOf = (name: Name) => `installed:${SKILLS.find((skill) => skill.name === name)!.root}`;
  const switchOff = (name: Name, harness: string) => engine.toggleInstalledSkill({ packId: packOf(name), relativePath: name, harness, enabled: false });
  engine.createProfile("Daily");
  for (const name of holds) engine.addToProfile("Daily", packOf(name), name);
  engine.addToProfile("Daily", "", undefined, undefined, { kind: "agent", memberId: "claude:agent:agents/reviewer.md" });
  if (on) engine.on("Daily");
  for (const harness of ["codex", "pi"]) switchOff("deploy-checks", harness);
  for (const [name, harness] of Object.entries(moved)) switchOff(name as Name, harness);
  if (off) engine.plugins.apply({ operations: [turning(off, false)] });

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
const turning = (agent: string, enabled: boolean) => ({ op: "switch", id: `agent:${agent}`, enabled });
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

// What every file holds and where every link leads. Undo makes Grok Build's folder anew, so in Packdeck's record of owning that
// folder the folder's identity may differ, and nothing else.
const contents = (root: string) => new Map(fs.readdirSync(root, { recursive: true, encoding: "utf8" }).sort().flatMap((name) => {
  const file = path.join(root, name);
  const info = fs.lstatSync(file);
  if (info.isSymbolicLink()) return [[name, `link to ${fs.readlinkSync(file)}`]];
  if (!info.isFile()) return [];
  const text = fs.readFileSync(file, "utf8");
  const owned: { identity: string }[] = path.basename(name) === "state.json" ? Object.values(JSON.parse(text).grokPlugins ?? {}) : [];
  return [[name, owned.reduce((all, { identity }) => all.replaceAll(identity, "its folder"), text)]];
}));

// Intent: a report that Undo of a set that removed an agent and edited a profile left a skill out of the profile's published copy.
// docs/plugins.md: "Undo puts every file and folder the set changed back to the bytes it had before". The rule: after a set that
// removes one agent or two, switches one on again or does both, and has one profile step, in any order, Undo leaves every
// published copy, and every other file, as it was before the set.
const UNDO_STEPS = { ...PROFILE_STEPS, "switches Daily off": { on: true, holds: ["changelog", "deploy-checks"], step: { op: "switch", id: "profile:Daily", enabled: false } } } as const;
// Kimi Code and Orbit move folders in the same way, so one start stands for both.
const UNDO_STARTS: Start[] = [
  { link: false, moved: {} },
  { link: false, moved: { changelog: "kimi" } },
  { link: false, moved: { "deploy-checks": "kimi" } },
  { link: false, moved: { changelog: "kimi", "deploy-checks": "kimi" } },
  { link: false, moved: { changelog: "kimi", "deploy-checks": "orbit" } },
  { link: true, moved: { changelog: "kimi", "deploy-checks": "orbit" } },
  // Antigravity is not on this computer: Packdeck publishes for the agents it finds.
  { link: false, moved: { changelog: "kimi" }, without: "gemini" },
];
const AGENTS = ["claude", "codex", "antigravity", "grok", "pi"];
const UNDO_ORDERS = [...ORDERS, ...AGENTS.flatMap((agent) => [[agent, "profile"], ["profile", agent]])];
// Switching an agent off writes no plugin again, so the copies stay as they were laid out while it was on.
const OFF_STARTS: Start[] = AGENTS.map((off) => ({ link: false, moved: { "deploy-checks": "kimi" }, off }));
const OFF_ORDERS = [["kimi", "profile"], ["profile", "kimi"], ["on", "profile"], ["profile", "on"], ["kimi", "on", "profile"], ["profile", "on", "kimi"]];

for (const [what, change] of Object.entries(UNDO_STEPS)) {
  test(`Undo of a set that removes agents or switches one on again and ${what} leaves every published copy and every other file as before the set, in every order and wherever the folders were moved`, (t) => {
    const scratch = scratchFolder(t, "packdeck-removal-");
    for (const [i, from] of [...UNDO_STARTS, ...OFF_STARTS].entries()) {
      const root = path.join(scratch, `${i}`);
      const { homes, config } = setup(root, from, change);
      const before = contents(root);
      assert.equal(before.has(path.relative(root, path.join(homes.grok, "plugins", "pd-daily", "plugin.json"))), change.on);
      // Each Undo gives back the start, so the next order begins from it. A copy of the start would not do: Packdeck owns Grok
      // Build's folder only while it is the very folder it made.
      for (const order of from.off ? OFF_ORDERS : UNDO_ORDERS) {
        const label = `${JSON.stringify(from)}, steps ${order.join(", ")}`;
        openEngine(config).plugins.apply({ operations: order.map((step) => step === "profile" ? change.step : step === "on" ? turning(from.off!, true) : removal(step)) });
        assert.notDeepEqual(contents(root), before, `the set changed nothing, ${label}`);
        openEngine(config).plugins.undo();
        assert.deepEqual(contents(root), before, label);
      }
      removeTree(root);
    }
  });
}

// Intent: docs/plugins.md, "A withdrawn yes is never given again", beside the rule above. Here Undo really makes the plugin again
// while the folder it is taking away for Kimi Code stands beside its old place or, for a skill kept inside another, in that skill.
// A plugin made again is laid out for the agents that were there before the set: neither for one not on this computer, nor
// without one the set removed.
const TOOK_BACK: [string, string, string, { without?: "gemini"; also?: string }?][] = [
  ["the agent's skill folder", "changelog", "installed:claude"],
  ["the agent's skill folder while Antigravity is not on this computer", "changelog", "installed:claude", { without: "gemini" }],
  ["inside another skill", "deploy-checks/release-notes", "installed:agents"],
  ["inside another skill in a set that removes Claude Code too", "deploy-checks/release-notes", "installed:agents", { also: "claude" }],
  ["inside a skill that a pack in the profile brings too", "deploy-checks/release-notes", "installed:agents"],
];
for (const [where, moved, owner, { without, also } = {}] of TOOK_BACK) {
  test(`Undo of a set that removes an agent and took a yes back keeps every skill and leaves the hook out, with a folder moved from ${where}`, (t) => {
    const root = scratchFolder(t, "packdeck-removal-");
    const fromPack = where.includes("pack");
    const { homes, config, places, text } = setup(root, { moved: {}, link: false, without }, { on: true, holds: fromPack ? ["changelog"] : ["changelog", "deploy-checks"] });
    const engine = openEngine(config);
    if (fromPack) {
      const team = path.join(root, "team-pack");
      fs.mkdirSync(path.join(team, "skills", "deploy-checks"), { recursive: true });
      fs.writeFileSync(path.join(team, "skills", "deploy-checks", "SKILL.md"), text("deploy-checks"));
      engine.addToProfile("Daily", engine.add(team).id);
    }
    fs.mkdirSync(path.join(places["deploy-checks"], "release-notes"));
    fs.writeFileSync(path.join(places["deploy-checks"], "release-notes", "SKILL.md"), text("release-notes"));
    engine.scan();
    engine.toggleInstalledSkill({ packId: owner, relativePath: moved, harness: "kimi", enabled: false });
    const pack = engine.add(path.join(import.meta.dirname, "fixtures", "toolkit"));
    engine.addToProfile("Daily", pack.id);
    const hook = engine.parts().find((part) => "hash" in part && part.label === "hook on PostToolUse matching Edit|Write")!;
    assert.ok("hash" in hook);
    engine.allowPart(hook.id, hook.hash);
    engine.setWithdrawBeforeRemoval(false);
    const published = [path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily"), path.join(homes.grok, "plugins", "pd-daily")];
    const skills = () => published.map((folder) => new Map([...contents(folder)].filter(([file]) => /^(?:[a-z]+-)?skills[\\/]/.test(file))));
    const hooked = () => published.map((folder) => fs.existsSync(path.join(folder, "hooks", "hooks.json")));
    const before = skills();
    assert.deepEqual(hooked(), [true, true]);
    engine.plugins.apply({ operations: [removal("kimi"), ...(also ? [removal(also)] : []), { op: "remove-member", profile: "profile:Daily", pack: `pack:${pack.id}` }, { op: "remove", id: `pack:${pack.id}` }] });
    openEngine(config).plugins.undo();
    assert.deepEqual(skills(), before);
    assert.deepEqual(hooked(), [false, false], "the yes stayed taken back");
  });
}

// Intent: docs/plugins.md says Undo leaves a plugin off for Codex only while Codex's copy holds withdrawn parts. Here every hook
// keeps its yes, but Claude Code, which the set switches on again, runs one of them from its own settings too.
test("Undo of a set that switches Claude Code on again puts Codex's setting back and names no copy to remove", (t) => {
  const root = scratchFolder(t, "packdeck-removal-");
  const { homes, config } = setup(root, { moved: {}, link: false }, { on: false, holds: ["changelog"] });
  const engine = openEngine(config);
  const toolkit = path.join(import.meta.dirname, "fixtures", "toolkit");
  engine.addToProfile("Daily", engine.add(toolkit).id);
  const hook = engine.parts().find((part) => "hash" in part && part.label === "hook on PostToolUse matching Edit|Write")!;
  assert.ok("hash" in hook);
  engine.allowPart(hook.id, hook.hash);
  const own = path.join(homes.claude, "hooks", "format.js");
  fs.mkdirSync(path.dirname(own));
  fs.copyFileSync(path.join(toolkit, "hooks", "format.js"), own);
  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: `node "${own}"` }] }] } }));
  engine.plugins.apply({ operations: [turning("claude", false)] });
  openEngine(config).on("Daily");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  assert.equal(fs.existsSync(path.join(plugin, "hooks", "hooks.json")), true);
  fs.cpSync(plugin, path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily", "1.0.0"), { recursive: true });
  const before = contents(root);
  openEngine(config).plugins.apply({ operations: [turning("claude", true), UNDO_STEPS["switches Daily off"].step] });
  const said = openEngine(config).plugins.undo().effects;
  assert.deepEqual(contents(root), before);
  assert.deepEqual(said.filter((line) => line.includes("pd-daily")), []);
});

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
