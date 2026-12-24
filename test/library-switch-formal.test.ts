// Intent: a library skill switched off leaves every agent the switch names, also while a profile that is on holds it, as the
// person asked. How far a switch reaches is README.md's: Claude Code and Grok Build go by skill name, Codex by each copy's
// SKILL.md and Antigravity by folder name.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

const AGENTS = ["claude", "codex", "antigravity", "grok"] as const;
type Agent = (typeof AGENTS)[number];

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
// and two that share only a folder's name, go through every pair of states a person can leave them in: off for no agent, for
// one, for all but one, or for all.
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
    // Each state is reached the way a person reaches it, and left by switching the skill on for every agent.
    const ways: ((at: number) => void)[] = [
      () => {},
      (at) => flip(at, false),
      ...AGENTS.map((agent) => (at: number) => flip(at, false, agent)),
      ...AGENTS.map((agent) => (at: number) => { flip(at, false); flip(at, true, agent); }),
    ];
    let states = 0;
    for (const first of ways) {
      first(0);
      for (const second of ways) {
        second(1);
        states += 1;
        flip(1, true);
      }
      flip(0, true);
    }
    assert.equal(states, 100);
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

// Intent: README.md says Packdeck leaves on a skill of that name it does not manage in a folder Grok Build reads. The
// profile's copy is Packdeck's own, so it goes, and the switch says what Grok Build still has.
test("a library skill switched off leaves Grok Build with only the other skill of its name", (t) => {
  const { homes, engine, addPack, given } = setup(t);
  const own = path.join(homes.grok, "skills", "plan-first", "SKILL.md");
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, "---\nname: plan-first\ndescription: A plan of my own\n---\n\nThree lines at most.\n");
  engine.scan();
  const pack = addPack("alpha", { "plan-first": "plan-first" });
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack);
  engine.on("Daily");
  const { effects } = engine.skillSwitch("plan-first", false, pack);
  assert.deepEqual(given("pd-daily", "plan-first"), []);
  assert.ok(!fs.readFileSync(path.join(homes.grok, "config.toml"), "utf8").includes('"plan-first"'), "Grok Build's own list is by name, so it would take the other skill too");
  assert.deepEqual(effects.filter((line) => line.startsWith("Grok Build still has")), ["Grok Build still has a skill named plan-first: another one is in a folder Grok Build reads, and Grok Build's switch is by name, so Packdeck left that one on"]);
});

// Intent: where an agent keeps the skill, the switch says which agent and why. README.md says Packdeck switches an installed
// plugin only as a whole, so a pack that is also installed in Claude Code or Codex as its own plugin still gives it there.
test("a library skill switched off is named for each agent whose own installed plugin still gives it", (t) => {
  const { scratch, homes, engine, given } = setup(t);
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

  assert.deepEqual(still(engine.skillSwitch("plan-first", false, pack).effects), [`Claude Code still has plan-first ${why}`, `Codex still has plan-first ${why}`]);
  assert.deepEqual(given("pd-daily", "plan-first"), [], "the profile's own plugin leaves it out for every agent");
  assert.deepEqual(still(engine.skillSwitch("code-review", false, pack).effects), [`Claude Code still has code-review ${why}`], "a switch names its own skill, and only agents whose plugin has it");
  assert.deepEqual(engine.skillsKeptByPlugins().map(({ harness, name }) => `${name} in ${harness}`).sort(), ["code-review in claude", "plan-first in claude", "plan-first in codex"]);
  // Turned off, the profile switches the installed plugin off, so no agent keeps the skill.
  assert.deepEqual(still(engine.off("Daily").effects), []);
  assert.deepEqual(engine.skillsKeptByPlugins(), []);
});
