// Intent: a profile that holds an added Agent's whole skill folder and a pack with a skill of the same name stops no other
// profile's switch, and Packdeck names both skills and the profile. That includes a pack added after the whole library was
// lost and before the next scan.
// docs/plugin-parts.md says which one stays: "the first keeps it and the notices name the one left out."
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { switchNotice } from "../desktop/src/tray.ts";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes } from "../src/paths.ts";
import { loadPacks } from "../src/store.ts";
import { scratchFolder } from "./scratch-folder.ts";

const AGENTS = ["claude", "codex", "antigravity", "grok"] as const;
type Agent = (typeof AGENTS)[number];
const DEEPSEEK = "installed:agent-deepseek-0";
const text = (name: string, words: string) => `---\nname: ${name}\ndescription: The team's ${name} steps\n---\n\nRead the project's instructions first. ${words}\n`;

function setup(t: TestContext, agents: readonly Agent[] = AGENTS) {
  const root = scratchFolder(t, "packdeck-same-name-");
  const homes = defaultHomes(root);
  const homeOf = { claude: homes.claude, codex: homes.codex, antigravity: homes.gemini, grok: homes.grok };
  for (const folder of [homes.packdeck, ...agents.map((agent) => homeOf[agent])]) fs.mkdirSync(folder, { recursive: true });
  const open = () => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const engine = open();
  const folders = {
    deepseek: path.join(root, ".deepseek", "skills"),
    claude: homes.skillRoots.find((item) => item.id === "claude")!.path,
    codex: homes.skillRoots.find((item) => item.id === "codex")!.path,
    handbook: path.join(root, "handbook", "skills"),
    team: path.join(root, "team", "skills"),
    style: path.join(root, "style", "skills"),
  };
  const skill = (folder: string, name: string, words = "Then the usual steps.") => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "SKILL.md"), text(name, words));
  };
  // Every folder holds a skill nobody else has, so its pack is there before release-notes is.
  for (const [name, folder] of Object.entries(folders)) skill(path.join(folder, `${name}-only`), `${name}-only`);
  engine.plugins.apply({ operations: [{ op: "add", id: "agent:deepseek", manifest: { id: "deepseek", name: "DeepSeek Harness", reload: "open a fresh session", skills: [{ path: "~/.deepseek/skills", switch: "quarantine" }] } }] });
  engine.add(path.join(root, "team"));
  engine.scan();
  engine.createProfile("Other");
  engine.addToProfile("Other", "team");
  const hold = (packs: readonly string[]) => {
    engine.createProfile("Daily");
    for (const pack of packs) engine.addToProfile("Daily", pack);
  };
  // The words of each skill of a name that Daily's plugin gives an agent. The folders are listed because a disk that
  // ignores letter case opens Release-Notes as release-notes.
  const given = (agent: Agent, name = "release-notes") => ["skills", `${agent}-skills`].flatMap((kind) => {
    const folder = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily", kind);
    return fs.existsSync(folder) && fs.readdirSync(folder).includes(name) ? [/first\. (.*)/.exec(fs.readFileSync(path.join(folder, name, "SKILL.md"), "utf8"))![1]] : [];
  });
  return { root, homes, open, engine, folders, skill, hold, given };
}

// Each line that says a skill was left out for its name: the one left out, for which agents, and the one that has the name.
const leftOut = (lines: string[]) => lines.flatMap((line) => {
  const found = /^Daily: left out the skill release-notes from (.+?)(?: for ([^;]+))?; the skill release-notes from (.+) already has that name\. /.exec(line);
  return found ? [{ out: found[1], agents: found[2] ?? "every agent", kept: found[3] }] : [];
});

