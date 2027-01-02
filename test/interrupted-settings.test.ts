// Intent: a stopped settings write must not leave a private copy after the next switch or Restore.
// VISION.md: a file or folder edited by hand is left as it is and named, never overwritten or removed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { filesInLostFolders, foldersAwaitingCleanup, takeRecoveryNotes, withPluginWrites } from "../src/plugin-writes.ts";
import { settingsAclOps } from "../src/settings-access.ts";
import { atomicRemoveSettings, atomicWriteSettings, withWriteLock } from "../src/transaction.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { canLinkFiles } from "./link-swap.ts";
import { plainFolder, scratchFolder } from "./scratch-folder.ts";
import { carryCreationTimes, lateReader } from "./windows-files.ts";
import { writtenPath } from "./written-path.ts";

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
  const staged = (expected = pending) => {
    const names = fs.readdirSync(folder).filter((name) => name.endsWith(".tmp"));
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
    return (select: (name: string) => boolean = () => true) => {
      for (const name of fs.readdirSync(away).filter(select)) fs.renameSync(path.join(away, name), path.join(folder, name));
      if (!fs.readdirSync(away).length) fs.rmdirSync(away);
    };
  };
  const closeDuringWrite = () => {
    const { unlinkSync } = fs;
    let closed = false;
    const stop = t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
      if (!closed && path.dirname(String(target)) === folder && String(target).endsWith(".tmp")) {
        closed = true;
        move();
        throw new Error("agent folder closed before detachment");
      }
      unlinkSync(target);
    });
    try { assert.throws(() => withWriteLock(home, () => atomicWriteSettings(file, pending)), /agent folder closed before detachment/); }
    finally { stop.mock.restore(); }
    reopen();
    return staged();
  };
  return { root, home, folder, file, open, move, reopen, staged, emptyFolder, closeDuringWrite };
}

// Stop at a filesystem boundary, without unwinding the writer's cleanup or racing a polling loop.
function killWriter(world: ReturnType<typeof setup>, when: "empty" | "journal empty" | "staged" | "published" | "finished") {
  const script = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { writtenPath } from ${JSON.stringify(new URL("./written-path.ts", import.meta.url).href)};
    import { settingsAclOps } from ${JSON.stringify(new URL("../src/settings-access.ts", import.meta.url).href)};
    import { atomicWriteSettings, withWriteLock } from ${JSON.stringify(new URL("../src/transaction.ts", import.meta.url).href)};
    import { withPluginWrites } from ${JSON.stringify(new URL("../src/plugin-writes.ts", import.meta.url).href)};
    const [home, file, pending, when] = process.argv.slice(1);
    const stop = () => process.platform === 'win32' ? process.exit(87) : process.kill(process.pid, 'SIGKILL');
    if (when === 'empty' || when === 'journal empty') settingsAclOps.ensurePrivateStaging = stop;
    const write = fs.writeFileSync;
    fs.writeFileSync = (target, ...args) => {
      write(target, ...args);
      if (when === 'staged' && args[0] === pending && writtenPath(target, [path.dirname(file)])?.endsWith('.tmp')) stop();
    };
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (when === 'published' && to === file) stop();
    };
    withWriteLock(home, () => {
      const replace = () => atomicWriteSettings(file, pending);
      if (when === 'journal empty') withPluginWrites(home, replace);
      else replace();
      if (when === 'finished') stop();
    });
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script, world.home, world.file, pending, when],
    { env: { ...stripAgentEnv(), HOME: world.root, USERPROFILE: world.root }, encoding: "utf8" });
  if (process.platform === "win32") assert.equal(child.status, 87, child.stderr);
  else assert.equal(child.signal, "SIGKILL", child.stderr);
}

test("a switch or Restore removes an unpublished settings copy even after a retry while the folder is gone", (t) => {
  const stops = ["close", "empty", "journal empty", "staged", "published", "finished"] as const;
  for (const stop of stops) for (const retry of ["none", "missing", "recreated"]) for (const action of ["switch", "Restore"]) {
    const world = setup(t);
    const { file, home, folder } = world;
    if (stop !== "close") killWriter(world, stop);
    const copy = stop === "close" ? world.closeDuringWrite() : stop.endsWith("empty") ? world.staged("") : stop === "staged" ? world.staged() : undefined;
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
    assert.deepEqual(fs.readdirSync(folder).filter(isStageCell), []);
  }
});

const switchSet = (engine: ReturnType<typeof openEngine>) => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
const isBackupName = (name: string) => name.startsWith(".plugin-backup-");
const isStageCell = (name: string) => name.startsWith(".packdeck-settings-");

function atCommittedBackup(t: TestContext, home: string, folder: string, run: (backup: string) => void) {
  const { lstatSync } = fs;
  let fired = false;
  return t.mock.method(fs, "lstatSync", (...args: Parameters<typeof lstatSync>) => {
    const place = String(args[0]);
    if (!fired && path.dirname(place) === folder && isBackupName(path.basename(place))) {
      const journal = path.join(home, ".plugin-write.json");
      if (fs.existsSync(journal) && JSON.parse(fs.readFileSync(journal, "utf8")).phase === "committed") {
        fired = true;
        run(place);
      }
    }
    return (lstatSync as (...params: unknown[]) => unknown)(...args);
  });
}

const interruptionPoints = {
  direct: ["replacement empty", "replacement access", "publish"],
  "change set": ["replacement empty", "replacement access", "backup empty", "backup access", "publish", "dispose"],
};

for (const [route, points] of Object.entries(interruptionPoints)) for (const step of points) {
  // Windows will not move the staging folder while Packdeck holds the copy in it open, so nobody can empty the settings folder at
  // these points there. The killed-writer tests stop a write at both on Windows too.
  const skip = process.platform === "win32" && /empty|access/.test(step) && "Windows has no way to move a folder that holds an open file";
  test(`${route}: the next switch or Restore cleans up an emptied settings folder at ${step}`, { skip }, (t) => {
    for (const retryWhileEmpty of [false, true]) for (const action of ["switch", "Restore"]) {
      const label = `${step}, retry while empty: ${retryWhileEmpty}, ${action}`;
      const { root, home, folder, file, open, emptyFolder } = setup(t);
      const other = path.join(folder, `.settings.json.${randomUUID()}.tmp`);
      fs.writeFileSync(other, pending);
      const engine = open();
      const switchOn = (next: typeof engine) => route === "direct" ? next.on("Daily") : switchSet(next);
      const isBackup = (place: string) => path.dirname(place) === folder && isBackupName(path.basename(place));
      const switchWhileEmpty = route === "change set" && step === "publish" && retryWhileEmpty;
      const codex = path.join(root, ".codex", "config.toml");
      if (switchWhileEmpty) {
        fs.mkdirSync(path.dirname(codex));
        fs.writeFileSync(codex, 'model = "gpt-5"\n');
        engine.createProfile("Later");
        engine.addToProfile("Later", "matt", "grill-with-docs");
      }
      let putBack: (() => void) | undefined;
      let copies: string[] = [];
      const emptyAt = (staging: string) => {
        if (putBack) return;
        copies = fs.readdirSync(folder).map((entry) => path.join(folder, entry)).filter((place) => place !== other && (place.endsWith(".tmp") || isBackup(place) || isStageCell(path.basename(place))));
        assert.ok(copies.includes(staging) || copies.includes(path.dirname(staging)), label);
        assert.equal(fs.readFileSync(staging).length === 0, step.endsWith("empty"), label);
        putBack = emptyFolder();
      };
      const { ensurePrivateStaging, applyAcl } = settingsAclOps;
      const { renameSync } = fs;
      const hooks = [
        t.mock.method(settingsAclOps, "ensurePrivateStaging", (...args: Parameters<typeof ensurePrivateStaging>) => {
          if (args[0] === file && path.dirname(args[1]) === folder && step === (isBackup(args[1]) ? "backup empty" : "replacement empty")) emptyAt(args[1]);
          ensurePrivateStaging(...args);
        }),
        t.mock.method(settingsAclOps, "applyAcl", (...args: Parameters<typeof applyAcl>) => {
          if (args[0] === file && path.dirname(args[1]) === folder && step === (isBackup(args[1]) ? "backup access" : "replacement access")) emptyAt(args[1]);
          applyAcl(...args);
        }),
        t.mock.method(fs, "renameSync", (...args: Parameters<typeof renameSync>) => {
          if (args[1] === file && step === "publish") emptyAt(String(args[0]));
          renameSync(...args);
        }),
      ];
      const disposal = step === "dispose" ? atCommittedBackup(t, home, folder, emptyAt) : undefined;
      try {
        if (step === "dispose") switchOn(engine);
        else assert.throws(() => switchOn(engine), (error: unknown) => {
          if (error instanceof assert.AssertionError) throw error;
          return true;
        }, label);
      } finally {
        disposal?.mock.restore();
        for (const hook of hooks) hook.mock.restore();
      }
      assert.ok(putBack, label);
      if (switchWhileEmpty) {
        open().on("Later");
        assert.match(fs.readFileSync(codex, "utf8"), /pd-later/, label);
      } else if (retryWhileEmpty) withWriteLock(home, () => {});
      assert.deepEqual(fs.readdirSync(folder), [], label);
      putBack();
      for (const copy of copies) assert.equal(fs.existsSync(copy), true, label);
      const fresh = open();
      if (action === "switch") {
        switchOn(fresh);
        assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).enabledPlugins["pd-daily@packdeck"], true, label);
      } else {
        fresh.restore();
        assert.equal(fs.readFileSync(file, "utf8"), original, label);
      }
      assert.deepEqual(fs.readdirSync(folder).filter((name) => name.endsWith(".tmp") || isBackup(path.join(folder, name)) || isStageCell(name)), [path.basename(other)], label);
      assert.equal(fs.readFileSync(other, "utf8"), pending, label);
      assert.deepEqual(fs.readdirSync(home).filter((name) => name.startsWith(".settings-write-") || name === ".plugin-waiting.json"), [], label);
    }
  });
}

