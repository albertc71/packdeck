// Intent: from a saved profile, a person opens Claude Code or Codex in a terminal with that profile only, while every
// other window keeps what is switched on now, also from the packdeck command. Claude Code gets the set on its command
// line. Codex gets a profile file that Packdeck records as its own, never overwrites when someone else wrote it, and
// Restore removes. Hooks still need the same yes.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { homesFromEnv } from "../src/paths.ts";
import { agents } from "./agent-commands.ts";
import { dropOut, filesOf } from "./agent-folders.ts";
import { commandHome } from "./command-home.ts";
import { denyRead, readsEverything } from "./deny-read.ts";

// With linked, the Packdeck folder is a link to the folder that holds the library.
function setup(t: TestContext, { linked = false } = {}) {
  const command = commandHome(t, "packdeck-profile-window-");
  const { home, write, skill } = command;
  // The hook below runs node, so the stand-in search path holds this one.
  process.env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`;
  write(".claude/settings.json", `${JSON.stringify({ model: "opus", enabledPlugins: { "other@market": true } }, null, 2)}\n`);
  write(".codex/config.toml", 'model = "gpt-5.2-codex"\n\n[plugins."other@market"]\nenabled = true\n');
  skill(".claude/skills/mine");
  skill(".codex/skills/notes");
  skill("team-pack/skills/alpha");
  write("team-pack/.claude-plugin/plugin.json", JSON.stringify({ name: "team-pack", version: "1.0.0", author: { name: "Test" } }));
  write("team-pack/hooks/check.mjs", "process.exit(0);\n");
  write("team-pack/hooks/hooks.json", JSON.stringify({
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ${CLAUDE_PLUGIN_ROOT}/hooks/check.mjs" }] }] },
  }));
  const project = path.join(home, "project");
  write("project/CLAUDE.md", "Read this first.\n");
  write("project/.claude/skills/local/SKILL.md", "---\nname: local\ndescription: Used here.\n---\n");

  const homes = homesFromEnv(process.env, home);
  if (linked) {
    fs.mkdirSync(path.join(home, "packdeck-data"));
    fs.symlinkSync(path.join(home, "packdeck-data"), homes.packdeck, "junction");
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: true, runner: agents(homes, {}, []) });
  const pack = engine.add(path.join(home, "team-pack"), []);
  engine.createProfile("writing");
  engine.addToProfile("writing", pack.id);

  const settingsFiles = [path.join(home, ".claude", "settings.json"), path.join(home, ".codex", "config.toml")];
  const settings = () => settingsFiles.map((file) => fs.readFileSync(file, "utf8"));
  const open = (agent: string) => command.packdeck("launch-cmd", "--profile", "writing", "--harness", agent, "--cwd", project, "--json");
  const codexFile = path.join(home, ".codex", "pd-writing.config.toml");
  const generated = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-writing");
  return { ...command, homes, engine, pack, project, settings, open, codexFile, generated };
}

const outsideNames = (preview: { profile: { outside: Array<{ label: string; names: string[] }> } }, label: string) =>
  preview.profile.outside.find((group) => group.label === label)?.names ?? [];

test("packdeck opens a profile in Claude Code from its command line and writes no agent settings", async (t) => {
  const { homes, project, settings, open, generated, engine, pack } = setup(t);
  const before = settings();

  const { status, stdout, stderr } = await open("claude");
  assert.equal(status, 0, stderr);
  const preview = JSON.parse(stdout);
  assert.deepEqual(preview.argv.slice(0, 2), ["claude", "--settings"]);
  assert.deepEqual(JSON.parse(preview.argv[2]), {
    extraKnownMarketplaces: { packdeck: { source: { source: "directory", path: path.join(homes.packdeck, "generated", "marketplace") } } },
    enabledPlugins: { "other@market": false, "pd-writing@packdeck": true },
    skillOverrides: { mine: "off" },
  });
  assert.deepEqual(settings(), before);
  assert.ok(fs.existsSync(path.join(generated, "skills", "alpha", "SKILL.md")));
  assert.deepEqual(outsideNames(preview, "Skills in this folder"), ["local"]);
  assert.ok(outsideNames(preview, "Instructions").includes(path.join(project, "CLAUDE.md")));

  // The pack's hook stays out until its yes, as when the profile is switched on.
  assert.equal(fs.existsSync(path.join(generated, "hooks", "hooks.json")), false);
  const hook = engine.hooks({ sourceKind: "library" }).find((item) => item.packId === pack.id)!;
  engine.allowPart(hook.id, hook.approvalHash!);
  assert.equal((await open("claude")).status, 0);
  assert.ok(fs.existsSync(path.join(generated, "hooks", "hooks.json")));
  assert.deepEqual(settings(), before);
});

test("packdeck opens a profile in Codex through a profile file it owns, and Restore removes it", async (t) => {
  const { home, settings, open, codexFile, engine } = setup(t);

  // Codex loads only a plugin it has installed, so without one nothing is written.
  const refused = await open("codex");
  assert.equal(refused.status, 4);
  assert.match(refused.stderr, /Turn writing on once/);
  assert.equal(fs.existsSync(codexFile), false);

  engine.on("writing");
  engine.off("writing");
  const before = settings();
  const { status, stdout, stderr } = await open("codex");
  assert.equal(status, 0, stderr);
  assert.deepEqual(JSON.parse(stdout).argv, ["codex", "--profile", "pd-writing"]);
  const written = fs.readFileSync(codexFile, "utf8");
  assert.ok(written.includes('[plugins."pd-writing@packdeck"]\nenabled = true\n'), written);
  assert.ok(written.includes('[plugins."other@market"]\nenabled = false\n'), written);
  assert.ok(written.includes(`[[skills.config]]\npath = '${path.join(home, ".codex", "skills", "notes", "SKILL.md")}'\nenabled = false\n`), written);
  assert.deepEqual(settings(), before);

  // The list Restore gives before it runs names the file and leaves it and Packdeck's record of it in place.
  const plan = engine.restorePlan();
  assert.ok(plan.changes.some((change) => change.group === "removed" && change.file === codexFile), JSON.stringify(plan.changes));
  assert.equal(fs.readFileSync(codexFile, "utf8"), written);

  // Restore removes installed Codex plugins with the agent's own commands, which only this engine has stand-ins for.
  engine.restore(false, { expect: plan.sha256 });
  assert.equal(fs.existsSync(codexFile), false);
});

test("Restore for Claude Code alone, or for switched-off items, leaves the Codex profile file", async (t) => {
  const { open, codexFile, engine } = setup(t);
  engine.on("writing");
  engine.off("writing");
  assert.equal((await open("codex")).status, 0);
  const written = fs.readFileSync(codexFile, "utf8");

  for (const scope of [{ kind: "agent", agent: "claude" }, { kind: "switched-off" }] as const) {
    const plan = engine.restorePlan(scope);
    assert.equal(plan.changes.some((change) => change.file === codexFile), false, `${scope.kind}: ${JSON.stringify(plan.changes)}`);
    engine.restore(false, { scope, expect: plan.sha256 });
    assert.equal(fs.readFileSync(codexFile, "utf8"), written, scope.kind);
  }

  engine.restore(false, { scope: { kind: "agent", agent: "codex" } });
  assert.equal(fs.existsSync(codexFile), false);
});

test("Restore offers Codex when a profile file is all Packdeck has left there", async (t) => {
  const { open, codexFile, engine } = setup(t);
  engine.on("writing");
  engine.off("writing");
  assert.equal((await open("codex")).status, 0);
  const written = fs.readFileSync(codexFile, "utf8");

  // A changed line keeps the file through a Restore; once the line is put back, the file is all that remains.
  fs.writeFileSync(codexFile, written.replace("enabled = true", "enabled = false"));
  engine.restore();
  fs.writeFileSync(codexFile, written);

  assert.ok(engine.restorePlan().agents?.includes("codex"), JSON.stringify(engine.restorePlan().agents));
  assert.equal(engine.restorePlan({ kind: "switched-off" }).untouched?.otherSettings, true);
  engine.restore(false, { scope: { kind: "agent", agent: "codex" } });
  assert.equal(fs.existsSync(codexFile), false);
});

// An off profile's edits publish nothing, so Codex's copy and the published plugin can agree and both be old.
test("Codex is refused while its copy is older than the profile, and opens once the profile has been on again", async (t) => {
  const { skill, engine, pack, open, codexFile } = setup(t);
  engine.on("writing");
  engine.off("writing");
  const refused = async (change: string) => {
    const { status, stderr } = await open("codex");
    assert.equal(status, 4, change);
    assert.match(stderr, /Turn writing on once/, change);
    assert.equal(fs.existsSync(codexFile), false, change);
  };
  const current = async (change: string) => {
    engine.on("writing");
    engine.off("writing");
    assert.equal((await open("codex")).status, 0, change);
    fs.rmSync(codexFile);
  };

  fs.appendFileSync(path.join(pack.skills[0].directory, "SKILL.md"), "\nNew words.\n");
  await refused("a skill's file was edited");
  await current("a skill's file was edited");

  skill("more-pack/skills/beta");
  engine.addToProfile("writing", engine.add(path.join(path.dirname(path.dirname(codexFile)), "more-pack"), []).id);
  await refused("a pack was added to the profile");
  await current("a pack was added to the profile");
});

test("packdeck leaves a Codex profile file it did not write", async (t) => {
  const { open, codexFile, engine } = setup(t);
  engine.on("writing");
  engine.off("writing");
  const theirs = 'model = "o5"\n';
  fs.writeFileSync(codexFile, theirs);

  const { status, stderr } = await open("codex");
  assert.equal(status, 4);
  assert.match(stderr, /Packdeck did not write/);
  engine.restore();
  assert.equal(fs.readFileSync(codexFile, "utf8"), theirs);
});

test("a Codex window switches off a plugin its settings name in another spelling, or a folder's settings turn on", async (t) => {
  const { write, open, codexFile, engine, settings } = setup(t);
  write(".codex/config.toml", 'model = "gpt-5.2-codex"\nplugins."dotted@market".enabled = true\n\n[plugins."other@market"]\nenabled = true\n');
  write("project/.codex/config.toml", 'plugins = { "folder@market" = { enabled = true } }\n');
  engine.on("writing");
  engine.off("writing");
  const before = settings();

  const { status, stdout, stderr } = await open("codex");
  assert.equal(status, 0, stderr);
  // Codex reads a trusted folder's settings over the profile file, and the command line over both.
  assert.deepEqual(JSON.parse(stdout).argv, ["codex", "--profile", "pd-writing", "-c", "plugins={'folder@market'={enabled=false}}"]);
  const written = fs.readFileSync(codexFile, "utf8");
  for (const id of ["dotted@market", "folder@market", "other@market"]) assert.ok(written.includes(`[plugins."${id}"]\nenabled = false\n`), written);
  assert.deepEqual(settings(), before);
});

test("a command the profile holds stays on in Claude Code when a personal skill of its name is switched off", async (t) => {
  const { write, open, engine } = setup(t);
  write(".claude/commands/mine.md", "Say hello.\n");
  const command = engine.commands().find((item) => item.sourceKind === "installed" && item.name === "mine")!;
  engine.addToProfile("writing", command.packId, undefined, undefined, { kind: "command", memberId: command.id });

  const { status, stdout, stderr } = await open("claude");
  assert.equal(status, 0, stderr);
  const preview = JSON.parse(stdout);
  assert.deepEqual(JSON.parse(preview.argv[2]).skillOverrides, {});
  assert.deepEqual(outsideNames(preview, "Skills that share a name with one in the profile"), ["mine"]);
});

// Seen with a signed-out Claude Code 2.1.358: it reads rules files, its built-in plugins and saved memory in every
// session, and a folder's AGENTS.md where no CLAUDE.md file applies.
test("a Claude Code window names the instructions and built-in parts it loads all the same", async (t) => {
  const { home, write, project, open } = setup(t);
  write("project/AGENTS.md", "Read this too.\n");
  write(".claude/rules/style.md", "Write short sentences.\n");
  const named = async () => {
    const preview = JSON.parse((await open("claude")).stdout);
    return { instructions: outsideNames(preview, "Instructions"), own: outsideNames(preview, "Claude Code's own") };
  };
  const rules = path.join(home, ".claude", "rules");

  const beside = await named();
  assert.ok(beside.instructions.includes(rules), beside.instructions.join("\n"));
  assert.equal(beside.instructions.includes(path.join(project, "AGENTS.md")), false);
  for (const part of ["built-in plugins", "saved memory"]) assert.ok(beside.own.includes(part), part);

  fs.rmSync(path.join(project, "CLAUDE.md"));
  assert.ok((await named()).instructions.includes(path.join(project, "AGENTS.md")));
});

test("a Claude Code window that cannot open writes none of the profile's plugin", (t) => {
  const { write, engine, project, homes, generated } = setup(t);
  write(".claude/settings.json", `${JSON.stringify({ extraKnownMarketplaces: { packdeck: { source: { source: "directory", path: project } } } })}\n`);
  fs.rmSync(path.join(homes.packdeck, "generated"), { recursive: true, force: true });

  assert.throws(() => engine.prepareProfileTerminal("writing", "claude", project), /another marketplace named packdeck/);
  assert.equal(fs.existsSync(generated), false);
});

// VISION.md: "Failures are named, never guessed". README.md: an empty folder Packdeck wrote in is left as it is until its
// files are back, as after a drive drops out.
test("an emptied Codex folder gets no window and keeps its profile file on record for Restore", async (t) => {
  const { home, open, codexFile, engine } = setup(t);
  engine.on("writing");
  engine.off("writing");
  assert.equal((await open("codex")).status, 0);
  const written = fs.readFileSync(codexFile, "utf8");
  // A changed line keeps the file through Restore, so that its record is all Packdeck has left in Codex's folder.
  fs.writeFileSync(codexFile, written.replace("enabled = false", "enabled = true"));
  assert.match(engine.restore().join("\n"), /a line it wrote there was changed/);

  const folder = path.join(home, ".codex");
  const putBack = dropOut(folder);
  const window = await open("codex");
  assert.equal(window.status, 4);
  assert.match(window.stderr, /Packdeck found .*\.codex empty, so it opened no window there/);
  assert.match(engine.restore().join("\n"), /Packdeck found .*\.codex empty, so it restored nothing there/);
  assert.deepEqual(fs.readdirSync(folder), []);
  putBack();

  fs.writeFileSync(codexFile, written);
  engine.restore();
  assert.equal(fs.existsSync(codexFile), false);
});

// Both agents load one generated plugin, which leaves out for each the skills it already has as its own.
test("a Claude Code window beside an emptied Codex folder gives Codex no second copy of its own skill", async (t) => {
  const { home, skill, engine, open, generated } = setup(t);
  skill("more-pack/skills/notes");
  engine.addToProfile("writing", engine.add(path.join(home, "more-pack"), []).id);
  engine.on("writing");
  const plugin = () => filesOf(generated);
  const before = plugin();

  const putBack = dropOut(path.join(home, ".codex"));
  const { status, stderr } = await open("claude");
  assert.equal(status, 0, stderr);
  assert.deepEqual(plugin(), before);
  putBack();
});

// The dialog takes its choice of agent from the preview, so a refusal for one agent still has to answer with one.
test("an emptied Claude Code folder blocks only its own window, with no command to run", (t) => {
  const { home, project, engine } = setup(t);
  engine.on("writing");
  engine.off("writing");
  const putBack = dropOut(path.join(home, ".claude"));
  const preview = (harness: "claude" | "codex") =>
    engine.previewTerminalLaunch({ target: { kind: "profile", name: "writing" }, harness, cwd: project, prompt: "Read the notes" });
  const claude = preview("claude");
  assert.match(claude.profile!.blocked!, /Packdeck found .*\.claude empty, so it opened no window there/);
  assert.deepEqual([claude.command, claude.canLaunch], ["", false]);
  assert.equal(preview("codex").profile!.blocked, null);
  putBack();
});

// A saved pack's skills name the Packdeck folder as it is set up, and the window writes to the folder it leads to.
test("a window keeps a switched-on profile's approved parts when the Packdeck folder is a link", async (t) => {
  const { engine, pack, open, generated } = setup(t, { linked: true });
  const hook = engine.hooks({ sourceKind: "library" }).find((item) => item.packId === pack.id)!;
  engine.allowPart(hook.id, hook.approvalHash!);
  engine.on("writing");
  const before = filesOf(generated);
  assert.ok(fs.existsSync(path.join(generated, "hooks", "hooks.json")));

  for (const agent of ["claude", "codex"]) {
    const { status, stderr } = await open(agent);
    assert.equal(status, 0, `${agent}: ${stderr}`);
    assert.deepEqual(filesOf(generated), before, agent);
  }
});

// A Gemini CLI file that cannot be read is left out of a switch, which goes on for the other agents.
test("a window opens beside a Gemini CLI settings file that cannot be read", async (t) => {
  const { home, open, engine } = setup(t);
  engine.on("writing");
  engine.off("writing");
  const settings = path.join(home, ".gemini", "settings.json");
  fs.mkdirSync(path.dirname(settings));
  try {
    fs.symlinkSync(settings, settings);
  } catch (error) {
    return t.skip(`this account cannot make file links: ${(error as NodeJS.ErrnoException).code}`);
  }

  for (const agent of ["claude", "codex"]) {
    const { status, stderr } = await open(agent);
    assert.equal(status, 0, `${agent}: ${stderr}`);
  }
});
// Codex 0.180.0 loads no hook from a ~/.codex/hooks.json it cannot parse as a whole, so the profile window
// leaves those hooks out of "Also loaded from outside the profile" while keeping valid files and ~/.codex/hooks/*.json.
test("a Codex window omits hooks from a refused ~/.codex/hooks.json while keeping valid files and hooks/ controls", async (t) => {
  const { write, open, engine } = setup(t);
  engine.on("writing");
  engine.off("writing");
  const g = (command: string) => ({ matcher: "Bash", hooks: [{ type: "command", command }] });

  const outsideHooks = async () => {
    const { status, stdout, stderr } = await open("codex");
    assert.equal(status, 0, stderr);
    return outsideNames(JSON.parse(stdout), "Hooks");
  };

  for (const [label, content] of [
    ["top-level $schema", JSON.stringify({ $schema: "https://example.com/hooks.json", hooks: { PreToolUse: [g("echo codex-guard")] } })],
    ["sibling hooks null", JSON.stringify({ hooks: { PreToolUse: [g("echo codex-guard"), { hooks: null }] } })],
    ["JSONC comment", `// comment\n${JSON.stringify({ hooks: { PreToolUse: [g("echo codex-guard")] } })}`],
  ] as const) {
    write(".codex/hooks.json", content);
    assert.deepEqual(await outsideHooks(), [], `refused file must list no Hooks (${label})`);
  }

  // Control: valid ~/.codex/hooks.json keeps its hooks in "Also loaded from outside the profile".
  write(".codex/hooks.json", JSON.stringify({ description: "Valid", hooks: { PreToolUse: [g("echo codex-valid")] } }));
  assert.deepEqual(await outsideHooks(), ["PreToolUse:Bash:echo codex-valid"]);

  // Control: ~/.codex/hooks/extra.json stays listed beside a refused ~/.codex/hooks.json.
  write(".codex/hooks.json", JSON.stringify({ $schema: "https://example.com/hooks.json", hooks: { PreToolUse: [g("echo codex-guard")] } }));
  write(".codex/hooks/extra.json", JSON.stringify({ hooks: { PreToolUse: [g("echo codex-extra")] } }));
  assert.deepEqual(await outsideHooks(), ["PreToolUse:Bash:echo codex-extra"]);
});