// The rule: whatever skills of one name a saved profile comes to hold, every switch, All off and Restore goes through, the
// profile's plugin gives each agent at most one of them, the first the profile holds that the agent does not load itself,
// and each one left out for that is named with the one that has its name and the profile.
// Bounded check on the real engine: every order of one to three of an added Agent's folder, Claude Code's, Codex's and a
// pack, the added folder with one release-notes or two; each with different texts, and one or two of them also with the
// last text the same as the first; with the profile off, and on while the second skill appears.
test("whatever skills of one name a profile comes to hold, every switch goes through, each agent gets the first and the others are named", (t) => {
  const { engine, folders, skill, hold, given } = setup(t);
  skill(path.join(folders.handbook, "release-notes"), "release-notes", "From handbook.");
  engine.add(path.dirname(folders.handbook));
  // What each agent loads from its own folders; Grok Build's terminal reads Claude Code's too.
  const own: Record<Agent, string[]> = { claude: ["claude"], codex: ["codex"], antigravity: [], grok: ["claude"] };
  const sources = {
    deepseek: [{ folder: path.join(folders.deepseek, "release-notes"), pack: DEEPSEEK }],
    deepseekTwice: ["release-notes", "release-notes-2"].map((name) => ({ folder: path.join(folders.deepseek, name), pack: DEEPSEEK })),
    claude: [{ folder: path.join(folders.claude, "release-notes"), pack: "installed:claude" }],
    codex: [{ folder: path.join(folders.codex, "release-notes"), pack: "installed:codex" }],
    handbook: [{ folder: null, pack: "handbook" }],
  };
  type Source = keyof typeof sources;
  const orders = (left: number, taken: Source[]): Source[][] => [
    ...(taken.length > 0 ? [taken] : []),
    ...(left > 0 ? (Object.keys(sources) as Source[]).filter((name) => !taken.some((one) => sources[one][0].pack === sources[name][0].pack)).flatMap((name) => orders(left - 1, [...taken, name])) : []),
  ];

  let cases = 0;
  let clashes = 0;
  for (const order of orders(3, [])) for (const alike of [false, true]) for (const on of [false, true]) {
    const held = order.flatMap((name) => sources[name].map((source) => ({ ...source, name })));
    if (alike && (held.length < 2 || order.length > 2)) continue;
    const label = `Daily ${on ? "on" : "off"}, holds ${order.join(", ")}${alike ? ", the last like the first" : ""}`;
    // The pack is in the library already, so the skills that are to read like it take its words.
    const words = held.map((source, index) => (source.folder ? `Text ${index}.` : "From handbook."));
    if (alike) held.at(-1)!.folder ? (words[words.length - 1] = words[0]) : (words[0] = words.at(-1)!);
    hold(held.map((source) => source.pack).filter((pack, index, all) => all.indexOf(pack) === index));
    if (on) engine.on("Daily");
    held.forEach((source, index) => { if (source.folder) skill(source.folder, "release-notes", words[index]); });
    engine.scan();

    const place = (index: number) => (held[index].folder ? `${held[index].pack} (${held[index].folder})` : held[index].pack);
    const first = {} as Record<Agent, number | undefined>;
    const lost = new Map<string, Agent[]>();
    for (const agent of AGENTS) {
      const loads = held.flatMap((source, index) => (own[agent].includes(source.name) ? [words[index]] : []));
      for (const index of held.keys()) {
        if (loads.includes(words[index])) continue;
        const holder = (first[agent] ??= index);
        if (holder !== index) lost.set(`${index} ${holder}`, [...(lost.get(`${index} ${holder}`) ?? []), agent]);
      }
    }
    const expected = [...lost].map(([pair, agents]) => {
      const [out, kept] = pair.split(" ").map(Number);
      return { out: place(out), agents: agents.length === 4 ? "every agent" : agents.map((agent) => agentName(agent)).join(", ").replace(/, ([^,]+)$/, " and $1"), kept: place(kept) };
    });
    const sorted = (list: typeof expected) => list.map((item) => JSON.stringify(item)).sort();
    const steps: [string, () => string[]][] = [
      ["switch Other on", () => engine.on("Other").effects],
      ["restore", () => engine.restore()],
      ...(on ? [] : [["switch Daily on", () => engine.on("Daily").effects] as [string, () => string[]]]),
      ["all profiles off", () => engine.allProfilesOff().effects],
    ];
    for (const [what, run] of steps) {
      let said: string[];
      try {
        said = run();
      } catch (error) {
        throw new Error(`${what}, ${label}: ${(error as Error).message}`);
      }
      for (const agent of AGENTS) assert.deepEqual(given(agent), first[agent] === undefined ? [] : [words[first[agent]!]], `${agent}, ${what}, ${label}`);
      assert.deepEqual(sorted(leftOut(said)), sorted(expected), `${what}, ${label}:\n${said.join("\n")}`);
    }
    engine.deleteProfile("Daily");
    for (const source of held) if (source.folder) fs.rmSync(source.folder, { recursive: true });
    engine.scan();
    cases += 1;
    if (expected.length > 0) clashes += 1;
  }
  t.diagnostic(`${cases} cases, ${clashes} with a skill left out`);
});

