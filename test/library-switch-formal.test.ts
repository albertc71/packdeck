// Intent: a library skill switched off leaves every agent the switch names, also while a profile that is on holds it, as the
// person asked. How far a switch reaches is README.md's: Claude Code and the Grok Build terminal go by skill name, Codex by
// each copy's SKILL.md and Antigravity by folder name.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { indexSkillSwitches } from "../desktop/src/panel/skill-switches.ts";
import { clashes } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, packDir } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

const AGENTS = ["claude", "codex", "antigravity", "grok"] as const;
type Agent = (typeof AGENTS)[number];
const GROK = agentName("grok");

function setup(t: TestContext) {
  const scratch = scratchFolder(t, "packdeck-library-switch-");
  const homes = defaultHomes(scratch);
  for (const home of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(home, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [scratch], registerWithCli: false, accountsHome: path.join(scratch, "accounts") });
  const addPack = (id: string, skills: Record<string, string>) => {
    for (const [folder, name] of Object.entries(skills)) {
      fs.mkdirSync(path.join(scratch, id, folder), { recursive: true });
      fs.writeFileSync(path.join(scratch, id, folder, "SKILL.md"), `---\nname: ${name}\ndescription: Used for ${name} by ${id}\n---\n\nFollow what ${id} agreed on.\n`);
    }
    return engine.add(path.join(scratch, id)).id;
  };
  // The agents a profile's plugin brings the skill to, read through the manifest each one loads.
  const given = (slug: string, name: string) => AGENTS.filter((agent) => {
    const plugin = agent === "grok" ? path.join(homes.grok, "plugins", slug) : path.join(homes.packdeck, "generated", "marketplace", "plugins", slug);
    const manifest = agent === "codex" ? ".codex-plugin/plugin.json" : agent === "antigravity" ? "plugin.json" : ".claude-plugin/plugin.json";
    const { skills } = JSON.parse(fs.readFileSync(path.join(plugin, manifest), "utf8")) as { skills: string | string[] };
    return [skills].flat().some((folder) => fs.existsSync(path.join(plugin, folder, name, "SKILL.md")));
  });
  return { scratch, homes, engine, addPack, given };
}

// Bounded check of one rule on the real engine: after every switch of a library skill, a profile that is on gives an agent
// a library skill exactly when no library switch that is off reaches that skill for that agent. Two skills that share a name,
// and two that share only a folder's name, go through every pair of states: each off for any set of the four agents.
for (const [shares, folder, name] of [["its name", "planning", "plan-first"], ["its folder's name", "plan-first", "roadmap"]] as const) {
  test(`a profile that is on follows every switch of a library skill and of another pack's that shares ${shares}`, (t) => {
    const { engine, addPack, given } = setup(t);
    const skills = [
      { pack: addPack("alpha", { "plan-first": "plan-first", "code-review": "code-review" }), folder: "plan-first", name: "plan-first", slug: "pd-daily" },
      { pack: addPack("beta", { [folder]: name }), folder, name, slug: "pd-weekly" },
    ];
    for (const [at, profile] of ["Daily", "Weekly"].entries()) {
      engine.createProfile(profile);
      engine.addToProfile(profile, skills[at].pack);
      engine.on(profile);
    }
    const off = [new Set<Agent>(), new Set<Agent>()];
    const reaches = (from: number, to: number, agent: Agent) => from === to || (agent === "antigravity" ? skills[from].folder === skills[to].folder : agent !== "codex" && skills[from].name === skills[to].name);
    const flip = (at: number, enabled: boolean, harness?: Agent) => {
      engine.skillSwitch(skills[at].name, enabled, skills[at].pack, { harness });
      for (const agent of harness ? [harness] : AGENTS) off[at][enabled ? "delete" : "add"](agent);
      const label = `${enabled ? "on" : "off"} for ${harness ?? "every agent"} in ${skills[at].pack}, now off: ${off.map((agents) => [...agents].join("+") || "none").join(" / ")}`;
      for (const [to, { slug, name }] of skills.entries()) {
        assert.deepEqual(given(slug, name), AGENTS.filter((agent) => !off.some((agents, from) => agents.has(agent) && reaches(from, to, agent))), `${name} in ${slug} after ${label}`);
      }
      assert.deepEqual(given("pd-daily", "code-review"), [...AGENTS], `a skill no switch names after ${label}`);
    };
    // One walk meets every set of agents a skill can be off for, one agent's switch at a time, and leaves by the switch for
    // every agent: off, on again for one of them, then on.
    let walks = 0;
    const walk = (at: number, visit: () => void) => {
      visit();
      for (let step = 1; step < 2 ** AGENTS.length; step += 1) {
        const agent = AGENTS[Math.log2(step & -step)];
        flip(at, off[at].has(agent), agent);
        visit();
      }
      flip(at, false);
      flip(at, true, AGENTS[walks++ % AGENTS.length]);
      flip(at, true);
    };
    const pairs = new Set<string>();
    walk(0, () => walk(1, () => pairs.add(off.map((agents) => AGENTS.filter((agent) => agents.has(agent)).join("+")).join(" / "))));
    assert.equal(pairs.size, 256);
  });
}

