// Intent: when a library pack's plugin.json, hooks/hooks.json or .mcp.json cannot be read, or is not used because its JSON is
// broken or it is a link, each switch and Restore must name that file, say why, and say which profile is written without the
// pack's hooks, tool servers or commands. A guard hook the person allowed must not stop running unnoticed. VISION.md:
// "Failures are named, never guessed." The parts list and a profile export must name that file too, and say what they leave
// out.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { loadApprovals, saveApprovals } from "../src/approvals.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, packDir, packFilesRoot } from "../src/paths.ts";
import { saveTags } from "../src/store.ts";
import { denyList, denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const SQL = "---\nname: sql-tuning\ndescription: Finds slow queries\n---\n\nRead the query plan first.\n";
const DEPLOY = "---\ndescription: Deploys the branch to staging\n---\n\nDeploy the branch.\n";
const GUARD = JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/scripts/guard.js" }] }] } });
const NOTES = { notes: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/notes.js"] } };
const SCRIPTS = { "scripts/guard.js": "process.exit(0);\n", "scripts/notes.js": "process.stdin.resume();\n" };
const EVERY_KIND = "commands, subagents, hooks and tool servers";
const LINKED = "it is a link, which Packdeck does not follow";

// A library holding one pack of these files, an installed skill to switch, and the profile Daily holding the whole pack,
// switched on with every hook and tool server of the pack allowed.
function library(t: TestContext, files: Record<string, string>) {
  const root = scratchFolder(t, "packdeck-pack-settings-");
  const homes = defaultHomes(root);
  const put = (folder: string, texts: Record<string, string>) => {
    for (const [name, text] of Object.entries(texts)) {
      fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
      fs.writeFileSync(path.join(folder, name), text);
    }
  };
  fs.mkdirSync(homes.codex, { recursive: true });
  put(path.join(homes.claude, "skills"), { "code-review/SKILL.md": "---\nname: code-review\ndescription: Reviews a pull request for regressions\n---\n\nList each problem.\n" });
  put(path.join(root, "team-pack"), files);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.scan();
  const pack = engine.add(path.join(root, "team-pack"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id);
  engine.on("Daily");
  for (const part of engine.parts()) if ("hash" in part) engine.allowPart(part.id, part.hash);
  let enabled = true;
  return {
    root, homes, engine, pack,
    at: (name: string) => path.join(packFilesRoot(homes.packdeck, pack.id), name),
    switchSkill: () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: (enabled = !enabled) }).effects,
    // Which kinds of the pack's parts the profile's published plugin holds.
    published: (profile: string) => {
      const file = (name: string) => {
        const place = path.join(homes.packdeck, "generated", "marketplace", "plugins", `pd-${profile.toLowerCase()}`, name);
        return fs.existsSync(place) ? fs.readFileSync(place, "utf8") : "";
      };
      return [
        ...(file("commands/deploy.md") ? ["command"] : []),
        ...(file("agents/tester.md") ? ["subagent"] : []),
        ...(file("hooks/hooks.json").includes("guard.js") ? ["hook"] : []),
        ...(file(".mcp.json").includes("notes.js") ? ["tool server"] : []),
      ];
    },
  };
}

// The messages about what a profile was written without, each with the system's reason for a file taken out.
const leftOut = (said: string[]) => said.filter((line) => /^\w+: .*\bleft out\b/.test(line)).map((line) => line.replaceAll(/ \((?:EACCES|EPERM)\)/g, "")).sort();
const message = (profile: string, what: string, ...files: string[]) =>
  `${profile}: left out ${what} from team-pack; Packdeck could not read ${files.join(", ")}. The next skill or profile switch tries ${files.length === 1 ? "it" : "them"} again`;

// What the parts list says in place of what it cannot show, and what an export warns of, with the system's reason taken out.
const withoutReason = (line: string) => line.replace(/ \((?:EACCES|EPERM)\)/, "");
type Row = { kind: string; packId?: string; file?: string; folder?: string; reason?: string };
const notShown = (rows: Row[]) => rows.filter((row) => row.reason).map((row) => ({ ...row, reason: withoutReason(row.reason!) })).sort((a, b) => a.reason.localeCompare(b.reason));
const row = (what: string, file: string, why = "") => ({
  kind: what.endsWith("closed folder") ? "unsearched" : "unread", packId: "team-pack", [what.endsWith("closed folder") ? "folder" : "file"]: file,
  reason: `${what} cannot be shown; Packdeck could not read ${file}${why}`,
});
// What an export leaves out; the version that cannot import it is test/profile-import-unread-settings.test.ts's to check.
const leavesOut = (warnings: string[]) => warnings.filter((line) => !line.startsWith("Packdeck 0.3.0 ")).map(withoutReason).sort();
const warning = (what: string, file: string, tags = "") => `This export leaves out ${what} from team-pack${tags}; this computer could not read ${file}.`;

const EVERY_PART = {
  ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack" }),
  "skills/sql-tuning/SKILL.md": SQL,
  "commands/deploy.md": DEPLOY,
  "agents/tester.md": "---\nname: tester\ndescription: Runs the tests a change needs\n---\n\nRun the tests.\n",
  "hooks/hooks.json": GUARD,
  ".mcp.json": JSON.stringify({ mcpServers: NOTES }),
  ...SCRIPTS,
};
const PICKS = [["command", "deploy"], ["agent", "tester"], ["hook", "hook on PreToolUse matching Bash"], ["mcp", "notes"]] as const;

// What can be wrong with a settings file, with the reason a message gives beside its name; the system's own is taken out.
const FAULTS = { closed: "", broken: " (its JSON is broken)", linked: ` (${LINKED})` };
type Fault = keyof typeof FAULTS;

// Moves a file or folder out of its pack and leaves a link to it, which is how a pack added from a folder keeps its links.
function link(place: string, outside: string): string {
  const moved = path.join(outside, `${path.basename(place)}-${fs.readdirSync(outside).length}`);
  const kind = fs.statSync(place).isDirectory() ? "junction" : "file";
  fs.renameSync(place, moved);
  fs.symlinkSync(moved, place, kind);
  return moved;
}

function spoil(file: string, fault: Fault, outside: string): () => void {
  if (fault === "closed") return denyRead(file);
  const bytes = fs.readFileSync(file);
  if (fault === "broken") fs.writeFileSync(file, bytes.subarray(0, -1));
  else link(file, outside);
  return () => {
    fs.rmSync(file);
    fs.writeFileSync(file, bytes);
  };
}

// Bounded check of one rule on the real engine: whichever of a pack's plugin.json, hooks/hooks.json and .mcp.json cannot
// be read, has broken JSON or is a link, every switch, All off and Restore goes through and names each such file once, with
// the reason, for each profile holding the pack, or once for each part a profile picked from it that it is written without,
// publishes the parts that need none of them, and says nothing for a profile holding only a skill. All 8 combinations of
// closed files are tried with each of the 4 on and off states of two profiles and each of 7 actions, and all 26 of broken
// and linked files with each action in one of those states, taken in turn.
test("bounded check: whichever of a pack's plugin.json, hooks.json and .mcp.json cannot be read, has broken JSON or is a link, every switch goes through and names each file once, with the reason, for each profile written without what it holds", { skip: readsEverything }, (t) => {
  const { root, homes, engine, pack, at, switchSkill, published } = library(t, EVERY_PART);
  const [manifest, hooks, servers] = [".claude-plugin/plugin.json", "hooks/hooks.json", ".mcp.json"].map(at);
  engine.createProfile("Picked");
  for (const [kind, memberName] of PICKS) engine.addToProfile("Picked", pack.id, undefined, undefined, { kind, memberName });
  engine.createProfile("Reader");
  engine.addToProfile("Reader", pack.id, "sql-tuning");
  for (const profile of ["Picked", "Reader"]) engine.on(profile);
  const allowed = loadApprovals(homes.packdeck);
  assert.equal(allowed.length, 2);
  const every = ["command", "subagent", "hook", "tool server"];
  assert.deepEqual([published("Daily"), published("Picked"), published("Reader")], [every, every, []]);

  const isOn = (name: string) => engine.status().profiles.find((profile) => profile.name === name)!.on;
  const flip = (name: string) => (isOn(name) ? engine.off(name) : engine.on(name)).effects;
  const actions: Record<string, () => string[]> = {
    // First, while the installed skill is still on: with nothing left to switch off, no profile is written.
    "turn all skills off": () => engine.allPacksOff().effects,
    "switch a skill": () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: true }).effects,
    "switch Daily": () => flip("Daily"),
    "switch Picked": () => flip("Picked"),
    // As the app does for a profile whose preview has not been confirmed yet.
    "confirm the preview of switching Daily": () => {
      const set = { operations: [{ op: "switch", id: "profile:Daily", enabled: !isOn("Daily") }] };
      return engine.plugins.apply(set, engine.plugins.check(set).digest).effects;
    },
    "turn all profiles off": () => engine.allProfilesOff().effects,
    restore: () => engine.restore(),
  };
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  const files = [manifest, hooks, servers];
  const switchedOn = [[], ["Daily"], ["Picked"], ["Daily", "Picked"]];
  // Each combination gives the first file, then the second, then the third one of the faults, or none.
  const combinations = (...faults: Fault[]) => files.reduce<Map<string, Fault>[]>((made, file) => made.flatMap((faulty) => [faulty, ...faults.map((fault) => new Map([...faulty, [file, fault]]))]), [new Map()]);
  const unused = combinations("broken", ...(canLinkFiles(t, outside) ? ["linked" as const] : [])).filter((faulty) => faulty.size > 0);
  const cases = [...combinations("closed").map((faulty) => ({ faulty, states: switchedOn })), ...unused.map((faulty, index) => ({ faulty, states: [switchedOn[index % 4]] }))];
  let tried = 0;
  for (const { faulty, states } of cases) {
    const named = (file: string) => file + FAULTS[faulty.get(file)!];
    // The files a part may be declared in that are not used. A manifest whose JSON is broken still marks the plugin, whose
    // parts are then found in their usual places, so on its own it loses none of these.
    const lost = (own?: string) => {
      const unusedFiles = files.filter((file) => faulty.has(file) && (file === manifest || file === own));
      return unusedFiles.every((file) => file === manifest && faulty.get(file) === "broken") ? [] : unusedFiles;
    };
    const says = [
      ...(faulty.has(manifest) ? [message("Daily", `any ${EVERY_KIND} that need .claude-plugin/plugin.json`, named(manifest))] : []),
      ...(faulty.has(hooks) ? [message("Daily", "any hooks declared in hooks/hooks.json", named(hooks))] : []),
      ...(faulty.has(servers) ? [message("Daily", "any tool servers declared in .mcp.json", named(servers))] : []),
      ...([["command deploy"], ["subagent tester"], ["hook on PreToolUse matching Bash", hooks], ["tool server notes", servers]] as const)
        .filter(([, own]) => lost(own).length > 0).map(([part, own]) => message("Picked", `the ${part}`, ...lost(own).map(named))),
    ].sort();
    const which = [...faulty].map(([file, fault]) => `${file} ${fault}`).join(", ") || "every file fine";
    const readable = every.filter((part) => lost(part === "hook" ? hooks : part === "tool server" ? servers : undefined).length === 0);
    const step = (what: string, from: string) => {
      const label = `${what} from ${from}, ${which}`;
      assert.deepEqual(leftOut(actions[what]()), says, label);
      // Restore takes every yes back, so no hook or tool server stays.
      const holds = what === "restore" ? readable.filter((part) => part === "command" || part === "subagent") : readable;
      assert.deepEqual([published("Daily"), published("Picked"), published("Reader")], [holds, holds, []], label);
      if (what === "restore") saveApprovals(homes.packdeck, allowed);
    };
    const mend = [...faulty].map(([file, fault]) => spoil(file, fault, outside));
    // Restore goes first, while the parts are still published.
    step("restore", "the start");
    for (const on of states) {
      for (const what of Object.keys(actions)) {
        for (const profile of ["Daily", "Picked"]) if (isOn(profile) !== on.includes(profile)) step(`switch ${profile}`, "between two cases");
        step(what, `${on.join(" and ") || "no profile"} on`);
        tried += 1;
      }
    }
    for (const repair of mend) repair();
    assert.deepEqual(leftOut(switchSkill()), [], `mended after: ${which}`);
    assert.deepEqual([published("Daily"), published("Picked")], [every, every], `mended after: ${which}`);
  }
  assert.equal(tried, (8 * 4 + unused.length) * 7);
  t.diagnostic(`${tried} cases`);
});