test("a pack that comes back with a taken name after the whole library was lost stops no switch, and both skills are named once a scan finds the other", (t) => {
  const { homes, open, engine: before, folders, skill, hold, given } = setup(t);
  before.add(path.dirname(folders.handbook));
  hold([DEEPSEEK, "handbook"]);
  fs.rmSync(path.join(homes.packdeck, "library"), { recursive: true });
  const engine = open();
  const own = path.join(folders.deepseek, "release-notes");
  skill(own, "release-notes", "From the person.");
  skill(path.join(folders.handbook, "release-notes"), "release-notes", "From handbook.");
  engine.add(path.dirname(folders.team));
  engine.add(path.dirname(folders.handbook));

  // Nothing has been scanned since, so handbook's is the only one Packdeck knows of.
  assert.deepEqual(leftOut(engine.on("Other").effects), []);
  for (const agent of AGENTS) assert.deepEqual(given(agent), ["From handbook."], agent);
  engine.off("Other");

  engine.scan();
  const skillOff = () => engine.toggleInstalledSkill({ packId: "installed:claude", relativePath: "claude-only", enabled: false });
  for (const run of [() => engine.on("Other"), () => engine.off("Other"), skillOff, () => engine.on("Daily")]) {
    assert.deepEqual(leftOut(run().effects), [{ out: "handbook", agents: "every agent", kept: `${DEEPSEEK} (${own})` }]);
    for (const agent of AGENTS) assert.deepEqual(given(agent), ["From the person."], agent);
  }
});

test("a skill that two folders lead to is one skill, so no switch names it as left out", (t) => {
  const { engine, folders, skill, hold, given } = setup(t);
  hold(["installed:claude", "installed:codex"]);
  const own = path.join(folders.claude, "release-notes");
  skill(own, "release-notes", "From the person.");
  fs.symlinkSync(own, path.join(folders.codex, "release-notes"), "junction");
  engine.scan();
  for (const run of [() => engine.on("Other").effects, () => engine.restore(), () => engine.on("Daily").effects]) {
    assert.deepEqual(leftOut(run()), []);
    // The other two load it from their own folders.
    assert.deepEqual(AGENTS.map((agent) => given(agent)), [[], [], ["From the person."], []]);
  }
});