// Claude Code ignores settings hooks on unaccepted spellings of documented events in settings.json and
// settings.local.json, so the profile window omits them from "Also loaded from outside the profile" while keeping exact
// accepted and unknown events.
test("a Claude Code window omits ignored-event hooks in settings.json and settings.local.json while keeping exact and unknown events", async (t) => {
  const { write, open } = setup(t);
  const g = (command: string, matcher?: string) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command }] });

  write(".claude/settings.json", JSON.stringify({
    model: "opus",
    enabledPlugins: { "other@market": true },
    hooks: {
      Posttooluse: [g("echo ignored-wrong", "Edit")],
      post_tool_use: [g("echo ignored-snake", "Edit")],
      " PreToolUse ": [g("echo ignored-padded", "Bash")],
      PostToolUse: [g("echo exact-main", "Edit")],
      CustomEvent: [g("echo unknown-main")],
    },
  }));
  write(".claude/settings.local.json", JSON.stringify({
    hooks: {
      STOP: [g("echo ignored-stop")],
      Permissionrequest: [g("echo ignored-perm")],
      Stop: [g("echo exact-local")],
    },
  }));

  const { status, stdout, stderr } = await open("claude");
  assert.equal(status, 0, stderr);
  assert.deepEqual(
    outsideNames(JSON.parse(stdout), "Hooks").sort(),
    ["CustomEvent:*:echo unknown-main", "PostToolUse:Edit:echo exact-main", "Stop:*:echo exact-local"],
  );
});

