import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import type { Homes } from "../src/types.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Intent: when Claude Code's settings.json did not exist before Packdeck wrote it, packdeck restore removes it instead
// of leaving {} behind. Antigravity's config.json was left behind the same way and follows the same rule.
// Intent: a Claude Code or Antigravity settings file that existed before packdeck on holding {}, nothing or only
// whitespace is back to its exact earlier bytes after packdeck restore.

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

type Engine = ReturnType<typeof openEngine>;
const agents = ["claude", "antigravity", "antigravitySkills"] as const;
type Agent = (typeof agents)[number];
type Start = Record<Agent, string | null>;

function library(t: TestContext, start: Start) {
  const root = scratchFolder(t, "packdeck-created-");
  const homes: Homes = {
    packdeck: path.join(root, ".packdeck"),
    claude: path.join(root, ".claude"),
    codex: path.join(root, ".codex"),
    gemini: path.join(root, ".gemini"),
    grok: path.join(root, ".grok"),
    skillRoots: [],
  };
  const files: Record<Agent, string> = {
    claude: path.join(homes.claude, "settings.json"),
    antigravity: path.join(homes.gemini, "config.json"),
    antigravitySkills: path.join(homes.gemini, "skills.json"),
  };
  const write = (next: Start) => {
    fs.mkdirSync(homes.claude, { recursive: true });
    fs.mkdirSync(homes.gemini, { recursive: true });
    for (const agent of agents) {
      if (next[agent] === null) continue;
      fs.mkdirSync(path.dirname(files[agent]), { recursive: true });
      fs.writeFileSync(files[agent], next[agent]);
    }
  };
  write(start);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.add(path.join(fixtures, "matt"));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "matt", "tdd");
  engine.createProfile("Whole");
  engine.addToProfile("Whole", "matt");
  const read = (agent: Agent) => (fs.existsSync(files[agent]) ? fs.readFileSync(files[agent], "utf8") : null);
  return { engine, files, read, write };
}

// Each switch writes Claude Code's and Antigravity's settings, and a skill switch also writes Antigravity's skills.json,
// so the first switch puts Packdeck's entries in the files and the second leaves a different mix of them (a skill
// override, a plugin on or off) for restore to take out.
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

function run(engine: Engine, sequence: string[], after?: () => void): void {
  for (const name of sequence) {
    operations.find(([item]) => item === name)![1](engine);
    after?.();
  }
}

test("after every sequence of one or two switches, restore removes the Claude Code and Antigravity settings files Packdeck created", (t) => {
  for (const sequence of sequences) {
    const { engine, read } = library(t, { claude: null, antigravity: null, antigravitySkills: null });
    run(engine, sequence);
    engine.restore();
    for (const agent of agents) {
      assert.equal(read(agent), null, `${agent} after ${sequence.join(", ")}, then restore: the file Packdeck created is gone`);
    }
  }
});

// Each way a settings file can hold no settings: an empty object with each line ending or none, with spaces inside or
// around it, an empty file, and only spaces or line endings.
const noSettings = ["{}\n", "{}", "{}\r\n", "{ }\n", " {}  ", "", "  \n", "\n", "\r\n"];

// Bounded check: every one of the nine starting forms under every sequence of one or two switches. Three libraries a
// sequence hold the nine forms across their three files, and the forms move to the next file with each sequence.
test("after every sequence of one or two switches, restore gives back the exact bytes of settings files that held no settings", (t) => {
  sequences.forEach((sequence, index) => {
    for (let first = 0; first < noSettings.length; first += agents.length) {
      const start = Object.fromEntries(
        agents.map((agent, slot) => [agent, noSettings[(first + slot + index) % noSettings.length]]),
      ) as Start;
      const { engine, read } = library(t, start);
      const written = new Set<Agent>();
      run(engine, sequence, () => {
        for (const agent of agents) if (read(agent) !== start[agent]) written.add(agent);
      });
      engine.restore();
      const expectWritten: Agent[] = sequence.some((name) => name.startsWith("tdd")) ? [...agents] : ["claude", "antigravity"];
      for (const agent of agents) {
        const where = `${agent} holding ${JSON.stringify(start[agent])}, after ${sequence.join(", ")}, then restore`;
        if (expectWritten.includes(agent)) assert.ok(written.has(agent), `${where}: Packdeck wrote its entries into the file`);
        assert.equal(read(agent), start[agent], `${where}: the file holds its exact earlier bytes`);
      }
    }
  });
});

// README, Restoring your settings: an empty Claude Code map beside other preferences must round-trip byte for byte.
// Reusing the library across final line endings also checks that the first backup cannot supply a later cycle's ending.
for (const keys of [["enabledPlugins"], ["skillOverrides"], ["enabledPlugins", "skillOverrides"]]) {
  test(`restore preserves Claude Code settings with empty ${keys.join(" and ")}`, (t) => {
    for (const empty of ["{}", "{ }", "{\r\n  }"]) {
      const { engine, files, read, write } = library(t, { claude: null, antigravity: null, antigravitySkills: null });
      const maps = keys.map((key) => `"${key}": ${empty}`);
      for (const ending of ["", "\n", "\r\n"]) {
        const original = `{"theme": "dark", ${maps.join(", ")}}${ending}`;
        write({ claude: original, antigravity: null, antigravitySkills: null });
        engine.on("Daily");
        assert.equal(JSON.parse(read("claude")!).enabledPlugins["pd-daily@packdeck"], true);
        if (keys.includes("skillOverrides")) {
          engine.skillSwitch("tdd", false, "matt");
          assert.equal(JSON.parse(read("claude")!).skillOverrides.tdd, "off");
        }
        engine.restore();
        assert.deepEqual(fs.readFileSync(files.claude), Buffer.from(original), JSON.stringify(original));
      }
    }
  });
}

test("restore gives back the bytes a settings file held before the latest on, whatever it held before an earlier on", (t) => {
  // One library, so each restore after the first follows earlier ones that started from other bytes.
  const cycles = ['{"theme": "dark"}\n', "{}\n", "", "{}\r\n", "  \n", '{"theme": "dark"}\n', "{}"];
  const { engine, read, write } = library(t, { claude: null, antigravity: null, antigravitySkills: null });
  for (const [index, bytes] of cycles.entries()) {
    write({ claude: bytes, antigravity: bytes, antigravitySkills: bytes });
    engine.on("Daily");
    engine.skillSwitch("tdd", false, "matt");
    engine.restore();
    for (const agent of agents) {
      assert.equal(read(agent), bytes, `${agent} in on and restore number ${index + 1}, which started from ${JSON.stringify(bytes)}`);
    }
  }
});

for (const [label, bytes] of [
  ["Packdeck created", null],
  ["held only {}", "{}\n"],
] as const) {
  test(`restore keeps a settings file that ${label} once someone else wrote to it, holding only what they wrote`, (t) => {
    const { engine, files, read } = library(t, { claude: bytes, antigravity: bytes, antigravitySkills: null });
    engine.on("Daily");
    for (const agent of ["claude", "antigravity"] as const) {
      const settings = JSON.parse(read(agent)!) as Record<string, unknown>;
      settings.theme = "dark";
      fs.writeFileSync(files[agent], JSON.stringify(settings, null, 2) + "\n");
    }
    engine.restore();
    assert.deepEqual(JSON.parse(read("claude") ?? "null"), { theme: "dark" });
    assert.deepEqual(JSON.parse(read("antigravity") ?? "null"), { theme: "dark" });
  });
}
