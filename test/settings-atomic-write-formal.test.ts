import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { editGrokDisabledHook } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import type { Homes } from "../src/types.ts";
import { canLinkFiles } from "./link-swap.ts";
import { plainFolder } from "./scratch-folder.ts";

// Intent: A program that reads an agent's settings file while Packdeck switches something finds the old text or the new
// text, never an empty file; links stay links, and the file's mode and owner are preserved or refused untouched.
//
// Rule: While Packdeck switches, restores, or rolls back any agent settings file, any reader inspecting that file sees
// only the complete previous text or the complete new text (or no file once a Packdeck-created file is removed), never
// an empty or partial file; an existing file's permissions and owner stay intact, and a symlink, hard-linked file,
// read-only file, or file whose owner cannot be kept is refused untouched.
//
// Bounded check:
// 1. Every mutating filesystem step across 10 routes (profile on/off, skill switch off/on, single-skill switch,
//    plugin-write apply, restore of pre-existing files, restore of created files, Grok disabled-hooks toggle/remove,
//    and failed-switch rollback) across all 7 agent settings files.
// 2. ENOSPC failure injected at each stage (temp write, chmod, rename) on switches, restore, and rollback.
// 3. Every link, permission mode (0o600, 0o640, 0o644, 0o660, 0o664, 0o444, 0o400), secondary group, foreign owner,
//    and mid-write adversarial change (content edit, mode tighten, chmod 0o444, hard-link creation, symlink swap,
//    unexpected file appearance).
// 4. Two separate OS processes concurrently switching and reading Claude settings.json and Codex config.toml.

const matt = fileURLToPath(new URL("./fixtures/matt", import.meta.url));
const posix = process.platform !== "win32";
const nonRootPosix = posix && process.getuid?.() !== 0;

function makeHomes(t: TestContext, createSettings = true) {
  const root = plainFolder("packdeck-atomic-settings-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes: Homes = defaultHomes(root);
  const files = {
    claude: path.join(homes.claude, "settings.json"),
    codex: path.join(homes.codex, "config.toml"),
    antigravity: path.join(homes.gemini, "config.json"),
    antigravitySkills: path.join(homes.gemini, "skills.json"),
    grok: path.join(homes.grok, "config.toml"),
    grokHooks: path.join(homes.grok, "disabled-hooks"),
    pi: path.join(homes.pi!, "settings.json"),
  };
  for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi!]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (createSettings) {
    fs.writeFileSync(files.claude, '{"theme":"dark"}\n');
    fs.writeFileSync(files.codex, 'model = "gpt-5"\n');
    fs.writeFileSync(files.antigravity, '{"theme":"dark"}\n');
    fs.writeFileSync(files.antigravitySkills, '{"exclude":[]}\n');
    fs.writeFileSync(files.grok, 'model = "grok-4"\n');
    fs.writeFileSync(files.pi, '{"skills":[]}\n');
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.add(matt);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "matt", "tdd");
  return { root, homes, files, engine };
}

