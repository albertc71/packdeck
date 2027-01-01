import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, packDir } from "../src/paths.ts";
import { PARTS_RECORD } from "../src/plugin-parts.ts";
import { loadSettings, saveSettings } from "../src/store.ts";
import { agents, readJson, writeJson } from "./agent-commands.ts";
import { closed, passesThrough } from "./agent-folders.ts";
import { denyRead, readsEverything } from "./deny-read.ts";
import { canLinkFiles } from "./link-swap.ts";
import { closePanel, openItem, setup, skillRow, waitForDom } from "./panel-setup.ts";
import { scratchFolder } from "./scratch-folder.ts";

// The README promises that Deduplicate leaves a person's own files in place. Each offer is checked against the warning
// left after a real regeneration.
test("bounded check: a subagent's panel offers Deduplicate only for a warning that regeneration changes", async (t) => {
  const { dir, doc, nav, requests, refresh, until } = await setup(t, undefined, (scratch) => {
    fs.renameSync(path.join(scratch, "grok"), path.join(scratch, "grok-elsewhere"));
    fs.symlinkSync(path.join(scratch, "grok-elsewhere"), path.join(scratch, "grok"), "junction");
    return {};
  });
  const home = path.join(dir, "packdeck");
  const config = path.join(dir, "grok/config.toml");
  const put = (root: string, name: string, body: string) => {
    const file = path.join(dir, root, "agents", `${name}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return `${root.replace(".", "")}:agent:agents/${name}.md`;
  };
  const named = "---\nname: review\n---\n";
  const cases = {
    "two Claude Code files with one name": [put("claude", "review", named), put("claude", "second", named)],
    "a Claude Code file behind Grok Build's": [put("claude", "plan", "Plan in Claude Code")],
    "Claude Code twins with a Cursor copy the warning does not name": [put("claude", "alpha", "Write notes"), put("claude", "beta", "Write notes")],
    "the Cursor copy of those twins": [put(".cursor", "gamma", "Write notes")],
    "a Cursor file behind Grok Build's": [put(".cursor", "check", "Check in Cursor")],
    "a Grok Build and a Cursor file with the same words": [put("grok", "left", "Compare notes"), put(".cursor", "right", "Compare notes")],
    "a personal copy beside one a former profile left in Antigravity": ["gemini:agent:agents/release"],
  };
  put("gemini", "release/agent", named);
  put("gemini/plugins/pd-former", "release/agent", named);
  fs.writeFileSync(path.join(dir, "gemini/plugins/pd-former/plugin.json"), JSON.stringify({ name: "pd-former", agents: ["./agents/release/agent.md"] }));
  fs.writeFileSync(path.join(dir, "gemini/plugins/pd-former", PARTS_RECORD), '{"parts":[]}');
  put("grok", "plan", "Plan in Grok Build");
  put("grok", "check", "Check in Grok Build");
  if (canLinkFiles(t, dir)) {
    const target = put("claude", "linked", "Read only");
    for (const root of ["claude", ".cursor"]) fs.symlinkSync(path.join(dir, "claude/agents/linked.md"), path.join(dir, root, "agents/alias.md"));
    Object.assign(cases, { "links to one file": [target, "claude:agent:agents/alias.md", "cursor:agent:agents/alias.md"] });
  }
  const fixable = new Set([cases["the Cursor copy of those twins"], cases["a Cursor file behind Grok Build's"], cases["a Grok Build and a Cursor file with the same words"]].flat());
  const warnings = () => new Map(requests["packdeck.snapshot"]().subagents.map(({ id, duplicateStatus: { status, detail } }) => [id, status === "unique" ? "" : `${status}: ${detail}`]));
  const inspect = async (id: string, detail: string) => {
    const panel = await openItem(doc, doc.querySelector(`[data-focus-key="agent-inspect:${id}"]`));
    await waitForDom(doc, `the warning for ${id}`, () => panel.querySelector('[data-testid="duplicate-status"]')?.textContent?.includes(detail));
    const offered = [...panel.querySelectorAll("button")].some((item) => item.textContent?.trim() === "Deduplicate");
    await closePanel(doc);
    return offered;
  };
  nav("skills");
  const stages: Array<[string, () => void]> = [
    ["compatibility stays on", () => {}],
    ["a dotted key Packdeck leaves alone", () => {
      saveSettings(home, { ...loadSettings(home), grokDedupeMode: "disable-compat" });
      fs.writeFileSync(config, "compat.cursor.agents = true\n");
    }],
    ["not yet written", () => fs.writeFileSync(config, "[compat.cursor]\nagents = true\n")],
    ["edited by hand since", () => fs.writeFileSync(config, fs.readFileSync(config, "utf8").replace(/(\[compat\.cursor\][^[]*agents = )false/, "$1true"))],
    ["deleted since, in a Grok home reached through a link", () => fs.rmSync(config)],
  ];
  for (const [stage, arrange] of stages) {
    arrange();
    await refresh();
    await until("the refreshed subagents", () => doc.querySelector('#app[aria-busy="false"] [data-focus-key="hub-tab:agents"]'));
    doc.querySelector<HTMLButtonElement>('[data-focus-key="hub-tab:agents"]')!.click();
    const before = warnings();
    const offers = new Map<string, boolean>();
    for (const id of Object.values(cases).flat()) {
      assert.ok(before.get(id), `${stage}: ${id} has a warning`);
      offers.set(id, await inspect(id, before.get(id)!.replace(/^[^:]+: /, "")));
    }
    requests["packdeck.dedupe"]({ fix: true });
    const after = warnings();
    for (const [where, ids] of Object.entries(cases)) {
      for (const id of ids) {
        const changed = before.get(id) !== after.get(id);
        assert.equal(changed, stage === "not yet written" && fixable.has(id), `${stage}: regeneration and the warning on ${where}, ${id}`);
        assert.equal(offers.get(id), changed, `${stage}: ${where}, ${id}`);
      }
    }
  }
});

// One refusal stops the whole fix, so what Home and every panel offer is checked against the real fix in the same state.
function refusalBox(t: TestContext, profilesOff = false) {
  const root = scratchFolder(t, "pd-fix-refused-");
  const homes = defaultHomes(root);
  for (const folder of [homes.claude, homes.grok, homes.cursor!, homes.codex, homes.gemini]) fs.mkdirSync(path.join(folder, "agents"), { recursive: true });
  const open = (registerWithCli = false) => openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli, runner: agents(homes, {}, []) });
  const engine = open();
  const hooks = { Stop: [{ hooks: [{ type: "command", command: "echo audit" }] }] };
  const pack = path.join(root, "guard");
  writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "guard", version: "1.0.0" });
  writeJson(path.join(pack, "hooks/hooks.json"), { hooks });
  const { id } = engine.add(pack);
  for (const hook of engine.hooks({ sourceKind: "library" })) engine.allowPart(hook.id, hook.approvalHash!);
  for (const profile of ["Other", "Work"]) engine.createProfile(profile);
  engine.addToProfile("Work", id);
  engine.on("Work");
  const settings = path.join(homes.claude, "settings.json");
  writeJson(settings, { ...readJson(settings), hooks });
  fs.writeFileSync(path.join(homes.grok, "agents/left.md"), "Compare notes");
  fs.writeFileSync(path.join(homes.cursor!, "agents/right.md"), "Compare notes");
  for (const folder of [homes.grok, homes.claude]) {
    fs.mkdirSync(path.join(folder, "skills/notes"), { recursive: true });
    fs.writeFileSync(path.join(folder, "skills/notes/SKILL.md"), "---\nname: notes\ndescription: Compares notes.\n---\n");
  }
  if (profilesOff) {
    engine.on("Other");
    // Packdeck keeps its record of a plugin it could not take away, so the fix does not look for it in the closed folder.
    closed([path.join(homes.grok, "plugins")], () => engine.allProfilesOff());
  }
  saveSettings(homes.packdeck, { ...loadSettings(homes.packdeck), grokDedupeMode: "disable-compat" });
  return { root, homes, open, settings, id, pack: packDir(homes.packdeck, id), generated: path.join(homes.packdeck, "generated/marketplace") };
}
type RefusalBox = ReturnType<typeof refusalBox>;

test("bounded check: neither Home nor any panel offers Deduplicate where a check or agent settings edit would stop the fix", (t) => {
  const moveBehindLink = (place: string, root: string, kind: "junction" | "file") => {
    const moved = path.join(root, "moved");
    if (fs.existsSync(place)) fs.renameSync(place, moved);
    else fs.mkdirSync(moved);
    fs.symlinkSync(moved, place, kind);
  };
  const damaged = (file: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ nope");
  };
  type State = { name: string; refusal?: RegExp; commands?: true; arrange?: (box: RefusalBox) => void; shut?: (box: RefusalBox) => string; deny?: typeof denyRead; withoutGrok?: true; profilesOff?: true };
  const states: State[] = [
    { name: "nothing in the way" },
    { name: "Packdeck's own folder behind a link", arrange: ({ root, homes }) => moveBehindLink(homes.packdeck, root, "junction") },
    { name: "a Codex copy Packdeck cannot verify, with agent commands off", arrange: unverifiedCopy },
    { name: "a Codex copy Packdeck cannot verify, with agent commands on", commands: true, arrange: unverifiedCopy, refusal: /cannot verify it installed/ },
    ...[".", ".claude-plugin", ".agents", "plugins", "plugins/pd-other", "plugins/pd-work.next"].map((place): State => ({
      name: `a link at ${place} in the generated marketplace`, arrange: ({ root, generated }) => moveBehindLink(path.join(generated, place), root, "junction"), refusal: /reached through a link/,
    })),
    { name: "damaged Claude Code settings", arrange: ({ settings }) => damaged(settings), refusal: /settings\.json was not written/ },
    { name: "damaged Antigravity settings", arrange: ({ homes }) => damaged(path.join(homes.gemini, "config.json")), refusal: /config\.json was not written/ },
    { name: "a damaged Claude Code plugin list", arrange: ({ homes }) => damaged(path.join(homes.claude, "plugins/installed_plugins.json")), refusal: /installed_plugins\.json could not be read/ },
    { name: "a damaged settings file the fix never reads", arrange: ({ homes }) => damaged(path.join(homes.claude, "settings.local.json")) },
    ...["profiles.json", "state.json"].map((file): State => ({
      name: `a ${file} of the wrong kind`, arrange: ({ homes }) => writeJson(path.join(homes.packdeck, file), "text"), refusal: new RegExp(file.replace(".", "\\.")),
    })),
    { name: "Grok Build's config under a second name", arrange: ({ root, homes }) => fs.linkSync(path.join(homes.grok, "config.toml"), path.join(root, "second.toml")), refusal: /another hard link/ },
    { name: "Grok Build's folder a link that leads nowhere, which the fix leaves out", withoutGrok: true, arrange: ({ root, homes }) => {
      moveBehindLink(homes.grok, root, "junction");
      fs.rmSync(path.join(root, "moved"), { recursive: true });
    } },
    { name: "a missing pack in a profile that is on", arrange: ({ pack }) => fs.rmSync(pack, { recursive: true }), refusal: /unknown pack/ },
    ...(canLinkFiles(t, scratchFolder(t, "pd-fix-links-")) ? [
      { name: "Grok Build's config behind a link", arrange: ({ root, homes }: RefusalBox) => moveBehindLink(path.join(homes.grok, "config.toml"), root, "file"), refusal: /writes no agent settings through a link/ },
      { name: "a linked settings file the fix never writes", arrange: ({ root, homes }: RefusalBox) => {
        writeJson(path.join(homes.gemini, "skills.json"), {});
        moveBehindLink(path.join(homes.gemini, "skills.json"), root, "file");
      } },
      { name: "a settings link that leads nowhere", arrange: ({ root, homes }: RefusalBox) => fs.symlinkSync(path.join(root, "nowhere"), path.join(homes.gemini, "skills.json"), "file"), refusal: /settings link cannot be resolved/ },
    ] : []),
    ...(readsEverything || passesThrough ? [] : [
      { name: "Grok Build's plugins folder closed", shut: ({ homes }: RefusalBox) => path.join(homes.grok, "plugins"), refusal: /and changed nothing/ },
      { name: "Grok Build's plugins folder closed, with every profile off", profilesOff: true, shut: ({ homes }: RefusalBox) => path.join(homes.grok, "plugins") },
      { name: "a profile's plugin closed in Antigravity", arrange: antigravityCopy, shut: ({ homes }: RefusalBox) => path.join(homes.gemini, "plugins/pd-work"), refusal: /and changed nothing/ },
      { name: "a folder that hides which manifest Antigravity follows", arrange: (box: RefusalBox) => {
        antigravityCopy(box);
        fs.mkdirSync(path.join(box.homes.gemini, "plugins/pd-work/.antigravity-plugin"));
      }, shut: ({ homes }: RefusalBox) => path.join(homes.gemini, "plugins/pd-work/.antigravity-plugin"), refusal: /and changed nothing/ },
      { name: "a closed plugin Antigravity has off until the fix makes its settings too large to read", arrange: (box: RefusalBox) => {
        antigravityCopy(box);
        fs.writeFileSync(path.join(box.homes.gemini, "config.json"), JSON.stringify({ plugins: { "pd-work": { enabled: false } } }).padEnd(256 * 1024));
      }, shut: ({ homes }: RefusalBox) => path.join(homes.gemini, "plugins/pd-work"), refusal: /and changed nothing/ },
      { name: "Codex's config closed", shut: ({ homes }: RefusalBox) => path.join(homes.codex, "config.toml"), refusal: /config\.toml could not be read/ },
      { name: "agent command records closed", arrange: ({ homes }: RefusalBox) => fs.mkdirSync(path.join(homes.packdeck, "commands"), { recursive: true }), shut: ({ homes }: RefusalBox) => path.join(homes.packdeck, "commands"), refusal: /one may still be running/ },
      { name: "Grok Build's folder read-only", shut: ({ homes }: RefusalBox) => homes.grok, deny: readOnly, refusal: /EACCES|EPERM/ },
      { name: "Grok Build's config read-only", shut: ({ homes }: RefusalBox) => path.join(homes.grok, "config.toml"), deny: readOnly, refusal: /EACCES|EPERM/ },
      { name: "an installed plugin Claude Code's folder missed the release of while closed", arrange: missedRelease },
      { name: "an installed plugin Claude Code's folder missed the release of while closed, and that folder now read-only",
        arrange: missedRelease, shut: ({ homes }: RefusalBox) => homes.claude, deny: readOnly, refusal: /EACCES|EPERM/ },
      { name: "Codex's folder read-only, with nothing to write there", shut: ({ homes }: RefusalBox) => homes.codex, deny: readOnly },
      { name: "Antigravity's folder closed, which the fix leaves out", shut: ({ homes }: RefusalBox) => homes.gemini },
    ]),
  ];
  for (const { name, refusal, commands, arrange, shut, deny, withoutGrok, profilesOff } of states) {
    const box = refusalBox(t, profilesOff);
    arrange?.(box);
    closed(shut ? [shut(box)] : [], () => {
      const { subagents, hooks, dedupe } = createPanelRequests(box.open(commands))["packdeck.snapshot"]();
      const pair = subagents.filter(({ duplicateStatus }) => duplicateStatus.status === "active-duplicate").map(({ canDeduplicate }) => Boolean(canDeduplicate));
      const offered = {
        subagents: pair,
        hooks: hooks.some(({ canDeduplicate }) => canDeduplicate),
        home: [...dedupe.activeDuplicates, ...dedupe.grokFallbacks, ...dedupe.warnings].some(({ fixable }) => fixable),
        skills: [...dedupe.activeDuplicates, ...dedupe.shadowed].filter(({ harness, kind }) => harness === "grok" && kind === "skill").map(({ removable }) => Boolean(removable)),
      };
      // A skill's offer also plans Grok Build's copies, which a closed folder hides even when the fix passes it over.
      assert.deepEqual(offered, { subagents: withoutGrok ? [] : [!refusal, !refusal], hooks: !refusal && !profilesOff, home: !refusal && !profilesOff, skills: withoutGrok ? [] : [!refusal && !profilesOff] }, name);
      const config = path.join(box.homes.grok, "config.toml");
      const text = () => fs.existsSync(config) ? fs.readFileSync(config, "utf8") : "";
      const waiting = text();
      const fix = () => box.open(commands).dedupe({ fix: true });
      if (refusal) assert.throws(fix, refusal, name);
      else fix();
      assert.equal(text() !== waiting, !refusal && !withoutGrok, `Grok's config: ${name}`);
    }, deny);
  }
});

