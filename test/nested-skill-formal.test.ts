import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
import { defaultHomes } from "../src/paths.ts";
import { discoverSkills } from "../src/skills.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { switchOffWays } from "./switch-off-ways.ts";

// Intent: a report that Cursor's skill suite, which holds the skill suite/lint, could be switched off when a link beside it
// led to suite/lint. The scan lists a folder only under the first path it meets, and it met the link first, so nothing said
// that suite held another skill. The whole folder was moved and the link led nowhere. README.md: Packdeck never moves a
// folder that contains another skill, and moves one that only links to another skill when the person, told what that does,
// switches that skill off anyway.

const linkType = process.platform === "win32" ? "junction" : "dir";
const link = (target: string, at: string) => {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, linkType);
};
const skill = (folder: string, name: string, description: string) => {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nRead the project's instructions first.\n`);
};
const plain = (folder: string) => {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "example.md"), "Read this before you start.\n");
};
const lintIn = (folder: string) => skill(folder, "suite:lint", "Runs the linter alone");

// Everything below a folder: each folder, each link with where it leads, and each file with its text.
function tree(root: string, at = ""): string[] {
  return fs.readdirSync(path.join(root, at), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(at, entry.name), full = path.join(root, rel);
    if (entry.isSymbolicLink()) return [`${rel} -> ${fs.readlinkSync(full)}`];
    return entry.isDirectory() ? [rel, ...tree(root, rel)] : [`${rel}: ${fs.readFileSync(full, "utf8")}`];
  });
}

// What suite's folder can have in it: another skill, a link that leads to one, or neither. Each is made there, and at is
// the place in it that a link outside it leads to. The skills beside suite sort before and after it, because the scan
// meets folders in the order of their names.
const contents: Array<{ what: string; other: "held" | "linked" | "none"; at: string; make: (suite: string, team: string) => void }> = [
  { what: "a skill", other: "held", at: "lint", make: (suite) => lintIn(path.join(suite, "lint")) },
  { what: "a plain folder with a skill in it", other: "held", at: "tools", make: (suite) => lintIn(path.join(suite, "tools", "lint")) },
  { what: "a link to a skill elsewhere", other: "linked", at: "lint", make: (suite, team) => { lintIn(path.join(team, "lint")); link(path.join(team, "lint"), path.join(suite, "lint")); } },
  { what: "a link to a plain folder elsewhere with a skill in it", other: "linked", at: "tools", make: (suite, team) => { lintIn(path.join(team, "tools", "lint")); link(path.join(team, "tools"), path.join(suite, "tools")); } },
  ...["code-review", "typecheck"].map((name) => ({
    what: `a link to the skill ${name} beside it`, other: "linked" as const, at: "related",
    make: (suite: string) => { const beside = path.join(path.dirname(suite), name); skill(beside, name, "Checks a pull request"); link(beside, path.join(suite, "related")); },
  })),
  { what: "a plain folder", other: "none", at: "scripts", make: (suite) => plain(path.join(suite, "scripts")) },
  { what: "a link to a plain folder elsewhere", other: "none", at: "templates", make: (suite, team) => { plain(path.join(team, "templates")); link(path.join(team, "templates"), path.join(suite, "templates")); } },
];

// Every case of the two bounded checks below, set up for the real engine: everything suite's folder can have in it above,
// with each of two links beside it, one sorting before suite and one after, left out, leading there through suite, or
// leading straight to where the folder really lies.
function* cases(t: TestContext) {
  const leads = ["left out", "through suite", "straight there"];
  for (const { what, other, at, make } of contents) for (const first of leads) for (const last of leads) {
    const home = scratchFolder(t, "packdeck-nested-");
    const homes = defaultHomes(home);
    for (const folder of [homes.packdeck, homes.claude, homes.cursor!]) fs.mkdirSync(folder, { recursive: true });
    const [claude, cursor] = ["claude", "cursor"].map((id) => homes.skillRoots.find((root) => root.id === id)!.path);
    const suite = path.join(cursor, "suite"), inner = path.join(suite, at), team = path.join(home, "team");
    skill(suite, "suite", "Runs every check the project has");
    skill(path.join(cursor, "release-notes"), "release-notes", "Drafts release notes from merged pull requests");
    make(suite, team);
    const links = [path.join(claude, "lint")];
    link(inner, links[0]);
    for (const [name, lead] of [["a-first", first], ["z-last", last]]) if (lead !== "left out") {
      links.push(path.join(cursor, name));
      link(lead === "through suite" ? inner : fs.realpathSync(inner), path.join(cursor, name));
    }
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [homes.userHome!], registerWithCli: false });
    engine.scan();
    const files = () => ({ claude: tree(claude), cursor: tree(cursor), team: fs.existsSync(team) ? tree(team) : [] });
    yield { engine, cursor, suite, links, files, other, moved: path.join(homes.packdeck, "disabled", "cursor", "suite"), label: `suite's folder has ${what} in it; a-first ${first}, z-last ${last}` };
  }
}

