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
        assert.equal(status, 1, context);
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
  assert.equal(status, 1, stderr);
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

// VISION.md: a hand edit wins even after a switch starts. Change the settings on disk at the last write,
// after the earlier file moves, so the settings writer itself refuses and the command has to undo them.
test("a hand edit during a named switch survives and earlier moves are put back in either direction", async (t) => {
  const { home, switchOk } = await setup(t);
  const homes = homesFromEnv(process.env, home);
  const config = path.join(home, ".grok/config.toml");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false,
    beforeWrite: (file) => { if (file === config) fs.appendFileSync(file, "# Hand edit\n"); },
  });
  for (const enabled of [false, true]) {
    if (enabled) await switchOk("off", review, native);
    const before = fs.existsSync(config) ? fs.readFileSync(config, "utf8") : "";
    assert.throws(() => engine.toggleAgentsMany([review, native].map((id) => ({ id, enabled })), "named"),
      (error: Error) => error.message.includes(native) && error.message.includes("changed while Packdeck was reading it"));
    assert.equal(fs.readFileSync(config, "utf8"), `${before}# Hand edit\n`);
    assert.equal(fs.existsSync(path.join(home, ".codex/agents/review.md")), !enabled);
    assert.equal(engine.agents().find((agent) => agent.id === review)?.quarantined, enabled);
  }
});

test("an unsafe Grok settings edit cannot leave a file switched off", async (t) => {
  const { packdeck, files, write } = await setup(t);
  write(".grok/config.toml", "[subagents]\ntoggle.check = true\n");
  const before = files();
  const { status, stderr } = await packdeck("agents", "off", review, native);
  assert.deepEqual(files(), before);
  assert.equal(status, 1, stderr);
  assert.ok(stderr.includes(native) && stderr.includes("cannot safely edit"), stderr);
  assert.match(stderr, /nothing was switched$/);
});
