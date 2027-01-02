// Intent: "When a profile that is on holds an installed skill whose folder was deleted or cannot be opened, or whose
// SKILL.md is a link to a file that was deleted, switching other skills still works and says which skill was left out.
// With the profile off, a skill whose linked SKILL.md leads to a deleted file is also named as left out, not dropped silently."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { loadPacks } from "../src/store.ts";
import { updateAndApply } from "./apply-update.ts";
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

type Way = "there" | "folder deleted" | "folder closed" | "linked file deleted";

// Puts the named skills in their folders, and makes each go its own way; go returns what opens the closed ones again.
// A skill that will go with its linked file is put there with SKILL.md as a link.
function movable(t: TestContext, root: string, skill: (folder: string, name: string) => string, places: Map<string, string>) {
  const put = (chosen: Way[] = []) => [...places].forEach(([name, folder], index) => {
    fs.rmSync(folder, { recursive: true, force: true });
    const file = path.join(skill(folder, name), "SKILL.md");
    if (chosen[index] !== "linked file deleted") return;
    fs.renameSync(file, path.join(root, `${name}.md`));
    fs.symlinkSync(path.join(root, `${name}.md`), file, "file");
  });
  const go = (chosen: Way[]) => {
    const reopen = [...places].flatMap(([name, folder], index) => {
      if (chosen[index] === "folder deleted") fs.rmSync(folder, { recursive: true });
      if (chosen[index] === "linked file deleted") fs.rmSync(path.join(root, `${name}.md`));
      if (chosen[index] !== "folder closed") return [];
      // Windows still opens a file inside a folder it may not list, so the file is closed too.
      const file = denyRead(path.join(folder, "SKILL.md"));
      const closed = denyRead(folder);
      return [closed, file];
    });
    return () => { for (const open of reopen) open(); };
  };
  const ways: Way[] = ["there", "folder deleted", "folder closed", ...(canLinkFiles(t, root) ? ["linked file deleted" as const] : [])];
  return { put, go, pairs: ways.flatMap((one) => ways.map((two) => [one, two])) };
}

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

  const { put, go, pairs } = movable(t, root, skill, places);
  // Starts with both skills published whole in both profiles, then makes them go. Returns how to put them back.
  const goPublished = (chosen: Way[]) => {
    put(chosen);
    engine.scan();
    engine.restore();
    for (const profile of Object.keys(holds)) engine.on(profile);
    const reopen = go(chosen);
    return () => {
      reopen();
      put();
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
      // Restore updates existing skill copies; adding a copy for an agent that lacked one waits for the next switch.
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
  for (const chosen of pairs) {
    for (const what of Object.keys(actions)) {
      const back = goPublished(chosen);
      now = { on: ["Daily", "Release"], codeReview: "on" };
      step(what, chosen);
      back();
      first += 1;
    }
    const back = goPublished(chosen);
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
  assert.deepEqual([first, later], [pairs.length * 6, pairs.length * 4 * 6]);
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

// Intent: "A skill or pack can be added to a saved profile that holds an installed skill whose folder was deleted or cannot
// be opened, or whose SKILL.md is a link to a deleted file, and the skill that is gone is named."
// Bounded check of one rule on the real engine: whatever has become of the two skills a saved profile holds, adding to it
// goes through or is refused exactly as with both there, a refused add saves nothing, and an add that goes through saves
// what was asked and names each skill that is gone once, with where it was. For every pair of ways two skills can go, before and
// after a scan, with the profile off and on, each thing is added by itself, together with another pack's skill, and
// both ways in a set of changes.
test("whatever has become of the skills a saved profile holds, adding to it goes through or is refused as if they were there, and names those that are gone", { skip: readsEverything }, (t) => {
  const { root, homes, engine, skill, published } = setup(t);
  const claude = homes.skillRoots.find((item) => item.id === "claude")!.path;
  const places = new Map(["release-notes", "sql-tuning"].map((name) => [name, path.join(claude, name)]));
  for (const name of [...places.keys(), "code-review"]) skill(path.join(claude, name), name);
  for (const [pack, names] of Object.entries({ handbook: ["api-design"], "house-rules": ["commit-messages"], team: ["release-notes"] })) {
    for (const name of names) skill(path.join(root, pack, "skills", name), name);
    engine.add(path.join(root, pack));
  }
  engine.scan();
  engine.createProfile("Daily");
  for (const name of places.keys()) engine.addToProfile("Daily", "installed:claude", name, name);

  type Item = { packId: string; skillName?: string; relativePath?: string };
  const adds: Record<string, { item: Item; brings: string } | { item: Item; refused: RegExp }> = {
    "an installed skill": { item: { packId: "installed:claude", skillName: "code-review", relativePath: "code-review" }, brings: "code-review" },
    "a whole pack": { item: { packId: "house-rules" }, brings: "commit-messages" },
    "a skill that does not exist": { item: { packId: "installed:claude", skillName: "deploy" }, refused: /no skill deploy in installed:claude/ },
    "another pack's skill with a held name": { item: { packId: "team", skillName: "release-notes" }, refused: /Daily already holds a skill named release-notes/ },
    "the whole pack the held skills are from": { item: { packId: "installed:claude" }, refused: /Daily already holds a skill named (release-notes|sql-tuning)/ },
  };
  const beside: Item = { packId: "handbook", skillName: "api-design" };
  const changeSet = (items: Item[]) => engine.plugins.apply({ operations: items.map(({ packId, skillName, relativePath }) =>
    ({ op: "add-member", profile: "profile:Daily", pack: `pack:${packId}`, ...(skillName ? { skill: skillName } : {}), ...(relativePath ? { relativePath } : {}) })) }).effects;
  const hows: Record<string, { items: (item: Item) => Item[]; run: (items: Item[]) => string[] }> = {
    alone: { items: (item) => [item], run: ([item]) => engine.addToProfile("Daily", item.packId, item.skillName, item.relativePath).report?.effects ?? [] },
    "with another": { items: (item) => [beside, item], run: (items) => engine.addManyToProfile("Daily", items).report?.effects ?? [] },
    "alone in a change set": { items: (item) => [item], run: changeSet },
    "with another in a change set": { items: (item) => [beside, item], run: changeSet },
  };
  const members = () => engine.status().profiles.find((profile) => profile.name === "Daily")!.members;
  const held = members();

  const { put, go, pairs } = movable(t, root, skill, places);
  let checked = 0;
  for (const chosen of pairs) for (const on of [false, true]) for (const scanned of [false, true]) {
    put(chosen);
    engine.scan();
    if (on) engine.on("Daily");
    else engine.off("Daily");
    const reopen = go(chosen);
    if (scanned) engine.scan();
    const there = [...places.keys()].filter((_, index) => chosen[index] === "there");
    for (const [what, add] of Object.entries(adds)) for (const [how, { items, run }] of Object.entries(hows)) {
      const label = `${what} ${how}, Daily ${on ? "on" : "off"}, ${scanned ? "scanned" : "not scanned"}; ${[...places.keys()].map((name, index) => `${name} ${chosen[index]}`).join(", ")}`;
      const asked = items(add.item);
      checked += 1;
      if ("refused" in add) {
        assert.throws(() => run(asked), add.refused, label);
        assert.deepEqual(members(), held, label);
        continue;
      }
      let said: string[];
      try {
        said = run(asked);
      } catch (error) {
        throw new Error(`${label}: ${(error as Error).message}`);
      }
      assert.deepEqual(members(), [...held, ...asked], label);
      if (on) assert.deepEqual(published("Daily"), [...there, add.brings, ...(asked.length > 1 ? ["api-design"] : [])].sort(), label);
      for (const [name, folder] of places) {
        const named = said.filter((line) => line.startsWith("Daily") && line.includes(`the skill ${name} from installed:claude`) && line.includes(folder));
        assert.equal(named.length, there.includes(name) ? 0 : 1, `${name}, ${label}:\n${said.join("\n")}`);
      }
      for (const item of asked) engine.removeFromProfile("Daily", item.packId, item.skillName);
    }
    reopen();
  }
  assert.equal(checked, pairs.length * 2 * 2 * 5 * 4);
});

// The same intent for the skill folder of an Agent the person added: while the whole folder is missing or a link was put in
// its place, other packs can still be added to a profile holding its skills, which are named and not read through the
// link. Nothing can be added from that folder, and a profile holding its skills still cannot be turned on.
test("another pack can be added to a profile holding skills of an added Agent whose folder is missing or a link, which names them", (t) => {
  const { root, engine, skill, published } = setup(t);
  const { packId, skills } = addAgent(root, engine);
  for (const name of ["release-notes", "sql-tuning"]) skill(path.join(skills, name), name);
  skill(path.join(root, "house-rules", "skills", "commit-messages"), "commit-messages");
  engine.add(path.join(root, "house-rules"));
  engine.scan();
  for (const profile of ["Off", "Off-whole", "On", "On-whole"]) {
    engine.createProfile(profile);
    if (profile.endsWith("whole")) engine.addToProfile(profile, packId);
    else engine.addToProfile(profile, packId, "release-notes", "release-notes");
  }
  for (const profile of ["On", "On-whole"]) engine.on(profile);
  const elsewhere = path.join(root, "elsewhere");
  fs.renameSync(skills, elsewhere);

  for (const place of ["missing", "a link"]) {
    if (place === "a link") link(elsewhere, skills);
    for (const profile of ["Off", "Off-whole", "On", "On-whole"]) {
      const label = `${profile}, the folder is ${place}`;
      const whole = profile.endsWith("whole");
      const { effects } = engine.addToProfile(profile, "house-rules").report!;
      const named = effects.filter((line) => line.startsWith(`${profile}: `) || line.startsWith(`${profile} `));
      assert.equal(named.length, 1, `${label}:\n${effects.join("\n")}`);
      assert.ok(named[0].includes(`${whole ? "one or more skills" : "the skill release-notes"} from ${packId}`) && named[0].includes(whole ? skills : path.join(skills, "release-notes")), `${label}: ${named[0]}`);
      if (profile.startsWith("On")) assert.deepEqual(published(profile), ["commit-messages"], label);
      else assert.throws(() => engine.on(profile), /library-only/, label);
      engine.removeFromProfile(profile, "house-rules");
      if (!whole) assert.throws(() => engine.addToProfile(profile, packId, "sql-tuning", "sql-tuning"), /library-only/, label);
    }
  }
});

// Intent: "While a profile that is on holds an installed skill that is gone, a library pack that profile also holds can
// still be updated, saving the current setup keeps the profile's other library skills, and the crew badge still names the
// profile."
// Daily holds the skills in places, the whole pack handbook and one skill of house-rules, and Claude Code's record of its
// plugin lets the crew read the copies.
// whole: Daily holds Claude Code's folder whole instead of naming its two skills.
function dailyWithPacks(t: TestContext, whole = false) {
  const base = setup(t);
  const { root, homes, engine, skill } = base;
  const claude = homes.skillRoots.find((item) => item.id === "claude")!.path;
  const places = new Map(["release-notes", "sql-tuning"].map((name) => [name, path.join(claude, name)]));
  for (const [name, folder] of places) skill(folder, name);
  for (const [pack, names] of Object.entries({ handbook: ["api-design", "commit-messages"], "house-rules": ["pull-requests", "issue-triage"] })) {
    for (const name of names) skill(path.join(root, pack, "skills", name), name);
    engine.add(path.join(root, pack));
  }
  engine.scan();
  engine.createProfile("Daily");
  if (whole) engine.addToProfile("Daily", "installed:claude");
  else for (const name of places.keys()) engine.addToProfile("Daily", "installed:claude", name, name);
  engine.addToProfile("Daily", "handbook");
  engine.addToProfile("Daily", "house-rules", "pull-requests");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  fs.mkdirSync(path.join(homes.claude, "plugins"));
  fs.writeFileSync(path.join(homes.claude, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "pd-daily@packdeck": [{ scope: "user", installPath: plugin }] } }));
  engine.plugins.apply({ operations: [{ op: "switch", id: "agent:infinitary-crew", enabled: true }] });
  const badges = () => Object.fromEntries(Object.entries(engine.crewPanel([], loadPacks(homes.packdeck)).badges).map(([key, badge]) => [path.posix.basename(key), badge.text]));
  const capture = () => {
    const shown = engine.previewCurrentStateProfile();
    const { profile } = engine.saveCurrentStateProfile("Saved", shown.digest);
    engine.deleteProfile("Saved");
    return {
      saved: profile.members.map((member) => `${member.packId}/${member.skillName ?? member.memberName}`).sort(),
      leftOut: shown.omitted.map(({ reason, name, detail }) => [reason, name, detail]).sort(),
    };
  };
  // The two ways to add a pack from a folder: packdeck add, and the review Add link or folder opens.
  const bringing = {
    add: (source: string) => engine.add(source),
    import: (source: string) => {
      const draft = engine.stageFolder(source);
      try {
        engine.validateDraft(draft.id, { selection: draft.choices.map((choice) => choice.code) });
        engine.confirmDraft(draft.id);
      } catch (error) {
        engine.cancelDraft(draft.id);
        throw error;
      }
    },
  };
  return { ...base, places, badges, capture, bringing };
}
const librarySaved = ["handbook/api-design", "handbook/commit-messages", "house-rules/pull-requests"];
const missing = (name: string, folder: string) => ["gone-skill", name, `Daily holds it, but Packdeck could not find or open it in ${folder}.`];
const throughDaily = "Infinitary crew: reads it through Daily";
const badgesOfDaily = { "api-design": throughDaily, "commit-messages": throughDaily, "pull-requests": throughDaily, "issue-triage": "Infinitary crew: not read" };

// Bounded check of one rule on the real engine: whatever has become of the two installed skills a profile that is on holds,
// before and after a scan, the crew badge names the profile on each library skill it holds and on no other, and saving the
// current setup keeps those library skills and the installed ones that are there, and names each one that is gone once, with where it was.
test("whatever has become of the installed skills of a profile that is on, the crew badge names it for its library skills and saving the current setup keeps them", { skip: readsEverything }, (t) => {
  const { root, engine, skill, places, badges, capture } = dailyWithPacks(t);
  const { put, go, pairs } = movable(t, root, skill, places);
  for (const chosen of pairs) for (const scanned of [false, true]) {
    const label = `${[...places.keys()].map((name, index) => `${name} ${chosen[index]}`).join(", ")}, ${scanned ? "scanned" : "not scanned"}`;
    put(chosen);
    engine.scan();
    engine.on("Daily");
    const reopen = go(chosen);
    if (scanned) engine.scan();
    assert.deepEqual(badges(), badgesOfDaily, label);
    const [there, gone] = [true, false].map((is) => [...places].filter((_, index) => (chosen[index] === "there") === is));
    assert.deepEqual(capture(), {
      saved: [...librarySaved, ...there.map(([name]) => `installed:claude/${name}`)].sort(),
      leftOut: gone.map(([name, folder]) => missing(name, folder)),
    }, label);
    reopen();
  }
});

// Intent: "Updating or adding again a pack never leaves a profile holding two different skills under one name because its
// installed one was gone at that moment, whether the profile is on or off", and "when a profile holds an installed skill
// folder whole and one of its skills goes missing, that skill's name stays taken until it is removed from the profile, so no
// pack can bring a second skill under it, also after a scan".
// Bounded check of one rule on the real engine: whatever has become of two installed skills a profile names, or has in a
// folder it holds whole, a pack it holds is updated or added again exactly when it brings neither name, and a refusal
// leaves the library as it was. For both ways to hold them, every pair of ways two skills can go, before and after a scan,
// and while Packdeck's record of the skills' own folder is lost with the pack's: by an update with the profile off, as
// Packdeck asks of every update, and by either way to add a pack whose library folder was lost, with the profile off and on.
for (const whole of [false, true]) test(`whatever has become of the installed skills ${whole ? "of a folder a profile holds whole" : "a profile names"}, a pack it holds can be updated and added again unless it then brings one of those names, whether the profile is on or off`, { skip: readsEverything }, async (t) => {
  const { root, homes, engine, skill, published, places, bringing } = dailyWithPacks(t, whole);
  const { put, go, pairs } = movable(t, root, skill, places);
  engine.setPackUpdates(true);
  const source = path.join(root, "handbook");
  const library = (pack: string) => path.join(homes.packdeck, "library", pack);
  const ways: Record<string, () => unknown> = { update: () => updateAndApply(engine, "handbook"), add: () => bringing.add(source), import: () => bringing.import(source) };
  const kept = () => {
    const file = path.join(library("handbook"), "files", "skills", "api-design", "SKILL.md");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "not in the library";
  };
  let version = 0;
  for (const chosen of pairs) for (const on of [false, true]) for (const looked of ["not scanned", "scanned", "record lost"]) for (const [way, bring] of Object.entries(ways)) {
    if (on && way === "update") continue;
    const label = `${way}, Daily ${on ? "on" : "off"}, ${[...places.keys()].map((name, index) => `${name} ${chosen[index]}`).join(", ")}, ${looked}`;
    const attempt = async (what: string, run: () => unknown) => {
      try {
        await run();
      } catch (error) {
        throw new Error(`${what}, ${label}: ${(error as Error).message}`);
      }
    };
    put(chosen);
    engine.scan();
    if (on) engine.on("Daily");
    else engine.off("Daily");
    if (way === "update") {
      // The import before this one keeps its choice of skills, and an update of it brings no others.
      fs.rmSync(library("handbook"), { recursive: true });
      engine.add(source);
    }
    const reopen = go(chosen);
    if (looked === "scanned") engine.scan();
    if (looked === "record lost") fs.rmSync(library("installed--claude"), { recursive: true });
    if (way !== "update") fs.rmSync(library("handbook"), { recursive: true });

    const before = kept();
    const changed = `${text("api-design")}Version ${version += 1}.\n`;
    fs.writeFileSync(path.join(source, "skills", "api-design", "SKILL.md"), changed);
    for (const name of places.keys()) {
      skill(path.join(source, "skills", name), name);
      await assert.rejects(async () => bring(), new RegExp(`Daily already holds a skill named ${name}`), label);
      assert.equal(kept(), before, label);
      fs.rmSync(path.join(source, "skills", name), { recursive: true });
    }
    await attempt("bring handbook without them", bring);
    assert.equal(kept(), changed, label);
    if (on) {
      const there = [...places.keys()].filter((_, index) => chosen[index] === "there");
      // As the app does each time it looks: a switch needs the record of the skills' folder back.
      if (looked === "record lost") engine.scan();
      await attempt("switch after adding it", () => engine.on("Daily"));
      assert.deepEqual(published("Daily"), ["api-design", "commit-messages", "pull-requests", ...there].sort(), label);
    }
    reopen();
  }
  assert.equal(version, pairs.length * (3 * 3 + 2 * 3));
});

// The same intents for the skill folder of an Agent the person added, which Packdeck goes without while it is missing or a
// link, and whose other skills it still lists while one became a link.
test("a pack that brings the name of a skill in an added Agent's folder is refused while the folder, or another skill in it, is missing or a link, whether the profile is on or off", async (t) => {
  for (const whole of [false, true]) for (const on of [false, true]) {
    const { root, homes, engine, skill } = setup(t);
    const { packId, skills } = addAgent(root, engine);
    for (const name of ["release-notes", "sql-tuning"]) skill(path.join(skills, name), name);
    const [source, copy, elsewhere] = [path.join(root, "handbook"), path.join(homes.packdeck, "library", "handbook"), path.join(root, "elsewhere")];
    skill(path.join(source, "skills", "api-design"), "api-design");
    engine.add(source);
    engine.scan();
    engine.setPackUpdates(true);
    engine.createProfile("Daily");
    if (whole) engine.addToProfile("Daily", packId);
    else engine.addToProfile("Daily", packId, "release-notes", "release-notes");
    engine.addToProfile("Daily", "handbook");
    if (on) engine.on("Daily");
    skill(path.join(source, "skills", "release-notes"), "release-notes");
    const files = fs.readdirSync(path.join(copy, "files", "skills"));
    for (const place of [path.join(skills, "sql-tuning"), skills]) for (const became of ["missing", "a link"]) for (const scanned of [false, true]) {
      const label = `${place} ${became}, ${scanned ? "scanned" : "not scanned"}, Daily ${on ? "on" : "off"} and holding ${whole ? "the whole folder" : "one skill"}`;
      fs.renameSync(place, elsewhere);
      if (became === "a link") link(elsewhere, place);
      if (scanned) engine.scan();
      const refused = /Daily already holds a skill named release-notes/;
      if (!on) await assert.rejects(engine.update("handbook"), refused, label);
      assert.deepEqual(fs.readdirSync(path.join(copy, "files", "skills")), files, label);
      fs.renameSync(copy, path.join(root, "copy"));
      assert.throws(() => engine.add(source), refused, label);
      assert.equal(fs.existsSync(copy), false, label);
      fs.renameSync(path.join(root, "copy"), copy);
      if (became === "a link") fs.unlinkSync(place);
      fs.renameSync(elsewhere, place);
      engine.scan();
    }
  }
});

// The same intent for two folders Packdeck does not scan: that of an Agent the person added, while it is missing or a link,
// whose skills are gone, and a custom one taken off its list, whose skills are still there and so are not named as gone. A
// profile that holds the Agent's whole folder names the folder, since its skills are no longer known.
test("a profile that is on keeps its library skills, its crew badge and its packs beside skills of an added Agent's folder that is missing or a link, which are named as gone, and one of a custom folder taken off the list, which is not", (t) => {
  const { root, homes, engine, skill, places, badges, capture } = dailyWithPacks(t);
  const { packId, skills } = addAgent(root, engine);
  skill(path.join(skills, "deploy-checks"), "deploy-checks");
  const team = path.join(root, "team");
  skill(path.join(team, "on-call"), "on-call");
  engine.addCustomSkillRoot(team);
  engine.addToProfile("Daily", packId, "deploy-checks", "deploy-checks");
  engine.addToProfile("Daily", "installed:custom-team", "on-call", "on-call");
  engine.on("Daily");
  engine.createProfile("Harness");
  engine.addToProfile("Harness", packId);
  engine.on("Harness");
  engine.removeCustomSkillRoot("custom-team");
  const elsewhere = path.join(root, "elsewhere");
  fs.renameSync(skills, elsewhere);
  for (const place of ["missing", "a link"]) {
    if (place === "a link") link(elsewhere, skills);
    assert.deepEqual(badges(), badgesOfDaily, place);
    assert.deepEqual(capture(), {
      saved: [...librarySaved, ...[...places.keys()].map((name) => `installed:claude/${name}`)].sort(),
      leftOut: [
        missing("deploy-checks", path.join(skills, "deploy-checks")),
        ["gone-skill", "one or more skills", `Harness holds them, but Packdeck could not find or open them in ${skills}.`],
      ],
    }, place);
    fs.rmSync(path.join(homes.packdeck, "library", "handbook"), { recursive: true });
    engine.add(path.join(root, "handbook"));
  }
});

// Intent: "While a profile that is on holds library packs whose library folders were lost, Save current setup keeps the
// profile's other library skills and names what is missing, and each lost pack can be added again."
// Daily also holds the command deploy of a third pack, runbooks, so it holds one pack whole, one by a skill and one by a
// part that is no skill. lose deletes the folders of the named packs, or the whole library folder with every record in it.
function dailyWithThreePacks(t: TestContext) {
  const base = dailyWithPacks(t);
  const { root, homes, engine, skill } = base;
  const runbooks = path.join(root, "runbooks");
  skill(path.join(runbooks, "skills", "on-call"), "on-call");
  fs.mkdirSync(path.join(runbooks, ".claude-plugin"));
  fs.writeFileSync(path.join(runbooks, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "runbooks" }));
  fs.mkdirSync(path.join(runbooks, "commands"));
  fs.writeFileSync(path.join(runbooks, "commands", "deploy.md"), "---\ndescription: Deploys the service\n---\n\nFollow the runbook.\n");
  engine.add(runbooks);
  const deploy = engine.commands().find((command) => command.packId === "runbooks")!;
  engine.addToProfile("Daily", "runbooks", undefined, undefined, { kind: "command", memberId: deploy.id, memberName: deploy.name });
  const library = path.join(homes.packdeck, "library");
  const lose = (lost: Lost) => {
    for (const folder of lost === "whole library" ? [library] : lost.map((pack) => path.join(library, pack))) fs.rmSync(folder, { recursive: true });
  };
  return { ...base, library, lose };
}
type Lost = string[] | "whole library";
const heldPacks = ["handbook", "house-rules", "runbooks"];
const someLost: Lost[] = [["handbook"], ["house-rules"], ["runbooks"], ["handbook", "house-rules"], ["handbook", "runbooks"], ["house-rules", "runbooks"], heldPacks, "whole library"];
const lostPacks = (lost: Lost) => (lost === "whole library" ? heldPacks : lost);
const lostRows: Record<string, string[]> = {
  handbook: ["lost-pack", "handbook", "Daily holds this pack, but Packdeck could not find or open it in the library."],
  "house-rules": ["lost-pack", "pull-requests", "Daily holds it from house-rules, but Packdeck could not find or open that pack in the library."],
  runbooks: ["lost-pack", "deploy", "Daily holds it from runbooks, but Packdeck could not find or open that pack in the library."],
};