test("whatever links lead to what a skill's folder has in it, no way of switching it off by itself or with others moves a folder that holds or links to another skill, and one that does neither is still moved", (t) => {
  let tried = 0;
  for (const { engine, cursor, suite, links, files, other, label: setup } of cases(t)) {
    const stays = other !== "none", before = files();
    const attempt = (way: string, asked: string[], everything: boolean, switchOff: () => { effects: string[] }) => {
      const label = `${way}, ${setup}`;
      let refused = "", said: string[] = [];
      try { said = switchOff().effects; } catch (error) { refused = (error as Error).message; }
      assert.equal(fs.existsSync(path.join(suite, "SKILL.md")), stays, `suite's folder ${stays ? "stays" : "is moved"} by ${label}: ${refused}`);
      const namesAgent = way === "the skill's switch" || way === "skill off" || way === "skill off --harness all";
      const prefix = namesAgent ? `suite was not switched for ${agentName("cursor")}: ` : "";
      if (asked.length === 1) assert.match(refused, { held: namesAgent ? new RegExp(`^${prefix}Contains nested skills; cannot quarantine$`) : /contains nested skills/i, linked: new RegExp(`^${prefix}suite links to another skill \\(`), none: /^$/ }[other], label);
      else assert.equal(refused, "", label);
      if (asked.length > 1) assert.equal(said.some((line) => line.startsWith("suite links to another skill (")), other === "linked", `says why suite stays on, ${label}`);
      assert.equal(fs.existsSync(path.join(cursor, "release-notes")), asked.length === 1, `release-notes by ${label}`);
      // A switch of every skill also takes the links away, because each is a skill of its own.
      if (stays && !everything) for (const leading of links) assert.ok(fs.existsSync(leading), `${leading} still leads there after ${label}`);
      if (!refused && everything) engine.restore();
      else if (!refused) engine.toggleInstalledMany({ names: asked, pack: "installed:cursor", enabled: true });
      assert.deepEqual(files(), before, `put back after ${label}`);
      tried += 1;
    };
    const { alone, together } = switchOffWays(engine, "installed:cursor", "cursor");
    for (const [way, switchOff] of Object.entries(alone)) attempt(way, ["suite"], false, () => switchOff("suite"));
    for (const [way, switchOff] of Object.entries(together)) attempt(way, ["suite", "release-notes"], way === "pack off" || way === "Turn off all skills", () => switchOff(["suite", "release-notes"]));
  }
  assert.equal(tried, 8 * 3 * 3 * 10);
});

// The maintainer's ruling on a skill whose folder only links to another skill: it stays on, and a person who is told what
// switching it off does may still do it.
test("a skill switched off anyway has its own folder moved whole and put back whole when it only links to another skill, and stays where it is when it holds one", (t) => {
  let tried = 0;
  for (const { engine, files, other, moved, suite, label: setup } of cases(t)) {
    const before = files();
    const state = engine.installed().find((item) => item.directory === suite)!.states[0];
    assert.equal(state.canToggle, other === "none", setup);
    assert.equal(Boolean(state.offAnyway), other === "linked", setup);
    const own = (line: string) => /^suite(\W|$)/.test(line);
    for (const [way, switchOff] of Object.entries(switchOffWays(engine, "installed:cursor", "cursor").alone)) {
      const label = `${way} anyway, ${setup}`;
      if (other === "held") {
        assert.throws(() => switchOff("suite", true), /contains nested skills/i, label);
      } else {
        switchOff("suite", true);
        assert.deepEqual(files(), { ...before, cursor: before.cursor.filter((line) => !own(line)) }, `nothing else changes, ${label}`);
        assert.deepEqual(tree(moved).map((line) => path.join("suite", line)), before.cursor.filter((line) => own(line) && line !== "suite"), `moved whole, ${label}`);
        engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "suite", enabled: true });
      }
      assert.deepEqual(files(), before, `as it was after ${label}`);
      tried += 1;
    }
  }
  assert.equal(tried, 8 * 3 * 3 * 6);
});