test("an unreadable agent folder exits 1 for both printed launch-cmd --profile and --launch", { skip: readsEverything }, async (t) => {
  const { home, project, engine, packdeck } = setup(t);
  const before = engine.previewTerminalLaunch({
    target: { kind: "profile", name: "writing" },
    harness: "claude",
    cwd: project,
    prompt: "Read the notes",
  });
  const claudeDir = path.join(home, ".claude");
  const reopen = denyRead(claudeDir);
  try {
    const printedPlain = await packdeck("launch-cmd", "--profile", "writing", "--harness", "claude", "--cwd", project);
    assert.equal(printedPlain.status, 1, printedPlain.stderr);
    assert.equal(printedPlain.stdout, "");
    assert.match(printedPlain.stderr, /Packdeck could not open .*\.claude/);

    const printedJson = await packdeck("launch-cmd", "--profile", "writing", "--harness", "claude", "--cwd", project, "--json");
    assert.equal(printedJson.status, 1, printedJson.stderr);
    assert.equal(printedJson.stdout, "");
    const printedErr = JSON.parse(printedJson.stderr) as { ok: boolean; error: { code: string; exitCode: number; message: string } };
    assert.equal(printedErr.ok, false);
    assert.equal(printedErr.error.code, "RUNTIME_ERROR");
    assert.equal(printedErr.error.exitCode, 1);
    assert.equal(printedErr.error.message, printedPlain.stderr);

    const launchPlain = await packdeck(
      "launch-cmd",
      "--profile",
      "writing",
      "--harness",
      "claude",
      "--cwd",
      project,
      "--launch",
      "--preview-hash",
      before.previewHash,
    );
    assert.equal(launchPlain.status, 1, launchPlain.stderr);
    assert.equal(launchPlain.stdout, "");
    assert.match(launchPlain.stderr, /Packdeck could not open .*\.claude/);

    const launchJson = await packdeck(
      "launch-cmd",
      "--profile",
      "writing",
      "--harness",
      "claude",
      "--cwd",
      project,
      "--launch",
      "--preview-hash",
      before.previewHash,
      "--json",
    );
    assert.equal(launchJson.status, 1, launchJson.stderr);
    assert.equal(launchJson.stdout, "");
    const launchErr = JSON.parse(launchJson.stderr) as { ok: boolean; error: { code: string; exitCode: number; message: string } };
    assert.equal(launchErr.ok, false);
    assert.equal(launchErr.error.code, "RUNTIME_ERROR");
    assert.equal(launchErr.error.exitCode, 1);
    assert.equal(launchErr.error.message, launchPlain.stderr);
  } finally {
    reopen();
  }
});