// Bounded check of one rule on the real engine and the window's own switch code. README.md says that with your own copy of a
// skill switched off, Claude Code and Codex get the copy of a profile that is on, so the window shows a library skill on in
// each of them exactly when no library switch that is off reaches it there, and names no own copy's switch as holding it off.
// Every state of seven switches is met: the library skill's for each agent, another pack's of its name for Claude Code, and
// those of the person's own copies in Claude Code's and Codex's folders, saved for every agent or for that agent alone.
for (const [saved, alone] of [["every agent", false], ["its agent alone", true]] as const) {
  test(`the window shows a library skill on in Claude Code and Codex by library switches alone, with own copies switched for ${saved}`, (t) => {
    const { scratch, homes, engine, addPack, given } = setup(t);
    const [alpha, beta] = ["alpha", "beta"].map((id) => addPack(id, { "plan-first": "plan-first" }));
    for (const home of [homes.claude, homes.codex]) fs.cpSync(path.join(scratch, alpha, "plan-first"), path.join(home, "skills", "plan-first"), { recursive: true });
    engine.scan();
    engine.createProfile("Daily");
    engine.addToProfile("Daily", alpha);
    engine.on("Daily");
    const requests = createPanelRequests(engine);
    const switches: Array<{ pack: string; harness?: Agent }> = [
      ...AGENTS.map((harness) => ({ pack: alpha, harness })),
      { pack: beta, harness: "claude" },
      ...(["claude", "codex"] as const).map((harness) => ({ pack: `installed:${harness}`, ...(alone ? { harness } : {}) })),
    ];
    const off = new Set<number>();
    const isOff = (pack: string, harness?: Agent) => [...off].some((at) => switches[at].pack === pack && (!harness || switches[at].harness === harness));
    const states = new Set<string>();
    for (let step = 1; ; step += 1) {
      const label = `off: ${[...off].map((at) => `${switches[at].pack} for ${switches[at].harness ?? "every agent"}`).join(", ") || "none"}`;
      const snapshot = requests["packdeck.snapshot"]();
      const enabled = indexSkillSwitches(snapshot);
      assert.equal(snapshot.switches.some(({ packId, harness, enabled: on }) => !on && !harness && packId.startsWith("installed:")), !alone && (isOff("installed:claude") || isOff("installed:codex")), `an own copy's switch saved for every agent, ${label}`);
      const has = (agent: Agent) => snapshot.skillsLoaded[agent]?.includes("plan-first") === true;
      const claude = !isOff(alpha, "claude") && !isOff(beta), codex = !isOff(alpha, "codex");
      assert.equal(enabled(alpha, "plan-first", "claude"), claude, `the window for Claude Code, ${label}`);
      assert.equal(enabled(alpha, "plan-first", "codex"), codex, `the window for Codex, ${label}`);
      const named = (agent: Agent) => enabled.offElsewhere(alpha, "plan-first").filter(({ agents }) => agents.includes(agent)).map(({ packId }) => packId);
      assert.deepEqual(named("claude"), isOff(beta) ? [beta] : [], `the switches named for Claude Code, ${label}`);
      assert.deepEqual(named("codex"), [], `the switches named for Codex, ${label}`);
      // A library switch goes by name in Claude Code's settings and so takes the own copy too; in Codex it leaves that copy on.
      assert.equal(has("claude"), claude, `what Claude Code has, ${label}`);
      assert.equal(has("codex"), codex || !isOff("installed:codex"), `what Codex has, ${label}`);
      if (isOff("installed:claude")) assert.equal(given("pd-daily", "plan-first").includes("claude"), claude, `the profile's plugin for Claude Code, ${label}`);
      if (isOff("installed:codex")) assert.equal(given("pd-daily", "plan-first").includes("codex"), codex, `the profile's plugin for Codex, ${label}`);
      states.add([...off].sort().join());
      const at = Math.log2(step & -step);
      if (at === switches.length) break;
      // Unlike skillSwitch, which saves a switch per agent for an own copy, this saves one for every agent when none is named.
      engine.skillSwitchMany([{ packId: switches[at].pack, name: "plan-first", harness: switches[at].harness, enabled: off.has(at) }]);
      if (!off.delete(at)) off.add(at);
    }
    assert.equal(states.size, 2 ** 7);
  });
}

