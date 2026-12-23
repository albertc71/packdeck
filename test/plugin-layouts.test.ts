// Intent: Packdeck must not tell a person to remove a plugin manifest it wrote itself, whichever switch or Restore ran,
// and must still name a manifest that sends an agent anywhere Packdeck does not write, as docs/plugin-parts.md says. The
// report behind this: switching off the last skill of a profile, and Restore, named the profile's own manifests as stray,
// which teaches people to ignore the warning when it is real.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { installStandIns } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

installStandIns("node", "sh");

const toolkit = fileURLToPath(new URL("fixtures/toolkit", import.meta.url));
const MANIFESTS = [".claude-plugin/plugin.json", "plugin.json", ".codex-plugin/plugin.json"];
type Manifest = Record<string, unknown>;

// A computer with every agent that loads Packdeck's plugins, and the toolkit pack, which holds a skill, commands, a
// subagent, hooks and a tool server.
function setup(t: TestContext) {
  const root = scratchFolder(t, "packdeck-layouts-");
  const homes = defaultHomes(root);
  for (const home of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(home, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const plugins = path.join(homes.packdeck, "generated", "marketplace", "plugins");
  const cache = path.join(homes.codex, "plugins", "cache", "packdeck");
  // Each manifest packdeck parts says is not one Packdeck writes there.
  const strayManifests = () => {
    const row = engine.parts().find((part) => "id" in part && part.id === "a plugin manifest that points an agent elsewhere than Packdeck writes");
    return [...((row && "activeIn" in row && row.activeIn) || [])].sort();
  };
  return { homes, engine, plugins, cache, strayManifests };
}

const read = (file: string): Manifest => JSON.parse(fs.readFileSync(file, "utf8"));

// Bounded check of one rule on the real engine: from every combination of two installed skills, a subagent of the
// person's own and two profiles being on or off, every switch, All off and Restore names none of Packdeck's own manifests,
// in the plugins it wrote, in Grok Build's copy, or in the copy Codex kept of the first ones.
test("whichever skills, subagent and profiles are on, no switch, All off or Restore names a manifest Packdeck wrote", (t) => {
  const { homes, engine, plugins, cache, strayManifests } = setup(t);
  const skill = (root: string, name: string) => {
    const folder = path.join(homes.skillRoots.find((item) => item.id === root)!.path, name);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: Used for ${name}\n---\n\nRead the project's instructions first.\n`);
  };
  skill("claude", "code-review");
  skill("agents", "deploy-checks");
  // The same subagent as the pack's, so Packdeck leaves the pack's out for Claude Code while the person's own is on.
  const own = path.join(homes.claude, "agents", "code-reviewer.md");
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.copyFileSync(path.join(toolkit, "agents", "code-reviewer.md"), own);
  engine.scan();
  const subagent = engine.agents().find((item) => item.sourceFile === own)!.id;
  const pack = engine.add(toolkit);
  engine.createProfile("Reviews");
  engine.addToProfile("Reviews", "installed:claude", "code-review");
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  engine.addToProfile("Work", "installed:claude", "code-review");
  engine.addToProfile("Work", "installed:agents", "deploy-checks");

  type State = { codeReview: boolean; deployChecks: boolean; subagent: boolean; profiles: boolean };
  const parts: (keyof State)[] = ["codeReview", "deployChecks", "subagent", "profiles"];
  const setTo: Record<keyof State, (on: boolean) => string[]> = {
    codeReview: (enabled) => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled }).effects,
    deployChecks: (enabled) => engine.toggleInstalledSkill({ packId: "installed:agents", relativePath: "deploy-checks", enabled }).effects,
    subagent: (enabled) => engine.toggleAgent(subagent, enabled).effects,
    profiles: (enabled) => ["Reviews", "Work"].flatMap((name) => (enabled ? engine.on(name) : engine.off(name)).effects),
  };
  const actions = [...parts, "All off", "Restore"] as const;
  const next = (from: State, action: (typeof actions)[number]): State =>
    action === "All off" ? { ...from, codeReview: false, deployChecks: false }
    : action === "Restore" ? { codeReview: true, deployChecks: true, subagent: true, profiles: false }
    : { ...from, [action]: !from[action] };
  const layouts = new Map(MANIFESTS.map((manifest) => [manifest, new Set<string>()]));
  let now: State = { codeReview: true, deployChecks: true, subagent: true, profiles: true };
  for (const name of ["Reviews", "Work"]) engine.on(name);
  for (const slug of ["pd-reviews", "pd-work"]) fs.cpSync(path.join(plugins, slug), path.join(cache, slug, "v1"), { recursive: true });

  const act = (action: (typeof actions)[number]) => {
    const label = `${action} from ${JSON.stringify(now)}`;
    const said = action === "All off" ? engine.allPacksOff().effects : action === "Restore" ? engine.restore() : setTo[action](!now[action]);
    now = next(now, action);
    assert.deepEqual(said.filter((line) => line.includes("plugin manifest")), [], label);
    return label;
  };
  const left = new Set(Array.from({ length: 2 ** parts.length }, (_, bits) => Object.fromEntries(parts.map((part, index) => [part, Boolean(bits & (1 << index))])) as State)
    .flatMap((from) => actions.map((action) => JSON.stringify([from, action]))));
  const total = left.size;
  // Each case starts where the last one ended when it can, and otherwise at the nearest state with a case left.
  while (left.size > 0) {
    const open = actions.find((action) => left.has(JSON.stringify([now, action])));
    if (open === undefined) {
      const away = (from: State) => parts.filter((part) => from[part] !== now[part]);
      const nearest = [...left].map((item) => away(JSON.parse(item)[0])).sort((one, other) => one.length - other.length)[0];
      act(nearest[0]);
      continue;
    }
    left.delete(JSON.stringify([now, open]));
    const label = act(open);
    assert.deepEqual(strayManifests(), [], `packdeck parts after ${label}`);
    for (const manifest of MANIFESTS) layouts.get(manifest)!.add(JSON.stringify(read(path.join(plugins, "pd-work", manifest)).skills));
  }
  assert.equal(total, 96);
  // The cases reach every way Packdeck spreads this profile's skills, so none of them passes for want of a changed layout.
  assert.deepEqual([...layouts].map(([manifest, found]) => [manifest, found.size]), [[".claude-plugin/plugin.json", 2], ["plugin.json", 2], [".codex-plugin/plugin.json", 2]]);
});

