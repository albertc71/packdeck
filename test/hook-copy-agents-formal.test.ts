// Which agents a hook without a current yes is still active for. The ask: "The Hooks view marks a withdrawn hook as still
// active only for the agent whose old copy holds it".
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

const toolkit = fileURLToPath(new URL("fixtures/toolkit/", import.meta.url));
const AGENTS = ["claude", "codex", "antigravity", "grok"];

// The rule, in 64 cases: a hook whose yes was taken back, or whose files changed since its yes, with a copy that still
// holds it in every combination of the five places Packdeck looks in. An agent is marked still active exactly when a copy
// it loads holds the hook, and otherwise shows the hook's own status. Source for Claude Code's cache marking no agent: the
// choice made when that copy was first named, to show the hook's own status and name the copy on its page.
for (const [why, own] of [["whose yes was taken back", "needs-yes"], ["changed since its yes", "changed"]] as const) test(`a hook ${why} is still active only for the agents whose own copy holds it`, (t) => {
  const root = scratchFolder(t, "packdeck-hook-copy-agents-");
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const format = () => engine.hooks({ sourceKind: "library" }).find((hook) => hook.name === "hook on PostToolUse matching Edit|Write")!;
  engine.allowPart(format().id, format().approvalHash!);
  engine.on("Work");
  const generated = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const [held, clean] = ["held", "clean"].map((name) => path.join(root, name));
  fs.cpSync(generated, held, { recursive: true });
  if (own === "needs-yes") engine.denyPart(format().id);
  else {
    fs.appendFileSync(path.join(homes.packdeck, "library", pack.id, "files", "hooks", "format.js"), "// changed\n");
    engine.on("Work");
  }
  fs.cpSync(generated, clean, { recursive: true });
  const declares = (folder: string) => fs.readFileSync(path.join(folder, "hooks", "hooks.json"), "utf8").includes("format.js");
  assert.deepEqual([declares(held), fs.existsSync(path.join(clean, "hooks", "hooks.json")) && declares(clean)], [true, false]);

  const PLACES = [
    { agent: "claude", folder: generated },
    { agent: "codex", folder: path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work", "0.0.0") },
    { agent: "antigravity", folder: path.join(homes.gemini, "plugins", "pd-work") },
    { agent: "grok", folder: path.join(homes.grok, "plugins", "pd-work") },
    { agent: null, folder: path.join(homes.claude, "plugins", "cache", "packdeck", "pd-work", "0.0.0") },
  ];
  for (let which = 0; which < 2 ** PLACES.length; which++) {
    const holding = PLACES.filter((_, index) => which & (2 ** index));
    for (const place of PLACES) {
      fs.rmSync(place.folder, { recursive: true, force: true });
      if (holding.includes(place)) fs.cpSync(held, place.folder, { recursive: true });
      else if (place.folder === generated) fs.cpSync(clean, generated, { recursive: true });
    }
    const active = holding.flatMap(({ agent }) => agent ?? []);
    const hook = format();
    const at = holding.map(({ folder }) => path.relative(root, folder)).join(", ") || "no place";
    assert.deepEqual(hook.states.map(({ harness, status }) => [harness, status]), AGENTS.map((agent) => [agent, active.includes(agent) ? "still-active" : own]), at);
    assert.equal(hook.approvalStatus, active.length > 0 ? "still-active" : own, at);
  }
});