for (const phase of ["commit", "rollback"]) for (const firstBack of ["settings", "backup", "same-name lookalike"]) test(`${phase} still removes its private backup when ${firstBack} comes back first`, (t) => {
  const { home, folder, file, open, emptyFolder } = setup(t);
  let putBack: ReturnType<typeof emptyFolder> | undefined;
  let backup = "";
  const emptyAt = (place: string) => { backup = place; putBack = emptyFolder(); };
  const { renameSync } = fs;
  const hook = phase === "commit" ? atCommittedBackup(t, home, folder, emptyAt) : t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === file && !putBack) {
      const name = fs.readdirSync(folder).find(isBackupName);
      assert.ok(name);
      emptyAt(path.join(folder, name));
    }
    renameSync(from, to);
  });
  try {
    if (phase === "commit") switchSet(open());
    else assert.throws(() => switchSet(open()), /ENOENT/);
  } finally { hook.mock.restore(); }
  assert.ok(putBack);
  assert.deepEqual(fs.readdirSync(folder), []);
  const name = path.basename(backup);
  if (firstBack === "backup") putBack((entry) => entry === name);
  else putBack((entry) => entry === path.basename(file));
  if (firstBack === "same-name lookalike") fs.writeFileSync(backup, original);
  withWriteLock(home, () => {});
  if (firstBack === "backup") assert.equal(fs.existsSync(backup), true, "the backup alone cannot prove who holds the other link");
  if (firstBack === "same-name lookalike") {
    assert.equal(fs.readFileSync(backup, "utf8"), original);
    fs.renameSync(backup, path.join(folder, "my-copy"));
  }
  putBack();
  open().restore();
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(fs.existsSync(backup), false);
  if (firstBack === "same-name lookalike") assert.equal(fs.readFileSync(path.join(folder, "my-copy"), "utf8"), original);
  assert.equal(fs.existsSync(path.join(home, ".plugin-waiting.json")), false);
});

test("rollback refuses a same-name backup substitution in a folder that reopened", (t) => {
  const { home, folder, file, open, emptyFolder } = setup(t);
  let putBack: ReturnType<typeof emptyFolder> | undefined;
  const { renameSync } = fs;
  const hook = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    renameSync(from, to);
    if (to === file && !putBack) {
      putBack = emptyFolder();
      throw new Error("settings left after publication");
    }
  });
  try { assert.throws(() => switchSet(open()), /settings left after publication/); }
  finally { hook.mock.restore(); }
  assert.ok(putBack);
  assert.deepEqual(filesInLostFolders(home), [file]);
  putBack();
  const backupName = fs.readdirSync(folder).find(isBackupName);
  assert.ok(backupName);
  const backup = path.join(folder, backupName);
  const saved = `${backup}.actual`;
  const lookalike = `${backup}.other`;
  renameSync(backup, saved);
  fs.copyFileSync(saved, backup, fs.constants.COPYFILE_EXCL);
  const installed = fs.readFileSync(file, "utf8");
  assert.notEqual(installed, original);
  assert.deepEqual(filesInLostFolders(home), []);
  assert.throws(() => open().on("Daily"), (error: Error) => /recovery copy.+missing or changed/.test(error.message) && error.message.includes(backup));
  assert.equal(fs.readFileSync(file, "utf8"), installed);
  assert.equal(fs.readFileSync(backup, "utf8"), original);
  renameSync(backup, lookalike);
  renameSync(saved, backup);
  open().restore();
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(fs.readFileSync(lookalike, "utf8"), original);
  assert.equal(fs.existsSync(backup), false);
});

for (const lateOriginal of [false, true]) test(`moving a substitute aside distinguishes a deleted backup from one still away (late original: ${lateOriginal})`, (t) => {
  const { root, home, folder, file, open } = setup(t);
  const { renameSync } = fs;
  const away = path.join(root, "late-original");
  const moved = path.join(root, "my-copy");
  let backup = "";
  const stop = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    renameSync(from, to);
    if (to !== file || backup) return;
    const name = fs.readdirSync(folder).find(isBackupName);
    assert.ok(name);
    backup = path.join(folder, name);
    if (lateOriginal) renameSync(backup, away);
    else fs.unlinkSync(backup);
    fs.writeFileSync(backup, original, { flag: "wx" });
    throw new Error("interrupted after publish");
  });
  try { assert.throws(() => switchSet(open()), /interrupted after publish/); }
  finally { stop.mock.restore(); }
  assert.ok(backup);
  assert.equal(fs.readFileSync(backup, "utf8"), original);
  renameSync(backup, moved);
  withWriteLock(home, () => {});
  if (lateOriginal) {
    assert.notEqual(fs.readFileSync(file, "utf8"), original);
    assert.ok(fs.existsSync(path.join(home, ".plugin-waiting.json")));
    renameSync(away, backup);
    withWriteLock(home, () => {});
  }
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(fs.lstatSync(file).nlink, 1);
  assert.deepEqual(fs.readdirSync(folder), ["settings.json"]);
  assert.equal(fs.readFileSync(moved, "utf8"), original);
  assert.ok(!fs.existsSync(path.join(home, ".plugin-waiting.json")));
  assert.ok(!fs.existsSync(path.join(home, ".plugin-write.json")));
});

