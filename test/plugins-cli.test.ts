import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// A scratch home the real command line runs against, and a hash of every file under Packdeck's folder.
function scratch(t: import("node:test").TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-plugins-cli-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, PACKDECK_HOME: path.join(home, "packdeck"), PACKDECK_CLAUDE_HOME: path.join(home, "claude"), PACKDECK_CODEX_HOME: path.join(home, "codex"), PACKDECK_GEMINI_HOME: path.join(home, "gemini"), PACKDECK_GROK_HOME: path.join(home, "grok"), PACKDECK_AGENTS_SKILLS: path.join(home, "agents"), PACKDECK_GEMINI_SKILLS: path.join(home, "gemini-skills"), PACKDECK_REGISTER_CLI: "0" };
  const run = (...args: string[]) => spawnSync(process.execPath, [path.join(root, "src", "cli.ts"), ...args, "--json"], { env, encoding: "utf8" });
  const hashes = () => {
    const out: Record<string, string> = {};
    const walk = (dir: string) => {
      for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.name !== "write.lock" && entry.name !== "set.json") out[path.relative(home, file)] = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      }
    };
    walk(home);
    return out;
  };
  return { home, run, hashes };
}

// The approved spec: a change set plus its Undo leaves every file Packdeck wrote byte for byte as before.
test("a change set applied from a file and undone leaves the scratch home byte for byte as before", (t) => {
  const { home, run, hashes } = scratch(t);
  assert.equal(run("add", path.join(root, "test", "fixtures", "matt")).status, 0);
  assert.equal(run("profile", "create", "Daily").status, 0);
  const before = hashes();
  const file = path.join(home, "set.json");
  fs.writeFileSync(file, JSON.stringify({ title: "Quiet", operations: [{ op: "switch", id: "link-source:archive", enabled: false }, { op: "switch", id: "warning:network-command", enabled: false }, { op: "switch", id: "view:studio", enabled: false }, { op: "add-member", profile: "profile:Daily", pack: "pack:matt", skill: "tdd" }] }));
  const applied = run("plugins", "apply", file);
  assert.equal(applied.status, 0, applied.stderr);
  assert.notDeepEqual(hashes(), before);
  assert.deepEqual(JSON.parse(run("plugins", "history").stdout).sets.map((set: { title: string }) => set.title), ["Quiet"]);
  const undone = run("plugins", "undo");
  assert.equal(undone.status, 0, undone.stderr);
  const after = hashes();
  for (const name of Object.keys(before)) assert.equal(after[name], before[name], `${name} is as before`);
  assert.deepEqual(after, before, "no file was added or left behind");
  assert.deepEqual(JSON.parse(run("plugins", "history").stdout).sets, []);
});

test("a set that switches off a locked record after a valid operation is refused whole and writes nothing", (t) => {
  const { home, run, hashes } = scratch(t);
  assert.equal(run("add", path.join(root, "test", "fixtures", "matt")).status, 0);
  const before = hashes();
  const file = path.join(home, "set.json");
  fs.writeFileSync(file, JSON.stringify({ operations: [{ op: "switch", id: "view:studio", enabled: false }, { op: "switch", id: "core:library", enabled: false }, { op: "switch", id: "view:nothing", enabled: false }] }));
  const refused = run("plugins", "apply", file);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /operation 2: .*locked/i);
  assert.match(refused.stderr, /operation 3: .*view:nothing/);
  assert.deepEqual(hashes(), before);
});

// docs/plugins.md writes `list` as optional, before --kind too.
test("plugins --kind lists one kind without the word list", (t) => {
  const { run } = scratch(t);
  const listed = run("plugins", "--kind", "route");
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual([...new Set(JSON.parse(listed.stdout).map((item: { kind: string }) => item.kind))], ["route"]);
});