test("a skill's panel still names a duplicate but offers no Deduplicate while the whole fix would stop", async (t) => {
  const { dir, doc, nav, refresh, requests, until } = await setup(t, undefined, (dir) => {
    const at = (name: string) => path.join(dir, name);
    return { homes: { packdeck: at("packdeck"), claude: at("claude"), codex: at("codex"), gemini: at("gemini"), grok: at("grok"),
      skillRoots: [{ id: "grok", path: at("grok/skills"), harnesses: ["grok"], configHarnesses: [] }] } };
  });
  requests["packdeck.profile.create"]({ name: "Daily" });
  requests["packdeck.profile.add"]({ name: "Daily", pack: "matt", skill: "tdd" });
  requests["packdeck.profile.switch"]({ name: "Daily", enabled: true });
  fs.cpSync(path.join(dir, "matt/skills/tdd"), path.join(dir, "grok/skills/tdd"), { recursive: true });
  const settings = path.join(dir, "gemini/config.json");
  const whole = fs.readFileSync(settings);
  nav("skills");
  for (const refused of [true, false]) {
    fs.writeFileSync(settings, refused ? "{ nope" : whole);
    await refresh();
    await until("the refreshed skill", () => doc.querySelector('#app[aria-busy="false"] [data-skill-key="matt:skills/tdd"]'));
    const panel = await openItem(doc, skillRow(doc, "matt:skills/tdd"));
    assert.ok(panel.querySelector('[data-testid="duplicate-status"]')?.textContent?.includes("Loads twice"), `the duplicate is named, refused ${refused}`);
    assert.equal([...panel.querySelectorAll("button")].some((item) => item.textContent?.trim() === "Deduplicate"), !refused, `refused ${refused}`);
    await closePanel(doc);
  }
});

