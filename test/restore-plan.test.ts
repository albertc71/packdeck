import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { codeViews } from "../src/code-views.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, entityAllowRoots, homesFromEnv } from "../src/paths.ts";
import type { RestoreChange, RestorePlan } from "../src/restore-plan.ts";
import { saveState } from "../src/store.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { codexStandIn } from "./codex-stand-in.ts";
import { id as viewId, localPackage } from "./local-view-fixture.ts";
import { linearSpec, translationSettings } from "./mcp-translate-fixture.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Intent: before Restore runs, the person sees the items it will act on; the list and the real run come from one
// shared plan, so they cannot disagree; if something changes in between, Restore says so before writing; listing
// changes nothing.

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");

// Each is one thing a person's library may hold when they restore.
const FEATURES = ["profile", "codexPlugin", "handEdit", "skillOff", "skillPlaceTaken", "hooksOff", "serverOff"] as const;
type Feature = (typeof FEATURES)[number];

const OWN_HOOKS = {
  hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo own-one" }] }],
    PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "echo own-two" }] }],
  },
};
const OWN_SERVER = '[mcp_servers.notes]\ncommand = "node"\nargs = ["notes.js"]\n';

function library(t: TestContext, features: ReadonlySet<Feature>) {
  const root = scratchFolder(t, "packdeck-restore-plan-");
  // Every agent home and skill folder under root, as a fresh account lays them out.
  const homes = homesFromEnv(fileOnlyEnv(root), root);
  const settings = path.join(homes.claude, "settings.json");
  const config = path.join(homes.codex, "config.toml");
  // Cursor has no setting that switches a skill off, so Packdeck moves the folder.
  const skill = path.join(homes.cursor!, "skills", "mine");
  fs.mkdirSync(homes.claude, { recursive: true });
  fs.mkdirSync(homes.codex, { recursive: true });
  // Without hooks of the person's own, Claude Code has no settings.json until Packdeck writes one.
  if (features.has("hooksOff")) fs.writeFileSync(settings, JSON.stringify(OWN_HOOKS, null, 2) + "\n");
  if (features.has("serverOff")) fs.writeFileSync(config, OWN_SERVER);
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: mine\ndescription: My own skill.\n---\nDo it my way.\n");
  // With codexPlugin, Codex installs each profile's plugin; no other agent's command does anything.
  const installs = features.has("codexPlugin")
    ? { registerWithCli: true, runner: { run: (command: string, args: string[]) => command === "codex" ? codexStandIn(homes, args) : { code: 0, stdout: "", stderr: "" } } }
    : { registerWithCli: false };
  const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), ...installs });
  const engine = open();
  if (features.has("profile")) {
    engine.add(path.join(fixtures, "toolkit"));
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "toolkit");
    for (const part of engine.parts("Daily")) if ("hash" in part && !part.refused) engine.allowPart(part.id, part.hash);
    engine.on("Daily");
  }
  if (features.has("hooksOff")) {
    const own = engine.hooks({ harness: "claude" }).filter((hook) => /own-(one|two)/.test(hook.command ?? ""));
    assert.equal(own.length, 2);
    for (const hook of own) engine.toggleHook(hook.id, false, "claude");
  }
  if (features.has("serverOff")) {
    const server = engine.mcpServers({ harness: "codex" }).find((item) => item.name === "notes")!;
    engine.toggleMcpServer(server.id, false, "codex");
  }
  if (features.has("skillOff")) {
    const own = engine.installed().find((item) => item.relativePath === "mine")!;
    engine.toggleInstalledSkill({ packId: own.packId, relativePath: own.relativePath, harness: "cursor", enabled: false });
    assert.equal(fs.existsSync(skill), false);
  }
  if (features.has("skillPlaceTaken")) {
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: mine\ndescription: Another one.\n---\nWritten later.\n");
  }
  // The person turns the plugin Packdeck switched on off again, in the file.
  if (features.has("handEdit") && features.has("profile")) {
    const value = JSON.parse(fs.readFileSync(settings, "utf8")) as { enabledPlugins: Record<string, boolean> };
    value.enabledPlugins["pd-daily@packdeck"] = false;
    fs.writeFileSync(settings, JSON.stringify(value, null, 2) + "\n");
  }
  return { root, homes, open, engine, settings, config, skill };
}

