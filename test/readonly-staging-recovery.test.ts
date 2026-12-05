import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { removeTree } from "../src/remove-tree.ts";

const fixture = fileURLToPath(new URL("fixtures/matt/", import.meta.url));

test("an abandoned read-only import does not block the next library write", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-import-recovery-"));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const staging = path.join(homes.packdeck, ".import-Abc123");
  const file = path.join(staging, "library", "pack", "files", "skills", "tdd", "SKILL.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(path.join(fixture, "skills", "tdd", "SKILL.md"), file);
  fs.chmodSync(file, 0o444);
  t.after(() => {
    if (fs.existsSync(file)) fs.chmodSync(file, 0o644);
    removeTree(root, true);
  });
  engine.createProfile("Recovered");
  assert.equal(fs.existsSync(staging), false);
  assert.equal(engine.status().profiles[0].name, "Recovered");
});

test("a failed publication removes read-only staging before the next write", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-import-publish-"));
  const homes = defaultHomes(root);
  const source = path.join(root, "source");
  fs.cpSync(fixture, source, { recursive: true });
  const file = path.join(source, "skills", "tdd", "SKILL.md");
  fs.chmodSync(file, 0o444);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const blocked = path.join(homes.packdeck, "library", "source");
  fs.mkdirSync(blocked, { recursive: true });
  fs.writeFileSync(path.join(blocked, "occupied"), "keep");
  t.after(() => {
    fs.chmodSync(file, 0o644);
    removeTree(root, true);
  });
  assert.throws(() => engine.add(source));
  assert.deepEqual(fs.readdirSync(homes.packdeck).filter((entry) => entry.startsWith(".import-")), []);
  engine.createProfile("Recovered");
  assert.equal(engine.status().profiles[0].name, "Recovered");
  assert.equal(fs.readFileSync(path.join(blocked, "occupied"), "utf8"), "keep");
});

test("checking an interrupted read-only import removes it and says to stage again", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-draft-check-recovery-"));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const id = "2b5d6a04-6bab-47d1-b524-1a4a47d131c0";
  const draft = path.join(homes.packdeck, "drafts", id);
  const file = path.join(draft, "files", "skills", "tdd", "SKILL.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(path.join(fixture, "skills", "tdd", "SKILL.md"), file);
  fs.chmodSync(file, 0o444);
  fs.writeFileSync(path.join(draft, "running"), JSON.stringify({ pid: process.pid, started: 0 }));
  // Some Node versions on Windows refuse to remove a folder holding a read-only file, which is what removeTree
  // works around. The Node running this test may not, so removing this draft while its file is still read-only
  // fails here as it does there; once the file is writable the real removal runs.
  const rmSync = fs.rmSync;
  if (process.platform === "win32") {
    fs.rmSync = ((target: fs.PathLike, options?: fs.RmOptions) => {
      if (path.resolve(String(target)) === draft && fs.existsSync(file) && !(fs.statSync(file).mode & 0o200)) {
        throw Object.assign(new Error(`EPERM: operation not permitted, rmdir '${draft}'`), { code: "EPERM" });
      }
      return rmSync(target, options);
    }) as typeof fs.rmSync;
  }
  t.after(() => {
    fs.rmSync = rmSync;
    if (fs.existsSync(file)) fs.chmodSync(file, 0o644);
    removeTree(root, true);
  });
  assert.throws(() => engine.check(id), /import was interrupted; stage again/);
  assert.equal(fs.existsSync(draft), false);
  engine.createProfile("Recovered");
  assert.equal(engine.status().profiles[0].name, "Recovered");
});

test("an interrupted read-only import can be cancelled through the engine", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-draft-recovery-"));
  const homes = defaultHomes(root);
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  const id = "1a4c5f93-5a9a-46c0-a413-093936c020bf";
  const draft = path.join(homes.packdeck, "drafts", id);
  const file = path.join(draft, "files", "skills", "tdd", "SKILL.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(path.join(fixture, "skills", "tdd", "SKILL.md"), file);
  fs.chmodSync(file, 0o444);
  fs.writeFileSync(path.join(draft, "running"), JSON.stringify({ pid: process.pid, started: 0 }));
  t.after(() => {
    if (fs.existsSync(file)) fs.chmodSync(file, 0o644);
    removeTree(root, true);
  });
  assert.deepEqual(engine.cancelDraft(id), { cancelled: true });
  assert.equal(fs.existsSync(draft), false);
  engine.createProfile("Recovered");
  assert.equal(engine.status().profiles[0].name, "Recovered");
});
