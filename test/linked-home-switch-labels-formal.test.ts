// Intent: VISION.md and linked-home switch-off labels — every subagent or hook that Packdeck switched off in an
// agent's settings reads as off-packdeck whether the agent's home folder is plain or reached through a link, while
// one switched off outside Packdeck (including after Packdeck only enabled it), reached through a link repointed to
// another folder, or read through a symlinked settings file reads as off-external (or read-only when the reader
// refuses non-plain files).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { journalHasPointer, switchNativeHooks } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { normalizePath } from "../src/harness-state.ts";
import { defaultHomes, homesFromEnv } from "../src/paths.ts";
import { readHistory } from "../src/plugins.ts";
import { loadState, saveState } from "../src/store.ts";
import { commandHome } from "./command-home.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

type HomeLayout = "plain" | "direct-link" | "chained-link" | "linked-ancestor";
const LAYOUTS: readonly HomeLayout[] = ["plain", "direct-link", "chained-link", "linked-ancestor"];

const json = (doc: unknown) => `${JSON.stringify(doc, null, 2)}\n`;

function createHome(root: string, layout: HomeLayout, agent: string, relParts: readonly string[]): { home: string; real: string } {
  const real = path.join(root, "real", agent);
  fs.mkdirSync(real, { recursive: true });
  if (layout === "plain") {
    const home = path.join(root, "plain", ...relParts);
    fs.mkdirSync(home, { recursive: true });
    return { home, real: home };
  }
  if (layout === "direct-link") {
    const home = path.join(root, "direct", ...relParts);
    fs.mkdirSync(path.dirname(home), { recursive: true });
    fs.symlinkSync(real, home, "junction");
    return { home, real };
  }
  if (layout === "chained-link") {
    const mid = path.join(root, "mid", agent);
    const home = path.join(root, "chained", ...relParts);
    fs.mkdirSync(path.dirname(mid), { recursive: true });
    fs.mkdirSync(path.dirname(home), { recursive: true });
    fs.symlinkSync(real, mid, "junction");
    fs.symlinkSync(mid, home, "junction");
    return { home, real };
  }
  const parentReal = path.join(root, "ancestor-real", agent);
  const homeReal = path.join(parentReal, ...relParts);
  fs.mkdirSync(homeReal, { recursive: true });
  const parentLink = path.join(root, "ancestor-link", agent);
  fs.mkdirSync(path.dirname(parentLink), { recursive: true });
  fs.symlinkSync(parentReal, parentLink, "junction");
  return { home: path.join(parentLink, ...relParts), real: homeReal };
}