// Intent: a profile that holds two skills of one name turns on with the first from every entry point, so none refuses what
// another allows, and an info message names the skill left out (README.md, Profiles).
test("a profile that holds two skills of one name turns on with the first every way there is, and each says which was left out", async (t) => {
  const { engine, folders, skill, hold, given } = setup(t);
  skill(path.join(folders.handbook, "release-notes"), "release-notes", "From handbook.");
  engine.add(path.dirname(folders.handbook));
  hold([DEEPSEEK, "handbook"]);
  const own = path.join(folders.deepseek, "release-notes");
  skill(own, "release-notes", "From the person.");
  engine.scan();
  const api = createPanelRequests(engine);
  const set = { operations: [{ op: "switch", id: "profile:Daily", enabled: true }] };
  const ways: Record<string, () => Promise<string[]>> = {
    "packdeck on": async () => engine.on("Daily").effects,
    "packdeck use": async () => engine.useProfile("Daily").report.effects,
    "the window's preview, and a change set": async () => {
      const checked = await api["packdeck.plugins.check"]({ set, profile: "Daily" }) as { ok: boolean; refusals: unknown[]; digest: string; scope: string };
      assert.deepEqual([checked.ok, checked.refusals], [true, []]);
      const applied = await api["packdeck.plugins.apply"]({ set, digest: checked.digest }) as { effects: string[] };
      api["packdeck.profile.previewed"]({ name: "Daily", scope: checked.scope });
      return applied.effects;
    },
    "the tray, once that preview was confirmed": async () => {
      const answer = api["packdeck.profile.switchPreviewed"]({ name: "Daily", enabled: true });
      assert.ok(answer.switched);
      const { title, body } = switchNotice({ kind: "toggle", name: "Daily", enabled: true }, answer.report);
      assert.equal(title, "Daily is on");
      return body.split("\n");
    },
  };
  for (const [way, turnOn] of Object.entries(ways)) {
    assert.deepEqual(leftOut(await turnOn()), [{ out: "handbook", agents: "every agent", kept: `${DEEPSEEK} (${own})` }], way);
    assert.equal(engine.status().profiles.find((profile) => profile.name === "Daily")!.on, true, way);
    for (const agent of AGENTS) assert.deepEqual(given(agent), ["From the person."], `${way}, ${agent}`);
    engine.off("Daily");
  }
});

test("a refusal to give a profile a second skill of one name says where both are from", (t) => {
  const { root, homes, engine, folders, skill, hold } = setup(t);
  const own = path.join(folders.deepseek, "release-notes");
  skill(path.join(folders.handbook, "release-notes"), "release-notes", "From handbook.");
  engine.add(path.dirname(folders.handbook));
  hold([DEEPSEEK]);
  skill(own, "release-notes", "From the person.");
  engine.scan();
  assert.throws(() => engine.addToProfile("Daily", "handbook"), { message: `Daily already holds a skill named release-notes, from ${DEEPSEEK} (${own}); the other is from handbook` });

  // A switch gives an agent one of two names that differ in letter case alone, so nothing may bring a profile the second.
  engine.createProfile("Weekly");
  engine.addToProfile("Weekly", "handbook");
  const capitals = path.join(root, "capitals", "skills");
  skill(path.join(capitals, "notes"), "Release-Notes", "From capitals.");
  engine.add(path.dirname(capitals));
  assert.throws(() => engine.addToProfile("Weekly", "capitals"), { message: "Weekly already holds release-notes, which differs from Release-Notes only in letter case, from handbook; the other is from capitals" });
  engine.createProfile("Monthly");
  engine.addToProfile("Monthly", "capitals");
  engine.add(path.dirname(folders.style));
  engine.addToProfile("Monthly", "style");
  fs.rmSync(path.join(homes.packdeck, "library", "style"), { recursive: true });
  skill(path.join(folders.style, "release-notes"), "release-notes", "From style.");
  assert.throws(() => engine.add(path.dirname(folders.style)), { message: "Monthly already holds Release-Notes, which differs from release-notes only in letter case, from capitals; the other is from style" });

  // Renaming a skill in a whole folder by letter case alone leaves no gone name behind, and a deleted one's name stays
  // taken under every letter case until freed.
  skill(own, "Release-Notes", "From the person.");
  engine.scan();
  assert.deepEqual(engine.status().goneNames, []);
  engine.addToProfile("Daily", "team");
  fs.rmSync(own, { recursive: true });
  engine.scan();
  assert.deepEqual(engine.status().goneNames.map((item) => item.name), ["Release-Notes"]);
  assert.throws(() => engine.addToProfile("Daily", "handbook"), {
    message: `Daily already holds Release-Notes, which differs from release-notes only in letter case, from ${DEEPSEEK}; the other is from handbook. Release-Notes is gone from ${folders.deepseek}, which Daily holds whole; remove Release-Notes from Daily to free the name`,
  });
  engine.removeFromProfile("Daily", DEEPSEEK, "release-notes");
  assert.deepEqual(engine.status().goneNames, []);
  engine.addToProfile("Daily", "handbook");
});

