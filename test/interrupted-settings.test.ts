// Intent: a stopped settings write must not leave a private copy after the next switch or Restore.
// VISION.md: a file or folder edited by hand is left as it is and named, never overwritten or removed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { settingsAclOps } from "../src/settings-access.ts";
import { atomicWriteSettings, withWriteLock } from "../src/transaction.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

const original = '{"theme":"dark"}\n';
const pending = '{"theme":"dark","skillOverrides":{"tdd":"off"}}\n';

function setup(t: TestContext) {
  const root = scratchFolder(t, "packdeck-stopped-write-");
  const homes = defaultHomes(root);
  const { packdeck: home, claude: folder } = homes;
  const file = path.join(folder, "settings.json");
  fs.mkdirSync(folder);
  fs.writeFileSync(file, original);
  const open = () => openEngine({ home, homes, allowRoots: [root], registerWithCli: false });
  const engine = open();
  engine.add(fileURLToPath(new URL("./fixtures/matt", import.meta.url)));
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "matt", "tdd");
  const move = () => fs.renameSync(folder, `${folder}.away`);
  const reopen = () => fs.renameSync(`${folder}.away`, folder);
  const staged = (expected = pending, otherName?: string) => {
    const names = fs.readdirSync(folder).filter((name) => name.endsWith(".tmp") && name !== otherName);
    assert.equal(names.length, 1);
    const copy = path.join(folder, names[0]);
    assert.equal(fs.readFileSync(copy, "utf8"), expected);
    return copy;
  };
  const emptyFolder = () => {
    const away = `${folder}.away`;
    fs.mkdirSync(away);
    const names = fs.readdirSync(folder);
    for (const name of names) fs.renameSync(path.join(folder, name), path.join(away, name));
    return () => {
      assert.deepEqual(fs.readdirSync(folder), []);
      for (const name of names) fs.renameSync(path.join(away, name), path.join(folder, name));
      fs.rmdirSync(away);
    };
  };
  const closeDuringWrite = () => {
    assert.throws(() => withWriteLock(home, () => atomicWriteSettings(file, pending, { confirm: move })), /was left beside settings.json/);
    reopen();
    return staged();
  };
  return { root, home, folder, file, open, move, reopen, staged, emptyFolder, closeDuringWrite };
}

