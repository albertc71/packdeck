// Intent: the ask that a profiles.json or state.json that is valid JSON of the wrong kind shows an error naming the file
// while the rest of the window stays usable. VISION.md: "When a file cannot be read or matched to Packdeck's record,
// Packdeck leaves it alone and says so."
// Rule 1 (bounded check): whatever the two files hold, the window gets profiles it can draw - the file's own when it is a
//   list of profiles, otherwise none - with an error naming each file that is not what Packdeck saves there, and the rest
//   of the library as the whole file shows it. A file holding null has nothing saved in it and is no damage. An approved
//   pack server is never called inactive while profiles cannot be read. Both it and an agent's own server of the same
//   name in that agent show the uncertainty. Nor is a pack's hook that an agent's settings run too then called not
//   loaded, or its second run left out. Drawing it writes nothing.
// Rule 2 (bounded check): while either file is damaged, a change that needs it stops naming it with every file as it was,
//   and a change that does not need it goes through and leaves the damaged file as it is.
// Rule 3 (bounded check): whatever the two files hold, a yes taken back leaves approvals.json, and every generated plugin
//   and agent's copy that still holds the part is named, and no other copy or part is blamed. docs/plugin-parts.md: "A
//   yes taken back is withdrawn from approvals.json first and then leaves every generated plugin; when writing them or
//   refreshing the agents' own copies fails, the copies still holding the part are named."
// Bound: a file with every field Packdeck saves, with each value swapped for every other kind of JSON value and each
//   field left out, and texts that are no JSON. The error and a refused switch are checked on every damage. A damaged file
//   reads the same whatever is wrong inside it, so every view and change is checked on each damage of the file as a whole.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { antigravitySwitchPreview } from "../src/apply.ts";
import { computeBlindSpots } from "../src/blind-spots.ts";
import { codexCommandSkills } from "../src/commands.ts";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import type { LoadoutWarning } from "../src/loadout.ts";
import { antigravityPluginStates } from "../src/native-plugins.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { replacePluginPath, withPluginWrites, writeDigest } from "../src/plugin-writes.ts";
import type { AgentRecord, Profile, SlashCommandRecord, StateFile } from "../src/types.ts";
import { ACTIVE_UNKNOWN, furtherStateLabels } from "../desktop/src/panel/hub-shared.ts";
import { agentEntry, commandEntry, filterOptions, NO_FILTERS } from "../desktop/src/panel/library-model.ts";
import { resolveMcpConfigScope, resolveMcpConfigState } from "../desktop/src/panel/mcp-guidance.ts";
import { agents as agentCommands } from "./agent-commands.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { except, hookedLibrary } from "./hooked-library.ts";

const ADVICE = "fix it or put back a working copy in the Packdeck folder";
type Name = "profiles.json" | "state.json";
type Damage = [what: string, text: string, error: string];
// Damaged as a whole, not in one value inside it.
const whole = ([what]: Damage) => /^(?:not JSON|the file is)/.test(what);

