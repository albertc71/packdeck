// When a switch asks Claude Code and Codex to install a profile's plugin. The approved rule: a switch runs an agent's own
// plugin command only when a profile needs it. It skips a profile's install only when its on or off state and its files
// did not change, its last install succeeded, and the agent's own records show the right copy installed from this library;
// anything missing, unreadable or different runs it. Plugins turn on and off through settings only, and an install leaves
// an off profile's plugin off. A failed command is asked for again by the next switch, in each home of an agent.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { claudeInstalls } from "../src/agent-installs.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import type { CommandRunner, Homes } from "../src/types.ts";
import { scratchFolder } from "./scratch-folder.ts";

const ID = "pd-work@packdeck";
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
};
const edit = (file: string, change: (value: any) => void) => {
  const value = readJson(file);
  change(value);
  writeJson(file, value);
};
const source = (folder: string) => ({ source: { source: "directory", path: folder } });

// The records Claude Code 2.1.356 and Codex 0.179.0 left in an offline scratch home: Claude Code notes the marketplace,
// the install and turns the plugin on; Codex replaces the version folder in its cache, and removes it with the plugin.
function agents(homes: Homes, refused: { agent?: string }, sent: string[]): CommandRunner {
  return {
    run(agent, args) {
      sent.push(`${agent} ${args.slice(1, 3).map((arg) => (path.isAbsolute(arg) ? "<library>" : arg)).join(" ")}`);
      if (refused.agent === agent && args[1] !== "marketplace") return { code: 1, stdout: "", stderr: "disk full" };
      const library = path.join(homes.packdeck, "generated", "marketplace");
      const known = path.join(homes.claude, "plugins", "known_marketplaces.json");
      if (agent === "claude" && args[1] === "marketplace") writeJson(known, { packdeck: { ...source(library), installLocation: library } });
      if (agent === "claude" && args[1] === "install") {
        const [id, record] = [`${args[2]}@packdeck`, path.join(homes.claude, "plugins", "installed_plugins.json")];
        const copy = path.join(homes.claude, "plugins", "cache", "packdeck", args[2], "0.0.0");
        fs.cpSync(path.join(library, "plugins", args[2]), copy, { recursive: true });
        const plugins = fs.existsSync(record) ? readJson(record).plugins : {};
        writeJson(record, { version: 2, plugins: { ...plugins, [id]: [{ scope: "user", installPath: copy, version: "0.0.0" }] } });
        edit(path.join(homes.claude, "settings.json"), (settings) => { settings.enabledPlugins[id] = true; });
      }
      if (agent === "codex") {
        const slug = args[2].split("@")[0];
        const plugin = path.join(library, "plugins", slug);
        const cache = path.join(homes.codex, "plugins", "cache", "packdeck", slug);
        fs.rmSync(cache, { recursive: true, force: true });
        if (args[1] === "add") fs.cpSync(plugin, path.join(cache, readJson(path.join(plugin, ".codex-plugin", "plugin.json")).version), { recursive: true });
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
}

function setup(t: TestContext, profiles = ["Work"], root = scratchFolder(t, "packdeck-agent-installs-")) {
  const homes = defaultHomes(root);
  for (const dir of [homes.claude, homes.codex]) fs.mkdirSync(dir, { recursive: true });
  const skill = (folder: string, name: string, body: string) => {
    fs.mkdirSync(path.join(folder, name), { recursive: true });
    fs.writeFileSync(path.join(folder, name, "SKILL.md"), `---\nname: ${name}\ndescription: Notes for ${name}\n---\n${body}\n`);
  };
  skill(path.join(homes.claude, "skills"), "spare", "Unrelated.");
  const pack = path.join(root, "pack", "skills");
  skill(pack, "notes", "First.");
  const refused: { agent?: string } = {};
  // The same library opened with another Claude Code home, as CLAUDE_CONFIG_DIR does.
  const open = (homes: Homes) => {
    const sent: string[] = [];
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner: agents(homes, refused, sent) });
    const during = <T>(go: () => T) => {
      sent.length = 0;
      const report = go();
      return { report, sent: [...sent] };
    };
    let enabled = true;
    // One installed skill no profile holds, switched for every agent.
    const unrelated = () => during(() => {
      const spare = engine.installed().find((item) => item.name === "spare")!;
      return engine.toggleInstalledSkill({ packId: spare.packId, relativePath: spare.relativePath, harness: "all", enabled: (enabled = !enabled) });
    });
    return { engine, during, unrelated };
  };
  const { engine, during, unrelated } = open(homes);
  const { id } = engine.add(path.dirname(pack));
  for (const name of profiles) {
    engine.createProfile(name);
    engine.addToProfile(name, id, "notes");
  }
  return {
    root, pack: id, homes, engine, refused, during, unrelated, open, skill,
    // Packdeck builds the plugin from the pack's copy in its library.
    changeFiles: (body: string) => skill(path.join(homes.packdeck, "library", id, "files", "skills"), "notes", body),
    turnedOn: () => readJson(path.join(homes.claude, "settings.json")).enabledPlugins[ID] as boolean,
  };
}

const CLAUDE = ["claude marketplace add", "claude install pd-work"];
const CODEX = ["codex add pd-work@packdeck"];

test("Claude Code's records count as an install only when every one of them names this library's copy", (t) => {
  const root = scratchFolder(t, "packdeck-claude-records-");
  const [claude, library, elsewhere] = ["claude", "library", "elsewhere"].map((name) => path.join(root, name));
  const cache = path.join(claude, "plugins", "cache", "packdeck", "pd-work");
  const copy = path.join(cache, "0.0.0");
  const foreign = path.join(claude, "plugins", "cache", "other", "pd-work", "0.0.0");
  for (const dir of [claude, library, elsewhere, foreign]) fs.mkdirSync(dir, { recursive: true });
  const place = (...parts: string[]) => path.join(claude, ...parts);
  // Each state of one record, and whether it is the state a right install leaves.
  type State = [name: string, right: boolean, write: (() => void) | null];
  const record = (file: string, states: [string, boolean, unknown][]): State[] => [
    ...states.map(([name, right, value]): State => [name, right, () => writeJson(file, value)]),
    ["unreadable", false, () => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{ "packdeck": '); }],
    ["a list", false, () => writeJson(file, [])],
  ];
  const known = place("plugins", "known_marketplaces.json");
  const settings = place("settings.json");
  const local = place("settings.local.json");
  const installs = place("plugins", "installed_plugins.json");
  const extra = (folder: string) => ({ extraKnownMarketplaces: { packdeck: source(folder) } });
  const entry = (installPath: string, scope = "user") => ({ version: 2, plugins: { [ID]: [{ scope, installPath, version: "0.0.0" }] } });
  const axes: State[][] = [
    [...record(known, [
      ["here", true, { packdeck: { ...source(library), installLocation: library } }],
      ["another source", false, { packdeck: { ...source(elsewhere), installLocation: library } }],
      ["another location", false, { packdeck: { ...source(library), installLocation: elsewhere } }],
      ["a git source", false, { packdeck: { source: { source: "github", path: library }, installLocation: library } }],
      ["no entry", false, {}],
    ]), ["missing", false, null]],
    [...record(settings, [["here", true, extra(library)], ["elsewhere", false, extra(elsewhere)], ["no entry", false, {}]]), ["missing", false, null]],
    [["missing", true, null], ...record(local, [["no entry", true, { model: "opus" }], ["here", true, extra(library)], ["elsewhere", false, extra(elsewhere)]]).filter(([name]) => name !== "a list")],
    [...record(installs, [
      ["here", true, entry(copy)],
      ["another marketplace's copy", false, entry(foreign)],
      ["one project only", false, entry(copy, "project")],
      ["another plugin", false, { version: 2, plugins: { "pd-other@packdeck": entry(copy).plugins[ID] } }],
    ]), ["missing", false, null]],
    [
      ["a folder", true, () => fs.mkdirSync(copy, { recursive: true })],
      ["a link", false, () => { fs.mkdirSync(cache, { recursive: true }); fs.symlinkSync(library, copy, "junction"); }],
      ["a file", false, () => { fs.mkdirSync(cache, { recursive: true }); fs.writeFileSync(copy, ""); }],
      ["missing", false, null],
    ],
  ];
  const targets = [known, settings, local, installs, copy];
  let cases = 0;
  const visit = (axis: number, names: string[], right: boolean) => {
    if (axis === axes.length) {
      cases++;
      assert.equal(claudeInstalls(claude, library)("pd-work"), right, names.join(", "));
      return;
    }
    for (const [name, ok, write] of axes[axis]) {
      fs.rmSync(targets[axis], { recursive: true, force: true });
      write?.();
      visit(axis + 1, [...names, name], right && ok);
    }
  };
  visit(0, [], true);
  assert.equal(cases, 8 * 6 * 5 * 7 * 4);
});

// Every combination of what a switch can meet for one profile, through the engine.
for (const on of [true, false]) {
  test(`a switch installs ${on ? "an on" : "an off"} profile's plugin exactly when something calls for it`, (t) => {
    const { homes, engine, during, unrelated, changeFiles, turnedOn } = setup(t);
    const settle = () => { engine.off("Work"); engine.on("Work"); if (!on) engine.off("Work"); };
    const claudeCopy = path.join(homes.claude, "plugins", "cache", "packdeck", "pd-work");
    const codexCache = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work");
    const drop = (agent: "claude" | "codex") => () => edit(path.join(homes.packdeck, "agent-installs.json"), (done) => { done[path.join(homes[agent], agent === "claude" ? "settings.json" : "config.toml")] = []; });
    const claudeRecords: [boolean, () => void][] = [
      [true, () => {}],
      [false, () => fs.rmSync(claudeCopy, { recursive: true })],
      [false, () => edit(path.join(homes.claude, "plugins", "known_marketplaces.json"), (known) => { known.packdeck.source.path = homes.codex; })],
    ];
    const codexRecords: [boolean, () => void][] = [[true, () => {}], [false, () => fs.rmSync(codexCache, { recursive: true, force: true })]];
    let body = 0;
    let cases = 0;
    for (const [claudeRight, breakClaude] of claudeRecords)
      for (const [codexRight, breakCodex] of codexRecords)
        for (const claudeDone of [true, false])
          for (const codexDone of [true, false])
            for (const filesChange of [false, true]) {
              settle();
              if (!claudeDone) drop("claude")();
              if (!codexDone) drop("codex")();
              breakClaude();
              breakCodex();
              if (filesChange) changeFiles(`Body ${body++}.`);
              const seen = `claude record ${claudeRight}, codex copy ${codexRight}, claude done ${claudeDone}, codex done ${codexDone}, files change ${filesChange}`;
              assert.deepEqual(unrelated().sent.sort(), [
                ...(!claudeRight || !claudeDone || filesChange ? CLAUDE : []),
                ...(on && (!codexRight || !codexDone || filesChange) ? CODEX : []),
              ].sort(), seen);
              assert.equal(turnedOn(), on, `${seen}: the install leaves the profile's plugin as it was switched`);
              assert.deepEqual(unrelated().sent, [], `${seen}: the switch after the repair runs nothing`);
              cases++;
            }
    assert.equal(cases, 3 * 2 * 2 * 2 * 2);
    assert.deepEqual(during(() => (on ? engine.off("Work") : engine.on("Work"))).sent.sort(), [...CLAUDE, ...(on ? [] : CODEX)].sort());
  });
}

for (const agent of ["claude", "codex"]) {
  test(`an install ${agent} refused is reported and asked for again by the next switch, then no more`, (t) => {
    const { engine, refused, during, unrelated, changeFiles } = setup(t);
    engine.on("Work");
    changeFiles("Second.");
    refused.agent = agent;
    const failed = unrelated().report.commands.filter(({ code }) => code !== 0);
    assert.deepEqual(failed.map(({ command, stderr }) => [command.split(" ").slice(0, 3).join(" "), stderr]), [[agent === "claude" ? "claude plugin install" : "codex plugin add", "disk full"]]);
    refused.agent = undefined;
    assert.deepEqual(unrelated().sent, agent === "claude" ? CLAUDE : CODEX);
    assert.deepEqual(unrelated().sent, []);
  });
}

test("an install refused after its marketplace was added again is still asked for by the next switch", (t) => {
  const { homes, engine, refused, unrelated } = setup(t);
  engine.on("Work");
  edit(path.join(homes.claude, "plugins", "known_marketplaces.json"), (known) => { known.packdeck.source.path = homes.codex; });
  refused.agent = "claude";
  assert.deepEqual(unrelated().sent, CLAUDE);
  refused.agent = undefined;
  assert.deepEqual(unrelated().sent, CLAUDE);
  assert.deepEqual(unrelated().sent, []);
});

// Packdeck keeps no record of a plugin's files in a home reached through a link, so what cannot be compared is installed.
test("a home reached through a link still switches, installing every time, and restores", (t) => {
  const outer = scratchFolder(t, "packdeck-linked-home-");
  const linked = path.join(outer, "linked");
  fs.mkdirSync(path.join(outer, "real"));
  fs.symlinkSync(path.join(outer, "real"), linked, "junction");
  const { homes, engine, during, unrelated, turnedOn } = setup(t, ["Work"], linked);
  assert.deepEqual(during(() => engine.on("Work")).sent.sort(), [...CLAUDE, ...CODEX].sort());
  assert.deepEqual(unrelated().sent.sort(), [...CLAUDE, ...CODEX].sort());
  assert.equal(turnedOn(), true);
  engine.restore();
  assert.deepEqual(readJson(path.join(homes.packdeck, "agent-installs.json")), {});
});

// Restore goes on while a failed set still waits to be put back, and it empties the list that set had changed.
test("a failed set whose plugin folder cannot be put back is still finished by the next write after Restore", (t) => {
  const { homes, engine, unrelated, changeFiles } = setup(t);
  engine.on("Work");
  changeFiles("Second.");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const rename = fs.renameSync;
  let live = false;
  const held = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (live && [String(from), String(to)].some((file) => file === plugin || file === path.join(homes.claude, "settings.json"))) throw Object.assign(new Error("the folder is in use"), { code: "EBUSY" });
    rename(from, to);
    live ||= to === plugin;
  });
  assert.throws(() => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: false }] }), /plugin recovery is pending/);
  assert.ok(live);
  engine.restore();
  held.mock.restore();
  assert.deepEqual(unrelated().report.commands.filter(({ code }) => code !== 0), []);
  assert.equal(fs.existsSync(path.join(homes.packdeck, ".plugin-write.json")), false);
});