// Bounded check of one rule on the real engine: whichever of the three files cannot be read, the parts list and an export
// name each one once with what it leaves out, still list every part that needs none of them, and name nothing for a profile
// whose own parts are all shown. All 8 combinations of the files are tried with the whole library, a profile holding the
// whole pack, one holding a skill, one for each kind of part picked alone, and an export of all profiles and of one.
test("bounded check: whichever of a pack's plugin.json, hooks.json and .mcp.json cannot be read, the parts list and a profile export name each file with what they leave out and keep the rest", { skip: readsEverything }, (t) => {
  const { homes, engine, pack, at } = library(t, EVERY_PART);
  for (const [kind, memberName] of PICKS) {
    engine.createProfile(`One ${kind}`);
    engine.addToProfile(`One ${kind}`, pack.id, undefined, undefined, { kind, memberName });
  }
  engine.createProfile("Reader");
  engine.addToProfile("Reader", pack.id, "sql-tuning");
  const tagged = Object.fromEntries((engine.parts() as { id?: string; kind: string }[]).flatMap(({ id, kind }) => (kind === "hook" ? [[`hook:${id}`, ["guard"]]] : kind === "server" ? [[`mcp:${id}`, ["notes"]]] : [])));
  saveTags(homes.packdeck, tagged);
  assert.equal(Object.keys(tagged).length, 2);
  const [manifest, hooks, servers] = [".claude-plugin/plugin.json", "hooks/hooks.json", ".mcp.json"];
  // Each kind of part: its member kind, its words, the files it needs and what an export calls it.
  const parts = [
    { kind: "command", member: "command", words: "commands", needs: [manifest] },
    { kind: "agent", member: "agent", words: "subagents", needs: [manifest] },
    { kind: "hook", member: "hook", words: "hooks", needs: [manifest, hooks], exported: "hook on PreToolUse matching Bash" },
    { kind: "server", member: "mcp", words: "tool servers", needs: [manifest, servers], exported: "tool server notes" },
  ];
  const lines = <T>(closed: string[], words: string, own: string[], line: (what: string, file: string) => T) => [
    ...(closed.includes(manifest) ? [line(`any ${words} that need ${manifest}`, manifest)] : []),
    ...(closed.includes(hooks) && own.includes(hooks) ? [line(`any hooks declared in ${hooks}`, hooks)] : []),
    ...(closed.includes(servers) && own.includes(servers) ? [line(`any tool servers declared in ${servers}`, servers)] : []),
  ];
  const sorted = (rows: ReturnType<typeof row>[]) => rows.sort((a, b) => a.reason.localeCompare(b.reason));
  // The hooks and tool servers the published copy still holds are listed as unknown once their file is closed.
  const shown = (profile?: string) => (engine.parts(profile) as Row[]).map(({ kind }) => kind).filter((kind) => parts.some((part) => part.kind === kind)).sort();
  let tried = 0;
  for (let denied = 0; denied < 8; denied += 1) {
    const closed = [manifest, hooks, servers].filter((_, index) => denied & (1 << index));
    const readable = parts.filter(({ needs }) => !needs.some((file) => closed.includes(file)));
    const reopen = closed.map((file) => denyRead(at(file)));
    const label = `unreadable: ${closed.join(", ") || "none"}`;
    for (const profile of [undefined, "Daily"]) {
      assert.deepEqual(notShown(engine.parts(profile) as Row[]), sorted(lines(closed, EVERY_KIND, [hooks, servers], row)), `${profile ?? "the library"}, ${label}`);
      assert.deepEqual(shown(profile), readable.map(({ kind }) => kind).sort(), `${profile ?? "the library"}, ${label}`);
      tried += 1;
    }
    for (const { kind, member, words, needs } of parts) {
      assert.deepEqual(notShown(engine.parts(`One ${member}`) as Row[]), sorted(lines(closed, words, needs, row)), `One ${member}, ${label}`);
      assert.deepEqual(shown(`One ${member}`), readable.filter((part) => part.kind === kind).map((part) => part.kind), `One ${member}, ${label}`);
      tried += 1;
    }
    assert.deepEqual(engine.parts("Reader"), [], label);
    for (const [profiles, tags] of [[undefined, ""], [["Daily"], ", and may leave out their tags"]] as const) {
      const { bundle, warnings } = engine.exportProfiles(profiles && { profiles: [...profiles] });
      assert.deepEqual(leavesOut(warnings), lines(closed, "hooks and tool servers", [hooks, servers], (what, file) => warning(what, file, tags)).sort(), `export of ${profiles ?? "all"}, ${label}`);
      assert.deepEqual(bundle.packs[0].parts.map((part) => part.label).sort(), readable.flatMap(({ exported }) => exported ?? []).sort(), `export of ${profiles ?? "all"}, ${label}`);
      // Which tags each export then holds, as the warning says.
      const held = Object.keys(tagged).filter((key) => !profiles || readable.some(({ member }) => key.startsWith(`${member}:`)));
      assert.deepEqual(Object.keys(bundle.tags).sort(), held.sort(), `export of ${profiles ?? "all"}, ${label}`);
      tried += 1;
    }
    for (const allow of reopen) allow();
  }
  assert.equal(tried, 8 * (2 + 4 + 2));
});

