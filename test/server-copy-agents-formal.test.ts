// Which agents a tool server without a current yes is still active for. The ask: "The who-has-what table marks a tool
// server whose yes was taken back as still active only for the agent whose copy still holds it".
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

const toolkit = fileURLToPath(new URL("fixtures/toolkit/", import.meta.url));
const byAgent = (rows: [string, string][]) => Object.fromEntries([...rows].sort(([a], [b]) => a.localeCompare(b)));

// The rule, in 96 cases: a tool server whose yes was taken back, whose files changed since its yes, or whose changed files
// have a new yes, with an old copy in every combination of the five places Packdeck looks in. An agent is marked still
// active exactly when a copy it loads holds the old server, and otherwise shows the server's own status. Antigravity, which
// Packdeck writes no tool server for, is listed exactly when its own copy holds one: that copy would otherwise be shown
// beside no agent. An installed server of the same name is a duplicate load only in an agent that loads the pack's too.
// Source for Claude Code's cache marking no agent: the choice made when that copy was first named, to show the part's own
// status and name the copy on its page.
for (const [why, own] of [["whose yes was taken back", "needs-yes"], ["changed since its yes", "changed"], ["changed and approved again", "allowed"]] as const) test(`a tool server ${why} is still active only for the agents whose own copy holds the old one`, (t) => {
  const root = scratchFolder(t, "packdeck-server-copy-agents-");
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root] });
  const pack = engine.add(toolkit);
  engine.createProfile("Work");
  engine.addToProfile("Work", pack.id);
  const servers = () => engine.mcpServers().filter((server) => server.name === "notes");
  const notes = () => servers().find((server) => server.sourceKind === "library")!;
  engine.allowPart(notes().id, notes().approvalHash!);
  engine.on("Work");
  const generated = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work");
  const [held, clean] = ["held", "clean"].map((name) => path.join(root, name));
  fs.cpSync(generated, held, { recursive: true });
  const old = notes().approvalHash!;
  if (own === "needs-yes") engine.denyPart(notes().id);
  else {
    fs.appendFileSync(path.join(homes.packdeck, "library", pack.id, "files", "servers", "notes.js"), "// changed\n");
    engine.on("Work");
    if (own === "allowed") engine.allowPart(notes().id, notes().approvalHash!);
  }
  fs.cpSync(generated, clean, { recursive: true });
  // With no part approved the plugin has no list of parts at all.
  const holdsOld = (folder: string) => fs.existsSync(path.join(folder, ".packdeck-parts.json")) && fs.readFileSync(path.join(folder, ".packdeck-parts.json"), "utf8").includes(old);
  assert.deepEqual([holdsOld(held), holdsOld(clean)], [true, false]);
  const installed = { mcpServers: { notes: { command: "echo", args: ["installed"] } } };
  for (const file of [path.join(root, ".claude.json"), path.join(homes.gemini, "mcp_config.json")]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(installed));
  }

  const PLACES = [
    { agent: "claude", folder: generated },
    { agent: "codex", folder: path.join(homes.codex, "plugins", "cache", "packdeck", "pd-work", "0.0.0") },
    { agent: "antigravity", folder: path.join(homes.gemini, "plugins", "pd-work") },
    { agent: "grok", folder: path.join(homes.grok, "plugins", "pd-work") },
    { agent: null, folder: path.join(homes.claude, "plugins", "cache", "packdeck", "pd-work", "0.0.0") },
  ];
  // Packdeck writes the plugin as it is now to its own folder and to Grok Build's.
  const written = [generated, path.join(homes.grok, "plugins", "pd-work")];
  for (let which = 0; which < 2 ** PLACES.length; which++) {
    const holding = PLACES.filter((_, index) => which & (2 ** index));
    for (const place of PLACES) {
      fs.rmSync(place.folder, { recursive: true, force: true });
      if (holding.includes(place)) fs.cpSync(held, place.folder, { recursive: true });
      else if (written.includes(place.folder)) fs.cpSync(clean, place.folder, { recursive: true });
    }
    const active = holding.flatMap(({ agent }) => agent ?? []);
    const at = holding.map(({ folder }) => path.relative(root, folder)).join(", ") || "no place";
    const listed = ["claude", "codex", "grok", ...(active.includes("antigravity") ? ["antigravity"] : [])];
    const server = notes();
    assert.deepEqual(byAgent(server.states.map(({ harness, status }) => [harness, status])), byAgent(listed.map((agent) => [agent, active.includes(agent) ? "still-active" : own])), at);
    assert.equal(server.approvalStatus, active.length > 0 ? "still-active" : own, at);

    const loads = (agent: string) => active.includes(agent) || (own === "allowed" && agent === "claude");
    const duplicates = servers().filter(({ sourceKind, duplicateStatus }) => sourceKind === "installed" && duplicateStatus.status === "active-duplicate");
    assert.deepEqual(duplicates.flatMap(({ harnesses }) => harnesses).sort(), ["antigravity", "claude"].filter(loads), at);
  }
});
