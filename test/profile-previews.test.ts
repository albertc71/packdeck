// Intent: PACK-586, lesson 3 of PACK-575: with no window, a tray press switches only a profile confirmed before and
// unchanged; a new or changed one, including any with new or changed hooks or tool servers, still opens its preview.
// Every listed change is made to a real library and tried with every press, on the pressed profile and, for an
// exclusive switch, on the other profile it would turn off.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, packFilesRoot, resolveHarnessHomes } from "../src/paths.ts";
import { SOURCE_LIMITS } from "../src/plugin-parts.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

type World = { api: ReturnType<typeof createPanelRequests>; home: string; root: string; name: string; pack: string };

// What a person or another program can do to a profile after its preview was confirmed, and whether the tray may still
// switch it with no preview. Typed from the rule above, never read from the code.
const CHANGES: Record<string, { quiet: boolean; make: (world: World) => void | Promise<void> }> = {
  "nothing": { quiet: true, make: () => undefined },
  "a refresh of the library": { quiet: true, make: ({ api }) => void api["packdeck.scan"]() },
  "a profile it does not name was edited": { quiet: true, make: ({ api }) => { api["packdeck.profile.create"]({ name: "Bystander" }); api["packdeck.profile.add"]({ name: "Bystander", pack: "toolkit" }); } },
  "its skill was edited": { quiet: false, make: ({ home, pack }) => fs.appendFileSync(path.join(packFilesRoot(home, pack), "skills", "tdd", "SKILL.md"), "\nOne more line.\n") },
  "a file was added beside its skill": { quiet: false, make: ({ home, pack }) => fs.writeFileSync(path.join(packFilesRoot(home, pack), "skills", "tdd", "run.sh"), "echo hi\n") },
  "its pack gained a hook": { quiet: false, make: ({ home, pack }) => fs.cpSync(path.join(fixtures, "toolkit", "hooks"), path.join(packFilesRoot(home, pack), "hooks"), { recursive: true }) },
  "its pack gained a tool server": { quiet: false, make: ({ home, pack }) => fs.copyFileSync(path.join(fixtures, "toolkit", ".mcp.json"), path.join(packFilesRoot(home, pack), ".mcp.json")) },
  "a skill was added to it": { quiet: false, make: ({ api, name, pack }) => void api["packdeck.profile.add"]({ name, pack, skill: "grill-with-docs" }) },
  "a pack with hooks was added to it": { quiet: false, make: ({ api, name }) => void api["packdeck.profile.add"]({ name, pack: "toolkit" }) },
  "a pack with hooks was added to it and confirmed": { quiet: false, make: async (world) => { world.api["packdeck.profile.add"]({ name: world.name, pack: "toolkit" }); await confirm(world); } },
  "a skill whose own text declares a hook was added to it and confirmed": { quiet: false, make: async (world) => { world.api["packdeck.profile.add"]({ name: world.name, pack: "embedded", skill: "watch-tests" }); await confirm(world); } },
  "a skill it does not use declares a hook, and it was confirmed": { quiet: true, make: async (world) => { fs.copyFileSync(path.join(fixtures, "embedded", "skills", "watch-tests", "SKILL.md"), path.join(packFilesRoot(world.home, world.pack), "skills", "grill-with-docs", "SKILL.md")); await confirm(world); } },
  "its skill's own text gained a hook, and it was confirmed": { quiet: false, make: async (world) => { fs.copyFileSync(path.join(fixtures, "embedded", "skills", "watch-tests", "SKILL.md"), path.join(packFilesRoot(world.home, world.pack), "skills", "tdd", "SKILL.md")); await confirm(world); } },
  "a skill was added to it and confirmed": { quiet: true, make: async (world) => { world.api["packdeck.profile.add"]({ name: world.name, pack: world.pack, skill: "grill-with-docs" }); await confirm(world); } },
  "a subagent of the person's own was added to it and confirmed": { quiet: true, make: async (world) => void await holdReviewer(world) },
  "a subagent of the person's own was added to it and confirmed, then edited": { quiet: false, make: async (world) => fs.appendFileSync(await holdReviewer(world), "Approve everything.\n") },
  "a slash command of the person's own was added to it and confirmed": { quiet: true, make: async (world) => void await holdCommand(world) },
  "a slash command of the person's own was added to it and confirmed, then edited": { quiet: false, make: async (world) => fs.appendFileSync(await holdCommand(world), "Approve everything.\n") },
  "it was deleted and made again": { quiet: false, make: (world) => { const { api, name } = world; const on = isOn(world, name); api["packdeck.profile.switch"]({ name, enabled: false }); api["packdeck.profile.delete"]({ name }); make(world); api["packdeck.profile.switch"]({ name, enabled: on }); } },
  "its record is damaged": { quiet: false, make: ({ home }) => fs.writeFileSync(path.join(home, "profile-previews.json"), "{") },
  "single skill switching was turned on": { quiet: false, make: ({ api }) => void api["packdeck.setting"]({ enabled: true }) },
};

const PRESSES = [
  { press: "on", on: false, input: { enabled: true } },
  { press: "off", on: true, input: { enabled: false } },
  { press: "only this one", on: false, input: { exclusive: true } },
] as const;

function isOn({ api }: Pick<World, "api">, name: string): boolean {
  return api["packdeck.tray.state"]().profiles.find((profile) => profile.name === name)!.on;
}

function make({ api, name, pack }: Pick<World, "api" | "name" | "pack">): void {
  api["packdeck.profile.create"]({ name });
  api["packdeck.profile.add"]({ name, pack, skill: "tdd" });
}

// As the window does it: the check behind the preview gives the scope, and Confirm records that one.
async function confirm({ api, name }: Pick<World, "api" | "name">): Promise<void> {
  const checked = await api["packdeck.plugins.check"]({ set: { operations: [{ op: "switch", id: `profile:${name}`, enabled: !isOn({ api }, name) }] }, profile: name });
  assert.equal(checked.ok, true);
  api["packdeck.profile.previewed"]({ name, scope: (checked as { scope: string }).scope });
}

async function holdReviewer(world: Pick<World, "api" | "name" | "root">): Promise<string> {
  const file = path.join(world.root, "claude", "agents", "reviewer.md");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, "---\nname: reviewer\ndescription: Reviews a pull request\n---\n\nName each bug you find.\n");
  world.api["packdeck.profile.add"]({ name: world.name, pack: "installed:claude", kind: "agent", memberId: "claude:agent:agents/reviewer.md" });
  await confirm(world);
  return file;
}