// One saved file with every field Packdeck has ever saved there.
const profiles: Profile[] = [{
  name: "Daily", on: true, members: [
    { packId: "team" },
    { packId: "team", skillName: "test-first", relativePath: "skills/test-first" },
    { packId: "team", kind: "hook", memberId: "team:.:hook:Stop:0:0", memberName: "check.sh" },
  ],
}];
const digest = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const state: StateFile = {
  version: 1,
  files: {
    "/home/dev/.codex/config.toml": {
      path: "/home/dev/.codex/config.toml", backup: "backups/codex-config.toml", created: false, emptyOriginal: "\n",
      original: { lastTable: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", ending: "\n" },
      entries: [{ pointer: "plugins.pd-daily@packdeck.enabled", before: "", wrote: "true", undoHeld: true, restoreIfUnchanged: true }],
      codexInstalls: ["pd-daily@packdeck"], codexCopies: { "pd-daily@packdeck": "66306:1441" }, agent: "codex",
    },
  },
  takeovers: [{ agent: "claude", pluginId: "team@team", packId: "team" }],
  antigravityCopies: { "/home/dev/.gemini/plugins/pd-old": digest, "/home/dev/.gemini/plugins/pd-daily": { identity: "66306:1442", hash: digest } },
  agentHomes: { codex: ["/home/dev/.codex"], gemini: ["/home/dev/.gemini"], grok: ["/home/dev/.grok"], claude: ["/home/dev/.claude"] },
  grokPlugins: { "/home/dev/.grok/plugins/pd-daily": { identity: "66306:1443", hash: digest } },
  installedCopies: [{
    kind: "skill", name: "code-review", root: "claude", path: "/home/dev/.claude/skills/code-review",
    realPath: "/home/dev/.claude/skills/code-review", sha256: digest, loadedBy: ["claude"],
  }],
};

// The fields a file may leave out: those added after the first version. Every other field is needed, and so are a
// takeover's own three.
const later: Record<Name, string[]> = {
  "profiles.json": ["skillName", "relativePath", "kind", "memberId", "memberName"],
  "state.json": ["wrote", "undoHeld", "restoreIfUnchanged", "emptyOriginal", "original", "codexInstalls", "codexCopies", "agent", "antigravityCopies", "agentHomes", "codex", "gemini", "grok", "claude", "grokPlugins", "installedCopies"],
};
// Kinds a value may also be: the version is not read, a backup is null for a file Packdeck made, a flag may be off, and an
// Antigravity copy was once a bare hash.
const alsoRead = (at: string[], kind: string) => at.join() === "version" || (at.at(-1) === "backup" && kind === "null") || (at.length === 2 && at[0] === "antigravityCopies" && kind === "text");

const kindOf = (value: unknown) => value === null ? "null" : Array.isArray(value) ? "a list" : { object: "an object", boolean: "true", number: "a number", string: "text" }[typeof value as string]!;
type Node = [at: string[], value: unknown];
const nodes = (value: unknown, at: string[] = []): Node[] => [[at, value], ...(typeof value === "object" && value !== null ? Object.entries(value).flatMap(([key, item]) => nodes(item, [...at, key])) : [])];
const changed = (file: unknown, at: string[], change: (parent: Record<string, unknown>, key: string) => void) => {
  const copy = structuredClone(file) as Record<string, unknown>;
  change(at.slice(0, -1).reduce((parent, key) => parent[key] as Record<string, unknown>, copy), at.at(-1)!);
  return JSON.stringify(copy);
};

// Every value in the file swapped for each other kind of JSON value, and every field left out, split by whether the file
// still reads; and texts that are no JSON.
function cases(name: Name, file: unknown, what: string): { damaged: Damage[]; readable: Array<[string, string]> } {
  const damaged: Damage[] = ["", "{", JSON.stringify(file).slice(0, -1), `<<<<<<< HEAD\n${JSON.stringify(file)}\n=======\n[]\n>>>>>>> laptop\n`]
    .map((text) => [`not JSON: ${text.slice(0, 20)}`, text, `${name} is not valid JSON; ${ADVICE}`]);
  const readable: Array<[string, string]> = [["as saved", JSON.stringify(file)]];
  const add = (reads: boolean, label: string, text: string) => reads ? readable.push([label, text]) : damaged.push([label, text, `${name} is not ${what}; ${ADVICE}`]);
  for (const [at, value] of nodes(file)) {
    const field = at.at(-1), optional = field !== undefined && at[0] !== "takeovers" && later[name].includes(field);
    for (const [kind, other] of except(kindOf(value))) {
      if (field === undefined) add(kind === "null", `the file is ${kind}`, JSON.stringify(other));
      else add(alsoRead(at, kind), `${at.join(".")} is ${kind}`, changed(file, at, (parent, key) => { parent[key] = other; }));
    }
    // A list's or a record's own items are no fields: leaving one out is another good file.
    const item = field === undefined || /^\d+$/.test(field) || ["files", "codexCopies", "antigravityCopies", "grokPlugins"].includes(at.at(-2) ?? "");
    if (!item) add(optional || field === "version", `no ${at.join(".")}`, changed(file, at, (parent, key) => { delete parent[key]; }));
  }
  return { damaged, readable };
}
const both: Array<{ name: Name; field: "profilesError" | "stateError"; damaged: Damage[]; readable: Array<[string, string]> }> = [
  { name: "profiles.json", field: "profilesError", ...cases("profiles.json", profiles, "a list of profiles") },
  { name: "state.json", field: "stateError", ...cases("state.json", state, "a record of changed agent settings") },
];
both[0].damaged.push(["the file is an object holding the list", JSON.stringify({ profiles }), `profiles.json is not a list of profiles; ${ADVICE}`]);
both[1].damaged.push(["the file is an empty object", "{}", `state.json is not a record of changed agent settings; ${ADVICE}`]);

function library(t: TestContext) {
  const made = hookedLibrary(t);
  const { homes, engine } = made;
  fs.mkdirSync(path.join(homes.claude, "agents"));
  fs.writeFileSync(path.join(homes.claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews a change before it is merged\n---\n\nRead the whole diff first.\n");
  fs.mkdirSync(path.join(homes.claude, "commands"));
  fs.writeFileSync(path.join(homes.claude, "commands", "ship.md"), "---\ndescription: Prepares a release\n---\n\nRun the checks, then tag the release.\n");
  // Codex has a tool server by the name of the pack's own.
  fs.appendFileSync(path.join(homes.codex, "config.toml"), '\n[mcp_servers.tickets]\ncommand = "tickets"\n');
  engine.setAskPanel("dock");
  return made;
}

// What a text about an approved tool server says of it.
const says = (text: string) => /profiles (?:not|could not be) read|could not read your profiles/i.test(text) ? "unknown" : /inactive|not active|not in use|not present|not placed/i.test(text) ? "inactive" : "active";

for (const { name, field, damaged, readable } of both) {
  test(`bounded check: whatever ${name} holds, the window gets the rest of the library, and a damaged one is named`, (t) => {
    const { engine, requests, pack, at, files } = library(t);
    const { id: ticketsId, approvalHash } = engine.mcpServers().find((item) => item.packId === pack.id)!;
    engine.allowPart(ticketsId, approvalHash!);
    const file = at(name), other = field === "profilesError" ? "stateError" : "profilesError";
    // rest is the library itself: everything besides the profiles, potential clashes across off profiles, the errors, the
    // two checks of the agents' copies, which then have nothing to compare a copy with and say so, who switched a skill off
    // in Grok Build's settings, which only state.json tells, the pack's tool server, which activity tells as the list and as
    // its own page have it, and the skills each agent loads, which the profiles' own copies are part of.
    const read = () => {
      const { profiles: list, profilesError, stateError, bindings, bindingsError, dedupe, grokSkillsOff, mcpServers, skillsLoaded, allClashes, ...rest } = requests["packdeck.snapshot"]();
      const { warnings, clean, fixRefused, grokFallbacks, ...duplicates } = dedupe;
      const parts = rest.partSummaries.filter((item) => item.kind !== "unknown"), unchecked = rest.partSummaries.filter((item) => item.kind === "unknown").map((item) => item.id);
      const installed = mcpServers.find((server) => server.sourceKind === "installed" && server.name === "tickets")!;
      const servers = mcpServers.map((server) => server.id === ticketsId ? ticketsId : server === installed ? { ...server, duplicateStatus: undefined } : server);
      const tickets = mcpServers.find((item) => item.id === ticketsId)!, opened = engine.readMcpServer(ticketsId).mcp;
      const activity = [tickets, { ...opened, duplicateStatus: tickets.duplicateStatus }].map((server) =>
        [furtherStateLabels(server)[0], resolveMcpConfigState(server).detail, resolveMcpConfigScope(server).detail, server.duplicateStatus.detail!].map(says));
      return { list, profilesError, stateError, bindings, bindingsError, warnings, clean, fixRefused, grokFallbacks, unchecked, activity, installedTickets: installed.duplicateStatus, skillsLoaded, allClashes, rest: { ...rest, mcpServers: servers, partSummaries: parts, duplicates, grokSkillsOff: grokSkillsOff.map((item) => item.name) } };
    };
    const saved = read();
    assert.deepEqual([saved.list.map((profile) => profile.name), saved.profilesError, saved.stateError, saved.warnings, saved.fixRefused], [["Daily", "Review"], undefined, undefined, [], false]);
    assert.deepEqual([saved.rest.installed.map((item) => item.name), saved.rest.hooks.length, saved.rest.mcpServers.length, saved.rest.subagents.length], [["code-review", "release-notes"], 3, 3, 1]);
    assert.deepEqual(saved.allClashes, [{ name: "test-first", profiles: ["Daily", "Review"] }]);
    const every = (word: string) => [Array(4).fill(word), Array(4).fill(word)];
    assert.deepEqual(saved.activity, every("active"));
    assert.ok(saved.skillsLoaded?.claude.includes("test-first"), "the profile that is on gives Claude Code the pack's skill");

    for (const [what, text] of readable) {
      fs.writeFileSync(file, text);
      const shown = read();
      assert.deepEqual([shown.profilesError, shown.stateError, shown.warnings.filter((warning) => warning.path === file)], [undefined, undefined, []], what);
      if (name === "profiles.json") assert.deepEqual(shown.list, JSON.parse(text) ?? [], what);
    }

    for (const [what, text, error] of damaged) {
      fs.writeFileSync(file, text);
      const status = engine.status();
      assert.deepEqual([status[field], status[other], status.profiles.length], [error, undefined, name === "profiles.json" ? 0 : 2], what);
    }
    for (const [what, text, error] of damaged.filter(whole)) {
      fs.writeFileSync(file, text);
      const before = files();
      const shown = read();
      assert.deepEqual([shown[field], shown[other], shown.clean, shown.fixRefused], [error, undefined, false, true], what);
      assert.deepEqual(shown.warnings, [{ code: "unreadable-path", path: file, message: error }], what);
      assert.deepEqual(shown.list.map((profile) => profile.name), name === "profiles.json" ? [] : ["Daily", "Review"], what);
      assert.equal(shown.bindingsError, name === "profiles.json" ? error : undefined, what);
      assert.deepEqual(shown.rest, saved.rest, what);
      assert.deepEqual(shown.allClashes, name === "profiles.json" ? [] : saved.allClashes, what);
      assert.deepEqual(shown.skillsLoaded, name === "profiles.json" ? undefined : saved.skillsLoaded, what);
      assert.deepEqual(shown.activity, every(name === "profiles.json" ? "unknown" : "active"), what);
      if (name === "profiles.json") {
        assert.equal(shown.installedTickets.status, "shadowed", what);
        assert.deepEqual(shown.installedTickets.harnesses, ["codex"], what);
        assert.match(shown.installedTickets.detail ?? "", /could not read your profiles/, what);
      } else assert.deepEqual(shown.installedTickets, saved.installedTickets, what);
      assert.deepEqual(shown.grokFallbacks, [], what);
      const expectedUnchecked = (id: string) => id.includes(`cannot ${name === "profiles.json" ? "work out" : "look for"} (${error})`);
      assert.ok(shown.unchecked.some(expectedUnchecked), what);
      assert.deepEqual(shown.unchecked.filter((id) => !expectedUnchecked(id)), [], `${what}: snapshot.partSummaries blames no uncompared copy`);
      const partUnknown = engine.parts().filter((item) => item.kind === "unknown").map((item) => item.id);
      assert.ok(partUnknown.some(expectedUnchecked), `${what}: engine.parts() names the unread file`);
      assert.deepEqual(partUnknown.filter((id) => !expectedUnchecked(id)), [], `${what}: engine.parts() blames no uncompared copy`);
      const tray = requests["packdeck.tray.state"]();
      assert.deepEqual([tray.profiles.length, tray.profilesError], name === "profiles.json" ? [0, error] : [2, undefined], what);
      assert.deepEqual(engine.loadout().warnings.filter((warning) => warning.path === file), [{ path: file, scope: "library", message: error }], what);
      assert.ok(requests["packdeck.plugins.list"]().some((item) => item.id === "pack:team"), what);
      assert.deepEqual(files(), before, `${what}: drawing the window writes nothing`);
    }

    fs.rmSync(file);
    fs.mkdirSync(file);
    assert.match(read()[field]!, new RegExp(`^${name.replace(".", "\\.")} could not be read \\(E[A-Z]+\\); ${ADVICE}$`));
  });

  test(`bounded check: a pack's hook that an agent's settings run too is never called not loaded, nor its second run left out, on a guess (${name})`, (t) => {
    const { engine, homes, at, settingsRunStop, part, claudeSettings } = library(t);
    settingsRunStop();
    const file = at(name), grokConfig = path.join(homes.grok, "config.toml"), agents = ["claude", "grok"];
    const marks = () => engine.hooks().filter((hook) => hook.event === "Stop").map(({ sourceKind, duplicateStatus: { status, harnesses } }) => [sourceKind, status, harnesses]);
    const pair = (own: string, pack: string) => [["installed", own, own === "unique" ? undefined : agents], ["library", pack, agents]];
    const possible = pair("possible-duplicate", "possible-duplicate");
    if (name === "profiles.json") {
      // Taking the yes back cannot refresh these plugins without the profiles. The parts list alone does not say which script remains.
      const saved = fs.readFileSync(file), ledger = fs.readFileSync(at("approvals.json")), stop = part("Stop");
      const generated = at("generated", "marketplace", "plugins", "pd-daily"), grok = path.join(homes.grok, "plugins", "pd-daily");
      const copies = [generated, grok].map((folder) => path.join(folder, "hooks", "hooks.json"));
      const commands = () => copies.map((copy) => fs.readFileSync(copy, "utf8"));
      const original = commands();
      for (const [what, text] of damaged.filter(whole)) {
        fs.writeFileSync(file, text);
        assert.deepEqual(marks(), possible, `${what}: approved`);
        engine.denyPart(stop.id);
        assert.deepEqual(commands(), original, what);
        assert.deepEqual(marks(), possible, `${what}: withdrawn with both copies retained`);
        fs.writeFileSync(copies[1], original[1].replace("check.sh", "older.sh"));
        assert.deepEqual(marks(), ["installed", "library"].map((kind) => [kind, "possible-duplicate", ["claude"]]), `${what}: only Claude Code still matches`);
        fs.writeFileSync(copies[1], original[1]);
        fs.writeFileSync(at("approvals.json"), ledger);
      }
      // Codex reads its installed copy, not the generated one. A stale parts list there must not count a different event.
      const codex = path.join(homes.codex, "plugins", "cache", "packdeck", "pd-daily", "0.0.0");
      const settings = path.join(homes.codex, "hooks.json"), hooks = path.join(codex, "hooks", "codex-hooks.json");
      fs.writeFileSync(file, "{}");
      fs.cpSync(generated, codex, { recursive: true });
      fs.writeFileSync(settings, JSON.stringify({ hooks: { Stop: JSON.parse(fs.readFileSync(claudeSettings, "utf8")).hooks.Stop } }));
      engine.denyPart(stop.id);
      assert.deepEqual(marks(), [possible[0], ["installed", "possible-duplicate", ["codex"]], ["library", "possible-duplicate", ["claude", "codex", "grok"]]]);
      fs.writeFileSync(hooks, fs.readFileSync(hooks, "utf8").replace('"Stop"', '"SessionStart"'));
      assert.deepEqual(marks(), [possible[0], ["installed", "unique", undefined], possible[1]]);
      fs.rmSync(settings);
      fs.rmSync(codex, { recursive: true });
      fs.writeFileSync(at("approvals.json"), ledger);
      fs.writeFileSync(file, saved);
    }
    const moments: Array<[string, () => void, unknown]> = [
      ["the plugin holds the hook", () => {}, pair("active-duplicate", "active-duplicate")],
      ["Grok Build's own list no longer names the plugin", () => fs.writeFileSync(grokConfig, fs.readFileSync(grokConfig, "utf8").replace('enabled = ["pd-daily"]', "enabled = []")), pair("active-duplicate", "active-duplicate")],
      ["the plugin leaves the hook out", () => engine.dedupe({ fix: true }), pair("unique", "inactive-duplicate")],
    ];
    for (const [moment, reach, whenRead] of moments) {
      reach();
      const saved = fs.readFileSync(file, "utf8");
      assert.deepEqual(marks(), whenRead, moment);
      for (const [what, text] of damaged.filter(whole)) {
        fs.writeFileSync(file, text);
        assert.deepEqual(marks(), name === "profiles.json" ? possible : whenRead, `${moment}: ${what}`);
      }
      fs.writeFileSync(file, saved);
    }
  });

  test(`bounded check: while ${name} is damaged the window opens and offers Deduplicate on no hook, as it would refuse`, (t) => {
    const { root, homes, at, settingsRunStop, part } = library(t);
    settingsRunStop();
    const command = path.join(homes.claude, "hooks", "check.sh");
    const own = (file: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } }));
    };
    own(path.join(homes.grok, "hooks", "own.json"));
    const file = at(name), refused: { agent?: string } = {};
    const open = (commands: boolean) => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: commands, runner: agentCommands(homes, refused, []) });
    const check = (opened: ReturnType<typeof open>, where: string, rows: string[]) => {
      const snapshot = createPanelRequests(opened)["packdeck.snapshot"];
      const offers = () => snapshot().hooks.filter((hook) => hook.canDeduplicate).map((hook) => hook.rootId);
      const saved = fs.readFileSync(file);
      assert.deepEqual(offers(), rows, where);
      for (const [what, text, error] of damaged.filter(whole)) {
        fs.writeFileSync(file, text);
        assert.deepEqual(offers(), [], `${where}: ${what}`);
        assert.throws(() => opened.dedupe({ fix: true }), (thrown: Error) => thrown.message.includes(error), `${where}: ${what}`);
      }
      fs.writeFileSync(file, saved);
    };
    for (const commands of [false, true]) check(open(commands), `agent commands ${commands ? "on" : "off"}`, ["claude", "grok", "library:team"]);

    // Codex keeps the copy it installed when it refuses the new one, so that copy still runs a hook whose yes is gone.
    const opened = open(true);
    opened.on("Daily");
    for (const settings of ["hooks.json", path.join("hooks", "extra.json")]) own(path.join(homes.codex, settings));
    refused.agent = "codex";
    opened.denyPart(part("Stop").id);
    check(opened, "a copy Codex kept", ["codex", "codex", "library:team"]);
  });

  test(`bounded check: no change replaces a damaged ${name}, each that needs it names it, and a yes taken back is off the record`, (t) => {
    const { root, engine, requests, homes, pack, part, at, runs, files } = library(t);
    const allowed = part("Stop"), asked = part("PreToolUse");
    const extra = path.join(root, "work", "extra");
    fs.mkdirSync(path.join(extra, "skills", "changelog"), { recursive: true });
    fs.writeFileSync(path.join(extra, "skills", "changelog", "SKILL.md"), "---\nname: changelog\ndescription: Keeps the changelog\n---\n\nOne line for each change.\n");
    const lost = path.join(root, "work", "lost");
    fs.cpSync(extra, lost, { recursive: true });
    const lostFiles = at("library", engine.add(lost).id, "files");
    fs.rmSync(lostFiles, { recursive: true });
    const setup = requests["packdeck.profile.export"]({});
    // Cursor has no setting for a skill, so a switch moves the skill's folder; Grok Build reads the folder too and has one.
    const cursorSkills = path.join(homes.cursor, "skills");
    for (const [skill, use] of [["incident-report", "Writes up an incident from its timeline"], ["api-changelog", "Lists the API changes since the last release"]]) {
      fs.mkdirSync(path.join(cursorSkills, skill), { recursive: true });
      fs.writeFileSync(path.join(cursorSkills, skill, "SKILL.md"), `---\nname: ${skill}\ndescription: ${use}\n---\n\nRead the project's instructions first.\n`);
    }
    engine.scan();
    const moved = (skill: string, enabled: boolean) => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: skill, enabled });
    moved("api-changelog", false);
    assert.deepEqual(fs.readdirSync(cursorSkills), ["incident-report"]);
    const settings: Record<string, () => unknown> = {
      "a library skill off": () => engine.skillSwitch("test-first", false, pack.id),
      "a library skill on": () => engine.skillSwitch("sql-review", true, pack.id),
      "a library pack off": () => engine.packSwitch(pack.id, false),
      "every pack off": () => engine.allPacksOff(),
      "an agent's skill off": () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: false }),
      "an agent's skill on": () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "release-notes", enabled: true }),
      "a skill off whose folder moves away": () => moved("incident-report", false),
      "a skill on whose folder moves back": () => moved("api-changelog", true),
      "a profile off": () => engine.off("Daily"),
      "a profile on": () => engine.on("Review"),
      "one profile in place of the others": () => engine.useProfile("Review", { exclusive: true }),
      "every profile off": () => engine.allProfilesOff(),
      "a skill added to a profile that is on": () => engine.addToProfile("Daily", "installed:claude", "code-review"),
      "a skill taken out of a profile": () => engine.removeFromProfile("Review", pack.id, "test-first"),
      "a yes for a hook": () => engine.allowPart(asked.id, asked.hash),
      "a hook switched on with a yes": () => engine.toggleHook(asked.id, true, undefined, asked.hash),
      "a profile switched by a change set": () => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: false }] }),
      "one switch for skills with the same name": () => engine.setSingleSkillSwitch(true),
      "how Grok Build is kept from loading a skill twice": () => engine.setGrokDedupeMode("disable-compat"),
      "duplicates fixed": () => engine.dedupe({ fix: true }),
    };
    const packs: Record<string, () => unknown> = {
      "a new profile": () => engine.createProfile("Writing"),
      "a profile copied": () => engine.duplicateProfile("Review", "Checks"),
      "a skill added to a profile that is off": () => engine.addToProfile("Checks", pack.id, "sql-review"),
      "a profile renamed": () => engine.renameProfile("Checks", "Reading"),
      "a profile deleted": () => engine.deleteProfile("Reading"),
      "the current setup looked at for a profile": () => engine.previewCurrentStateProfile(),
      "profiles exported": () => requests["packdeck.profile.export"]({}),
      "profiles imported": () => requests["packdeck.profile.import.preview"]({ json: JSON.stringify(setup.bundle) }),
      "a folder bound to a profile": () => engine.bindFolder(path.join(root, "work"), "Daily"),
      "a pack added": () => engine.add(extra),
      "a pack whose files were deleted added again": () => { engine.add(lost); assert.ok(fs.existsSync(lostFiles)); },
    };
    const stops = { ...settings, ...(name === "profiles.json" ? { ...packs, "a pack removed": () => engine.removePack(pack.id) } : {}) };
    const file = at(name), saved = fs.readFileSync(file, "utf8"), ledger = fs.readFileSync(at("approvals.json"), "utf8");
    const yeses = () => (JSON.parse(fs.readFileSync(at("approvals.json"), "utf8")) as { approvals: unknown[] }).approvals.length;
    // What taking a yes back may write besides the ledger: the generated plugins and Packdeck's record of them.
    const written = [at("approvals.json"), at("switch-receipts.json"), `${at("generated")}${path.sep}`, `${at("published")}${path.sep}`];
    const outside = (found: Map<string, string>) => new Map([...found].filter(([item]) => !written.some((place) => item.startsWith(place))));
    const copies = [at("generated", "marketplace", "plugins", "pd-daily"), path.join(homes.grok, "plugins", "pd-daily")];
    const holding = () => copies.map((folder) => path.join(folder, ".packdeck-parts.json")).filter((list) => fs.existsSync(list) && fs.readFileSync(list, "utf8").includes(allowed.id)).map((list) => path.dirname(list));

    const working = files();
    for (const [what, text, error] of damaged) {
      fs.writeFileSync(file, text);
      assert.throws(() => engine.off("Daily"), { message: error }, what);
      assert.deepEqual(files(), new Map([...working, [file, Buffer.from(text).toString("base64")]]), what);
    }
    for (const [what, text, error] of damaged.filter(whole)) {
      fs.writeFileSync(file, saved);
      if (yeses() === 0) engine.allowPart(allowed.id, allowed.hash);
      assert.deepEqual([yeses(), runs("pd-daily"), holding()], [1, ["Stop"], copies], what);
      fs.writeFileSync(file, text);
      const before = files();
      for (const [change, run] of Object.entries(stops)) {
        assert.throws(run, (thrown: Error) => thrown.message.includes(error), `${what}: ${change}`);
        assert.deepEqual(files(), before, `${what}: ${change} leaves every file as it was`);
      }

      const { effects } = engine.denyPart(allowed.id);
      assert.equal(yeses(), 0, what);
      assert.ok(effects.some((line) => line.includes(error)), what);
      assert.deepEqual(holding(), name === "profiles.json" ? copies : [copies[1]], what);
      for (const folder of holding()) assert.ok(effects.some((line) => line.startsWith(`${allowed.id} is still in ${folder};`)), `${what}: ${folder} is named`);
      assert.deepEqual(outside(files()), outside(before), `${what}: taking a yes back leaves every other file as it was`);

      fs.writeFileSync(at("approvals.json"), ledger);
      const denied = files();
      assert.throws(() => engine.restore(), (thrown: Error) => thrown.message.startsWith("every yes for hooks and tool servers was taken back, but Packdeck could not read its ") && thrown.message.includes(error), what);
      assert.equal(yeses(), 0, what);
      fs.writeFileSync(at("approvals.json"), ledger);
      assert.deepEqual(files(), denied, `${what}: Restore changes nothing besides the yes`);
      fs.writeFileSync(at("approvals.json"), JSON.stringify({ version: 1, approvals: [] }));
    }

    // The agents' own hooks, tool servers, subagents and commands, and Packdeck's own settings, need neither file.
    const hook = engine.hooks().find((item) => item.packId !== pack.id)!, server = engine.mcpServers()[0], agent = engine.agents().find((item) => item.name === "reviewer")!, command = engine.commands().find((item) => item.name === "ship")!;
    const goes: Record<string, () => unknown> = {
      "an agent's hook": () => { engine.toggleHook(hook.id, false); assert.ok(!fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8").includes("npm run lint")); engine.toggleHook(hook.id, true); },
      "an agent's tool server": () => { engine.toggleMcpServer(server.id, false); assert.match(fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8"), /enabled = false/); engine.toggleMcpServer(server.id, true); },
      "an agent's subagent": () => { engine.toggleAgent(agent.id, false); assert.ok(!fs.existsSync(path.join(homes.claude, "agents", "reviewer.md"))); engine.toggleAgent(agent.id, true); },
      "an agent's command": () => { engine.toggleCommand(command.id, false); assert.ok(!fs.existsSync(path.join(homes.claude, "commands", "ship.md"))); engine.toggleCommand(command.id, true); },
      // For Kimi Code alone only the folder moves, so the switch stands; it says the profiles' plugins were not written again.
      ...(name === "state.json" ? { "a skill off for an agent that only has its folder": () => {
        fs.mkdirSync(homes.kimi!, { recursive: true });
        const { effects } = engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", harness: "kimi", enabled: false });
        assert.ok(!fs.existsSync(path.join(homes.claude, "skills", "code-review")));
        assert.ok(effects.includes(`The switch went through, but Packdeck could not write the saved profiles again: ${damaged.at(-1)![2]}`), effects.join("\n"));
      } } : {}),
      "a tag": () => engine.setTags("team/test-first", ["tests"]),
      "a setting": () => engine.setAskPanel("studio"),
      ...(name === "state.json" ? packs : {}),
    };
    const [what, text] = damaged.at(-1)!;
    for (const [change, run] of Object.entries(goes)) {
      run();
      assert.equal(fs.readFileSync(file, "utf8"), text, `${what}: ${change} leaves ${name} as it is`);
    }

    // The change waits only for the file.
    fs.writeFileSync(file, saved);
    engine.off("Daily");
    assert.deepEqual(engine.status().profiles.filter((profile) => profile.on), []);
  });

  // Restore also uninstalls the profiles' plugins from Claude Code, with Claude Code's own command.
  test(`bounded check: Restore uninstalls nothing from Claude Code while ${name} is damaged`, (t) => {
    const { root, homes, at, files } = library(t);
    const sent: string[] = [];
    const runner = agentCommands(homes, {}, sent);
    for (const args of [["marketplace", "add"], ["install", "pd-daily"]]) runner.run("claude", ["plugin", ...args]);
    const list = path.join(homes.claude, "plugins", "installed_plugins.json");
    const listed = () => Object.keys((JSON.parse(fs.readFileSync(list, "utf8")) as { plugins: object }).plugins);
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: true, runner });
    const file = at(name), saved = fs.readFileSync(file, "utf8");
    const besidesTheYes = () => new Map([...files()].filter(([item]) => item !== at("approvals.json")));
    sent.length = 0;
    for (const [what, text, error] of damaged.filter(whole)) {
      fs.writeFileSync(file, text);
      const before = besidesTheYes();
      assert.throws(() => engine.restore(), (thrown: Error) => thrown.message.includes(error), what);
      assert.deepEqual([sent, listed()], [[], ["pd-daily@packdeck"]], what);
      assert.deepEqual(besidesTheYes(), before, what);
    }
    fs.writeFileSync(file, saved);
    engine.restore();
    assert.deepEqual([sent, listed()], [["claude uninstall pd-daily@packdeck"], []]);
  });

  // Of the agents' own skills only the Grok Build desktop app's are on, and with Grok Build terminal gone nothing but their folders moves.
  test(`bounded check: a switch of an agent's own skills and the library's together moves no folder while ${name} is damaged`, (t) => {
    const { engine, homes, pack, at, files } = library(t);
    fs.rmSync(homes.grok, { recursive: true });
    const cursorSkills = path.join(homes.cursor, "skills");
    fs.mkdirSync(path.join(cursorSkills, "incident-report"), { recursive: true });
    fs.writeFileSync(path.join(cursorSkills, "incident-report", "SKILL.md"), "---\nname: incident-report\ndescription: Writes up an incident from its timeline\n---\n\nRead the project's instructions first.\n");
    // Copied from the pack, so one switch by name takes both.
    const own = pack.skills.find((skill) => skill.name === "test-first")!;
    fs.cpSync(own.directory, path.join(cursorSkills, "test-first"), { recursive: true });
    engine.scan();
    // Disable installed:claude after homes.cursor exists, since Grok Build desktop also reads ~/.claude/skills.
    engine.packSwitch("installed:claude", false);
    const both = ["incident-report", "test-first"], file = at(name), saved = fs.readFileSync(file, "utf8");
    const there = () => fs.readdirSync(cursorSkills).sort();
    const refused = (change: string, run: () => unknown) => {
      for (const [what, text, error] of damaged.filter(whole)) {
        fs.writeFileSync(file, text);
        const before = files();
        assert.throws(run, (thrown: Error) => thrown.message.includes(error), `${what}: ${change}`);
        assert.deepEqual(files(), before, `${what}: ${change} leaves every file as it was`);
      }
      fs.writeFileSync(file, saved);
    };
    refused("every pack off", () => engine.allPacksOff());
    refused("a skill off by its name", () => engine.skillSwitch("test-first", false));
    assert.deepEqual(there(), both);
    engine.skillSwitch("test-first", false);
    assert.deepEqual(there(), ["incident-report"]);
    refused("a skill on by its name", () => engine.skillSwitch("test-first", true));
    engine.allPacksOff();
    assert.deepEqual(there(), []);
    engine.skillSwitch("test-first", true);
    assert.deepEqual(there(), ["test-first"]);

    // Without a skill of the library in it, the switch does not need state.json.
    if (name === "state.json") {
      engine.off("Daily");
      for (const profile of ["Daily", "Review"]) engine.deleteProfile(profile);
      // Restore keeps the record of a missing agent folder Packdeck wrote to (README, Skills), so recreate Grok Build's
      // folder with a file while restoring and remove it again to test the switch without Grok Build terminal.
      fs.mkdirSync(homes.grok, { recursive: true });
      fs.writeFileSync(path.join(homes.grok, "config.toml"), "");
      engine.restore();
      engine.removePack(pack.id);
      fs.rmSync(homes.grok, { recursive: true });
      engine.packSwitch("installed:claude", false);
      assert.deepEqual(there(), both);
      const [, text] = damaged.at(-1)!;
      fs.writeFileSync(file, text);
      engine.allPacksOff();
      assert.deepEqual([there(), fs.readFileSync(file, "utf8")], [[], text]);
    }
  });

  // VISION.md: "Failures are named, never guessed".
  test(`the commands that print what needs ${name} name a damaged one on the error output and keep their JSON`, async (t) => {
    const { engine, homes, root, at } = library(t);
    const env = { ...stripAgentEnv(), HOME: root, USERPROFILE: root, PACKDECK_HOME: homes.packdeck, PACKDECK_CLAUDE_HOME: homes.claude, PACKDECK_CODEX_HOME: homes.codex, PACKDECK_GEMINI_HOME: homes.gemini, PACKDECK_GROK_HOME: homes.grok, PACKDECK_AGENTS_SKILLS: at("..", "agents"), PACKDECK_GEMINI_SKILLS: at("..", "gemini-skills"), PACKDECK_REGISTER_CLI: "0" };
    const [, text, error] = damaged.at(-1)!;
    const own: Record<string, string> = {
      hooks: engine.hooks().find((item) => item.sourceKind === "installed")!.id, mcp: engine.mcpServers().find((item) => item.sourceKind === "installed")!.id,
      commands: engine.commands().find((item) => item.name === "ship")!.id, agents: engine.agents().find((item) => item.name === "reviewer")!.id,
    };
    // Grok Build's published copy needs state.json to establish ownership, even when the command itself is readable.
    if (name === "state.json") {
      engine.addToProfile("Daily", "installed:claude", undefined, undefined, { kind: "command", memberId: own.commands });
      assert.ok(engine.readCommand(own.commands).command.activeHarnesses?.includes("grok"));
    }
    const kinds = ["hooks", "mcp", "commands", ...(name === "state.json" ? ["agents"] : [])];
    const saved = fs.readFileSync(at(name), "utf8");
    const run = async (...command: string[]) => {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [path.join(import.meta.dirname, "..", "src", "cli.ts"), ...command, "--json"], { env });
      return [typeof JSON.parse(stdout), stderr.split("\n").filter((line) => line.startsWith(name))];
    };
    const prints = [["parts"], ...(name === "profiles.json" ? [["plugins", "list"]] : []), ...kinds.flatMap((kind) => [[kind, "list"], [kind, "read", own[kind]]])];
    for (const [content, said] of [[saved, []], [text, [error]]] as const) {
      fs.writeFileSync(at(name), content);
      await Promise.all(prints.map(async (command) => assert.deepEqual(await run(...command), ["object", said], `${command.join(" ")} on ${content.slice(0, 40)}`)));
    }
    // One at a time: each writes.
    const switches = kinds.flatMap((kind) => [[kind, "off", own[kind]], ...(["hooks", "agents"].includes(kind) ? [[kind, "on", own[kind], own[kind]]] : [])]);
    for (const command of switches) assert.deepEqual(await run(...command), ["object", [error]], command.join(" "));
  });

  test(`an interrupted write whose yes was taken back is finished on a damaged ${name}`, (t) => {
    const { engine, requests, homes, part, at, runs } = hookedLibrary(t);
    const plugin = at("generated", "marketplace", "plugins", "pd-daily"), ledger = at("approvals.json"), file = at(name);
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
    const saved = fs.readFileSync(file, "utf8"), [, text, error] = damaged.at(-1)!;
    fs.writeFileSync(file, text);
    const shown = requests["packdeck.snapshot"]();
    assert.deepEqual([shown[field], shown.installed.length], [error, 2]);
    assert.equal(fs.existsSync(at(".plugin-write.json")), false, "the interrupted write is finished");
    // Without the profiles Packdeck cannot tell what the plugin should hold, so it leaves the plugin out and says so.
    const out = name === "profiles.json";
    assert.deepEqual([fs.existsSync(plugin), runs("pd-daily")], [!out, []]);
    assert.equal(engine.recoveryNotices().some((line) => line.includes(`Packdeck left ${plugin} out: ${error}, and the next switch writes it again`)), out);
    assert.equal(fs.readFileSync(file, "utf8"), text);
    fs.writeFileSync(file, saved);
    engine.on("Review");
    assert.deepEqual([fs.existsSync(plugin), runs("pd-daily")], [true, []]);
  });
}

