// Intent: a finding while switches were made to go on beside a closed agent folder: a plugin written again meanwhile gave
// an agent a second copy of a skill it has itself, until the next switch. README.md: "If a harness already loads an
// identical skill, hook or agent from a folder it reads, Packdeck leaves that item out of the harness's generated profile
// plugin."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { loadProfiles } from "../src/store.ts";
import { agentFolders, closed, passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";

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
function prepared(t: TestContext, skills: string[], own: (world: ReturnType<typeof agentFolders>) => void, options?: Parameters<typeof agentFolders>[1]) {
  const world = agentFolders(t, options);
  const { home, engine, skill } = world;
  for (const name of [...skills, "sprint-notes"]) skill(`team/skills/${name}`, `Does ${name}`);
  own(world);
  const { id } = engine.add(path.join(home, "team"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", id);
  engine.on("Daily");
  return { ...world, id, rewrite: (enabled: boolean) => engine.skillSwitch("sprint-notes", enabled, id) };
}

// Bounded check of one rule on the real engine: whichever agent folders are closed, a plugin written again gives an agent a
// skill exactly when the agent loads no copy of its own, as its folders were when a switch could last open them. The bound:
// - closed: every set of the six folders, one after another with no switch while all are open, and two switches in each; when
//   Grok Build does not read the folders of Claude Code and Cursor, every set of at most two; then only the folder of skills
//   in one of the six, and in all six;
// - copies: none, in each folder, in each two folders, and in ~/.agents with a link to it in each other folder or the other
//   way round;
// - switched off in its own settings: by nobody; where one folder has a copy, by one agent that reads it; and where another
//   has a link to it, by Codex, whose setting then names the path the link leads to.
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
      ...folders.filter((folder) => folder !== ".agents").flatMap((folder) => [[".agents", folder], [folder, ".agents"]].map((some) => ({ some, linked: true }))),
    ];
    const cases = placements.flatMap(({ some, linked }) => [undefined, ...agents.filter((agent) => linked ? agent === "codex" : some.length === 1 && canSwitchOff(agent).includes(some[0]))].map((off) => ({
      name: [...some.map((folder) => folder.slice(1)), ...(linked ? ["linked"] : []), ...(off ? ["off", off] : [])].join("-") || "nowhere",
      some, linked, off,
    })));
    const { home, engine, rewrite } = prepared(t, cases.map(({ name }) => name), ({ home, write, skill }) => {
      for (const { name, some, linked } of cases) for (const [index, folder] of some.entries()) {
        const at = path.join(home, skillsIn(folder), name);
        fs.mkdirSync(path.dirname(at), { recursive: true });
        if (linked && index === 1) fs.symlinkSync(path.join(home, skillsIn(some[0]), name), at);
        else skill(`${skillsIn(folder)}/${name}`, `Does ${name}`);
      }
      const off = (agent: Agent) => cases.filter((item) => item.off === agent);
      write(".claude/settings.json", JSON.stringify({ skillOverrides: Object.fromEntries(off("claude").map(({ name }) => [name, "off"])) }));
      write(".codex/config.toml", off("codex")
        .map(({ name, some }) => `[[skills.config]]\npath = ${JSON.stringify(path.join(home, skillsIn(some[0]), name, "SKILL.md"))}\nenabled = false\n`).join("\n"));
      write(".gemini/config/skills.json", JSON.stringify({ exclude: off("antigravity").map(({ name }) => name) }));
      write(".grok/config.toml", `[skills]\ndisabled = ${JSON.stringify(off("grok").map(({ name }) => name))}\n${["claude", "cursor"].map((folder) => `\n[compat.${folder}]\nskills = ${compat}\n`).join("")}`);
    });
    const expected = cases.flatMap(({ name, some, off }) => agents.map((agent) => {
      const own = agent !== off && reads[agent].some((folder) => some.includes(folder));
      return `${name}: ${agent} ${own ? 0 : 1}`;
    }));
    const gives = () => cases.flatMap(({ name }) => agents.map((agent) => `${name}: ${agent} ${given(home, agent, name)}`));
    assert.deepEqual(gives(), expected, "with every folder open");
    const inner = folders.map(skillsIn);
    for (const shut of [...subsets(folders).filter((some) => some.length > 0 && some.length <= most), ...inner.map((folder) => [folder]), inner]) {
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

const subagentsOf = (home: string) => JSON.parse(fs.readFileSync(path.join(home, ".packdeck/generated/marketplace/plugins/pd-daily/.claude-plugin/plugin.json"), "utf8")).agents;

// The pack holds the subagent Claude Code has in its own folder, and one more.
function withSubagents(t: TestContext, skills: string[] = []) {
  const world = prepared(t, skills, ({ home, write }) => {
    for (const name of skills) write(`team/skills/${name}/SKILL.md`, fs.readFileSync(path.join(home, ".claude/skills", name, "SKILL.md"), "utf8"));
    const reviewer = fs.readFileSync(path.join(home, ".claude/agents/reviewer.md"), "utf8");
    write("team/agents/reviewer.md", reviewer);
    write("team/agents/release-manager.md", reviewer.replace("name: reviewer", "name: release-manager"));
    write("team/.claude-plugin/plugin.json", JSON.stringify({ name: "team", version: "1.0.0", description: "The team's subagents" }));
  });
  const { id } = world.snapshot().subagents.find(({ name, packId }) => name === "reviewer" && packId === "installed:claude")!;
  return { ...world, switchReviewer: (enabled: boolean, agent: "claude" | "grok") => world.engine.toggleAgent(id, enabled, agent) };
}

test("a subagent Claude Code has itself is not given to it again by a plugin written while its folder, or its folder of subagents, is closed", { skip }, (t) => {
  const { home, rewrite } = withSubagents(t);
  assert.deepEqual(subagentsOf(home), ["./agents/release-manager.md"]);
  for (const [folder, on] of [[".claude", false], [".claude/agents", true]] as const) {
    closed([path.join(home, folder)], () => rewrite(on));
    assert.equal(given(home, "claude", "sprint-notes"), on ? 1 : 0, "the plugin was written again");
    assert.deepEqual(subagentsOf(home), ["./agents/release-manager.md"], `with ${folder} closed`);
  }
});

// Its own settings had the skill off, a switch turned it on, and Restore puts the settings back.
for (const refused of [false, true]) {
  test(`a skill of an agent's own that ${refused ? "a refused Restore left" : "Restore"} switched off again still comes with a profile written while the agent's folder is closed`, { skip }, (t) => {
    let onWrite = (_file: string) => {};
    const { home, engine } = prepared(t, ["code-review"], ({ home, write }) => {
      write("team/skills/code-review/SKILL.md", fs.readFileSync(path.join(home, ".claude/skills/code-review/SKILL.md"), "utf8"));
      write(".claude/settings.json", JSON.stringify({ skillOverrides: { "code-review": "off" } }));
    }, { beforeWrite: (file) => onWrite(file) });
    const settings = path.join(home, ".claude/settings.json");
    engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: true });
    assert.equal(given(home, "claude", "code-review"), 0, "Claude Code loads its own");
    if (refused) {
      // The drive with Claude Code's folder drops out, and the next agent's settings cannot be written.
      let written = false;
      let reopen: (() => void) | undefined;
      onWrite = (file) => {
        if (written && file !== settings) {
          reopen ??= denyRead(path.join(home, ".claude"));
          throw new Error("ENOSPC: no space left on device");
        }
        written ||= file === settings;
      };
      try {
        assert.throws(() => engine.restore(), /could not be fully rolled back/);
      } finally {
        onWrite = () => {};
        reopen?.();
      }
    } else engine.restore();
    assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).skillOverrides["code-review"], "off");
    closed([path.join(home, ".claude")], () => engine.on("Daily"));
    assert.equal(given(home, "claude", "code-review"), 1);
  });
}

