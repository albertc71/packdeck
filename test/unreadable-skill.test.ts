// Intent: a report that one SKILL.md without read permission left the desktop app showing nothing but the error and
// stopped packdeck blind-spots. Both must still show everything else and name the file they could not read. VISION.md:
// "When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so."
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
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
// listed by its name, a readable one keeps the states it had, and an unreadable one is marked and refuses to be switched,
// naming its file. Every combination of the six files below is tried, each step changing one file.
test("whichever of six SKILL.md files cannot be read, every readable skill keeps its name and states and every unreadable one is named and locked", { skip: readsEverything }, (t) => {
  const { engine, rootPath, skill } = setup(t);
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
    tried += 1;
  }
  assert.equal(tried, 64);
  assert.equal(denied.size, 1, "the last combination leaves one file unreadable");
});