// Every file, folder and link under root with what it holds.
function tree(root: string): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isSymbolicLink()) found.set(full, `link ${fs.readlinkSync(full)}`);
      else if (entry.isDirectory()) {
        found.set(full, "folder");
        walk(full);
      } else found.set(full, createHash("sha256").update(fs.readFileSync(full)).digest("hex"));
    }
  };
  walk(root);
  return found;
}

const differences = (before: Map<string, string>, after: Map<string, string>) =>
  [...new Set([...before.keys(), ...after.keys()])].filter((file) => before.get(file) !== after.get(file)).sort();

const covers = (change: RestoreChange, file: string) => change.file !== undefined && (file === change.file || file.startsWith(change.file + path.sep));

// What the agents hold, apart from Packdeck's own folder: every change is one the list names, and every change the
// list names happened. Codex's own command removes a listed plugin's cached copy, so that folder counts as the plugin.
function assertListTrue(made: ReturnType<typeof library>, before: Map<string, string>, after: Map<string, string>, changes: RestoreChange[], label: string): void {
  const outside = differences(before, after).filter((file) => file !== made.homes.packdeck && !file.startsWith(made.homes.packdeck + path.sep));
  const acted = changes.filter((change) => change.group !== "kept" && change.file !== undefined);
  const uninstalled = changes.flatMap((change) => {
    const slug = change.group === "removed" ? /^Codex plugin (.+)@packdeck$/.exec(change.name)?.[1] : undefined;
    return slug === undefined ? [] : [path.join(made.homes.codex, "plugins", "cache", "packdeck", slug)];
  });
  for (const file of outside) {
    // A folder on the way to a named file, such as the skills folder a moved skill goes back into.
    const onTheWay = after.get(file) === "folder" && acted.some((change) => change.file!.startsWith(file + path.sep));
    const copy = uninstalled.some((folder) => file === folder || file.startsWith(folder + path.sep));
    assert.ok(onTheWay || copy || acted.some((change) => covers(change, file)), `${label}: Restore changed ${file}, which the list did not name`);
  }
  for (const change of acted) assert.ok(outside.some((file) => covers(change, file)), `${label}: the list named ${change.name} in ${change.file}, which Restore did not change`);
  for (const change of changes) {
    if (change.group !== "kept" || change.file === undefined || acted.some((other) => other.file === change.file)) continue;
    assert.deepEqual(outside.filter((file) => covers(change, file)), [], `${label}: the list said ${change.file} is left as it is`);
  }
}

// Lists, then restores holding that list, and checks the list against what happened.
function listThenRestore(t: TestContext, features: ReadonlySet<Feature>, label: string): { made: ReturnType<typeof library>; plan: RestorePlan } {
  const made = library(t, features);
  const start = tree(made.root);
  const plan = made.open().restorePlan();
  assert.deepEqual(differences(start, tree(made.root)), [], `${label}: listing changed files`);
  let done: RestorePlan | undefined;
  try {
    made.open().restore(false, { expect: plan.sha256, done: (told) => { done = told; } });
  } catch (error) {
    // Restore ends with an error when a moved folder cannot go back, after doing the rest.
    if (!features.has("skillPlaceTaken") || !/stayed in disabled/.test((error as Error).message)) throw error;
  }
  assert.deepEqual(done?.changes, plan.changes, `${label}: Restore did other than it listed`);
  assertListTrue(made, start, tree(made.root), plan.changes, label);
  return { made, plan };
}

const named = (plan: RestorePlan, group: RestoreChange["group"]) => plan.changes.filter((change) => change.group === group).map((change) => change.name);

test("Restore does what its list named: profiles, folders, settings entries, hooks and tool servers", (t) => {
  const { made, plan } = listThenRestore(t, new Set<Feature>(["profile", "skillOff", "hooksOff", "serverOff"]), "all");
  assert.deepEqual(named(plan, "profile"), ["Daily"]);
  assert.deepEqual(plan.changes.filter((change) => change.group === "folder").map((change) => change.file), [made.skill]);
  assert.ok(named(plan, "removed").includes("enabledPlugins.pd-daily@packdeck"), JSON.stringify(plan.changes));
  assert.deepEqual(named(plan, "returned").filter((name) => /^(hook|tool server) /.test(name)).length, 3, JSON.stringify(plan.changes));
  assert.ok(named(plan, "part").some((name) => name.startsWith("tool server ") && name.endsWith(" from toolkit")), JSON.stringify(plan.changes));
  assert.ok(named(plan, "part").some((name) => name.startsWith("hook on ") && name.endsWith(" from toolkit")), JSON.stringify(plan.changes));
  assert.deepEqual(named(plan, "kept"), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(made.settings, "utf8")), OWN_HOOKS);
  assert.equal(fs.readFileSync(made.config, "utf8"), OWN_SERVER);
});