// A switch that writes no profile again left Packdeck's record of the agents' own copies out of date, so a plugin written
// with the folder closed gave the agent no copy. README.md: "If you switch off your own copy of a skill that such a profile
// holds, Claude Code and Codex get the profile's copy instead."
for (const linked of [false, true]) {
  test(`a skill Ask switched off in Codex while every profile is off comes with a profile switched on while Codex's folder is closed${linked ? ", though ~/.agents has a link to it" : ""}`, { skip }, async (t) => {
    const { home, homes, engine } = prepared(t, ["deploy-checks"], ({ home, write }) => {
      write("team/skills/deploy-checks/SKILL.md", fs.readFileSync(path.join(home, ".codex/skills/deploy-checks/SKILL.md"), "utf8"));
      if (linked) fs.symlinkSync(path.join(home, ".codex/skills/deploy-checks"), path.join(home, ".agents/skills/deploy-checks"));
    });
    assert.equal(given(home, "codex", "deploy-checks"), 0, "Codex loads its own");
    engine.off("Daily");
    const ask = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false, accountsHome: path.join(home, "accounts") });
    const question = { conversation: null, text: "Which of my skills can go?", library: true };
    const request = await ask.converseRequest(question);
    const skill = request.targets.find((target) => target.name === "deploy-checks")!.id;
    const answer = await ask.converseReply({ ...question, sha256: request.sha256, reply: { answer: "You can switch this one off.", suggestions: [{ action: "switch-off", skill }] } });
    await ask.converseSuggestion({ conversation: answer.id, message: 1, suggestion: skill, decision: "switch-off" });
    assert.match(fs.readFileSync(path.join(home, ".codex/config.toml"), "utf8"), /deploy-checks[\s\S]*enabled = false/);
    closed([path.join(home, ".codex")], () => engine.on("Daily"));
    assert.equal(given(home, "codex", "deploy-checks"), 1);
  });
}