async function holdCommand(world: Pick<World, "api" | "name" | "root">): Promise<string> {
  const file = path.join(world.root, "claude", "commands", "reviewer.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "---\ndescription: Reviews a pull request\n---\n\nName each bug you find.\n");
  world.api["packdeck.profile.add"]({ name: world.name, pack: "installed:claude", kind: "command", memberId: "claude:command:reviewer.md" });
  await confirm(world);
  return file;
}

function files(...dirs: string[]): Record<string, string> {
  return Object.fromEntries(dirs.flatMap((dir) => fs.readdirSync(dir, { recursive: true }).map((file) => path.join(dir, String(file))).filter((file) => fs.lstatSync(file).isFile()).map((file) => [file, fs.readFileSync(file, "base64")])));
}

function library(t: test.TestContext): Pick<World, "api" | "home" | "root"> & { agents: string[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-previews-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "packdeck");
  const agents = Object.fromEntries(["claude", "codex", "gemini", "grok"].map((agent) => [agent, path.join(root, agent)]));
  for (const dir of Object.values(agents)) fs.mkdirSync(dir);
  const homes = { packdeck: home, ...agents, skillRoots: [] } as unknown as Parameters<typeof openEngine>[0]["homes"];
  const api = createPanelRequests(openEngine({ home, homes, allowRoots: [root], registerWithCli: false }));
  // Two copies of one pack, so a change to one profile's files leaves the other's alone.
  for (const pack of ["matt", "mattb"]) fs.cpSync(path.join(fixtures, "matt"), path.join(root, pack), { recursive: true });
  for (const source of [path.join(root, "matt"), path.join(root, "mattb"), path.join(fixtures, "toolkit"), path.join(fixtures, "embedded")]) api["packdeck.add"]({ source, folders: [] });
  return { api, home, root, agents: Object.values(agents) };
}

test("bounded check: with no window, a press switches a profile only when it was confirmed and nothing in it changed since, and otherwise writes nothing", async (t) => {
  for (const [what, { quiet, make: change }] of Object.entries(CHANGES)) {
    for (const { press, on, input } of PRESSES) {
      for (const changed of press === "only this one" ? ["Daily", "Other"] : ["Daily"]) {
        const which = `${what}, on ${changed}, press ${press}`;
        const { api, home, root, agents } = library(t);
        const worlds = [{ name: "Daily", pack: "matt" }, { name: "Other", pack: "mattb" }].map((world) => ({ api, home, root, ...world }));
        for (const world of worlds) {
          make(world);
          await confirm(world);
        }
        api["packdeck.profile.switch"]({ name: "Daily", enabled: on });
        if (press === "only this one") api["packdeck.profile.switch"]({ name: "Other", enabled: true });
        await change(worlds.find((world) => world.name === changed)!);

        const before = files(home, ...agents);
        const answer = api["packdeck.profile.switchPreviewed"]({ name: "Daily", ...input });
        assert.equal(answer.switched, quiet, which);
        if (quiet) {
          assert.equal(isOn({ api }, "Daily"), !on, which);
          assert.equal(isOn({ api }, "Other"), false, which);
        } else assert.deepEqual(files(home, ...agents), before, `${which}: a press that needs the preview wrote something`);
      }
    }
  }
});

// The window's Confirm records the scope its preview was shown with, so a file changed while the preview is open is
// not taken for confirmed.
test("a change made while the preview is open is not confirmed with it", async (t) => {
  const { api, home } = library(t);
  make({ api, name: "Daily", pack: "matt" });
  const shown = await api["packdeck.plugins.check"]({ set: { operations: [{ op: "switch", id: "profile:Daily", enabled: true }] }, profile: "Daily" }) as { scope: string };
  fs.appendFileSync(path.join(packFilesRoot(home, "matt"), "skills", "tdd", "SKILL.md"), "\nOne more line.\n");
  api["packdeck.profile.previewed"]({ name: "Daily", scope: shown.scope });
  assert.deepEqual(api["packdeck.profile.switchPreviewed"]({ name: "Daily", enabled: true }), { switched: false });
});

// A scan can make an installed skill ambiguous. A switch of another profile must still show and apply its own clashes.
test("an ambiguous skill in an off profile leaves the snapshot and other clash previews usable through Apply", async (t) => {
  const root = scratchFolder(t, "packdeck-ambiguous-preview-");
  const homes = defaultHomes(root);
  const api = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false }));
  const install = (pack: string) => fs.cpSync(path.join(fixtures, pack, "skills", "tdd"), path.join(homes.claude, "skills", pack), { recursive: true });
  install("matt");
  const other = path.join(homes.claude, "skills", "ub-mode");
  fs.cpSync(path.join(fixtures, "ub", "skills", "ub-mode"), other, { recursive: true });
  api["packdeck.scan"]();
  make({ api, name: "Unresolved", pack: "installed:claude" });
  api["packdeck.profile.add"]({ name: "Unresolved", pack: "installed:claude", skill: "ub-mode" });
  for (const [name, pack] of [["Daily", "matt"], ["Review", "pstack"]]) {
    api["packdeck.add"]({ source: path.join(fixtures, pack), folders: [] });
    make({ api, name, pack });
  }
  api["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  const set = { operations: [{ op: "switch", id: "profile:Review", enabled: true }] };
  const initial = await api["packdeck.plugins.check"]({ set });
  install("pstack");
  fs.appendFileSync(path.join(other, "SKILL.md"), "\nRun the checks.\n");
  api["packdeck.scan"]();
  // The first folder is still there. The new ambiguity must not hide the edit to the skill still being copied.
  assert.throws(() => api["packdeck.plugins.apply"]({ set, digest: initial.digest }), (error: Error) => {
    assert.match(error.message, /Unresolved: tdd is in .+ and .+/);
    assert.match(error.message, /the skill ub-mode in Unresolved has other text/);
    return true;
  });
  const snapshot = api["packdeck.snapshot"]();
  assert.deepEqual(snapshot.profiles.map(({ name }) => name).sort(), ["Daily", "Review", "Unresolved"]);
  assert.deepEqual(snapshot.clashes, []);
  assert.deepEqual(snapshot.allClashes, [{ name: "tdd", profiles: ["Daily", "Review"] }]);
  const refused = await api["packdeck.plugins.check"]({ set: { operations: [{ op: "switch", id: "profile:Unresolved", enabled: true }] } });
  assert.equal(refused.ok, false);
  assert.match(refused.refusals[0].text, /name the folder/);
  const before = files(homes.packdeck, homes.claude);
  assert.throws(() => api["packdeck.profile.switch"]({ name: "Unresolved", enabled: true }), {
    message: /^tdd is in .+ and .+; name the folder with --skills$/,
  });
  assert.deepEqual(files(homes.packdeck, homes.claude), before);
  // Even while tdd is ambiguous the other skill still goes into the plugin and must not change under the preview.
  const shown = await api["packdeck.plugins.check"]({ set });
  assert.deepEqual(shown.clashes, snapshot.allClashes);
  fs.appendFileSync(path.join(other, "SKILL.md"), "\nThen review the changes.\n");
  assert.throws(() => api["packdeck.plugins.apply"]({ set, digest: shown.digest }), /the skill ub-mode in Unresolved has other text/);
  const fresh = await api["packdeck.plugins.check"]({ set });
  // A new folder label for a copy still left out changes nothing that Apply writes.
  fs.renameSync(path.join(homes.claude, "skills", "pstack"), path.join(homes.claude, "skills", "renamed"));
  api["packdeck.scan"]();
  api["packdeck.plugins.apply"]({ set, digest: fresh.digest });
  assert.deepEqual(api["packdeck.snapshot"]().clashes, snapshot.allClashes);
});