// Restore keeps Codex's marketplace entry while Codex has a copy of a plugin, and its own removal of that copy comes
// first, so a listing has to count the copy as gone. serverOff is what gives Codex a config.toml of the person's own.
test("with a profile's plugin installed in Codex, the list names the marketplace entry Restore takes out", (t) => {
  for (const own of [true, false]) {
    const { made, plan } = listThenRestore(t, new Set<Feature>(["profile", "codexPlugin", ...(own ? ["serverOff" as const] : [])]), own ? "own config.toml" : "no config.toml");
    const listed = plan.changes.filter((change) => change.file === made.config).map((change) => change.name);
    for (const name of ["Codex plugin pd-daily@packdeck", "[marketplaces.packdeck] source", "[marketplaces.packdeck] source_type"]) assert.ok(listed.includes(name), JSON.stringify(plan.changes));
    assert.equal(listed.includes("the whole file, which Packdeck created"), !own, JSON.stringify(plan.changes));
    assert.equal(fs.existsSync(made.config) ? fs.readFileSync(made.config, "utf8") : null, own ? OWN_SERVER : null);
  }
});

test("a plugin the person removed from Codex themselves is not listed as left", (t) => {
  const made = library(t, new Set<Feature>(["profile", "codexPlugin"]));
  // Codex may leave the plugin's folder after its version folder is removed.
  fs.rmSync(path.join(made.homes.codex, "plugins", "cache", "packdeck", "pd-daily", "0.0.0"), { recursive: true });
  const plan = made.open().restorePlan();
  made.open().restore(false, { expect: plan.sha256 });
  assert.deepEqual(plan.changes.filter((change) => change.group === "kept"), []);
  assert.equal(fs.existsSync(made.config), false, "Restore took out what was left of the plugin's settings");
});

test("a settings entry edited by hand and a folder whose place was taken are listed as left, with the reason", (t) => {
  const { made, plan } = listThenRestore(t, new Set<Feature>(["profile", "handEdit", "skillOff", "skillPlaceTaken"]), "edited");
  const kept = plan.changes.filter((change) => change.group === "kept");
  assert.deepEqual(kept.map(({ name, file, reason }) => ({ name, file, reason })), [
    { name: "enabledPlugins.pd-daily@packdeck", file: made.settings, reason: "you changed it after Packdeck wrote it" },
    { name: "mine", file: made.skill, reason: "something else is already there" },
  ]);
  assert.equal(JSON.parse(fs.readFileSync(made.settings, "utf8")).enabledPlugins["pd-daily@packdeck"], false);
});

// A drive that drops out leaves an agent's folder empty, and Restore leaves such a folder alone.
test("an agent's emptied folder is listed as left, and one emptied after the list stops Restore held to it", (t) => {
  const made = library(t, new Set<Feature>(["profile", "hooksOff", "serverOff"]));
  const emptied = [made.homes.claude, made.homes.codex];
  const whole = made.open().restorePlan();
  for (const folder of emptied) for (const name of fs.readdirSync(folder)) fs.rmSync(path.join(folder, name), { recursive: true });
  const before = tree(made.root);
  assert.throws(() => made.open().restore(false, { expect: whole.sha256 }), /has changed since that list, so it changed nothing/);
  assert.deepEqual(differences(before, tree(made.root)), [], "a refused Restore wrote files");

  const plan = made.open().restorePlan();
  assert.deepEqual(differences(before, tree(made.root)), [], "listing changed files");
  const left = (name: string, file: string, reason: string) => ({ group: "kept", name, file, reason });
  const empty = (folder: string) => `Packdeck found ${folder} empty`;
  assert.deepEqual(plan.changes.filter((change) => change.group === "kept"), [
    ...emptied.map((folder) => left("agent folder", folder, "Packdeck found it empty")),
    left("its settings", made.settings, empty(made.homes.claude)),
    left("its settings", made.config, empty(made.homes.codex)),
    left("hook PostToolUse:Edit:echo own-two", made.settings, empty(made.homes.claude)),
    left("hook PreToolUse:Bash:echo own-one", made.settings, empty(made.homes.claude)),
    left("tool server notes", made.config, empty(made.homes.codex)),
  ]);
  let done: RestorePlan | undefined;
  made.open().restore(false, { expect: plan.sha256, done: (told) => { done = told; } });
  assert.deepEqual(done?.changes, plan.changes);
  assertListTrue(made, before, tree(made.root), plan.changes, "emptied folders");
  assert.deepEqual(emptied.map((folder) => fs.readdirSync(folder)), [[], []]);
});