// Bounded check of one rule on the real engine: whichever library packs of a profile that is on were lost, and whether an
// installed skill it holds is gone too, before and after a scan, saving the current setup keeps what the profile holds from
// the packs that are there and the installed skills that are there, and names everything else it holds once. The crew badge
// names the profile on each library skill it holds that is there, since the crew still reads the written copies.
test("whichever library packs of a profile that is on were lost, saving the current setup keeps the rest and names what is missing, and the crew badge names the profile", (t) => {
  const { root, engine, skill, places, badges, capture, lose } = dailyWithThreePacks(t);
  const keeps: Record<string, string[]> = { handbook: ["handbook/api-design", "handbook/commit-messages"], "house-rules": ["house-rules/pull-requests"], runbooks: ["runbooks/deploy"] };
  const badgesOf: Record<string, string[]> = { handbook: ["api-design", "commit-messages"], "house-rules": ["pull-requests", "issue-triage"], runbooks: ["on-call"] };
  const notes = places.get("release-notes")!;
  for (const lost of [[], ...someLost]) for (const notesGone of [false, true]) for (const scanned of [false, true]) {
    const label = `${lost.length ? lost : "nothing"} lost, release-notes ${notesGone ? "deleted" : "there"}, ${scanned ? "scanned" : "not scanned"}`;
    skill(notes, "release-notes");
    for (const pack of heldPacks) engine.add(path.join(root, pack));
    engine.scan();
    engine.on("Daily");
    lose(lost);
    if (notesGone) fs.rmSync(notes, { recursive: true });
    if (scanned) engine.scan();
    const there = heldPacks.filter((pack) => !lostPacks(lost).includes(pack));
    assert.deepEqual(capture(), {
      saved: [...there.flatMap((pack) => keeps[pack]), ...(notesGone ? [] : ["installed:claude/release-notes"]), "installed:claude/sql-tuning"].sort(),
      leftOut: [...(notesGone ? [missing("release-notes", notes)] : []), ...lostPacks(lost).map((pack) => lostRows[pack])].sort(),
    }, label);
    assert.deepEqual(badges(), Object.fromEntries(there.flatMap((pack) => badgesOf[pack]).map((name) => [name, badgesOfDaily[name as keyof typeof badgesOfDaily] ?? "Infinitary crew: not read"])), label);
  }
});

