// What Restore does with the profile plugins Claude Code still lists. The rule, from the plan the owner accepted: Restore
// uninstalls from Claude Code only a plugin this library recorded for that Claude home while packdeck leads to this
// library's folder, names every other pd- plugin from packdeck that stays listed with the command that removes it, and
// leaves settings.json as restored. A failed uninstall never fails Restore, and copies and saved data stay.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { CommandStillRunning } from "../src/store.ts";
import type { CommandRunner, Homes } from "../src/types.ts";
import { agents, readJson, source, writeJson } from "./agent-commands.ts";
import { scratchFolder } from "./scratch-folder.ts";

const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));
const [DAILY, FOCUS, OTHER, ACME] = ["pd-daily@packdeck", "pd-focus@packdeck", "pd-other@packdeck", "formatter@acme"];
// Laid out as no JSON writer would, so a file written anew never has these bytes.
const plain = '{ "theme":"dark" }\n';
const naming = `{ "enabledPlugins": {"${DAILY}":true}, "theme":"dark" }\n`;

const ways = {
  work: (real: CommandRunner) => real,
  off: () => undefined,
  refuse: () => ({ run: () => ({ code: 1, stdout: "", stderr: "✘ disk\n full" }) }),
  "say it worked and do nothing": () => ({ run: () => ({ code: 0, stdout: "", stderr: "" }) }),
  "be left running": (_: CommandRunner, homes: Homes) => ({ run: () => { throw new CommandStillRunning("claude", homes.claude); } }),
};

function library(t: TestContext, claudeHome = ".claude") {
  const root = scratchFolder(t, "packdeck-claude-uninstall-");
  const homes = { ...defaultHomes(root), claude: path.join(root, claudeHome), skillRoots: [] };
  const project = path.join(root, "project");
  const place = (...parts: string[]) => path.join(homes.claude, ...parts);
  const files = { settings: place("settings.json"), list: place("plugins", "installed_plugins.json"), known: place("plugins", "known_marketplaces.json"), copies: place("plugins", "cache", "packdeck"), data: place("plugins", "data") };
  fs.mkdirSync(homes.claude, { recursive: true });
  const switcher = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  switcher.add(matt);
  for (const name of ["Daily", "Focus"]) switcher.createProfile(name);
  // A switch with the settings as given records both profiles' plugins; Claude Code's own files are then laid down.
  const lay = (settings: string, listed: Record<string, string[]>, folder: string | null = path.join(homes.packdeck, "generated", "marketplace")) => {
    fs.rmSync(place("plugins"), { recursive: true, force: true });
    fs.writeFileSync(files.settings, settings);
    switcher.skillSwitch("tdd", false, "matt");
    for (const id of Object.keys(listed).filter((id) => id !== ACME)) {
      writeJson(path.join(files.copies, id.split("@")[0], "0.0.0", ".claude-plugin", "plugin.json"), { name: id.split("@")[0] });
      writeJson(path.join(files.data, id.replace("@", "-"), "note.json"), { saved: id });
    }
    const entry = (id: string, scope: string) => ({ scope, installPath: path.join(files.copies, id.split("@")[0], "0.0.0"), version: "0.0.0", ...(scope === "project" ? { projectPath: project } : {}) });
    writeJson(files.list, { version: 2, plugins: Object.fromEntries(Object.entries(listed).map(([id, scopes]) => [id, scopes.map((scope) => entry(id, scope))])) });
    if (folder !== null) writeJson(files.known, { packdeck: { ...source(folder), installLocation: folder } });
  };
  const restore = (way: keyof typeof ways, claude = homes.claude, allowRoots = [root]) => {
    const sent: string[][] = [];
    const now = { ...homes, claude };
    const runner = ways[way](agents(now, {}, []), now);
    const engine = openEngine({
      home: homes.packdeck, homes: now, allowRoots, registerWithCli: runner !== undefined,
      ...(runner ? { runner: { run: (agent, args) => { sent.push([agent, ...args]); return runner.run(agent, args); } } } : {}),
    });
    return { notices: engine.restore(), sent };
  };
  const scopes = () => Object.fromEntries(Object.entries<{ scope: string }[]>(readJson(files.list).plugins).map(([id, entries]) => [id, entries.map(({ scope }) => scope)]));
  return { root, homes, project, files, lay, restore, scopes };
}