test("a switched-off subagent and command stay where they are while listed, and Restore puts them back", (t) => {
  const made = library(t, new Set<Feature>());
  const files = [path.join(made.homes.claude, "agents", "planner.md"), path.join(made.homes.claude, "commands", "ship.md")];
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `---\nname: ${path.basename(file, ".md")}\ndescription: My own.\n---\nDo it my way.\n`);
  }
  const engine = made.open();
  engine.toggleAgent(engine.agents().find((item) => item.name === "planner")!.id, false, "claude");
  engine.toggleCommand(engine.commands().find((item) => item.name === "ship")!.id, false);
  assert.deepEqual(files.map((file) => fs.existsSync(file)), [false, false]);
  const start = tree(made.root);
  const plan = made.open().restorePlan();
  assert.deepEqual(differences(start, tree(made.root)), [], "listing changed files");
  assert.deepEqual(plan.changes.filter((change) => change.group === "folder").map((change) => change.file).sort(), files);
  made.open().restore(false, { expect: plan.sha256 });
  assertListTrue(made, start, tree(made.root), plan.changes, "subagent and command");
});

test("a plugin left from a renamed profile is listed, removed or left with why", (t) => {
  for (const edited of [false, true]) {
    const made = library(t, new Set<Feature>(["profile"]));
    made.engine.off("Daily");
    made.engine.renameProfile("Daily", "Nightly");
    const folder = path.join(made.homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
    if (edited) fs.writeFileSync(path.join(folder, "mine.txt"), "Kept by me.\n");
    const plan = made.open().restorePlan();
    made.open().restore(false, { expect: plan.sha256 });
    const orphan = plan.changes.filter((change) => change.file === folder);
    assert.deepEqual(orphan.map(({ group, name }) => ({ group, name })), [{ group: edited ? "kept" : "removed", name: "Packdeck's plugin pd-daily, left from a deleted or renamed profile" }]);
    if (edited) assert.match(orphan[0].reason!, /, so it may still hold hooks or tool servers$/);
    assert.equal(fs.existsSync(folder), edited);
  }
});

test("an approvals record Packdeck cannot name from is still withdrawn, and Restore runs", (t) => {
  const made = library(t, new Set<Feature>(["profile"]));
  const record = path.join(made.homes.packdeck, "approvals.json");
  fs.writeFileSync(record, JSON.stringify({ version: 1, approvals: [null] }) + "\n");
  const plan = made.open().restorePlan();
  made.open().restore(false, { expect: plan.sha256 });
  assert.deepEqual(named(plan, "part"), ["every hook and tool server you allowed"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(record, "utf8")).approvals, []);
  assert.deepEqual(made.open().status().profiles.map((profile) => profile.on), [false]);
});

test("a hooks file the person broke is listed as left, and Restore goes on", (t) => {
  const made = library(t, new Set<Feature>(["skillOff"]));
  const file = path.join(made.homes.gemini, "hooks.json");
  fs.mkdirSync(made.homes.gemini, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ mine: { enabled: true, Stop: [{ type: "command", command: "echo mine" }] } }, null, 2) + "\n");
  const engine = made.open();
  engine.toggleHook(engine.hooks({ harness: "antigravity" })[0].id, false, "antigravity");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").slice(0, -3));
  const broken = fs.readFileSync(file, "utf8");
  const plan = made.open().restorePlan();
  made.open().restore(false, { expect: plan.sha256 });
  assert.deepEqual(plan.changes.filter((change) => change.file === file), [{ group: "kept", name: "mine.enabled", file, reason: "the file is not valid JSON" }]);
  assert.equal(fs.readFileSync(file, "utf8"), broken);
  assert.equal(fs.existsSync(made.skill), true);
});