// VISION.md: "Failures are named, never guessed." The Library's rows of a pack's subagents and commands follow the profiles.
test("bounded check: a pack's subagent or command is neither on, off nor out of use in the Library while the profiles cannot be read (6 rows, every status filter)", () => {
  const made = { id: "team:review", name: "review", sourceKind: "library" as const, rootId: "team", packId: "team", relativePath: "review.md", sourceFile: "/packs/team/review.md",
    harnesses: ["claude" as const], states: [], quarantined: false, sha256: "a".repeat(64), duplicateStatus: { status: "unique" as const } };
  const agent = { ...made, agentKind: "markdown" } as AgentRecord;
  const command = (inUse: boolean) => ({ ...made, slashName: "/review", storage: "claude-command", ...(inUse ? { activeInProfiles: ["Daily"], activeHarnesses: ["claude"] } : {}) }) as SlashCommandRecord;
  for (const [known, text, hits] of [[undefined, "Profiles not read", []], [true, "On in a profile", ["on"]], [false, "Not in use", ["off"]]] as const) {
    for (const entry of [agentEntry(agent, [], {}, known), commandEntry(command(known === true), [], {}, known === undefined)]) {
      const { control } = entry;
      assert.ok(control.type === "fixed" && control.text === text, `${entry.kind}: ${JSON.stringify(control)}`);
      assert.equal(control.why === ACTIVE_UNKNOWN, known === undefined, entry.kind);
      const listed = filterOptions(entry.kind, [entry], NO_FILTERS, {}).status.filter(([, , matches]) => matches).map(([status]) => status);
      assert.deepEqual(listed, hits, `${entry.kind}, ${text}`);
    }
  }
});