// Bounded check of one rule on the real engine: whichever library packs of a profile that is on were lost, before and after a
// scan, each can be added again with the profile on, in every order and by either way to add one, and the next switch then
// publishes what the profile held. handbook, held whole, brings the profile every skill it has: with one under a name the
// profile holds from elsewhere, lost or not, it is refused and leaves nothing in the library.
test("whichever library packs of a profile that is on were lost, each can be added again in any order, unless it then brings a name the profile holds", async (t) => {
  const { root, engine, skill, published, capture, bringing, library, lose } = dailyWithThreePacks(t);
  const orders = (packs: string[]): string[][] => (packs.length < 2 ? [packs] : packs.flatMap((first) => orders(packs.filter((pack) => pack !== first)).map((rest) => [first, ...rest])));
  engine.on("Daily");
  const whole = { published: published("Daily"), capture: capture() };
  assert.deepEqual(whole.capture.leftOut, []);
  for (const lost of someLost) for (const order of orders(lostPacks(lost))) for (const scanned of [false, true]) for (const [way, bring] of Object.entries(bringing)) {
    const label = `${way} ${order}, ${lost} lost, ${scanned ? "scanned" : "not scanned"}`;
    lose(lost);
    if (scanned) engine.scan();
    for (const pack of order) {
      const source = path.join(root, pack);
      for (const name of pack === "handbook" ? ["release-notes", "pull-requests"] : []) {
        const taken = path.join(source, "skills", name);
        skill(taken, name);
        assert.throws(() => bring(source), new RegExp(`Daily already holds a skill named ${name}`), `${label}: with ${name}`);
        assert.equal(fs.existsSync(path.join(library, pack)), false, `${label}: with ${name}`);
        fs.rmSync(taken, { recursive: true });
      }
      try {
        bring(source);
      } catch (error) {
        throw new Error(`${label}: ${pack}: ${(error as Error).message}`);
      }
    }
    // As the app does each time it looks: the installed skills' records went with the whole library.
    engine.scan();
    engine.on("Daily");
    assert.deepEqual({ published: published("Daily"), capture: capture() }, whole, label);
  }
});

