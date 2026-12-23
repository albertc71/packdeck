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
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));

function setup(t: TestContext) {
  const root = scratchFolder(t, "packdeck-unreadable-");
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex, homes.cursor!]) fs.mkdirSync(home, { recursive: true });
  const rootPath = (id: string) => homes.skillRoots.find((item) => item.id === id)!.path;
  // Writes a skill and returns its SKILL.md.
  const skill = (folder: string, name: string, description: string) => {
    const file = path.join(folder, "SKILL.md");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\n\nRead the project's instructions first.\n`);
    return file;
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const snapshot = () => createPanelRequests(engine)["packdeck.snapshot"]();
  return { root, homes, engine, snapshot, rootPath, skill };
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
  assert.ok(held.effects.some((line) => line.startsWith("Packdeck did not switch release-notes off for Grok Build: another skill with that name")), held.effects.join("\n"));
  engine.on("Daily");
  engine.off("Daily");

  assert.equal(names(engine.toggleInstalledMany({ names: ["code-review", "release-notes"], enabled: false })), 1);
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
  const { homes, engine, rootPath, skill } = setup(t);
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
  assert.match(audit.stdout, /Claude Code.*\n.*deploy-checks/);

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

// Intent: a profile that holds an unreadable skill must not stop other switches, All off or Restore, which say which
// skill was left out. Bounded check of one rule on the real engine: whichever SKILL.md files cannot be read and whichever
// profiles are on, each of these goes through, every profile's plugin holds exactly its readable skills (after Restore, no
// other), and each skill left out is named once per profile with its file. For every combination of the three files, every action is taken from
// every combination of the two profiles, and the steps between them are held to the same rule.
test("whichever skills of two saved profiles cannot be read, every switch goes through, publishes the readable ones and names the rest, warning once about each file", { skip: readsEverything }, (t) => {
  const { homes, engine, rootPath, skill } = setup(t);
  const files = new Map([
    ["release-notes", skill(path.join(rootPath("claude"), "release-notes"), "release-notes", "Drafts release notes from merged pull requests")],
    ["sql-tuning", skill(path.join(rootPath("claude"), "sql-tuning"), "sql-tuning", "Finds slow queries")],
    ["deploy-checks", skill(path.join(rootPath("agents"), "deploy-checks"), "deploy-checks", "Runs the checks a deploy needs")],
  ]);
  skill(path.join(rootPath("claude"), "code-review"), "code-review", "Reviews a pull request for regressions");
  engine.scan();
  const holds: Record<string, string[]> = { Daily: ["release-notes", "sql-tuning"], Release: ["deploy-checks", "release-notes"] };
  for (const [profile, names] of Object.entries(holds)) {
    engine.createProfile(profile);
    for (const name of names) engine.addToProfile(profile, name === "deploy-checks" ? "installed:agents" : "installed:claude", name);
  }
  const settings = path.join(homes.claude, "settings.json");
  type State = { on: string[]; codeReview: "on" | "off" };
  const state = (): State => ({
    on: engine.status().profiles.filter((profile) => profile.on).map((profile) => profile.name).sort(),
    codeReview: (fs.existsSync(settings) ? JSON.parse(fs.readFileSync(settings, "utf8")).skillOverrides?.["code-review"] : undefined) ?? "on",
  });
  const published = (profile: string) => {
    const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", `pd-${profile.toLowerCase()}`);
    const skills = (fs.readdirSync(plugin, { recursive: true }) as string[]).filter((file) => path.basename(file) === "SKILL.md");
    return [...new Set(skills.map((file) => path.basename(path.dirname(file))))].sort();
  };
  const flipProfile = (name: string) => ({
    run: (was: State) => (was.on.includes(name) ? engine.off(name) : engine.on(name)).effects,
    next: (was: State): State => ({ ...was, on: was.on.includes(name) ? was.on.filter((item) => item !== name) : [...was.on, name].sort() }),
  });
  const actions: Record<string, { run: (was: State) => string[]; next: (was: State) => State }> = {
    // First, while code-review is still on: with nothing left to switch off, no profile is written.
    "turn all skills off": { run: () => engine.allPacksOff().effects, next: (was) => ({ ...was, codeReview: "off" }) },
    "switch code-review": {
      run: (was) => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "code-review", enabled: was.codeReview === "off" }).effects,
      next: (was) => ({ ...was, codeReview: was.codeReview === "off" ? "on" : "off" }),
    },
    "switch Daily": flipProfile("Daily"),
    "switch Release": flipProfile("Release"),
    "turn all profiles off": { run: () => engine.allProfilesOff().effects, next: (was) => ({ ...was, on: [] }) },
    restore: { run: () => engine.restore(), next: () => ({ on: [], codeReview: "on" }) },
  };

  let tried = 0;
  for (let denied = 0; denied < 2 ** files.size; denied += 1) {
    const unreadable = [...files.keys()].filter((_, index) => denied & (1 << index));
    let now: State = { on: ["Daily", "Release"], codeReview: "on" };
    const step = (what: string) => {
      const label = `${what} with ${now.on.join(" and ") || "no profile"} on, unreadable: ${unreadable.join(", ") || "none"}`;
      let said: string[];
      try {
        said = actions[what].run(now);
      } catch (error) {
        throw new Error(`${label}: ${(error as Error).message}`);
      }
      now = actions[what].next(now);
      assert.deepEqual(state(), now, label);
      for (const [name, file] of files) {
        const warned = said.filter((line) => line.startsWith(`Dedupe warning: ${file} could not be read (`));
        // Restore looks for no duplicates.
        assert.equal(warned.length, what !== "restore" && unreadable.includes(name) ? 1 : 0, `${name}, ${label}:\n${said.join("\n")}`);
      }
      for (const [profile, names] of Object.entries(holds)) {
        const readable = names.filter((name) => !unreadable.includes(name));
        const held = published(profile);
        // Restore adds nothing to a published plugin, so a copy for an agent that lacked one waits for the next switch.
        if (what === "restore") assert.deepEqual(held.filter((name) => !readable.includes(name)), [], `${profile}, ${label}`);
        else assert.deepEqual(held, readable, `${profile}, ${label}`);
        for (const [name, file] of files) {
          const named = said.filter((line) => line.startsWith(`${profile}: left out the skill ${name} from installed:`) && line.includes(`could not read ${file} (`));
          assert.equal(named.length, names.includes(name) && unreadable.includes(name) ? 1 : 0, `${name} in ${profile}, ${label}:\n${said.join("\n")}`);
        }
      }
    };
    // Both profiles are published whole before the files turn unreadable, and Restore, which rewrites a published plugin
    // in place, is the first to meet the earlier copies.
    engine.restore();
    for (const profile of now.on) engine.on(profile);
    const allowRead = unreadable.map((name) => denyRead(files.get(name)!));
    step("restore");
    for (const from of [[], ["Daily"], ["Release"], ["Daily", "Release"]]) {
      for (const what of Object.keys(actions)) {
        for (const profile of Object.keys(holds)) if (now.on.includes(profile) !== from.includes(profile)) step(`switch ${profile}`);
        step(what);
        tried += 1;
      }
    }
    for (const allow of allowRead) allow();
  }
  assert.equal(tried, 8 * 4 * 6);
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
