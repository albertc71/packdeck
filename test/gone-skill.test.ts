// Intent: "When a profile that is on holds an installed skill whose folder was deleted or cannot be opened, or whose
// SKILL.md is a link to a file that was deleted, switching other skills still works and says which skill was left out.
// With the profile off, a skill whose linked SKILL.md leads to a deleted file is also named as left out, not dropped silently."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const text = (name: string) => `---\nname: ${name}\ndescription: The team's ${name} steps\n---\n\nRead the project's instructions first.\n`;

function setup(t: TestContext) {
  const root = scratchFolder(t, "packdeck-gone-");
  const homes = defaultHomes(root);
  for (const home of [homes.packdeck, homes.claude, homes.codex]) fs.mkdirSync(home, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  // A skill has a second file, so a folder published without its SKILL.md shows.
  const skill = (folder: string, name: string) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), text(name));
    fs.writeFileSync(path.join(folder, "template.md"), "## Changes\n");
    return folder;
  };
  // Every skill folder in a profile's plugin that holds a file; Restore empties a folder and leaves it.
  const published = (profile: string) => {
    const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", `pd-${profile.toLowerCase()}`);
    const roots = fs.readdirSync(plugin).filter((name) => name === "skills" || name.endsWith("-skills"));
    const folders = roots.flatMap((name) => fs.readdirSync(path.join(plugin, name)).filter((folder) => fs.readdirSync(path.join(plugin, name, folder)).length > 0));
    return [...new Set(folders)].sort();
  };
  return { root, homes, engine, skill, published };
}

const link = (target: string, place: string) => fs.symlinkSync(target, place, process.platform === "win32" ? "junction" : "dir");

