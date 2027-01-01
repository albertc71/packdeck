// Intent: the report that {} in switches.json left the desktop window blank until a restart, and the ask that such a
// file shows a named error while the rest of the window stays usable. VISION.md: "When a file cannot be read or matched
// to Packdeck's record, Packdeck leaves it alone and says so."
// Rule 1 (bounded check): whatever switches.json holds, the window gets switches it can draw - the file's own when it is
//   a list of skill switches, otherwise none and an error naming the file. The rest of the Library stays as usable as
//   with an empty list, while the duplicate check names that file and offers no fix it would stop.
// Rule 2 (bounded check): while switches.json is no such list, no change replaces it or an agent's settings.
// Rule 3 (bounded check): whatever switches.json holds, a yes taken back leaves every generated plugin the switches do not
//   decide. docs/plugin-parts.md: "A yes taken back is withdrawn from approvals.json first and then leaves every generated
//   plugin; when writing them or refreshing the agents' own copies fails, the copies still holding the part are named."
//   And a library skill that was switched off does not come back in those plugins, the ask that a switch takes a skill out
//   of every agent it names.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { replacePluginPath, withPluginWrites, writeDigest } from "../src/plugin-writes.ts";
import type { SkillSwitch } from "../src/types.ts";
import { scratchFolder } from "./scratch-folder.ts";

const NOT_A_LIST = "switches.json is not a list of skill switches; fix or remove it in the Packdeck folder";
const NOT_JSON = "switches.json is not valid JSON; fix or remove it in the Packdeck folder";

const entry = { packId: "installed:claude", name: "release-notes", harness: "claude", relativePath: "release-notes", enabled: false } as const;
const { harness: _harness, relativePath: _path, ...legacy } = entry;
const without = (field: "packId" | "name" | "enabled") => Object.fromEntries(Object.entries(entry).filter(([name]) => name !== field));

// JSON has six kinds of value.
const KINDS: Record<string, unknown> = { "an object": {}, "null": null, "true": true, "a number": 3, "text": "release-notes", "a list": [] };
const except = (...names: string[]) => Object.entries(KINDS).filter(([name]) => !names.includes(name));

const damaged: Array<[what: string, text: string, error: string]> = [
  ...["", "{", `[${JSON.stringify(entry)}`, "<<<<<<< HEAD\n[]\n=======\n[]\n>>>>>>> laptop\n"].map((text): [string, string, string] => [`not JSON: ${JSON.stringify(text)}`, text, NOT_JSON]),
  ...[
    ...except("a list").map(([kind, value]) => [kind, value]),
    ["the list inside an object", { switches: [entry] }],
    ...except().flatMap(([kind, value]) => [[`a list of ${kind}`, [value]], [`${kind} after a good entry`, [entry, value]]]),
    ...(["packId", "name"] as const).flatMap((field) => [
      [`an entry without ${field}`, [without(field)]],
      ...except("text").map(([kind, value]) => [`${field} is ${kind}`, [{ ...entry, [field]: value }]]),
    ]),
    ["an entry without enabled", [without("enabled")]],
    ...[...except("true"), ["the text false", "false"]].map(([kind, value]) => [`enabled is ${kind}`, [{ ...entry, enabled: value }]]),
    ...(["harness", "relativePath"] as const).flatMap((field) => except("text", "null").map(([kind, value]) => [`${field} is ${kind}`, [{ ...entry, [field]: value }]])),
  ].map(([what, value]): [string, string, string] => [what as string, JSON.stringify(value), NOT_A_LIST]),
];

