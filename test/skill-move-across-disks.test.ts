// Intent: when Packdeck switches a skill off by moving its folder to ~/.packdeck on another disk and a file in that folder
// cannot be read, All off and other switches still go through, name the skill they left on, and leave no partial copy.
// Before, the copy threw outside any undo, so the switch stopped and the next one found the partial copy in its way.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { scratchFolder } from "./scratch-folder.ts";

// A second disk cannot be had on every computer, so the rename between the skill folders and Packdeck's folder is refused
// the way the system refuses one between disks. Everything after that refusal is real.
function setup(t: TestContext, ...agents: ("claude" | "codex" | "kimi" | "opencode" | "cursor")[]) {
  const root = scratchFolder(t, "packdeck-disks-");
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, ...agents.map((id) => homes[id]!)]) fs.mkdirSync(home, { recursive: true });
  const disabled = path.join(homes.packdeck, "disabled");
  const apart = (file: string) => file.startsWith(disabled + path.sep);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (apart(from) !== apart(to) && fs.lstatSync(from).isDirectory()) throw Object.assign(new Error("Cross-device rename"), { code: "EXDEV" });
    rename(from, to);
  });
  const skill = (folder: string, name: string) => {
    fs.mkdirSync(path.join(folder, "templates"), { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: Keeps CHANGELOG.md in order after each merge\n---\n\nStart from templates/minor.md.\n`);
    fs.writeFileSync(path.join(folder, "templates", "minor.md"), "## Added\n\n## Fixed\n");
    // A skill cloned from a repository keeps this folder, which Packdeck's own scan passes over.
    fs.mkdirSync(path.join(folder, ".git"));
    fs.writeFileSync(path.join(folder, ".git", "config"), "[core]\n\tbare = false\n");
  };
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  return { root, homes, engine, disabled, skill, skillRoot: (id: string) => homes.skillRoots.find((item) => item.id === id)!.path };
}

const under = (folder: string) => fs.existsSync(folder) ? (fs.readdirSync(folder, { recursive: true }) as string[]).filter((file) => !fs.lstatSync(path.join(folder, file)).isDirectory()).map((file) => file.replaceAll("\\", "/")).sort() : [];
const whole = [".git/config", "SKILL.md", "templates/minor.md"];

// What keeps a skill's folder where it is: puts it there, and returns what the message must name and how to take it away.
type Obstacle = (folder: string, place: string) => { named: string[]; more?: boolean; clear: () => void };
const deny = (...files: string[]): Obstacle => (folder) => {
  const named = files.map((file) => path.join(folder, file));
  const allow = named.map(denyRead);
  return { named, more: files.length > 1, clear: () => allow.forEach((undo) => undo()) };
};
const obstacles: Record<string, Obstacle | undefined> = {
  nothing: undefined,
  "an unreadable file": deny("templates/minor.md"),
  "two unreadable files, one where the scan does not look": deny(".git/config", "templates/minor.md"),
  "a folder that cannot be opened": deny("templates"),
  "the partial copy an earlier version left": (_, place) => {
    fs.mkdirSync(place, { recursive: true });
    fs.writeFileSync(path.join(place, "SKILL.md"), "partial");
    return { named: [place], clear: () => fs.rmSync(place, { recursive: true }) };
  },
  ...(process.platform === "win32" ? {} : {
    "a pipe": (folder: string) => {
      const pipe = path.join(folder, "events");
      execFileSync("mkfifo", [pipe]);
      return { named: [pipe], clear: () => fs.rmSync(pipe) };
    },
  }),
};

// Bounded check of one rule on the real engine: whatever keeps the folders of two skills from being copied to another
// disk, All off, a whole pack and several picked skills go through. Each skill in the way stays on, whole and in place, and
// is named once with the agents that still load it and what was in the way; every other one is moved whole, and nothing
// else is in Packdeck's folder. A switch of picked skills that can change nothing says the same as an error. Every pair of
// obstacles is tried with every action, once where Codex's settings also switch the skills and once where only moving the
// folder does.
for (const { packId, agents, readers } of [
  { packId: "installed:agents", agents: ["codex", "kimi", "opencode"], readers: "Kimi Code CLI and OpenCode" },
  { packId: "installed:cursor", agents: ["cursor"], readers: "Cursor" },
] as const) test(`whatever keeps two skills of ${packId} from moving to another disk, each stays on whole and is named, and every other switch goes through`, { skip: readsEverything }, (t) => {
  const { homes, engine, disabled, skill, skillRoot } = setup(t, ...agents);
  const id = packId.slice("installed:".length);
  const skills = skillRoot(id);
  const names = ["changelog", "release-notes"];
  for (const name of names) skill(path.join(skills, name), name);
  engine.scan();
  const items = names.map((name) => ({ packId, relativePath: name, harness: "all" as const }));
  const single = id === "agents" ? "kimi" : "cursor";
  const actions: Record<string, { asked: string[]; run: () => { effects: string[] } }> = {
    "all skills off": { asked: names, run: () => engine.allPacksOff() },
    "the pack off": { asked: names, run: () => engine.packSwitch(packId, false) },
    "both skills off": { asked: names, run: () => engine.toggleInstalledMany({ items, enabled: false }) },
    "one skill off for one agent": { asked: ["changelog"], run: () => engine.toggleInstalledSkill({ packId, relativePath: "changelog", harness: single, enabled: false }) },
  };

  let tried = 0;
  for (const first of Object.keys(obstacles)) for (const second of Object.keys(obstacles)) for (const [action, { asked, run }] of Object.entries(actions)) {
    const label = `${action}, changelog with ${first}, release-notes with ${second}`;
    const place = (name: string) => path.join(disabled, id, name);
    const met = new Map([[names[0], first], [names[1], second]].flatMap(([name, what]) => {
      const obstacle = obstacles[what]?.(path.join(skills, name), place(name));
      return obstacle ? [[name, obstacle] as const] : [];
    }));
    const staying = asked.filter((name) => met.has(name));
    const moving = asked.filter((name) => !met.has(name));
    try {
      // Codex's settings give a switch of several something to do even when no folder can be moved.
      const refused = moving.length === 0 && (action.startsWith("one") || id === "cursor" && action === "both skills off");
      let said: string[];
      if (refused) {
        let message = "";
        assert.throws(run, (error: Error) => { message = error.message; return true; }, label);
        said = message.split(/(?<=\S)\. (?=\S+ stays on)/);
      } else said = run().effects;

      for (const name of names) {
        const lines = said.filter((line) => line.startsWith(`${name} stays on for `));
        assert.equal(lines.length, staying.includes(name) ? 1 : 0, `${name}, ${label}:\n${said.join("\n")}`);
        if (!staying.includes(name)) continue;
        const { named, more } = met.get(name)!;
        assert.ok(lines[0].startsWith(`${name} stays on for ${action.startsWith("one") ? (id === "agents" ? "Kimi Code CLI" : "Cursor") : readers}: `), `${label}: ${lines[0]}`);
        assert.ok(named.some((file) => lines[0].includes(file)), `${label}: ${lines[0]}`);
        assert.equal(lines[0].includes(" and 1 more, "), Boolean(more), `${label}: ${lines[0]}`);
      }
      assert.deepEqual(fs.readdirSync(skills).sort(), names.filter((name) => !moving.includes(name)), label);
      const earlier = names.filter((name) => met.get(name)?.named[0] === place(name));
      assert.deepEqual(under(path.join(disabled, id)), [...moving.flatMap((name) => whole.map((file) => `${name}/${file}`)), ...earlier.map((name) => `${name}/SKILL.md`)].sort(), label);
      if (id === "agents" && !action.startsWith("one")) {
        const settings = fs.readFileSync(path.join(homes.codex, "config.toml"), "utf8").split("[[skills.config]]").slice(1);
        assert.deepEqual(settings.map((entry) => [names.find((name) => entry.includes(name)), /^enabled = false$/m.test(entry)]).sort(), asked.map((name) => [name, true]).sort(), label);
      }
    } finally {
      for (const { clear } of met.values()) clear();
    }
    engine.restore();
    for (const name of names) assert.deepEqual(under(path.join(skills, name)), whole, `${name} after Restore, ${label}`);
    tried += 1;
  }
  assert.equal(tried, Object.keys(obstacles).length ** 2 * 4);
});

// Intent: "other switches still go through", for a name an installed skill shares with one in the library.
test("switching a name off switches the library's skill when the installed one of that name has to stay on", { skip: readsEverything }, (t) => {
  const { root, homes, engine, skill, skillRoot } = setup(t, "claude", "cursor");
  skill(path.join(skillRoot("cursor"), "changelog"), "changelog");
  skill(path.join(root, "team-pack", "changelog"), "changelog");
  const pack = engine.add(path.join(root, "team-pack"));
  engine.scan();
  const template = path.join(skillRoot("cursor"), "changelog", "templates", "minor.md");
  denyRead(template);
  const { effects } = engine.skillSwitch("changelog", false);
  assert.equal(effects.filter((line) => line.startsWith(`changelog stays on for Cursor: Packdeck could not read ${template} (`)).length, 1, effects.join("\n"));
  assert.deepEqual(engine.status().switches.map(({ packId, name, enabled }) => ({ packId, name, enabled })), [{ packId: pack.id, name: "changelog", enabled: false }]);
  assert.ok(fs.existsSync(path.join(homes.cursor!, "skills", "changelog", "SKILL.md")));
});

// Intent: "leave no partial copy behind", and VISION.md: "A switch that fails part way is undone". A full disk is not a file
// that cannot be read, so the switch stops; it must leave nothing in the next one's way.
test("a disk that fills while a skill's folder is copied stops the switch, puts back what moved and leaves nothing in the way of the next one", (t) => {
  const { engine, disabled, skill, skillRoot } = setup(t, "cursor");
  const skills = skillRoot("cursor");
  for (const name of ["changelog", "release-notes"]) skill(path.join(skills, name), name);
  engine.scan();
  const copy = fs.cpSync;
  const full = t.mock.method(fs, "cpSync", (from: string, to: string, options: fs.CopySyncOptions) => {
    if (path.basename(from) === "release-notes") {
      fs.mkdirSync(to);
      fs.copyFileSync(path.join(from, "SKILL.md"), path.join(to, "SKILL.md"));
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    }
    copy(from, to, options);
  });
  assert.throws(() => engine.allPacksOff(), /ENOSPC/);
  for (const name of ["changelog", "release-notes"]) assert.deepEqual(under(path.join(skills, name)), whole, name);
  assert.deepEqual(under(path.join(disabled, "cursor")), []);

  full.mock.restore();
  engine.allPacksOff();
  assert.deepEqual(fs.readdirSync(skills), []);
  assert.deepEqual(under(path.join(disabled, "cursor")), ["changelog", "release-notes"].flatMap((name) => whole.map((file) => `${name}/${file}`)));
});