// Intent: an imported profile that is off and names packs this computer lacks never blocks updating other packs.
// So the name of a skill it holds from a lost library pack is free, unlike an installed one's: another pack it holds may bring
// it, by an update or when it is added again. The lost pack is then the one refused, so the profile never holds both.
test("a profile that is off keeps no name from a lost library pack, so another pack may bring it, and the lost one is then refused", async (t) => {
  const { root, engine, skill, bringing, library, lose } = dailyWithThreePacks(t);
  engine.setPackUpdates(true);
  const source = path.join(root, "handbook");
  const taken = path.join(source, "skills", "pull-requests");
  const brought = path.join(library, "handbook", "files", "skills", "pull-requests", "SKILL.md");
  const ways: Record<string, () => unknown> = { update: () => updateAndApply(engine, "handbook"), add: () => bringing.add(source), import: () => bringing.import(source) };
  for (const [way, bring] of Object.entries(ways)) {
    lose(way === "update" ? ["house-rules"] : ["house-rules", "handbook"]);
    skill(taken, "pull-requests");
    await bring();
    assert.equal(fs.existsSync(brought), true, way);
    assert.throws(() => engine.add(path.join(root, "house-rules")), /Daily already holds a skill named pull-requests/, way);
    assert.equal(fs.existsSync(path.join(library, "house-rules")), false, way);
    fs.rmSync(taken, { recursive: true });
    lose(["handbook"]);
    for (const pack of ["handbook", "house-rules"]) engine.add(path.join(root, pack));
  }
});