function library(t: TestContext) {
  const root = scratchFolder(t, "packdeck-switches-");
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex, homes.grok]) fs.mkdirSync(home, { recursive: true });
  const skill = (folder: string, name: string, description: string) => {
    fs.mkdirSync(path.join(folder, name), { recursive: true });
    fs.writeFileSync(path.join(folder, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nRead the project's instructions first.\n`);
  };
  const claudeSkills = path.join(homes.claude, "skills");
  skill(claudeSkills, "code-review", "Reviews a pull request for regressions");
  skill(claudeSkills, "release-notes", "Drafts release notes from merged pull requests");
  const claudeSettings = path.join(homes.claude, "settings.json");
  fs.writeFileSync(claudeSettings, JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "npm run lint" }] }] } }));
  fs.writeFileSync(path.join(homes.codex, "config.toml"), '[mcp_servers.docs]\ncommand = "docs-server"\n');
  const source = path.join(root, "work", "team");
  skill(path.join(source, "skills"), "test-first", "Writes a failing test before the change");
  skill(path.join(source, "skills"), "sql-review", "Checks a migration for locks and lost data");
  fs.mkdirSync(path.join(source, ".claude-plugin"));
  fs.writeFileSync(path.join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "team" }));
  fs.mkdirSync(path.join(source, "hooks"));
  fs.writeFileSync(path.join(source, "hooks", "check.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const command = "${CLAUDE_PLUGIN_ROOT}/hooks/check.sh";
  fs.writeFileSync(path.join(source, "hooks", "hooks.json"), JSON.stringify({ hooks: {
    Stop: [{ hooks: [{ type: "command", command }] }],
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `${command} --strict` }] }],
  } }));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  const pack = engine.add(source);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id);
  engine.createProfile("Review");
  engine.addToProfile("Review", pack.id, "test-first");
  engine.on("Daily");
  const hook = (event: string) => engine.hooks().find((item) => item.packId === pack.id && item.event === event)!;
  const part = (event: string) => engine.parts().find((item) => item.id === hook(event).id) as { id: string; hash: string };
  engine.allowPart(part("Stop").id, part("Stop").hash);
  engine.skillSwitch("release-notes", false, "installed:claude");
  engine.skillSwitch("sql-review", false, pack.id);
  const switches = path.join(homes.packdeck, "switches.json");
  const at = (...names: string[]) => path.join(homes.packdeck, ...names);
  // The events the generated plugin an agent loads for this profile runs a hook on.
  const runs = (slug: string) => {
    const file = at("generated", "marketplace", "plugins", slug, "hooks", "hooks.json");
    return fs.existsSync(file) ? Object.keys((JSON.parse(fs.readFileSync(file, "utf8")) as { hooks: object }).hooks) : [];
  };
  // Whether that plugin still holds sql-review, which is switched off above, in the place any agent reads.
  const offSkill = (slug: string) => ["skills", "claude-skills", "codex-skills", "antigravity-skills", "grok-skills"].some((folder) => fs.existsSync(at("generated", "marketplace", "plugins", slug, folder, "sql-review")));
  // As a save of an improved skill leaves it: off for every agent until one is switched on.
  const saveCopy = (name: string) => {
    const file = at("library", "team", "pack.json");
    fs.writeFileSync(file, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), disabledOnSave: [name] }, null, 2)}\n`);
    engine.skillSwitch(name, true, pack.id);
  };
  // Every file below the scratch home with what it holds, or where it leads.
  const files = (folder = root, found = new Map<string, string>()) => {
    for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, item.name);
      if (item.isDirectory()) files(file, found);
      else found.set(file, item.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file, "base64"));
    }
    return found;
  };
  return { engine, requests: createPanelRequests(engine), pack, homes, part, hook, switches, at, runs, offSkill, saveCopy, files, claudeSettings };
}

test("bounded check: the window gets the switches of a readable list, and for anything else none, the reason and the whole library", (t) => {
  const { engine, requests, switches } = library(t);
  // rest is what the window shows besides the switches, the error and the warning that repeats it, for which the
  // duplicate check no longer reads as clean and its fix would stop.
  const read = (text: string) => {
    fs.writeFileSync(switches, text);
    const { switches: list, switchesError, dedupe, ...rest } = requests["packdeck.snapshot"]();
    const { warnings, clean, fixRefused, ...duplicates } = dedupe;
    return { list, switchesError, warnings, clean, fixRefused, rest: { ...rest, duplicates } };
  };

  const lists: Array<[string, Array<Omit<SkillSwitch, "harness" | "relativePath"> & { harness?: string | null; relativePath?: string | null }>]> = [
    ["an empty list", []],
    ["one switch", [entry]],
    ["a switch saved before agents and folders were", [legacy]],
    ["fields left empty", [{ ...entry, harness: null, relativePath: null }]],
    ["two switches", [entry, { packId: "team", name: "sql-review", enabled: false }]],
  ];
  for (const [what, value] of lists) {
    const shown = read(JSON.stringify(value));
    assert.deepEqual([shown.list, shown.switchesError, shown.warnings, shown.clean, shown.fixRefused], [value, undefined, [], true, false], what);
  }

  const empty = read("[]").rest;
  assert.deepEqual(empty.installed.map((item) => item.name), ["code-review", "release-notes"]);
  assert.deepEqual([empty.profiles.length, empty.hooks.length, empty.mcpServers.length], [2, 3, 1]);
  for (const [what, text, error] of damaged) {
    const shown = read(text);
    assert.deepEqual([shown.list, shown.switchesError, shown.clean, shown.fixRefused], [[], error, false, true], what);
    assert.deepEqual(shown.warnings, [{ code: "unreadable-path", path: switches, message: error }], what);
    assert.deepEqual(shown.rest, empty, what);
    assert.deepEqual(engine.loadout().warnings.filter((warning) => warning.path === switches), [{ path: switches, scope: "library", message: error }], what);
    const listed = requests["packdeck.plugins.list"]().find((item) => item.id === "pack:team")!;
    assert.match(listed.detail!, /switched-off skills not known/, what);
  }

  fs.rmSync(switches);
  fs.mkdirSync(switches);
  assert.match(requests["packdeck.snapshot"]().switchesError!, /^switches\.json could not be read \(E[A-Z]+\); fix or remove it in the Packdeck folder$/);
});

test("bounded check: no change replaces a switches.json that is not a list, each names it, and a yes taken back still leaves the plugin", (t) => {
  const { engine, homes, pack, part, switches, at, runs, offSkill, files, claudeSettings } = library(t);
  const allowed = part("Stop"), asked = part("PreToolUse");
  const refused: Record<string, () => unknown> = {
    "a library skill off": () => engine.skillSwitch("test-first", false, pack.id),
    "a library skill on": () => engine.skillSwitch("sql-review", true, pack.id),
    "an agent's skill off": () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: false }),
    "an agent's skill on": () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "release-notes", enabled: true }),
    "a profile off": () => engine.off("Daily"),
    "a profile on": () => engine.on("Review"),
    "a skill added to a profile that is on": () => engine.addToProfile("Daily", "installed:claude", "code-review"),
    "a yes for a hook": () => engine.allowPart(asked.id, asked.hash),
    "a profile switched by a change set": () => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: false }] }),
  };
  const saved = fs.readFileSync(switches, "utf8");
  const settings = fs.readFileSync(claudeSettings, "utf8");
  const yeses = () => (JSON.parse(fs.readFileSync(at("approvals.json"), "utf8")) as { approvals: unknown[] }).approvals.length;
  // What a withdrawal may write besides the yes: the generated plugins and Packdeck's record of them.
  const plugins = [at("generated"), at("published")];
  const outside = (found: Map<string, string>) => new Map([...found].filter(([file]) => file !== at("approvals.json") && !plugins.some((folder) => file.startsWith(folder + path.sep))));
  for (const [what, text, error] of damaged) {
    fs.writeFileSync(switches, saved);
    if (yeses() === 0) engine.allowPart(allowed.id, allowed.hash);
    assert.deepEqual([yeses(), runs("pd-daily")], [1, ["Stop"]], what);
    fs.writeFileSync(switches, text);
    const before = files();
    for (const [change, run] of Object.entries(refused)) {
      assert.throws(run, (thrown: Error) => thrown.message.includes(error), `${what}: ${change}`);
      assert.deepEqual(files(), before, `${what}: ${change} leaves every file as it was`);
    }

    const ledger = fs.readFileSync(at("approvals.json"), "utf8");
    const { effects } = engine.denyPart(allowed.id);
    assert.ok(effects.some((line) => line.includes(error)), what);
    assert.deepEqual([yeses(), runs("pd-daily"), offSkill("pd-daily")], [0, [], false], what);
    // Grok Build runs a copy of its own, which only a switch refreshes, so it is named instead.
    assert.ok(effects.some((line) => line.startsWith(`${allowed.id} is still in ${path.join(homes.grok, "plugins", "pd-daily")};`)), what);
    assert.deepEqual(outside(files()), outside(before), `${what}: taking a yes back leaves every other file as it was`);

    fs.writeFileSync(at("approvals.json"), ledger);
    const denied = files();
    assert.throws(() => engine.restore(), (thrown: Error) => /^every yes for hooks and tool servers was taken back, but Packdeck could not read its skill switches/.test(thrown.message) && thrown.message.includes(error), what);
    assert.equal(yeses(), 0, what);
    fs.writeFileSync(at("approvals.json"), ledger);
    assert.deepEqual(files(), denied, `${what}: Restore changes nothing besides the yes`);
    fs.writeFileSync(at("approvals.json"), JSON.stringify({ version: 1, approvals: [] }));
  }
  assert.equal(fs.readFileSync(claudeSettings, "utf8"), settings);
});

// The other half of rule 3's promise: what a withdrawal cannot rewrite, it names.
test("a yes taken back stays only in a plugin the switches decide, which is named with the part and the file", (t) => {
  const { engine, pack, part, hook, switches, at, runs, saveCopy } = library(t);
  engine.createProfile("Checks");
  engine.addToProfile("Checks", pack.id, undefined, undefined, { kind: "hook", memberId: hook("Stop").id });
  engine.on("Checks");
  saveCopy("test-first");
  assert.deepEqual([runs("pd-daily"), runs("pd-checks")], [["Stop"], ["Stop"]]);
  fs.writeFileSync(switches, "{}\n");
  const { effects } = engine.denyPart(part("Stop").id);
  assert.deepEqual([runs("pd-daily"), runs("pd-checks")], [["Stop"], []]);
  const daily = at("generated", "marketplace", "plugins", "pd-daily");
  assert.ok(effects.includes(`Packdeck left ${daily} as it is: ${NOT_A_LIST}`), effects.join("\n"));
  assert.ok(effects.some((line) => line.includes(part("Stop").id) && line.includes(daily)), effects.join("\n"));
  // Once the file is repaired, any switch takes the hook out.
  fs.writeFileSync(switches, "[]\n");
  engine.off("Checks");
  assert.deepEqual(runs("pd-daily"), []);
});

// VISION.md: "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so."
for (const copy of [false, true]) {
  test(`an interrupted write whose yes was taken back is finished on a damaged file${copy ? ", leaving out the plugin the switches decide" : ""}`, (t) => {
    const { engine, requests, homes, part, switches, at, runs, offSkill, saveCopy } = library(t);
    if (copy) saveCopy("test-first");
    const plugin = at("generated", "marketplace", "plugins", "pd-daily"), ledger = at("approvals.json");
    const blocked = { on: true };
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (blocked.on && String(to) === ledger && path.basename(String(from)).startsWith(".plugin-backup-")) throw new Error("could not put back approvals.json");
      return rename(from, to);
    });
    assert.throws(() => withPluginWrites(homes.packdeck, () => {
      const next = at("next-plugin"), empty = at("next-ledger.json");
      fs.cpSync(plugin, next, { recursive: true });
      replacePluginPath(plugin, next, { expected: writeDigest(plugin) });
      fs.writeFileSync(empty, JSON.stringify({ version: 1, approvals: [] }));
      replacePluginPath(ledger, empty, { expected: writeDigest(ledger) });
      throw new Error("a later step failed");
    }), /could not put back approvals\.json/);
    engine.denyPart(part("Stop").id);
    blocked.on = false;
    fs.writeFileSync(switches, "{}\n");
    const shown = requests["packdeck.snapshot"]();
    assert.deepEqual([shown.switchesError, shown.profiles.length, shown.installed.length], [NOT_A_LIST, 2, 2]);
    assert.equal(fs.existsSync(at(".plugin-write.json")), false, "the interrupted write is finished");
    assert.deepEqual([fs.existsSync(plugin), runs("pd-daily"), offSkill("pd-daily")], [!copy, [], false]);
    const left = `Packdeck left ${plugin} out: ${NOT_A_LIST}, and the next switch writes it again`;
    assert.equal(engine.recoveryNotices().some((line) => line.includes(left)), copy);
    fs.writeFileSync(switches, "[]\n");
    engine.on("Review");
    assert.deepEqual([fs.existsSync(plugin), runs("pd-daily")], [true, []]);
  });
}

// VISION.md: "Failures are named, never guessed". Without the switches the list calls a skill Packdeck switched off one
// that something else switched off.
test("the command-line lists name the damaged file on the error output and keep their JSON", async (t) => {
  const { homes, switches } = library(t);
  const env = { ...process.env, PACKDECK_HOME: homes.packdeck, PACKDECK_CLAUDE_HOME: homes.claude, PACKDECK_CODEX_HOME: homes.codex, PACKDECK_GEMINI_HOME: homes.gemini, PACKDECK_GROK_HOME: homes.grok, PACKDECK_AGENTS_SKILLS: path.join(homes.packdeck, "..", "agents"), PACKDECK_GEMINI_SKILLS: path.join(homes.packdeck, "..", "gemini-skills"), PACKDECK_REGISTER_CLI: "0" };
  for (const [text, said] of [["[]\n", ""], ["{}\n", `${NOT_A_LIST}\n`]]) {
    fs.writeFileSync(switches, text);
    await Promise.all([["installed"], ["plugins", "list"]].map(async (command) => {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [path.join(import.meta.dirname, "..", "src", "cli.ts"), ...command, "--json"], { env });
      assert.deepEqual([stderr, Array.isArray(JSON.parse(stdout))], [said, true], `${command.join(" ")} on ${text}`);
    }));
  }
});

test("a change waits only for the file: once the list is back the same switch goes through", (t) => {
  const { engine, pack, switches } = library(t);
  const saved = fs.readFileSync(switches, "utf8");
  const names = () => [...new Set((JSON.parse(fs.readFileSync(switches, "utf8")) as SkillSwitch[]).map((item) => item.name))];
  assert.deepEqual(names(), ["release-notes", "sql-review"]);
  fs.writeFileSync(switches, "{}\n");
  assert.throws(() => engine.skillSwitch("sql-review", true, pack.id), { message: NOT_A_LIST });
  fs.writeFileSync(switches, saved);
  engine.skillSwitch("sql-review", true, pack.id);
  assert.deepEqual(names(), ["release-notes"]);
});

test("the parts list says it cannot work out a plugin only for a profile holding a saved copy, whose agents the switches choose", (t) => {
  const { engine, pack, switches, saveCopy } = library(t);
  saveCopy("test-first");
  engine.createProfile("Writing");
  engine.addToProfile("Writing", pack.id, "sql-review");
  const unknown = () => engine.parts().filter((item) => item.kind === "unknown").map((item) => item.id);
  assert.deepEqual(unknown(), []);
  fs.writeFileSync(switches, "{}\n");
  assert.deepEqual(unknown().filter((id) => id.includes("cannot work out")), ["Daily", "Review"].map((name) => `what Packdeck writes for ${name}, which it cannot work out (${NOT_A_LIST})`));
});