function readMaybe(file: string): string | null {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

function strayTemps(dirs: string[]): string[] {
  return dirs.flatMap((dir) =>
    fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")).map((name) => path.join(dir, name)) : [],
  );
}

test("bounded check: every filesystem step across switches, restores, and rollbacks shows only old or new settings text, never an empty file", (t) => {
  const { root, homes, files, engine } = makeHomes(t, true);
  const watched = Object.values(files).map((file) => path.resolve(file));
  const dirs = [homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi!];

  const observeRoute = (label: string, run: () => void, expectThrow?: RegExp) => {
    const before = new Map(watched.map((file) => [file, readMaybe(file)]));
    const snapshots: Array<{ at: string; values: Map<string, string | null> }> = [];
    const directWrites: string[] = [];
    const unflushedTemps: string[] = [];
    const renamedTargets: string[] = [];
    const snap = (at: string) => {
      snapshots.push({ at, values: new Map(watched.map((file) => [file, readMaybe(file)])) });
    };

    const origWrite = fs.writeFileSync;
    const origRename = fs.renameSync;
    const origChmod = fs.chmodSync;
    const origChown = fs.chownSync;
    const origRm = fs.rmSync;
    const origUnlink = fs.unlinkSync;
    const origTruncate = fs.truncateSync;
    const origFtruncate = fs.ftruncateSync;

    const mocks = [
      t.mock.method(fs, "writeFileSync", (target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
        const resolved = typeof target === "string" ? path.resolve(target) : null;
        if (resolved && watched.includes(resolved)) directWrites.push(resolved);
        if (resolved && dirs.some((dir) => path.dirname(resolved) === path.resolve(dir)) && resolved.endsWith(".tmp")) {
          if (!options || typeof options !== "object" || options.flush !== true) unflushedTemps.push(resolved);
        }
        snap(`before writeFileSync ${String(target)}`);
        const out = (origWrite as (...args: unknown[]) => unknown)(target, data, options);
        snap(`after writeFileSync ${String(target)}`);
        return out;
      }),
      t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        renamedTargets.push(path.resolve(String(to)));
        snap(`before renameSync ${String(to)}`);
        const out = origRename(from, to);
        snap(`after renameSync ${String(to)}`);
        return out;
      }),
      t.mock.method(fs, "chmodSync", (target: fs.PathLike, mode: fs.Mode) => {
        snap(`before chmodSync ${String(target)}`);
        const out = origChmod(target, mode);
        snap(`after chmodSync ${String(target)}`);
        return out;
      }),
      t.mock.method(fs, "chownSync", (target: fs.PathLike, uid: number, gid: number) => {
        snap(`before chownSync ${String(target)}`);
        const out = origChown(target, uid, gid);
        snap(`after chownSync ${String(target)}`);
        return out;
      }),
      t.mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => {
        snap(`before rmSync ${String(target)}`);
        const out = origRm(target, options);
        snap(`after rmSync ${String(target)}`);
        return out;
      }),
      t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
        snap(`before unlinkSync ${String(target)}`);
        const out = origUnlink(target);
        snap(`after unlinkSync ${String(target)}`);
        return out;
      }),
      t.mock.method(fs, "truncateSync", (target: fs.PathLike, len?: number) => {
        const resolved = path.resolve(String(target));
        if (watched.includes(resolved)) directWrites.push(`truncate:${resolved}`);
        return origTruncate(target, len);
      }),
      t.mock.method(fs, "ftruncateSync", (fd: number, len?: number) => origFtruncate(fd, len)),
    ];

    try {
      if (expectThrow) assert.throws(run, expectThrow, label);
      else run();
    } finally {
      for (const mock of mocks) mock.mock.restore();
    }

    const after = new Map(watched.map((file) => [file, readMaybe(file)]));
    assert.deepEqual(directWrites, [], `${label}: settings file written in place instead of atomically`);
    assert.deepEqual(unflushedTemps, [], `${label}: temporary settings file written without flush: true`);
    assert.deepEqual(strayTemps(dirs), [], `${label}: stray temp file left behind`);
    assert.ok(snapshots.length > 0, `${label}: expected filesystem activity`);

    for (const file of watched) {
      const oldText = before.get(file)!;
      const newText = after.get(file)!;
      // During rollback a written file temporarily holds an intermediate valid text before returning to oldText.
      // It must never be empty ("") when oldText and newText are non-empty.
      for (const { at, values } of snapshots) {
        const seen = values.get(file)!;
        if (expectThrow) {
          assert.notEqual(seen, "", `${label} (${at}): ${path.basename(file)} observed empty during rollback`);
          if (seen !== null && file.endsWith(".json")) assert.doesNotThrow(() => JSON.parse(seen), `${label} (${at}): invalid JSON`);
        } else {
          assert.ok(
            seen === oldText || seen === newText,
            `${label} (${at}): ${path.basename(file)} held unexpected intermediate text ${JSON.stringify(seen)}`,
          );
        }
      }
    }
    return { renamedTargets };
  };

  observeRoute("profile on", () => engine.on("Daily"));
  observeRoute("skill switch off", () => engine.skillSwitch("tdd", false, "matt"));
  observeRoute("single-skill switch on", () => engine.setSingleSkillSwitch(true));
  observeRoute("single-skill switch off", () => engine.setSingleSkillSwitch(false));
  observeRoute("skill switch on", () => engine.skillSwitch("tdd", true, "matt"));
  observeRoute("profile off", () => engine.off("Daily"));
  observeRoute("plugins apply on", () => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] }));
  observeRoute("restore pre-existing settings", () => engine.restore());

  // Failed switch rollback: make Codex read-only so Claude writes first and then rolls back atomically.
  if (nonRootPosix) {
    engine.on("Daily");
    fs.chmodSync(files.codex, 0o444);
    try {
      const { renamedTargets } = observeRoute("rollback on EACCES", () => engine.off("Daily"), /EACCES|EPERM/);
      assert.ok(
        renamedTargets.filter((target) => target === path.resolve(files.claude)).length >= 2,
        "expected Claude settings to be written forward and rolled back atomically",
      );
    } finally {
      fs.chmodSync(files.codex, 0o644);
    }
    engine.restore();
  }

  // Packdeck-created settings files: Restore must remove them directly without writing an empty file first.
  const created = makeHomes(t, false);
  const createdFiles = Object.values(created.files).map((file) => path.resolve(file));
  created.engine.on("Daily");
  assert.ok(fs.existsSync(created.files.claude));
  assert.ok(fs.existsSync(created.files.codex));
  assert.ok(fs.existsSync(created.files.grok));
  {
    const before = new Map(createdFiles.map((file) => [file, readMaybe(file)]));
    const seenEmpty: string[] = [];
    const origWrite = fs.writeFileSync;
    const origRename = fs.renameSync;
    const origRm = fs.rmSync;
    const check = (at: string) => {
      for (const file of createdFiles) {
        const value = readMaybe(file);
        if (value === "") seenEmpty.push(`${at}: ${path.basename(file)}`);
        assert.ok(value === before.get(file) || value === null, `${at}: ${path.basename(file)} held ${JSON.stringify(value)}`);
      }
    };
    t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof origWrite>) => {
      check("before writeFileSync");
      const out = origWrite(...args);
      check("after writeFileSync");
      return out;
    });
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      check("before renameSync");
      const out = origRename(from, to);
      check("after renameSync");
      return out;
    });
    t.mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => {
      check("before rmSync");
      const out = origRm(target, options);
      check("after rmSync");
      return out;
    });
    created.engine.restore();
    t.mock.restoreAll();
    assert.deepEqual(seenEmpty, [], "Restore exposed an empty created settings file before removing it");
    assert.equal(fs.existsSync(created.files.claude), false);
    assert.equal(fs.existsSync(created.files.codex), false);
    assert.equal(fs.existsSync(created.files.grok), false);
  }

  // Grok disabled-hooks created by Packdeck: re-enabling the only disabled hook removes the file directly without emptying it.
  {
    const hookOpts = { homes, allowRoots: [root], registerWithCli: false };
    editGrokDisabledHook(homes.packdeck, hookOpts, "global/pre-commit", true);
    assert.equal(readMaybe(files.grokHooks), "global/pre-commit\n");
    const observed: Array<string | null> = [];
    const origWrite = fs.writeFileSync;
    const origRename = fs.renameSync;
    const origRm = fs.rmSync;
    const sample = () => observed.push(readMaybe(files.grokHooks));
    t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof origWrite>) => { sample(); const out = origWrite(...args); sample(); return out; });
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => { sample(); const out = origRename(from, to); sample(); return out; });
    t.mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => { sample(); const out = origRm(target, options); sample(); return out; });
    editGrokDisabledHook(homes.packdeck, hookOpts, "global/pre-commit", false);
    t.mock.restoreAll();
    assert.equal(fs.existsSync(files.grokHooks), false);
    for (const value of observed) assert.ok(value === "global/pre-commit\n" || value === null, `disabled-hooks observed ${JSON.stringify(value)}`);
  }
});