test("Loadout, the crew badge and the duplicate check treat a skill left out for its name as not loaded", (t) => {
  const { homes, engine, folders, skill, hold, given } = setup(t);
  // Without a name of its own a skill has its folder's, so style can bring handbook's very text under another name.
  const unnamed = "---\ndescription: The team's release-notes steps\n---\n\nRead the project's instructions first. From handbook.\n";
  for (const place of [path.join(folders.handbook, "release-notes"), path.join(folders.style, "ship-notes")]) {
    fs.mkdirSync(place);
    fs.writeFileSync(path.join(place, "SKILL.md"), unnamed);
  }
  engine.add(path.dirname(folders.handbook));
  engine.add(path.dirname(folders.style));
  hold([DEEPSEEK, "handbook", "style"]);
  skill(path.join(folders.deepseek, "release-notes"), "release-notes", "From the person.");
  engine.scan();
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-daily");
  fs.mkdirSync(path.join(homes.claude, "plugins"));
  fs.writeFileSync(path.join(homes.claude, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "pd-daily@packdeck": [{ scope: "user", installPath: plugin }] } }));
  engine.plugins.apply({ operations: [{ op: "switch", id: "agent:infinitary-crew", enabled: true }] });
  engine.on("Daily");

  for (const agent of AGENTS) {
    assert.deepEqual([given(agent), given(agent, "ship-notes")], [["From the person."], ["From handbook."]], agent);
    const listed = engine.loadout().agents.find((one) => one.harness === agent)!.entries.filter((entry) => entry.kind === "skill" && entry.name === "release-notes");
    const expected = agent === "antigravity" ? [] : [[DEEPSEEK, "active"], ["handbook", "shadowed"]];
    assert.deepEqual(listed.map((entry) => [entry.packId, entry.resolution]), expected, agent);
  }
  const badges = Object.entries(engine.crewPanel([], loadPacks(homes.packdeck)).badges).filter(([key]) => /^(handbook|style):/.test(key));
  assert.deepEqual(Object.fromEntries(badges.map(([key, badge]) => [path.posix.basename(key), badge.text])), {
    "release-notes": `Infinitary crew: reads the copy in ${path.join(plugin, "skills")}`,
    ...Object.fromEntries(["handbook-only", "ship-notes", "style-only"].map((name) => [name, "Infinitary crew: reads it through Daily"])),
  });
});

test("a skill only agents this computer lacks would miss is not named, and one that differs in letter case alone counts as the same name", (t) => {
  const { homes, engine, folders, skill, hold, given } = setup(t, ["claude", "codex"]);
  hold(["installed:claude", "installed:codex"]);
  skill(path.join(folders.claude, "release-notes"), "release-notes", "From Claude Code.");
  const other = path.join(folders.codex, "release-notes");
  skill(other, "Release-Notes", "From Codex.");
  engine.scan();
  // Claude Code and Codex each load their own and get the other's from Daily; only Antigravity and Grok Build's terminal would miss one.
  for (const said of [engine.on("Other").effects, engine.restore(), engine.on("Daily").effects]) assert.deepEqual(said.filter((line) => line.startsWith("Daily: left out")), []);
  assert.deepEqual([given("claude", "Release-Notes"), given("codex")], [["From Codex."], ["From Claude Code."]]);

  fs.mkdirSync(homes.gemini, { recursive: true });
  const named = `Daily: left out the skill Release-Notes from installed:codex (${other}) for Antigravity; the skill release-notes from installed:claude (${path.join(folders.claude, "release-notes")}) already has that name. To load both, rename one of them`;
  for (const said of [engine.off("Other").effects, engine.restore()]) assert.deepEqual(said.filter((line) => line.startsWith("Daily: left out")), [named]);
  assert.deepEqual([given("antigravity"), given("antigravity", "Release-Notes")], [["From Claude Code."], []]);
  assert.deepEqual(engine.previewCurrentStateProfile().omitted.filter((item) => item.kind === "skill"), [
    { reason: "duplicate-skill-name", kind: "skill", name: "Release-Notes", detail: "Skipped installed copy in installed:codex; release-notes from installed:claude already uses link name release-notes." },
  ]);
});