for (const route of ["direct", "replacement", "backup"]) for (const failureMode of ["after a complete claim", "with a short first claim"]) test(`restart recovers a private ${route} ${failureMode}`, (t) => {
  const root = scratchFolder(t, "packdeck-staging-restart-");
  const home = path.join(root, "library");
  const secondVolume = process.env.PACKDECK_TEST_SECOND_VOLUME;
  const folder = secondVolume ? plainFolder("packdeck-agent-", secondVolume) : path.join(root, "agent");
  if (secondVolume) t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  else fs.mkdirSync(folder);
  fs.mkdirSync(home);
  if (secondVolume) assert.notEqual(fs.statSync(folder).dev, fs.statSync(home).dev);
  const file = path.join(folder, "settings.json");
  const other = path.join(folder, `.settings.json.${randomUUID()}.tmp`);
  fs.writeFileSync(file, original);
  fs.writeFileSync(other, "", { flag: "wx" });
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { withPluginWrites } from ${JSON.stringify(new URL("../src/plugin-writes.ts", import.meta.url).href)};
    import { atomicWriteSettings, withWriteLock } from ${JSON.stringify(new URL("../src/transaction.ts", import.meta.url).href)};
    const [home, file, route, bytes, phase, failureMode] = process.argv.slice(1);
    const { renameSync, unlinkSync, writeFileSync } = fs;
    const failure = Object.assign(new Error('the library refused the settings record'), { code: 'ENOSPC' });
    let failedCopy;
    if (phase === 'fail' && failureMode === 'with a short first claim') {
      fs.writeFileSync = (target, data, options) => {
        if (!failedCopy && /^\\.settings-write-.*\\.json(?:\\..*\\.next)?$/.test(path.basename(String(target)))) {
          const claim = JSON.parse(String(data)).stage;
          if ((route === 'backup') === path.basename(claim.copy).startsWith('.plugin-backup-')) {
            failedCopy = claim.copy;
            writeFileSync(target, String(data).slice(0, 16), options);
            throw failure;
          }
        }
        return writeFileSync(target, data, options);
      };
    } else if (phase === 'fail') {
      fs.renameSync = (from, to) => {
        if (!failedCopy && route === 'direct' && /^\\.settings-write-.+\\.json$/.test(path.basename(String(to)))) {
          failedCopy = JSON.parse(fs.readFileSync(from, 'utf8')).stage.copy;
          renameSync(from, to);
          throw failure;
        }
        if (route !== 'direct' && to === path.join(home, '.plugin-write.json')) {
          const journal = JSON.parse(fs.readFileSync(from, 'utf8'));
          const candidate = journal.prepared?.find(copy => copy.settings?.inode && (route === 'backup') === path.basename(copy.path).startsWith('.plugin-backup-'));
          if (failedCopy || candidate) {
            failedCopy ??= candidate.path;
            throw failure;
          }
        }
        renameSync(from, to);
      };
      fs.unlinkSync = target => {
        if (failedCopy && path.dirname(String(target)).startsWith(path.dirname(file))) throw Object.assign(new Error('the agent refused cleanup'), { code: 'EACCES' });
        unlinkSync(target);
      };
    }
    const action = () => atomicWriteSettings(file, bytes);
    const attempt = () => withWriteLock(home, () => route === 'direct' ? action() : withPluginWrites(home, action));
    if (phase === 'fail') {
      assert.throws(attempt, /the library refused the settings record/);
      assert.ok(failedCopy);
      assert.equal(fs.existsSync(failedCopy), false, "the failed copy never reached the agent folder");
      try { withWriteLock(home, () => {}); } catch (error) { assert.match(String(error), /refused/); }
    } else {
      withWriteLock(home, () => {});
      attempt();
    }
  `;
  const run = (phase: string) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script, home, file, route, pending, phase, failureMode],
      { env: { ...stripAgentEnv(), HOME: root, USERPROFILE: root }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  run("fail");
  const entries = fs.readdirSync(folder);
  assert.equal(entries.some(isStageCell), failureMode === "after a complete claim", "only a failed cleanup leaves a private cell for restart");
  assert.equal(fs.readFileSync(other, "utf8"), "");
  assert.equal(fs.readFileSync(file, "utf8"), original);
  run("recover");
  assert.deepEqual(fs.readdirSync(folder).sort(), [path.basename(other), "settings.json"].sort());
  assert.equal(fs.readFileSync(other, "utf8"), "");
  assert.equal(fs.readFileSync(file, "utf8"), pending);
  assert.equal(fs.lstatSync(file).nlink, 1);
  assert.deepEqual(fs.readdirSync(home).filter((name) => name.startsWith(".settings-write-") || name.startsWith(".plugin-write")), []);
});

for (const route of ["direct", "change set"]) test(`${route} finishes a published claim even after the next write replaces its inode`, (t) => {
  const { home, folder, file } = setup(t);
  const { renameSync, lstatSync } = fs;
  const after = '{"theme":"light"}\n';
  const closed = new Set<string>();
  let stopped = false;
  const hooks = [t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    renameSync(from, to);
    if (to === file && isStageCell(path.basename(path.dirname(String(from))))) closed.add(path.dirname(String(from)));
  }), t.mock.method(fs, "lstatSync", ((at: fs.PathLike, options?: fs.StatSyncOptions) => {
    if (closed.has(String(at))) {
      stopped = true;
      throw Object.assign(new Error("could not read the empty staging folder"), { code: "EACCES" });
    }
    return lstatSync(at, options);
  }) as typeof fs.lstatSync)];
  const writeTwice = () => {
    atomicWriteSettings(file, pending);
    const first = fs.lstatSync(file, { bigint: true }).ino;
    atomicWriteSettings(file, after);
    assert.notEqual(fs.lstatSync(file, { bigint: true }).ino, first);
  };
  try { withWriteLock(home, () => route === "direct" ? writeTwice() : withPluginWrites(home, writeTwice)); }
  finally { for (const hook of hooks) hook.mock.restore(); }
  assert.equal(stopped, true);
  withWriteLock(home, () => {});
  assert.deepEqual(fs.readdirSync(folder), ["settings.json"]);
  assert.equal(fs.readFileSync(file, "utf8"), after);
  assert.equal(fs.lstatSync(file).nlink, 1);
  assert.deepEqual(fs.readdirSync(home).filter((name) => name.startsWith(".settings-write-") || name === ".plugin-waiting.json" || name === ".plugin-write.json"), []);
});

for (const route of ["direct", "change set"]) test(`${route} switches and restores on a volume that refuses hard links`, (t) => {
  const { home, folder, file, open, emptyFolder } = setup(t);
  const { linkSync } = fs;
  let refused = 0;
  const links = t.mock.method(fs, "linkSync", (source: fs.PathLike, target: fs.PathLike) => {
    if (isStageCell(path.basename(path.dirname(String(source)))) && path.dirname(String(target)) === folder) {
      refused++;
      throw Object.assign(new Error("volume cannot make hard links"), { code: "ENOTSUP" });
    }
    linkSync(source, target);
  });
  const select = (action: () => void) => withWriteLock(home, () => route === "direct" ? action() : withPluginWrites(home, action));
  try {
    let putBack: (() => void) | undefined;
    const { renameSync } = fs;
    const stop = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (!putBack && to === file && isStageCell(path.basename(path.dirname(String(from))))) {
        putBack = emptyFolder();
        throw new Error("agent settings disappeared before publication");
      }
      renameSync(from, to);
    });
    try { assert.throws(() => select(() => atomicWriteSettings(file, pending)), /agent settings disappeared/); }
    finally { stop.mock.restore(); }
    assert.ok(putBack);
    putBack();
    assert.equal(fs.readFileSync(file, "utf8"), original);
    withWriteLock(home, () => {});
    assert.deepEqual(fs.readdirSync(folder), ["settings.json"]);
    if (route === "change set") {
      assert.throws(() => select(() => {
        atomicWriteSettings(file, pending);
        throw new Error("stop after publication");
      }), /stop after publication/);
      assert.equal(fs.readFileSync(file, "utf8"), original);
      assert.deepEqual(fs.readdirSync(folder), ["settings.json"]);
    }
    const engine = open();
    if (route === "direct") engine.on("Daily");
    else switchSet(engine);
    assert.notEqual(fs.readFileSync(file, "utf8"), original);
    assert.equal(fs.lstatSync(file).nlink, 1);
    engine.restore();
    assert.equal(fs.readFileSync(file, "utf8"), original);
    assert.deepEqual(fs.readdirSync(folder), ["settings.json"]);
    assert.ok(refused >= (route === "direct" ? 3 : 5));
  } finally { links.mock.restore(); }
});

// Intent: on Windows a standard user can turn a profile on and off when the settings files already exist, however soon after the file
// was last moved or removed. A file at the name that Packdeck did not write is still left alone, even with the same time and text.
for (const [settings, restored] of [["its own", true], ["its own twice written", true], ["an identical", false]] as const) test(`a stopped change set ${restored ? "puts settings back over" : "leaves alone"} ${settings} file with a creation time Windows carried over`, (t) => {
  carryCreationTimes(t);
  const { home, folder, file, emptyFolder } = setup(t);
  emptyFolder()();
  assert.throws(() => withWriteLock(home, () => withPluginWrites(home, () => {
    if (settings === "its own twice written") atomicWriteSettings(file, '{"theme":"light"}\n');
    atomicWriteSettings(file, pending);
    if (!restored) {
      fs.writeFileSync(path.join(home, "identical"), pending);
      fs.renameSync(file, path.join(home, "published"));
      fs.renameSync(path.join(home, "identical"), file);
    }
    throw new Error("stop after publication");
  })), /stop after publication/);
  assert.equal(fs.readFileSync(file, "utf8"), restored ? original : pending);
  assert.equal(fs.readdirSync(folder).some(isBackupName), !restored);
});

for (const route of ["direct", "change set"]) test(`a ${route} stopped just after publication is finished once the folder's files return, whatever creation time Windows gives them`, (t) => {
  carryCreationTimes(t);
  const { root, home, folder, file, emptyFolder } = setup(t);
  emptyFolder()();
  const { renameSync } = fs;
  const away = path.join(root, "away");
  let putBack = () => {};
  const stop = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    renameSync(from, to);
    if (to !== file) return;
    if (route === "direct") putBack = emptyFolder();
    else {
      const backup = path.join(folder, fs.readdirSync(folder).find(isBackupName)!);
      fs.renameSync(backup, away);
      putBack = () => fs.renameSync(away, backup);
    }
    throw new Error("stop after publication");
  });
  const write = () => atomicWriteSettings(file, pending);
  try { assert.throws(() => withWriteLock(home, () => route === "direct" ? write() : withPluginWrites(home, write)), /stop after publication/); }
  finally { stop.mock.restore(); }
  withWriteLock(home, () => {});
  if (route === "change set") assert.equal(fs.readFileSync(file, "utf8"), pending, "the settings wait for their backup");
  putBack();
  withWriteLock(home, () => {});
  assert.equal(fs.readFileSync(file, "utf8"), route === "direct" ? pending : original);
  assert.deepEqual(fs.readdirSync(folder), ["settings.json"]);
  assert.deepEqual(fs.readdirSync(home).filter((name) => /^\.(settings-write|plugin-w)/.test(name)), []);
});

test("a hook switch that cannot be saved puts settings back over its own file with a creation time Windows carried over", (t) => {
  carryCreationTimes(t);
  const { home, file, open, emptyFolder } = setup(t);
  fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo mine" }] }] } }));
  const engine = open();
  const { id } = engine.hooks().find(({ command }) => command === "echo mine")!;
  engine.toggleHook(id, false);
  const off = fs.readFileSync(file, "utf8");
  emptyFolder()();
  const { renameSync } = fs;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === path.join(home, "disabled-hooks.json")) throw new Error("the record cannot be saved");
    renameSync(from, to);
  });
  assert.throws(() => engine.toggleHook(id, true), (error: Error) => error.message.startsWith("the record cannot be saved") && !error.message.includes("replaced"));
  assert.equal(fs.readFileSync(file, "utf8"), off);
});

