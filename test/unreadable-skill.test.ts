// Intent: a report that one SKILL.md without read permission left the desktop app showing nothing but the error and
// stopped packdeck blind-spots. Both must still show everything else and name the file they could not read. VISION.md:
// "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so."
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { computeBlindSpots } from "../src/blind-spots.ts";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { denyList, denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));

// withDesktop is false where Claude Code must be the only reader of its folder, which the Grok Build desktop app reads too.
function setup(t: TestContext, withDesktop = true) {
  const root = scratchFolder(t, "packdeck-unreadable-");
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex, ...(withDesktop ? [homes.cursor!] : [])]) fs.mkdirSync(home, { recursive: true });
  const rootPath = (id: string) => homes.skillRoots.find((item) => item.id === id)!.path;
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  // Writes a skill and returns its SKILL.md.
  const skill = (folder: string, name: string, description: string) =>
    write(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nRead the project's instructions first.\n`);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const snapshot = () => createPanelRequests(engine)["packdeck.snapshot"]();
  return { root, homes, engine, snapshot, rootPath, write, skill };
}

test("the desktop's snapshot lists everything else beside a SKILL.md it cannot read, and names, locks and later frees that skill", { skip: readsEverything }, (t) => {
  const { homes, engine, snapshot, rootPath, skill } = setup(t);
  const claude = rootPath("claude");
  // The name differs from the folder, as in published skill sets, so only an earlier scan can know it.
  const file = skill(path.join(claude, "release-notes"), "team:release-notes", "Drafts release notes from merged pull requests");
  skill(path.join(claude, "code-review"), "code-review", "Reviews a pull request for regressions");
  skill(path.join(rootPath("agents"), "deploy-checks"), "deploy-checks", "Runs the checks a deploy needs");
  const settings = path.join(homes.claude, "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "npm run lint" }] }] } }));
  fs.writeFileSync(path.join(homes.codex, "config.toml"), '[mcp_servers.docs]\ncommand = "docs-server"\n');
  const before = snapshot();
  assert.deepEqual(before.installed.map((item) => item.name), ["code-review", "team:release-notes", "deploy-checks"]);
  assert.equal(before.hooks.length, 1);
  assert.equal(before.mcpServers.length, 1);

  const allowRead = denyRead(file);
  const during = snapshot();
  const locked = during.installed.find((item) => item.unreadable)!;
  assert.match(locked.unreadable!, /^(EACCES|EPERM)$/);
  assert.equal(locked.name, "team:release-notes");
  assert.equal(path.join(locked.directory, "SKILL.md"), file);
  assert.deepEqual(during.installed.filter((item) => item !== locked), before.installed.filter((item) => item.key !== locked.key));
  assert.deepEqual([during.hooks, during.mcpServers], [before.hooks, before.mcpServers]);

  const target = { packId: locked.packId, relativePath: "release-notes" };
  const unchanged = fs.readFileSync(settings, "utf8");
  assert.throws(() => engine.toggleInstalledSkill({ ...target, enabled: false }), (error: Error) => error.message.includes(file));
  assert.equal(fs.readFileSync(settings, "utf8"), unchanged);
  const current = engine.previewCurrentStateProfile();
  assert.deepEqual(current.members.map((member) => member.skillName), ["deploy-checks", "code-review"]);
  assert.deepEqual(current.omitted.filter((item) => item.detail.includes(file)).map((item) => [item.reason, item.name]), [["unreadable-skill", "team:release-notes"]]);

  allowRead();
  assert.deepEqual(snapshot().installed, before.installed);
  engine.toggleInstalledSkill({ ...target, harness: "claude", enabled: false });
  assert.match(fs.readFileSync(settings, "utf8"), /"team:release-notes": "off"/);
});

test("a profile that holds a skill by name still loads when another copy of that name cannot be read", { skip: readsEverything }, (t) => {
  const { engine, snapshot, rootPath, skill } = setup(t);
  const claude = rootPath("claude");
  skill(path.join(claude, "code-review"), "code-review", "Reviews a pull request for regressions");
  const copy = skill(path.join(claude, "archive", "code-review"), "code-review", "Reviews a pull request for regressions");
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude", "code-review");
  engine.on("Daily");
  denyRead(copy);
  assert.deepEqual(snapshot().installed.map((item) => [item.relativePath, Boolean(item.unreadable)]), [["archive/code-review", true], ["code-review", false]]);
});

test("a published copy that cannot be read is named and the desktop's snapshot still lists everything", { skip: readsEverything }, (t) => {
  const { root, homes, engine, snapshot, rootPath, skill } = setup(t);
  skill(path.join(rootPath("claude"), "code-review"), "code-review", "Reviews a pull request for regressions");
  skill(path.join(root, "team-pack", "release-notes"), "release-notes", "Drafts release notes from merged pull requests");
  const pack = engine.add(path.join(root, "team-pack"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id);
  engine.on("Daily");
  const published = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily", "skills", "release-notes", "SKILL.md");
  denyRead(published);
  const { installed, dedupe } = snapshot();
  assert.deepEqual(installed.map((item) => item.name), ["code-review"]);
  assert.ok(dedupe.warnings.some((warning) => warning.path === published));
});

test("a published SKILL.md that is a link to itself is named, and packdeck dedupe still reports", { skip: process.platform === "win32" && "Links to files need a right that Windows accounts lack by default." }, (t) => {
  const { root, homes, engine, skill } = setup(t);
  skill(path.join(root, "team-pack", "release-notes"), "release-notes", "Drafts release notes from merged pull requests");
  const pack = engine.add(path.join(root, "team-pack"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id);
  engine.on("Daily");
  const published = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily", "skills", "release-notes", "SKILL.md");
  fs.rmSync(published);
  fs.symlinkSync("SKILL.md", published);
  assert.ok(engine.dedupe({}).warnings.some((warning) => warning.path === published));
});

test("other skills, profiles and All off still switch beside a SKILL.md that cannot be read, and a switch of several names the one left out", { skip: readsEverything }, (t) => {
  const { root, homes, engine, rootPath, skill } = setup(t);
  // Grok Build switches by name, so switching a library skill off for it reads its skill folders once more.
  fs.mkdirSync(homes.grok, { recursive: true });
  const claude = rootPath("claude");
  skill(path.join(claude, "code-review"), "code-review", "Reviews a pull request for regressions");
  const file = skill(path.join(claude, "release"), "release-notes", "Drafts release notes from merged pull requests");
  skill(path.join(root, "team-pack", "release-notes"), "release-notes", "Drafts the team's release notes");
  skill(path.join(root, "team-pack", "sql-tuning"), "sql-tuning", "Finds slow queries");
  const pack = engine.add(path.join(root, "team-pack"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id);
  engine.scan();
  denyRead(file);
  const claudeSkills = () => JSON.parse(fs.readFileSync(path.join(homes.claude, "settings.json"), "utf8")).skillOverrides ?? {};
  const names = (report: { effects: string[] }) => report.effects.filter((line) => line.startsWith(`Packdeck could not read ${file} (`)).length;

  engine.skillSwitch("sql-tuning", false, pack.id);
  const held = engine.skillSwitch("release-notes", false, pack.id);
  assert.ok(held.effects.some((line) => line.startsWith(`${agentName("grok")} still has a skill named release-notes: another skill with that name is in a folder ${agentName("grok")} reads`)), held.effects.join("\n"));
  engine.on("Daily");
  engine.off("Daily");

  assert.equal(names(engine.toggleInstalledMany({ items: [{ packId: "installed:claude", relativePath: "code-review" }, { packId: "installed:claude", relativePath: "release" }], enabled: false })), 1);
  assert.equal(claudeSkills()["code-review"], "off");
  assert.equal(names(engine.packSwitch("installed:claude", true)), 1);
  assert.equal(claudeSkills()["code-review"], undefined);
  assert.equal(names(engine.allPacksOff()), 1);
  assert.equal(claudeSkills()["code-review"], "off");
  // Everything readable is off already, so only the skill left out is reported.
  assert.equal(names(engine.packSwitch("installed:claude", false)), 1);
  assert.equal(names(engine.allPacksOff()), 1);

  const { target } = engine.previewTerminalLaunch({ target: { kind: "skill", packId: "installed:claude", name: "release-notes" }, harness: "claude", cwd: root });
  assert.ok(target.inactiveHint?.startsWith(`Packdeck could not read ${file} (`), target.inactiveHint ?? "no hint");
});

test("a skill whose SKILL.md cannot be read is not counted as loaded, and does not replace or repeat a readable one", { skip: readsEverything }, (t) => {
  const { homes, engine, rootPath, skill } = setup(t, false);
  const workspace = path.join(homes.userHome!, "web-shop");
  const files = [
    skill(path.join(rootPath("claude"), "release-notes"), "release-notes", "Drafts release notes from merged pull requests"),
    skill(path.join(workspace, ".claude", "skills", "code-review"), "code-review", "Reviews a pull request the way this project asks"),
  ];
  skill(path.join(rootPath("claude"), "code-review"), "code-review", "Reviews a pull request for regressions");
  engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "release-notes", harness: "claude", enabled: false });
  const skipped = () => computeBlindSpots(homes, homes.packdeck, { workspaceDir: workspace }).skippedFolders.flatMap((item) => item.skills);
  assert.ok(!skipped().includes("release-notes"), "a skill switched off is not one another agent misses");
  files.forEach(denyRead);

  const agent = engine.loadout({ workspaceDir: workspace }).agents.find((item) => item.harness === "claude")!;
  const entries = agent.entries.filter((entry) => entry.kind === "skill").map((entry) => [entry.scope, entry.name, entry.resolution]).sort();
  assert.deepEqual(entries, [["installed", "code-review", "active"], ["installed", "release-notes", "disabled"], ["workspace", "code-review", "disabled"]]);
  assert.ok(agent.entries.find((entry) => entry.name === "release-notes")!.statusDetail!.includes(files[0]));
  assert.ok(!skipped().includes("release-notes"));
});

test("a profile that is on keeps loading when one of two same-named copies in a library pack cannot be read", { skip: readsEverything }, (t) => {
  const { root, homes, engine, snapshot, rootPath, skill } = setup(t);
  skill(path.join(rootPath("claude"), "sql-tuning"), "sql-tuning", "Finds slow queries");
  for (const folder of ["claude", "codex"]) skill(path.join(root, "team-pack", folder, "release-notes"), "release-notes", "Drafts release notes from merged pull requests");
  const pack = engine.add(path.join(root, "team-pack"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id, "release-notes");
  engine.on("Daily");
  const [first] = engine.list().packs.find((item) => item.id === pack.id)!.skills;
  denyRead(path.join(first.directory, "SKILL.md"));
  assert.deepEqual(snapshot().installed.map((item) => item.name), ["sql-tuning"]);
  engine.off("Daily");
  engine.on("Daily");
  assert.ok(fs.existsSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily", "skills", "release-notes", "SKILL.md")));
});

test("packdeck blind-spots and packdeck scan name a SKILL.md they cannot read and still report the rest", { skip: readsEverything }, (t) => {
  const { root, rootPath, skill } = setup(t);
  skill(path.join(rootPath("agents"), "deploy-checks"), "deploy-checks", "Runs the checks a deploy needs");
  skill(path.join(rootPath("claude"), "code-review"), "code-review", "Reviews a pull request for regressions");
  const file = skill(path.join(rootPath("claude"), "release-notes"), "release-notes", "Drafts release notes from merged pull requests");
  denyRead(file);
  const env = fileOnlyEnv(root);
  const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env });

  const audit = run("blind-spots");
  assert.equal(audit.status, 0, audit.stderr);
  assert.ok(audit.stdout.includes(`${file}: Could not read SKILL.md: `), audit.stdout);
  assert.match(audit.stdout, /Claude Code does not read .*deploy-checks/);

  const scan = run("scan");
  assert.equal(scan.status, 0, scan.stderr);
  assert.deepEqual(JSON.parse(scan.stdout).map((item: { name: string }) => item.name), ["code-review", "release-notes", "deploy-checks"]);
  assert.ok(scan.stderr.includes(file), scan.stderr);
});

// Bounded check of one rule on the real scan and switches: whichever SKILL.md files cannot be read, every skill stays
// listed, under the name last read from its file or, when Packdeck never read it, its folder's name. A readable one keeps
// the states it had, and an unreadable one is marked and refuses to be switched, naming its file. Every combination of the
// six files below is tried, each step changing one file, both with an earlier scan's record and on a first scan.
test("whichever of six SKILL.md files cannot be read, every readable skill keeps its name and states and every unreadable one is listed and locked", { skip: readsEverything }, (t) => {
  const { root, homes, engine, rootPath, skill } = setup(t);
  const cursor = rootPath("cursor");
  const files = [
    skill(path.join(rootPath("claude"), "release-notes"), "team:release-notes", "Switched by name in Claude Code's settings"),
    skill(path.join(rootPath("agents"), "deploy-checks"), "deploy-checks", "Switched by its path in Codex's settings"),
    skill(path.join(cursor, "suite"), "suite", "Holds another skill, so its folder is not moved"),
    skill(path.join(cursor, "suite", "lint"), "suite:lint", "Lies inside another skill's folder"),
    skill(path.join(cursor, "style-guide"), "style-guide", "A linked skill leads here, so its folder is not moved"),
    skill(path.join(cursor, "sql-tuning"), "sql-tuning", "Switched by moving its folder"),
  ];
  // The link is in another agent's folder, because a skill reached twice within one folder is listed once.
  fs.symlinkSync(path.join(cursor, "style-guide"), path.join(rootPath("claude"), "house-style"), process.platform === "win32" ? "junction" : "dir");
  const readable = engine.installed();
  assert.equal(readable.length, 7);
  const fileOf = (item: { directory: string }) => fs.realpathSync(item.directory) + path.sep + "SKILL.md";
  const denied = new Map<string, () => void>();

  let tried = 0;
  for (let step = 0; step < 2 ** files.length; step += 1) {
    if (step > 0) {
      // The lowest set bit of the step picks the one file to change, which visits every combination once.
      const file = files[31 - Math.clz32(step & -step)];
      const allowRead = denied.get(file);
      if (allowRead) { allowRead(); denied.delete(file); }
      else denied.set(file, denyRead(file));
    }
    const label = [...denied.keys()].map((file) => path.basename(path.dirname(file))).join(", ") || "none";
    const now = engine.installed();
    assert.deepEqual(now.map((item) => [item.key, item.name]), readable.map((item) => [item.key, item.name]), `unreadable: ${label}`);
    for (const [index, item] of now.entries()) {
      if (!denied.has(fileOf(item))) {
        assert.deepEqual(item, readable[index], `${item.key}, unreadable: ${label}`);
        continue;
      }
      assert.match(item.unreadable!, /^(EACCES|EPERM)$/);
      const file = path.join(item.directory, "SKILL.md");
      for (const harness of [undefined, ...item.harnesses]) {
        assert.throws(() => engine.toggleInstalledSkill({ packId: item.packId, relativePath: item.relativePath, harness, enabled: false }),
          (error: Error) => error.message.includes(file), `${item.key} for ${harness ?? "every agent"}, unreadable: ${label}`);
      }
    }
    const home = path.join(root, "first-scan", String(step));
    const first = openEngine({ home, homes: { ...homes, packdeck: home }, allowRoots: [root], registerWithCli: false }).installed();
    assert.deepEqual(first.map((item) => item.key).sort(), readable.map((item) => item.key).sort(), `first scan, unreadable: ${label}`);
    for (const item of first) {
      const known = readable.find((entry) => entry.key === item.key)!;
      if (!denied.has(fileOf(item))) assert.deepEqual(item, known, `${item.key} on a first scan, unreadable: ${label}`);
      else assert.deepEqual([item.name, Boolean(item.unreadable), item.states.some((state) => state.canToggle)], [path.basename(item.directory), true, false], `${item.key} on a first scan, unreadable: ${label}`);
    }
    tried += 1;
  }
  assert.equal(tried, 64);
  assert.equal(denied.size, 1, "the last combination leaves one file unreadable");
});

// One file or folder a saved profile publishes: the place in the plugin of its copy, or of the one file the folder holds,
// whichever agents' skill folder that is in, and the words a message uses when the profile is written without it.
// team names the library skill a file belongs to, which leaves the profile while its switch is off.
type Held = { profile: "Daily" | "Release"; file: string; copy: string; what: string; team?: string };

// Tries every combination of the files and folders in deny, each held by a profile, being unreadable. From each combination
// of the two profiles being on, it takes each action and holds it to one rule: the action goes through, every profile's
// plugin holds exactly its readable files (after Restore, no other), and what is left out is named once per profile with
// its file or folder, by the place that has when the action ends. The steps between the actions are held to the same rule.
// Returns how many cases it tried.
//
// Packdeck switches a skill off in the agents' settings and, for an agent that has no such setting, by moving its folder
// away. With Kimi Code's folder there, both happen, and the skill named in switched is also switched for Kimi Code alone,
// which only moves its folder. A skill's folder stays in place while a folder in it is closed, so such a skill is not
// switched for Kimi Code alone.
function switchBesideUnreadable({ homes, engine, rootPath, skill }: ReturnType<typeof setup>, held: Held[], { deny = [...new Set(held.map((item) => item.file))], switched = "code-review" } = {}): number {
  const skills = rootPath("claude");
  skill(path.join(skills, "code-review"), "code-review", "Reviews a pull request for regressions");
  engine.scan();
  const moves = fs.existsSync(homes.kimi!);
  const profiles = [...new Set(held.map((item) => item.profile))];
  const settings = path.join(homes.claude, "settings.json");
  const installed = fs.readdirSync(skills).sort();
  const team = [...new Set(held.flatMap((item) => item.team ?? []))];
  // The skills Claude Code's settings switch off, the team's included, and those whose folder is moved away.
  type State = { on: string[]; off: string[]; away: string[] };
  const state = (): State => ({
    on: engine.status().profiles.filter((profile) => profile.on).map((profile) => profile.name).sort(),
    off: Object.entries(fs.existsSync(settings) ? JSON.parse(fs.readFileSync(settings, "utf8")).skillOverrides ?? {} : {}).filter(([name, value]) => [...installed, ...team].includes(name) && value === "off").map(([name]) => name).sort(),
    away: installed.filter((name) => !fs.existsSync(path.join(skills, name))),
  });
  const place = (file: string, now: State) => {
    const inside = path.relative(skills, file);
    return now.away.includes(inside.split(path.sep)[0]) ? path.join(homes.packdeck, "disabled", "claude", inside) : file;
  };
  const published = (profile: string) => {
    const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", `pd-${profile.toLowerCase()}`);
    const copies = (fs.readdirSync(plugin, { recursive: true }) as string[]).filter((file) => file.endsWith(".md"));
    return [...new Set(copies.map((file) => file.replaceAll("\\", "/").replace(/^(?:\w+-)?skills\//, "")))].sort();
  };
  const flipProfile = (name: string) => ({
    run: (was: State) => (was.on.includes(name) ? engine.off(name) : engine.on(name)).effects,
    next: (was: State): State => ({ ...was, on: was.on.includes(name) ? was.on.filter((item) => item !== name) : [...was.on, name].sort() }),
  });
  const folders = deny.filter((file) => fs.statSync(file).isDirectory());
  const holdsClosed = (name: string) => unreadable.some((file) => folders.includes(file) && file.startsWith(path.join(skills, name) + path.sep));
  const movable = (names: string[]) => names.filter((name) => !holdsClosed(name));
  const without = (names: string[]) => names.filter((name) => name !== switched);
  const flipSkill = (harness?: "kimi") => ({
    run: (was: State) => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: switched, harness, enabled: (harness ? was.away : was.off).includes(switched) }).effects,
    next: (was: State): State => {
      const enabled = (harness ? was.away : was.off).includes(switched);
      const flipped = (names: string[]) => enabled ? without(names) : [...without(names), switched].sort();
      return { ...was, off: harness ? was.off : flipped(was.off), away: moves ? movable(flipped(was.away)) : [] };
    },
  });
  let unreadable: string[] = [];
  const switchable = () => installed.filter((name) => !unreadable.includes(path.join(skills, name, "SKILL.md")));
  const actions: Record<string, { run: (was: State) => string[]; next: (was: State) => State }> = {
    // First, while every skill is still on: with nothing left to switch off, no profile is written.
    "turn all skills off": { run: () => engine.allPacksOff().effects, next: (was) => ({ ...was, off: [...switchable(), ...team].sort(), away: moves ? movable(switchable()) : [] }) },
    ...(moves ? { [`switch ${switched} back for Kimi Code alone`]: flipSkill("kimi") } : {}),
    [`switch ${switched}`]: flipSkill(),
    ...(moves ? { [`switch ${switched} off for Kimi Code alone`]: flipSkill("kimi") } : {}),
    "switch Daily": flipProfile("Daily"),
    "switch Release": flipProfile("Release"),
    "turn all profiles off": { run: () => engine.allProfilesOff().effects, next: (was) => ({ ...was, on: [] }) },
    restore: { run: () => engine.restore(), next: () => ({ on: [], off: [], away: [] }) },
  };

  let tried = 0;
  for (let denied = 0; denied < 2 ** deny.length; denied += 1) {
    unreadable = deny.filter((_, index) => denied & (1 << index));
    let now: State = { on: ["Daily", "Release"], off: [], away: [] };
    const step = (what: string) => {
      const label = `${what} with ${now.on.join(" and ") || "no profile"} on, unreadable: ${unreadable.join(", ") || "none"}`;
      let said: string[];
      try {
        said = actions[what].run(now);
      } catch (error) {
        throw new Error(`${label}: ${(error as Error).message}`);
      }
      const was = now;
      now = actions[what].next(now);
      assert.deepEqual(state(), now, label);
      const count = (start: string) => said.filter((line) => line.startsWith(start)).length;
      // Restore looks for no duplicates, and a switch looks for none among slash commands.
      const isOff = (item: Held, at: State) => item.team !== undefined && at.off.includes(item.team);
      // Restore cleans what is published before it drops the switches, so it names a team skill's file by the switch from
      // before. Every other action names only what a profile then lacks: All off, which writes once with the person's own
      // skills and the team's off together, names no file of a team's skill.
      const named = (item: Held) => !isOff(item, what === "restore" ? was : now);
      const warned = what === "restore" ? [] : unreadable.filter((file) => !held.some((item) => item.file === file && (!named(item) || item.what.startsWith("the command "))));
      for (const file of deny) {
        assert.equal(count(`Dedupe warning: ${place(file, now)} could not be read (`) + count(`Dedupe warning: ${place(file, now)} could not be listed (`), warned.includes(file) ? 1 : 0, `${file}, ${label}:\n${said.join("\n")}`);
      }
      assert.equal(count("Dedupe warning: "), warned.length, `${label}:\n${said.join("\n")}`);
      for (const profile of profiles) {
        const items = held.filter((item) => item.profile === profile);
        const readable = items.filter((item) => !isOff(item, now) && !unreadable.includes(item.file)).map((item) => item.copy).sort();
        const copies = published(profile);
        // Restore updates existing skill copies; adding a copy for an agent that lacked one waits for the next switch.
        if (what === "restore") assert.deepEqual(copies.filter((copy) => !readable.includes(copy)), [], `${profile}, ${label}`);
        else assert.deepEqual(copies, readable, `${profile}, ${label}`);
        for (const item of items) {
          assert.equal(count(`${profile}: left out ${item.what}; Packdeck could not read ${place(item.file, now)} (`), named(item) && unreadable.includes(item.file) ? 1 : 0, `${item.copy} in ${profile}, ${label}:\n${said.join("\n")}`);
        }
      }
    };
    // Both profiles are published whole before the files turn unreadable, and Restore, which rewrites a published plugin
    // in place, is the first to meet the earlier copies.
    engine.restore();
    for (const profile of now.on) engine.on(profile);
    const allowRead = unreadable.map((file) => denyRead(file));
    step("restore");
    for (const from of [[], ["Daily"], ["Release"], ["Daily", "Release"]]) {
      for (const what of Object.keys(actions)) {
        if (what.endsWith("for Kimi Code alone") && holdsClosed(switched)) continue;
        for (const profile of profiles) if (now.on.includes(profile) !== from.includes(profile)) step(`switch ${profile}`);
        step(what);
        tried += 1;
      }
    }
    for (const allow of allowRead) allow();
  }
  return tried;
}

// Whether a skill is switched off in the agents' settings alone, or by moving its folder too. Intent of the second: after
// All off, Restore or one skill switched off moves skill folders, every saved profile's published copy still holds its
// readable skills, a file that cannot be read is named by the place it then has, and no folder Packdeck itself moved is
// reported as one it could not read.
const waysToSwitch = [
  { where: "", kimi: false },
  { where: "beside Kimi Code, whose skills are switched by moving their folders, ", kimi: true },
];

// Intent: a profile that holds an unreadable skill must not stop other switches, All off or Restore, which say which
// skill was left out.
for (const { where, kimi } of waysToSwitch) test(`${where}whichever skills of two saved profiles cannot be read, every switch goes through, publishes the readable ones and names the rest, warning once about each file`, { skip: readsEverything }, (t) => {
  const scratch = setup(t, false);
  const { homes, engine, rootPath, skill } = scratch;
  if (kimi) fs.mkdirSync(homes.kimi!);
  const files = {
    "release-notes": skill(path.join(rootPath("claude"), "release-notes"), "release-notes", "Drafts release notes from merged pull requests"),
    "sql-tuning": skill(path.join(rootPath("claude"), "sql-tuning"), "sql-tuning", "Finds slow queries"),
    "deploy-checks": skill(path.join(rootPath("agents"), "deploy-checks"), "deploy-checks", "Runs the checks a deploy needs"),
  };
  engine.scan();
  for (const profile of ["Daily", "Release"]) engine.createProfile(profile);
  const hold = (profile: Held["profile"], name: keyof typeof files): Held => {
    const packId = name === "deploy-checks" ? "installed:agents" : "installed:claude";
    engine.addToProfile(profile, packId, name);
    return { profile, file: files[name], copy: `${name}/SKILL.md`, what: `the skill ${name} from ${packId}` };
  };
  const held = [hold("Daily", "release-notes"), hold("Daily", "sql-tuning"), hold("Release", "deploy-checks"), hold("Release", "release-notes")];
  assert.equal(switchBesideUnreadable(scratch, held), 8 * 4 * (kimi ? 8 : 6));
});

// Intent: another file in a skill's folder, or an installed subagent's file, that cannot be read must not stop them either.
// Only that file is left out: the skill still loads from its SKILL.md. Each template is alone in its folder, because
// Restore refuses a plugin holding an empty folder that Packdeck's record does not list. The library's skill is published
// in one place whatever can be read, while an installed skill's copy moves once Packdeck cannot tell which agents load the
// original, so only the library's template stays where Restore could keep its earlier copy.
for (const { where, kimi } of waysToSwitch) test(`${where}whichever of a skill's files and a subagent's file cannot be read, every switch goes through, publishes the readable ones and names the rest`, { skip: readsEverything }, (t) => {
  const scratch = setup(t, false);
  const { root, homes, engine, rootPath, skill } = scratch;
  if (kimi) fs.mkdirSync(homes.kimi!);
  const folder = path.join(rootPath("claude"), "release-notes");
  const main = skill(folder, "release-notes", "Drafts release notes from merged pull requests");
  const template = path.join(folder, "templates", "minor.md");
  const reviewer = path.join(homes.claude, "agents", "reviewer.md");
  for (const file of [template, reviewer]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(template, "## Added\n\n## Fixed\n");
  fs.writeFileSync(reviewer, "---\nname: reviewer\ndescription: Reviews a pull request before it is merged\n---\n\nList each problem.\n");
  engine.scan();
  const held = (["Daily", "Release"] as const).flatMap((profile): Held[] => {
    engine.createProfile(profile);
    engine.addToProfile(profile, "installed:claude", "release-notes");
    return [
      { profile, file: main, copy: "release-notes/SKILL.md", what: "the skill release-notes from installed:claude" },
      { profile, file: template, copy: "release-notes/templates/minor.md", what: "a file of the skill release-notes from installed:claude" },
    ];
  });
  engine.addToProfile("Daily", "installed:claude", undefined, undefined, { kind: "agent", memberName: "reviewer" });
  held.push({ profile: "Daily", file: reviewer, copy: "agents/reviewer.md", what: "the subagent reviewer from installed:claude" });
  skill(path.join(root, "team-pack", "sql-tuning"), "sql-tuning", "Finds slow queries");
  fs.mkdirSync(path.join(root, "team-pack", "sql-tuning", "queries"));
  fs.writeFileSync(path.join(root, "team-pack", "sql-tuning", "queries", "slowest.md"), "Order the statements by total time.\n");
  const pack = engine.add(path.join(root, "team-pack"));
  engine.addToProfile("Release", pack.id);
  const tuning = pack.skills[0].directory;
  held.push(
    { profile: "Release", file: path.join(tuning, "SKILL.md"), copy: "sql-tuning/SKILL.md", what: `the skill sql-tuning from ${pack.id}`, team: "sql-tuning" },
    { profile: "Release", file: path.join(tuning, "queries", "slowest.md"), copy: "sql-tuning/queries/slowest.md", what: `a file of the skill sql-tuning from ${pack.id}`, team: "sql-tuning" },
  );
  // Each SKILL.md stays readable: the test above covers those that are not. Where folders move, the skill switched alone is
  // the one that holds the template.
  const deny = [template, reviewer, path.join(tuning, "queries", "slowest.md")];
  assert.equal(switchBesideUnreadable(scratch, held, { deny, ...(kimi ? { switched: "release-notes" } : {}) }), 8 * 4 * (kimi ? 8 : 6));
});

// Intent: when a profile is written without the files of a folder Packdeck cannot open inside a skill, or without a slash
// command it cannot read, each switch and Restore must name what the profile lacks. Both kinds are tried installed for an
// agent and in a library pack, and the folders at both depths: straight in the skill's folder and one further down.
for (const { where, kimi } of waysToSwitch) test(`${where}whichever folders of two skills and slash commands cannot be read, every switch goes through, publishes the readable files and names the rest`, { skip: readsEverything }, (t) => {
  const scratch = setup(t, false);
  const { root, homes, engine, rootPath, write, skill } = scratch;
  if (kimi) fs.mkdirSync(homes.kimi!);
  const notes = path.join(rootPath("claude"), "release-notes");
  const main = skill(notes, "release-notes", "Drafts release notes from merged pull requests");
  const assets = path.dirname(write(path.join(notes, "assets", "tone.md"), "Plain words, one line for each change.\n"));
  const ship = write(path.join(homes.claude, "commands", "ship.md"), "---\ndescription: Ships the release once its checks pass\n---\n\nShip the release.\n");
  const source = path.join(root, "team-pack");
  skill(path.join(source, "skills", "sql-tuning"), "sql-tuning", "Finds slow queries");
  write(path.join(source, "skills", "sql-tuning", "queries", "slowest.md"), "Order the statements by total time.\n");
  write(path.join(source, "skills", "sql-tuning", "queries", "locks", "waiting.md"), "List the sessions that wait for a lock.\n");
  write(path.join(source, "commands", "deploy.md"), "---\ndescription: Deploys the branch to staging\n---\n\nDeploy the branch.\n");
  write(path.join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "team-pack" }));
  engine.scan();
  const pack = engine.add(source);
  const tuning = pack.skills[0].directory;
  const locks = path.join(tuning, "queries", "locks");
  const deploy = path.join(tuning, "..", "..", "commands", "deploy.md");
  const held = (["Daily", "Release"] as const).flatMap((profile): Held[] => {
    engine.createProfile(profile);
    engine.addToProfile(profile, "installed:claude", "release-notes");
    engine.addToProfile(profile, "installed:claude", undefined, undefined, { kind: "command", memberName: "ship" });
    // Codex gets a command as a skill, so each command has two copies.
    const command = { profile, file: ship, what: "the command ship from installed:claude" };
    return [
      { profile, file: main, copy: "release-notes/SKILL.md", what: "the skill release-notes from installed:claude" },
      { profile, file: assets, copy: "release-notes/assets/tone.md", what: "a folder of the skill release-notes from installed:claude" },
      { ...command, copy: "commands/ship.md" },
      { ...command, copy: "ship/SKILL.md" },
    ];
  });
  engine.addToProfile("Release", pack.id);
  const command = { profile: "Release", file: deploy, what: `the command deploy.md from ${pack.id}` } as const;
  held.push(
    { profile: "Release", file: path.join(tuning, "SKILL.md"), copy: "sql-tuning/SKILL.md", what: `the skill sql-tuning from ${pack.id}`, team: "sql-tuning" },
    { profile: "Release", file: path.join(tuning, "queries", "slowest.md"), copy: "sql-tuning/queries/slowest.md", what: `a file of the skill sql-tuning from ${pack.id}`, team: "sql-tuning" },
    { profile: "Release", file: locks, copy: "sql-tuning/queries/locks/waiting.md", what: `a folder of the skill sql-tuning from ${pack.id}`, team: "sql-tuning" },
    { ...command, copy: "commands/deploy.md" },
    { ...command, copy: "deploy/SKILL.md" },
  );
  // Where folders move, the skill switched alone is the one that holds the assets folder.
  assert.equal(switchBesideUnreadable(scratch, held, { deny: [assets, ship, locks, deploy], ...(kimi ? { switched: "release-notes" } : {}) }), kimi ? 8 * 4 * 8 + 8 * 4 * 6 : 16 * 4 * 6);
});

// Intent: the same ask, "each switch and Restore name what the profile lacks", in the shapes the check above leaves out.
test("a file beside a closed folder, a skill's own folder, folders of commands or subagents, a pack's subagent and what its manifest names in a folder that cannot be listed are each named once by Restore and by a switch", { skip: readsEverything }, (t) => {
  const { root, homes, engine, rootPath, write, skill } = setup(t);
  const source = path.join(root, "team-pack");
  skill(path.join(source, "skills", "sql-tuning"), "sql-tuning", "Finds slow queries");
  for (const file of ["order.md", "queries/slowest.md", "examples/join.md"]) write(path.join(source, "skills", "sql-tuning", file), "Order the statements by total time.\n");
  write(path.join(source, "commands", "deploy.md"), "---\ndescription: Deploys the branch to staging\n---\n\nDeploy the branch.\n");
  write(path.join(source, "agents", "tester.md"), "---\nname: tester\ndescription: Runs the tests a change needs\n---\n\nRun the tests.\n");
  // The pack's manifest names these, so Packdeck looks for each by its path instead of finding it in a listing.
  write(path.join(source, "ops", "rollback.md"), "---\ndescription: Puts the last release back\n---\n\nPut the last release back.\n");
  write(path.join(source, "ops", "db", "vacuum.md"), "---\ndescription: Reclaims space in the database\n---\n\nRun vacuum on each table.\n");
  write(path.join(source, "ops", "auditor.md"), "---\nname: auditor\ndescription: Checks who can reach production\n---\n\nList each account.\n");
  write(path.join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "team-pack", commands: ["./ops/rollback.md", "./ops/db"], agents: ["./ops/auditor.md"] }));
  const tidy = write(path.join(homes.claude, "commands", "git", "tidy.md"), "---\ndescription: Deletes merged branches\n---\n\nDelete the merged branches.\n");
  const reviewer = write(path.join(homes.claude, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews a pull request before it is merged\n---\n\nList each problem.\n");
  skill(path.join(rootPath("claude"), "code-review"), "code-review", "Reviews a pull request for regressions");
  engine.scan();
  const pack = engine.add(source);
  const files = path.join(pack.skills[0].directory, "..", "..");
  const tuning = pack.skills[0].directory;
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id);
  engine.addToProfile("Daily", "installed:claude", undefined, undefined, { kind: "agent", memberName: "reviewer" });
  engine.addToProfile("Daily", "installed:claude", undefined, undefined, { kind: "command", memberName: "git/tidy" });
  engine.createProfile("Empty");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  const published = () => (fs.readdirSync(plugin, { recursive: true }) as string[]).map((file) => file.replaceAll("\\", "/")).filter((file) => file.endsWith(".md")).sort();
  const leftOut = (said: string[]) => said.filter((line) => /^Daily: .*\bleft out\b/.test(line));
  engine.on("Daily");
  const whole = published();
  assert.deepEqual(whole, ["agents/auditor.md", "agents/reviewer.md", "agents/tester.md", "command-skills/deploy/SKILL.md", "command-skills/git-tidy/SKILL.md", "command-skills/rollback/SKILL.md", "command-skills/vacuum/SKILL.md", "commands/deploy.md", "commands/git/tidy.md", "commands/rollback.md", "commands/vacuum.md", "skills/sql-tuning/SKILL.md", "skills/sql-tuning/examples/join.md", "skills/sql-tuning/order.md", "skills/sql-tuning/queries/slowest.md"]);

  const inSkill = (name: string) => path.join(tuning, name);
  const cannotRead = (what: string, from: string, ...files: string[]) => ({ start: `Daily: left out ${what} from ${from}; Packdeck could not read `, files });
  // notOnWindows: denying a folder's listing there still lets each file in it be opened, so nothing is left out.
  const shapes: { close: [(file: string) => () => void, string][]; lacks: string[]; says: { start: string; files: string[] }[]; notOnWindows?: true }[] = [
    { close: [[denyRead, inSkill("order.md")], [denyRead, inSkill("queries")], [denyRead, inSkill("examples")]], lacks: ["skills/sql-tuning/examples/join.md", "skills/sql-tuning/order.md", "skills/sql-tuning/queries/slowest.md"],
      says: [cannotRead("a file of the skill sql-tuning", pack.id, inSkill("order.md")), cannotRead("2 folders of the skill sql-tuning", pack.id, inSkill("examples"), inSkill("queries"))] },
    { close: [[denyList, tuning]], lacks: ["skills/sql-tuning/examples/join.md", "skills/sql-tuning/order.md", "skills/sql-tuning/queries/slowest.md"], says: [cannotRead("the files beside SKILL.md of the skill sql-tuning", pack.id, tuning)] },
    { close: [[denyRead, path.join(files, "agents", "tester.md")]], lacks: ["agents/tester.md"], says: [cannotRead("the subagent tester.md", pack.id, path.join(files, "agents", "tester.md"))] },
    { close: [[denyRead, path.join(files, "commands")]], lacks: ["command-skills/deploy/SKILL.md", "commands/deploy.md"], says: [{ start: `Daily: a plugin or part in ${pack.id} may be left out; Packdeck could not list commands `, files: [] }] },
    { close: [[denyList, path.join(files, "ops")]], lacks: ["agents/auditor.md", "command-skills/rollback/SKILL.md", "command-skills/vacuum/SKILL.md", "commands/rollback.md", "commands/vacuum.md"],
      says: [cannotRead("the command rollback.md", pack.id, path.join(files, "ops", "rollback.md")), cannotRead("the subagent auditor.md", pack.id, path.join(files, "ops", "auditor.md")), { start: `Daily: a plugin or part in ${pack.id} may be left out; Packdeck could not list ops/db `, files: [] }] },
    { close: [[denyRead, path.dirname(tidy)]], lacks: ["command-skills/git-tidy/SKILL.md", "commands/git/tidy.md"], says: [cannotRead("the command git/tidy", "installed:claude", tidy)], notOnWindows: true },
    { close: [[denyRead, path.dirname(reviewer)]], lacks: ["agents/reviewer.md"], says: [cannotRead("the subagent reviewer", "installed:claude", reviewer)], notOnWindows: true },
  ];
  for (const { close, lacks, says } of shapes.filter((shape) => process.platform !== "win32" || !shape.notOnWindows)) {
    const reopen = close.map(([deny, file]) => deny(file));
    // Restore goes first, while the earlier copies are still published.
    for (const [action, run] of [["Restore", () => engine.restore()], ["a switch", () => engine.on("Empty").effects]] as const) {
      const label = `${action} without ${lacks.join(", ")}`;
      const said = leftOut(run());
      assert.equal(said.length, says.length, `${label}:\n${said.join("\n")}`);
      for (const { start, files } of says) {
        const line = said.find((item) => item.startsWith(start)) ?? "";
        assert.ok(line, `${label}: ${start}\n${said.join("\n")}`);
        for (const file of files) assert.equal(line.split(`${file} (`).length, 2, `${label}, ${file}: ${line}`);
      }
      assert.deepEqual(published(), whole.filter((file) => !lacks.includes(file)), label);
    }
    for (const allow of reopen) allow();
    assert.deepEqual(leftOut(engine.on("Daily").effects), [], `once ${lacks.join(", ")} can be read`);
    assert.deepEqual(published(), whole, `once ${lacks.join(", ")} can be read`);
  }
});

// Intent: "name what was left out", for each file when one skill has several that cannot be read.
test("two files of one skill that cannot be read are both named, once, by Restore and by a switch, and the file beside them is published", { skip: readsEverything }, (t) => {
  const { root, homes, engine, skill } = setup(t);
  skill(path.join(root, "team-pack", "release-notes"), "release-notes", "Drafts release notes from merged pull requests");
  const templates = path.join(root, "team-pack", "release-notes", "templates");
  fs.mkdirSync(templates);
  for (const name of ["major.md", "minor.md", "patch.md"]) fs.writeFileSync(path.join(templates, name), "## Added\n\n## Fixed\n");
  const pack = engine.add(path.join(root, "team-pack"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", pack.id);
  engine.on("Daily");
  const folder = pack.skills[0].directory;
  const copy = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily", "skills", "release-notes");
  const published = () => [fs.readdirSync(copy).sort(), fs.readdirSync(path.join(copy, "templates")).sort()];
  assert.deepEqual(published(), [["SKILL.md", "templates"], ["major.md", "minor.md", "patch.md"]]);

  const unreadable = ["major.md", "patch.md"].map((name) => path.join(folder, "templates", name));
  for (const file of unreadable) denyRead(file);
  // Restore goes first, while the earlier copies of both files are still published.
  for (const [action, run] of [["Restore", () => engine.restore()], ["a switch", () => engine.on("Daily").effects]] as const) {
    const named = run().filter((line) => line.startsWith("Daily: left out "));
    const [line] = named;
    assert.equal(named.length, 1, `${action}: ${named.join("\n")}`);
    assert.ok(line.startsWith(`Daily: left out 2 files of the skill release-notes from ${pack.id}; Packdeck could not read `), `${action}: ${line}`);
    for (const file of unreadable) assert.equal(line.split(`${file} (`).length, 2, `${action}, ${file}: ${line}`);
    assert.deepEqual(published(), [["SKILL.md", "templates"], ["minor.md"]], action);
  }
});

// Intent: "other switches, All off and Restore still work and name what was left out", also where Packdeck switches a skill
// off by moving its folder, as for Kimi Code: here with a skill, another skill's file and a subagent unreadable at once.
test("beside an agent whose skills are switched by moving their folders, All off and Restore go through, name the skill, the file and the subagent that cannot be read, and put the folders back", { skip: readsEverything }, (t) => {
  const { homes, engine, rootPath, skill } = setup(t);
  fs.mkdirSync(homes.kimi!);
  const skills = rootPath("claude");
  const notes = skill(path.join(skills, "release-notes"), "release-notes", "Drafts release notes from merged pull requests");
  skill(path.join(skills, "changelog"), "changelog", "Keeps CHANGELOG.md in order after each merge");
  const template = path.join(skills, "changelog", "template.md");
  fs.writeFileSync(template, "## Added\n\n## Fixed\n");
  skill(path.join(skills, "code-review"), "code-review", "Reviews a pull request for regressions");
  const reviewer = path.join(homes.claude, "agents", "reviewer.md");
  fs.mkdirSync(path.dirname(reviewer));
  fs.writeFileSync(reviewer, "---\nname: reviewer\ndescription: Reviews a pull request before it is merged\n---\n\nList each problem.\n");
  engine.scan();
  engine.createProfile("Daily");
  for (const name of ["release-notes", "changelog", "code-review"]) engine.addToProfile("Daily", "installed:claude", name);
  engine.addToProfile("Daily", "installed:claude", undefined, undefined, { kind: "agent", memberName: "reviewer" });
  engine.on("Daily");
  for (const file of [notes, template, reviewer]) denyRead(file);

  for (const [action, run, inPlace, templateNow] of [
    ["All off", () => engine.allPacksOff().effects, ["release-notes"], path.join(homes.packdeck, "disabled", "claude", "changelog", "template.md")],
    ["Restore", () => engine.restore(), ["changelog", "code-review", "release-notes"], template],
  ] as const) {
    const said = run();
    assert.deepEqual(fs.readdirSync(skills).sort(), inPlace, action);
    for (const [what, file] of [["the skill release-notes", notes], ["a file of the skill changelog", templateNow], ["the subagent reviewer", reviewer]]) {
      assert.equal(said.filter((line) => line.startsWith(`Daily: left out ${what} from installed:claude; Packdeck could not read ${file} (`)).length, 1, `${action}, ${what}:\n${said.join("\n")}`);
    }
  }
  assert.deepEqual(fs.readdirSync(path.dirname(template)).sort(), ["SKILL.md", "template.md"]);
});

// Intent: Restore names a file that cannot be read by the place it has after Restore, which for a folder it could not put
// back is still the one the folder was moved to.
test("a Restore that can put back only one of two moved skill folders names the unreadable file in each where that file now is", { skip: readsEverything }, (t) => {
  const { homes, engine, rootPath, skill } = setup(t);
  fs.mkdirSync(homes.kimi!);
  const skills = rootPath("claude");
  // One name begins with the other, as the folders of related skills do.
  const names = ["changelog", "changelog-weekly"];
  const templates = names.map((name) => path.join(skills, name, "template.md"));
  for (const [index, name] of names.entries()) {
    skill(path.join(skills, name), name, "Keeps CHANGELOG.md in order after each merge");
    fs.writeFileSync(templates[index], "## Added\n\n## Fixed\n");
  }
  engine.scan();
  engine.createProfile("Daily");
  for (const name of names) engine.addToProfile("Daily", "installed:claude", name);
  engine.on("Daily");
  engine.allPacksOff();
  const moved = path.join(homes.packdeck, "disabled", "claude", "changelog-weekly", "template.md");
  for (const file of [moved, path.join(homes.packdeck, "disabled", "claude", "changelog", "template.md")]) denyRead(file);
  skill(path.join(skills, "changelog-weekly"), "changelog-weekly", "A new skill installed where the moved one was");

  assert.throws(() => engine.restore(), (error: Error) => {
    assert.match(error.message, /1 quarantined folder\(s\) stayed in disabled: changelog-weekly \(/);
    for (const [name, file] of [["changelog", templates[0]], ["changelog-weekly", moved]]) {
      assert.equal(error.message.split(`Daily: left out a file of the skill ${name} from installed:claude; Packdeck could not read ${file} (`).length, 2, `${name}: ${error.message}`);
    }
    return true;
  });
});

// Intent: "each switch and Restore name what the profile lacks", for folders closed after their skill was moved: a switch
// names each where the skill was moved to, and Restore names those it put back where they now are, but leaves the place of
// one that stayed moved, whose name goes on from another's.
test("folders closed inside moved skills, or a moved skill's own, are named where they are by a switch, and by Restore where it put them back or where one stayed", { skip: readsEverything }, (t) => {
  const { homes, engine, rootPath, write, skill } = setup(t);
  fs.mkdirSync(homes.kimi!);
  const skills = rootPath("claude");
  const away = path.join(homes.packdeck, "disabled", "claude");
  skill(path.join(skills, "changelog"), "changelog", "Keeps CHANGELOG.md in order after each merge");
  write(path.join(skills, "changelog", "template.md"), "## Added\n\n## Fixed\n");
  skill(path.join(skills, "changelog (EN)"), "changelog-draft", "Drafts the next CHANGELOG.md entry");
  write(path.join(skills, "changelog (EN)", "assets", "tone.md"), "Plain words, one line for each change.\n");
  skill(path.join(skills, "release-notes"), "release-notes", "Drafts release notes from merged pull requests");
  write(path.join(skills, "release-notes", "examples", "minor.md"), "Two lines for each change.\n");
  engine.scan();
  engine.createProfile("Daily");
  for (const name of ["changelog", "changelog-draft", "release-notes"]) engine.addToProfile("Daily", "installed:claude", name);
  engine.on("Daily");
  engine.allPacksOff();
  const places = (root: string) => [["the files beside SKILL.md of the skill changelog", path.join(root, "changelog")], ["a folder of the skill release-notes", path.join(root, "release-notes", "examples")]];
  const stayed = ["a folder of the skill changelog-draft", path.join(away, "changelog (EN)", "assets")];
  const [[, changelog], [, examples]] = places(away);
  const reopen = [denyList(changelog), denyRead(examples), denyRead(stayed[1])];
  const switched = engine.off("Daily").effects.join("\n");
  skill(path.join(skills, "changelog (EN)"), "changelog-draft", "A new skill installed where the moved one was");

  let restored = "";
  try {
    engine.restore();
  } catch (error) {
    restored = (error as Error).message;
  }
  // Each is opened again at the place where it was closed, because the scratch folder's cleanup cannot remove it closed.
  for (const name of ["changelog", "release-notes"]) if (fs.existsSync(path.join(skills, name))) fs.renameSync(path.join(skills, name), path.join(away, name));
  for (const open of reopen) open();
  assert.match(restored, /1 quarantined folder\(s\) stayed in disabled: changelog-draft \(/);
  for (const [said, lines] of [[switched, places(away)], [restored, places(skills)]] as const) for (const [what, place] of [...lines, stayed]) {
    assert.equal(said.split(`Daily: left out ${what} from installed:claude; Packdeck could not read ${place} (`).length, 2, `${what}: ${said}`);
  }
});

test("a skill left out of a saved profile is shown as not loaded, stays in the profile, and is published again once it can be read", { skip: readsEverything }, (t) => {
  const { root, homes, engine, rootPath, skill } = setup(t);
  const file = skill(path.join(rootPath("claude"), "release-notes"), "release-notes", "Drafts release notes from merged pull requests");
  skill(path.join(rootPath("claude"), "code-review"), "code-review", "Reviews a pull request for regressions");
  engine.scan();
  engine.createProfile("Daily");
  for (const name of ["release-notes", "code-review"]) engine.addToProfile("Daily", "installed:claude", name);
  // Codex gets a command as a skill of the same name, but only while no skill in the profile has that name.
  skill(path.join(root, "team-pack", "sql-tuning"), "sql-tuning", "Finds slow queries");
  for (const folder of ["commands", ".claude-plugin"]) fs.mkdirSync(path.join(root, "team-pack", folder));
  fs.writeFileSync(path.join(root, "team-pack", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "team-pack" }));
  fs.writeFileSync(path.join(root, "team-pack", "commands", "release-notes.md"), "---\ndescription: Drafts the team's release notes\n---\n\nList each merged pull request.\n");
  engine.addToProfile("Daily", engine.add(path.join(root, "team-pack")).id);
  engine.createProfile("Empty");
  engine.on("Daily");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  const codexCopy = path.join(plugin, "codex-skills", "release-notes", "SKILL.md");
  const command = path.join(plugin, "command-skills", "release-notes", "SKILL.md");
  const text = fs.readFileSync(codexCopy, "utf8");
  const members = () => engine.status().profiles.find((profile) => profile.name === "Daily")!.members;
  const saved = members();
  const loaded = () => engine.loadout().agents.find((agent) => agent.harness === "codex")!.entries
    .filter((entry) => entry.scope === "profile")
    .map((entry) => [entry.kind, entry.name, entry.resolution, entry.statusDetail]).sort();
  const others = [["skill", "code-review", "active", undefined], ["skill", "sql-tuning", "active", undefined]];
  assert.deepEqual(loaded(), [others[0], ["skill", "release-notes", "active", undefined], others[1]]);
  assert.equal(fs.existsSync(command), false);

  const allowRead = denyRead(file);
  engine.on("Empty");
  assert.deepEqual([fs.existsSync(codexCopy), fs.existsSync(command)], [false, true]);
  assert.deepEqual(loaded(), [["command", "release-notes", "active", undefined], others[0], ["skill", "release-notes", "disabled", "SKILL.md could not be read"], others[1]]);
  assert.deepEqual(members(), saved);

  allowRead();
  const { effects } = engine.off("Empty");
  assert.deepEqual(effects.filter((line) => line.includes("left out the skill release-notes")), []);
  assert.equal(fs.readFileSync(codexCopy, "utf8"), text);
});

// A profile that is off, holding a skill with a file longer than the one chunk Packdeck copies at a time.
function withLongExample(t: TestContext) {
  const { homes, engine, rootPath, skill } = setup(t);
  const folder = path.join(rootPath("claude"), "release-notes");
  skill(folder, "release-notes", "Drafts release notes from merged pull requests");
  const example = path.join(folder, "examples", "2026-11.md");
  fs.mkdirSync(path.dirname(example));
  fs.writeFileSync(example, "- Profiles can be exported to a file\n".repeat(4000));
  engine.scan();
  for (const profile of ["Daily", "Empty"]) engine.createProfile(profile);
  engine.addToProfile("Daily", "installed:claude", "release-notes");
  return { engine, example, plugin: path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily") };
}

// Intent: "other switches, All off and Restore still work and name what was left out", also when a file opens but its read
// fails part way, as on a failing disk: what was copied of it by then must not stay in the plugin, where Restore would
// refuse to clean a plugin holding what Packdeck's record does not list.
test("a skill's file whose read fails part way leaves nothing of it in the profile, which Restore still cleans, and is published whole once it can be read", (t) => {
  const { engine, example, plugin } = withLongExample(t);
  const published = () => (fs.readdirSync(plugin, { recursive: true }) as string[]).map((file) => file.replaceAll("\\", "/")).filter((file) => file.includes("release-notes/")).sort();

  const { openSync, readSync } = fs;
  const reads = new Map<number, number>();
  const failing = [
    t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
      const fd = openSync(...args);
      if (String(args[0]) === example) reads.set(fd, 0);
      else reads.delete(fd);
      return fd;
    }),
    t.mock.method(fs, "readSync", (fd: number, ...rest: unknown[]) => {
      const before = reads.get(fd);
      if (before) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      if (before === 0) reads.set(fd, 1);
      return (readSync as (...args: unknown[]) => number)(fd, ...rest);
    }),
  ];
  const { effects } = engine.on("Daily");
  assert.ok(effects.some((line) => line.startsWith(`Daily: left out a file of the skill release-notes from installed:claude; Packdeck could not read ${example} (EIO)`)), effects.join("\n"));
  assert.deepEqual(effects.filter((line) => line.includes("could not keep its record")), []);
  assert.deepEqual([...new Set(published().map((file) => file.replace(/^.*release-notes\//, "")))], ["SKILL.md"]);
  assert.deepEqual(engine.restore().filter((line) => line.includes("generated plugin")), []);

  for (const mock of failing) mock.mock.restore();
  engine.on("Empty");
  const copies = published().filter((file) => file.endsWith("2026-11.md"));
  assert.ok(copies.length > 0, published().join("\n"));
  for (const copy of copies) assert.equal(fs.readFileSync(path.join(plugin, copy), "utf8"), fs.readFileSync(example, "utf8"));
});

// Intent: only a file that cannot be read is left out. One the disk has no room for still stops the switch with the disk's
// error, since a copy left out for that reason would be named as unreadable.
test("a skill's file the disk has no room for stops the switch instead of being left out as unreadable", (t) => {
  const { engine } = withLongExample(t);
  const { writeSync } = fs;
  t.mock.method(fs, "writeSync", (fd: number, data: unknown, offset: number, length: number, ...rest: unknown[]) => {
    if (length >= 1 << 16) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    return (writeSync as (...args: unknown[]) => number)(fd, data, offset, length, ...rest);
  });
  assert.throws(() => engine.on("Daily"), (error: Error) => {
    assert.match(error.message, /ENOSPC/);
    assert.doesNotMatch(error.message, /left out|could not read/);
    return true;
  });
  assert.equal(engine.status().profiles.find((profile) => profile.name === "Daily")!.on, false);
});