// Intent: README.md says Codex goes by each copy's SKILL.md, so a switch saved for one folder of a pack leaves the other.
test("a switch of one of two copies in a pack takes only that copy from Codex", (t) => {
  const { engine, addPack, given } = setup(t);
  const pack = addPack("handbook", { "current/changelog": "changelog", "drafts/changelog-next": "changelog" });
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack, "changelog", "current/changelog");
  engine.on("Daily");
  const flip = (relativePath: string) => engine.skillSwitchMany([{ packId: pack, name: "changelog", relativePath, harness: "codex", enabled: false }]);
  flip("drafts/changelog-next");
  assert.deepEqual(given("pd-daily", "changelog"), ["claude", "codex", "antigravity", "grok"]);
  flip("current/changelog");
  assert.deepEqual(given("pd-daily", "changelog"), ["claude", "antigravity", "grok"]);
});

// Intent: the switch lasts, so a profile turned on or made later leaves the skill out as well, and a skill no profile
// gives to any agent is no clash between two of them.
test("a library skill switched off stays out of a profile turned on or made later, and clashes with none", (t) => {
  const { engine, addPack, given } = setup(t);
  const [alpha, beta] = [addPack("alpha", { "plan-first": "plan-first", "code-review": "code-review" }), addPack("beta", { "plan-first": "plan-first" })];
  engine.createProfile("Daily");
  engine.addToProfile("Daily", alpha);
  engine.skillSwitch("plan-first", false, alpha);
  engine.on("Daily");
  engine.createProfile("Weekly");
  engine.addToProfile("Weekly", beta);
  assert.deepEqual(engine.on("Weekly").clashes, []);
  assert.deepEqual(given("pd-daily", "plan-first"), []);
  assert.deepEqual(given("pd-weekly", "plan-first"), ["codex"], "Codex goes by each copy, and the others by a name or folder both packs share");
  assert.deepEqual(engine.skillSwitch("plan-first", true, alpha).clashes.map(({ name, profiles }) => ({ name, profiles })), [{ name: "plan-first", profiles: ["Daily", "Weekly"] }]);
});

// Intent: a clash is a skill that two profiles give to an agent. A skill whose library folder was lost is no exception: it
// clashes only while some agent would get it back.
test("a library skill that is gone clashes only for an agent it is not switched off for", (t) => {
  const { scratch, homes, engine, addPack } = setup(t);
  const pack = addPack("alpha", { "planning": "plan-first" });
  for (const profile of ["Daily", "Weekly"]) {
    engine.createProfile(profile);
    engine.addToProfile(profile, pack, "plan-first");
    engine.on(profile);
  }
  engine.skillSwitch("plan-first", false, pack);
  assert.deepEqual(clashes(homes.packdeck), []);
  const library = packDir(homes.packdeck, pack), lost = path.join(scratch, "lost");
  fs.renameSync(library, lost);
  assert.deepEqual(clashes(homes.packdeck), []);
  fs.renameSync(lost, library);
  for (const harness of ["codex", "antigravity"] as const) {
    engine.skillSwitch("plan-first", true, pack, { harness });
    fs.renameSync(library, lost);
    assert.deepEqual(clashes(homes.packdeck), [{ name: "plan-first", profiles: ["Daily", "Weekly"] }], harness);
    fs.renameSync(lost, library);
    engine.skillSwitch("plan-first", false, pack, { harness });
  }
});

