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
import { commandHome } from "./command-home.ts";

function setup(t: TestContext) {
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
  const { home, packdeck, settings, open, codexFile, engine } = setup(t);

  // Codex loads only a plugin it has installed, so without one nothing is written.
  const refused = await open("codex");
  assert.equal(refused.status, 1);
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
  assert.ok(written.includes(`[[skills.config]]\npath = ${JSON.stringify(path.join(home, ".codex", "skills", "notes", "SKILL.md"))}\nenabled = false\n`), written);
  assert.deepEqual(settings(), before);

  assert.equal((await packdeck("restore")).status, 0);
  assert.equal(fs.existsSync(codexFile), false);
});

test("packdeck leaves a Codex profile file it did not write", async (t) => {
  const { packdeck, open, codexFile, engine } = setup(t);
  engine.on("writing");
  engine.off("writing");
  const theirs = 'model = "o5"\n';
  fs.writeFileSync(codexFile, theirs);

  const { status, stderr } = await open("codex");
  assert.equal(status, 1);
  assert.match(stderr, /Packdeck did not write/);
  assert.equal((await packdeck("restore")).status, 0);
  assert.equal(fs.readFileSync(codexFile, "utf8"), theirs);
});