// Intent: a report that Codex kept a skill off after packdeck pack off, off again and on. The first off takes away the link
// that hid suite/lint from the scan, the second switches suite/lint off, and the link that comes back hides it again.
test("switching a whole folder of skills off, however often, and on again brings every skill back for every agent, also one that a link hides from the scan", (t) => {
  let tried = 0;
  // Not tried is the layout such a switch refuses: suite once the skill in its folder has been moved by itself.
  for (const layout of contents) for (const beside of ["a-first", "z-last"]) for (const offs of layout.other === "held" && beside === "z-last" ? [1] : [1, 2, 3]) {
    const home = scratchFolder(t, "packdeck-nested-");
    const homes = defaultHomes(home);
    for (const folder of [homes.packdeck, homes.codex, homes.grok, homes.kimi!, homes.pi!]) fs.mkdirSync(folder, { recursive: true });
    const shared = homes.skillRoots.find((root) => root.id === "agents")!.path, suite = path.join(shared, "suite");
    skill(suite, "suite", "Runs every check the project has");
    layout.make(suite, path.join(home, "team"));
    link(path.join(suite, layout.at), path.join(shared, beside));
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [homes.userHome!], registerWithCli: false });
    engine.scan();
    const found = () => ({ files: tree(shared), skills: engine.installed().map((item) => [item.relativePath, item.states.map(({ harness, status }) => `${harness} ${status}`)]) });
    const before = found(), label = `${offs} times off, ${layout.what}, ${beside}`;
    for (let off = 0; off < offs; off++) engine.packSwitch("installed:agents", false);
    engine.packSwitch("installed:agents", true);
    assert.deepEqual(found(), before, label);
    for (const file of [path.join(homes.codex, "config.toml"), path.join(homes.pi!, "settings.json")]) {
      assert.doesNotMatch(fs.readFileSync(file, "utf8"), /\.agents/, `${path.basename(file)} still switches a skill off, ${label}`);
    }
    tried += 1;
  }
  assert.equal(tried, 8 * 2 * 3 - 2 * 2);
});

test("a skill whose SKILL.md is a link that cannot be followed still keeps the folder it lies in from being moved", {
  skip: readsEverything || (process.platform === "win32" && "Links to files need a right that Windows accounts lack by default."),
}, (t) => {
  const home = scratchFolder(t, "packdeck-nested-");
  const homes = defaultHomes(home);
  for (const folder of [homes.packdeck, homes.cursor!]) fs.mkdirSync(folder, { recursive: true });
  const cursor = homes.skillRoots.find((root) => root.id === "cursor")!.path;
  const suite = path.join(cursor, "suite"), lint = path.join(suite, "lint"), team = path.join(home, "team");
  skill(suite, "suite", "Runs every check the project has");
  lintIn(team);
  fs.mkdirSync(lint);
  fs.symlinkSync(path.join(team, "SKILL.md"), path.join(lint, "SKILL.md"));
  link(lint, path.join(cursor, "a-first"));
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [homes.userHome!], registerWithCli: false });
  const open = denyRead(team);
  try {
    assert.throws(() => engine.toggleInstalledSkill({ packId: "installed:cursor", relativePath: "suite", enabled: false }), /contains nested skills/i);
    assert.ok(fs.existsSync(suite));
  } finally {
    open();
  }
});

