// Intent: a report that packdeck pack, hooks, agents, mcp, commands, on, off, profile add and restore passed over a flag
// they did not know, exited 0 and did more than was asked: --agent codex switched an item for every agent, a mistyped
// --skill added the whole pack, and restore --dry-run restored before restore took that flag. Such a flag must stop the
// command, be named and change nothing, and the flags README.md lists must still do what they say.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { commandHome } from "./command-home.ts";

// A home with one installed skill, hook, subagent, tool server and command for Claude Code, more for Codex and Grok
// Build, and a library pack that holds one of each.
function setup(t: TestContext) {
  const command = commandHome(t, "packdeck-switch-flags-");
  const { home, write, skill, packdeck } = command;
  skill(".agents/skills/tidy");
  write(".claude/settings.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo done" }] }] } }));
  write(".claude/agents/reviewer.md", "---\nname: reviewer\ndescription: Reviews code.\n---\nReview the change.\n");
  write(".claude/commands/ship.md", "---\ndescription: Ship it\n---\nShip the change.\n");
  write(".claude.json", JSON.stringify({ mcpServers: { notes: { command: "node", args: ["notes.mjs"] } } }));
  write(".codex/agents/coder.toml", 'name = "coder"\ndescription = "Writes code."\ndeveloper_instructions = "Write the change."\n');
  write(".codex/config.toml", '[mcp_servers.docs]\nurl = "https://docs.example.com/mcp"\n');
  write(".codex/hooks.json", JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo checked" }] }] } }));
  write(".grok/personas/critic.toml", 'name = "critic"\ndescription = "Finds faults."\ninstructions = "Find faults."\n');
  skill("team-pack/skills/alpha");
  skill("team-pack/skills/beta");
  write("team-pack/.claude-plugin/plugin.json", JSON.stringify({ name: "team-pack", version: "1.0.0", description: "Team" }));
  write("team-pack/hooks/hooks.json", JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo team" }] }] } }));
  write("team-pack/agents/planner.md", "---\nname: planner\ndescription: Plans.\n---\nPlan the change.\n");
  write("team-pack/commands/release.md", "---\ndescription: Release it\n---\nRelease the change.\n");
  write("team-pack/.mcp.json", JSON.stringify({ mcpServers: { tracker: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/tracker.mjs"] } } }));
  write("team-pack/tracker.mjs", "process.exit(0);\n");
  const run = async (...words: string[]) => {
    const result = await packdeck(...words);
    assert.equal(result.status, 0, `${words.join(" ")}: ${result.stderr}`);
    return result;
  };
  const json = async (...words: string[]) => JSON.parse((await run(...words, "--json")).stdout);
  return {
    ...command, run, json,
    addPack: async () => {
      for (const words of [["scan"], ["add", path.join(home, "team-pack")], ["profile", "create", "work"]]) await run(...words);
    },
    // The id packdeck lists for the one item of this kind that has this name, or for a hook this event.
    idOf: async (kind: string, name: string) => {
      const found = (await json(kind, "list")).filter((item: { name?: string; event?: string }) => (kind === "hooks" ? item.event : item.name) === name);
      assert.equal(found.length, 1, `${kind} ${name}`);
      return found[0].id as string;
    },
  };
}

// The flags README.md gives each form, and the two profile add reads for any kind of member.
const LISTS = { hooks: ["--harness", "--source", "--event"], agents: ["--harness", "--source", "--kind"], mcp: ["--harness", "--source", "--transport"], commands: ["--harness", "--source"] };
const FORMS: Record<string, string[]> = {
  ...LISTS,
  "hooks list": LISTS.hooks, "agents list": LISTS.agents, "mcp list": LISTS.mcp, "commands list": LISTS.commands,
  "hooks on": ["--harness"], "agents on": ["--harness"], "mcp on": ["--harness"], "commands on": [], "pack on": [], on: [],
  "hooks off": ["--harness"], "agents off": ["--harness"], "mcp off": ["--harness"], "commands off": [], "pack off": [], off: [],
  "hooks read": [], "agents read": [], "mcp read": [], "commands read": [],
  "profile add": ["--pack", "--skill", "--hook", "--agent", "--mcp", "--command", "--kind", "--member"],
  restore: ["--dry-run", "--hash", "--agent", "--switched-off"], pack: [],
};
const UNKNOWN = ["--dry-run", "--unknown", "-harness", "--harness=codex"];

// Bounded check of one rule: whatever words follow these commands, a flag they do not know stops them, is the one named,
// and nothing on disk changes. Every line of up to three words is run after each form. One of the words names a real item,
// so a command that passed over the flag would switch it.
test("the switch commands refuse a flag they do not know wherever it stands, name it and change nothing", async (t) => {
  const { packdeck, files, run, addPack, idOf } = setup(t);
  await addPack();
  await run("skill", "off", "tidy");
  const items: Record<string, string> = {
    hooks: await idOf("hooks", "Stop"), agents: await idOf("agents", "reviewer"), mcp: await idOf("mcp", "notes"),
    commands: await idOf("commands", "ship"), pack: "installed:agents", profile: "work", on: "work", off: "work", restore: "work",
  };
  const before = files();
  let refused = 0;
  let expected = 0;
  for (const [form, flags] of Object.entries(FORMS)) {
    const [command] = form.split(" ");
    const known = [items[command], "codex", ...flags];
    const unknownWords = UNKNOWN.filter((word) => !flags.includes(word));
    const words = [...known, ...unknownWords];
    // hooks <word> and pack <word> ask for an action of that name, so after either alone the first word is a flag.
    const alone = form in LISTS || form === "pack";
    let lines: string[][] = [[]];
    for (let length = 1; length <= 3; length += 1) {
      lines = lines.flatMap((line) => words.slice(alone && length === 1 ? 2 : 0).map((word) => [...line, word]));
      expected += (words.length - (alone ? 2 : 0)) * words.length ** (length - 1) - (known.length - (alone ? 2 : 0)) * known.length ** (length - 1);
      for (const line of lines) {
        const unknown = line.find((word) => unknownWords.includes(word));
        if (!unknown) continue;
        const result = await packdeck(...form.split(" "), ...line);
        const said = `packdeck ${form} ${line.join(" ")}`;
        assert.equal(result.status, 64, said);
        const named = unknown === "--harness=codex" && flags.includes("--harness") ? "--harness takes its value as the next argument" : `${form} does not take ${unknown};`;
        assert.ok(result.stderr.startsWith(named), `${said}: ${result.stderr}`);
        assert.equal(result.stdout, "", said);
        refused += 1;
      }
    }
    assert.deepEqual(files(), before, form);
  }
  assert.equal(refused, expected);
});

test("a switch command refuses an unknown flag, or one without its value, before it makes a folder of its own", async (t) => {
  const { home, packdeck } = setup(t);
  const forms: Array<[string, string]> = [
    ["pack off installed:agents --agent codex", "pack off does not take --agent; its only flag is --json"],
    ["pack --dry-run off installed:agents", "pack does not take --dry-run; use pack on or pack off"],
    ["hooks off some-hook --agent codex", "hooks off does not take --agent; use --harness"],
    ["hooks --agent codex off some-hook", "hooks does not take --agent; use --harness, --source or --event"],
    ["agents off reviewer --agent codex", "agents off does not take --agent; use --harness"],
    ["mcp off notes --agent codex", "mcp off does not take --agent; use --harness"],
    ["commands off ship --agent codex", "commands off does not take --agent; its only flag is --json"],
    ["on work --dry-run", "on does not take --dry-run; its only flag is --json"],
    ["off work --dry-run", "off does not take --dry-run; its only flag is --json"],
    ["off work --anyway", "off does not take --anyway; its only flag is --json"],
    ["profile add work --pack team-pack --skil alpha", "profile add does not take --skil; use --pack, --skill, --hook, --agent, --mcp, --command, --kind or --member"],
    ["restore --dry-runs", "restore does not take --dry-runs; use --dry-run, --hash, --agent or --switched-off"],
    ["restore --hash", "--hash needs a value"],
    ["hooks off some-hook --harness", "--harness needs a value"],
    ["agents off reviewer --harness ", "--harness needs a value"],
    ["profile add work --pack team-pack --skill", "--skill needs a value"],
    ["profile add work --hook --pack team-pack", "--hook needs a value"],
  ];
  for (const [line, message] of forms) {
    assert.deepEqual(await packdeck(...line.split(" ")), { status: 64, stdout: "", stderr: message }, line);
  }
  assert.equal(fs.existsSync(path.join(home, ".packdeck")), false);
});

test("the flags README.md lists for the switch commands still pick what they name", async (t) => {
  const { packdeck, files, run, json, addPack, idOf } = setup(t);
  await addPack();
  const lists: Array<[string, string[]]> = [
    ["hooks --harness codex", ["PreToolUse", "SessionStart"]],
    ["hooks list --source library", ["SessionStart"]],
    ["hooks --event Stop", ["Stop"]],
    ["agents --harness codex", ["coder"]],
    ["agents list --source library", ["planner"]],
    ["agents --kind persona", ["critic"]],
    ["mcp --harness claude", ["notes", "tracker"]],
    ["mcp list --source library", ["tracker"]],
    ["mcp --transport http", ["docs"]],
    ["commands --harness codex", []],
    ["commands list --source library", ["release"]],
  ];
  for (const [line, names] of lists) {
    const found = await json(...line.split(" "));
    assert.deepEqual(found.map((item: { name: string; event?: string }) => line.startsWith("hooks") ? item.event : item.name).sort(), names, line);
  }

  const members: Array<[string, Record<string, string>]> = [
    ["--pack team-pack --skill alpha", { skillName: "alpha" }],
    [`--hook ${await idOf("hooks", "SessionStart")}`, { kind: "hook", memberName: "hook on SessionStart" }],
    ["--agent planner", { kind: "agent", memberName: "planner" }],
    ["--mcp tracker", { kind: "mcp", memberName: "tracker" }],
    ["--command release", { kind: "command", memberName: "release" }],
  ];
  for (const [index, [flags, member]] of members.entries()) {
    const added = (await json("profile", "add", "work", ...flags.split(" "))).members;
    assert.equal(added.length, index + 1, flags);
    const { memberId: _, ...last } = added.at(-1);
    assert.deepEqual(last, { packId: "team-pack", ...member }, flags);
  }
  await run("profile", "create", "drafts");
  assert.equal((await json("profile", "add", "drafts", "--kind", "command", "--member", "release")).members[0].memberName, "release");

  const [hook, codexHook, agent, server, shipped] = [await idOf("hooks", "Stop"), await idOf("hooks", "PreToolUse"), await idOf("agents", "reviewer"), await idOf("mcp", "notes"), await idOf("commands", "ship")];
  const theirs = () => new Map(files().filter(([file]) => !file!.startsWith(".packdeck")) as Array<[string, string | null]>);
  const start = theirs();
  const switches: Array<[string[], string[]]> = [
    [["agents", "off", agent, "--harness", "grok"], [".grok/config.toml"]],
    [["agents", "on", "--harness", "grok", agent], [".grok/config.toml"]],
    [["hooks", "off", hook, codexHook], [".claude/settings.json", ".codex/hooks.json"]],
    [["hooks", "on", codexHook, "--harness", "codex"], [".codex/hooks.json"]],
    [["mcp", "off", server, "--harness", "claude"], [".claude.json"]],
    [["commands", "off", shipped], [".claude/commands/ship.md"]],
  ];
  for (const [words, changed] of switches) {
    const before = theirs();
    await run(...words);
    const after = theirs();
    const differ = [...new Set([...before.keys(), ...after.keys()])].filter((file) => before.get(file) !== after.get(file));
    assert.deepEqual(differ.map((file) => file.replaceAll("\\", "/")).sort(), changed, words.join(" "));
  }
  await run("restore");
  assert.deepEqual(theirs(), start, "restore");
  assert.equal((await packdeck("hooks", "off", hook, "--harness", "codex")).stderr, `hook ${hook} does not apply to harness codex`);
});