// The same intent where the whole library took records no scan writes again: that of a custom folder taken off the list and
// that of an added Agent's folder that is missing. What the profile holds from them is named, and stops no pack. A command
// of an Agent switched off in Packdeck has no such record either, but its file is there: it is saved, and not named.
test("after the whole library was lost, each pack of a profile that is on can be added again beside what it holds from a custom folder taken off the list and an added Agent's missing folder, which saving the current setup names", (t) => {
  const { root, homes, engine, skill, places, capture, lose } = dailyWithThreePacks(t);
  const { packId, skills } = addAgent(root, engine);
  skill(path.join(skills, "deploy-checks"), "deploy-checks");
  const team = path.join(root, "team");
  skill(path.join(team, "standup"), "standup");
  engine.addCustomSkillRoot(team);
  engine.addToProfile("Daily", packId);
  engine.addToProfile("Daily", "installed:custom-team", "standup", "standup");
  fs.mkdirSync(path.join(homes.opencode!, "commands"), { recursive: true });
  fs.writeFileSync(path.join(homes.opencode!, "commands", "changelog.md"), "---\ndescription: Writes the changelog\n---\n\nList the merged changes.\n");
  engine.plugins.apply({ operations: [{ op: "switch", id: "agent:opencode", enabled: false }] });
  const changelog = engine.commands().find((command) => command.name === "changelog")!;
  engine.addToProfile("Daily", changelog.packId, undefined, undefined, { kind: "command", memberId: changelog.id, memberName: changelog.name });
  engine.on("Daily");
  engine.removeCustomSkillRoot("custom-team");
  fs.rmSync(skills, { recursive: true });
  lose("whole library");
  engine.scan();
  for (const pack of heldPacks) engine.add(path.join(root, pack));
  assert.deepEqual(capture(), {
    saved: [...librarySaved, "runbooks/deploy", "installed:opencode/changelog", ...[...places.keys()].map((name) => `installed:claude/${name}`)].sort(),
    leftOut: [
      ["lost-pack", packId, "Daily holds this pack, but Packdeck could not find or open it in the library."],
      ["lost-pack", "standup", "Daily holds it from installed:custom-team, but Packdeck could not find or open that pack in the library."],
    ],
  });
});