// Intent: README.md says Claude Code and the Grok Build terminal go by skill name and Antigravity by folder name, and that
// profiles follow the same rules, so a library switch also takes out a profile's copy of a skill the person installed under that name.
test("a library skill switched off takes a profile's copy of an installed skill of its name with it", (t) => {
  const { homes, engine, addPack, given } = setup(t);
  const own = path.join(homes.claude, "skills", "plan-first", "SKILL.md");
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, "---\nname: plan-first\ndescription: A plan of my own\n---\n\nThree lines at most.\n");
  engine.scan();
  const pack = addPack("alpha", { "plan-first": "plan-first" });
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude", "plan-first");
  engine.on("Daily");
  assert.deepEqual(given("pd-daily", "plan-first"), ["codex", "antigravity"], "Claude Code and the Grok Build terminal read the person's own folder");
  engine.skillSwitch("plan-first", false, pack);
  assert.deepEqual(given("pd-daily", "plan-first"), ["codex"], "Codex goes by each copy");
});

// Intent: the window says plainly which agents keep a skill, as the person asked. A command that Packdeck writes as a skill
// for Codex or Antigravity is not the library skill of its name.
test("a command offered as a skill does not count as the switched-off library skill of its name", (t) => {
  const { scratch, homes, engine, addPack } = setup(t);
  for (const [folder, file, text] of [["commands", "plan-first.md", "---\ndescription: Start a plan\n---\n\nAsk for the goal first.\n"], [".claude-plugin", "plugin.json", JSON.stringify({ name: "alpha", version: "1.0.0" })]]) {
    fs.mkdirSync(path.join(scratch, "alpha", folder), { recursive: true });
    fs.writeFileSync(path.join(scratch, "alpha", folder, file), text);
  }
  const pack = addPack("alpha", { "skills/plan-first": "plan-first" });
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack);
  engine.on("Daily");
  const loaded = () => { const { skillsLoaded } = createPanelRequests(engine)["packdeck.snapshot"](); return AGENTS.filter((agent) => skillsLoaded[agent]?.includes("plan-first")); };
  assert.deepEqual(loaded(), [...AGENTS]);
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  for (const [harness, other] of [["codex", "antigravity"], ["antigravity", "codex"]] as const) {
    engine.skillSwitch("plan-first", false, pack, { harness });
    assert.match(fs.readFileSync(path.join(plugin, `${harness}-skills`, "plan-first", "SKILL.md"), "utf8"), /Ask for the goal first/, `${harness} gets the command`);
    assert.deepEqual(loaded(), AGENTS.filter((agent) => agent !== harness), `off for ${harness}, still on for ${other}`);
    engine.skillSwitch("plan-first", true, pack, { harness });
  }
});

// Intent: README.md says a copy saved in Create stays off until you enable it, and only for the harness you enable it for.
test("a copy saved in Create follows only its own switch", (t) => {
  const { engine, addPack, given } = setup(t);
  const pack = addPack("alpha", { "plan-first": "plan-first" });
  const draft = engine.stageImprove({ pack, skill: "plan-first", mode: "fork" });
  engine.confirmDraft(draft.id, { person: true, via: "app" });
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "built:plan-first-fork");
  engine.on("Daily");
  assert.deepEqual(given("pd-daily", "plan-first-fork"), []);
  engine.skillSwitch("plan-first-fork", true, "built:plan-first-fork", { harness: "codex" });
  assert.deepEqual(given("pd-daily", "plan-first-fork"), ["codex"]);
  // Another pack's skill in a folder and under a name of the same words.
  const other = addPack("beta", { "plan-first-fork": "plan-first-fork" });
  engine.addToProfile("Daily", pack);
  engine.skillSwitch("plan-first-fork", false, other);
  engine.skillSwitch("plan-first", false, pack);
  assert.deepEqual([given("pd-daily", "plan-first-fork"), given("pd-daily", "plan-first")], [["codex"], []]);
});