test("each Claude Code home a library serves gets its own install of a profile's changed files", (t) => {
  const first = setup(t);
  const claude = path.join(first.root, "second-claude");
  first.skill(path.join(claude, "skills"), "spare", "Unrelated.");
  const second = first.open({ ...first.homes, claude, skillRoots: first.homes.skillRoots.map((root) => (root.path === path.join(first.homes.claude, "skills") ? { ...root, path: path.join(claude, "skills") } : root)) });
  first.engine.on("Work");
  assert.deepEqual(second.unrelated().sent, CLAUDE);
  assert.deepEqual([first.unrelated().sent, second.unrelated().sent], [[], []]);
  first.changeFiles("Second.");
  assert.deepEqual(second.unrelated().sent.sort(), [...CLAUDE, ...CODEX].sort());
  assert.deepEqual(first.unrelated().sent, CLAUDE);
  assert.deepEqual([first.unrelated().sent, second.unrelated().sent], [[], []]);
  first.engine.off("Work");
  first.engine.on("Work");
  assert.deepEqual(second.unrelated().sent, [], "the second home's plugin stayed on throughout");
});

test("a yes, its denial and an Undo that changes no settings leave the other profiles' installs alone", (t) => {
  const { root, pack, engine, during, unrelated, skill } = setup(t, ["Work", "Home"]);
  const hooked = path.join(root, "hooked");
  skill(path.join(hooked, "skills"), "tidy", "Tidy.");
  writeJson(path.join(hooked, ".claude-plugin", "plugin.json"), { name: "hooked", version: "1.0.0", description: "Made-up hook" });
  writeJson(path.join(hooked, "hooks", "hooks.json"), { hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] } });
  engine.addToProfile("Home", engine.add(hooked).id);
  engine.on("Work");
  assert.deepEqual(unrelated().sent, []);
  const hook = (engine.parts() as { id: string; kind: string; hash: string }[]).find(({ kind }) => kind === "hook")!;
  const home = ["claude marketplace add", "claude install pd-home"];
  for (const answer of [() => engine.allowPart(hook.id, hook.hash), () => engine.denyPart(hook.id)]) {
    assert.deepEqual([...during(answer).sent, ...unrelated().sent], home);
    assert.deepEqual(unrelated().sent, []);
  }
  engine.createProfile("Later");
  const set = engine.plugins.apply({ operations: [{ op: "add-member", profile: "profile:Later", pack: `pack:${pack}` }] });
  unrelated();
  engine.plugins.undo(set.id);
  assert.ok(!unrelated().sent.some((command) => /pd-(work|home)/.test(command)));
});

test("a set decides once from its last write, and Undo has the next switch install again", (t) => {
  const { homes, engine, during, unrelated } = setup(t, ["Work", "Home"]);
  engine.on("Work");
  engine.on("Home");
  const settings = path.join(homes.claude, "settings.json");
  const before = readJson(settings);
  const install = ["claude install pd-home", "claude install pd-work", "claude marketplace add", "codex add pd-home@packdeck"];
  const operations = [{ op: "switch", id: "profile:Work", enabled: false }, { op: "switch", id: "profile:Home", enabled: false }, { op: "switch", id: "profile:Home", enabled: true }];
  const set = during(() => engine.plugins.apply({ operations }));
  assert.deepEqual(set.sent.sort(), install);
  assert.equal(engine.plugins.undo(set.report.id).id, set.report.id);
  assert.deepEqual(readJson(settings), before);
  assert.deepEqual(unrelated().sent.sort(), [...install, "codex add pd-work@packdeck"]);
  assert.deepEqual(unrelated().sent, []);
});
