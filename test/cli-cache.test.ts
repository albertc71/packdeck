import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { scratchFolder } from "./scratch-folder.ts";

function list(home: string) {
  const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "src", "cli.ts"), "list"], {
    encoding: "utf8",
    env: {
      ...process.env, PACKDECK_HOME: home, PACKDECK_REGISTER_CLI: "0", PACKDECK_COMMAND_TIMEOUT_MS: undefined,
      NODE_COMPILE_CACHE: undefined, NODE_DISABLE_COMPILE_CACHE: undefined,
    },
  });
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