test("a subagent switched off while no profile was saved comes with a profile switched on while Claude Code's folder is closed", { skip }, (t) => {
  const { home, engine, id, switchReviewer } = withSubagents(t);
  engine.off("Daily");
  engine.deleteProfile("Daily");
  switchReviewer(false, "claude");
  engine.createProfile("Daily");
  engine.addToProfile("Daily", id);
  closed([path.join(home, ".claude")], () => engine.on("Daily"));
  assert.equal(fs.existsSync(path.join(home, ".packdeck/generated/marketplace/plugins/pd-daily/agents/reviewer.md")), true);
  // Without a list of its own, the plugin gives Claude Code every subagent it holds.
  assert.equal(subagentsOf(home), undefined);
});

// Packdeck writes no profile again when a subagent is switched for Grok Build alone, so its own settings say what it loads.
test("a subagent switched on again for Grok Build is not given to it twice by a plugin written while Claude Code's folder is closed", { skip }, (t) => {
  const { home, engine, rewrite, switchReviewer } = withSubagents(t);
  const givenToGrok = () => fs.existsSync(path.join(home, ".grok/plugins/pd-daily/agents/reviewer.md"));
  assert.equal(givenToGrok(), false, "Grok Build reads Claude Code's");
  switchReviewer(false, "grok");
  engine.on("Daily");
  assert.equal(givenToGrok(), true);
  switchReviewer(true, "grok");
  closed([path.join(home, ".claude")], () => rewrite(false));
  assert.equal(givenToGrok(), false);
});

test("a skill still switched off in settings a refused switch could not put back comes with the profile", { skip }, (t) => {
  let onWrite = (_file: string) => {};
  const { home, engine } = prepared(t, ["house-style"], ({ home, write }) => {
    write("team/skills/house-style/SKILL.md", fs.readFileSync(path.join(home, ".agents/skills/house-style/SKILL.md"), "utf8"));
  }, { beforeWrite: (file) => onWrite(file) });
  assert.equal(given(home, "codex", "house-style"), 0, "Codex loads its own");
  const settings = path.join(home, ".codex/config.toml");
  let written = false;
  let reopen: (() => void) | undefined;
  onWrite = (file) => {
    if (written && file !== settings) reopen ??= denyRead(path.join(home, ".codex"));
    written ||= file === settings;
  };
  try {
    assert.throws(() => engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "house-style", enabled: false, harness: "codex" }), /could not be fully rolled back/);
  } finally {
    onWrite = () => {};
    reopen?.();
  }
  assert.match(fs.readFileSync(settings, "utf8"), /house-style[\s\S]*enabled = false/);
  assert.equal(given(home, "codex", "house-style"), 1);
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

// README.md goes by the last switch only for a folder that cannot be opened, and VISION.md has a file that cannot be read
// named: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so."
test("a skill and a subagent whose own file cannot be read, in folders that are open, come with the profile, and the switch names both files", { skip: readsEverything }, (t) => {
  const { home, rewrite } = withSubagents(t, ["code-review"]);
  const files = [".claude/skills/code-review/SKILL.md", ".claude/agents/reviewer.md"].map((file) => path.join(home, file));
  assert.equal(given(home, "claude", "code-review"), 0, "Claude Code loads its own");
  assert.deepEqual(subagentsOf(home), ["./agents/release-manager.md"]);
  closed(files, () => {
    const said = rewrite(false).effects;
    for (const file of files) assert.ok(said.some((line) => line.includes(`${file} could not be read`)), file);
  });
  assert.equal(given(home, "claude", "code-review"), 1);
  assert.equal(subagentsOf(home), undefined);
});
