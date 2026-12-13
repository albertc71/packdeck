import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { defaultHomes } from "../src/paths.ts";
import { scratchFolder } from "./scratch-folder.ts";

function packdeck(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "src", "bin.js"), ...args], {
    encoding: "utf8",
    env: {
      ...process.env, PACKDECK_REGISTER_CLI: "0", PACKDECK_COMMAND_TIMEOUT_MS: undefined,
      NODE_COMPILE_CACHE: undefined, NODE_DISABLE_COMPILE_CACHE: undefined, ...env,
    },
  });
}

function list(home: string, env: NodeJS.ProcessEnv = { PACKDECK_HOME: home }) {
  const result = packdeck(["list"], env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout;
}

test("list writes its compile cache inside PACKDECK_HOME and prints the same skills on cold and warm starts", (t) => {
  const home = path.join(scratchFolder(t, "packdeck-cli-"), "custom-home");
  const pack = path.join(home, "library", "notes");
  fs.mkdirSync(pack, { recursive: true });
  fs.writeFileSync(path.join(pack, "pack.json"), JSON.stringify({
    id: "notes", skills: [{ name: "summary", author: "example", packId: "notes" }],
  }));
  const expected = `[
  {
    "name": "summary",
    "author": "example",
    "packId": "notes"
  }
]
`;
  assert.equal(list(home), expected);
  const entries = fs.readdirSync(path.join(home, "compile-cache"), { recursive: true, withFileTypes: true });
  assert.ok(entries.some((entry) => entry.isFile()));
  assert.equal(list(home), expected);
});

test("list succeeds when a file prevents creation of the compile cache directory", (t) => {
  const home = scratchFolder(t, "packdeck-cli-");
  const file = path.join(home, "compile-cache");
  fs.writeFileSync(file, "keep");
  assert.equal(list(home), "[]\n");
  assert.equal(fs.readFileSync(file, "utf8"), "keep");
});

test("list writes nothing through a linked compile cache folder", (t) => {
  const home = scratchFolder(t, "packdeck-cli-");
  const outside = scratchFolder(t, "packdeck-cli-outside-");
  // Windows needs the junction type to link a folder without elevation; elsewhere the type is ignored.
  fs.symlinkSync(outside, path.join(home, "compile-cache"), "junction");
  assert.equal(list(home), "[]\n");
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("list caches inside the default Packdeck folder when PACKDECK_HOME is not set", (t) => {
  const user = scratchFolder(t, "packdeck-cli-user-");
  const home = defaultHomes(user).packdeck;
  fs.mkdirSync(home, { recursive: true });
  // Every variable that would point the command at a real folder is cleared, so it resolves under the scratch user.
  const unset = Object.fromEntries(Object.keys(process.env)
    .filter((name) => /^(PACKDECK_|CLAUDE_CONFIG_DIR$|CODEX_HOME$|GROK_HOME$|PI_CODING_AGENT_DIR$)/.test(name))
    .map((name) => [name, undefined]));
  assert.equal(list(home, { ...unset, HOME: user, USERPROFILE: user, PACKDECK_REGISTER_CLI: "0" }), "[]\n");
  const entries = fs.readdirSync(path.join(home, "compile-cache"), { recursive: true, withFileTypes: true });
  assert.ok(entries.some((entry) => entry.isFile()));
});

test("a refused command creates no Packdeck folder", (t) => {
  const home = path.join(scratchFolder(t, "packdeck-cli-"), "absent-home");
  const result = packdeck(["account", "connect", "antigravity"], { PACKDECK_HOME: home });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Antigravity/);
  assert.equal(fs.existsSync(home), false);
});