function seedWorld(root: string, layout: HomeLayout) {
  const packdeck = path.join(root, "packdeck");
  const claude = path.join(root, "claude");
  const codex = path.join(root, "codex");
  const cursor = path.join(root, "cursor");
  for (const dir of [packdeck, claude, codex, cursor]) fs.mkdirSync(dir, { recursive: true });

  const grok = createHome(root, layout, "grok", [".grok"]);
  const gemini = createHome(root, layout, "gemini", [".gemini", "config"]);
  const pi = createHome(root, layout, "pi", [".pi", "agent"]);

  fs.mkdirSync(path.join(grok.home, "agents"), { recursive: true });
  fs.mkdirSync(path.join(claude, "agents"), { recursive: true });
  fs.mkdirSync(path.join(cursor, "agents"), { recursive: true });
  fs.writeFileSync(path.join(grok.home, "agents", "audit.md"), "---\nname: audit\n---\nAudit.\n");
  fs.writeFileSync(path.join(grok.home, "agents", "ext-agent.md"), "---\nname: ext-agent\n---\nExternal.\n");
  fs.writeFileSync(path.join(claude, "agents", "shared.md"), "---\nname: shared\n---\nShared.\n");
  fs.writeFileSync(path.join(cursor, "agents", "desk.md"), "---\nname: desk\n---\nDesktop.\n");

  fs.writeFileSync(
    path.join(grok.home, "config.toml"),
    [
      "[subagents.toggle]",
      "ext-agent = false # keep external comment",
      "",
      "[[hooks.PreToolUse]]",
      'matcher = "Write"',
      'hooks = [{ type = "command", command = "echo toml-ours" }, { type = "command", command = "echo toml-ext" }]',
      "",
    ].join("\n"),
  );

  fs.writeFileSync(
    path.join(grok.home, "requirements.toml"),
    [
      "[[hooks.PreToolUse]]",
      'matcher = "Edit"',
      'hooks = [{ type = "command", command = "echo req-ours" }, { type = "command", command = "echo req-ext" }]',
      "",
    ].join("\n"),
  );

  fs.mkdirSync(path.join(grok.home, "hooks"), { recursive: true });
  fs.writeFileSync(
    path.join(grok.home, "hooks", "audit.json"),
    json({
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: "echo json-ours" },
              { type: "command", command: "echo json-ext" },
            ],
          },
        ],
      },
    }),
  );
  fs.writeFileSync(
    path.join(grok.home, "disabled-hooks"),
    [
      "global/audit:pre_tool_use[0].hooks[1]",
      "user:pre_tool_use[0].hooks[1]",
      "requirements/user:pre_tool_use[0].hooks[1]",
      "",
    ].join("\n"),
  );

  fs.writeFileSync(
    path.join(gemini.home, "hooks.json"),
    json({
      "safety-gate": {
        PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "echo agy-ours" }] }],
      },
      "ext-gate": {
        enabled: false,
        SessionStart: [{ matcher: "*", hooks: [{ type: "command", command: "echo agy-ext" }] }],
      },
    }),
  );

  const piExtDir = path.join(pi.home, "extensions");
  fs.mkdirSync(piExtDir, { recursive: true });
  const piOurs = path.join(piExtDir, "guard.ts");
  const piExt = path.join(piExtDir, "manual.ts");
  fs.writeFileSync(piOurs, "export default function guard() {}\n");
  fs.writeFileSync(piExt, "export default function manual() {}\n");
  fs.writeFileSync(path.join(pi.home, "settings.json"), json({ extensions: [`-${piExt}`] }));

  const homes = homesFromEnv(
    {
      PACKDECK_HOME: packdeck,
      PACKDECK_CLAUDE_HOME: claude,
      PACKDECK_CODEX_HOME: codex,
      PACKDECK_CURSOR_HOME: cursor,
      PACKDECK_GROK_HOME: grok.home,
      PACKDECK_GEMINI_HOME: gemini.home,
      PACKDECK_PI_HOME: pi.home,
      PACKDECK_GROK_SYSTEM_DIR: "",
    },
    root,
  );
  const options = { homes, allowRoots: [root], registerWithCli: false };
  const engine = openEngine({ home: packdeck, ...options });
  return { homes, options, engine, grok, gemini, pi, piOurs, piExt };
}

