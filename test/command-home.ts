import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { openEngine } from "../src/engine.ts";
import { homesFromEnv } from "../src/paths.ts";
import { fileOnlyEnv } from "./agent-env.ts";
import { scratchFolder } from "./scratch-folder.ts";

// Importing the command file runs the command unless this is set, as the desktop app sets it.
(globalThis as { __packdeckDesktopCli?: boolean }).__packdeckDesktopCli = true;
const { runCli } = await import("../src/cli.ts");

// The packdeck command as a person runs it in a home of its own with Claude Code, Codex and Grok Build. The whole
// environment is replaced: a variable such as CODEX_HOME left from the outside would lead a switch to real settings.
export function commandHome(t: TestContext, prefix: string) {
  const home = scratchFolder(t, prefix);
  const outside = { ...process.env };
  const use = (env: NodeJS.ProcessEnv) => {
    for (const name of Object.keys(process.env)) delete process.env[name];
    for (const [name, value] of Object.entries(env)) if (value !== undefined) process.env[name] = value;
  };
  t.after(() => use(outside));
  use({ ...fileOnlyEnv(home), PACKDECK_HOME: path.join(home, ".packdeck"), PACKDECK_GROK_SYSTEM_DIR: "" });
  for (const agent of [".claude", ".codex", ".grok"]) fs.mkdirSync(path.join(home, agent));
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    fs.writeFileSync(path.join(home, file), text);
  };
  const skill = (folder: string) => {
    const name = path.basename(folder);
    write(`${folder}/SKILL.md`, `---\nname: ${name}\ndescription: Used for ${name}.\n---\n\nRead the project's instructions first.\n`);
  };
  let out: string[] = [];
  let err: string[] = [];
  t.mock.method(console, "log", (line: string) => { out.push(line); });
  t.mock.method(console, "error", (line: string) => { err.push(line); });
  const packdeck = async (...words: string[]) => {
    out = [];
    err = [];
    return { status: await runCli(words), stdout: out.join("\n"), stderr: err.join("\n") };
  };
  const files = () => fs.readdirSync(home, { recursive: true, withFileTypes: true })
    .map((entry) => path.join(entry.parentPath, entry.name)).sort()
    .map((file) => [path.relative(home, file), fs.lstatSync(file).isFile() ? fs.readFileSync(file, "utf8") : null]);
  return { home, write, skill, packdeck, files };
}

// Beside an emptied ~/.grok the command leaves Grok Build out of its lists, yet a person can still name it in a switch.
// So the switches to try come from every agent the engine finds reading each item, and the command must list the same
// items for the others.
export function withEveryReader<T extends { id: string; states: Array<{ harness: string; status: string }> }>(home: string, kind: "hooks" | "agents", listed: T[]): T[] {
  const homes = homesFromEnv(process.env, home);
  const read = openEngine({ home: homes.packdeck, homes, allowRoots: [home], registerWithCli: false })[kind]() as unknown as T[];
  const shown = (items: T[]) => items.map(({ id, states }) => [id, ...states.map(({ harness, status }) => `${harness} ${status}`)]);
  const others = read.map((item) => ({ ...item, states: item.states.filter(({ harness }) => harness !== "grok") })).filter(({ states }) => states.length > 0);
  assert.deepEqual(shown(listed), shown(others), `${kind} --json lists everything but Grok Build`);
  return read;
}