function addAgent(root: string, engine: ReturnType<typeof openEngine>) {
  const skills = path.join(root, ".deepseek", "skills");
  fs.mkdirSync(skills, { recursive: true });
  engine.plugins.apply({ operations: [{ op: "add", id: "agent:deepseek", manifest: { id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session", skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }] } }] });
  return { skills, packId: "installed:agent-deepseek-0" };
}

// How a skill goes, each returning what puts it back.
type Way = "there" | "folder deleted" | "folder closed" | "linked file deleted";

// Bounded check of one rule on the real engine: whatever has become of the skills two saved profiles hold, and whichever
// profiles are on, every switch, All off and Restore goes through, each profile's plugin holds exactly the skills that are
// there (after Restore, no other), and each skill that is gone is named once per profile with where it was. For every pair
// of ways two skills can go, every action is taken from every combination of the two profiles, and is also the first thing done
// after they went, when Packdeck's record still lists them. Daily names its skills with their folders, as the app saves
// them, and Release without, as packdeck profile add does.
test("whatever has become of the skills of two saved profiles, every switch goes through, publishes those that are there and names the rest", { skip: readsEverything }, (t) => {
  const { root, homes, engine, skill, published } = setup(t);
  const claude = homes.skillRoots.find((item) => item.id === "claude")!.path;
  const places = new Map(["release-notes", "sql-tuning"].map((name) => [name, path.join(claude, name)]));
  for (const [name, folder] of places) skill(folder, name);
  skill(path.join(claude, "code-review"), "code-review");
  engine.scan();
  const holds: Record<string, string[]> = { Daily: ["release-notes", "sql-tuning"], Release: ["release-notes"] };
  for (const [profile, names] of Object.entries(holds)) {
    engine.createProfile(profile);
    for (const name of names) engine.addToProfile(profile, "installed:claude", name, profile === "Daily" ? name : undefined);
  }

  const ways: Way[] = ["there", "folder deleted", "folder closed", ...(canLinkFiles(t, root) ? ["linked file deleted" as const] : [])];
  // Puts both skills there, published whole in both profiles, then makes them go. Returns how to put them back.
  const go = (chosen: Way[]) => {
    const put = (linked: boolean) => [...places].forEach(([name, folder], index) => {
      fs.rmSync(folder, { recursive: true, force: true });
      const file = path.join(skill(folder, name), "SKILL.md");
      if (!linked || chosen[index] !== "linked file deleted") return;
      fs.renameSync(file, path.join(root, `${name}.md`));
      fs.symlinkSync(path.join(root, `${name}.md`), file, "file");
    });
    put(true);
    engine.scan();
    engine.restore();
    for (const profile of Object.keys(holds)) engine.on(profile);
    const reopen = [...places].flatMap(([name, folder], index) => {
      if (chosen[index] === "folder deleted") fs.rmSync(folder, { recursive: true });
      if (chosen[index] === "linked file deleted") fs.rmSync(path.join(root, `${name}.md`));
      if (chosen[index] !== "folder closed") return [];
      // Windows still opens a file inside a folder it may not list, so the file is closed too.
      const file = denyRead(path.join(folder, "SKILL.md"));
      const closed = denyRead(folder);
      return [closed, file];
    });
    return () => {
      for (const open of reopen) open();
      put(false);
    };
  };

  const settings = path.join(homes.claude, "settings.json");
  type State = { on: string[]; codeReview: "on" | "off" };
  const state = (): State => ({
    on: engine.status().profiles.filter((profile) => profile.on).map((profile) => profile.name).sort(),
    codeReview: (fs.existsSync(settings) ? JSON.parse(fs.readFileSync(settings, "utf8")).skillOverrides?.["code-review"] : undefined) ?? "on",
  });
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

  let now: State = { on: [], codeReview: "on" };
  const step = (what: string, chosen: Way[]) => {
    const label = `${what} with ${now.on.join(" and ") || "no profile"} on; ${[...places.keys()].map((name, index) => `${name} ${chosen[index]}`).join(", ")}`;
    let said: string[];
    try {
      said = actions[what].run(now);
    } catch (error) {
      throw new Error(`${label}: ${(error as Error).message}`);
    }
    now = actions[what].next(now);
    assert.deepEqual(state(), now, label);
    const gone = [...places.keys()].filter((_, index) => chosen[index] !== "there");
    for (const [profile, names] of Object.entries(holds)) {
      const there = names.filter((name) => !gone.includes(name));
      // Restore adds nothing to a published plugin, so a copy for an agent that lacked one waits for the next switch.
      if (what === "restore") assert.deepEqual(published(profile).filter((name) => !there.includes(name)), [], `${profile}, ${label}`);
      else assert.deepEqual(published(profile), there, `${profile}, ${label}`);
      for (const [name, folder] of places) {
        const where = profile === "Daily" ? folder : claude;
        const named = said.filter((line) => line.startsWith(`${profile}: left out the skill ${name} from installed:claude; `) && line.includes(where));
        assert.equal(named.length, names.includes(name) && gone.includes(name) ? 1 : 0, `${name} in ${profile}, ${label}:\n${said.join("\n")}`);
      }
    }
  };

  let first = 0;
  let later = 0;
  for (const [index, one] of ways.entries()) for (const two of ways.slice(index)) {
    const chosen = [one, two];
    for (const what of Object.keys(actions)) {
      const back = go(chosen);
      now = { on: ["Daily", "Release"], codeReview: "on" };
      step(what, chosen);
      back();
      first += 1;
    }
    const back = go(chosen);
    now = { on: ["Daily", "Release"], codeReview: "on" };
    engine.scan();
    step("restore", chosen);
    for (const from of [[], ["Daily"], ["Release"], ["Daily", "Release"]]) for (const what of Object.keys(actions)) {
      for (const profile of Object.keys(holds)) if (now.on.includes(profile) !== from.includes(profile)) step(`switch ${profile}`, chosen);
      step(what, chosen);
      later += 1;
    }
    back();
    step("switch code-review", ["there", "there"]);
  }
  const pairs = (ways.length * (ways.length + 1)) / 2;
  assert.deepEqual([first, later], [pairs * 6, pairs * 4 * 6]);
});

// The same rule for the skill folder of an Agent the person added, which Packdeck checks for links at every read: a link
// put in its place is never read.
test("a profile that is on goes on without the skills an added Agent's folder no longer has, keeps the others, and reads nothing through a link in its place", (t) => {
  const { root, engine, skill, published } = setup(t);
  const { packId, skills } = addAgent(root, engine);
  for (const name of ["release-notes", "sql-tuning"]) skill(path.join(skills, name), name);
  engine.scan();
  for (const profile of ["Daily", "Whole", "Empty"]) engine.createProfile(profile);
  for (const name of ["release-notes", "sql-tuning"]) engine.addToProfile("Daily", packId, name, name);
  engine.addToProfile("Whole", packId);
  engine.on("Daily");
  engine.on("Whole");

  fs.rmSync(path.join(skills, "release-notes"), { recursive: true });
  const { effects } = engine.on("Empty");
  assert.deepEqual([published("Daily"), published("Whole")], [["sql-tuning"], ["sql-tuning"]]);
  const leftOut = (lines: string[]) => lines.filter((line) => line.includes(": left out ")).map((line) => line.split(". ")[0]);
  assert.deepEqual(leftOut(effects), ["Daily", "Whole"].map((profile) =>
    `${profile}: left out the skill release-notes from ${packId}; Packdeck could not read ${path.join(skills, "release-notes", "SKILL.md")} (ENOENT)`));

  link(skill(path.join(root, "linked"), "release-notes"), path.join(skills, "release-notes"));
  assert.deepEqual(leftOut(engine.off("Empty").effects), [
    `Daily: left out the skill release-notes from ${packId}; Packdeck could not find or open it in ${path.join(skills, "release-notes")}`,
    `Whole: left out one or more skills from ${packId}; Packdeck could not find or open them in ${skills}`,
  ]);
  assert.deepEqual([published("Daily"), published("Whole")], [["sql-tuning"], ["sql-tuning"]]);

  fs.renameSync(skills, path.join(root, "elsewhere"));
  link(path.join(root, "elsewhere"), skills);
  assert.deepEqual(leftOut(engine.on("Empty").effects), [
    `Daily: left out the skill release-notes from ${packId}; Packdeck could not find or open it in ${path.join(skills, "release-notes")}`,
    `Daily: left out the skill sql-tuning from ${packId}; Packdeck could not find or open it in ${path.join(skills, "sql-tuning")}`,
    `Whole: left out one or more skills from ${packId}; Packdeck could not find or open them in ${skills}`,
  ]);
  assert.deepEqual([published("Daily"), published("Whole")], [[], []]);
});

// Intent, from the review of the same report: a skill that is only gone blocks turning on neither the profile that holds
// it nor one that holds another skill of the same Agent, whichever way it is turned on and whether or not Packdeck has
// scanned since. A link in the place of an added Agent's folder still does, and so does one in a skill's place until a
// scan, which follows no link there and drops that skill.
test("a profile holding a gone skill, or another skill beside it, can be turned on in every way, unless an added Agent's folder is a link or a skill in it became one since the last scan", (t) => {
  const { root, homes, engine, skill, published } = setup(t);
  const added = addAgent(root, engine);
  const places = [{ packId: "installed:claude", skills: homes.skillRoots.find((item) => item.id === "claude")!.path }, added];
  const waysOn: Record<string, (profile: string) => string[]> = {
    on: (profile) => engine.on(profile).effects,
    use: (profile) => engine.useProfile(profile).report.effects,
    "change set": (profile) => engine.plugins.apply({ operations: [{ op: "switch", id: `profile:${profile}`, enabled: true }] }).effects,
  };
  for (const { packId, skills } of places) {
    const folder = path.join(skills, "release-notes");
    for (const name of ["release-notes", "sql-tuning"]) skill(path.join(skills, name), name);
    engine.scan();
    const [holder, beside] = ["Holder", "Beside"].map((name) => `${name}-${packId === added.packId ? "added" : "built-in"}`);
    for (const profile of [holder, beside]) engine.createProfile(profile);
    for (const name of ["release-notes", "sql-tuning"]) engine.addToProfile(holder, packId, name, name);
    engine.addToProfile(beside, packId, "sql-tuning", "sql-tuning");
    const turnsOn = (turnOn: (profile: string) => string[], label: string) => {
      for (const profile of [holder, beside]) {
        const named = turnOn(profile).filter((line) => line.startsWith(`${holder}: left out the skill release-notes from ${packId}; `) && line.includes(folder));
        assert.equal(engine.status().profiles.find((item) => item.name === profile)!.on, true, label);
        assert.equal(named.length, 1, label);
        assert.deepEqual(published(profile), ["sql-tuning"], label);
        engine.off(profile);
      }
    };
    for (const closed of readsEverything ? [false] : [false, true]) for (const scanned of [false, true]) for (const [way, turnOn] of Object.entries(waysOn)) {
      const label = `${way} in ${packId}, ${closed ? "closed" : "deleted"}, ${scanned ? "scanned" : "not scanned"}`;
      const open = closed ? [denyRead(path.join(folder, "SKILL.md")), denyRead(folder)].reverse() : [];
      if (!closed) fs.rmSync(folder, { recursive: true });
      if (scanned) engine.scan();
      turnsOn(turnOn, label);
      for (const back of open) back();
      skill(folder, "release-notes");
      engine.scan();
    }
    if (packId !== added.packId) continue;

    const refused = (label: string) => {
      for (const profile of [holder, beside]) for (const [way, turnOn] of Object.entries(waysOn)) {
        assert.throws(() => turnOn(profile), /library-only/, `${way} ${profile}, ${label}`);
        assert.equal(engine.status().profiles.find((item) => item.name === profile)!.on, false);
      }
    };
    const elsewhere = path.join(root, "elsewhere");
    for (const place of [folder, skills]) {
      fs.renameSync(place, elsewhere);
      link(elsewhere, place);
      refused(`a link at ${place}, not scanned`);
      engine.scan();
      if (place === skills) refused(`a link at ${place}, scanned`);
      else for (const [way, turnOn] of Object.entries(waysOn)) turnsOn(turnOn, `${way}, a link at ${place}, scanned`);
      fs.unlinkSync(place);
      fs.renameSync(elsewhere, place);
      engine.scan();
    }
  }
});