test("bounded check: ENOSPC or crash at temp write, chmod, or rename leaves settings intact", (t) => {
  for (const mode of ["enospc", "crash"] as const) {
    for (const stage of ["write-temp", "chmod-temp", "rename-temp"] as const) {
      if (stage === "chmod-temp" && !posix) continue;
      const { homes, files, engine } = makeHomes(t, true);
      const beforeClaude = fs.readFileSync(files.claude, "utf8");
      const beforeMode = fs.lstatSync(files.claude).mode & 0o777;
      const origWrite = fs.writeFileSync;
      const origChmod = fs.chmodSync;
      const origRename = fs.renameSync;
      const origRm = fs.rmSync;
      let tripped = false;
      const boom = () =>
        mode === "enospc"
          ? Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
          : Object.assign(new Error("SIGKILL simulated crash"), { code: "EIO" });

      if (mode === "crash") {
        // Simulate a hard kill where temp cleanup cannot run after the interruption.
        t.mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => {
          if (tripped && String(target).endsWith(".tmp")) throw new Error("process killed");
          return origRm(target, options);
        });
      }

      if (stage === "write-temp") {
        t.mock.method(fs, "writeFileSync", (target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
          if (!tripped && typeof target === "string" && path.dirname(target) === path.resolve(homes.claude) && path.basename(target).startsWith(".settings.json.")) {
            tripped = true;
            // Simulate a partial/empty temp file created right before the interruption.
            origWrite(target, "", { flag: "wx" });
            throw boom();
          }
          return (origWrite as (...args: unknown[]) => unknown)(target, data, options);
        });
      } else if (stage === "chmod-temp") {
        t.mock.method(fs, "chmodSync", (target: fs.PathLike, m: fs.Mode) => {
          if (!tripped && path.dirname(String(target)) === path.resolve(homes.claude) && path.basename(String(target)).startsWith(".settings.json.")) {
            tripped = true;
            throw boom();
          }
          return origChmod(target, m);
        });
      } else {
        t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
          if (!tripped && path.resolve(String(to)) === path.resolve(files.claude)) {
            tripped = true;
            throw boom();
          }
          return origRename(from, to);
        });
      }

      const label = `${mode} at ${stage}`;
      assert.throws(() => engine.on("Daily"), mode === "enospc" ? /ENOSPC/ : /SIGKILL simulated crash/, label);
      t.mock.restoreAll();
      assert.equal(tripped, true, label);
      assert.equal(fs.readFileSync(files.claude, "utf8"), beforeClaude, `${label}: settings text changed`);
      if (posix) assert.equal(fs.lstatSync(files.claude).mode & 0o777, beforeMode, `${label}: mode changed`);
      if (mode === "enospc") {
        assert.deepEqual(strayTemps([homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi!]), [], `${label}: stray temp file`);
      } else {
        // After a crash that left a temp file behind, a later switch still succeeds cleanly.
        engine.on("Daily");
        assert.equal(JSON.parse(fs.readFileSync(files.claude, "utf8")).enabledPlugins["pd-daily@packdeck"], true, `${label}: recovery switch failed`);
      }
    }
  }
});

