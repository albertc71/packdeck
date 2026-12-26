// Intent: a finding while switches were made to go on beside a closed agent folder: a plugin written again meanwhile gave
// an agent a second copy of a skill it has itself, until the next switch. README.md: "If a harness already loads an
// identical skill, hook or agent from a folder it reads, Packdeck leaves that item out of the harness's generated profile
// plugin."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { loadProfiles } from "../src/store.ts";
import { agentFolders, closed, passesThrough } from "./agent-folders.ts";
import { readsEverything } from "./deny-read.ts";

const skip = readsEverything || passesThrough;

const agents = ["claude", "codex", "antigravity", "grok"] as const;
type Agent = typeof agents[number];
const folders = [".claude", ".agents", ".codex", ".gemini", ".grok", ".cursor"];
const skillsIn = (folder: string) => folder === ".gemini" ? ".gemini/config/skills" : `${folder}/skills`;

// How many copies of a skill an agent gets from the profile's plugin: from the folder all agents share and from its own.
const given = (home: string, agent: Agent, skill: string) => ["skills", `${agent}-skills`]
  .filter((folder) => fs.existsSync(path.join(home, ".packdeck/generated/marketplace/plugins/pd-daily", folder, skill, "SKILL.md"))).length;

function subsets<T>(items: T[]): T[][] {
  return items.reduce<T[][]>((all, item) => [...all, ...all.map((some) => [...some, item])], [[]]);
}