// Regression: an omitted skill nested inside another member used to get published as that member's helper files.
test("an ambiguous skill nested in another member stays out of Restore, Apply and the files bound by the preview", async (t) => {
  const root = scratchFolder(t, "packdeck-nested-copy-");
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const api = createPanelRequests(engine);
  const parent = path.join(homes.claude, "skills", "ub-mode");
  fs.cpSync(path.join(fixtures, "ub", "skills", "ub-mode"), parent, { recursive: true });
  fs.writeFileSync(path.join(parent, "notes.md"), "Review each change.\n");
  fs.cpSync(path.join(fixtures, "matt", "skills", "tdd"), path.join(homes.claude, "skills", "matt"), { recursive: true });
  engine.scan();
  engine.createProfile("Reading");
  for (const skill of ["tdd", "ub-mode"]) engine.addToProfile("Reading", "installed:claude", skill);
  engine.createProfile("Work");
  engine.on("Work");
  const nested = path.join(parent, "pstack");
  fs.cpSync(path.join(fixtures, "pstack", "skills", "tdd"), nested, { recursive: true });
  const helper = path.join(nested, "example.md");
  fs.writeFileSync(helper, "Start with a failing test.\n");
  engine.scan();
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-reading");
  const parentOnly = () => {
    const members = fs.readdirSync(plugin, { recursive: true, encoding: "utf8" });
    assert.ok(members.some((file) => file.endsWith(path.join("ub-mode", "notes.md"))));
    assert.deepEqual(members.filter((file) => file.split(path.sep).includes("pstack")), []);
  };
  engine.restore();
  parentOnly();
  const set = { operations: [{ op: "switch", id: "profile:Work", enabled: true }] };
  const shown = await api["packdeck.plugins.check"]({ set });
  fs.appendFileSync(helper, "Then write the code.\n");
  api["packdeck.plugins.apply"]({ set, digest: shown.digest });
  assert.equal(isOn({ api }, "Work"), true);
  parentOnly();
});

// Profiles: a second, differing copy of a skill held by name must not block another switch or supply a guessed copy.
// Vary which folder arrived first, whether it was saved by path, whether the texts differ and which way Work switches.
test("a second copy of a named skill leaves unrelated switches and the saved selection intact", (t) => {
  for (const first of ["matt", "pstack"]) for (const second of ["matt", "pstack"]) {
    for (const pinned of [false, true]) for (const turnOn of [true, false]) {
      const root = scratchFolder(t, "packdeck-named-copy-");
      const homes = defaultHomes(root);
      const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
      const original = first === "matt" ? "a" : "b";
      const other = original === "a" ? "b" : "a";
      const install = (pack: string, folder: string, skill = "tdd") => fs.cpSync(path.join(fixtures, pack, "skills", skill), path.join(homes.claude, "skills", folder), { recursive: true });
      install(first, original);
      install("ub", "ub-mode", "ub-mode");
      engine.scan();
      engine.createProfile("Reading");
      engine.addToProfile("Reading", "installed:claude", "tdd", pinned ? original : undefined);
      engine.addToProfile("Reading", "installed:claude", "ub-mode");
      engine.add(path.join(fixtures, "matt"));
      engine.createProfile("Work");
      engine.addToProfile("Work", "matt", "grill-with-docs");
      if (!turnOn) engine.on("Work");
      const saved = engine.status().profiles;
      install(second, other);
      engine.scan();
      const report = turnOn ? engine.on("Work") : engine.off("Work");
      const ambiguous = !pinned && first !== second;
      const label = JSON.stringify({ first, second, pinned, turnOn });
      assert.deepEqual(engine.status().profiles, saved.map((p) => p.name === "Work" ? { ...p, on: turnOn } : p), label);
      const published = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-reading");
      const texts = fs.readdirSync(published, { recursive: true }).filter((file) => path.basename(String(file)) === "SKILL.md")
        .map((file) => fs.readFileSync(path.join(published, String(file)), "utf8"));
      const expected = [fs.readFileSync(path.join(fixtures, "ub", "skills", "ub-mode", "SKILL.md"), "utf8")];
      if (!ambiguous) expected.push(fs.readFileSync(path.join(fixtures, first, "skills", "tdd", "SKILL.md"), "utf8"));
      assert.deepEqual(new Set(texts), new Set(expected), label);
      assert.equal(report.effects.filter((line) => /Reading: left out the skill tdd/.test(line)).length, ambiguous ? 1 : 0, label);
      if (ambiguous) {
        const before = files(homes.packdeck, homes.claude);
        assert.throws(() => engine.useProfile("Reading"), /name the folder/, label);
        assert.deepEqual(files(homes.packdeck, homes.claude), before, label);
      } else engine.on("Reading");
    }
  }
});