// Intent: "When a profile holds an installed skill folder whole and one of its skills goes missing, that skill's name stays
// taken until it is removed from the profile", with the way to remove it that the choice of this asked for.
test("a skill gone from a folder a profile holds whole keeps its name there until the profile lets it go or stops holding the folder", (t) => {
  const { root, homes, engine, skill } = setup(t);
  const claude = homes.skillRoots.find((item) => item.id === "claude")!.path;
  skill(path.join(claude, "sql-tuning"), "sql-tuning");
  const notes = path.join(root, "notes");
  skill(path.join(notes, "skills", "release-notes"), "release-notes");
  engine.add(notes);
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude");
  // Comes to the folder after the profile took it.
  skill(path.join(claude, "release-notes"), "release-notes");
  engine.scan();
  const kept = () => engine.status().goneNames.map(({ profile, name }) => `${profile}: ${name}`).sort();
  const refused = (profile: string) => ({
    message: `${profile} already holds a skill named release-notes, from installed:claude; the other is from notes. release-notes is gone from ${claude}, which ${profile} holds whole; remove release-notes from ${profile} to free the name`,
  });
  assert.deepEqual(kept(), []);

  fs.rmSync(path.join(claude, "release-notes"), { recursive: true });
  engine.scan();
  engine.scan();
  assert.deepEqual(kept(), ["Daily: release-notes"]);
  assert.throws(() => engine.addToProfile("Daily", "notes"), refused("Daily"));
  // A skill the folder still has is held with the folder, so it cannot be let go.
  assert.throws(() => engine.removeFromProfile("Daily", "installed:claude", "sql-tuning"), /does not contain that member/);
  // A name the profile never saw is refused without a scan, so the refusal changes nothing.
  skill(path.join(claude, "changelog"), "changelog");
  assert.throws(() => engine.removeFromProfile("Daily", "installed:claude", "changelog"), /does not contain that member/);
  assert.deepEqual(loadPacks(homes.packdeck).find((pack) => pack.id === "installed:claude")!.skills.map((item) => item.name), ["sql-tuning"]);
  fs.rmSync(path.join(claude, "changelog"), { recursive: true });

  engine.duplicateProfile("Daily", "Review");
  engine.renameProfile("Daily", "Work");
  assert.deepEqual(kept(), ["Review: release-notes", "Work: release-notes"]);
  assert.throws(() => engine.addToProfile("Work", "notes"), refused("Work"));

  assert.deepEqual(engine.removeFromProfile("Work", "installed:claude", "release-notes").report.effects, [
    `Work no longer keeps the name release-notes. A skill of that name put back in ${claude} is part of the profile again`,
  ]);
  assert.deepEqual(kept(), ["Review: release-notes"]);
  engine.addToProfile("Work", "notes");
  assert.throws(() => engine.addToProfile("Review", "notes"), refused("Review"));

  engine.removeFromProfile("Review", "installed:claude");
  engine.addToProfile("Review", "installed:claude");
  assert.deepEqual(kept(), []);
  engine.addToProfile("Review", "notes");

  // A new profile under a deleted one's name starts with the folder as it is now.
  fs.rmSync(path.join(claude, "sql-tuning"), { recursive: true });
  engine.scan();
  assert.deepEqual(kept(), ["Review: sql-tuning", "Work: sql-tuning"]);
  engine.deleteProfile("Work");
  engine.createProfile("Work");
  engine.addToProfile("Work", "installed:claude");
  assert.deepEqual(kept(), ["Review: sql-tuning"]);
  // Nothing stays saved for a profile that was renamed or deleted, or a folder one let go of.
  engine.renameProfile("Review", "Later");
  engine.removeFromProfile("Work", "installed:claude");
  const saved = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "held-names.json"), "utf8")) as { profile: string; packId: string }[];
  assert.deepEqual(saved.map((entry) => `${entry.profile} ${entry.packId}`), ["Later installed:claude"]);
});