// A profile that is on, with every skill of a pack and one more, whose switch has the plugin written again.
function prepared(t: TestContext, skills: string[], own: (world: ReturnType<typeof agentFolders>) => void) {
  const world = agentFolders(t);
  const { home, engine, skill } = world;
  for (const name of [...skills, "sprint-notes"]) skill(`team/skills/${name}`, `Does ${name}`);
  own(world);
  const { id } = engine.add(path.join(home, "team"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", id);
  engine.on("Daily");
  return { ...world, rewrite: (enabled: boolean) => engine.skillSwitch("sprint-notes", enabled, id) };
}

// Bounded check of one rule on the real engine: whichever agent folders are closed, a plugin written again gives an agent a
// skill exactly when the agent loads no copy of its own, as its folders were when a switch could last open them. The bound:
// - closed: every set of the six folders, one after another with no switch while all are open, and two switches in each; when
//   Grok Build does not read the folders of Claude Code and Cursor, every set of at most two;
// - copies: none, in each folder, in each two folders, and in ~/.agents with a link to it in each other folder;
// - switched off in its own settings: by nobody, or, where one folder has a copy, by one agent that reads it.
for (const { compat, most } of [{ compat: true, most: folders.length }, { compat: false, most: 2 }]) {
  test(`a plugin written while agent folders are closed gives each agent only the skills it has no copy of, with Grok Build ${compat ? "reading" : "not reading"} the folders of Claude Code and Cursor`, { skip }, (t) => {
    const reads: Record<Agent, string[]> = {
      claude: [".claude"],
      codex: [".agents", ".codex"],
      antigravity: [".agents", ".gemini"],
      grok: [".grok", ".agents", ...(compat ? [".claude", ".cursor"] : [])],
    };
    // Antigravity's list of skills to leave out reaches only its own folder, not the shared ~/.agents.
    const canSwitchOff = (agent: Agent) => agent === "antigravity" ? [".gemini"] : reads[agent];
    const placements = [
      ...subsets(folders).filter((some) => some.length <= 2).map((some) => ({ some, linked: false })),
      ...folders.filter((folder) => folder !== ".agents").map((folder) => ({ some: [".agents", folder], linked: true })),
    ];
    const cases = placements.flatMap(({ some, linked }) => [undefined, ...agents.filter((agent) => some.length === 1 && canSwitchOff(agent).includes(some[0]))].map((off) => ({
      name: [...some.map((folder) => folder.slice(1)), ...(linked ? ["linked"] : []), ...(off ? ["off", off] : [])].join("-") || "nowhere",
      some, linked, off,
    })));
    const { home, engine, rewrite } = prepared(t, cases.map(({ name }) => name), ({ home, write, skill }) => {
      for (const { name, some, linked } of cases) for (const folder of some) {
        const at = path.join(home, skillsIn(folder), name);
        fs.mkdirSync(path.dirname(at), { recursive: true });
        if (linked && folder !== ".agents") fs.symlinkSync(path.join(home, ".agents/skills", name), at);
        else skill(`${skillsIn(folder)}/${name}`, `Does ${name}`);
      }
      const off = (agent: Agent) => cases.filter((item) => item.off === agent);
      write(".claude/settings.json", JSON.stringify({ skillOverrides: Object.fromEntries(off("claude").map(({ name }) => [name, "off"])) }));
      write(".codex/config.toml", off("codex").flatMap(({ name, some }) => some.filter((folder) => reads.codex.includes(folder))
        .map((folder) => `[[skills.config]]\npath = ${JSON.stringify(path.join(home, skillsIn(folder), name, "SKILL.md"))}\nenabled = false\n`)).join("\n"));
      write(".gemini/config/skills.json", JSON.stringify({ exclude: off("antigravity").map(({ name }) => name) }));
      write(".grok/config.toml", `[skills]\ndisabled = ${JSON.stringify(off("grok").map(({ name }) => name))}\n${["claude", "cursor"].map((folder) => `\n[compat.${folder}]\nskills = ${compat}\n`).join("")}`);
    });
    const expected = cases.flatMap(({ name, some, off }) => agents.map((agent) => {
      const own = agent !== off && reads[agent].some((folder) => some.includes(folder));
      return `${name}: ${agent} ${own ? 0 : 1}`;
    }));
    const gives = () => cases.flatMap(({ name }) => agents.map((agent) => `${name}: ${agent} ${given(home, agent, name)}`));
    assert.deepEqual(gives(), expected, "with every folder open");
    for (const shut of subsets(folders).filter((some) => some.length > 0 && some.length <= most)) {
      for (const on of [false, true]) {
        closed(shut.map((folder) => path.join(home, folder)), () => rewrite(on));
        assert.deepEqual(agents.map((agent) => given(home, agent, "sprint-notes")), agents.map(() => on ? 1 : 0), "the plugin was written again");
        assert.deepEqual(gives(), expected, `with ${shut.join(", ")} closed`);
      }
    }
    engine.on("Daily");
    assert.deepEqual(gives(), expected, "after the folders opened again");
  });
}

test("a subagent Claude Code has itself is not given to it again by a plugin written while its folder is closed", { skip }, (t) => {
  const { home, rewrite } = prepared(t, [], ({ home, write }) => {
    const reviewer = fs.readFileSync(path.join(home, ".claude/agents/reviewer.md"), "utf8");
    write("team/agents/reviewer.md", reviewer);
    write("team/agents/release-manager.md", reviewer.replace("name: reviewer", "name: release-manager"));
    write("team/.claude-plugin/plugin.json", JSON.stringify({ name: "team", version: "1.0.0", description: "The team's subagents" }));
  });
  const subagents = () => JSON.parse(fs.readFileSync(path.join(home, ".packdeck/generated/marketplace/plugins/pd-daily/.claude-plugin/plugin.json"), "utf8")).agents;
  assert.deepEqual(subagents(), ["./agents/release-manager.md"]);
  closed([path.join(home, ".claude")], () => rewrite(false));
  assert.equal(given(home, "claude", "sprint-notes"), 0, "the plugin was written again");
  assert.deepEqual(subagents(), ["./agents/release-manager.md"]);
});

// Its own settings had the skill off, a switch turned it on, and Restore put the settings back.
test("a skill of an agent's own that Restore switched off again still comes with a profile written while the agent's folder is closed", { skip }, (t) => {
  const { home, engine } = prepared(t, ["code-review"], ({ home, write }) => {
    write("team/skills/code-review/SKILL.md", fs.readFileSync(path.join(home, ".claude/skills/code-review/SKILL.md"), "utf8"));
    write(".claude/settings.json", JSON.stringify({ skillOverrides: { "code-review": "off" } }));
  });
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: true });
  assert.equal(given(home, "claude", "code-review"), 0, "Claude Code loads its own");
  engine.restore();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, ".claude/settings.json"), "utf8")), { skillOverrides: { "code-review": "off" } });
  closed([path.join(home, ".claude")], () => engine.on("Daily"));
  assert.equal(given(home, "claude", "code-review"), 1);
});

// docs/plugins.md: Undo refuses when "a file it would put back was changed after Packdeck last wrote it". The set wrote no
// file in the skill's folder.
test("a set can still be undone after a skill was installed and a later switch found it", { skip }, (t) => {
  const { home, engine, skill } = prepared(t, [], () => {});
  engine.plugins.apply({ title: "Daily off", operations: [{ op: "switch", id: "profile:Daily", enabled: false }] });
  skill(".claude/skills/standup", "Prepares the daily standup");
  engine.off("Daily");
  engine.plugins.undo();
  assert.equal(loadProfiles(path.join(home, ".packdeck")).find(({ name }) => name === "Daily")!.on, true);
});