// Intent: README.md says Packdeck leaves on a skill of that name it does not manage in a folder the Grok
// Build terminal reads. The profile's copy is Packdeck's own, so it goes, and the switch says what that terminal still has.
test("a library skill switched off leaves the Grok Build terminal with only the other skill of its name", (t) => {
  const { homes, engine, addPack, given } = setup(t);
  const own = path.join(homes.grok, "skills", "plan-first", "SKILL.md");
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, "---\nname: plan-first\ndescription: A plan of my own\n---\n\nThree lines at most.\n");
  engine.scan();
  const pack = addPack("alpha", { "plan-first": "plan-first", "code-review": "code-review" });
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack);
  engine.on("Daily");
  const { effects } = engine.skillSwitch("plan-first", false, pack);
  assert.deepEqual(given("pd-daily", "plan-first"), []);
  assert.ok(!fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8").includes('"plan-first"'), "its own list is by name, so it would take the other skill too");
  const still = (lines: string[]) => lines.filter((line) => line.startsWith(`${GROK} still has`));
  assert.deepEqual(still(effects), [`${GROK} still has a skill named plan-first: another skill with that name is in a folder ${GROK} reads, and ${GROK}'s switch is by name, so Packdeck left that one on`]);
  assert.deepEqual(still(engine.skillSwitch("code-review", false, pack).effects), [], "a switch names its own skill");
  // It has neither once its own settings switch the name off, whoever wrote the entry.
  const config = path.join(homes.grok, "config.toml"), settings = fs.readFileSync(config, "utf8");
  assert.match(settings, /^disabled = \["code-review"\]$/m);
  fs.writeFileSync(config, settings.replace('disabled = ["code-review"]', 'disabled = ["code-review", "plan-first"]'));
  assert.deepEqual(still(engine.skillSwitch("plan-first", false, pack).effects), []);
});

// Intent: a skill switched off stays out of the agents the switch names, as the person asked, and docs/plugin-parts.md says a
// yes taken back leaves every generated plugin, also while switches.json cannot be read and so says nothing of the skill.
test("a yes taken back while switches.json is damaged leaves each skill with the agents that had it", (t) => {
  const { scratch, homes, engine, addPack, given } = setup(t);
  for (const [folder, file, text] of [
    ["hooks", "hooks.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/check.sh" }] }] } })],
    ["hooks", "check.sh", "#!/bin/sh\nexit 0\n"],
    [".claude-plugin", "plugin.json", JSON.stringify({ name: "alpha", version: "1.0.0" })],
  ]) {
    fs.mkdirSync(path.join(scratch, "alpha", folder), { recursive: true });
    fs.writeFileSync(path.join(scratch, "alpha", folder, file), text, { mode: 0o755 });
  }
  const pack = addPack("alpha", { "skills/plan-first": "plan-first", "skills/code-review": "code-review", "skills/changelog": "changelog" });
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack);
  engine.on("Daily");
  engine.skillSwitch("plan-first", false, pack, { harness: "claude" });
  engine.skillSwitch("changelog", false, pack);
  const at = (...names: string[]) => path.join(homes.packdeck, ...names);
  const plugin = at("generated", "marketplace", "plugins", "pd-daily"), saved = fs.readFileSync(at("switches.json"), "utf8");
  const holds = () => ({ hook: fs.existsSync(path.join(plugin, "hooks", "hooks.json")), skills: ["plan-first", "code-review", "changelog"].map((name) => given("pd-daily", name)) });
  const asSwitched = [["codex", "antigravity", "grok"], [...AGENTS], []];
  // The plugin is left as it is, and named, only where nothing but switches.json says which agents have a skill.
  for (const record of [true, false]) {
    const hook = engine.parts().find((part) => part.kind === "hook") as { id: string; hash: string };
    engine.allowPart(hook.id, hook.hash);
    assert.deepEqual(holds(), { hook: true, skills: asSwitched });
    if (!record) fs.rmSync(at("generated", "published", "pd-daily.json"));
    fs.writeFileSync(at("switches.json"), "{}\n");
    const { effects } = engine.denyPart(hook.id);
    assert.deepEqual(holds(), { hook: !record, skills: asSwitched }, effects.join("\n"));
    assert.equal(effects.some((line) => line.startsWith(`Packdeck left ${plugin} as it is: `)), !record, effects.join("\n"));
    assert.equal(engine.parts().some((part) => part.id.includes("cannot work out")), !record);
    fs.writeFileSync(at("switches.json"), saved);
  }
});