test("hooks switched together and stopped by a new reader put settings back over their own files with a creation time Windows carried over", (t) => {
  carryCreationTimes(t);
  const { root, file, open, emptyFolder } = setup(t);
  const before = JSON.stringify({ hooks: { PreToolUse: ["one", "two", "three"].map((name) => ({ matcher: "Bash", hooks: [{ type: "command", command: `echo ${name}` }] })) } });
  fs.writeFileSync(file, before);
  const engine = open();
  const ids = engine.hooks().filter(({ command }) => command?.startsWith("echo ")).map(({ id }) => id);
  assert.equal(ids.length, 3);
  emptyFolder()();
  const { renameSync } = fs;
  let written = 0;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    renameSync(from, to);
    // Grok Build reads Claude Code's hooks too, so once it is there the third hook has a reader nobody confirmed.
    if (to === file && ++written === 2) fs.mkdirSync(path.join(root, ".grok"));
  });
  const { needsConfirmation, changed } = engine.toggleHooksMany(ids.map((id) => ({ id, enabled: false, harness: "claude" })), { askShared: true });
  assert.deepEqual({ changed, asked: needsConfirmation?.map(({ readers }) => readers) }, { changed: false, asked: ids.map(() => ["claude", "grok"]) });
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

// Intent: the same ask, for the record a later Restore removes the profile's plugin by. The whole engine needs Windows' own file
// modes, so only Windows runs this one.
test("a profile deleted, cleared by Restore and made again at once keeps its plugin record", { skip: process.platform !== "win32" && "only Windows runs the whole engine with its own file modes" }, (t) => {
  const { home, open } = setup(t);
  const engine = open();
  engine.on("Daily");
  engine.off("Daily");
  engine.deleteProfile("Daily");
  engine.restore();
  const record = path.join(home, "generated", "published", "pd-daily.json");
  assert.equal(fs.existsSync(record), false);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "matt", "tdd");
  assert.deepEqual(engine.on("Daily").effects.filter((line) => line.includes("could not keep its record")), []);
  assert.equal(fs.existsSync(record), true);
});

// Intent: the same ask, for the copies Packdeck keeps beside the settings. Its notices ask people to move a file aside from their names.
for (const moved of ["staged copy", "private link", "backup", "removed file"]) test(`a ${moved} moved back after another file stood at its name is still removed, whatever creation time Windows gives it`, (t) => {
  carryCreationTimes(t);
  const { root, home, folder, file, emptyFolder } = setup(t);
  const { renameSync, unlinkSync } = fs;
  let putBack: (() => void) | undefined;
  const stopWrite = () => {
    putBack = emptyFolder();
    throw new Error("the settings folder emptied");
  };
  const removes = moved === "removed file";
  const stop = removes ? atCommittedBackup(t, home, folder, () => { putBack = emptyFolder(); }) : moved === "backup"
    ? t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => { renameSync(from, to); if (!putBack && to === file) stopWrite(); })
    : t.mock.method(fs, "unlinkSync", (place: fs.PathLike) => { if (!putBack && String(place).endsWith(".tmp") && path.dirname(String(place)) === folder) stopWrite(); unlinkSync(place); });
  const change = () => withWriteLock(home, () => withPluginWrites(home, () => removes ? atomicRemoveSettings(file, { confirm() {} }) : atomicWriteSettings(file, pending)));
  try {
    if (removes) change();
    else assert.throws(change, /the settings folder emptied/);
  } finally { stop.mock.restore(); }
  putBack!();
  const names = fs.readdirSync(folder);
  const place = moved === "private link" ? path.join(folder, names.find(isStageCell)!, "owned")
    : path.join(folder, names.find((name) => moved === "backup" || removes ? isBackupName(name) : name.endsWith(".tmp"))!);
  const own = path.join(root, "own"), other = path.join(root, "other"), text = fs.readFileSync(place, "utf8");
  fs.renameSync(place, own);
  fs.writeFileSync(place, text);
  fs.renameSync(place, other);
  fs.renameSync(own, place);
  withWriteLock(home, () => {});
  if (!removes) assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.deepEqual(fs.readdirSync(folder), removes ? [] : ["settings.json"]);
  assert.equal(fs.readFileSync(other, "utf8"), text);
});

// Intent: a virus scanner reading a new settings copy must not stop a profile switch on Windows; VISION.md: a file edited by hand is
// still left as it is, here with its size and write time put back so that only its change time tells. From the removal of the copy's
// name on, each file call that can see the agent's folder is tried in turn; one between two others looks the same as the later one.
// Windows tries every fourth, since each write there starts a program to read access rules.
const FILE_CALLS = ["lstatSync", "statSync", "fstatSync", "openSync", "readSync", "readFileSync", "readdirSync", "writeFileSync", "renameSync", "unlinkSync", "rmdirSync", "rmSync"] as const;
// The settings in use are checked last, so an edit of the private copy can be missed for this many calls. It then becomes the settings.
const LAST_LOOKS = 12;
const everyStep = process.platform === "win32" ? 4 : 1;
for (const [route, settled] of Object.entries({ direct: pending, "change set": pending, rollback: original, "next write": '{"theme":"light"}\n', "next removal": undefined, "next rollback": original, "next removal rollback": pending })) {
  for (const edited of [false, true]) test(`bounded check: a ${route} ${edited ? "never overwrites an edit made as" : "finishes whenever"} a program reading a removed settings copy closes it`, (t) => {
    const next = route.startsWith("next"), rollsBack = route.endsWith("rollback"), text = route === "rollback" ? original : pending;
    const edit = text.replace("dark", "dusk");
    for (let at = 0; ; at += everyStep) {
      const root = scratchFolder(t, "packdeck-late-reader-"), home = path.join(root, "home"), folder = path.join(root, "agent"), file = path.join(folder, "settings.json");
      fs.mkdirSync(home);
      fs.mkdirSync(folder);
      fs.writeFileSync(file, original);
      const real = { ...fs };
      const reads = (place: string) => path.dirname(place) === folder && (route === "rollback" ? isBackupName(path.basename(place)) : place.endsWith(".tmp"));
      const close = lateReader(t, reads);
      let copy = "", step = -1, replacing = -1, inode = 0n, closed = false;
      const named = () => [copy, ...real.readdirSync(folder).map((name) => path.join(folder, name))].find((place) => inode && real.lstatSync(place, { bigint: true, throwIfNoEntry: false })?.ino === inode);
      const follow = (place: string) => {
        copy = place;
        real.utimesSync(copy, 1000, 1000);
        inode = real.lstatSync(copy, { bigint: true }).ino;
      };
      for (const name of FILE_CALLS) {
        const call = fs[name] as (...args: unknown[]) => unknown;
        t.mock.method(fs, name, (...args: unknown[]) => {
          if (inode && replacing < 0 && (name === "renameSync" ? args[1] : /^(rm|unlink)Sync$/.test(name) && args[0]) === file) replacing = step + 1;
          if (inode && args.slice(0, 2).some((arg, i) => (i === 0 && typeof arg === "number") || String(arg).startsWith(folder)) && ++step === at) {
            const place = named();
            if (place) {
              if (edited) {
                real.writeFileSync(place, edit);
                real.utimesSync(place, 1000, 1000);
              }
              closed = true;
              close(place);
            }
          }
          const link = !inode && !next && name === "unlinkSync" && reads(String(args[0])) ? real.readdirSync(folder).filter(isStageCell).map((cell) => path.join(folder, cell, "owned"))
            .find((place) => real.lstatSync(place).ino === real.lstatSync(String(args[0])).ino) : undefined;
          const result = Reflect.apply(call, fs, args);
          if (link) follow(link);
          return result;
        });
      }
      const confirm = () => assert.equal(fs.readFileSync(file, "utf8"), pending, "the settings changed");
      const undoes = route === "next removal rollback";
      const write = () => {
        atomicWriteSettings(file, pending);
        if (next) follow(file);
      };
      const change = () => {
        if (!undoes) write();
        if (route === "next write") atomicWriteSettings(file, settled!, { confirm });
        if (route.startsWith("next removal")) atomicRemoveSettings(file, { confirm });
        if (rollsBack) throw new Error("stop after publication");
      };
      let stopped = "";
      try {
        withWriteLock(home, () => {
          if (undoes) write();
          return route === "change set" || rollsBack ? withPluginWrites(home, change) : change();
        });
      }
      catch (error) { stopped = (error as Error).message; }
      const kept = named();
      inode = 0n;
      // restoreAll undoes the oldest mock first, which leaves lateReader's unlinkSync in place: one more layer a step, each keeping every call.
      t.mock.restoreAll();
      Object.assign(fs, { unlinkSync: real.unlinkSync });
      if (!closed) {
        close();
        assert.ok(replacing >= 0 && at > replacing, "every step up to the replacement was tried");
        break;
      }
      const live = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
      if (edited) {
        assert.ok(kept && fs.readFileSync(kept, "utf8") === edit || (next && at >= replacing && replacing >= 0), `the edit at step ${at} was lost`);
        assert.ok(replacing < 0 || at >= replacing - LAST_LOOKS, `the edit at step ${at} did not stop the replacement at step ${replacing}`);
      } else assert.deepEqual({ stopped, live, left: fs.readdirSync(folder) }, { stopped: rollsBack ? "stop after publication" : "", live: settled, left: settled ? ["settings.json"] : [] }, `closed at step ${at}`);
    }
  });
}