test("bounded check: Packdeck switch-offs read off-packdeck and external/repointed/symlinked settings read off-external across all callers and home layouts", (t: TestContext) => {
  let cases = 0;

  for (const layout of LAYOUTS) {
    const root = scratchFolder(t, `packdeck-linked-labels-${layout}-`);
    const { homes, options, engine } = seedWorld(root, layout);

    const agentStatus = (id: string) =>
      engine.agents().find((item) => item.id === id)?.states.find((s) => s.harness === "grok")?.status;
    const hookByCommand = (cmd: string) => {
      const found = engine.hooks().find((item) => item.command === cmd);
      assert.ok(found, `${layout}: hook with command ${cmd} exists`);
      return found;
    };
    const hookStatus = (id: string, harness: "grok" | "antigravity" | "pi") =>
      engine.hooks().find((item) => item.id === id)?.states.find((s) => s.harness === harness)?.status;

    const subagentIds = [
      "grok:agent:agents/audit.md",
      "claude:agent:agents/shared.md",
      "cursor:agent:agents/desk.md",
    ] as const;
    for (const id of subagentIds) {
      assert.equal(agentStatus(id), "on", `${layout}: ${id} starts on`);
      const off = engine.toggleAgent(id, false, "grok");
      assert.equal(off.changed, true, `${layout}: ${id} toggled off`);
      assert.equal(agentStatus(id), "off-packdeck", `${layout}: ${id} switched off by Packdeck`);
      assert.equal(agentStatus("grok:agent:agents/ext-agent.md"), "off-external", `${layout}: sibling ext-agent stays off-external`);
      cases += 2;
      const on = engine.toggleAgent(id, true, "grok");
      assert.equal(on.changed, true, `${layout}: ${id} toggled back on`);
      assert.equal(agentStatus(id), "on", `${layout}: ${id} returns to on`);
      assert.equal(agentStatus("grok:agent:agents/ext-agent.md"), "off-external", `${layout}: ext-agent untouched after re-enable`);
    }

    const grokHookPairs = [
      ["global/audit:pre_tool_use[0].hooks[0]", "echo json-ours", "echo json-ext"],
      ["user:pre_tool_use[0].hooks[0]", "echo toml-ours", "echo toml-ext"],
      ["requirements/user:pre_tool_use[0].hooks[0]", "echo req-ours", "echo req-ext"],
    ] as const;
    for (const [grokName, oursCmd, extCmd] of grokHookPairs) {
      const ours = hookByCommand(oursCmd);
      const ext = hookByCommand(extCmd);
      assert.equal(hookStatus(ours.id, "grok"), "on", `${layout}: ${oursCmd} starts on`);
      switchNativeHooks(homes.packdeck, options, [{ agent: "grok", name: grokName }], false);
      assert.equal(hookStatus(ours.id, "grok"), "off-packdeck", `${layout}: ${oursCmd} switched off by Packdeck`);
      assert.equal(hookStatus(ext.id, "grok"), "off-external", `${layout}: ${extCmd} external stays off-external`);
      cases += 2;
      const on = engine.toggleHook(ours.id, true, "grok");
      assert.equal(on.changed, true, `${layout}: ${oursCmd} toggled back on`);
      assert.equal(hookStatus(ours.id, "grok"), "on", `${layout}: ${oursCmd} returns to on`);
      assert.equal(hookStatus(ext.id, "grok"), "off-external", `${layout}: ${extCmd} untouched after re-enable`);
    }

    const agyOurs = hookByCommand("echo agy-ours");
    const agyExt = hookByCommand("echo agy-ext");
    assert.equal(hookStatus(agyOurs.id, "antigravity"), "on", `${layout}: agy starts on`);
    engine.toggleHook(agyOurs.id, false, "antigravity");
    assert.equal(hookStatus(agyOurs.id, "antigravity"), "off-packdeck", `${layout}: agy switched off by Packdeck`);
    assert.equal(hookStatus(agyExt.id, "antigravity"), "off-external", `${layout}: agy external stays off-external`);
    cases += 2;
    engine.toggleHook(agyOurs.id, true, "antigravity");
    assert.equal(hookStatus(agyOurs.id, "antigravity"), "on", `${layout}: agy returns to on`);

    const piOursId = "pi:ext:guard.ts";
    const piExtId = "pi:ext:manual.ts";
    assert.equal(hookStatus(piOursId, "pi"), "on", `${layout}: pi starts on`);
    engine.toggleHook(piOursId, false, "pi");
    assert.equal(hookStatus(piOursId, "pi"), "off-packdeck", `${layout}: pi switched off by Packdeck`);
    assert.equal(hookStatus(piExtId, "pi"), "off-external", `${layout}: pi external stays off-external`);
    cases += 2;
    engine.toggleHook(piOursId, true, "pi");
    assert.equal(hookStatus(piOursId, "pi"), "on", `${layout}: pi returns to on`);
  }

  const setupSwitchedOff = (prefix: string, layout: HomeLayout) => {
    const root = scratchFolder(t, prefix);
    const world = seedWorld(root, layout);
    world.engine.toggleAgent("grok:agent:agents/audit.md", false, "grok");
    switchNativeHooks(world.homes.packdeck, world.options, [{ agent: "grok", name: "global/audit:pre_tool_use[0].hooks[0]" }], false);
    const agyId = world.engine.hooks().find((h) => h.command === "echo agy-ours")!.id;
    world.engine.toggleHook(agyId, false, "antigravity");
    world.engine.toggleHook("pi:ext:guard.ts", false, "pi");
    return { root, ...world };
  };

  const assertUnowned = (
    world: ReturnType<typeof setupSwitchedOff>,
    label: string,
    grokHookStatus: "off-external" | "read-only" = "off-external",
  ) => {
    assert.equal(world.engine.agents().find((a) => a.id === "grok:agent:agents/audit.md")?.states[0].status, "off-external", `${label} grok subagent`);
    assert.equal(world.engine.hooks().find((h) => h.command === "echo json-ours")?.states[0].status, grokHookStatus, `${label} grok hook`);
    assert.equal(world.engine.hooks().find((h) => h.command === "echo agy-ours")?.states[0].status, "off-external", `${label} antigravity hook`);
    assert.equal(world.engine.hooks().find((h) => h.id === "pi:ext:guard.ts")?.states[0].status, "off-external", `${label} pi extension`);
  };

  {
    const world = setupSwitchedOff("packdeck-linked-repoint-", "direct-link");
    for (const [link, real] of [[world.grok.home, world.grok.real], [world.gemini.home, world.gemini.real], [world.pi.home, world.pi.real]] as const) {
      const other = `${real}-other`;
      fs.cpSync(real, other, { recursive: true });
      fs.rmSync(link);
      fs.symlinkSync(other, link, "junction");
    }
    assertUnowned(world, "repointed");
    cases += 4;
  }

  // Saved book paths must stay unresolved so a plain folder later replaced by a link cannot lend its journal.
  {
    const world = setupSwitchedOff("packdeck-plain-to-link-", "plain");
    for (const dir of [world.grok.home, world.gemini.home, world.pi.home]) {
      const externalCopy = `${dir}-external-target`;
      fs.cpSync(dir, externalCopy, { recursive: true });
      fs.rmSync(dir, { recursive: true, force: true });
      fs.symlinkSync(externalCopy, dir, "junction");
    }
    assertUnowned(world, "plain-to-link");
    cases += 4;
  }

  // settingsPlace never writes through a file symlink, so a symlinked settings file cannot match an earlier journal.
  {
    const root = scratchFolder(t, "packdeck-linked-settings-file-");
    if (canLinkFiles(t, root)) {
      const world = setupSwitchedOff("packdeck-linked-settings-world-", "direct-link");
      const extDir = path.join(world.root, "external-files");
      fs.mkdirSync(extDir, { recursive: true });
      for (const [label, file] of [
        ["grok-config.toml", path.join(world.grok.real, "config.toml")],
        ["grok-disabled-hooks", path.join(world.grok.real, "disabled-hooks")],
        ["agy-hooks.json", path.join(world.gemini.real, "hooks.json")],
        ["pi-settings.json", path.join(world.pi.real, "settings.json")],
      ] as const) {
        const target = path.join(extDir, label);
        fs.copyFileSync(file, target);
        fs.rmSync(file);
        fs.symlinkSync(target, file);
      }
      assertUnowned(world, "symlinked", "read-only");
      assert.equal(
        journalHasPointer(loadState(world.homes.packdeck), path.join(world.grok.home, "disabled-hooks"), `line:${encodeURIComponent("global/audit:pre_tool_use[0].hooks[0]")}`, "present"),
        false,
        "journalHasPointer refuses symlinked disabled-hooks",
      );
      cases += 4;
    }
  }

  // Enabling an externally disabled item records an on-write for Restore; a later manual switch-off must still read
  // off-external across all callers, without discarding the original before value that Restore needs.
  for (const layout of ["plain", "direct-link"] as const) {
    const root = scratchFolder(t, `packdeck-re-disable-${layout}-`);
    const { engine, grok, gemini, pi, piExt } = seedWorld(root, layout);
    const grokConfigFile = path.join(grok.home, "config.toml");
    const grokDisabledFile = path.join(grok.home, "disabled-hooks");
    const agyHooksFile = path.join(gemini.home, "hooks.json");
    const piSettingsFile = path.join(pi.home, "settings.json");

    const origGrokConfig = fs.readFileSync(grokConfigFile, "utf8");
    const origGrokDisabled = fs.readFileSync(grokDisabledFile, "utf8");
    const origAgyHooks = fs.readFileSync(agyHooksFile, "utf8");
    const origPiSettings = fs.readFileSync(piSettingsFile, "utf8");

    const extJsonId = engine.hooks().find((h) => h.command === "echo json-ext")!.id;
    const extTomlId = engine.hooks().find((h) => h.command === "echo toml-ext")!.id;
    const extReqId = engine.hooks().find((h) => h.command === "echo req-ext")!.id;
    const extAgyId = engine.hooks().find((h) => h.command === "echo agy-ext")!.id;

    engine.toggleAgent("grok:agent:agents/ext-agent.md", true, "grok");
    engine.toggleHook(extJsonId, true, "grok");
    engine.toggleHook(extTomlId, true, "grok");
    engine.toggleHook(extReqId, true, "grok");
    engine.toggleHook(extAgyId, true, "antigravity");
    engine.toggleHook("pi:ext:manual.ts", true, "pi");

    assert.equal(engine.agents().find((a) => a.id === "grok:agent:agents/ext-agent.md")?.states[0].status, "on", `${layout}: ext-agent enabled`);
    assert.equal(engine.hooks().find((h) => h.id === extJsonId)?.states[0].status, "on", `${layout}: json-ext enabled`);
    assert.equal(engine.hooks().find((h) => h.id === extTomlId)?.states[0].status, "on", `${layout}: toml-ext enabled`);
    assert.equal(engine.hooks().find((h) => h.id === extReqId)?.states[0].status, "on", `${layout}: req-ext enabled`);
    assert.equal(engine.hooks().find((h) => h.id === extAgyId)?.states[0].status, "on", `${layout}: agy-ext enabled`);
    assert.equal(engine.hooks().find((h) => h.id === "pi:ext:manual.ts")?.states[0].status, "on", `${layout}: manual.ts enabled`);

    fs.writeFileSync(grokConfigFile, origGrokConfig);
    fs.writeFileSync(grokDisabledFile, origGrokDisabled);
    fs.writeFileSync(agyHooksFile, origAgyHooks);
    fs.writeFileSync(piSettingsFile, json({ extensions: [`-${piExt}`] }));

    assert.equal(engine.agents().find((a) => a.id === "grok:agent:agents/ext-agent.md")?.states[0].status, "off-external", `${layout}: re-disabled ext-agent reads off-external`);
    assert.equal(engine.hooks().find((h) => h.id === extJsonId)?.states[0].status, "off-external", `${layout}: re-disabled json-ext reads off-external`);
    assert.equal(engine.hooks().find((h) => h.id === extTomlId)?.states[0].status, "off-external", `${layout}: re-disabled toml-ext reads off-external`);
    assert.equal(engine.hooks().find((h) => h.id === extReqId)?.states[0].status, "off-external", `${layout}: re-disabled req-ext reads off-external`);
    assert.equal(engine.hooks().find((h) => h.id === extAgyId)?.states[0].status, "off-external", `${layout}: re-disabled agy-ext reads off-external`);
    assert.equal(engine.hooks().find((h) => h.id === "pi:ext:manual.ts")?.states[0].status, "off-external", `${layout}: re-disabled manual.ts reads off-external`);
    cases += 6;

    engine.toggleAgent("grok:agent:agents/ext-agent.md", true, "grok");
    engine.toggleAgent("grok:agent:agents/ext-agent.md", false, "grok");
    assert.equal(engine.agents().find((a) => a.id === "grok:agent:agents/ext-agent.md")?.states[0].status, "off-packdeck", `${layout}: Packdeck off with inline comment reads off-packdeck`);
    engine.toggleHook("pi:ext:manual.ts", true, "pi");
    engine.toggleHook("pi:ext:manual.ts", false, "pi");
    assert.equal(engine.hooks().find((h) => h.id === "pi:ext:manual.ts")?.states[0].status, "off-packdeck", `${layout}: Packdeck off on Pi reads off-packdeck`);
    engine.toggleHook("pi:ext:manual.ts", true, "pi");
    engine.restore(true);
    assert.equal(fs.readFileSync(grokConfigFile, "utf8"), origGrokConfig, `${layout}: restore kept original grok config.toml`);
    assert.equal(fs.readFileSync(grokDisabledFile, "utf8"), origGrokDisabled, `${layout}: restore kept original disabled-hooks`);
    assert.equal(fs.readFileSync(agyHooksFile, "utf8"), origAgyHooks, `${layout}: restore kept original hooks.json`);
    assert.deepEqual(JSON.parse(fs.readFileSync(piSettingsFile, "utf8")), JSON.parse(origPiSettings), `${layout}: restore kept original Pi settings.json`);
  }

  // An originally-on Pi extension switched off then back on by Packdeck must read off-external if later disabled
  // by hand, and a legacy journal entry lacking wrote keeps its old same-spelling match only in an untouched plain
  // home after safe-place checks (never in a linked home or after the home/file target changes).
  {
    const root = scratchFolder(t, "packdeck-pi-direction-");
    const { homes, engine, pi, piOurs } = seedWorld(root, "direct-link");
    const piSettingsFile = path.join(pi.home, "settings.json");
    engine.toggleHook("pi:ext:guard.ts", false, "pi");
    assert.equal(engine.hooks().find((h) => h.id === "pi:ext:guard.ts")?.states[0].status, "off-packdeck");
    engine.toggleHook("pi:ext:guard.ts", true, "pi");
    const doc = JSON.parse(fs.readFileSync(piSettingsFile, "utf8")) as { extensions: string[] };
    doc.extensions.push(`-${piOurs}`);
    fs.writeFileSync(piSettingsFile, json(doc));
    assert.equal(engine.hooks().find((h) => h.id === "pi:ext:guard.ts")?.states[0].status, "off-external", "pi off -> on -> manual off reads off-external");
    cases += 1;

    const state = loadState(homes.packdeck);
    for (const book of Object.values(state.files)) {
      for (const entry of book.entries) delete entry.wrote;
    }
    saveState(homes.packdeck, state);
    assert.equal(engine.hooks().find((h) => h.id === "pi:ext:guard.ts")?.states[0].status, "off-external", "legacy linked pi journal without wrote does not match");
    cases += 1;
  }

  {
    const root = scratchFolder(t, "packdeck-pi-legacy-plain-");
    const { homes, engine, pi, piOurs } = seedWorld(root, "plain");
    const piSettingsFile = path.join(pi.home, "settings.json");
    const piPointer = `jarrayu:extensions/${encodeURIComponent(`-${piOurs}`)}`;
    engine.toggleHook("pi:ext:guard.ts", false, "pi");
    const state = loadState(homes.packdeck);
    for (const book of Object.values(state.files)) {
      for (const entry of book.entries) delete entry.wrote;
    }
    saveState(homes.packdeck, state);
    assert.equal(engine.hooks().find((h) => h.id === "pi:ext:guard.ts")?.states[0].status, "off-packdeck", "untouched legacy plain-home pi switch-off keeps off-packdeck");
    cases += 1;

    if (canLinkFiles(t, root)) {
      const settingsText = fs.readFileSync(piSettingsFile, "utf8");
      const externalCopy = path.join(root, "legacy-pi-settings-copy.json");
      fs.writeFileSync(externalCopy, settingsText);
      fs.unlinkSync(piSettingsFile);
      fs.symlinkSync(externalCopy, piSettingsFile);
      assert.equal(engine.hooks().find((h) => h.id === "pi:ext:guard.ts")?.states[0].status, "off-external", "symlinked settings.json refuses legacy plain-home fallback");
      assert.equal(journalHasPointer(loadState(homes.packdeck), piSettingsFile, piPointer, "present", true), false);
      fs.unlinkSync(piSettingsFile);
      fs.writeFileSync(piSettingsFile, settingsText);
      assert.equal(engine.hooks().find((h) => h.id === "pi:ext:guard.ts")?.states[0].status, "off-packdeck");
      cases += 1;
    }

    const savedPlain = path.join(root, "legacy-pi-plain-saved");
    const otherHome = path.join(root, "legacy-pi-other");
    fs.cpSync(pi.home, otherHome, { recursive: true });
    fs.renameSync(pi.home, savedPlain);
    fs.symlinkSync(otherHome, pi.home, "junction");
    assert.equal(engine.hooks().find((h) => h.id === "pi:ext:guard.ts")?.states[0].status, "off-external", "plain-to-link replacement refuses legacy plain-home fallback");
    fs.unlinkSync(pi.home);
    fs.renameSync(savedPlain, pi.home);
    assert.equal(engine.hooks().find((h) => h.id === "pi:ext:guard.ts")?.states[0].status, "off-packdeck");
    cases += 1;

    engine.toggleHook("pi:ext:guard.ts", true, "pi");
    const doc = JSON.parse(fs.readFileSync(piSettingsFile, "utf8")) as { extensions: string[] };
    doc.extensions.push(`-${piOurs}`);
    fs.writeFileSync(piSettingsFile, json(doc));
    assert.equal(engine.hooks().find((h) => h.id === "pi:ext:guard.ts")?.states[0].status, "off-external", "legacy plain-home pi enabled then re-disabled by hand reads off-external");
    cases += 1;
  }

  assert.ok(cases === 94 || cases === 89, `expected 94 (or 89 without file symlinks) bounded cases, ran ${cases}`);
});