test("bounded check: POSIX modes are preserved across switches, restores, and rollbacks, and read-only files are refused untouched", { skip: !nonRootPosix && "needs non-root POSIX permissions" }, (t) => {
  for (const mode of [0o600, 0o640, 0o644, 0o660, 0o664]) {
    const { homes, files, engine } = makeHomes(t, true);
    fs.chmodSync(files.claude, mode);
    fs.chmodSync(files.codex, mode);
    engine.on("Daily");
    assert.equal(fs.lstatSync(files.claude).mode & 0o777, mode, `claude mode after on (0o${mode.toString(8)})`);
    assert.equal(fs.lstatSync(files.codex).mode & 0o777, mode, `codex mode after on (0o${mode.toString(8)})`);
    engine.skillSwitch("tdd", false, "matt");
    assert.equal(fs.lstatSync(files.claude).mode & 0o777, mode, `claude mode after skillSwitch (0o${mode.toString(8)})`);
    // Block Codex mid-switch so Claude rolls back its write.
    fs.chmodSync(files.codex, 0o444);
    try {
      assert.throws(() => engine.off("Daily"), /EACCES|EPERM/);
    } finally {
      fs.chmodSync(files.codex, mode);
    }
    assert.equal(fs.lstatSync(files.claude).mode & 0o777, mode, `claude mode after rollback (0o${mode.toString(8)})`);
    engine.restore();
    assert.equal(fs.lstatSync(files.claude).mode & 0o777, mode, `claude mode after restore (0o${mode.toString(8)})`);
    assert.equal(fs.lstatSync(files.codex).mode & 0o777, mode, `codex mode after restore (0o${mode.toString(8)})`);
    assert.deepEqual(strayTemps([homes.claude, homes.codex]), []);
  }

  for (const mode of [0o444, 0o400]) {
    const { homes, files, engine } = makeHomes(t, true);
    const before = fs.readFileSync(files.claude, "utf8");
    fs.chmodSync(files.claude, mode);
    try {
      assert.throws(() => engine.on("Daily"), /EACCES|EPERM/, `on with 0o${mode.toString(8)}`);
      assert.equal(fs.readFileSync(files.claude, "utf8"), before);
      assert.equal(fs.lstatSync(files.claude).mode & 0o777, mode);
      assert.deepEqual(strayTemps([homes.claude]), []);
    } finally {
      fs.chmodSync(files.claude, 0o644);
    }

    // Restore on a Packdeck-created file later made read-only is also refused untouched,
    // and a Restore rollback of a removed Packdeck-created file recreates it atomically with its mode.
    const created = makeHomes(t, false);
    created.engine.on("Daily");
    const createdBefore = fs.readFileSync(created.files.claude, "utf8");
    fs.chmodSync(created.files.claude, mode);
    try {
      assert.throws(() => created.engine.restore(), /EACCES|EPERM/, `restore created with 0o${mode.toString(8)}`);
      assert.equal(fs.readFileSync(created.files.claude, "utf8"), createdBefore);
      assert.equal(fs.lstatSync(created.files.claude).mode & 0o777, mode);
    } finally {
      fs.chmodSync(created.files.claude, 0o600);
    }
    fs.chmodSync(created.files.codex, mode);
    try {
      assert.throws(() => created.engine.restore(), /EACCES|EPERM/, `restore rollback created with codex 0o${mode.toString(8)}`);
      assert.equal(fs.readFileSync(created.files.claude, "utf8"), createdBefore);
      assert.equal(fs.lstatSync(created.files.claude).mode & 0o777, 0o600);
    } finally {
      fs.chmodSync(created.files.codex, 0o644);
    }
  }
});