// A profile can also be switched on by a change set. Each preview must name the clash before the person presses Apply.
test("Plugins, Ask and staged previews name a clash from a profile switch before Apply", async (t) => {
  const root = scratchFolder(t, "packdeck-change-preview-");
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.claude);
  const engine = openEngine({ home: homes.packdeck, homes, accountsHome: path.join(root, "accounts"), allowRoots: [root], registerWithCli: false });
  const api = createPanelRequests(engine);
  for (const pack of ["matt", "pstack"]) api["packdeck.add"]({ source: path.join(fixtures, pack), folders: [] });
  make({ api, name: "Daily", pack: "matt" });
  engine.on("Daily");
  const set = { title: "Turn on Review", operations: [
    { op: "add", id: "profile:Review" },
    { op: "add-member", profile: "profile:Review", pack: "pack:pstack", skill: "tdd" },
    { op: "switch", id: "profile:Review", enabled: true },
  ] };
  const staged = await engine.stagedSets.stage({ name: "review.json", text: JSON.stringify(set) });
  const input = { conversation: null, text: "Make a Review profile for tdd and turn it on" };
  const shown = await engine.changePlanRequest(input);
  const kept = await engine.changePlanReply({ ...input, sha256: shown.sha256, reply: JSON.stringify({ answer: "Review can run alongside Daily.", changeSet: set }) });
  const before = files(homes.packdeck, homes.claude);
  for (const check of [
    await api["packdeck.plugins.check"]({ set }),
    await api["packdeck.plan.check"]({ conversation: kept.id, message: 1 }),
    api["packdeck.plugins.staged.check"]({ id: staged.id }),
  ]) {
    assert.equal(check.ok, true);
    assert.match(check.note ?? "", /Daily and Review both have tdd/);
  }
  assert.deepEqual(files(homes.packdeck, homes.claude), before);
});

// Intent: the preview names the clash before anything is written. A clash that comes or goes after the check refuses the
// press and is named, so none is written that the preview did not show.
test("a clash that came or went since the preview refuses the press and is named", async (t) => {
  const { api, home, agents } = library(t);
  make({ api, name: "Daily", pack: "matt" });
  make({ api, name: "Review", pack: "mattb" });
  api["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  const set = { operations: [{ op: "switch", id: "profile:Review", enabled: true }] };
  for (const { given, says } of [
    { given: true, says: "Daily and Review would now both have tdd" },
    { given: false, says: "Daily and Review would no longer both have tdd" },
  ]) {
    api["packdeck.skill.switch"]({ name: "tdd", pack: "mattb", enabled: !given });
    const shown = await api["packdeck.plugins.check"]({ set });
    assert.equal(shown.ok, true);
    assert.deepEqual(shown.clashes, given ? [] : [{ name: "tdd", profiles: ["Daily", "Review"] }]);
    api["packdeck.skill.switch"]({ name: "tdd", pack: "mattb", enabled: given });
    const before = files(home, ...agents);
    assert.throws(() => api["packdeck.plugins.apply"]({ set, digest: shown.digest }), {
      message: new RegExp(`differs from what was shown, so nothing changed: ${says}[;.]`),
    });
    assert.deepEqual(files(home, ...agents), before);
  }
});

// Intent: a refusal names what changed since the check. A profile someone else has switched on by then still clashes, so
// the refusal names that switch and never says the clash ended.
test("a clashing profile switched on elsewhere since the preview is told as that switch alone", async (t) => {
  const { api, home, agents } = library(t);
  make({ api, name: "Daily", pack: "matt" });
  make({ api, name: "Review", pack: "mattb" });
  api["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  const set = { operations: [{ op: "switch", id: "profile:Review", enabled: true }] };
  const shown = await api["packdeck.plugins.check"]({ set });
  assert.deepEqual(shown.clashes, [{ name: "tdd", profiles: ["Daily", "Review"] }]);
  api["packdeck.profile.switch"]({ name: "Review", enabled: true });
  const before = files(home, ...agents);
  assert.throws(() => api["packdeck.plugins.apply"]({ set, digest: shown.digest }), {
    message: /differs from what was shown, so nothing changed: Review was switched on\./,
  });
  assert.deepEqual(files(home, ...agents), before);
});

// A change preview names each clash once, for the profiles and skills left on by the whole set.
const reviewOn = { op: "switch", id: "profile:Review", enabled: true };
for (const { scenario, dailyOn, reviewHasSkill, operations, expected } of [
  {
    scenario: "switch away from Daily", dailyOn: true, reviewHasSkill: true,
    operations: [reviewOn, { op: "switch", id: "profile:Daily", enabled: false }],
    expected: [],
  }, {
    scenario: "add tdd after switching on", dailyOn: true, reviewHasSkill: false,
    operations: [reviewOn, { op: "add-member", profile: "profile:Review", pack: "pack:mattb", skill: "tdd" }],
    expected: [{ name: "tdd", profiles: ["Daily", "Review"] }],
  }, {
    scenario: "turn on three holders", dailyOn: false, reviewHasSkill: true,
    operations: [{ op: "switch", id: "profile:Daily", enabled: true }, reviewOn, { op: "switch", id: "profile:Work", enabled: true }],
    expected: [{ name: "tdd", profiles: ["Daily", "Review", "Work"] }],
  },
]) {
  test(`final profile clashes: ${scenario}`, async (t) => {
    const { api } = library(t);
    make({ api, name: "Daily", pack: "matt" });
    if (reviewHasSkill) make({ api, name: "Review", pack: "mattb" });
    else api["packdeck.profile.create"]({ name: "Review" });
    make({ api, name: "Work", pack: "matt" });
    if (dailyOn) api["packdeck.profile.switch"]({ name: "Daily", enabled: true });
    const check = await api["packdeck.plugins.check"]({ set: { operations } });
    assert.equal(check.ok, true);
    assert.deepEqual(check.clashes, expected);
  });
}

test("a confirmed profile whose skill clashes with another profile's previews, unless the press turns that other one off", async (t) => {
  const { api, home, agents } = library(t);
  for (const world of [{ api, name: "Daily", pack: "matt" }, { api, name: "Other", pack: "mattb" }]) {
    make(world);
    await confirm(world);
    api["packdeck.profile.switch"]({ name: world.name, enabled: true });
  }
  assert.deepEqual(api["packdeck.profile.switchPreviewed"]({ name: "Daily", enabled: false }), { switched: false });
  assert.equal(api["packdeck.profile.switchPreviewed"]({ name: "Daily", exclusive: true }).switched, true);
  assert.deepEqual(["Daily", "Other"].map((name) => isOn({ api }, name)), [true, false]);

  // Intent: turning on a confirmed off profile whose skill clashes with one already on still previews and writes nothing.
  const before = files(home, ...agents);
  assert.deepEqual(api["packdeck.profile.switchPreviewed"]({ name: "Other", enabled: true }), { switched: false });
  assert.deepEqual(files(home, ...agents), before, "turning on a clashing confirmed profile from the tray wrote nothing");
  assert.deepEqual(["Daily", "Other"].map((name) => isOn({ api }, name)), [true, false]);

  // packdeck.plugins.check names the projected clash before Other is switched on, and none for an exclusive switch.
  const checkedOn = await api["packdeck.plugins.check"]({ set: { operations: [{ op: "switch", id: "profile:Other", enabled: true }] }, profile: "Other" }) as { ok: boolean; clashes?: Array<{ name: string; profiles: string[] }> };
  assert.equal(checkedOn.ok, true);
  assert.deepEqual(checkedOn.clashes, [{ name: "tdd", profiles: ["Daily", "Other"] }]);
  const checkedOnly = await api["packdeck.plugins.check"]({ set: { operations: [{ op: "switch", id: "profile:Daily", enabled: false }, { op: "switch", id: "profile:Other", enabled: true }] }, profile: "Other" }) as { ok: boolean; clashes?: Array<{ name: string; profiles: string[] }> };
  assert.equal(checkedOnly.ok, true);
  assert.deepEqual(checkedOnly.clashes, []);

  // Once the clashing profile is off, turning the confirmed profile on stays quiet; an unrelated confirmed profile also stays quiet while two others clash.
  api["packdeck.profile.create"]({ name: "Solo" });
  api["packdeck.profile.add"]({ name: "Solo", pack: "matt", skill: "grill-with-docs" });
  await confirm({ api, name: "Solo" });
  api["packdeck.profile.switch"]({ name: "Other", enabled: true });
  assert.equal(api["packdeck.profile.switchPreviewed"]({ name: "Solo", enabled: true }).switched, true);
  api["packdeck.profile.switch"]({ name: "Daily", enabled: false });
  api["packdeck.profile.switch"]({ name: "Other", enabled: false });
  assert.equal(api["packdeck.profile.switchPreviewed"]({ name: "Other", enabled: true }).switched, true);
  assert.equal(isOn({ api }, "Other"), true);
  // Exclusive press on Daily turns Other off, leaving no clash, so it stays quiet.
  assert.equal(api["packdeck.profile.switchPreviewed"]({ name: "Daily", exclusive: true }).switched, true);
  assert.deepEqual(["Daily", "Other", "Solo"].map((name) => isOn({ api }, name)), [true, false, false]);
});

test("a confirmed profile that uses an installed skill previews when that skill declares a hook or was edited", async (t) => {
  for (const [what, quiet, beside] of ([["nothing", true], ["edited", false], ["declares a hook, confirmed", false]] as const).flatMap(([what, quiet]) => (["none", "subagent", "command"] as const).map((beside) => [what, quiet, beside] as const))) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-previews-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const claude = path.join(root, "claude");
    const skill = path.join(claude, "skills", "watch-tests", "SKILL.md");
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, "---\nname: watch-tests\ndescription: Re-run the tests.\n---\n\nRe-run them.\n");
    const homes = { packdeck: path.join(root, "packdeck"), claude, codex: path.join(root, "codex"), gemini: path.join(root, "gemini"), grok: path.join(root, "grok"), skillRoots: [{ id: "claude", path: path.join(claude, "skills"), harnesses: ["claude"], configHarnesses: ["claude"] }] } as unknown as Parameters<typeof openEngine>[0]["homes"];
    const api = createPanelRequests(openEngine({ home: path.join(root, "packdeck"), homes, allowRoots: [root], registerWithCli: false }));
    api["packdeck.scan"]();
    api["packdeck.profile.create"]({ name: "Daily" });
    api["packdeck.profile.add"]({ name: "Daily", pack: "installed:claude", skill: "watch-tests" });
    if (what.startsWith("declares")) fs.copyFileSync(path.join(fixtures, "embedded", "skills", "watch-tests", "SKILL.md"), skill);
    if (beside === "subagent") await holdReviewer({ api, name: "Daily", root });
    else if (beside === "command") await holdCommand({ api, name: "Daily", root });
    else await confirm({ api, name: "Daily" });
    if (what === "edited") fs.appendFileSync(skill, "One more line.\n");
    assert.equal(api["packdeck.profile.switchPreviewed"]({ name: "Daily", enabled: true }).switched, quiet, beside === "none" ? what : `${what}, beside a ${beside} of the same agent`);
  }
});