// The list is read while the write is half done; finishing it, which Restore does first, changes what Restore finds.
test("a list an interrupted write's recovery changes stops Restore, which names what it had already done", (t) => {
  const made = library(t, new Set<Feature>(["profile", "hooksOff"]));
  const views = process.platform === "linux" && process.arch === "x64" ? codeViews(made.homes.packdeck) : null;
  if (views) {
    views.add(localPackage(made.root));
    views.review(viewId).apply();
  }
  // Stops as soon as the profile is recorded as off, before the set that switched it off is finished.
  const script = `
    import fs from "node:fs";
    import path from "node:path";
    import { openEngine } from ${JSON.stringify(new URL("../src/engine.ts", import.meta.url).href)};
    const engine = openEngine({ ...JSON.parse(process.argv[1]), registerWithCli: false });
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (path.basename(to) === "profiles.json") process.exit(91);
    };
    engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: false }] });
  `;
  const config = { home: made.homes.packdeck, homes: made.homes, allowRoots: entityAllowRoots(made.homes) };
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script, JSON.stringify(config)], { env: fileOnlyEnv(made.root), encoding: "utf8", timeout: 60_000 });
  assert.equal(child.status, 91, child.stderr);
  const plan = made.open().restorePlan();
  let refusal = "";
  assert.throws(() => made.open().restore(false, { expect: plan.sha256 }), (error: Error) => { refusal = error.message; return true; });
  const done = views ? "took back your yes for local code views and finished an interrupted plugin write" : "finished an interrupted plugin write";
  assert.ok(refusal.startsWith(`What Restore would do has changed since that list, so it put nothing back. Before it found that, it ${done}.`), refusal);
  if (views) assert.deepEqual(plan.changes.filter((change) => change.group === "permission").map((change) => change.name), ["your yes for local code views"]);
  // Nothing was put back: the profile the recovery switched on again is still on.
  assert.deepEqual(made.open().status().profiles.map((profile) => profile.on), [true]);
});

test("translated tool servers are listed as removed, and one the person changed as left", (t) => {
  const { homes, files } = translationSettings(scratchFolder(t, "packdeck-restore-plan-translated-"));
  const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes) });
  const engine = open();
  engine.applyMcpTranslation(linearSpec, engine.previewMcpTranslation(linearSpec).sha256);
  fs.writeFileSync(files.claude, fs.readFileSync(files.claude, "utf8").replace("https://mcp.linear.app/mcp", "https://mcp.linear.app/mcp?mine=1"));
  const edited = fs.readFileSync(files.claude, "utf8");
  const plan = open().restorePlan();
  let done: RestorePlan | undefined;
  open().restore(false, { expect: plan.sha256, done: (told) => { done = told; } });
  assert.deepEqual(done?.changes, plan.changes);
  assert.deepEqual(plan.changes.filter((change) => change.group === "kept").map((change) => change.file), [files.claude]);
  const removed = plan.changes.filter((change) => change.group === "part").map((change) => change.file);
  assert.deepEqual(removed.sort(), Object.values(files).filter((file) => file !== files.claude).sort());
  assert.equal(fs.readFileSync(files.claude, "utf8"), edited);
});

// Restores holding the list, and checks that the files it named for removal as a whole are exactly those Restore then
// removed, apart from Packdeck's own folder and the files inside a folder the list names. Returns them.
function removedWhole(open: () => ReturnType<typeof openEngine>, root: string, label: string): string[] {
  const before = tree(root);
  const plan = open().restorePlan();
  let done: RestorePlan | undefined;
  open().restore(false, { expect: plan.sha256, done: (told) => { done = told; } });
  assert.deepEqual(done?.changes, plan.changes, `${label}: Restore did other than it listed`);
  const after = tree(root);
  const folders = [path.join(root, ".packdeck"), ...plan.changes.flatMap((change) => change.file ?? [])];
  const removed = [...before].filter(([file, holds]) => holds !== "folder" && !after.has(file) && !folders.some((folder) => file.startsWith(folder + path.sep))).map(([file]) => file).sort();
  assert.deepEqual(plan.changes.filter((change) => change.name === "the whole file, which Packdeck created").map((change) => change.file).sort(), removed, label);
  return removed;
}