// Intent: when a profile holds two distinct copies with the same skillLinkName (such as a library pack beside a whole
// installed pack that later gains a skill of that name), withdrawing a yes while switches.json is damaged must neither
// crash with EEXIST nor restore the switched-off copy; identical copies that cannot be told apart by published digest are
// left alone and named instead.
test("a yes taken back while switches.json is damaged resolves duplicate skill names by published digest and leaves ambiguous copies alone", (t) => {
  const { scratch, homes, engine, given } = setup(t);
  const write = (file: string, text: string, mode?: number) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, mode ? { mode } : undefined); };
  const handbookSrc = path.join(scratch, "handbook");
  write(path.join(handbookSrc, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "handbook", version: "1.0.0" }));
  write(path.join(handbookSrc, "hooks", "check.sh"), "#!/bin/sh\nexit 0\n", 0o755);
  write(path.join(handbookSrc, "hooks", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/check.sh" }] }] } }));
  write(path.join(handbookSrc, "skills", "changelog", "SKILL.md"), "---\nname: changelog\ndescription: Library changelog rules\n---\n\nFollow library rules.\n");
  const handbook = engine.add(handbookSrc).id;

  const twinSrc = path.join(scratch, "twin");
  const sameBody = "---\nname: notes\ndescription: Shared notes rules\n---\n\nKeep notes short.\n";
  write(path.join(twinSrc, "skills", "notes", "SKILL.md"), sameBody);
  const twin = engine.add(twinSrc).id;

  // An installed pack is already in both profiles before skills sharing those names appear in its folder.
  write(path.join(homes.codex, "skills", "starter", "SKILL.md"), "---\nname: starter\ndescription: Starter skill\n---\n\nStart cleanly.\n");
  engine.scan();

  engine.createProfile("Daily");
  engine.addToProfile("Daily", handbook);
  engine.addToProfile("Daily", "installed:codex");
  engine.createProfile("Twin");
  engine.addToProfile("Twin", handbook);
  engine.addToProfile("Twin", twin);
  engine.addToProfile("Twin", "installed:codex");

  write(path.join(homes.codex, "skills", "alt-changelog", "SKILL.md"), "---\nname: changelog\ndescription: Installed changelog rules\n---\n\nFollow installed rules.\n");
  write(path.join(homes.codex, "skills", "alt-notes", "SKILL.md"), sameBody);
  engine.scan();

  // Off for Claude, Antigravity and Grok leaves handbook's changelog only in Codex and installed:codex's copy only in
  // Antigravity (different folder name); twin's notes stays off for Antigravity while installed:codex's identical copy stays on there.
  engine.skillSwitchMany([
    { packId: handbook, name: "changelog", harness: "claude", enabled: false },
    { packId: handbook, name: "changelog", harness: "antigravity", enabled: false },
    { packId: handbook, name: "changelog", harness: "grok", enabled: false },
    { packId: twin, name: "notes", enabled: false },
  ]);
  engine.on("Daily");
  engine.on("Twin");

  const hook = engine.parts().find((part) => part.kind === "hook") as { id: string; hash: string };
  engine.allowPart(hook.id, hook.hash);
  const at = (...names: string[]) => path.join(homes.packdeck, ...names);
  const dailyPlugin = at("generated", "marketplace", "plugins", "pd-daily");
  const twinPlugin = at("generated", "marketplace", "plugins", "pd-twin");
  assert.deepEqual(given("pd-daily", "changelog"), ["codex", "antigravity"]);
  assert.match(fs.readFileSync(path.join(dailyPlugin, "codex-skills", "changelog", "SKILL.md"), "utf8"), /Follow library rules/);
  assert.match(fs.readFileSync(path.join(dailyPlugin, "antigravity-skills", "changelog", "SKILL.md"), "utf8"), /Follow installed rules/);
  assert.equal(fs.existsSync(path.join(dailyPlugin, "hooks", "hooks.json")), true);
  assert.equal(fs.existsSync(path.join(twinPlugin, "hooks", "hooks.json")), true);

  fs.writeFileSync(at("switches.json"), "{}\n");
  const { effects } = engine.denyPart(hook.id);
  assert.equal(fs.existsSync(path.join(dailyPlugin, "hooks", "hooks.json")), false, effects.join("\n"));
  assert.deepEqual(given("pd-daily", "changelog"), ["codex", "antigravity"]);
  assert.match(fs.readFileSync(path.join(dailyPlugin, "codex-skills", "changelog", "SKILL.md"), "utf8"), /Follow library rules/);
  assert.match(fs.readFileSync(path.join(dailyPlugin, "antigravity-skills", "changelog", "SKILL.md"), "utf8"), /Follow installed rules/);
  assert.equal(fs.existsSync(path.join(twinPlugin, "hooks", "hooks.json")), true, "identical copies are ambiguous, so Twin is left as it is");
  assert.ok(effects.some((line) => line.startsWith(`Packdeck left ${twinPlugin} as it is: `)), effects.join("\n"));
  const unknown = engine.parts().filter((part) => part.kind === "unknown" && part.id.includes("cannot work out")).map((part) => part.id);
  assert.equal(unknown.some((id) => id.includes("for Twin,")), true, unknown.join("\n"));
  assert.equal(unknown.some((id) => id.includes("for Daily,")), false, unknown.join("\n"));
});

