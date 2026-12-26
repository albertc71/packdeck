import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { DedupeReport } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import type { Homes } from "../src/types.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Regression: a skill kept in a profile and in ~/.agents/skills made dedupe --check fail on a computer without Codex, and
// dedupe --fix could not clear it.

// Only Claude Code is here. Codex would load tdd from the profile and from ~/.agents/skills, and the Grok Build desktop
// app would load blast-radius from Claude Code's folder and from ~/.agents/skills. No other agent loads either one twice.
const TWICE = { codex: "codex:tdd", cursor: "cursor:blast-radius" };

function sharedSkills(t: TestContext) {
  const root = scratchFolder(t, "packdeck-dedupe-presence-");
  const homes = defaultHomes(root);
  const fixture = fileURLToPath(new URL("./fixtures/pstack", import.meta.url));
  fs.cpSync(path.join(fixture, "skills"), path.join(root, ".agents", "skills"), { recursive: true });
  fs.cpSync(path.join(fixture, "skills", "blast-radius"), path.join(homes.claude, "skills", "blast-radius"), { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.createProfile("Daily");
  engine.addToProfile("Daily", engine.add(fixture).id, "tdd");
  engine.on("Daily");
  return { root, homes, engine };
}

const duplicates = (report: DedupeReport) => report.activeDuplicates.map(({ harness, name }) => `${harness}:${name}`).sort();

test("whichever other built-in agents are on the computer, the duplicate check blames each one that loads a skill twice and none that is not there", (t) => {
  const { homes, engine } = sharedSkills(t);
  const others = ["codex", "grok", "cursor", "pi", "copilot", "kimi", "opencode", "geminiCli", "gemini"] as const satisfies (keyof Homes)[];
  for (let mix = 0; mix < 2 ** others.length; mix++) {
    const here = others.filter((_, bit) => mix & (1 << bit));
    for (const id of here) fs.mkdirSync(homes[id]!, { recursive: true });
    // Antigravity's folder is inside Gemini CLI's, so only this file tells that Gemini CLI is here too.
    if (here.includes("geminiCli")) fs.writeFileSync(path.join(homes.geminiCli!, "settings.json"), "{}\n");
    const expected = here.flatMap((id) => (id === "codex" || id === "cursor" ? [TWICE[id]] : [])).sort();
    assert.deepEqual(duplicates(engine.dedupe()), expected, `with ${here.join(", ") || "no other agent"}`);
    for (const id of others) fs.rmSync(homes[id]!, { recursive: true, force: true });
  }
});

test("packdeck dedupe and dedupe --check exit 0 while no agent on the computer loads a skill twice, and 1 once one does", (t) => {
  const { root, homes } = sharedSkills(t);
  const env = { ...fileOnlyEnv(root), PACKDECK_GROK_SYSTEM_DIR: "" };
  const cli = fileURLToPath(new URL("../src/bin.js", import.meta.url));
  const check = (args: string[], expected: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd: root, env, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, expected.length ? 1 : 0, `${args.join(" ")}: ${result.stderr}`);
    assert.deepEqual(duplicates(JSON.parse(result.stdout)), expected, args.join(" "));
  };
  check(["dedupe"], []);
  check(["dedupe", "--check"], []);
  fs.mkdirSync(homes.codex);
  fs.mkdirSync(homes.cursor!);
  check(["dedupe"], [TWICE.codex, TWICE.cursor]);
  check(["dedupe", "--check"], [TWICE.codex, TWICE.cursor]);
});