// The same ask, in the other places a pack can keep what it sets up.
test("a closed folder, a file the manifest names and a pack without skills are named by Restore, a switch, the parts list and an export, and a file that takes nothing away is not", { skip: readsEverything }, (t) => {
  const named = JSON.stringify({ name: "team-pack", hooks: "./config/guards.json", mcpServers: "./config/servers.json" });
  const portable = JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json", name: "team-pack" });
  const portableServers = JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json", mcpServers: { notes: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/scripts/notes.js"] } } });
  const skill = { "skills/sql-tuning/SKILL.md": SQL };
  // notOnWindows: denying a folder's listing there still lets each file in it be opened, so nothing is left out.
  const shapes: { shape: string; files: Record<string, string>; close: string[]; says: [what: string, file: string][]; notOnWindows?: true }[] = [
    { shape: "closed folders of the manifest and the hooks", files: { ...skill, ...SCRIPTS, ".claude-plugin/plugin.json": named, "hooks/hooks.json": GUARD }, close: [".claude-plugin", "hooks"], notOnWindows: true,
      says: [[`any ${EVERY_KIND} that need .claude-plugin/plugin.json`, ".claude-plugin/plugin.json"], ["any hooks declared in hooks/hooks.json", "hooks/hooks.json"]] },
    { shape: "a plugin in a closed folder of the pack", files: { "plugins/db/.claude-plugin/plugin.json": named, "plugins/db/skills/sql-tuning/SKILL.md": SQL, "plugins/db/commands/deploy.md": DEPLOY }, close: ["plugins/db"], notOnWindows: true,
      says: [["the skill sql-tuning", "plugins/db/skills/sql-tuning/SKILL.md"], [`any ${EVERY_KIND} of any plugin in a closed folder`, "plugins/db"]] },
    { shape: "a skill's own closed folder", files: { ...skill, "plugin.json": JSON.stringify({ name: "team-pack" }) }, close: ["skills/sql-tuning"], notOnWindows: true,
      says: [["the skill sql-tuning", "skills/sql-tuning/SKILL.md"], [`any ${EVERY_KIND} of any plugin in a closed folder`, "skills/sql-tuning"]] },
    { shape: "configs the manifest names", files: { ...skill, ...SCRIPTS, ".claude-plugin/plugin.json": named, "config/guards.json": GUARD, "config/servers.json": JSON.stringify(NOTES) }, close: ["config/guards.json", "config/servers.json"],
      says: [["any hooks declared in config/guards.json", "config/guards.json"], ["any tool servers declared in config/servers.json", "config/servers.json"]] },
    { shape: "one file for hooks and tool servers", files: { ...skill, ...SCRIPTS, "plugin.json": JSON.stringify({ name: "team-pack", hooks: "./setup.json", mcpServers: "./setup.json" }), "setup.json": JSON.stringify({ ...JSON.parse(GUARD), mcpServers: NOTES }) }, close: ["setup.json"],
      says: [["any hooks and tool servers declared in setup.json", "setup.json"]] },
    { shape: "a pack without skills", files: { ...SCRIPTS, ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack", mcpServers: NOTES }), "commands/deploy.md": DEPLOY, "hooks/hooks.json": GUARD }, close: [".claude-plugin/plugin.json", "hooks/hooks.json"],
      says: [[`any ${EVERY_KIND} that need .claude-plugin/plugin.json`, ".claude-plugin/plugin.json"], ["any hooks declared in hooks/hooks.json", "hooks/hooks.json"]] },
    { shape: "the portable format's tool servers", files: { ...skill, ...SCRIPTS, "plugin.json": portable, "mcp.json": portableServers }, close: ["mcp.json"], says: [["any tool servers declared in mcp.json", "mcp.json"]] },
    { shape: "the portable format's manifest beside another", files: { ...skill, ...SCRIPTS, ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack" }), "plugin.json": portable, "mcp.json": portableServers }, close: ["plugin.json"],
      says: [["any tool servers that need plugin.json", "plugin.json"]] },
    { shape: "manifests that come after the one Packdeck reads", files: { ...skill, ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack" }), "plugin.json": JSON.stringify({ name: "team-pack" }), ".codex-plugin/plugin.json": JSON.stringify({ name: "team-pack" }) }, close: ["plugin.json", ".codex-plugin/plugin.json"], says: [] },
  ];
  for (const { shape, files, close, says } of shapes.filter((item) => process.platform !== "win32" || !item.notOnWindows)) {
    const { engine, at, switchSkill } = library(t, files);
    const reopen = close.map((file) => denyRead(at(file)));
    const expected = says.map(([what, file]) => message("Daily", what, at(file))).sort();
    // Neither the parts list nor an export's list of parts holds a skill, and an export's holds no command or subagent.
    const parts = says.filter(([what]) => !what.startsWith("the skill "));
    try {
      assert.deepEqual(notShown(engine.parts() as Row[]), parts.map(([what, file]) => row(what, file)).sort((a, b) => a.reason.localeCompare(b.reason)), `${shape}, the parts list`);
      assert.deepEqual(leavesOut(engine.exportProfiles().warnings), parts.map(([what, file]) => warning(what.replace(EVERY_KIND, "hooks and tool servers"), file)).sort(), `${shape}, an export`);
      assert.deepEqual(leftOut(engine.restore()), expected, `${shape}, Restore`);
      assert.deepEqual(leftOut(switchSkill()), expected, `${shape}, a switch`);
    } finally {
      for (const allow of reopen) allow();
    }
    assert.deepEqual(leftOut(switchSkill()), [], `${shape}, once everything can be read`);
  }
});

// The same ask for a file Packdeck can open and does not use, in the other places a pack can keep what it sets up and for
// the other ways its JSON gives nothing. README.md, "Profiles": a linked folder and a file larger than 5 MB count too.
test("a settings file whose JSON is broken, or that a link leads to, is named wherever a pack keeps it, and one that takes nothing away is not", (t) => {
  const manifest = JSON.stringify({ name: "team-pack" });
  const named = JSON.stringify({ name: "team-pack", hooks: "./config/guards.json" });
  const schema = (name: string) => `https://agent-plugins.org/schemas/1.1.0/${name}.schema.json`;
  const portable = { "plugin.json": JSON.stringify({ $schema: schema("plugin"), name: "team-pack" }), "mcp.json": JSON.stringify({ $schema: schema("mcp"), mcpServers: { notes: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/scripts/notes.js"] } } }) };
  const skill = { "skills/sql-tuning/SKILL.md": SQL };
  const pack = { ...skill, ...SCRIPTS, ".claude-plugin/plugin.json": manifest, "hooks/hooks.json": GUARD, "commands/deploy.md": DEPLOY };
  const { "skills/sql-tuning/SKILL.md": _, ...withoutSkill } = pack;
  const inDb = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([name, text]) => [`plugins/db/${name}`, text]));
  const cut = (file: string) => fs.writeFileSync(file, fs.readFileSync(file).subarray(0, -1));
  type Shape = { shape: string; files: Record<string, string>; spoil: (at: (name: string) => string, outside: string) => void; says: [what: string, file: string, why: string | { folder: string }][]; links?: true };
  const allNeeding = (place: string) => `any ${EVERY_KIND} that need ${place}`;
  const BROKEN = "its JSON is broken";
  const FILES_LINKED = "the pack's files folder is a link, which Packdeck does not follow";
  const shapes: Shape[] = [
    { shape: "an empty file and JSON that is a list", files: { ...pack, ".mcp.json": JSON.stringify(NOTES) }, spoil: (at) => { fs.writeFileSync(at("hooks/hooks.json"), ""); fs.writeFileSync(at(".mcp.json"), "[]"); },
      says: [["any hooks declared in hooks/hooks.json", "hooks/hooks.json", BROKEN], ["any tool servers declared in .mcp.json", ".mcp.json", "its JSON is not an object"]] },
    { shape: "a file larger than 5 MB", files: pack, spoil: (at) => fs.appendFileSync(at("hooks/hooks.json"), " ".repeat(5 * 1024 * 1024)),
      says: [["any hooks declared in hooks/hooks.json", "hooks/hooks.json", "it is larger than 5 MB"]] },
    { shape: "a config the manifest names", files: { ...skill, ...SCRIPTS, "plugin.json": named, "config/guards.json": GUARD }, spoil: (at) => cut(at("config/guards.json")),
      says: [["any hooks declared in config/guards.json", "config/guards.json", BROKEN]] },
    { shape: "the portable format's tool servers", files: { ...skill, ...SCRIPTS, ...portable }, spoil: (at) => cut(at("mcp.json")), says: [["any tool servers declared in mcp.json", "mcp.json", BROKEN]] },
    { shape: "the portable format's manifest beside another", files: { ...pack, ...portable }, spoil: (at) => cut(at("plugin.json")), says: [["any tool servers that need plugin.json", "plugin.json", BROKEN]] },
    { shape: "the portable format's manifest beside another, with its tool servers behind a link", files: { ...pack, ...portable }, spoil: (at, outside) => { cut(at("plugin.json")); link(at("mcp.json"), outside); }, links: true,
      says: [["any tool servers that need plugin.json", "plugin.json", BROKEN]] },
    { shape: "a manifest that comes after the one Packdeck reads", files: { ...pack, "plugin.json": manifest }, spoil: (at) => cut(at("plugin.json")), says: [] },
    { shape: "linked folders of the manifest and the hooks", files: pack, spoil: (at, outside) => { link(at(".claude-plugin"), outside); link(at("hooks"), outside); },
      says: [[allNeeding(".claude-plugin/plugin.json"), ".claude-plugin/plugin.json", { folder: ".claude-plugin" }], ["any hooks declared in hooks/hooks.json", "hooks/hooks.json", { folder: "hooks" }]] },
    { shape: "a linked folder that leads nowhere", files: pack, spoil: (at, outside) => fs.rmSync(link(at("hooks"), outside), { recursive: true }), says: [["any hooks declared in hooks/hooks.json", "hooks/hooks.json", { folder: "hooks" }]] },
    { shape: "a linked folder without a hooks.json", files: { ...skill, ".claude-plugin/plugin.json": manifest, "hooks/README.md": "No hooks yet.\n" }, spoil: (at, outside) => link(at("hooks"), outside), says: [] },
    { shape: "a linked manifest of a pack without skills", files: withoutSkill, spoil: (at, outside) => { link(at(".claude-plugin/plugin.json"), outside); cut(at("hooks/hooks.json")); }, links: true,
      says: [[allNeeding(".claude-plugin/plugin.json"), ".claude-plugin/plugin.json", LINKED], ["any hooks declared in hooks/hooks.json", "hooks/hooks.json", BROKEN]] },
    { shape: "a linked manifest folder of a pack without skills", files: withoutSkill, spoil: (at, outside) => link(at(".claude-plugin"), outside), says: [[allNeeding(".claude-plugin/plugin.json"), ".claude-plugin/plugin.json", { folder: ".claude-plugin" }]] },
    { shape: "a linked plugin folder of a pack without skills", files: inDb({ ...SCRIPTS, "plugin.json": manifest, "commands/deploy.md": DEPLOY }), spoil: (at, outside) => link(at("plugins/db"), outside),
      says: [[allNeeding("plugins/db/plugin.json"), "plugins/db/plugin.json", { folder: "plugins/db" }]] },
    { shape: "a linked files folder", files: pack, spoil: (at, outside) => link(at("."), outside),
      says: [[allNeeding(".claude-plugin/plugin.json"), ".claude-plugin/plugin.json", FILES_LINKED], ["any hooks declared in hooks/hooks.json", "hooks/hooks.json", FILES_LINKED]] },
    { shape: "a linked files folder of a pack without skills", files: withoutSkill, spoil: (at, outside) => link(at("."), outside),
      says: [[allNeeding(".claude-plugin/plugin.json"), ".claude-plugin/plugin.json", FILES_LINKED], ["any hooks declared in hooks/hooks.json", "hooks/hooks.json", FILES_LINKED]] },
    { shape: "a linked files folder of a pack without skills, its plugin one folder down", files: inDb(withoutSkill), spoil: (at, outside) => link(at("."), outside),
      says: [[`any ${EVERY_KIND} of any plugin in a closed folder`, ".", LINKED]] },
    { shape: "links to a README and to nowhere in a pack without skills", files: { ...withoutSkill, "README.md": "Guards each deploy.\n", "docs/setup.md": "Run the setup once.\n" }, spoil: (at, outside) => { link(at("README.md"), outside); fs.rmSync(link(at("docs"), outside), { recursive: true }); }, links: true, says: [] },
    { shape: "a manifest that is a link to the one Packdeck reads", files: { ...pack, "plugin.json": manifest }, spoil: (at) => { fs.rmSync(at(".claude-plugin/plugin.json")); fs.symlinkSync("../plugin.json", at(".claude-plugin/plugin.json"), "file"); }, links: true, says: [] },
    { shape: "a link to the manifest Packdeck reads, beside an mcp.json", files: { ...pack, "mcp.json": portable["mcp.json"] }, spoil: (at) => fs.symlinkSync(".claude-plugin/plugin.json", at("plugin.json"), "file"), links: true, says: [] },
    { shape: "a link to a manifest of the portable format, beside its tool servers", files: { ...pack, ".claude-plugin/plugin.json": portable["plugin.json"], "mcp.json": portable["mcp.json"] }, spoil: (at) => fs.symlinkSync(".claude-plugin/plugin.json", at("plugin.json"), "file"), links: true,
      says: [["any tool servers that need plugin.json", "plugin.json", LINKED]] },
  ];
  for (const { shape, files, spoil: change, says, links } of shapes) {
    const { root, engine, at, switchSkill } = library(t, files);
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    if (links && !canLinkFiles(t, outside)) continue;
    change(at, outside);
    const reasons = says.map(([what, file, why]) => ({ what, file, why: ` (${typeof why === "string" ? why : `its folder ${why.folder} is a link, which Packdeck does not follow`})` }));
    assert.deepEqual(notShown(engine.parts() as Row[]), reasons.map(({ what, file, why }) => row(what, file, why)).sort((a, b) => a.reason.localeCompare(b.reason)), `${shape}, the parts list`);
    assert.deepEqual(leavesOut(engine.exportProfiles().warnings), reasons.map(({ what, file, why }) => warning(what.replace(EVERY_KIND, "hooks and tool servers"), file + why)).sort(), `${shape}, an export`);
    const expected = reasons.map(({ what, file, why }) => message("Daily", what, at(file) + why)).sort();
    assert.deepEqual(leftOut(switchSkill()), expected, `${shape}, a switch`);
    assert.deepEqual(leftOut(engine.restore()), expected, `${shape}, Restore`);
  }
});

// Intent: a line says what a profile is written without, so a part it still holds is not named, and a profile's parts list
// names only a file that may hold a picked part it cannot show.
test("a command and a hook picked from one of a pack's two plugins are named while that plugin's manifest cannot be read, and not while only the other's cannot", { skip: readsEverything }, (t) => {
  const plugin = (folder: string, skill: string, command: string, matcher: string) => Object.fromEntries(Object.entries({
    ...SCRIPTS,
    ".claude-plugin/plugin.json": JSON.stringify({ name: folder }),
    [`skills/${skill}/SKILL.md`]: SQL.replace("sql-tuning", skill),
    [`commands/${command}.md`]: DEPLOY,
    "hooks/hooks.json": GUARD.replace("Bash", matcher),
  }).map(([name, text]) => [`plugins/${folder}/${name}`, text]));
  const { engine, pack, at, switchSkill } = library(t, { ...plugin("db", "sql-tuning", "deploy", "Bash"), ...plugin("web", "page-speed", "publish", "Write") });
  engine.createProfile("Picked");
  for (const [kind, memberName] of [["command", "deploy"], ["hook", "hook on PreToolUse matching Bash"]] as const) engine.addToProfile("Picked", pack.id, undefined, undefined, { kind, memberName });
  engine.off("Daily");
  const named = () => leftOut(switchSkill()).filter((line) => line.startsWith("Picked: "));
  const [db, web] = ["db", "web"].map((folder) => at(`plugins/${folder}/.claude-plugin/plugin.json`));
  const reopen = denyRead(web);
  assert.deepEqual(notShown(engine.parts("Picked") as Row[]), []);
  assert.deepEqual(named(), []);
  reopen();
  denyRead(db);
  const manifest = "plugins/db/.claude-plugin/plugin.json";
  assert.deepEqual(notShown(engine.parts("Picked") as Row[]), [row(`any commands and hooks that need ${manifest}`, manifest)]);
  assert.deepEqual(named(), [message("Picked", "the command deploy", db), message("Picked", "the hook on PreToolUse matching Bash", db)]);
});

// Intent: a guard hook picked on its own from a pack that is one skill, with its plugin.json and hooks beside SKILL.md, must
// not stop unnoticed either: that profile holds no skill whose own line would tell of the closed folder.
test("a hook picked from a pack that is one skill is named by Restore and by a switch while the pack's folder cannot be opened", { skip: readsEverything || process.platform === "win32" }, (t) => {
  const { engine, pack, at, switchSkill, published } = library(t, { ...SCRIPTS, "SKILL.md": SQL, "plugin.json": JSON.stringify({ name: "team-pack" }), "hooks/hooks.json": GUARD });
  engine.createProfile("Picked");
  engine.addToProfile("Picked", pack.id, undefined, undefined, { kind: "hook", memberName: "hook on PreToolUse matching Bash" });
  engine.on("Picked");
  engine.off("Daily");
  assert.deepEqual(published("Picked"), ["hook"]);
  const named = (said: string[]) => leftOut(said).filter((line) => line.startsWith("Picked: "));
  const says = [message("Picked", "the hook on PreToolUse matching Bash", at("."))];
  const reopen = denyRead(at("."));
  try {
    assert.deepEqual(named(engine.restore()), says, "Restore");
    assert.deepEqual(named(switchSkill()), says, "a switch");
    assert.deepEqual(published("Picked"), []);
  } finally {
    reopen();
  }
});

// Intent: the same ask for a switch of one of the person's own subagents, which writes every saved profile too, and README.md,
// "Hooks and subagents": a saved profile that holds a subagent keeps it while the subagent is switched off.
test("switching a person's own subagent off or on, and Restore, name a pack's unreadable settings files and keep that subagent in the profile", { skip: readsEverything }, (t) => {
  const { homes, engine, at, published } = library(t, { ...SCRIPTS, "skills/sql-tuning/SKILL.md": SQL, ".claude-plugin/plugin.json": JSON.stringify({ name: "team-pack" }), "commands/deploy.md": DEPLOY, "hooks/hooks.json": GUARD });
  const own = path.join(homes.claude, "agents", "reviewer.md");
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, "---\nname: reviewer\ndescription: Reviews a change before it is merged\n---\n\nList each problem.\n");
  engine.scan();
  const id = "claude:agent:agents/reviewer.md";
  engine.addToProfile("Daily", "", undefined, undefined, { kind: "agent", memberId: id });
  const inProfile = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily", "agents", "reviewer.md");
  const holds = () => ({ ownFile: fs.existsSync(own), reviewer: fs.existsSync(inProfile), pack: published("Daily") });
  const [manifest, hooks] = [".claude-plugin/plugin.json", "hooks/hooks.json"].map(at);
  const says = [message("Daily", `any ${EVERY_KIND} that need .claude-plugin/plugin.json`, manifest), message("Daily", "any hooks declared in hooks/hooks.json", hooks)].sort();
  const reopen = [manifest, hooks].map((file) => denyRead(file));
  for (const enabled of [false, true]) {
    assert.deepEqual(leftOut(engine.toggleAgent(id, enabled).effects), says, `switched ${enabled ? "on" : "off"}`);
    assert.deepEqual(holds(), { ownFile: enabled, reviewer: true, pack: [] }, `switched ${enabled ? "on" : "off"}`);
  }
  for (const allow of reopen) allow();
  assert.deepEqual(leftOut(engine.toggleAgent(id, false).effects), []);
  assert.deepEqual(holds(), { ownFile: false, reviewer: true, pack: ["command", "hook"] });
  for (const file of [manifest, hooks]) denyRead(file);
  assert.deepEqual(leftOut(engine.restore()), says, "Restore");
  assert.deepEqual(holds(), { ownFile: true, reviewer: true, pack: [] }, "Restore");
});

// Intent: confirming a preview must never apply what it did not show, so one shown while a file could not be read ends once
// the file can be, and the other way round.
test("a profile's preview shown before a pack's hooks.json closed or opened again applies nothing, and a new one goes through", { skip: readsEverything }, (t) => {
  const { engine, at } = library(t, { ...SCRIPTS, "skills/sql-tuning/SKILL.md": SQL, "plugin.json": JSON.stringify({ name: "team-pack" }), "hooks/hooks.json": GUARD });
  const isOn = () => engine.status().profiles[0].on;
  const off = { operations: [{ op: "switch", id: "profile:Daily", enabled: false }] };
  const shownOpen = engine.plugins.check(off).digest;
  const reopen = denyRead(at("hooks/hooks.json"));
  assert.throws(() => engine.plugins.apply(off, shownOpen), /differs from what was shown/);
  const shownClosed = engine.plugins.check(off).digest;
  reopen();
  assert.throws(() => engine.plugins.apply(off, shownClosed), /differs from what was shown/);
  assert.equal(isOn(), true);
  engine.plugins.apply(off, engine.plugins.check(off).digest);
  assert.equal(isOn(), false);
});

// Intent: docs/plugins.md, "The desktop app applies only the checked version. Review it again if a referenced ... pack ...
// changes." A folder that refuses its listing still lets files in it be opened by name, so an edit there can be published.
// Bounded check on the real engine: each folder of a pack refuses its listing in turn, and each file of the pack is edited
// after the preview. Confirm is refused or publishes nothing of the edit, for a pack with a skill and one without.
test("bounded check: a profile's preview shown while a folder of a pack refuses its listing never publishes a file edited since", { skip: readsEverything }, (t) => {
  const EDIT = "Edited after the preview";
  const command = { "plugin.json": JSON.stringify({ name: "team-pack" }), "commands/deploy.md": DEPLOY, "agents/tester.md": "---\nname: tester\ndescription: Runs the tests\n---\n\nRun them.\n" };
  let cases = 0;
  for (const files of [{ ...command, "skills/sql-tuning/SKILL.md": SQL, "skills/sql-tuning/queries.md": "Slowest first.\n", "hooks/hooks.json": GUARD, ...SCRIPTS }, command] as Record<string, string>[]) {
    const { homes, engine, pack } = library(t, files);
    const base = packDir(homes.packdeck, pack.id);
    const all = fs.readdirSync(base, { recursive: true, withFileTypes: true }).map((entry) => ({ place: path.join(entry.parentPath, entry.name), folder: entry.isDirectory() }));
    const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
    const published = () => fs.readdirSync(plugin, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8")).join("\n");
    assert.match(published(), /Deploy the branch\./);
    for (const folder of [base, ...all.filter((entry) => entry.folder).map((entry) => entry.place)]) {
      for (const { place } of all.filter((entry) => !entry.folder)) {
        const label = `${path.relative(base, folder) || "the pack's folder"} closed, ${path.relative(base, place)} edited`;
        const text = fs.readFileSync(place, "utf8");
        const reopen = denyList(folder);
        try {
          const set = { operations: [{ op: "switch", id: "profile:Daily", enabled: !engine.status().profiles[0].on }] };
          const shown = engine.plugins.check(set).digest;
          fs.writeFileSync(place, place.endsWith(".json") ? JSON.stringify({ ...JSON.parse(text), description: EDIT }) : `${text}\n${EDIT}\n`);
          let refused = false;
          try {
            engine.plugins.apply(set, shown);
          } catch (error) {
            assert.match(String(error), /differs from what was shown/, label);
            refused = true;
          }
          assert.ok(refused || !published().includes(EDIT), `${label}: published without a new preview`);
          // Packdeck opens these two by name wherever their folder can be entered, so the preview always covers them.
          if (["SKILL.md", "pack.json"].includes(path.basename(place))) assert.ok(refused, `${label}: applied`);
          cases++;
        } finally {
          fs.writeFileSync(place, text);
          reopen();
        }
      }
    }
  }
  t.diagnostic(`${cases} cases`);
});
