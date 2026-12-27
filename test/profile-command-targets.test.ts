// Plugin parts: a profile gives commands to Claude Code and the Grok Build terminal, and offers them to Codex as skills.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { compatibilityFor } from "../src/compatibility.ts";
import { openEngine } from "../src/engine.ts";
import { agentName } from "../src/harness-registry.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

test("draft command delivery is independent of the other parts in the pack", () => {
  const others = ["skills", "agents", "hooks", "mcpServers", "lspServers"];
  for (let mask = 0; mask < 2 ** others.length; mask++) {
    const parts = ["commands", ...others.filter((_, i) => mask & (1 << i))];
    for (const inText of parts.includes("skills") ? [[], ["hooks"]] : [[]]) {
      const { agents } = compatibilityFor(parts, inText);
      const where = JSON.stringify({ parts, inText });
      const delivery = agents.flatMap(({ agent, parts }) => parts
        .filter((row) => row.part === "commands" && row.throughPackdeck)
        .map((row) => [agent, row.support]));
      assert.deepEqual(Object.fromEntries(delivery), { claude: "loads", codex: "as-skill", grok: "loads" }, where);
      // A language server stays out of the profile, and only Claude Code runs a skill's own hooks.
      const grok = agents.find((row) => row.agent === "grok")!;
      assert.equal(grok.worksThroughPackdeck, parts.includes("lspServers") || inText.length ? "partial" : "yes", where);
    }
  }
});

test("a library command shares the Grok terminal with a same-name skill and lists its Codex translation only in parts", (t) => {
  const root = scratchFolder(t, "packdeck-command-targets-");
  const homes = defaultHomes(root);
  const skill = path.join(homes.grok!, "skills", "commit");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: commit\ndescription: Review a commit before pushing.\n---\nCheck the staged diff for missing tests.\n");
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const pack = engine.add(path.join(import.meta.dirname, "fixtures", "toolkit"));
  engine.scan();
  const commands = engine.commands({ sourceKind: "library" });
  const commit = commands.find((cmd) => cmd.name === "commit")!;
  assert.deepEqual(commit.skillCollision?.harnesses, ["grok"]);
  assert.deepEqual(commands.filter((cmd) => cmd.skillCollision).map((cmd) => cmd.name), ["commit"]);
  assert.deepEqual(engine.readCommand(commit.id).command.harnesses, ["claude", "grok"]);

  engine.createProfile("Review");
  engine.addToProfile("Review", pack.id, undefined, undefined, { kind: "command", memberId: commit.id });
  const [part] = engine.parts("Review");
  assert.equal(part.kind, "command");
  assert.deepEqual(part.loadedBy, [agentName("claude"), "Codex as a skill", agentName("grok")]);
});