// VISION.md: "Failures are named, never guessed." A copy Packdeck cannot check is said not to be checked: an approved part
// in it is not called one without a yes, nor is the person told to remove a plugin that never held the withdrawn part.
test("bounded check: without the profiles, a yes taken back names the copies holding that part and only says the others were not checked", (t) => {
  const { engine, homes, pack, part, at } = hookedLibrary(t);
  const server = engine.mcpServers().find((item) => item.packId === pack.id)!;
  engine.allowPart(server.id, server.approvalHash!);
  engine.createProfile("Tools");
  engine.addToProfile("Tools", pack.id, undefined, undefined, { kind: "mcp", memberId: server.id });
  engine.on("Tools");
  const own = (slug: string) => at("generated", "marketplace", "plugins", slug), grok = (slug: string) => path.join(homes.grok, "plugins", slug);
  // Review is off, so only Packdeck's own folder has a copy of its plugin.
  const hook = part("Stop"), held = [own("pd-daily"), grok("pd-daily")], others = [own("pd-review"), own("pd-tools"), grok("pd-tools")];
  const saved = fs.readFileSync(at("profiles.json"), "utf8"), ledger = fs.readFileSync(at("approvals.json"), "utf8");
  for (const [what, text, error] of both[0].damaged.filter(whole)) {
    fs.writeFileSync(at("profiles.json"), text);
    assert.deepEqual(engine.denyPart(hook.id).effects, [
      `Packdeck took the yes back, but could not refresh the agents' copies: ${error}`,
      ...held.map((folder) => `${hook.id} is still in ${folder}; remove that copy or reinstall the plugin there to take it out`),
      `Packdeck could not fully check ${[...held, ...others].join(", ")}: ${error}`,
    ], what);
    fs.writeFileSync(at("profiles.json"), saved);
    fs.writeFileSync(at("approvals.json"), ledger);
  }
});

