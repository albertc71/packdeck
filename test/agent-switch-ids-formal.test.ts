// Intent: agents off moved a subagent before refusing one defined inline, and agents on put it back before
// refusing a different harness. As for skill on and off, a refused list must name each reason and switch none.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { homesFromEnv } from "../src/paths.ts";
import { commandHome } from "./command-home.ts";

const review = "codex:agent:agents/review.md";
const audit = "codex:agent:agents/audit.md";
const planner = "codex:inline-agent:planner";
const build = "claude:agent:agents/build.md";
const missing = "codex:agent:agents/old.md";
const native = "grok:agent:agents/check.md";

async function setup(t: TestContext) {
  const command = commandHome(t, "packdeck-agent-ids-");
  const { write, packdeck } = command;
  write(".codex/agents/review.md", "Review the diff.\n");
  write(".codex/agents/audit.md", "Check dependencies.\n");
  write(".codex/config.toml", '[agents.planner]\nmodel = "o3"\n');
  write(".claude/agents/build.md", "Build the project.\n");
  write(".grok/agents/check.md", "Run the tests.\n");
  const listed = await packdeck("agents");
  assert.equal(listed.status, 0, listed.stderr);
  const switchOk = async (...args: string[]) => {
    const result = await packdeck("agents", ...args);
    assert.equal(result.status, 0, result.stderr);
  };
  return { ...command, switchOk };
}

test("every refused pair of agent ids names all the reasons and leaves every file alone in either order", async (t) => {
  const { packdeck, files, switchOk, home, skill, write } = await setup(t);
  skill("team-pack/skills/release");
  write("team-pack/.claude-plugin/plugin.json", JSON.stringify({ name: "team-pack", version: "1.0.0" }));
  write("team-pack/agents/publish.md", "Prepare the release.\n");
  const added = await packdeck("add", path.join(home, "team-pack"));
  assert.equal(added.status, 0, added.stderr);
  const library = "library:team-pack:agent:publish.md";
  for (const action of ["off", "on"]) {
    if (action === "on") await switchOk("off", review, native);
    const before = files();
    for (const flags of [[], ["--harness", "codex"]]) {
      const ids = [review, planner, build, missing, native, library];
      const why = new Map([[missing, "no agent found"], [library, "controlled through profiles"]]);
      if (action === "off") why.set(planner, "inline in Codex config.toml");
      if (flags.length) for (const id of [build, native]) why.set(id, "is not loaded by codex");
      for (const first of ids) for (const second of ids) {
        const refused = [...new Set([first, second])].filter((id) => why.has(id));
        if (!refused.length) continue;
        const args = ["agents", action, first, second, ...flags];
        const { status, stderr, stdout } = await packdeck(...args);
        const context = `${args.join(" ")}: ${stderr}`;
        assert.deepEqual(files(), before, context);
        assert.equal(status, refused.every((id) => id === missing) ? 3 : 4, context);
        assert.equal(stdout, "", context);
        assert.match(stderr, /; nothing was switched$/, context);
        const reasons = stderr.split("; ");
        for (const id of refused) assert.ok(reasons.some((line) => line.includes(id) && line.includes(why.get(id)!)), context);
        for (const id of ids.filter((item) => !refused.includes(item))) assert.ok(!stderr.includes(id), context);
      }
    }
  }
});

test("a changed saved subagent or an occupied destination stops the other moves and native settings edits", async (t) => {
  const { packdeck, files, switchOk, write } = await setup(t);
  await switchOk("off", review, audit, native);
  write(".packdeck/disabled/agents/codex/agents/audit.md", "Changed while off.\n");
  write(".codex/agents/review.md", "New local copy.\n");
  const before = files();
  const { status, stderr } = await packdeck("agents", "on", native, review, audit);
  assert.deepEqual(files(), before);
  assert.equal(status, 5, stderr);
  assert.ok(stderr.includes(review) && stderr.includes("already exists"), stderr);
  assert.ok(stderr.includes(audit) && stderr.includes("SHA-256"), stderr);
  assert.match(stderr, /nothing was switched$/);
});

test("an agent that already has the requested state does not stop its neighbors", async (t) => {
  const { home, switchOk, packdeck } = await setup(t);
  const present = (name: string) => fs.existsSync(path.join(home, ".codex/agents", `${name}.md`));
  await switchOk("off", review);
  await switchOk("off", review, audit, audit, native);
  assert.deepEqual([present("review"), present("audit")], [false, false]);
  assert.match((await packdeck("agents")).stdout, /check\.md +\[grok:off-packdeck\]/);
  await switchOk("on", planner, audit, review, review, native);
  assert.deepEqual([present("review"), present("audit")], [true, true]);
  assert.match((await packdeck("agents")).stdout, /check\.md +\[grok:on\]/);
});