function withProfile(engine: ReturnType<typeof openEngine>): void {
  engine.add(path.join(fixtures, "toolkit"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "toolkit");
}

test("a settings file that a profile switch and a translated tool server both wrote is listed as removed only when Restore removes it", (t) => {
  for (const order of [["switch", "translate"], ["translate", "switch"]] as const) {
    for (const grok of [null, "", 'model = "gpt-5.4"\n']) {
      const label = `${order.join(", ")}, with ${JSON.stringify(grok)} in Grok Build's file`;
      const root = fs.realpathSync.native(scratchFolder(t, "packdeck-restore-plan-shared-"));
      const { homes, files } = translationSettings(root);
      if (grok === null) fs.unlinkSync(files.grok);
      else fs.writeFileSync(files.grok, grok);
      const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
      const engine = open();
      withProfile(engine);
      for (const step of order) step === "switch" ? engine.on("Daily") : engine.applyMcpTranslation(linearSpec, engine.previewMcpTranslation(linearSpec).sha256);
      const removed = removedWhole(open, root, label);
      assert.equal(removed.includes(files.grok), grok === null, label);
    }
  }
});

test("a created settings file that a switched-off tool server still has to go back into is not listed as removed", (t) => {
  const root = fs.realpathSync.native(scratchFolder(t, "packdeck-restore-plan-waiting-"));
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.claude, { recursive: true });
  const settings = path.join(homes.claude, "settings.json");
  const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const engine = open();
  withProfile(engine);
  engine.on("Daily");
  fs.writeFileSync(settings, JSON.stringify({ ...JSON.parse(fs.readFileSync(settings, "utf8")), mcpServers: { docs: { command: "docs-server" } } }));
  engine.toggleMcpServer("claude-settings:mcp:docs", false);
  // Without its mcpServers key the server cannot go back, so Restore keeps its record and the file.
  const { mcpServers, ...rest } = JSON.parse(fs.readFileSync(settings, "utf8"));
  fs.writeFileSync(settings, JSON.stringify(rest));
  assert.deepEqual(removedWhole(open, root, "the server cannot go back"), []);
  fs.writeFileSync(settings, JSON.stringify({ mcpServers }));
  assert.deepEqual(removedWhole(open, root, "the server goes back"), []);
});

test("Restore held to a list writes nothing once an edit changes what it would do", (t) => {
  const made = library(t, new Set<Feature>(["profile", "skillOff", "hooksOff"]));
  const plan = made.open().restorePlan();
  const value = JSON.parse(fs.readFileSync(made.settings, "utf8")) as { enabledPlugins: Record<string, boolean> };
  value.enabledPlugins["pd-daily@packdeck"] = false;
  fs.writeFileSync(made.settings, JSON.stringify(value, null, 2) + "\n");
  const before = tree(made.root);
  assert.throws(() => made.open().restore(false, { expect: plan.sha256 }), /has changed since that list, so it changed nothing/);
  assert.deepEqual(differences(before, tree(made.root)), []);
});

