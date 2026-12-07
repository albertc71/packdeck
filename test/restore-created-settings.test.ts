import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import type { Homes } from "../src/types.ts";

// Intent: when Claude Code's settings.json did not exist before Packdeck wrote it, packdeck restore removes it instead
// of leaving {} behind. Antigravity's config.json was left behind the same way and follows the same rule.

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

type Engine = ReturnType<typeof openEngine>;

function library(start: { claude: string | null; antigravity: string | null }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-created-"));
  const homes: Homes = {
    packdeck: path.join(root, ".packdeck"),
    claude: path.join(root, ".claude"),
    codex: path.join(root, ".codex"),
    gemini: path.join(root, ".gemini"),
    grok: path.join(root, ".grok"),
    skillRoots: [],
  };
  const files = { claude: path.join(homes.claude, "settings.json"), antigravity: path.join(homes.gemini, "config.json") };
  for (const agent of ["claude", "antigravity"] as const) {
    if (start[agent] === null) continue;
    fs.mkdirSync(path.dirname(files[agent]), { recursive: true });
    fs.writeFileSync(files[agent], start[agent]);
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "matt", "tdd");
  engine.createProfile("Whole");
  engine.addToProfile("Whole", "matt");
  const read = (agent: "claude" | "antigravity") => (fs.existsSync(files[agent]) ? fs.readFileSync(files[agent], "utf8") : null);
  return { root, engine, files, read };
}

// Each switch writes every agent's settings, so the first one creates the files and the second leaves them holding a
// different mix of Packdeck's entries (a skill override, a plugin on or off) for restore to take out.
const operations: Array<[string, (engine: Engine) => unknown]> = [
  ["on Daily", (engine) => engine.on("Daily")],
  ["off Daily", (engine) => engine.off("Daily")],
  ["on Whole", (engine) => engine.on("Whole")],
  ["tdd off", (engine) => engine.skillSwitch("tdd", false, "matt")],
  ["tdd on", (engine) => engine.skillSwitch("tdd", true, "matt")],
];

const sequences = [
  ...operations.map(([first]) => [first]),
  ...operations.flatMap(([first]) => operations.map(([second]) => [first, second])),
];

// A file that held only {} looks like a created file restore has emptied, so it is the case that must not be removed.
const starts: Array<{ label: string; claude: string | null; antigravity: string | null }> = [
  { label: "removes the Claude Code and Antigravity settings files Packdeck created", claude: null, antigravity: null },
  { label: "keeps Claude Code and Antigravity settings files that held only {} before", claude: "{}\n", antigravity: "{}\n" },
];

for (const start of starts) {
  test(`after every sequence of one or two switches, restore ${start.label}`, () => {
    for (const sequence of sequences) {
      const { root, engine, read } = library(start);
      try {
        for (const name of sequence) operations.find(([item]) => item === name)![1](engine);
        engine.restore();
        for (const agent of ["claude", "antigravity"] as const) {
          const after = read(agent);
          const where = `${agent} after ${sequence.join(", ")}, then restore`;
          if (start[agent] === null) assert.equal(after, null, `${where}: the file Packdeck created is gone`);
          else assert.deepEqual(after === null ? null : JSON.parse(after), {}, `${where}: the file that held only {} stays`);
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });
}

test("restore keeps a settings file Packdeck created once someone else wrote to it, holding only what they wrote", () => {
  const { root, engine, files, read } = library({ claude: null, antigravity: null });
  try {
    engine.on("Daily");
    for (const agent of ["claude", "antigravity"] as const) {
      const settings = JSON.parse(read(agent)!) as Record<string, unknown>;
      settings.theme = "dark";
      fs.writeFileSync(files[agent], JSON.stringify(settings, null, 2) + "\n");
    }
    engine.restore();
    assert.deepEqual(JSON.parse(read("claude") ?? "null"), { theme: "dark" });
    assert.deepEqual(JSON.parse(read("antigravity") ?? "null"), { theme: "dark" });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