// Intent: while switches.json is damaged, withdrawing a yes must not mistake a translated command-skill or a non-written
// record entry for a switched-off library skill, and must keep dedupe omissions from the apply plan.
test("a yes taken back while switches.json is damaged ignores command-skills, non-written records and keeps dedupe omissions", (t) => {
  const { scratch, homes, engine, addPack, given } = setup(t);
  for (const [folder, file, text, mode] of [
    ["commands", "plan-first.md", "---\ndescription: Start a plan\n---\n\nAsk for the goal first.\n", undefined],
    ["hooks", "check.sh", "#!/bin/sh\nexit 0\n", 0o755],
    ["hooks", "hooks.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/hooks/check.sh" }] }] } }), undefined],
    [".claude-plugin", "plugin.json", JSON.stringify({ name: "alpha", version: "1.0.0" }), undefined],
  ] as const) {
    fs.mkdirSync(path.join(scratch, "alpha", folder), { recursive: true });
    fs.writeFileSync(path.join(scratch, "alpha", folder, file), text, mode ? { mode } : undefined);
  }
  const pack = addPack("alpha", { "skills/plan-first": "plan-first", "skills/code-review": "code-review", "skills/changelog": "changelog" });
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack);
  engine.on("Daily");
  engine.skillSwitch("changelog", false, pack);

  const at = (...names: string[]) => path.join(homes.packdeck, ...names);
  const plugin = at("generated", "marketplace", "plugins", "pd-daily");
  const recordFile = at("generated", "published", "pd-daily.json");
  const claudeOwn = path.join(homes.claude, "skills", "code-review", "SKILL.md");
  const reviewBytes = fs.readFileSync(path.join(scratch, "alpha", "skills", "code-review", "SKILL.md"));

  for (const [harness, dropCommandRecord] of [["codex", false], ["antigravity", false], ["codex", true]] as const) {
    engine.skillSwitch("plan-first", false, pack, { harness });
    const hook = engine.parts().find((part) => part.kind === "hook") as { id: string; hash: string };
    engine.allowPart(hook.id, hook.hash);
    assert.match(fs.readFileSync(path.join(plugin, `${harness}-skills`, "plan-first", "SKILL.md"), "utf8"), /Ask for the goal first/);

    if (dropCommandRecord) fs.rmSync(path.join(plugin, ".packdeck-commands.json"));
    const published = JSON.parse(fs.readFileSync(recordFile, "utf8")) as { folder: unknown; files: [string, unknown[]][]; dirs: unknown };
    published.files.push(["codex-skills/changelog/SKILL.md", [null, "maybe"]]);
    fs.writeFileSync(recordFile, JSON.stringify(published) + "\n");
    fs.mkdirSync(path.dirname(claudeOwn), { recursive: true });
    fs.writeFileSync(claudeOwn, reviewBytes);

    const saved = fs.readFileSync(at("switches.json"), "utf8");
    fs.writeFileSync(at("switches.json"), "{}\n");
    engine.denyPart(hook.id);
    const label = `${harness} (drop=${dropCommandRecord})`;
    assert.equal(fs.existsSync(path.join(plugin, "hooks", "hooks.json")), false, label);
    assert.equal(fs.existsSync(path.join(plugin, "skills", "plan-first", "SKILL.md")), false, `${label}: library skill stays off`);
    assert.match(fs.readFileSync(path.join(plugin, `${harness}-skills`, "plan-first", "SKILL.md"), "utf8"), /Ask for the goal first/, `${label}: command-skill kept`);
    for (const keptAgent of AGENTS.filter((agent) => agent !== harness)) {
      const folder = keptAgent === "grok" ? path.join(homes.grok, "plugins", "pd-daily", "skills") : path.join(plugin, `${keptAgent}-skills`);
      if (keptAgent !== "grok") assert.match(fs.readFileSync(path.join(folder, "plan-first", "SKILL.md"), "utf8"), /Follow what alpha agreed on/, `${label}: ${keptAgent} keeps library skill`);
    }
    assert.deepEqual(given("pd-daily", "changelog"), [], `${label}: non-Wrote record entries stay absent`);
    assert.deepEqual(given("pd-daily", "code-review"), ["codex", "antigravity", "grok"], `${label}: plan.omitSkills dedupe omission kept`);

    fs.writeFileSync(at("switches.json"), saved);
    const { skillsLoaded } = createPanelRequests(engine)["packdeck.snapshot"]();
    assert.deepEqual(AGENTS.filter((agent) => skillsLoaded[agent]?.includes("plan-first")), AGENTS.filter((agent) => agent !== harness), `${label}: snapshot agrees once switches are back`);

    fs.rmSync(path.dirname(claudeOwn), { recursive: true, force: true });
    engine.skillSwitch("plan-first", true, pack, { harness });
  }
});