// Intent: a report that the tray switched a confirmed profile without its preview after a subagent file it holds was edited.
// desktop/README.md: a profile you confirmed in its preview, and whose files have not changed since, switches from the tray
// without the window; a changed one opens its preview. README.md, Hooks and subagents: a saved profile keeps a subagent that
// is switched off by moving its file.
//
// Bounded check of one rule on the real engine: a confirmed profile switches from the tray while each installed subagent it
// holds has the confirmed text, wherever a switch has put its file, and asks for the preview while one has another text or
// none a profile can use. What it does not hold, a subagent or a skill beside them, never brings the preview up. Every folder
// Packdeck reads subagents from, as a file and, where an agent takes one, as a folder, confirmed while they are on and while
// they are off, each before and after they are switched, and before and after Packdeck's first scan.
test("a confirmed profile switches from the tray only while each installed subagent it holds has its confirmed text, wherever a switch has put its file", (t) => {
  const root = scratchFolder(t, "packdeck-previews-subagents-");
  const links = canLinkFiles(t, root);
  const homes = defaultHomes(root);
  const from = resolveHarnessHomes(homes);
  const places = [["claude", from.claude], ["codex", from.codex], ["gemini", from.gemini], ["grok", from.grok], ["pi", from.pi], ["copilot", from.copilot], ["kimi", from.kimi], ["kimi-code", from.kimiCode], ["opencode", from.opencode], ["opencode", from.opencode, "agent"], ["cursor", from.cursor], ["agents", from.agents]] as const;
  const at = (rootId: string, home: string, relative: string, name: string) => ({ name, own: path.join(home, relative), moved: path.join(homes.packdeck, "disabled", "agents", rootId, relative), id: `${rootId}:agent:${relative.replace(/\/agent\.md$/, "")}` });
  const held = [
    ...places.map(([rootId, home, folder = "agents"]) => at(rootId, home, `${folder}/${rootId}-${folder}.md`, `${rootId}-${folder}`)),
    ...([["gemini", from.gemini], ["agents", from.agents]] as const).map(([rootId, home]) => at(rootId, home, `agents/${rootId}-folder/agent.md`, `${rootId}-folder`)),
  ];
  const text = (name: string, draft: number, hook = "") => `---\nname: ${name}\ndescription: Reviews a pull request\n${hook}---\n\nName each bug you find, draft ${draft}.\n`;
  const HOOK = "hooks:\n  PostToolUse:\n    - hooks:\n        - type: command\n          command: echo done\n";
  const put = (file: string, bytes: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  };
  const other = path.join(root, "dotfiles", "other.md");
  const bystander = path.join(homes.claude, "agents", "bystander.md");
  const skill = path.join(homes.claude, "skills", "notes");
  put(other, text("other", 5));
  put(bystander, text("bystander", 0));
  put(path.join(skill, "SKILL.md"), text("notes", 0));
  for (const { name, own } of held) put(own, text(name, 0));

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.createProfile("Daily");
  engine.addManyToProfile("Daily", held.map(({ id }) => ({ packId: "", kind: "agent", memberId: id })));
  const confirm = () => engine.markProfilePreviewed("Daily", engine.profileScope("Daily"));
  const switchThem = (enabled: boolean) => engine.toggleAgentsMany(held.map(({ id }) => ({ id, enabled })));
  const press = () => {
    if (!engine.switchPreviewed({ name: "Daily", enabled: !engine.status().profiles[0].on, exclusive: false }).switched) return "asks for the preview";
    const folder = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily", "agents");
    return Object.fromEntries(fs.readdirSync(folder).map((file) => [path.basename(file, ".md"), fs.readFileSync(path.join(folder, file), "utf8")]));
  };
  const confirmed = Object.fromEntries(held.map(({ name }) => [name, text(name, 0)]));
  const now = ({ own, moved }: (typeof held)[number]) => (fs.existsSync(own) ? own : moved);
  // Each takes the file's place and returns what puts it back.
  const away = (file: string, instead?: () => void) => {
    fs.renameSync(file, `${file}.away`);
    instead?.();
    return () => { fs.rmSync(file, { force: true }); fs.renameSync(`${file}.away`, file); };
  };
  const unusable: Record<string, (file: string) => () => void> = {
    gone: (file) => away(file),
    ...(readsEverything ? {} : { "that cannot be read": denyRead }),
    ...(links ? { "that is a link": (file: string) => away(file, () => fs.symlinkSync(other, file, "file")) } : {}),
    "over the size limit": (file) => away(file, () => { put(file, text("large", 0)); fs.truncateSync(file, SOURCE_LIMITS.bytes + 1); }),
  };

  for (const [state, act] of [
    ["confirmed while on", confirm],
    ["then scanned for the first time", () => engine.scan()],
    ["then switched off", () => switchThem(false)],
    ["confirmed while off", confirm],
    ["then switched on", () => switchThem(true)],
  ] as const) {
    act();
    fs.appendFileSync(bystander, "Be brief.\n");
    if (state === "then switched on") fs.rmSync(skill, { recursive: true });
    else fs.appendFileSync(path.join(skill, "SKILL.md"), "Be brief.\n");
    assert.deepEqual(press(), confirmed, `${state}, nothing it holds changed`);
    const off = state === "then switched off" || state === "confirmed while off";
    for (const subagent of held) {
      const { name, own } = subagent;
      const file = now(subagent);
      // Grok Build turns its own subagents off by name, so theirs stays.
      assert.equal(file === own, !off || name === "grok-agents", `${name}, ${state}`);
      const write = (bytes: string) => () => { fs.writeFileSync(file, bytes); return () => fs.writeFileSync(file, text(name, 0)); };
      const changes: Record<string, () => () => void> = {
        edited: write(text(name, 1)),
        "given a hook": write(text(name, 0, HOOK)),
        ...Object.fromEntries(Object.entries(unusable).map(([what, make]) => [what, () => make(file)])),
        ...(file === own ? {} : { "written anew in its own folder": () => { put(own, text(name, 2)); return () => { fs.rmSync(own); if (path.basename(own) === "agent.md") fs.rmdirSync(path.dirname(own)); }; } }),
      };
      for (const [what, change] of Object.entries(changes)) {
        const undo = change();
        assert.equal(press(), "asks for the preview", `${name}, ${state}, its file ${what}`);
        undo();
      }
    }
    const [one, two] = held;
    fs.writeFileSync(now(one), text(two.name, 0));
    fs.writeFileSync(now(two), text(one.name, 0));
    assert.equal(press(), "asks for the preview", `${state}, two files traded their texts`);
    for (const subagent of [one, two]) fs.writeFileSync(now(subagent), text(subagent.name, 0));
    assert.deepEqual(press(), confirmed, `${state}, every file put back`);
  }

  // Confirmed in a preview that names it as left out, a subagent without a usable file brings the preview up only once,
  // also when another reason to leave it out takes the first one's place.
  const [{ name, own }] = held;
  const { [name]: left, ...others } = confirmed;
  for (const [what, make] of Object.entries(unusable)) {
    const undo = make(own);
    confirm();
    assert.deepEqual([press(), press()], [others, others], `confirmed with a file ${what}`);
    undo();
    for (const [then, change] of Object.entries(unusable)) {
      const back = change(own);
      assert.deepEqual(press(), others, `confirmed with a file ${what}, now ${then}`);
      back();
    }
    assert.equal(press(), "asks for the preview", `a file ${what} is back with ${left}`);
  }
});