// The same intent for a profile that held a folder before Packdeck kept names, which has none saved: for a folder that is
// scanned again and for an added Agent's that is missing, which no scan reads.
test("a profile saved before names were kept keeps the names its folder's record lists, also while an Agent's folder is missing", (t) => {
  const { root, homes, engine, skill } = setup(t);
  const claude = homes.skillRoots.find((item) => item.id === "claude")!.path;
  const { packId, skills } = addAgent(root, engine);
  for (const name of ["release-notes", "sql-tuning"]) skill(path.join(claude, name), name);
  skill(path.join(skills, "deploy-checks"), "deploy-checks");
  const notes = path.join(root, "notes");
  skill(path.join(notes, "skills", "deploy-checks"), "deploy-checks");
  engine.add(notes);
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude");
  engine.addToProfile("Daily", packId);
  fs.rmSync(path.join(homes.packdeck, "held-names.json"));
  fs.rmSync(path.join(claude, "release-notes"), { recursive: true });
  fs.renameSync(skills, path.join(root, "elsewhere"));
  const kept = () => engine.status().goneNames.map(({ name }) => name).sort();

  assert.deepEqual(kept(), ["deploy-checks"]);
  assert.throws(() => engine.addToProfile("Daily", "notes"), /Daily already holds a skill named deploy-checks/);
  engine.scan();
  assert.deepEqual(kept(), ["deploy-checks", "release-notes"]);
  engine.removeFromProfile("Daily", packId, "deploy-checks");
  assert.deepEqual(kept(), ["release-notes"]);
  engine.addToProfile("Daily", "notes");
});

// Names that link alike take one folder name in a plugin, so they are one name: here the same skill put into two folders
// the profile holds, under two spellings.
test("letting a gone name go frees it in every whole folder the profile holds, however each spelled it", (t) => {
  const { homes, engine, skill } = setup(t);
  const [claude, codex] = ["claude", "codex"].map((id) => homes.skillRoots.find((item) => item.id === id)!.path);
  engine.createProfile("Daily");
  skill(path.join(claude, "code-review"), "code-review");
  skill(path.join(codex, "sql-tuning"), "sql-tuning");
  engine.scan();
  engine.addToProfile("Daily", "installed:claude");
  engine.addToProfile("Daily", "installed:codex");
  skill(path.join(claude, "release"), "ops:release");
  skill(path.join(codex, "release"), "ops-release");
  engine.scan();
  fs.rmSync(path.join(claude, "release"), { recursive: true });
  fs.rmSync(path.join(codex, "release"), { recursive: true });
  engine.scan();
  assert.equal(engine.status().goneNames.length, 1);

  assert.deepEqual(engine.removeFromProfile("Daily", "installed:codex", "ops:release").report.effects, [
    `Daily no longer keeps the name ops:release. A skill of that name put back in ${codex} is part of the profile again`,
  ]);
  assert.deepEqual(engine.status().goneNames, []);
});