// Intent: where an agent keeps the skill, the switch says which agent and why. README.md says Packdeck switches an installed
// plugin only as a whole, so a pack that is also installed in Claude Code or Codex as its own plugin still gives it there.
test("a library skill switched off is named for each agent whose own installed plugin still gives it", (t) => {
  const { scratch, homes, engine, addPack, given } = setup(t);
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const skill = (name: string) => `---\nname: ${name}\ndescription: Used for ${name}\n---\n\nFollow the team's handbook.\n`;
  const source = path.join(scratch, "handbook");
  const claude = path.join(homes.claude, "plugins", "cache", "acme", "handbook", "1.0.0");
  const codex = path.join(homes.codex, "plugins", "cache", "acme", "handbook", "1.0.0");
  for (const root of [source, claude, codex]) write(path.join(root, "skills", "plan-first", "SKILL.md"), skill("plan-first"));
  // Only Claude Code's version of the plugin has the second skill.
  for (const root of [source, claude]) write(path.join(root, "skills", "code-review", "SKILL.md"), skill("code-review"));
  for (const root of [source, claude, codex]) for (const folder of [".claude-plugin", ".codex-plugin"]) write(path.join(root, folder, "plugin.json"), JSON.stringify({ name: "handbook", version: "1.0.0", skills: "./skills/" }));
  write(path.join(homes.claude, "settings.json"), JSON.stringify({ enabledPlugins: { "handbook@acme": true } }));
  write(path.join(homes.claude, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "handbook@acme": [{ scope: "user", installPath: claude, version: "1.0.0" }] } }));
  write(path.join(homes.codex, "config.toml"), '[plugins."handbook@acme"]\nenabled = true\n');
  const pack = engine.add(source).id;
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack);
  engine.on("Daily");
  const still = (effects: string[]) => effects.filter((line) => line.includes("still has"));
  const why = "from its own plugin handbook@acme: Packdeck switches an installed plugin only as a whole";

  // A switch names only the agents it reaches, and one of another skill of that name says nothing of this one.
  for (const [harness, agent] of [["codex", "Codex"], ["claude", "Claude Code"]] as const) {
    assert.deepEqual(still(engine.skillSwitch("plan-first", false, pack, { harness }).effects), [`${agent} still has plan-first ${why}`]);
  }
  assert.deepEqual(still(engine.skillSwitch("plan-first", false, addPack("beta", { "plan-first": "plan-first" }), { harness: "codex" }).effects), []);
  write(path.join(homes.codex, "skills", "plan-first", "SKILL.md"), skill("plan-first"));
  engine.scan();
  assert.deepEqual(still(engine.skillSwitch("plan-first", false, "installed:codex").effects), []);
  assert.deepEqual(still(engine.skillSwitch("plan-first", false, pack).effects), [`Claude Code still has plan-first ${why}`, `Codex still has plan-first ${why}`]);
  assert.deepEqual(given("pd-daily", "plan-first"), [], "the profile's own plugin leaves it out for every agent");
  assert.deepEqual(still(engine.skillSwitch("code-review", false, pack).effects), [`Claude Code still has code-review ${why}`], "a switch names its own skill, and only agents whose plugin has it");
  assert.deepEqual(engine.skillsKeptByPlugins().map(({ harness, name }) => `${name} in ${harness}`).sort(), ["code-review in claude", "plan-first in claude", "plan-first in codex"]);
  // Turned off, the profile switches the installed plugin off, so no agent keeps the skill.
  assert.deepEqual(still(engine.off("Daily").effects), []);
  assert.deepEqual(engine.skillsKeptByPlugins(), []);
});