// Bounded check of the marks those rules rest on: every way to link three folders to each other and back to themselves, with
// each of the two others a skill or not, and a link met before them all left out or leading to one of the three.
test("a skill is marked as holding another exactly when one lies in its folder, and otherwise as linking to one exactly when links from there lead to it, in every arrangement of three folders", (t) => {
  const root = path.join(scratchFolder(t, "packdeck-nested-"), "skills");
  const names = ["suite", path.join("suite", "lint"), "typecheck"];
  const [suite, lint, typecheck] = names.map((name) => path.join(root, name));
  const folders = [suite, lint, typecheck];
  skill(suite, "suite", "Runs every check the project has");
  for (const folder of [lint, typecheck]) fs.mkdirSync(folder);
  const pairs = folders.flatMap((from) => folders.map((to, index) => ({ from, to, at: path.join(from, `to-${index}`) })));
  let arranged = 0;
  const marks = { held: 0, linked: 0, none: 0 };
  for (const skills of [[suite], [suite, lint], [suite, typecheck], folders]) {
    for (const folder of [lint, typecheck]) {
      if (skills.includes(folder)) skill(folder, path.basename(folder), "Checks a pull request");
      else fs.rmSync(path.join(folder, "SKILL.md"), { force: true });
    }
    for (const first of [undefined, ...folders]) {
      if (first) link(first, path.join(root, "a-first"));
      const links = new Set<(typeof pairs)[number]>();
      // Gray code: one link is made or taken away per step, every set of links comes once, and the last step leaves none.
      for (let step = 1; step <= 2 ** pairs.length; step++) {
        const changed = pairs[Math.min(Math.log2(step & -step), pairs.length - 1)];
        if (links.delete(changed)) fs.unlinkSync(changed.at);
        else { link(changed.to, changed.at); links.add(changed); }
        arranged += 1;
        const leads = [{ from: suite, to: lint }, ...links];
        for (const found of discoverSkills(root, "installed:cursor", "local", true, undefined, { rootId: "cursor" })) {
          if (found.isSymlink) continue;
          const reached = new Set([found.directory]);
          for (const folder of reached) for (const { from, to } of leads) if (from === folder) reached.add(to);
          const others = skills.filter((folder) => folder !== found.directory && reached.has(folder));
          const mark = found.directory === suite && skills.includes(lint) ? "held" : others.length ? "linked" : "none";
          const label = `${path.relative(root, found.directory)}, skills ${skills.map((folder) => path.basename(folder))}, a-first to ${first && path.basename(first)}, links ${[...links].map(({ at, to }) => `${path.relative(root, at)} to ${path.basename(to)}`)}`;
          assert.equal(Boolean(found.holdsSkill), mark === "held", label);
          assert.equal(found.linksToSkill !== undefined, mark === "linked", label);
          if (found.linksToSkill !== undefined) assert.ok(others.includes(fs.realpathSync(path.join(root, found.linksToSkill))), `${label}: names ${found.linksToSkill}`);
          marks[mark] += 1;
        }
      }
      assert.equal(links.size, 0);
      if (first) fs.unlinkSync(path.join(root, "a-first"));
    }
  }
  assert.equal(arranged, 4 * 4 * 2 ** 9);
  assert.ok(marks.held && marks.linked && marks.none, JSON.stringify(marks));
});

// A review found that a scan read a folder again for every skill that links to it. Approved plan: the Skills list loads in
// 40 ms or less.
test("a scan opens each folder once, however many skills link to it", (t) => {
  const home = scratchFolder(t, "packdeck-nested-");
  const root = path.join(home, "skills"), shared = path.join(home, "team");
  plain(path.join(shared, "templates"));
  for (const name of ["api-guide", "release-notes", "style-guide"]) {
    skill(path.join(root, name), name, "Writes with the team's templates");
    link(shared, path.join(root, name, "team"));
  }
  const opened: string[] = [];
  const list = fs.readdirSync;
  t.mock.method(fs, "readdirSync", ((folder: string, ...rest: never[]) => { opened.push(fs.realpathSync(folder)); return list(folder, ...rest); }) as typeof fs.readdirSync);
  assert.equal(discoverSkills(root, "installed:cursor", "local", true, undefined, { rootId: "cursor" }).length, 3);
  assert.deepEqual(opened.sort(), [root, ...["api-guide", "release-notes", "style-guide"].map((name) => path.join(root, name)), shared, path.join(shared, "templates")].map((folder) => fs.realpathSync(folder)).sort());
});