test("no saved pack is dropped while the profiles that may hold it cannot be read", (t) => {
  const { engine, requests, homes, at } = hookedLibrary(t);
  engine.addToProfile("Review", "installed:claude", "code-review");
  const record = at("library", "installed--claude", "pack.json");
  assert.ok(fs.existsSync(record));
  fs.renameSync(path.join(homes.claude, "skills"), path.join(homes.claude, "skills-away"));
  fs.writeFileSync(at("profiles.json"), "[null]\n");
  requests["packdeck.snapshot"]();
  assert.ok(fs.existsSync(record));
});

// Intent: after a switch of a person's own hook, applyAfterHookSwitch reads profiles.json (and state.json via apply when
// a profile is on). On a damaged file the hook switch stands, the file keeps its bytes, and effects names the file,
// whichever way it is switched: by the command line, by the app's main switch or a selection, which name an agent but
// switch the hook for every agent that reads it, or by the app's switch for one agent, which asks about the others first.
test("switching an own hook off on a damaged profiles.json or state.json keeps the switch and names the file", (t) => {
  type Engine = ReturnType<typeof hookedLibrary>["engine"];
  type PublicHook = ReturnType<Engine["toggleHook"]>["hook"];
  const one = ({ hook, ...result }: ReturnType<Engine["toggleHook"]>) => ({ ...result, hooks: [hook] });
  const isOff = (hooks: PublicHook[], id: string) => hooks.find((hook) => hook.id === id)?.states.some((state) => state.harness === "claude" && state.status === "stashed");
  const ways: Record<string, (engine: Engine, id: string) => { changed: boolean; effects: Array<string | undefined>; hooks: PublicHook[] }> = {
    "command line": (engine, id) => one(engine.toggleHook(id, false, undefined, undefined, "named")),
    "command line, several": (engine, id) => engine.switchNamedHooks([id], false),
    "app, main switch": (engine, id) => one(engine.toggleHook(id, false, "claude")),
    "app, selection": (engine, id) => engine.toggleHooksMany([{ id, enabled: false, harness: "claude" }]),
    "app, one agent": (engine, id) => {
      const asked = engine.toggleHook(id, false, "claude", undefined, { askShared: true });
      assert.deepEqual([asked.changed, asked.needsConfirmation?.readers], [false, ["claude", "grok"]]);
      return one(engine.toggleHook(id, false, "claude", undefined, { askShared: true, confirmedReaders: ["claude", "grok"] }));
    },
    "app, selection for one agent": (engine, id) => {
      const item = { id, enabled: false, harness: "claude" as const };
      const asked = engine.toggleHooksMany([item], { askShared: true });
      assert.deepEqual([asked.changed, asked.needsConfirmation?.map((hook) => hook.readers)], [false, [["claude", "grok"]]]);
      return engine.toggleHooksMany([{ ...item, confirmedReaders: ["claude", "grok"] }], { askShared: true });
    },
  };
  for (const { name, damaged } of both) for (const [way, switchOff] of Object.entries(ways)) {
    const label = `${name}, ${way}`;
    const { engine, at, claudeSettings, settingsRunStop } = hookedLibrary(t);
    settingsRunStop();
    const own = engine.hooks({ sourceKind: "installed", harness: "claude" }).find((item) => item.sourceFile === claudeSettings && item.event === "Stop")!;
    const [, text, error] = damaged.at(-1)!;
    const file = at(name);
    fs.writeFileSync(file, text);
    const { changed, effects, hooks } = switchOff(engine, own.id);
    assert.deepEqual([changed, isOff(hooks, own.id)], [true, true], label);
    assert.equal(isOff(engine.hooks({ sourceKind: "installed", harness: "claude" }), own.id), true, label);
    assert.ok(effects.includes(`The switch went through, but Packdeck could not write the saved profiles again: ${error}`), `${label}: ${JSON.stringify(effects)}`);
    assert.equal(fs.readFileSync(file, "utf8"), text, label);
  }
});

