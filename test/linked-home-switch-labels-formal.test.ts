// Intent: VISION.md and linked-home switch-off labels — every subagent or hook that Packdeck switched off in an
// agent's settings reads as off-packdeck whether the agent's home folder is plain or reached through a link, while
// one switched off outside Packdeck, reached through a link repointed to another folder, or read through a symlinked
// settings file reads as off-external (or read-only when the reader refuses non-plain files).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { journalHasPointer, switchNativeHooks } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { homesFromEnv } from "../src/paths.ts";
import { loadState } from "../src/store.ts";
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
      "ext-agent = false",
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

  {
    const root = scratchFolder(t, "packdeck-linked-repoint-");
    const { homes, options, engine, grok, gemini, pi } = seedWorld(root, "direct-link");
    engine.toggleAgent("grok:agent:agents/audit.md", false, "grok");
    switchNativeHooks(homes.packdeck, options, [{ agent: "grok", name: "global/audit:pre_tool_use[0].hooks[0]" }], false);
    const agyId = engine.hooks().find((h) => h.command === "echo agy-ours")!.id;
    engine.toggleHook(agyId, false, "antigravity");
    engine.toggleHook("pi:ext:guard.ts", false, "pi");

    for (const [link, real] of [[grok.home, grok.real], [gemini.home, gemini.real], [pi.home, pi.real]] as const) {
      const other = `${real}-other`;
      fs.cpSync(real, other, { recursive: true });
      fs.rmSync(link);
      fs.symlinkSync(other, link, "junction");
    }

    assert.equal(engine.agents().find((a) => a.id === "grok:agent:agents/audit.md")?.states[0].status, "off-external", "repointed grok subagent");
    assert.equal(engine.hooks().find((h) => h.command === "echo json-ours")?.states[0].status, "off-external", "repointed grok hook");
    assert.equal(engine.hooks().find((h) => h.command === "echo agy-ours")?.states[0].status, "off-external", "repointed antigravity hook");
    assert.equal(engine.hooks().find((h) => h.id === "pi:ext:guard.ts")?.states[0].status, "off-external", "repointed pi extension");
    cases += 4;
  }

  // Saved book paths must stay unresolved so a plain folder later replaced by a link cannot lend its journal.
  {
    const root = scratchFolder(t, "packdeck-plain-to-link-");
    const { homes, options, engine, grok, gemini, pi } = seedWorld(root, "plain");
    engine.toggleAgent("grok:agent:agents/audit.md", false, "grok");
    switchNativeHooks(homes.packdeck, options, [{ agent: "grok", name: "global/audit:pre_tool_use[0].hooks[0]" }], false);
    const agyId = engine.hooks().find((h) => h.command === "echo agy-ours")!.id;
    engine.toggleHook(agyId, false, "antigravity");
    engine.toggleHook("pi:ext:guard.ts", false, "pi");

    for (const dir of [grok.home, gemini.home, pi.home]) {
      const externalCopy = `${dir}-external-target`;
      fs.cpSync(dir, externalCopy, { recursive: true });
      fs.rmSync(dir, { recursive: true, force: true });
      fs.symlinkSync(externalCopy, dir, "junction");
    }

    assert.equal(engine.agents().find((a) => a.id === "grok:agent:agents/audit.md")?.states[0].status, "off-external", "plain-to-link grok subagent");
    assert.equal(engine.hooks().find((h) => h.command === "echo json-ours")?.states[0].status, "off-external", "plain-to-link grok hook");
    assert.equal(engine.hooks().find((h) => h.command === "echo agy-ours")?.states[0].status, "off-external", "plain-to-link antigravity hook");
    assert.equal(engine.hooks().find((h) => h.id === "pi:ext:guard.ts")?.states[0].status, "off-external", "plain-to-link pi extension");
    cases += 4;
  }

  // settingsPlace never writes through a file symlink, so a symlinked settings file cannot match an earlier journal.
  {
    const root = scratchFolder(t, "packdeck-linked-settings-file-");
    if (canLinkFiles(t, root)) {
      const { homes, options, engine, grok, gemini, pi } = seedWorld(root, "direct-link");
      engine.toggleAgent("grok:agent:agents/audit.md", false, "grok");
      switchNativeHooks(homes.packdeck, options, [{ agent: "grok", name: "global/audit:pre_tool_use[0].hooks[0]" }], false);
      const agyId = engine.hooks().find((h) => h.command === "echo agy-ours")!.id;
      engine.toggleHook(agyId, false, "antigravity");
      engine.toggleHook("pi:ext:guard.ts", false, "pi");

      const extDir = path.join(root, "external-files");
      fs.mkdirSync(extDir, { recursive: true });
      for (const [label, file] of [
        ["grok-config.toml", path.join(grok.real, "config.toml")],
        ["grok-disabled-hooks", path.join(grok.real, "disabled-hooks")],
        ["agy-hooks.json", path.join(gemini.real, "hooks.json")],
        ["pi-settings.json", path.join(pi.real, "settings.json")],
      ] as const) {
        const target = path.join(extDir, label);
        fs.copyFileSync(file, target);
        fs.rmSync(file);
        fs.symlinkSync(target, file);
      }

      assert.equal(engine.agents().find((a) => a.id === "grok:agent:agents/audit.md")?.states[0].status, "off-external", "symlinked grok config.toml");
      assert.equal(engine.hooks().find((h) => h.command === "echo json-ours")?.states[0].status, "read-only", "symlinked grok disabled-hooks is refused as unreadable");
      assert.equal(
        journalHasPointer(loadState(homes.packdeck), path.join(grok.home, "disabled-hooks"), `line:${encodeURIComponent("global/audit:pre_tool_use[0].hooks[0]")}`),
        false,
        "journalHasPointer refuses symlinked disabled-hooks",
      );
      assert.equal(engine.hooks().find((h) => h.command === "echo agy-ours")?.states[0].status, "off-external", "symlinked antigravity hooks.json");
      assert.equal(engine.hooks().find((h) => h.id === "pi:ext:guard.ts")?.states[0].status, "off-external", "symlinked pi settings.json");
      cases += 4;
    }
  }

  assert.ok(cases === 76 || cases === 72, `expected 76 (or 72 without file symlinks) bounded cases, ran ${cases}`);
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