// Intent: the project's "put every change back exactly", for the names a change set ends by taking a folder out of a
// profile, and the goal's "until it is removed from the profile" within one set.
test("a change set that takes a whole folder out of a profile frees its names, and Undo brings them back", (t) => {
  const { root, homes, engine, skill } = setup(t);
  const claude = homes.skillRoots.find((item) => item.id === "claude")!.path;
  for (const name of ["release-notes", "sql-tuning"]) skill(path.join(claude, name), name);
  const notes = path.join(root, "notes");
  skill(path.join(notes, "skills", "release-notes"), "release-notes");
  engine.add(notes);
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude");
  fs.rmSync(path.join(claude, "release-notes"), { recursive: true });
  engine.scan();
  const kept = () => engine.status().goneNames.map(({ profile, name }) => `${profile}: ${name}`);
  const folder = { profile: "profile:Daily", pack: "pack:installed:claude" };
  const addAgain = [{ op: "add-member", ...folder }, { op: "add-member", profile: "profile:Daily", pack: "pack:notes" }];

  for (const operations of [
    [{ op: "remove-member", ...folder }, ...addAgain],
    [{ op: "remove", id: "profile:Daily" }, { op: "add", id: "profile:Daily" }, ...addAgain],
  ]) {
    engine.plugins.apply({ operations });
    assert.deepEqual(kept(), []);
    engine.plugins.undo();
    assert.deepEqual(kept(), ["Daily: release-notes"]);
  }
});

// Intent: "each lost pack can be added again", and "that skill's name stays taken until it is removed from the profile":
// a skill moved between two folders of a profile is one name, also while the record of the folder it left or reached is
// lost with the library.
test("a skill moved between the folders a profile holds takes one name, so a lost library pack can be added again beside it", (t) => {
  for (const byName of [false, true]) {
    const { root, homes, engine, skill } = setup(t);
    const claude = homes.skillRoots.find((item) => item.id === "claude")!.path;
    const { packId, skills } = addAgent(root, engine);
    skill(path.join(skills, "deploy-checks"), "deploy-checks");
    skill(path.join(claude, "sql-tuning"), "sql-tuning");
    // Held by name, the skill moves from Claude Code's folder to the Agent's; with both folders whole, the other way.
    const [from, to] = byName ? [claude, skills] : [skills, claude];
    skill(path.join(from, "release-notes"), "release-notes");
    const handbook = path.join(root, "handbook");
    skill(path.join(handbook, "skills", "api-design"), "api-design");
    engine.add(handbook);
    engine.scan();
    engine.createProfile("Daily");
    if (byName) engine.addToProfile("Daily", "installed:claude", "release-notes", "release-notes");
    else engine.addToProfile("Daily", "installed:claude");
    engine.addToProfile("Daily", packId);
    engine.addToProfile("Daily", "handbook");
    engine.on("Daily");
    fs.renameSync(path.join(from, "release-notes"), path.join(to, "release-notes"));
    engine.scan();
    // No scan writes the record of a missing Agent's folder again.
    fs.rmSync(skills, { recursive: true });
    fs.rmSync(path.join(homes.packdeck, "library"), { recursive: true });
    engine.scan();
    // The moved name, and one only the missing folder had, which is not called gone while its record is lost.
    for (const name of ["release-notes", "deploy-checks"]) {
      const brought = path.join(handbook, "skills", name);
      skill(brought, name);
      const place = name === "release-notes" ? (byName ? "installed:claude" : `installed:claude (${path.join(claude, "release-notes")})`) : packId;
      assert.throws(() => engine.add(handbook), { message: `Daily already holds a skill named ${name}, from ${place}; the other is from handbook` }, `held by name: ${byName}`);
      fs.rmSync(brought, { recursive: true });
    }
    engine.add(handbook);
  }
});

// Intent: "The same clash also comes from putting such a skill in the folder by hand", which this does not stop: deleting
// the copy put there stays the way out of it.
test("a skill put by hand into a folder a profile holds whole, under a name its pack has, leaves no name behind once deleted", (t) => {
  const { root, homes, engine, skill } = setup(t);
  const claude = homes.skillRoots.find((item) => item.id === "claude")!.path;
  skill(path.join(claude, "sql-tuning"), "sql-tuning");
  const source = path.join(root, "handbook");
  skill(path.join(source, "skills", "api-design"), "api-design");
  engine.add(source);
  engine.scan();
  engine.setPackUpdates(true);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude");
  engine.addToProfile("Daily", "handbook");
  skill(path.join(claude, "api-design"), "api-design");
  engine.scan();
  fs.rmSync(path.join(claude, "api-design"), { recursive: true });
  engine.scan();
  assert.deepEqual(engine.status().goneNames, []);
  fs.writeFileSync(path.join(source, "skills", "api-design", "SKILL.md"), `${text("api-design")}Second version.\n`);
  return updateAndApply(engine, "handbook");
});

// Intent: "that skill's name stays taken until it is removed from the profile, so no pack can bring a second skill under
// it": a profile file brought from another computer can add a pack to a profile of this one.
test("an imported profile file cannot add a pack under a name kept for a folder held whole", (t) => {
  const { root, homes, engine, skill } = setup(t);
  const claude = homes.skillRoots.find((item) => item.id === "claude")!.path;
  skill(path.join(claude, "release-notes"), "release-notes");
  const notes = path.join(root, "notes");
  skill(path.join(notes, "skills", "release-notes"), "release-notes");
  engine.add(notes);
  engine.scan();
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "installed:claude");
  engine.createProfile("Shared");
  engine.addToProfile("Shared", "notes");
  const file = JSON.parse(engine.exportProfiles({ profiles: ["Shared"] }).json);
  file.profiles[0].name = "Daily";
  fs.rmSync(path.join(claude, "release-notes"), { recursive: true });
  engine.scan();

  const preview = engine.previewProfileImport(file);
  assert.deepEqual(preview.blockedProfiles, ["Daily"]);
  assert.match(preview.warnings.join("\n"), /Daily already holds a skill named release-notes/);
});