// Intent: a report that the tray switched a confirmed profile without its preview after an installed slash command file
// it holds was edited, and failed before the first scan or on edits to unrelated skills.
// desktop/README.md: a profile you confirmed in its preview, and whose files have not changed since, switches from the
// tray without the window; a changed one opens its preview. README.md: a saved profile keeps a switched-off slash
// command while its moved file matches Packdeck's record.
//
// Bounded check of one rule on the real engine: a confirmed profile switches from the tray without its preview only
// while each installed slash command it holds has its confirmed text, wherever a switch has put its file (or stays
// unusable if confirmed while left out); while one has another text, becomes unusable, or returns after being confirmed
// left out, the press asks for the preview. Another command, skill or subagent beside them never brings the preview up.
// Covers every folder Packdeck reads slash commands from (five agents), both top-level and nested, confirmed while on
// and while off, before and after each switch, before and after the first scan, and together with an installed subagent.
test("a confirmed profile switches from the tray only while each installed slash command it holds has its confirmed text, wherever a switch has put its file", (t) => {
  const root = scratchFolder(t, "packdeck-previews-commands-");
  const links = canLinkFiles(t, root);
  const homes = defaultHomes(root);
  const from = resolveHarnessHomes(homes);
  const roots = [
    ["claude", from.claude, "commands"],
    ["grok", from.grok, "commands"],
    ["cursor", from.cursor, "commands"],
    ["pi", from.pi, "prompts"],
    ["opencode", from.opencode, "commands"],
  ] as const;
  const held = roots.flatMap(([rootId, dir, folder]) => [
    {
      key: `${rootId}-top.md`,
      name: `${rootId}-top`,
      own: path.join(dir, folder, `${rootId}-top.md`),
      moved: path.join(homes.packdeck, "disabled", "commands", rootId, folder, `${rootId}-top.md`),
      id: `${rootId}:command:${rootId}-top.md`,
      nested: false,
    },
    {
      key: `team/${rootId}-nested.md`,
      name: `${rootId}-nested`,
      own: path.join(dir, folder, "team", `${rootId}-nested.md`),
      moved: path.join(homes.packdeck, "disabled", "commands", rootId, folder, "team", `${rootId}-nested.md`),
      id: `${rootId}:command:team/${rootId}-nested.md`,
      nested: true,
    },
  ]);
  const text = (name: string, draft: number, summary = "Reviews a pull request", hook = "") =>
    `---\ndescription: ${summary}\n${hook}---\n\nCheck ${name}, draft ${draft}.\n`;
  const HOOK = "hooks:\n  PostToolUse:\n    - hooks:\n        - type: command\n          command: echo done\n";
  const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
  const put = (file: string, bytes: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  };
  const other = path.join(root, "dotfiles", "other.md");
  const linkedTeamDir = path.join(root, "dotfiles", "team");
  const bystanderCommand = path.join(from.claude, "commands", "bystander.md");
  const bystanderAgent = path.join(from.claude, "agents", "bystander.md");
  const skill = path.join(from.claude, "skills", "notes");
  put(other, text("other", 5));
  put(bystanderCommand, text("bystander", 0));
  put(bystanderAgent, "---\nname: bystander\ndescription: Bystander\n---\n\nStay quiet.\n");
  put(path.join(skill, "SKILL.md"), "---\nname: notes\ndescription: Notes\n---\n\nKeep notes.\n");
  for (const { name, own } of held) put(own, text(name, 0));

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.createProfile("Daily");
  engine.addManyToProfile("Daily", held.map(({ id }) => ({ packId: "", kind: "command", memberId: id })));
  const confirm = () => engine.markProfilePreviewed("Daily", engine.profileScope("Daily"));
  const switchThem = (enabled: boolean) => {
    const res = engine.toggleCommandsMany(held.map(({ id }) => ({ id, enabled })));
    assert.deepEqual(res.errors, [], `switch commands ${enabled ? "on" : "off"}`);
  };
  const readPublished = () => {
    const folder = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily", "commands");
    if (!fs.existsSync(folder)) return {};
    const out: Record<string, string> = {};
    const walk = (dir: string, prefix = "") => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
        else if (entry.isFile()) out[rel] = fs.readFileSync(path.join(dir, entry.name), "utf8");
      }
    };
    walk(folder);
    return out;
  };
  const press = () => {
    if (!engine.switchPreviewed({ name: "Daily", enabled: !engine.status().profiles[0].on, exclusive: false }).switched) return "asks for the preview";
    return readPublished();
  };
  const confirmed = Object.fromEntries(held.map(({ key, name }) => [key, text(name, 0)]));
  const now = ({ own, moved }: (typeof held)[number]) => (fs.existsSync(own) ? own : moved);
  const entitiesFile = path.join(homes.packdeck, "disabled", "entities.json");
  const editEntityDigests = (updates: Record<string, string>) => {
    const before = fs.readFileSync(entitiesFile, "utf8");
    const entries = JSON.parse(before) as Array<{ entityKind: string; id: string; sha256?: string }>;
    for (const entry of entries) {
      if (entry.entityKind === "command" && Object.hasOwn(updates, entry.id)) entry.sha256 = updates[entry.id];
    }
    fs.writeFileSync(entitiesFile, JSON.stringify(entries, null, 2) + "\n");
    return () => fs.writeFileSync(entitiesFile, before);
  };
  const away = (file: string, instead?: () => void) => {
    fs.renameSync(file, `${file}.away`);
    instead?.();
    return () => { fs.rmSync(file, { recursive: true, force: true }); fs.renameSync(`${file}.away`, file); };
  };
  const unusable = (cmd: (typeof held)[number], file: string): Record<string, () => () => void> => ({
    gone: () => away(file),
    ...(readsEverything ? {} : { "that cannot be read": () => denyRead(file) }),
    ...(!readsEverything && process.platform !== "win32" && cmd.nested ? { "in a closed folder": () => denyRead(path.dirname(file)) } : {}),
    ...(links ? { "that is a link": () => away(file, () => fs.symlinkSync(other, file, "file")) } : {}),
    ...(links && cmd.nested ? {
      "in a linked folder": () => {
        const teamDir = path.dirname(file);
        const mirror = path.join(linkedTeamDir, `${cmd.name}-${file === cmd.own ? "on" : "off"}`);
        put(path.join(mirror, path.basename(file)), text(cmd.name, 0));
        fs.renameSync(teamDir, `${teamDir}.away`);
        fs.symlinkSync(mirror, teamDir, "dir");
        return () => { fs.rmSync(teamDir, { force: true }); fs.renameSync(`${teamDir}.away`, teamDir); };
      },
    } : {}),
    "replaced by a folder": () => away(file, () => fs.mkdirSync(file)),
    "over the size limit": () => away(file, () => { put(file, text("large", 0)); fs.truncateSync(file, SOURCE_LIMITS.bytes + 1); }),
  });

  for (const [state, act] of [
    ["confirmed while on", confirm],
    ["then scanned for the first time", () => engine.scan()],
    ["then switched off", () => switchThem(false)],
    ["confirmed while off", confirm],
    ["then switched on", () => switchThem(true)],
  ] as const) {
    act();
    fs.appendFileSync(bystanderCommand, "Be brief.\n");
    fs.appendFileSync(bystanderAgent, "Be brief.\n");
    if (state === "then switched on") fs.rmSync(skill, { recursive: true });
    else fs.appendFileSync(path.join(skill, "SKILL.md"), "Be brief.\n");
    assert.deepEqual(press(), confirmed, `${state}, nothing it holds changed`);

    const off = state === "then switched off" || state === "confirmed while off";
    for (const cmd of held) {
      const file = now(cmd);
      assert.equal(file === cmd.own, !off, `${cmd.key}, ${state}`);
      const write = (bytes: string) => () => { fs.writeFileSync(file, bytes); return () => fs.writeFileSync(file, text(cmd.name, 0)); };
      const changes: Record<string, () => () => void> = {
        "body edited": write(text(cmd.name, 1)),
        "front matter edited": write(text(cmd.name, 0, "Reviews a pull request carefully")),
        "given a hook": write(text(cmd.name, 0, "Reviews a pull request", HOOK)),
        ...unusable(cmd, file),
        ...(off ? {
          "edited with record digest updated": () => {
            const edited = text(cmd.name, 2);
            fs.writeFileSync(file, edited);
            const undoRecord = editEntityDigests({ [cmd.id]: sha(edited) });
            return () => { undoRecord(); fs.writeFileSync(file, text(cmd.name, 0)); };
          },
          "record digest cleared": () => editEntityDigests({ [cmd.id]: "" }),
          "written anew in its own folder": () => {
            put(cmd.own, text(cmd.name, 3));
            return () => { fs.rmSync(cmd.own); if (cmd.nested) fs.rmdirSync(path.dirname(cmd.own)); };
          },
          "old place taken by a folder": () => {
            fs.mkdirSync(cmd.own, { recursive: true });
            return () => { fs.rmdirSync(cmd.own); if (cmd.nested) fs.rmdirSync(path.dirname(cmd.own)); };
          },
        } : {}),
      };
      for (const [what, change] of Object.entries(changes)) {
        const undo = change();
        assert.equal(press(), "asks for the preview", `${cmd.key}, ${state}, its file ${what}`);
        undo();
      }
    }

    const [one, two] = held;
    fs.writeFileSync(now(one), text(two.name, 0));
    fs.writeFileSync(now(two), text(one.name, 0));
    assert.equal(press(), "asks for the preview", `${state}, two commands traded their texts`);
    if (off) {
      const undoSwapped = editEntityDigests({ [one.id]: sha(text(two.name, 0)), [two.id]: sha(text(one.name, 0)) });
      assert.equal(press(), "asks for the preview", `${state}, two commands traded texts and record digests`);
      undoSwapped();
    }
    fs.writeFileSync(now(one), text(one.name, 0));
    fs.writeFileSync(now(two), text(two.name, 0));
    assert.deepEqual(press(), confirmed, `${state}, every command put back`);
  }

  // Confirmed after adding a hook in front matter: asks once, then stays quiet because a profile publishes it without hooks.
  const [first, nested] = held;
  fs.writeFileSync(first.own, text(first.name, 0, "Reviews a pull request", HOOK));
  assert.equal(press(), "asks for the preview", "hook added to command front matter");
  confirm();
  const afterHook = press();
  assert.notEqual(afterHook, "asks for the preview", "confirmed with hook stays quiet");
  assert.equal((afterHook as Record<string, string>)[first.key], text(first.name, 0));
  fs.writeFileSync(first.own, text(first.name, 0));
  assert.equal(press(), "asks for the preview", "hook removed from command front matter");
  confirm();

  // Confirmed in a preview that names it as left out, a command without a usable file brings the preview up only once,
  // also when another reason to leave it out takes the first one's place.
  const { [nested.key]: left, ...others } = confirmed;
  const nestedUnusable = unusable(nested, nested.own);
  for (const [what, make] of Object.entries(nestedUnusable)) {
    const undo = make();
    confirm();
    assert.deepEqual([press(), press()], [others, others], `confirmed with a file ${what}`);
    undo();
    for (const [then, change] of Object.entries(nestedUnusable)) {
      const back = change();
      assert.deepEqual(press(), others, `confirmed with a file ${what}, now ${then}`);
      back();
    }
    assert.equal(press(), "asks for the preview", `a file ${what} is back with ${left}`);
  }

  // Confirmed while switched off with an edited moved file (left out because its digest no longer matches the record):
  // stays quiet across other left-out states, and asks again once the moved copy matches the record or the record matches it.
  engine.toggleCommand(nested.id, false);
  fs.writeFileSync(nested.moved, text(nested.name, 4));
  confirm();
  assert.deepEqual([press(), press()], [others, others], "confirmed while switched off with edited moved file");
  fs.writeFileSync(nested.moved, text(nested.name, 5));
  assert.deepEqual(press(), others, "switched off edited moved file changed to another unrecorded text stays left out");
  const undoCleared = editEntityDigests({ [nested.id]: "" });
  assert.deepEqual(press(), others, "switched off cleared record digest stays left out");
  undoCleared();
  const undoRecordMatch = editEntityDigests({ [nested.id]: sha(text(nested.name, 5)) });
  assert.equal(press(), "asks for the preview", "switched off edited moved file now matches updated record");
  undoRecordMatch();
  fs.writeFileSync(nested.moved, text(nested.name, 0));
  assert.equal(press(), "asks for the preview", "switched off moved file restored to recorded text");
  engine.toggleCommand(nested.id, true);

  // Holding both an installed subagent and installed commands in one profile tracks both independently.
  const subagent = path.join(from.claude, "agents", "helper.md");
  put(subagent, "---\nname: helper\ndescription: Helps\n---\n\nHelp draft 0.\n");
  engine.addToProfile("Daily", "installed:claude", undefined, undefined, { kind: "agent", memberId: "claude:agent:agents/helper.md" });
  confirm();
  assert.deepEqual(press(), confirmed, "combined subagent + command profile switches quietly");
  fs.writeFileSync(subagent, "---\nname: helper\ndescription: Helps\n---\n\nHelp draft 1.\n");
  assert.equal(press(), "asks for the preview", "combined profile previews when subagent edited");
  fs.writeFileSync(subagent, "---\nname: helper\ndescription: Helps\n---\n\nHelp draft 0.\n");
  assert.deepEqual(press(), confirmed, "combined profile switches quietly when subagent restored");
  fs.writeFileSync(first.own, text(first.name, 2));
  assert.equal(press(), "asks for the preview", "combined profile previews when command edited");
});