// Intent: Loadout previews Antigravity copies only when a copy holds hooks, and blind-spots scans Codex profile command
// skills only when Codex is detected. Both read-only paths must name the damaged file and leave it intact.
test("loadout keeps working and names a damaged state.json when an Antigravity copy holds hooks", (t) => {
  const { engine, homes, at } = hookedLibrary(t);
  const hooksFile = path.join(homes.gemini, "plugins", "pd-daily", "hooks.json");
  fs.mkdirSync(path.dirname(hooksFile), { recursive: true });
  fs.writeFileSync(hooksFile, JSON.stringify({ "daily-hook": { PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "true" }] }] } }));
  fs.writeFileSync(path.join(path.dirname(hooksFile), "plugin.json"), JSON.stringify({ name: "pd-daily" }));
  fs.writeFileSync(path.join(homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-daily": { enabled: true } } }));
  const [, text, error] = both[1].damaged.at(-1)!;
  const file = at("state.json");
  fs.writeFileSync(file, text);
  const report = engine.loadout();
  assert.deepEqual(report.warnings.filter((warning) => warning.path === file), [{ path: file, scope: "library", message: error }]);
  const loadout = report.agents.find((agent) => agent.harness === "antigravity")!;
  assert.ok(loadout.entries.some((entry) => entry.kind === "hook" && entry.sourceLabel === "gemini/plugins/pd-daily/hooks.json" && entry.activeOnSession));
  const agy = antigravityPluginStates(homes.gemini);
  assert.equal(agy.states.get("pd-daily")?.state, "on");
  assert.equal(antigravitySwitchPreview(homes.packdeck, homes.gemini, [], agy)([]), agy.states, "no switch can be written");
  assert.equal(fs.readFileSync(file, "utf8"), text);
});