function antigravityCopy({ homes, generated }: RefusalBox): void {
  fs.cpSync(path.join(generated, "plugins/pd-work"), path.join(homes.gemini, "plugins/pd-work"), { recursive: true });
}

function unverifiedCopy({ homes, generated }: RefusalBox): void {
  fs.cpSync(path.join(generated, "plugins/pd-work"), path.join(homes.codex, "plugins/cache/packdeck/pd-work/0.0.0"), { recursive: true });
}

// Switching the other profile off switched the plugin off, and its pack left that profile while the folder was closed, so the
// next write gives the plugin back. Work stays on with its hook.
function missedRelease({ root, homes, open, settings }: RefusalBox): void {
  const engine = open();
  // Grok Build's setting is left waiting, as the other cases have it.
  saveSettings(homes.packdeck, { ...loadSettings(homes.packdeck), grokDedupeMode: "smart-omission" });
  const pack = path.join(root, "helper");
  writeJson(path.join(pack, ".claude-plugin/plugin.json"), { name: "helper", version: "1.0.0" });
  fs.mkdirSync(path.join(pack, "skills/tidy"), { recursive: true });
  fs.writeFileSync(path.join(pack, "skills/tidy/SKILL.md"), "---\nname: tidy\ndescription: Tidies up.\n---\n\nTidy.\n");
  const { id } = engine.add(pack);
  engine.addToProfile("Other", id);
  writeJson(settings, { ...readJson(settings), enabledPlugins: { ...readJson(settings).enabledPlugins, "helper@market": true } });
  engine.on("Other");
  engine.off("Other");
  assert.equal(readJson(settings).enabledPlugins["helper@market"], false);
  closed([homes.claude], () => void engine.removeFromProfile("Other", id));
  assert.equal(readJson(settings).enabledPlugins["helper@market"], false);
  saveSettings(homes.packdeck, { ...loadSettings(homes.packdeck), grokDedupeMode: "disable-compat" });
}

function readOnly(folder: string): () => void {
  fs.chmodSync(folder, 0o555);
  return () => fs.chmodSync(folder, 0o755);
}