// VISION.md: a hand edit wins even after a switch starts, and a switch that fails part way is undone. Change the settings
// just before each write of them in turn, after the file and link moves, so the settings writer itself refuses.
test("a hand edit during a named switch survives and every earlier move is put back in either direction", async (t) => {
  const { home, switchOk, write } = await setup(t);
  const homes = homesFromEnv(process.env, home);
  const config = path.join(home, ".grok/config.toml");
  write(".grok/agents/tests.md", "Run the slow tests.\n");
  write("shared/reviewer/agent.md", "Review the design.\n");
  const linked = path.join(homes.gemini, "agents/reviewer");
  fs.mkdirSync(path.dirname(linked), { recursive: true });
  const shared = path.join(home, "shared/reviewer");
  fs.symlinkSync(process.platform === "win32" ? shared : path.relative(path.dirname(linked), shared), linked, "junction");
  const link = fs.readlinkSync(linked);
  const ids = [review, "gemini:agent:agents/reviewer", native, "grok:agent:agents/tests.md"];
  let left = 0; // Writes of the settings until the hand edit.
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false,
    beforeWrite: (file) => { if (file === config && --left === 0) fs.appendFileSync(file, "# Hand edit\n"); },
  });
  const on = () => {
    const agents = engine.agents();
    return ids.map((id) => agents.find((agent) => agent.id === id)!.states.every((state) => state.status === "on"));
  };
  for (const enabled of [false, true]) for (const turn of [1, 2]) {
    await switchOk(enabled ? "off" : "on", ...ids);
    const before = fs.existsSync(config) ? fs.readFileSync(config, "utf8") : "";
    left = turn;
    const change = () => engine.toggleAgentsMany(ids.map((id) => ({ id, enabled })), "named");
    if (turn === 1) {
      assert.throws(change, (error: Error) => error.message.includes(native) && error.message.includes("changed while Packdeck was reading it"));
      assert.equal(fs.readFileSync(config, "utf8"), `${before}# Hand edit\n`);
      assert.deepEqual(on(), ids.map(() => !enabled));
      if (!enabled) assert.equal(fs.readlinkSync(linked), link);
    } else {
      // The settings take one write however many ids need them, so no hand edit can come between two of the ids.
      change();
      assert.deepEqual(on(), ids.map(() => enabled));
    }
  }
});

// README: an id already in the requested state does not stop the others, so it needs no write to a linked settings file.
test("linked Grok settings stop only the ids that need a write",
  { skip: process.platform === "win32" && "Windows lets only some accounts make a link to a file" }, async (t) => {
  const { home, packdeck, files, switchOk, write } = await setup(t);
  write("dotfiles/grok.toml", "[subagents.toggle]\ntests = false\n");
  fs.symlinkSync(path.join(home, "dotfiles/grok.toml"), path.join(home, ".grok/config.toml"));
  await switchOk("off", review);
  await switchOk("on", native, review);
  assert.equal(fs.existsSync(path.join(home, ".codex/agents/review.md")), true);
  const before = files();
  const { status, stderr } = await packdeck("agents", "off", review, native);
  assert.deepEqual(files(), before);
  assert.equal(status, 4);
  assert.ok(stderr.startsWith(`${native} cannot be switched: `) && stderr.endsWith("; nothing was switched"), stderr);
});

// VISION.md: failures are named, never guessed. The list shows a subagent as on when its settings cannot be read, which
// does not tell that it is on.
test("a Grok subagent whose settings cannot be read is not taken as already on", async (t) => {
  const { home, packdeck, files, switchOk } = await setup(t);
  await switchOk("off", review);
  fs.mkdirSync(path.join(home, ".grok/config.toml"));
  const before = files();
  const { status, stderr } = await packdeck("agents", "on", native, review);
  assert.deepEqual(files(), before);
  assert.equal(status, 1);
  assert.ok(stderr.startsWith(`${native} cannot be switched: `) && stderr.endsWith("; nothing was switched"), stderr);
});

test("several Grok ids switch together when Packdeck's own folder is reached through a link", async (t) => {
  const { home, packdeck, switchOk, write } = await setup(t);
  write(".grok/agents/tests.md", "Run the slow tests.\n");
  const ids = [native, "grok:agent:agents/tests.md"];
  fs.mkdirSync(path.join(home, "synced"));
  fs.symlinkSync(path.join(home, "synced"), path.join(home, "deck"), "junction");
  process.env.PACKDECK_HOME = path.join(home, "deck");
  for (const [action, shown] of [["off", "off-packdeck"], ["on", "on"]]) {
    await switchOk(action, ...ids);
    const { stdout } = await packdeck("agents");
    for (const id of ids) assert.ok(stdout.includes(`${id}  [grok:${shown}]`), stdout);
  }
});

test("an unsafe Grok settings edit cannot leave a file switched off", async (t) => {
  const { packdeck, files, write } = await setup(t);
  write(".grok/config.toml", "[subagents]\ntoggle.check = true\n");
  const before = files();
  const { status, stderr } = await packdeck("agents", "off", review, native);
  assert.deepEqual(files(), before);
  assert.equal(status, 4, stderr);
  assert.ok(stderr.includes(native) && stderr.includes("cannot safely edit"), stderr);
  assert.match(stderr, /nothing was switched$/);
});