test("bounded check: symlinks stay links, symlinked folders stay links, and hard-linked settings files are refused untouched", (t) => {
  {
    const { root, homes, engine } = makeHomes(t, false);
    const realClaude = path.join(root, "real-claude");
    fs.mkdirSync(realClaude, { recursive: true });
    fs.writeFileSync(path.join(realClaude, "settings.json"), '{"theme":"dark"}\n');
    if (posix) fs.chmodSync(path.join(realClaude, "settings.json"), 0o600);
    fs.rmSync(homes.claude, { recursive: true, force: true });
    fs.symlinkSync(realClaude, homes.claude, posix ? "dir" : "junction");
    engine.on("Daily");
    assert.equal(fs.lstatSync(homes.claude).isSymbolicLink(), true, "parent symlink stayed a link");
    assert.equal(JSON.parse(fs.readFileSync(path.join(realClaude, "settings.json"), "utf8")).enabledPlugins["pd-daily@packdeck"], true);
    if (posix) assert.equal(fs.lstatSync(path.join(realClaude, "settings.json")).mode & 0o777, 0o600);
    engine.restore();
    assert.equal(fs.lstatSync(homes.claude).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(realClaude, "settings.json"), "utf8"), '{"theme":"dark"}\n');
  }

  {
    const { root, files, engine } = makeHomes(t, true);
    if (canLinkFiles(t, root)) {
      const target = path.join(root, "target-settings.json");
      fs.writeFileSync(target, '{"theme":"dark"}\n');
      fs.unlinkSync(files.claude);
      fs.symlinkSync(target, files.claude, "file");
      assert.throws(() => engine.on("Daily"), /is a link/);
      assert.equal(fs.lstatSync(files.claude).isSymbolicLink(), true, "file symlink stayed a link");
      assert.equal(fs.readFileSync(target, "utf8"), '{"theme":"dark"}\n');
    }
  }

  {
    const { root, homes, files, engine } = makeHomes(t, true);
    const alias = path.join(root, "hardlink-settings.json");
    const before = fs.readFileSync(files.claude, "utf8");
    const beforeIno = fs.lstatSync(files.claude, { bigint: true }).ino;
    fs.linkSync(files.claude, alias);

    assert.throws(() => engine.on("Daily"), /hard link/);
    assert.equal(fs.lstatSync(files.claude, { bigint: true }).ino, beforeIno);
    assert.equal(fs.lstatSync(files.claude).nlink, 2);
    assert.equal(fs.readFileSync(files.claude, "utf8"), before);
    assert.equal(fs.readFileSync(alias, "utf8"), before);
    assert.deepEqual(strayTemps([homes.claude]), []);

    assert.throws(() => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] }), /hard link/);
    assert.equal(fs.lstatSync(files.claude).nlink, 2);
    assert.equal(fs.readFileSync(alias, "utf8"), before);

    fs.unlinkSync(alias);
    engine.on("Daily");
    const afterOn = fs.readFileSync(files.claude, "utf8");
    fs.linkSync(files.claude, alias);
    assert.throws(() => engine.restore(), /hard link/);
    assert.equal(fs.lstatSync(files.claude).nlink, 2);
    assert.equal(fs.readFileSync(files.claude, "utf8"), afterOn);
    assert.equal(fs.readFileSync(alias, "utf8"), afterOn);
    assert.deepEqual(strayTemps([homes.claude]), []);
  }
});