test("a refused write leaves no private copy when a program reading it closes it during the cleanup", (t) => {
  const { home, folder, file } = setup(t);
  const { renameSync } = fs;
  let closed = false;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    const retiring = path.basename(String(to)).startsWith(".settings-write-") && JSON.parse(fs.readFileSync(from, "utf8")).stage?.retiring;
    renameSync(from, to);
    if (!retiring || closed) return;
    closed = true;
    close(path.join(folder, fs.readdirSync(folder).find(isStageCell)!, "owned"));
  });
  const close = lateReader(t, (place) => path.dirname(place) === folder && place.endsWith(".tmp"));
  const confirm = () => { if (!fs.readdirSync(folder).some((name) => name.endsWith(".tmp"))) throw new Error("the switch was refused"); };
  assert.throws(() => withWriteLock(home, () => atomicWriteSettings(file, pending, { confirm })), { message: "the switch was refused" });
  assert.ok(closed);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.deepEqual(fs.readdirSync(folder), ["settings.json"]);
});

test("a direct publication can finish retirement when the save fails before rename", (t) => {
  const { home, folder, file } = setup(t);
  const { renameSync } = fs;
  let refused = false;
  const hook = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (!refused && /^\.settings-write-.*\.json$/.test(path.basename(String(to))) &&
      JSON.parse(fs.readFileSync(from, "utf8")).stage?.retiring) {
      refused = true;
      throw Object.assign(new Error("retirement save refused"), { code: "ENOSPC" });
    }
    renameSync(from, to);
  });
  const after = '{"theme":"light"}\n';
  try {
    withWriteLock(home, () => {
      atomicWriteSettings(file, pending);
      atomicWriteSettings(file, after);
    });
  } finally { hook.mock.restore(); }
  assert.ok(refused);
  withWriteLock(home, () => {});
  assert.equal(fs.readFileSync(file, "utf8"), after);
  assert.deepEqual(fs.readdirSync(folder), ["settings.json"]);
  assert.deepEqual(fs.readdirSync(home).filter((name) => name.startsWith(".settings-write-")), []);
});

for (const route of ["direct", "change set", "rollback"]) test(`${route} keeps an edit made during the staging unlink`, (t) => {
  const { home, folder, file } = setup(t);
  const { unlinkSync } = fs;
  const edited = '{"theme":"written during the final unlink"}\n';
  let tripped = false;
  const hook = t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
    unlinkSync(target);
    const name = path.basename(String(target));
    if (!tripped && path.dirname(String(target)) === folder && (route === "rollback" ? isBackupName(name) : name.endsWith(".tmp"))) {
      tripped = true;
      fs.writeFileSync(file, edited);
    }
  });
  const action = () => {
    atomicWriteSettings(file, pending);
    if (route === "rollback") throw new Error("stop after publication");
  };
  try {
    assert.throws(() => withWriteLock(home, () => route === "direct" ? action() : withPluginWrites(home, action)));
  } finally { hook.mock.restore(); }
  assert.ok(tripped);
  assert.equal(fs.readFileSync(file, "utf8"), edited);
  if (route === "rollback") {
    assert.throws(() => withWriteLock(home, () => {}), /changed outside Packdeck|changed permissions/);
    assert.equal(fs.readFileSync(file, "utf8"), edited);
  }
});

for (const route of ["direct", "change set"]) test(`${route} refuses a linked agent home repointed during the staging unlink`, (t) => {
  const { root, folder, open } = setup(t);
  const first = path.join(root, "first-agent");
  const second = path.join(root, "second-agent");
  fs.renameSync(folder, first);
  fs.mkdirSync(second);
  fs.writeFileSync(path.join(second, "settings.json"), original);
  fs.symlinkSync(first, folder, "junction");
  const { unlinkSync } = fs;
  let redirected = false;
  const hook = t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
    unlinkSync(target);
    if (!redirected && path.dirname(String(target)) === first && String(target).endsWith(".tmp")) {
      redirected = true;
      unlinkSync(folder);
      fs.symlinkSync(second, folder, "junction");
    }
  });
  try { assert.throws(() => route === "direct" ? open().on("Daily") : switchSet(open()), /moved|changed|no longer/); }
  finally { hook.mock.restore(); }
  assert.ok(redirected);
  for (const agent of [first, second]) {
    assert.equal(fs.readFileSync(path.join(agent, "settings.json"), "utf8"), original);
    assert.deepEqual(fs.readdirSync(agent), ["settings.json"]);
  }
});

for (const route of ["direct", "replacement", "backup"]) test(`${route} keeps an edit before the first claim is saved`, (t) => {
  const { home, file } = setup(t);
  const { renameSync } = fs;
  const edited = '{"theme":"hand edit"}\n';
  let anchor: string | undefined;
  const hook = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (path.dirname(String(to)) === home && /^\.settings-write-.*\.json$/.test(path.basename(String(to)))) {
      const { stage } = JSON.parse(fs.readFileSync(from, "utf8"));
      if ((route === "backup") === isBackupName(path.basename(stage.copy)) && !anchor) {
        const privateFile: string = stage.anchor;
        assert.equal(fs.statSync(privateFile).size, 0);
        fs.writeFileSync(privateFile, edited);
        anchor = privateFile;
        throw new Error("the first claim did not save");
      }
    }
    renameSync(from, to);
  });
  const action = () => atomicWriteSettings(file, pending);
  try {
    assert.throws(() => withWriteLock(home, () => route === "direct" ? action() : withPluginWrites(home, action)), (error: Error) => {
      assert.match(error.message, /the first claim did not save/);
      assert.ok(anchor && error.message.includes(anchor), error.message);
      return true;
    });
  } finally { hook.mock.restore(); }
  assert.ok(anchor);
  assert.equal(fs.readFileSync(anchor, "utf8"), edited);
  assert.equal(fs.readFileSync(file, "utf8"), original);
});

for (const route of ["direct", "change set"]) test(`${route} names an edited private source and retires the claim once it is moved aside`, (t) => {
  const { root, home, folder, file, open } = setup(t);
  const { unlinkSync } = fs;
  const edited = '{"theme":"edited private source"}\n';
  let anchor: string | undefined;
  const hook = t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
    if (!anchor && path.dirname(String(target)) === folder && String(target).endsWith(".tmp")) {
      const copy = fs.statSync(target, { bigint: true });
      const linked = fs.readdirSync(folder).filter(isStageCell).map((cell) => path.join(folder, cell, "owned"))
        .find((place) => fs.lstatSync(place, { bigint: true, throwIfNoEntry: false })?.ino === copy.ino);
      assert.ok(linked);
      unlinkSync(target);
      fs.writeFileSync(linked, edited);
      anchor = linked;
      return;
    }
    unlinkSync(target);
  });
  const action = () => atomicWriteSettings(file, pending);
  try {
    assert.throws(() => withWriteLock(home, () => route === "direct" ? action() : withPluginWrites(home, action)), (error: Error) => {
      assert.ok(anchor && error.message.includes(anchor), error.message);
      return true;
    });
  } finally { hook.mock.restore(); }
  assert.ok(anchor);
  const engine = open();
  if (route === "change set") assert.throws(() => withWriteLock(home, () => {}), (error: Error) => error.message.includes(anchor!));
  else assert.ok([...engine.restore(), ...engine.recoveryNotices()].some((note) => note.includes(anchor!)));
  assert.equal(fs.readFileSync(anchor, "utf8"), edited);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  const aside = path.join(root, "edited-settings.json");
  fs.renameSync(anchor, aside);
  withWriteLock(home, () => {});
  assert.equal(fs.readFileSync(aside, "utf8"), edited);
  assert.deepEqual(fs.readdirSync(folder), ["settings.json"]);
  assert.deepEqual(fs.readdirSync(home).filter((name) => /^\.(?:settings-write|plugin-write|plugin-waiting)/.test(name)), []);
});