test("an edit that leaves the list as it was does not stop Restore held to it", (t) => {
  const made = library(t, new Set<Feature>(["profile", "hooksOff"]));
  const plan = made.open().restorePlan();
  const value = JSON.parse(fs.readFileSync(made.settings, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(made.settings, JSON.stringify({ ...value, theme: "dark" }, null, 2) + "\n");
  made.open().restore(false, { expect: plan.sha256 });
  assert.equal(JSON.parse(fs.readFileSync(made.settings, "utf8")).theme, "dark");
  assert.deepEqual(made.open().restorePlan().changes, []);
});

// What a person may change between reading the list and pressing Restore, and whether that changes what Restore would do.
const LATER_EDITS: ReadonlyArray<{ name: string; applies: (features: ReadonlySet<Feature>) => boolean; changesList: (features: ReadonlySet<Feature>) => boolean; make: (made: ReturnType<typeof library>) => void }> = [
  { name: "nothing", applies: () => true, changesList: () => false, make: () => {} },
  {
    name: "an unrelated setting",
    applies: () => true,
    // Restore removes a settings.json Packdeck created only while nothing else is in it.
    changesList: (features) => features.has("profile") && !features.has("hooksOff") && !features.has("handEdit"),
    make: (made) => {
      const value = fs.existsSync(made.settings) ? (JSON.parse(fs.readFileSync(made.settings, "utf8")) as object) : {};
      fs.writeFileSync(made.settings, JSON.stringify({ ...value, theme: "dark" }, null, 2) + "\n");
    },
  },
  {
    name: "the plugin turned off by hand",
    applies: (features) => features.has("profile") && !features.has("handEdit"),
    changesList: () => true,
    make: (made) => {
      const value = JSON.parse(fs.readFileSync(made.settings, "utf8")) as { enabledPlugins: Record<string, boolean> };
      value.enabledPlugins["pd-daily@packdeck"] = false;
      fs.writeFileSync(made.settings, JSON.stringify(value, null, 2) + "\n");
    },
  },
  {
    name: "the switched-off skill's place taken",
    applies: (features) => features.has("skillOff") && !features.has("skillPlaceTaken"),
    changesList: () => true,
    make: (made) => fs.mkdirSync(made.skill, { recursive: true }),
  },
];

// Bounded check of three rules on every library the features above can make, each with every later edit that applies:
// listing changes no file; Restore does every change its list names and no other; and once an edit changes what it would
// do it writes nothing.
test("for every combination of library state and later edit, the list and Restore agree or Restore writes nothing", (t) => {
  for (let bits = 0; bits < 1 << FEATURES.length; bits++) {
    const features = new Set<Feature>(FEATURES.filter((_, index) => bits & (1 << index)));
    // Without a profile there is no plugin for Codex to install.
    if (features.has("codexPlugin") && !features.has("profile")) continue;
    for (const edit of LATER_EDITS.filter((candidate) => candidate.applies(features))) {
      const label = `${[...features].join("+") || "empty library"}, then ${edit.name}`;
      const made = library(t, features);
      const start = tree(made.root);
      const plan = made.open().restorePlan();
      assert.deepEqual(differences(start, tree(made.root)), [], `${label}: listing changed files`);
      edit.make(made);
      const before = tree(made.root);
      let done: RestorePlan | undefined;
      let failure: Error | undefined;
      try {
        made.open().restore(false, { expect: plan.sha256, done: (told) => { done = told; } });
      } catch (error) {
        failure = error as Error;
      }
      if (edit.changesList(features)) {
        assert.match(failure?.message ?? "Restore ran", /has changed since that list, so it changed nothing/, label);
        assert.deepEqual(differences(before, tree(made.root)), [], `${label}: a refused Restore wrote files`);
        continue;
      }
      // A moved folder whose place is taken ends Restore with an error, after it has done the rest.
      if (failure && !(features.has("skillOff") && features.has("skillPlaceTaken") && /stayed in disabled/.test(failure.message))) throw new Error(`${label}: ${failure.message}`);
      assert.deepEqual(done?.changes, plan.changes, `${label}: Restore did other than it listed`);
      assertListTrue(made, before, tree(made.root), plan.changes, label);
    }
  }
});

test("a stashed Grok hook is listed as kept when disabled-hooks blocks it, and as returned when Restore clears disabled-hooks first", (t) => {
  const grokLine = "global/audit:pre_tool_use[0].hooks[0]";
  const setupGrok = () => {
    const root = fs.realpathSync.native(scratchFolder(t, "packdeck-restore-plan-grok-"));
    const homes = defaultHomes(root);
    const hooksDir = path.join(homes.grok, "hooks");
    fs.mkdirSync(hooksDir, { recursive: true });
    const auditFile = path.join(hooksDir, "audit.json");
    const disabledFile = path.join(homes.grok, "disabled-hooks");
    const originalAudit = JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo grok-audit" }] }] },
    }, null, 2) + "\n";
    fs.writeFileSync(auditFile, originalAudit);
    const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const hook = open().hooks({ harness: "grok" }).find((item) => item.sourceFile === auditFile)!;
    open().toggleHook(hook.id, false, "grok");
    return { root, homes, auditFile, disabledFile, originalAudit, open };
  };

  // Without a journaled restore of disabled-hooks, both the list and real Restore leave the stashed hook out.
  const blocked = setupGrok();
  fs.writeFileSync(blocked.disabledFile, `${grokLine}\n`);
  const blockedStart = tree(blocked.root);
  const blockedPlan = blocked.open().restorePlan();
  assert.deepEqual(differences(blockedStart, tree(blocked.root)), []);
  const kept = blockedPlan.changes.find((change) => change.group === "kept" && change.file === blocked.auditFile);
  assert.ok(kept, `expected kept Grok hook: ${JSON.stringify(blockedPlan.changes)}`);
  assert.match(kept.reason ?? "", /would keep the restored hook disabled/);
  assert.equal(blockedPlan.changes.some((change) => change.group === "returned" && change.file === blocked.auditFile), false);
  let blockedDone: RestorePlan | undefined;
  blocked.open().restore(false, { expect: blockedPlan.sha256, done: (told) => { blockedDone = told; } });
  assert.deepEqual(blockedDone?.changes, blockedPlan.changes);
  assert.deepEqual(JSON.parse(fs.readFileSync(blocked.auditFile, "utf8")).hooks, {});
  assert.equal(fs.readFileSync(blocked.disabledFile, "utf8"), `${grokLine}\n`);

  // With a journaled disabled-hooks entry, Restore clears the line before unstashing: test both removing the file (created)
  // and keeping a user's own line (edited), so the listing exercises both null and string RestoreRun entries.
  for (const keepNote of [false, true]) {
    const label = keepNote ? "edited disabled-hooks" : "removed disabled-hooks";
    const cleared = setupGrok();
    const disabledText = keepNote ? `# own note\n${grokLine}\n` : `${grokLine}\n`;
    fs.writeFileSync(cleared.disabledFile, disabledText);
    saveState(cleared.homes.packdeck, {
      version: 1,
      files: {
        [cleared.disabledFile]: {
          path: cleared.disabledFile,
          backup: null,
          created: !keepNote,
          entries: [{ pointer: `line:${encodeURIComponent(grokLine)}`, before: "absent", wrote: "present" }],
        },
      },
      takeovers: [],
    });
    const start = tree(cleared.root);
    const plan = cleared.open().restorePlan();
    assert.deepEqual(differences(start, tree(cleared.root)), [], `${label}: listing changed files`);
    assert.equal(plan.changes.some((change) => change.group === "kept" && change.file === cleared.auditFile), false, `${label}: ${JSON.stringify(plan.changes)}`);
    assert.equal(plan.changes.some((change) => change.group === "returned" && change.file === cleared.auditFile), true, `${label}: ${JSON.stringify(plan.changes)}`);
    assert.equal(plan.changes.some((change) => change.group === "removed" && change.name === grokLine && change.file === cleared.disabledFile), true, `${label}: ${JSON.stringify(plan.changes)}`);
    assert.equal(plan.changes.some((change) => change.group === "removed" && change.name === "the whole file, which Packdeck created" && change.file === cleared.disabledFile), !keepNote, `${label}: ${JSON.stringify(plan.changes)}`);
    let done: RestorePlan | undefined;
    cleared.open().restore(false, { expect: plan.sha256, done: (told) => { done = told; } });
    assert.deepEqual(done?.changes, plan.changes, label);
    assert.equal(fs.readFileSync(cleared.auditFile, "utf8"), cleared.originalAudit, label);
    assert.equal(fs.existsSync(cleared.disabledFile), keepNote, label);
    if (keepNote) assert.equal(fs.readFileSync(cleared.disabledFile, "utf8"), "# own note\n", label);
  }
});