test("blind-spots keeps working and names a damaged profiles.json once when Codex is detected", (t) => {
  const { homes, at } = hookedLibrary(t);
  fs.mkdirSync(path.join(homes.codex, "skills"), { recursive: true });
  const [, text, error] = both[0].damaged.at(-1)!;
  const file = at("profiles.json");
  fs.writeFileSync(file, text);
  const audit = computeBlindSpots(homes, homes.packdeck);
  assert.deepEqual(audit.warnings.filter((warning) => warning.path === file), [{ path: file, scope: "library", message: error }]);
  const directWarnings: LoadoutWarning[] = [];
  assert.deepEqual([...codexCommandSkills(homes, homes.packdeck, directWarnings)], []);
  assert.deepEqual(directWarnings, [{ path: file, scope: "library", message: error }]);
  assert.equal(fs.readFileSync(file, "utf8"), text);
});

// Intent: docs/plugin-parts.md reserves still-active and activeIn for copies holding a part, never audit gap rows.
test("an empty library with damaged state.json keeps the audit gap warning without reporting still-active or activeIn", (t) => {
  const root = scratchFolder(t, "packdeck-empty-gap-");
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.packdeck, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const requests = createPanelRequests(engine);
  const file = path.join(homes.packdeck, "state.json");
  fs.writeFileSync(file, "{}\n");
  const parts = engine.parts();
  const summaries = requests["packdeck.snapshot"]().partSummaries;
  for (const [label, rows] of [["engine.parts", parts], ["partSummaries", summaries]] as const) {
    assert.ok(rows.some((row) => row.kind === "unknown" && row.id.includes("state.json")), label);
    assert.deepEqual(rows.filter((row) => row.kind === "unknown" && (row.status === "still-active" || (row.activeIn?.length ?? 0) > 0)), [], label);
  }
});