for (const disposal of ["moved aside", "removed"] as const) test(`a settings copy changed by hand stops recovery only until it is ${disposal}`, (t) => {
  const { home, folder, file, open } = setup(t);
  const { unlinkSync } = fs;
  const { applyAcl } = settingsAclOps;
  let copy: string | undefined;
  const edited = '{"theme":"mine"}\n';
  const update = t.mock.method(settingsAclOps, "applyAcl", (...args: Parameters<typeof applyAcl>) => {
    applyAcl(...args);
    if (args[0] === file && path.basename(args[1]).endsWith(".tmp")) {
      copy = args[1];
      fs.writeFileSync(copy, edited);
      throw new Error("stopped after the edit");
    }
  });
  const unlink = t.mock.method(fs, "unlinkSync", (place: fs.PathLike) => {
    if (place === copy) throw new Error("cannot unlink during this stop");
    unlinkSync(place);
  });
  try { assert.throws(() => switchSet(open()), /stopped after the edit/); }
  finally { update.mock.restore(); unlink.mock.restore(); }
  assert.ok(copy);
  assert.throws(() => withWriteLock(home, () => {}), (error: Error) => error.message.includes(copy!));
  assert.equal(fs.readFileSync(copy, "utf8"), edited);
  const aside = path.join(folder, "my-edited-copy");
  if (disposal === "moved aside") fs.renameSync(copy, aside);
  else fs.rmSync(copy);
  withWriteLock(home, () => {});
  assert.equal(fs.existsSync(path.join(home, ".plugin-waiting.json")), false);
  assert.equal(fs.existsSync(path.join(home, ".plugin-write.json")), false);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.deepEqual(fs.readdirSync(folder).filter(isStageCell), []);
  if (disposal === "moved aside") assert.equal(fs.readFileSync(aside, "utf8"), edited);
});

test("an already unlinked backup does not make an open folder read as inaccessible", (t) => {
  const { home, folder, open } = setup(t);
  const { unlinkSync } = fs;
  let removed = false;
  const hook = t.mock.method(fs, "unlinkSync", (place: fs.PathLike) => {
    unlinkSync(place);
    if (path.dirname(String(place)) === folder && isBackupName(path.basename(String(place)))) {
      removed = true;
      throw Object.assign(new Error("stopped after unlink"), { code: "EIO" });
    }
  });
  try { switchSet(open()); } finally { hook.mock.restore(); }
  assert.equal(removed, true);
  withWriteLock(home, () => {});
  assert.deepEqual(foldersAwaitingCleanup(home), []);
  assert.equal(fs.readdirSync(folder).some(isBackupName), false);
  assert.doesNotMatch(switchSet(open()).effects.join("\n"), /could not open.+remove its recovery copies/);
});

for (const returnsLate of [false, true]) test(`a completed backup truncated by its creator is kept (late return: ${returnsLate})`, (t) => {
  const { home, folder, open, emptyFolder } = setup(t);
  let putBack: ReturnType<typeof emptyFolder> | undefined;
  let backup = "";
  const hook = atCommittedBackup(t, home, folder, (place) => {
    backup = place;
    fs.truncateSync(backup, 0);
    if (returnsLate) putBack = emptyFolder();
  });
  try { switchSet(open()); } finally { hook.mock.restore(); }
  assert.ok(backup);
  if (putBack) {
    withWriteLock(home, () => {});
    assert.equal(fs.existsSync(backup), false);
    putBack();
  }
  withWriteLock(home, () => {});
  assert.equal(fs.readFileSync(backup, "utf8"), "");
  assert.ok(open().recoveryNotices().some((notice) => notice.includes(backup)));
});

for (const replaced of ["replacement", "backup"]) test(`a different inode at the private ${replaced} name is never adopted`, (t) => {
  const { root, file, open } = setup(t);
  const { applyAcl } = settingsAclOps;
  const saved = path.join(root, "packdecks-copy");
  let occupied: string | undefined;
  const hook = t.mock.method(settingsAclOps, "applyAcl", (...args: Parameters<typeof applyAcl>) => {
    applyAcl(...args);
    const [source, target] = args;
    if (source === file && (isBackupName(path.basename(target)) === (replaced === "backup"))) {
      fs.renameSync(target, saved);
      fs.copyFileSync(saved, target, fs.constants.COPYFILE_EXCL);
      occupied = target;
    }
  });
  try { assert.throws(() => switchSet(open()), /changed|could not show|cannot show/); } finally { hook.mock.restore(); }
  assert.ok(occupied);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  const other = path.join(root, "other-inode");
  fs.renameSync(occupied, other);
  assert.deepEqual(fs.readFileSync(other), fs.readFileSync(saved));
  fs.renameSync(saved, occupied);
  open().restore();
  assert.equal(fs.existsSync(occupied), false);
  assert.equal(fs.existsSync(other), true);
});

for (const copyKind of ["direct replacement", "change-set replacement", "change-set backup"]) for (const scenario of ["preserved", "reowned", "edited", "truncated"]) {
  test(`${copyKind} recovery checks the preserved owner (${scenario})`, { skip: process.platform !== "linux" }, (t) => {
    const { folder, file, open, emptyFolder } = setup(t);
    const handEdit = scenario === "truncated" ? "" : '{"theme":"mine"}\n';
    const edited = scenario === "edited" || scenario === "truncated";
    const originalOwner = process.getuid!() + 12345;
    const { lstatSync, chownSync } = fs;
    const { applyAcl } = settingsAclOps;
    const originalInode = lstatSync(file, { bigint: true }).ino;
    const owners = new Map([[originalInode, originalOwner]]);
    let putBack: ReturnType<typeof emptyFolder> | undefined;
    let copy: string | undefined;
    const lookup = t.mock.method(fs, "lstatSync", ((place: fs.PathLike, options?: fs.StatSyncOptions) => {
      const info = lstatSync(place, options as never) as fs.BigIntStats | fs.Stats | undefined;
      const owner = info && owners.get(BigInt(info.ino));
      if (info && owner !== undefined) Object.assign(info, { uid: typeof info.uid === "bigint" ? BigInt(owner) : owner });
      return info;
    }) as typeof fs.lstatSync);
    const changeOwner = t.mock.method(fs, "chownSync", (place: fs.PathLike, uid: number, gid: number) => {
      if (path.dirname(String(place)) !== folder) return chownSync(place, uid, gid);
      assert.equal(uid, originalOwner);
      owners.set(lstatSync(place, { bigint: true }).ino, uid);
    });
    const interrupt = t.mock.method(settingsAclOps, "applyAcl", (...args: Parameters<typeof applyAcl>) => {
      applyAcl(...args);
      if (!copy && args[0] === file && isBackupName(path.basename(args[1])) === (copyKind === "change-set backup")) {
        copy = args[1];
        assert.equal(fs.lstatSync(copy).uid, originalOwner);
        if (edited) {
          fs.writeFileSync(copy, handEdit);
          if (copyKind !== "change-set backup") throw new Error("stopped after the edit");
        } else putBack = emptyFolder();
      }
    });
    try {
      assert.throws(() => copyKind === "direct replacement" ? open().on("Daily") : switchSet(open()), (error: unknown) => {
        if (error instanceof assert.AssertionError) throw error;
        return true;
      });
      assert.ok(copy);
      if (edited) {
        assert.equal(fs.readFileSync(copy, "utf8"), handEdit);
        if (copyKind === "direct replacement") {
          const next = open();
          assert.ok([...next.restore(), ...next.recoveryNotices()].some((note) => note.includes(path.basename(copy!))));
          assert.equal(fs.readFileSync(copy, "utf8"), handEdit);
        }
        const aside = path.join(folder, "my-edited-copy");
        fs.renameSync(copy, aside);
        open().restore();
        assert.equal(fs.readFileSync(aside, "utf8"), handEdit);
      } else {
        assert.ok(putBack);
        putBack();
        if (scenario === "reowned") owners.set(lstatSync(copy, { bigint: true }).ino, originalOwner + 1);
        const next = open();
        const notes = [...next.restore(), ...next.recoveryNotices()];
        assert.equal(fs.existsSync(copy), scenario === "reowned");
        if (scenario === "reowned") assert.ok(notes.some((note) => note.includes(path.basename(copy!))), notes.join("\n"));
      }
      assert.equal(fs.readFileSync(file, "utf8"), original);
    } finally {
      interrupt.mock.restore();
      changeOwner.mock.restore();
      lookup.mock.restore();
    }
  });
}

test("a change set keeps an identical file at its staging name until the actual copy returns", (t) => {
  const { root, home, folder, file, open, emptyFolder, staged } = setup(t);
  let putBack: (() => void) | undefined;
  const { unlinkSync } = fs;
  const stop = t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
    if (!putBack && path.dirname(String(target)) === folder && String(target).endsWith(".tmp")) {
      putBack = emptyFolder();
      throw new Error("agent folder emptied before detachment");
    }
    unlinkSync(target);
  });
  try { assert.throws(() => withWriteLock(home, () => withPluginWrites(home, () => atomicWriteSettings(file, pending))), /agent folder emptied before detachment/); }
  finally { stop.mock.restore(); }
  assert.ok(putBack);
  putBack();
  const copy = staged();
  const saved = path.join(root, "actual-copy");
  fs.renameSync(copy, saved);
  fs.writeFileSync(copy, pending);

  const engine = open();
  const notices = [...engine.restore(), ...engine.recoveryNotices()];
  assert.ok(notices.some((line) => line.includes(path.basename(copy))), notices.join("\n"));
  assert.equal(fs.readFileSync(copy, "utf8"), pending);
  fs.renameSync(copy, path.join(root, "other-file"));
  fs.renameSync(saved, copy);

  engine.restore();
  assert.equal(fs.existsSync(copy), false);
  assert.equal(fs.readFileSync(path.join(root, "other-file"), "utf8"), pending);
});