test("bounded check: secondary group ownership is preserved on real filesystem, and unpreservable owner or restricted group is refused", { skip: !posix && "POSIX ownership semantics" }, (t) => {
  // Verify real POSIX chgrp when the current user belongs to a secondary group.
  const primaryGid = process.getgid?.();
  const secondaryGid = process.getgroups?.().find((gid) => gid !== primaryGid);
  if (secondaryGid !== undefined) {
    for (const mode of [0o600, 0o640, 0o644, 0o660]) {
      const { files, engine } = makeHomes(t, true);
      fs.chownSync(files.claude, -1, secondaryGid);
      fs.chmodSync(files.claude, mode);
      engine.on("Daily");
      const afterOn = fs.lstatSync(files.claude);
      assert.equal(afterOn.gid, secondaryGid, `gid preserved after on (0o${mode.toString(8)})`);
      assert.equal(afterOn.mode & 0o777, mode, `mode preserved after on (0o${mode.toString(8)})`);
      engine.restore();
      const afterRestore = fs.lstatSync(files.claude);
      assert.equal(afterRestore.gid, secondaryGid, `gid preserved after restore (0o${mode.toString(8)})`);
      assert.equal(afterRestore.mode & 0o777, mode, `mode preserved after restore (0o${mode.toString(8)})`);
    }
  }

  // Foreign uid: if chownSync succeeds (e.g. root / CAP_CHOWN), chown runs before chmod; if EPERM, refused untouched.
  for (const outcome of ["allow", "eperm"] as const) {
    const { homes, files, engine } = makeHomes(t, true);
    const before = fs.readFileSync(files.claude, "utf8");
    fs.chmodSync(files.claude, 0o640);
    const origLstat = fs.lstatSync;
    const origChown = fs.chownSync;
    const origChmod = fs.chmodSync;
    const fakeUid = (process.getuid?.() ?? 1000) + 12345;
    const fakeGid = (process.getgid?.() ?? 1000) + 12345;
    const order: string[] = [];

    t.mock.method(fs, "lstatSync", ((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stat = origLstat(target, options as never);
      if (stat && path.resolve(String(target)) === path.resolve(files.claude)) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: fakeUid, gid: fakeGid });
      }
      return stat;
    }) as typeof fs.lstatSync);
    t.mock.method(fs, "chownSync", (target: fs.PathLike, uid: number, gid: number) => {
      if (path.dirname(String(target)) === path.resolve(homes.claude) && path.basename(String(target)).startsWith(".settings.json.")) {
        order.push(`chown:${uid}:${gid}`);
        if (outcome === "eperm") throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        return;
      }
      return origChown(target, uid, gid);
    });
    t.mock.method(fs, "chmodSync", (target: fs.PathLike, mode: fs.Mode) => {
      if (path.dirname(String(target)) === path.resolve(homes.claude) && path.basename(String(target)).startsWith(".settings.json.")) {
        order.push(`chmod:${Number(mode) & 0o777}`);
      }
      return origChmod(target, mode);
    });

    if (outcome === "eperm") {
      assert.throws(() => engine.on("Daily"), /belongs to another user/);
      t.mock.restoreAll();
      assert.equal(fs.readFileSync(files.claude, "utf8"), before);
      assert.deepEqual(strayTemps([homes.claude]), []);
    } else {
      engine.on("Daily");
      t.mock.restoreAll();
      assert.deepEqual(order, [`chown:${fakeUid}:${fakeGid}`, `chmod:${0o640}`]);
      assert.equal(JSON.parse(fs.readFileSync(files.claude, "utf8")).enabledPlugins["pd-daily@packdeck"], true);
    }
  }

  // Foreign gid with EPERM: refused when group bits differ from other bits (0o640, 0o660, 0o604), allowed when equal (0o600, 0o644).
  for (const [mode, shouldRefuse] of [[0o640, true], [0o660, true], [0o604, true], [0o600, false], [0o644, false]] as const) {
    const { homes, files, engine } = makeHomes(t, true);
    const before = fs.readFileSync(files.claude, "utf8");
    fs.chmodSync(files.claude, mode);
    const origLstat = fs.lstatSync;
    const origChown = fs.chownSync;
    const fakeGid = (process.getgid?.() ?? 1000) + 23456;

    t.mock.method(fs, "lstatSync", ((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stat = origLstat(target, options as never);
      if (stat && path.resolve(String(target)) === path.resolve(files.claude)) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { gid: fakeGid });
      }
      return stat;
    }) as typeof fs.lstatSync);
    t.mock.method(fs, "chownSync", (target: fs.PathLike, uid: number, gid: number) => {
      if (path.dirname(String(target)) === path.resolve(homes.claude) && path.basename(String(target)).startsWith(".settings.json.")) {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      }
      return origChown(target, uid, gid);
    });

    if (shouldRefuse) {
      assert.throws(() => engine.on("Daily"), /belongs to another group/, `mode 0o${mode.toString(8)}`);
      t.mock.restoreAll();
      assert.equal(fs.readFileSync(files.claude, "utf8"), before);
      assert.deepEqual(strayTemps([homes.claude]), []);
    } else {
      engine.on("Daily");
      t.mock.restoreAll();
      assert.equal(fs.lstatSync(files.claude).mode & 0o777, mode);
      assert.equal(JSON.parse(fs.readFileSync(files.claude, "utf8")).enabledPlugins["pd-daily@packdeck"], true);
    }
  }
});