test("packdeck restore --dry-run prints what Restore would do and changes nothing, and --hash holds Restore to it", (t) => {
  const made = library(t, new Set<Feature>(["profile", "hooksOff"]));
  const run = (home: string, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], { env: fileOnlyEnv(home), encoding: "utf8", timeout: 60_000 });
  const start = tree(made.root);
  const listed = run(made.root, "restore", "--dry-run", "--json");
  assert.equal(listed.status, 0, listed.stderr);
  const plan = JSON.parse(listed.stdout) as RestorePlan;
  assert.deepEqual(plan.changes, made.open().restorePlan().changes);
  const words = run(made.root, "restore", "--dry-run");
  assert.match(words.stdout, /^Profiles turned off:\n  Daily$/m);
  assert.ok(words.stdout.includes(`packdeck restore --hash ${plan.sha256}`), words.stdout);
  // An agent can keep its copy of a part the list says is removed, so the command warns of it as the window does.
  assert.match(words.stdout, /^Agent copies that still hold a hook or tool server are named after Restore runs\.$/m);
  assert.deepEqual(differences(start, tree(made.root)), [], "listing changed files");

  const stale = run(made.root, "restore", "--hash", "0".repeat(64));
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /has changed since that list, so it changed nothing\. Run packdeck restore --dry-run/);
  assert.deepEqual(differences(start, tree(made.root)), []);
  const held = run(made.root, "restore", "--hash", plan.sha256);
  assert.equal(held.status, 0, held.stderr);
  assert.deepEqual(made.open().restorePlan().changes, []);

  const fresh = scratchFolder(t, "packdeck-restore-plan-fresh-");
  assert.match(run(fresh, "restore", "--dry-run").stdout, /^Restore has nothing to put back\.$/m);
  assert.deepEqual(fs.readdirSync(fresh), [], "listing made a library");
});