// Intent: VISION.md: when state.json cannot be read, Packdeck does not attribute disabled items or unverified plugin copies to outside ownership.
test("damaging takeovers in a populated state.json keeps ownership unknown instead of external or third-party", (t) => {
  const { engine, homes, at } = hookedLibrary(t);
  const agyHooks = path.join(homes.gemini, "hooks.json");
  fs.mkdirSync(homes.gemini, { recursive: true });
  fs.writeFileSync(agyHooks, JSON.stringify({ guard: { enabled: false, PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "echo guard" }] }] } }));
  const piExt = path.join(homes.userHome ?? path.dirname(homes.packdeck), ".pi", "agent", "extensions", "sample.ts");
  fs.mkdirSync(path.dirname(piExt), { recursive: true });
  fs.writeFileSync(piExt, "export default function () {}\n");
  fs.writeFileSync(path.join(path.dirname(path.dirname(piExt)), "settings.json"), JSON.stringify({ extensions: ["-extensions/sample.ts"] }));
  const grokAgent = path.join(homes.grok, "agents", "helper.md");
  fs.mkdirSync(path.dirname(grokAgent), { recursive: true });
  fs.writeFileSync(grokAgent, "---\nname: helper\ndescription: Helps\n---\n\nHelp.\n");
  const shellHook = (command: string) => `[[hooks.pre_tool_use]]\nmatcher = "Shell"\nhooks = [{ type = "command", command = "${command}" }]\n`;
  fs.writeFileSync(path.join(homes.grok, "config.toml"), '[skills]\ndisabled = ["test-first"]\n[subagents.toggle]\nhelper = false\n' + shellHook("npm run lint"));
  fs.writeFileSync(path.join(homes.grok, "requirements.toml"), shellHook("npm run verify"));
  fs.mkdirSync(path.join(homes.grok, "hooks"));
  fs.writeFileSync(path.join(homes.grok, "hooks", "check.json"), JSON.stringify({ hooks: { pre_tool_use: [{ matcher: "Shell", hooks: [{ type: "command", command: "npm run check" }] }] } }));
  const exclusions = ["requirements/user", "user", "global/check"].map((source) => `${source}:pre_tool_use[0].hooks[0]`);
  fs.writeFileSync(path.join(homes.grok, "disabled-hooks"), exclusions.join("\n") + "\n");
  const grokPluginDir = path.join(homes.grok, "plugins", "pd-daily");
  fs.mkdirSync(path.join(grokPluginDir, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(grokPluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pd-daily" }));
  const file = at("state.json");
  const good = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...good, takeovers: "not-a-list" }));
  const hooks = engine.hooks();
  const disabled = [
    ...exclusions.map((name) => hooks.find((h) => h.grokHookName === name)),
    hooks.find((h) => h.rootId === "gemini" && h.groupName === "guard"),
    hooks.find((h) => h.rootId === "pi" && h.name === "sample.ts"),
    engine.agents().find((a) => a.name === "helper"),
  ];
  for (const item of disabled) {
    assert.ok(item);
    const state = item.states[0];
    assert.deepEqual([state.status, state.knownOff, state.canToggle], ["read-only", true, false], item.sourceFile);
  }
  const grokOff = engine.grokSkillsOff().find((item) => item.name === "test-first")!;
  assert.equal(grokOff.ownershipUnknown, true);
  const grokPlugin = engine.nativePlugins().plugins.find((p) => p.agent === "grok" && p.pluginId === "pd-daily")!;
  assert.equal(grokPlugin.origin, "unknown");
  assert.ok(!grokPlugin.warnings.some((w) => w.includes("not recorded in Packdeck's state journal")));
});