// Bounded check of the other side of the rule on the real engine: a copy of a plugin with an agreed hook and tool server,
// with one route of one manifest changed at a time, is named exactly when that route is not one Packdeck writes there.
test("a copy's manifest is named for every route Packdeck does not write there, and for none it does", (t) => {
  const { homes, engine, plugins, cache, strayManifests } = setup(t);
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  for (const label of ["hook on PostToolUse matching Edit|Write", "tool server notes"]) {
    const part = engine.parts().find((item) => "label" in item && item.label === label) as { id: string; hash: string };
    engine.allowPart(part.id, part.hash);
  }
  engine.on("Work");
  assert.deepEqual(strayManifests(), []);

  const skills = "./skills/", claude = "./claude-skills/", codex = "./codex-skills/", antigravity = "./antigravity-skills/", commands = "./command-skills/", grok = "./grok-skills/";
  const reviewer = "./agents/code-reviewer.md";
  // Wrong in every manifest: another place, a folder missing or added, another order, another spelling, no route.
  const wrongSkills = ["./", "./extra-skills/", "../skills/", "./skills", claude, codex, antigravity, commands, grok, [], [skills], [claude, skills], [codex, skills], [commands, skills], [skills, skills], [skills, "./extra-skills/"], [skills, claude, "./extra-skills/"], [skills, codex, "../outside/"], [skills, commands, codex], [skills, commands, antigravity], [skills, commands, commands], { path: skills }, null, undefined];
  const wrongAgents = ["./agents/", reviewer, "./elsewhere/", ["./agents/"], ["./elsewhere/a.md"], ["../agents/a.md"], ["./agents/../a.md"], ["./agents//a.md"], ["agents/a.md"], ["./agents/a.sh"], [reviewer, "./elsewhere/a.md"], [["./agents/a.md"]], [null], {}];
  const wrongElsewhere = { hooks: ["./hooks/hooks.json", "./elsewhere/hooks.json", {}, []], mcpServers: ["./.mcp.json", "./elsewhere/servers.json", {}], commands: ["./commands/", "./elsewhere/", []] };
  const ownAgents = [[], [reviewer], ["./agents/a.md", "./agents/team/b.md"]];
  type Side = { skills: unknown[]; agents: unknown[] };
  const written: Record<string, Side> = {
    ".claude-plugin/plugin.json": { skills: [skills, [skills, claude]], agents: ownAgents },
    "plugin.json": { skills: [skills, [skills, antigravity], [skills, commands], [skills, antigravity, commands]], agents: ownAgents },
    ".codex-plugin/plugin.json": { skills: [skills, [skills, codex], [skills, commands], [skills, codex, commands]], agents: [] },
  };
  const others: Record<string, Side> = {
    ".claude-plugin/plugin.json": { skills: [[skills, codex], [skills, antigravity], [skills, commands], [skills, grok], [skills, claude, commands]], agents: [] },
    "plugin.json": { skills: [[skills, claude], [skills, codex], [skills, grok], [skills, antigravity, commands, claude]], agents: [] },
    ".codex-plugin/plugin.json": { skills: [[skills, claude], [skills, antigravity], [skills, grok], [skills, codex, commands, claude]], agents: ownAgents },
  };
  const edit = (file: string, route: string, value: unknown) => fs.writeFileSync(file, JSON.stringify({ ...read(file), [route]: value }));

  // One place at a time: the plugin Packdeck wrote, a copy Antigravity installed, and Grok Build's copy, whose own form of
  // two manifests is written nowhere else.
  const plugin = path.join(plugins, "pd-work");
  const installed = path.join(homes.gemini, "plugins", "pd-work");
  fs.cpSync(plugin, installed, { recursive: true });
  const grokCopy = path.join(homes.grok, "plugins", "pd-work");
  for (const [folder, manifest, route, value, named] of [
    [plugin, ".claude-plugin/plugin.json", "skills", [skills, claude], false],
    [plugin, ".claude-plugin/plugin.json", "skills", [skills, grok], true],
    [plugin, "plugin.json", "skills", [skills, antigravity], false],
    [plugin, "plugin.json", "hooks", "./hooks/hooks.json", true],
    [installed, "plugin.json", "skills", [skills, antigravity, commands], false],
    [installed, "plugin.json", "skills", [skills, "./extra-skills/"], true],
    [grokCopy, ".claude-plugin/plugin.json", "skills", [skills, grok], false],
    [grokCopy, ".claude-plugin/plugin.json", "skills", [skills, claude], true],
    [grokCopy, ".claude-plugin/plugin.json", "agents", [reviewer], true],
    [grokCopy, "plugin.json", "skills", [skills, grok], false],
    [grokCopy, "plugin.json", "skills", [skills, commands], false],
    [grokCopy, "plugin.json", "skills", [skills, grok, commands], true],
    [grokCopy, "plugin.json", "skills", [skills, antigravity], true],
    [grokCopy, "plugin.json", "skills", [skills, antigravity, commands], true],
    [grokCopy, ".codex-plugin/plugin.json", "skills", [skills, grok], true],
  ] as [string, string, string, unknown, boolean][]) {
    const file = path.join(folder, manifest);
    const before = fs.readFileSync(file);
    edit(file, route, value);
    assert.deepEqual(strayManifests(), named ? [file] : [], `${route} ${JSON.stringify(value)} in ${file}`);
    fs.writeFileSync(file, before);
  }

  // Every route in each manifest of a copy Codex keeps, one version of the plugin for each, audited together.
  const stray: string[] = [];
  let copies = 0;
  for (const manifest of MANIFESTS) {
    const copyWith = (sides: Record<string, unknown[]>, named: boolean) => {
      for (const [route, values] of Object.entries(sides)) {
        for (const value of values) {
          const copy = path.join(cache, "pd-work", `v${(copies += 1)}`);
          fs.cpSync(plugin, copy, { recursive: true });
          edit(path.join(copy, manifest), route, value);
          if (named) stray.push(path.join(copy, manifest));
        }
      }
    };
    copyWith(written[manifest], false);
    copyWith({ skills: [...wrongSkills, ...others[manifest].skills], agents: [...wrongAgents, ...others[manifest].agents] }, true);
    copyWith(wrongElsewhere, true);
  }
  assert.deepEqual([copies, stray.length], [176, 160]);
  // A copy under a name no saved profile has is compared with nothing, so each of its manifests is named.
  fs.cpSync(plugin, path.join(cache, "pd-gone", "v1"), { recursive: true });
  stray.push(...MANIFESTS.map((manifest) => path.join(cache, "pd-gone", "v1", manifest)));
  assert.deepEqual(strayManifests(), stray.sort());
});