const uninstall = (id: string, scope = "user") => `claude plugin uninstall ${id} --scope ${scope} --keep-data`;
const aboutPlugins = (notices: string[]) => notices.filter((line) => /still lists?\b|old plugin copies/.test(line));

for (const way of Object.keys(ways) as (keyof typeof ways)[]) {
  test(`Restore uninstalls only what it recorded and names the rest when Claude Code's commands ${way}`, (t) => {
    const { root, project, files, lay, restore, scopes } = library(t);
    const elsewhere = path.join(root, "elsewhere");
    let cases = 0;
    // Only commands that work are met with every state of the files; the others differ in what a due uninstall leads to.
    const works = way === "work";
    for (const daily of works ? [["user"], ["user", "project"], ["project"], []] : [["user"], []])
      for (const focus of [["user"], []])
        for (const other of [["user"], []])
          for (const acme of [["user"], []])
            for (const leads of works ? ["here", "elsewhere", "nowhere", "unreadable"] : ["here", "elsewhere"])
              for (const settings of [plain, naming]) {
                const listed = Object.fromEntries(Object.entries({ [DAILY]: daily, [FOCUS]: focus, [OTHER]: other, [ACME]: acme }).filter(([, at]) => at.length > 0));
                const seen = `${JSON.stringify(listed)}, packdeck leads ${leads}, settings ${settings === plain ? "plain" : "naming pd-daily"}`;
                lay(settings, listed, leads === "here" ? undefined : leads === "elsewhere" ? elsewhere : null);
                if (leads === "unreadable") fs.writeFileSync(files.known, '{ "packdeck": ');
                const due = leads !== "here" ? [] : [...(daily.includes("user") && settings === plain ? [DAILY] : []), ...(focus.length > 0 ? [FOCUS] : [])];

                const { notices, sent } = restore(way);

                const tried = way === "work" ? due : way === "off" ? [] : due.slice(0, 1);
                assert.deepEqual(sent.map((args) => args.join(" ")).sort(), tried.map((id) => uninstall(id)), seen);
                const stays = Object.entries(listed).flatMap(([id, at]) => {
                  const kept = way === "work" && due.includes(id) ? at.filter((scope) => scope !== "user") : at;
                  return kept.length > 0 ? [[id, kept] as const] : [];
                });
                assert.deepEqual(scopes(), Object.fromEntries(stays), seen);
                assert.equal(fs.readFileSync(files.settings, "utf8"), settings, seen);
                for (const id of Object.keys(listed).filter((id) => id !== ACME)) {
                  assert.ok(fs.existsSync(path.join(files.copies, id.split("@")[0], "0.0.0", ".claude-plugin", "plugin.json")), `${seen}: the copy of ${id} stays`);
                  assert.ok(fs.existsSync(path.join(files.data, id.replace("@", "-"), "note.json")), `${seen}: what ${id} saved stays`);
                }

                const lines = aboutPlugins(notices);
                const left = stays.filter(([id]) => id !== ACME);
                const copiesStay = stays.length === 0 && Object.keys(listed).some((id) => id !== ACME);
                assert.equal(lines.length, left.length > 0 || copiesStay ? 1 : 0, `${seen}: ${notices.join("\n")}`);
                if (copiesStay) assert.ok(lines[0].includes(`${files.copies}; you can delete that folder`), `${seen}: ${lines[0]}`);
                if (left.length > 0) {
                  const [named, commands] = lines[0].split(" out, ");
                  assert.deepEqual([...new Set(named.split(", since ")[0].match(/[\w-]+@[\w-]+/g))].sort(), left.map(([id]) => id).sort(), `${seen}: ${lines[0]}`);
                  // A command that is not run in the project's folder does not find that project's install.
                  const inFolder = left.some(([, at]) => at.includes("project")) ? [`in ${project}, run ${uninstall(DAILY, "project")}`] : [];
                  const anywhere = left.filter(([, at]) => at.includes("user")).map(([id]) => uninstall(id));
                  assert.equal(commands, [...(anywhere.length > 0 ? [`run ${anywhere.join("; ")}`] : []), ...inFolder].join(", then "), seen);
                  const failed = way !== "work" && tried.length > 0 ? `, since uninstalling ${tried[0]} failed` : "";
                  assert.equal(lines[0].includes(", since "), failed !== "", `${seen}: ${lines[0]}`);
                  assert.ok(lines[0].includes(failed), `${seen}: ${lines[0]}`);
                }
                cases++;
              }
    assert.equal(cases, works ? 4 * 2 * 2 * 2 * 4 * 2 : 2 * 2 * 2 * 2 * 2 * 2);
  });
}