test("recovery does not unlink an ordinary name in a settings claim", (t) => {
  const { home, folder, closeDuringWrite, open } = setup(t);
  const originalCopy = closeDuringWrite();
  const record = fs.readdirSync(home).find((name) => /^\.settings-write-[0-9a-f]{64}\.json$/.test(name));
  assert.ok(record);
  const saved = path.join(home, record);
  const { stage } = JSON.parse(fs.readFileSync(saved, "utf8"));
  assert.equal(stage.copy, originalCopy);
  const renamed = path.join(folder, "my-notes.json");
  fs.renameSync(originalCopy, renamed);
  fs.unlinkSync(saved);
  const { edited: _edited, retiring: _retiring, complete: _complete, ...claimed } = { ...stage, copy: renamed };
  const hash = createHash("sha256").update(JSON.stringify(claimed)).digest("hex");
  fs.writeFileSync(path.join(home, `.settings-write-${hash}.json`), JSON.stringify({ stage: { ...stage, copy: renamed } }), { flag: "wx" });
  const engine = open();
  const notes = [...engine.restore(), ...engine.recoveryNotices()];
  assert.equal(fs.readFileSync(renamed, "utf8"), pending);
  assert.ok(notes.some((notice) => notice.includes(renamed)), notes.join("\n"));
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

for (const change of ["mode", "acl"] as const) test(`waited rollback keeps rollback owed when backup ${change} changes`, { skip: process.platform === "win32" }, (t) => {
  const { home, folder, file, open, emptyFolder } = setup(t);
  fs.chmodSync(file, 0o600);
  let putBack: ReturnType<typeof emptyFolder> | undefined;
  const { renameSync } = fs;
  const hook = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    renameSync(from, to);
    if (to === file && !putBack) {
      putBack = emptyFolder();
      throw new Error("settings left after publication");
    }
  });
  try { assert.throws(() => switchSet(open()), /settings left after publication/); }
  finally { hook.mock.restore(); }
  assert.ok(putBack);
  assert.deepEqual(filesInLostFolders(home), [file]);
  putBack();
  const backupName = fs.readdirSync(folder).find(isBackupName);
  assert.ok(backupName);
  const backup = path.join(folder, backupName);
  const installed = fs.readFileSync(file, "utf8");
  assert.notEqual(installed, original);
  const origReadAcl = settingsAclOps.readAcl;
  const aclMock = change === "acl" ? t.mock.method(settingsAclOps, "readAcl", (target: string) =>
    path.resolve(target) === path.resolve(backup) ? "user::rw-\nuser:12345:r--\ngroup::---\nmask::r--\nother::---" : origReadAcl(target),
  ) : undefined;
  if (change === "mode") fs.chmodSync(backup, 0o644);
  try {
    assert.throws(() => open().on("Daily"), (error: Error) => error.message.includes(backup));
    assert.equal(fs.readFileSync(file, "utf8"), installed);
    assert.equal(fs.existsSync(path.join(home, ".plugin-write.json")), true);
    assert.deepEqual(open().recoveryNotices(), []);
  } finally {
    aclMock?.mock.restore();
    if (change === "mode") fs.chmodSync(backup, 0o600);
  }
  open().restore();
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.deepEqual(fs.readdirSync(folder), ["settings.json"]);
  assert.equal(fs.existsSync(path.join(home, ".plugin-write.json")), false);
  assert.equal(fs.existsSync(path.join(home, ".plugin-waiting.json")), false);
});

for (const change of ["mode", "acl"] as const) test(`waited rollback still leaves a live settings file whose ${change} changed`, { skip: process.platform === "win32" }, (t) => {
  const { home, folder, file, open, emptyFolder } = setup(t);
  fs.chmodSync(file, 0o600);
  let putBack: ReturnType<typeof emptyFolder> | undefined;
  const { renameSync } = fs;
  const hook = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    renameSync(from, to);
    if (to === file && !putBack) {
      putBack = emptyFolder();
      throw new Error("settings left after publication");
    }
  });
  try { assert.throws(() => switchSet(open()), /settings left after publication/); }
  finally { hook.mock.restore(); }
  assert.ok(putBack);
  putBack();
  const installed = fs.readFileSync(file, "utf8");
  const origReadAcl = settingsAclOps.readAcl;
  const aclMock = change === "acl" ? t.mock.method(settingsAclOps, "readAcl", (target: string) =>
    path.resolve(target) === path.resolve(file) ? "user::rw-\nuser:12345:r--\ngroup::---\nmask::r--\nother::---" : origReadAcl(target),
  ) : undefined;
  if (change === "mode") fs.chmodSync(file, 0o644);
  try {
    withWriteLock(home, () => {});
    assert.equal(fs.readFileSync(file, "utf8"), installed);
    assert.equal(fs.existsSync(path.join(home, ".plugin-write.json")), false);
    assert.ok(open().recoveryNotices().some((notice) => notice.includes(file)));
  } finally {
    aclMock?.mock.restore();
  }
});