test("no-op replay of Antigravity exclude and Pi skills journals preserves field shape, entry order, and profile Undo", (t: TestContext) => {
  const root = scratchFolder(t, "packdeck-skill-journal-replay-");
  const homes = defaultHomes(root);
  for (const dir of [homes.packdeck, homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi!]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const writeSkill = (dir: string, name: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Test skill ${name}.\n---\nBody.\n`);
  };

  writeSkill(path.join(homes.gemini, "skills", "off-agy"), "off-agy");
  writeSkill(path.join(homes.gemini, "skills", "on-agy"), "on-agy");
  const agySkillsFile = path.join(homes.gemini, "skills.json");
  const origAgy = json({ exclude: ["on-agy"] });
  fs.writeFileSync(agySkillsFile, origAgy);
  fs.writeFileSync(path.join(homes.grok, "config.toml"), "[cli]\ninstaller = \"internal\"\n");

  const offPiDir = path.join(homes.pi!, "skills", "off-pi");
  const onPiDir = path.join(homes.pi!, "skills", "on-pi");
  writeSkill(offPiDir, "off-pi");
  writeSkill(onPiDir, "on-pi");
  const piSettings = path.join(homes.pi!, "settings.json");
  const origPi = json({ skills: [`-${onPiDir}`] });
  fs.writeFileSync(piSettings, origPi);

  const packSource = path.join(root, "demo-pack");
  writeSkill(path.join(packSource, "skills", "demo"), "demo");

  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(packSource);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id, "demo");
  engine.installed();
  engine.skillSwitchMany([
    { packId: "installed:gemini", name: "off-agy", harness: "antigravity", enabled: false },
    { packId: "installed:gemini", name: "on-agy", harness: "antigravity", enabled: true },
    { packId: "installed:pi", name: "off-pi", harness: "pi", enabled: false },
    { packId: "installed:pi", name: "on-pi", harness: "pi", enabled: true },
  ]);

  const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Work", enabled: true }] });
  const historyEntry = readHistory(homes.packdeck).sets.find((item) => item.id === set.id);
  assert.ok(
    historyEntry?.targets.some((target) => path.basename(target.path) === "state.json" && target.afterJournal !== undefined),
    "profile set must record state.json with afterJournal",
  );

  const stateFile = path.join(homes.packdeck, "state.json");
  const state = loadState(homes.packdeck);
  const agyBook = Object.values(state.files).find((book) => normalizePath(book.path) === normalizePath(agySkillsFile));
  const agyEntries = agyBook?.entries.filter((entry) => entry.pointer.startsWith("jarray:exclude/")) ?? [];
  assert.deepEqual(
    agyEntries.map((entry) => entry.pointer),
    ["jarray:exclude/off-agy", "jarray:exclude/on-agy"],
    "Antigravity exclude journal keeps add-before-remove order",
  );
  for (const entry of agyEntries) {
    assert.equal(Object.prototype.hasOwnProperty.call(entry, "wrote"), false, `Antigravity ${entry.pointer} must not record wrote`);
  }

  const piBook = Object.values(state.files).find((book) => normalizePath(book.path) === normalizePath(piSettings));
  const piEntries = piBook?.entries.filter((entry) => entry.pointer.startsWith("jarrayu:skills/")) ?? [];
  assert.deepEqual(
    piEntries.map((entry) => entry.pointer),
    [`jarrayu:skills/${encodeURIComponent(`-${offPiDir}`)}`, `jarrayu:skills/${encodeURIComponent(`-${onPiDir}`)}`],
    "Pi skills journal keeps add-before-remove order",
  );
  for (const entry of piEntries) {
    assert.equal(Object.prototype.hasOwnProperty.call(entry, "wrote"), false, `Pi ${entry.pointer} must not record wrote`);
  }

  const stateBeforeReplay = fs.readFileSync(stateFile, "utf8");
  const agyBeforeReplay = fs.readFileSync(agySkillsFile, "utf8");
  const piBeforeReplay = fs.readFileSync(piSettings, "utf8");

  engine.dedupe({ fix: true });

  assert.equal(fs.readFileSync(agySkillsFile, "utf8"), agyBeforeReplay, "no-op replay leaves Antigravity skills.json unchanged");
  assert.equal(fs.readFileSync(piSettings, "utf8"), piBeforeReplay, "no-op replay leaves Pi settings unchanged");
  assert.equal(fs.readFileSync(stateFile, "utf8"), stateBeforeReplay, "no-op replay leaves state.json byte-identical");

  engine.plugins.undo(set.id);
  assert.equal(fs.readFileSync(agySkillsFile, "utf8"), agyBeforeReplay, "Undo succeeds without altering Antigravity skills.json");
  assert.equal(fs.readFileSync(piSettings, "utf8"), piBeforeReplay, "Undo succeeds without altering Pi settings.json");
});

test("CLI packdeck agents and hooks report off-packdeck for Packdeck switch-offs and off-external for external ones in a linked Grok home", async (t: TestContext) => {
  const { home, write, packdeck } = commandHome(t, "packdeck-cli-linked-grok-");
  const realGrok = path.join(home, "grok-elsewhere");
  fs.renameSync(path.join(home, ".grok"), realGrok);
  fs.symlinkSync(realGrok, path.join(home, ".grok"), "junction");

  write(".grok/agents/audit.md", "---\nname: audit\n---\nAudit.\n");
  write(".grok/agents/ext-agent.md", "---\nname: ext-agent\n---\nExternal.\n");
  write(".grok/config.toml", "[subagents.toggle]\next-agent = false\n");
  write(
    ".grok/hooks/audit.json",
    json({
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: "echo grok-ours" },
              { type: "command", command: "echo grok-ext" },
            ],
          },
        ],
      },
    }),
  );
  write(".grok/disabled-hooks", "global/audit:pre_tool_use[0].hooks[1]\n");

  const offRes = await packdeck("agents", "off", "grok:agent:agents/audit.md");
  assert.equal(offRes.status, 0, offRes.stderr);

  const homes = homesFromEnv(process.env, home);
  switchNativeHooks(
    homes.packdeck,
    { homes, allowRoots: [home], registerWithCli: false },
    [{ agent: "grok", name: "global/audit:pre_tool_use[0].hooks[0]" }],
    false,
  );

  const agentsOut = await packdeck("agents");
  assert.equal(agentsOut.status, 0, agentsOut.stderr);
  assert.match(agentsOut.stdout, /audit\.md\s+\[grok:off-packdeck\]/);
  assert.match(agentsOut.stdout, /ext-agent\.md\s+\[grok:off-external\]/);

  const hooksOut = await packdeck("hooks");
  assert.equal(hooksOut.status, 0, hooksOut.stderr);
  const hooksJson = await packdeck("hooks", "--json");
  assert.equal(hooksJson.status, 0, hooksJson.stderr);
  const parsedHooks = JSON.parse(hooksJson.stdout) as Array<{ id: string; command?: string; states: Array<{ harness: string; status: string }> }>;
  const oursHook = parsedHooks.find((h) => h.command === "echo grok-ours")!;
  const extHook = parsedHooks.find((h) => h.command === "echo grok-ext")!;
  assert.equal(oursHook.states[0].status, "off-packdeck");
  assert.equal(extHook.states[0].status, "off-external");
  assert.ok(hooksOut.stdout.includes(`${oursHook.id}  [grok:off-packdeck]`), hooksOut.stdout);
  assert.ok(hooksOut.stdout.includes(`${extHook.id}  [grok:off-external]`), hooksOut.stdout);
});