test("bounded check: concurrent permission tightening, read-only chmod, link swap, hard-link addition, or edit before rename is refused untouched", (t) => {
  const cases: Array<{
    name: string;
    skip?: boolean;
    create?: boolean;
    mutate: (file: string, root: string) => void;
    expected: RegExp;
    verify: (file: string, root: string) => void;
  }> = [
    {
      name: "content edited before rename",
      mutate: (file) => fs.writeFileSync(file, '{"theme":"light"}\n'),
      expected: /changed while Packdeck was reading it/,
      verify: (file) => assert.equal(fs.readFileSync(file, "utf8"), '{"theme":"light"}\n'),
    },
    {
      name: "mode tightened from 0o644 to 0o600 before rename",
      skip: !nonRootPosix,
      mutate: (file) => fs.chmodSync(file, 0o600),
      expected: /changed permissions or owner/,
      verify: (file) => {
        assert.equal(fs.lstatSync(file).mode & 0o777, 0o600);
        assert.equal(fs.readFileSync(file, "utf8"), '{"theme":"dark"}\n');
      },
    },
    {
      name: "made read-only 0o444 before rename",
      skip: !nonRootPosix,
      mutate: (file) => fs.chmodSync(file, 0o444),
      expected: /EACCES|EPERM/,
      verify: (file) => {
        assert.equal(fs.lstatSync(file).mode & 0o777, 0o444);
        assert.equal(fs.readFileSync(file, "utf8"), '{"theme":"dark"}\n');
        fs.chmodSync(file, 0o644);
      },
    },
    {
      name: "hard link added before rename",
      mutate: (file, root) => fs.linkSync(file, path.join(root, "mid-hardlink.json")),
      expected: /hard link/,
      verify: (file, root) => {
        assert.equal(fs.lstatSync(file).nlink, 2);
        assert.equal(fs.readFileSync(path.join(root, "mid-hardlink.json"), "utf8"), '{"theme":"dark"}\n');
      },
    },
    {
      name: "swapped for symlink before rename",
      mutate: (file, root) => {
        const target = path.join(root, "mid-target.json");
        fs.renameSync(file, target);
        fs.symlinkSync(target, file, "file");
      },
      expected: /is no longer at|not a plain settings/,
      verify: (file, root) => {
        assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
        assert.equal(fs.readFileSync(path.join(root, "mid-target.json"), "utf8"), '{"theme":"dark"}\n');
      },
    },
    {
      name: "file created while Packdeck prepared a brand-new settings file",
      create: false,
      mutate: (file) => fs.writeFileSync(file, '{"theme":"mine"}\n'),
      expected: /changed while Packdeck was reading it|appeared while Packdeck/,
      verify: (file) => assert.equal(fs.readFileSync(file, "utf8"), '{"theme":"mine"}\n'),
    },
  ];

  for (const item of cases) {
    if (item.skip) continue;
    const { root, homes, files, engine } = makeHomes(t, item.create ?? true);
    if (item.name.includes("symlink") && !canLinkFiles(t, root)) continue;
    if (posix && fs.existsSync(files.claude)) fs.chmodSync(files.claude, 0o644);
    const origWrite = fs.writeFileSync;
    let mutated = false;
    t.mock.method(fs, "writeFileSync", (target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
      const out = (origWrite as (...args: unknown[]) => unknown)(target, data, options);
      if (!mutated && typeof target === "string" && path.dirname(target) === path.resolve(homes.claude) && path.basename(target).startsWith(".settings.json.")) {
        mutated = true;
        item.mutate(files.claude, root);
      }
      return out;
    });
    assert.throws(() => engine.on("Daily"), item.expected, item.name);
    t.mock.restoreAll();
    assert.equal(mutated, true, item.name);
    item.verify(files.claude, root);
    assert.deepEqual(strayTemps([homes.claude]), [], item.name);
  }
});