test("Restore leaves the plugins of a Claude home its commands do not reach, and names them for that home", (t) => {
  for (const [recorded, now] of [[".claude", "work-claude"], ["work-claude", ".claude"]]) {
    const { root, homes, files, lay, restore, scopes } = library(t, recorded);
    lay(plain, { [DAILY]: ["user"], [FOCUS]: ["user"] });
    const { notices, sent } = restore("work", path.join(root, now));
    assert.deepEqual(sent, []);
    assert.deepEqual(scopes(), { [DAILY]: ["user"], [FOCUS]: ["user"] });
    assert.equal(fs.readFileSync(files.settings, "utf8"), plain);
    const lines = aboutPlugins(notices);
    assert.equal(lines.length, 1, notices.join("\n"));
    for (const id of [DAILY, FOCUS]) assert.ok(lines[0].includes(uninstall(id)), lines[0]);
    // The command of the usual home needs no variable, and any other home's would act on the wrong one without it.
    assert.equal(lines[0].includes(`with CLAUDE_CONFIG_DIR set to ${homes.claude}, run`), recorded !== ".claude", lines[0]);
    assert.equal(lines[0].includes("CLAUDE_CONFIG_DIR"), recorded !== ".claude", lines[0]);
  }
});

test("a Claude home Restore may not write keeps its plugins on record until a Restore that reaches it", (t) => {
  const { root, homes, files, lay, restore, scopes } = library(t);
  lay(plain, { [DAILY]: ["user"] });
  const now = path.join(root, "work-claude");
  const unreached = restore("work", now, [homes.packdeck, now]);
  assert.deepEqual([unreached.sent, scopes()], [[], { [DAILY]: ["user"] }]);
  assert.ok(unreached.notices.some((line) => line.includes(files.settings) && line.includes("run restore again")), unreached.notices.join("\n"));
  assert.deepEqual(restore("work").sent.map((args) => args.join(" ")), [uninstall(DAILY)]);
  assert.deepEqual(scopes(), {});
  assert.equal(fs.readFileSync(files.settings, "utf8"), plain);
});

test("Restore says so when it cannot read Claude Code's list of plugins, and still puts the settings back", (t) => {
  const { files, lay, restore } = library(t);
  for (const text of ['{ "version": 2, "plugins": ', "[]", '{ "plugins": [] }']) {
    lay(plain, { [DAILY]: ["user"] });
    fs.writeFileSync(files.list, text);
    const { notices, sent } = restore("work");
    assert.deepEqual(sent, [], text);
    assert.equal(fs.readFileSync(files.settings, "utf8"), plain, text);
    assert.equal(fs.readFileSync(files.list, "utf8"), text);
    assert.equal(notices.filter((line) => line.startsWith(`Packdeck could not read ${files.list} `)).length, 1, notices.join("\n"));
  }
});