test("private-stage notices name the actual private anchor or staging cell on rename-only, post-detachment and replaced-cell conflicts", (t) => {
  const tmpPattern = /\.settings\.json\.[0-9a-f-]+\.tmp/;
  const backupPattern = /\.plugin-backup-[0-9a-f-]+/;
  const refuseLinks = (folder: string) => {
    const { linkSync } = fs;
    return t.mock.method(fs, "linkSync", (source: fs.PathLike, target: fs.PathLike) => {
      if (isStageCell(path.basename(path.dirname(String(source)))) && path.dirname(String(target)) === folder) {
        throw Object.assign(new Error("volume cannot make hard links"), { code: "ENOTSUP" });
      }
      linkSync(source, target);
    });
  };

  // Rename-only: createPrivateOwnedFile, saved.save and atomicWriteSettings refuse name the private anchor.
  {
    const { home, folder, file } = setup(t);
    const links = refuseLinks(folder);
    const { renameSync, unlinkSync } = fs;
    let anchor = "";
    const edited = '{"theme":"edited private"}\n';
    const saveFail = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (path.dirname(String(to)) === home && /^\.settings-write-.*\.json$/.test(path.basename(String(to)))) {
        const parsed = JSON.parse(fs.readFileSync(from, "utf8"));
        if (parsed.stage?.complete && !anchor) {
          anchor = parsed.stage.anchor;
          fs.writeFileSync(anchor, edited);
          throw new Error("complete claim save refused");
        }
      }
      renameSync(from, to);
    });
    try {
      assert.throws(() => withWriteLock(home, () => atomicWriteSettings(file, pending)), (error: Error) => {
        assert.ok(anchor && error.message.includes(anchor), error.message);
        assert.doesNotMatch(error.message, tmpPattern);
        return true;
      });
    } finally { saveFail.mock.restore(); }
    assert.equal(fs.readFileSync(anchor, "utf8"), edited);
    // Direct recovery on a rename-only volume names the anchor on EACCES and on relocated folder conflicts.
    const cell = path.dirname(anchor);
    fs.writeFileSync(anchor, pending);
    const denyUnlink = t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
      if (String(target) === anchor) throw Object.assign(new Error("cannot unlink private anchor"), { code: "EACCES" });
      unlinkSync(target);
    });
    try {
      takeRecoveryNotes(home);
      withWriteLock(home, () => {});
      const eaccesNotes = takeRecoveryNotes(home);
      assert.ok(eaccesNotes.some((line) => line.includes(anchor) && !tmpPattern.test(line)), eaccesNotes.join("\n"));
    } finally { denyUnlink.mock.restore(); }
    const saved = `${folder}.saved`;
    fs.renameSync(folder, saved);
    fs.mkdirSync(folder);
    fs.renameSync(path.join(saved, path.basename(cell)), cell);
    withWriteLock(home, () => {});
    const relocatedAnchorNotes = takeRecoveryNotes(home);
    assert.ok(relocatedAnchorNotes.some((line) => line.includes(anchor) && !tmpPattern.test(line)), relocatedAnchorNotes.join("\n"));
    fs.unlinkSync(anchor);
    withWriteLock(home, () => {});
    const relocatedCellNotes = takeRecoveryNotes(home);
    assert.ok(relocatedCellNotes.some((line) => line.includes(cell) && !line.includes(anchor) && !tmpPattern.test(line)), relocatedCellNotes.join("\n"));
    fs.rmdirSync(cell);
    fs.rmdirSync(folder);
    fs.renameSync(saved, folder);
    // createPrivateOwnedFile catch on rename-only volume names the private anchor, not the absent .tmp.
    const world2 = setup(t);
    links.mock.restore();
    const links2 = refuseLinks(world2.folder);
    let anchor2 = "";
    const { writeFileSync } = fs;
    const failWrite = t.mock.method(fs, "writeFileSync", (target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
      const cells = fs.readdirSync(world2.folder).filter(isStageCell).map((name) => path.resolve(world2.folder, name));
      const matched = writtenPath(target, cells);
      if (matched && path.basename(matched) === "owned" && cells.includes(path.dirname(matched))) {
        anchor2 = matched;
        writeFileSync(target, '{"theme":"partial"}\n', options);
        throw new Error("write failed on rename-only anchor");
      }
      return writeFileSync(target, data, options);
    });
    try {
      assert.throws(() => withWriteLock(world2.home, () => atomicWriteSettings(world2.file, pending)), (error: Error) => {
        assert.ok(anchor2 && error.message.includes(`Packdeck kept ${anchor2}`), error.message);
        assert.doesNotMatch(error.message, tmpPattern);
        return true;
      });
    } finally {
      failWrite.mock.restore();
      links2.mock.restore();
    }
  }

  // Rename-only rollback: missing or replaced private backup names the private cell or anchor, never .plugin-backup-*.
  for (const fault of ["missing", "replaced"] as const) {
    const { folder, file, open } = setup(t);
    const links = refuseLinks(folder);
    const { renameSync } = fs;
    let expectedPlace = "";
    const stop = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      renameSync(from, to);
      if (to === file && !expectedPlace) {
        const cells = fs.readdirSync(folder).filter(isStageCell).map((name) => path.join(folder, name));
        const backupCell = cells.find((dir) => fs.existsSync(path.join(dir, "owned")));
        assert.ok(backupCell);
        const backupAnchor = path.join(backupCell, "owned");
        if (fault === "missing") {
          expectedPlace = backupCell;
          fs.unlinkSync(backupAnchor);
          // Replace live file with a new inode so stepAway is false and restore() hits settingsBackupSource returning undefined.
          fs.unlinkSync(file);
          fs.writeFileSync(file, '{"theme":"edited"}\n');
        } else {
          expectedPlace = backupAnchor;
          fs.unlinkSync(backupAnchor);
          fs.writeFileSync(backupAnchor, original, { flag: "wx" });
        }
        throw new Error("stop after rename-only publication");
      }
    });
    try {
      assert.throws(() => switchSet(open()), (error: Error) => {
        assert.ok(expectedPlace && error.message.includes(expectedPlace), `${fault}: ${error.message}`);
        assert.doesNotMatch(error.message, backupPattern, `${fault}: ${error.message}`);
        return true;
      });
    } finally {
      stop.mock.restore();
      links.mock.restore();
    }
  }

  // Post-detachment: emptying the folder after prepareSettingsPublication detached .tmp names the private anchor.
  {
    const { home, folder, file, emptyFolder } = setup(t);
    const { renameSync } = fs;
    let putBack: ReturnType<typeof emptyFolder> | undefined;
    let anchor = "";
    const stop = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (to === file && !putBack && isStageCell(path.basename(path.dirname(String(from))))) {
        anchor = String(from);
        putBack = emptyFolder();
      }
      renameSync(from, to);
    });
    try {
      assert.throws(() => withWriteLock(home, () => atomicWriteSettings(file, pending)), (error: Error) => {
        assert.ok(anchor && error.message.includes(`Packdeck kept ${anchor}`), error.message);
        assert.doesNotMatch(error.message, tmpPattern);
        return true;
      });
    } finally { stop.mock.restore(); }
    assert.ok(putBack);
    putBack();
    withWriteLock(home, () => {});
    assert.deepEqual(fs.readdirSync(folder), ["settings.json"]);
  }

  // Replaced cell and unexpected file inside cell during removeSettingsCell both name the cell, not .tmp.
  for (const mode of ["replaced", "nonempty"] as const) {
    const { home, folder, closeDuringWrite } = setup(t);
    const copy = closeDuringWrite();
    const cellName = fs.readdirSync(folder).find(isStageCell);
    assert.ok(cellName);
    const cell = path.join(folder, cellName);
    const anchor = path.join(cell, "owned");
    const { unlinkSync } = fs;
    let tripped = false;
    const swap = t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
      unlinkSync(target);
      if (!tripped && String(target) === anchor) {
        tripped = true;
        if (mode === "replaced") {
          fs.rmdirSync(cell);
          fs.mkdirSync(cell);
        } else {
          fs.writeFileSync(path.join(cell, "extra.txt"), "kept\n");
        }
      }
    });
    takeRecoveryNotes(home);
    try {
      withWriteLock(home, () => {});
    } finally { swap.mock.restore(); }
    assert.equal(tripped, true);
    const notes = takeRecoveryNotes(home);
    assert.ok(notes.some((line) => line.includes(cell) && !line.includes(anchor) && !line.includes(path.basename(copy))), `${mode}: ${notes.join("\n")}`);
    if (mode === "nonempty") assert.equal(fs.readFileSync(path.join(cell, "extra.txt"), "utf8"), "kept\n");
    else assert.equal(fs.statSync(cell).isDirectory(), true);
  }
});

for (const route of ["direct", "replacement", "backup"]) for (const substitute of [false, true]) test(`unrecorded empty private entry from a failed first claim and refused cleanup stays untouched across restart (${route}, substitute: ${substitute})`, (t) => {
  const root = scratchFolder(t, "packdeck-unrecorded-blank-");
  const home = path.join(root, "library");
  const secondVolume = process.env.PACKDECK_TEST_SECOND_VOLUME;
  const folder = secondVolume ? plainFolder("packdeck-agent-", secondVolume) : path.join(root, "agent");
  if (secondVolume) t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  else fs.mkdirSync(folder);
  fs.mkdirSync(home);
  if (secondVolume) assert.notEqual(fs.statSync(folder).dev, fs.statSync(home).dev);
  const file = path.join(folder, "settings.json");
  const other = path.join(folder, `.settings.json.${randomUUID()}.tmp`);
  fs.writeFileSync(file, original);
  fs.writeFileSync(other, "", { flag: "wx" });
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { withPluginWrites } from ${JSON.stringify(new URL("../src/plugin-writes.ts", import.meta.url).href)};
    import { atomicWriteSettings, withWriteLock } from ${JSON.stringify(new URL("../src/transaction.ts", import.meta.url).href)};
    const [home, file, route, bytes, phase] = process.argv.slice(1);
    const { unlinkSync, writeFileSync } = fs;
    const failure = Object.assign(new Error('the library refused the settings record'), { code: 'ENOSPC' });
    let failedCopy;
    let anchor;
    fs.linkSync = () => { throw Object.assign(new Error('rename-only agent volume'), { code: 'ENOTSUP' }); };
    if (phase === 'fail') {
      fs.unlinkSync = target => {
        if (String(target) === anchor) throw Object.assign(new Error('the agent refused cleanup'), { code: 'EACCES' });
        unlinkSync(target);
      };
      fs.writeFileSync = (target, data, options) => {
        if (!failedCopy && /^\\.settings-write-.*\\.json(?:\\..*\\.next)?$/.test(path.basename(String(target)))) {
          const claim = JSON.parse(String(data)).stage;
          if ((route === 'backup') === path.basename(claim.copy).startsWith('.plugin-backup-')) {
            failedCopy = claim.copy;
            anchor = claim.anchor;
            writeFileSync(target, String(data).slice(0, 16), options);
            throw failure;
          }
        }
        return writeFileSync(target, data, options);
      };
    }
    const action = () => atomicWriteSettings(file, bytes);
    const attempt = () => withWriteLock(home, () => route === 'direct' ? action() : withPluginWrites(home, action));
    if (phase === 'fail') {
      assert.throws(attempt, /the library refused the settings record/);
      assert.ok(failedCopy);
      assert.equal(fs.existsSync(failedCopy), false, "the failed copy never reached the agent folder");
    } else {
      withWriteLock(home, () => {});
      attempt();
    }
  `;
  const run = (phase: string) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script, home, file, route, pending, phase],
      { env: { ...stripAgentEnv(), HOME: root, USERPROFILE: root }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  run("fail");
  const cells = fs.readdirSync(folder).filter(isStageCell);
  assert.equal(cells.length, 1);
  const anchor = path.join(folder, cells[0], "owned");
  assert.equal(fs.statSync(anchor).size, 0);
  assert.deepEqual(fs.readdirSync(home).filter((name) => /^\.settings-write-|^\.plugin-write/.test(name)), []);
  const putAside = path.join(folder, "put-aside");
  if (substitute) {
    fs.renameSync(anchor, putAside);
    fs.writeFileSync(anchor, "", { flag: "wx", mode: 0o600 });
    assert.notEqual(fs.statSync(anchor).ino, fs.statSync(putAside).ino);
  }
  const found = fs.statSync(anchor, { bigint: true });
  assert.equal(fs.readFileSync(other, "utf8"), "");
  assert.equal(fs.readFileSync(file, "utf8"), original);
  run("recover");
  const after = fs.statSync(anchor, { bigint: true });
  assert.equal(after.ino, found.ino);
  assert.equal(after.size, 0n);
  if (substitute) assert.equal(fs.statSync(putAside).size, 0);
  assert.deepEqual(fs.readdirSync(folder).sort(), [cells[0], path.basename(other), "settings.json", ...(substitute ? ["put-aside"] : [])].sort());
  assert.equal(fs.readFileSync(other, "utf8"), "");
  assert.equal(fs.readFileSync(file, "utf8"), pending);
  assert.equal(fs.lstatSync(file).nlink, 1);
  assert.deepEqual(fs.readdirSync(home).filter((name) => name.startsWith(".settings-write-") || name.startsWith(".plugin-write")), []);
});