test("real two-process concurrent reads during switches never see an empty or partial settings file", async (t) => {
  const { root, files, engine } = makeHomes(t, true);
  const stopFlag = path.join(root, "stop");
  const readerScript = `
    import fs from "node:fs";
    const [claude, codex, stop] = process.argv.slice(1);
    let reads = 0;
    let empty = 0;
    let bad = 0;
    let sample = "";
    process.stdout.write("READY\\n");
    while (!fs.existsSync(stop)) {
      const text = fs.readFileSync(claude, "utf8");
      reads++;
      if (text.length === 0) {
        empty++;
        if (!sample) sample = "claude empty";
      } else {
        try {
          const parsed = JSON.parse(text);
          if (parsed.theme !== "dark") { bad++; if (!sample) sample = "claude bad theme"; }
        } catch (err) {
          bad++;
          if (!sample) sample = "claude " + err.message;
        }
      }
      const toml = fs.readFileSync(codex, "utf8");
      reads++;
      if (toml.length === 0) {
        empty++;
        if (!sample) sample = "codex empty";
      } else if (!toml.includes('model = "gpt-5"')) {
        bad++;
        if (!sample) sample = "codex missing model";
      }
    }
    process.stdout.write(JSON.stringify({ reads, empty, bad, sample }) + "\\n");
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", readerScript, files.claude, files.codex, stopFlag], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let signalledReady = false;
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (!signalledReady && stdout.includes("READY\n")) {
      signalledReady = true;
      resolveReady();
    }
  });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const closed = new Promise<number | null>((resolve) => {
    child.on("close", (code) => {
      if (!signalledReady) rejectReady(new Error(`reader exited early (${code}): ${stderr}`));
      resolve(code);
    });
  });

  await ready;

  try {
    for (let i = 0; i < 20; i++) {
      engine.on("Daily");
      engine.skillSwitch("tdd", false, "matt");
      engine.skillSwitch("tdd", true, "matt");
      engine.off("Daily");
    }
    engine.restore();
  } finally {
    fs.writeFileSync(stopFlag, "1");
  }

  const code = await closed;
  assert.equal(code, 0, stderr);
  const lines = stdout.trim().split("\n");
  const report = JSON.parse(lines.at(-1)!) as { reads: number; empty: number; bad: number; sample: string };
  assert.ok(report.reads > 100, `expected concurrent reads, got ${report.reads}`);
  assert.equal(report.empty, 0, `observed empty file reads: ${JSON.stringify(report)}`);
  assert.equal(report.bad, 0, `observed partial/invalid reads: ${JSON.stringify(report)}`);
});