// Stop at a filesystem boundary, without unwinding the writer's cleanup or racing a polling loop.
function killWriter(world: ReturnType<typeof setup>, when: "empty" | "staged" | "published" | "finished") {
  const script = `
    import fs from 'node:fs';
    import { settingsAclOps } from ${JSON.stringify(new URL("../src/settings-access.ts", import.meta.url).href)};
    import { atomicWriteSettings, withWriteLock } from ${JSON.stringify(new URL("../src/transaction.ts", import.meta.url).href)};
    const [home, file, pending, when] = process.argv.slice(1);
    const stop = () => process.platform === 'win32' ? process.exit(87) : process.kill(process.pid, 'SIGKILL');
    if (when === 'empty') settingsAclOps.ensurePrivateStaging = stop;
    const write = fs.writeFileSync;
    fs.writeFileSync = (target, ...args) => {
      write(target, ...args);
      if (when === 'staged' && String(target).endsWith('.tmp') && args[0] === pending) stop();
    };
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (when === 'published' && to === file) stop();
    };
    withWriteLock(home, () => {
      atomicWriteSettings(file, pending);
      if (when === 'finished') stop();
    });
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script, world.home, world.file, pending, when],
    { env: { ...stripAgentEnv(), HOME: world.root, USERPROFILE: world.root }, encoding: "utf8" });
  if (process.platform === "win32") assert.equal(child.status, 87, child.stderr);
  else assert.equal(child.signal, "SIGKILL", child.stderr);
}

test("a switch or Restore removes an unpublished settings copy even after a retry while the folder is gone", (t) => {
  const stops = ["close", "empty", "staged", "published", "finished"] as const;
  for (const stop of stops) for (const retry of ["none", "missing", "recreated"]) for (const action of ["switch", "Restore"]) {
    const world = setup(t);
    const { file, home, folder } = world;
    if (stop !== "close") killWriter(world, stop);
    const copy = stop === "close" ? world.closeDuringWrite() : stop === "empty" ? world.staged("") : stop === "staged" ? world.staged() : undefined;
    const before = copy ? original : pending;
    assert.equal(fs.readFileSync(file, "utf8"), before);
    const other = path.join(folder, `.settings.json.${randomUUID()}.tmp`);
    fs.writeFileSync(other, pending);
    if (retry !== "none") {
      world.move();
      if (retry === "recreated") fs.mkdirSync(folder);
      withWriteLock(home, () => {});
      assert.deepEqual(world.open().recoveryNotices(), [], `no copy in the ${retry} folder`);
      if (retry === "recreated") fs.rmdirSync(folder);
      world.reopen();
    }
    const engine = world.open();
    if (action === "switch") {
      engine.on("Daily");
      assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).enabledPlugins["pd-daily@packdeck"], true);
    } else {
      engine.restore();
      assert.equal(fs.readFileSync(file, "utf8"), before);
    }
    if (copy) assert.equal(fs.existsSync(copy), false, `${stop}, retry=${retry}, ${action}: left ${copy}`);
    assert.equal(fs.readFileSync(other, "utf8"), pending);
    assert.deepEqual(fs.readdirSync(home).filter((name) => name.startsWith(".settings-write-")), []);
  }
});

test("the next switch or Restore removes an unpublished settings copy when the same folder gets its files back", (t) => {
  for (const step of ["access", "publish"] as const) for (const retryWhileEmpty of [false, true]) for (const action of ["switch", "Restore"]) {
    const label = `${step}, retry while empty: ${retryWhileEmpty}, ${action}`;
    const { home, folder, file, open, emptyFolder, staged } = setup(t);
    const other = path.join(folder, `.settings.json.${randomUUID()}.tmp`);
    fs.writeFileSync(other, pending);
    let putBack: (() => void) | undefined;
    const emptyAt = (staging: string) => {
      if (!putBack && path.dirname(staging) === folder) {
        assert.equal(fs.readFileSync(staging, "utf8"), pending, label);
        putBack = emptyFolder();
      }
    };
    const { renameSync } = fs;
    const { applyAcl } = settingsAclOps;
    const hook = step === "access" ? t.mock.method(settingsAclOps, "applyAcl", (...args: Parameters<typeof applyAcl>) => {
      emptyAt(args[1]);
      applyAcl(...args);
    }) : t.mock.method(fs, "renameSync", (...args: Parameters<typeof renameSync>) => {
      if (args[1] === file) emptyAt(String(args[0]));
      renameSync(...args);
    });
    try {
      assert.throws(() => withWriteLock(home, () => atomicWriteSettings(file, pending)), label);
    } finally {
      hook.mock.restore();
    }
    assert.ok(putBack, label);
    if (retryWhileEmpty) withWriteLock(home, () => {});
    putBack();
    const copy = staged(pending, path.basename(other));
    assert.equal(fs.readFileSync(file, "utf8"), original, label);
    const engine = open();
    if (action === "switch") {
      engine.on("Daily");
      assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).enabledPlugins["pd-daily@packdeck"], true, label);
    } else {
      engine.restore();
      assert.equal(fs.readFileSync(file, "utf8"), original, label);
    }
    assert.equal(fs.existsSync(copy), false, label);
    assert.equal(fs.readFileSync(other, "utf8"), pending, label);
    assert.deepEqual(fs.readdirSync(home).filter((name) => name.startsWith(".settings-write-")), [], label);
  }
});

test("recovery names and keeps an edited, replaced, linked or relocated settings copy", (t) => {
  for (const change of ["edit", "replace", "hard link", "symlink", "replace folder"]) {
    const { root, open, folder, closeDuringWrite } = setup(t);
    if (change === "symlink" && !canLinkFiles(t, root)) continue;
    const copy = closeDuringWrite();
    const saved = path.join(root, "saved");
    if (change === "edit") fs.writeFileSync(copy, pending.replace("dark", "auto"));
    if (change === "hard link") fs.linkSync(copy, saved);
    if (change === "replace" || change === "symlink") {
      fs.renameSync(copy, saved);
      if (change === "replace") fs.writeFileSync(copy, pending);
      else fs.symlinkSync(saved, copy, "file");
    }
    if (change === "replace folder") {
      fs.renameSync(folder, saved);
      fs.mkdirSync(folder);
      fs.renameSync(path.join(saved, path.basename(copy)), copy);
    }
    const engine = open();
    const notices = [...engine.restore(), ...engine.recoveryNotices()];
    assert.equal(fs.readFileSync(copy, "utf8"), change === "edit" ? pending.replace("dark", "auto") : pending, change);
    assert.ok(notices.some((line) => line.includes(path.basename(copy))), `${change}: ${notices}`);
  }
});
