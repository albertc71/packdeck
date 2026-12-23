import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { discoverSkills } from "../src/skills.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { switchOffWays } from "./switch-off-ways.ts";

// Intent: a report that Cursor's skill suite, which holds the skill suite/lint, could be switched off when a link beside it
// led to suite/lint. The scan lists a folder only under the first path it meets, and it met the link first, so nothing said
// that suite held another skill. The whole folder was moved and the link led nowhere. README.md: Packdeck refuses to move
// a folder that contains or links to another skill.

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

// What suite's folder can hold: made there, and the place in it that a link outside it leads to. The skills beside suite
// sort before and after it, because the scan meets folders in the order of their names.
const contents: Array<{ what: string; holds: boolean; at: string; make: (suite: string, team: string) => void }> = [
  { what: "a skill", holds: true, at: "lint", make: (suite) => lintIn(path.join(suite, "lint")) },
  { what: "a plain folder with a skill in it", holds: true, at: "tools", make: (suite) => lintIn(path.join(suite, "tools", "lint")) },
  { what: "a link to a skill elsewhere", holds: true, at: "lint", make: (suite, team) => { lintIn(path.join(team, "lint")); link(path.join(team, "lint"), path.join(suite, "lint")); } },
  { what: "a link to a plain folder elsewhere with a skill in it", holds: true, at: "tools", make: (suite, team) => { lintIn(path.join(team, "tools", "lint")); link(path.join(team, "tools"), path.join(suite, "tools")); } },
  ...["code-review", "typecheck"].map((name) => ({
    what: `a link to the skill ${name} beside it`, holds: true, at: "related",
    make: (suite: string) => { const beside = path.join(path.dirname(suite), name); skill(beside, name, "Checks a pull request"); link(beside, path.join(suite, "related")); },
  })),
  { what: "a plain folder", holds: false, at: "scripts", make: (suite) => plain(path.join(suite, "scripts")) },
  { what: "a link to a plain folder elsewhere", holds: false, at: "templates", make: (suite, team) => { plain(path.join(team, "templates")); link(path.join(team, "templates"), path.join(suite, "templates")); } },
];

// Bounded check of that rule on the real engine: everything suite's folder can hold above, with each of two links beside
// it, one sorting before suite and one after, left out, leading there through suite, or leading straight to where the
// folder really lies, by every way Packdeck has to switch a skill off.
test("whatever links lead to what a skill's folder holds, no way of switching it off moves a folder that holds or links to another skill, and one that holds none is still moved", (t) => {
  const leads = ["left out", "through suite", "straight there"];
  let tried = 0;
  for (const { what, holds, at, make } of contents) for (const first of leads) for (const last of leads) {
    const home = scratchFolder(t, "packdeck-nested-");
    const homes = defaultHomes(home);
    for (const folder of [homes.packdeck, homes.claude, homes.cursor!]) fs.mkdirSync(folder, { recursive: true });
    const [claude, cursor] = ["claude", "cursor"].map((id) => homes.skillRoots.find((root) => root.id === id)!.path);
    const suite = path.join(cursor, "suite"), inner = path.join(suite, at);
    skill(suite, "suite", "Runs every check the project has");
    skill(path.join(cursor, "release-notes"), "release-notes", "Drafts release notes from merged pull requests");
    make(suite, path.join(home, "team"));
    const links = [path.join(claude, "lint")];
    link(inner, links[0]);
    for (const [name, lead] of [["a-first", first], ["z-last", last]]) if (lead !== "left out") {
      links.push(path.join(cursor, name));
      link(lead === "through suite" ? inner : fs.realpathSync(inner), path.join(cursor, name));
    }

    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [homes.userHome!], registerWithCli: false });
    engine.scan();
    const before = [tree(claude), tree(cursor)];
    const attempt = (way: string, asked: string[], everything: boolean, switchOff: () => { effects: string[] }) => {
      const label = `${way}, suite holds ${what}; a-first ${first}, z-last ${last}`;
      let refused = "";
      try { switchOff(); } catch (error) { refused = (error as Error).message; }
      assert.equal(fs.existsSync(path.join(suite, "SKILL.md")), holds, `suite's folder ${holds ? "stays" : "is moved"} by ${label}: ${refused}`);
      // A switch of every skill stops at one reached through a linked folder, as README.md says of a parent that is a link.
      if (asked.length === 1) assert.match(refused, holds ? /contains nested skills/i : /^$/, label);
      else assert.match(refused, everything && holds && at === "tools" ? /^$|a parent changed/ : /^$/, label);
      assert.equal(fs.existsSync(path.join(cursor, "release-notes")), asked.length === 1 || refused !== "", `release-notes by ${label}`);
      // A switch of every skill also takes the links away, because each is a skill of its own.
      if (holds && !everything) for (const leading of links) assert.ok(fs.existsSync(leading), `${leading} still leads there after ${label}`);
      if (!refused && everything) engine.restore();
      else if (!refused) engine.toggleInstalledMany({ names: asked, pack: "installed:cursor", enabled: true });
      assert.deepEqual([tree(claude), tree(cursor)], before, `put back after ${label}`);
      tried += 1;
    };
    const { alone, together } = switchOffWays(engine, "installed:cursor", "cursor");
    for (const [way, switchOff] of Object.entries(alone)) attempt(way, ["suite"], false, () => switchOff("suite"));
    for (const [way, switchOff] of Object.entries(together)) attempt(way, ["suite", "release-notes"], way === "pack off" || way === "Turn off all skills", () => switchOff(["suite", "release-notes"]));
  }
  assert.equal(tried, 8 * 3 * 3 * 10);
});

test("a skill whose SKILL.md is a link that cannot be followed still keeps the folder it lies in from being moved", {
  skip: readsEverything || (process.platform === "win32" && "Windows makes no link to a file without extra rights"),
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

// Bounded check of the mark that rule rests on: every way to link three folders to each other and back to themselves, with
// each of the two others a skill or not, and a link met before them all left out or leading to one of the three.
test("a skill's folder is marked exactly when its folders and links lead to another skill, in every arrangement of three folders", (t) => {
  const root = path.join(scratchFolder(t, "packdeck-nested-"), "skills");
  const names = ["suite", path.join("suite", "lint"), "typecheck"];
  const [suite, lint, typecheck] = names.map((name) => path.join(root, name));
  const folders = [suite, lint, typecheck];
  skill(suite, "suite", "Runs every check the project has");
  for (const folder of [lint, typecheck]) fs.mkdirSync(folder);
  const pairs = folders.flatMap((from) => folders.map((to, index) => ({ from, to, at: path.join(from, `to-${index}`) })));
  let arranged = 0, marked = 0, unmarked = 0;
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
          const holds = skills.some((folder) => folder !== found.directory && reached.has(folder));
          assert.equal(Boolean(found.holdsSkill), holds, `${path.relative(root, found.directory)}, skills ${skills.map((folder) => path.basename(folder))}, a-first to ${first && path.basename(first)}, links ${[...links].map(({ at, to }) => `${path.relative(root, at)} to ${path.basename(to)}`)}`);
          if (holds) marked += 1; else unmarked += 1;
        }
      }
      assert.equal(links.size, 0);
      if (first) fs.unlinkSync(path.join(root, "a-first"));
    }
  }
  assert.equal(arranged, 4 * 4 * 2 ** 9);
  assert.ok(marked && unmarked, `${marked} marked, ${unmarked} not`);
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
