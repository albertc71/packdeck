// Intent: the report that {} in switches.json left the desktop window blank until a restart, and the ask that such a
// file shows a named error while the rest of the window stays usable. VISION.md: "When a file cannot be read or matched
// to Packdeck's record, Packdeck leaves it alone and says so."
// Rule 1 (bounded check): whatever switches.json holds, the window gets switches it can draw - the file's own when it is
//   a list of skill switches, otherwise none and an error naming the file - and everything else as it is without them.
// Rule 2 (bounded check): while switches.json is no such list, no change replaces it or an agent's settings.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import type { SkillSwitch } from "../src/types.ts";
import { scratchFolder } from "./scratch-folder.ts";

const NOT_A_LIST = "switches.json is not a list of skill switches; fix or remove it in the Packdeck folder";
const NOT_JSON = "switches.json is not valid JSON; fix or remove it in the Packdeck folder";

const entry = { packId: "installed:claude", name: "release-notes", harness: "claude", relativePath: "release-notes", enabled: false } as const;
const { harness: _harness, relativePath: _path, ...legacy } = entry;
const without = (field: "packId" | "name") => Object.fromEntries(Object.entries(entry).filter(([name]) => name !== field));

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
  // Every file below the scratch home with what it holds, or where it leads.
  const files = (folder = root, found = new Map<string, string>()) => {
    for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, item.name);
      if (item.isDirectory()) files(file, found);
      else found.set(file, item.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file, "base64"));
    }
    return found;
  };
  return { engine, requests: createPanelRequests(engine), pack, part, hook, switches, at, files, claudeSettings };
}

test("bounded check: the window gets the switches of a readable list, and for anything else none, the reason and the whole library", (t) => {
  const { engine, requests, switches } = library(t);
  // rest is what the window shows besides the switches, the error and the warning that repeats it, for which the
  // duplicate check no longer reads as clean.
  const read = (text: string) => {
    fs.writeFileSync(switches, text);
    const { switches: list, switchesError, dedupe, ...rest } = requests["packdeck.snapshot"]();
    const { warnings, clean, ...duplicates } = dedupe;
    return { list, switchesError, warnings, clean, rest: { ...rest, duplicates } };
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
    assert.deepEqual([shown.list, shown.switchesError, shown.warnings, shown.clean], [value, undefined, [], true], what);
  }

  const empty = read("[]").rest;
  assert.deepEqual(empty.installed.map((item) => item.name), ["code-review", "release-notes"]);
  assert.deepEqual([empty.profiles.length, empty.hooks.length, empty.mcpServers.length], [2, 3, 1]);
  for (const [what, text, error] of damaged) {
    const shown = read(text);
    assert.deepEqual([shown.list, shown.switchesError, shown.clean], [[], error, false], what);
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

test("bounded check: no change replaces a switches.json that is not a list, and each names it", (t) => {
  const { engine, pack, part, hook, switches, at, files, claudeSettings } = library(t);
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
  const yeses = fs.readFileSync(at("approvals.json"), "utf8");
  const settings = fs.readFileSync(claudeSettings, "utf8");
  for (const [what, text, error] of damaged) {
    fs.writeFileSync(switches, text);
    const before = files();
    for (const [change, run] of Object.entries(refused)) {
      assert.throws(run, (thrown: Error) => thrown.message.includes(error), `${what}: ${change}`);
      assert.deepEqual(files(), before, `${what}: ${change} leaves every file as it was`);
    }

    // Taking a yes back goes through on record whatever else fails, and says what it could not do.
    const { effects } = engine.denyPart(allowed.id);
    assert.ok(effects.some((line) => line.includes(error)), what);
    assert.deepEqual(JSON.parse(fs.readFileSync(at("approvals.json"), "utf8")).approvals, [], what);
    assert.equal(hook("Stop").approvalStatus, "still-active", what);
    fs.writeFileSync(at("approvals.json"), yeses);
    assert.throws(() => engine.restore(), (thrown: Error) => /^every yes for hooks and tool servers was taken back, but Packdeck could not read its skill switches/.test(thrown.message) && thrown.message.includes(error), what);
    fs.writeFileSync(at("approvals.json"), yeses);
    assert.deepEqual(files(), before, `${what}: neither changes anything besides the yes`);
  }
  assert.equal(fs.readFileSync(claudeSettings, "utf8"), settings);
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
  const { engine, pack, switches, at } = library(t);
  const file = at("library", "team", "pack.json");
  // As a save of an improved skill leaves it: off for every agent until one is switched on.
  fs.writeFileSync(file, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), disabledOnSave: ["test-first"] }, null, 2)}\n`);
  engine.skillSwitch("test-first", true, pack.id);
  engine.createProfile("Writing");
  engine.addToProfile("Writing", pack.id, "sql-review");
  const unknown = () => engine.parts().filter((item) => item.kind === "unknown").map((item) => item.id);
  assert.deepEqual(unknown(), []);
  fs.writeFileSync(switches, "{}\n");
  assert.deepEqual(unknown().filter((id) => id.includes("cannot work out")), ["Daily", "Review"].map((name) => `what Packdeck writes for ${name}, which it cannot work out (${NOT_A_LIST})`));
});
