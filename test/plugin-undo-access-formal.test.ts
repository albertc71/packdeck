import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { recoverPluginWrites, writeDigest } from "../src/plugin-writes.ts";
import { applyFileSet } from "../src/plugins.ts";
import { parseLinuxPosixAcl, settingsAclOps } from "../src/settings-access.ts";
import { putBack } from "../src/snapshot.ts";
import { atomicRemoveSettings, atomicWriteSettings } from "../src/transaction.ts";
import type { Homes } from "../src/types.ts";
import { only, scratch as harnessScratch } from "./harness-fixture.ts";
import { canLinkFiles } from "./link-swap.ts";
import { plainFolder } from "./scratch-folder.ts";

// Intent: Undoing a plugin change set that modified an agent settings file preserves its permissions, owner, secondary
// group, and custom access rules, or refuses untouched when they cannot be preserved.
//
// Rule: Undoing any plugin change set that modified an agent settings file stages capture, replacement, and durable
// recovery copies privately before writing bytes, preserves the file's permissions, owner, secondary group, and custom
// access rules across Undo and mid-Undo rollback, and leaves every settings file and plugin history untouched whenever
// those access rules or plain-file invariants cannot be preserved.

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const matt = path.join(fixtures, "matt");
const toolkit = path.join(fixtures, "toolkit");
const posix = process.platform !== "win32";
const nonRootPosix = posix && process.getuid?.() !== 0;

function linuxPosixAclAvailable(dir: string): boolean {
  if (process.platform !== "linux") return false;
  const probe = path.join(dir, ".acl-probe");
  try {
    fs.writeFileSync(probe, "x");
    fs.chmodSync(probe, 0o600);
    const set = spawnSync("setfacl", ["-P", "-m", "u:nobody:r", "--", probe], { encoding: "utf8" });
    if (set.error || set.status !== 0) return false;
    const get = spawnSync("getfacl", ["-P", "--absolute-names", "--numeric", "--omit-header", "--", probe], { encoding: "utf8" });
    return !get.error && get.status === 0 && parseLinuxPosixAcl(get.stdout)?.extended === true;
  } finally {
    fs.rmSync(probe, { force: true });
  }
}

function readLinuxAclRaw(file: string): string {
  const res = spawnSync("getfacl", ["-P", "--absolute-names", "--numeric", "--omit-header", "--", file], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  return parseLinuxPosixAcl(res.stdout)!.canonical;
}

function setNamedUserAcl(file: string): string {
  const res = spawnSync("setfacl", ["-P", "-m", "u:nobody:r", "--", file], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const acl = readLinuxAclRaw(file);
  assert.match(acl, /^group::---$/m);
  assert.match(acl, /^user:\d+:r--$/m);
  return acl;
}

function strayFiles(dirs: string[]): string[] {
  return dirs.flatMap((dir) =>
    fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((name) => name.endsWith(".tmp") || name.startsWith(".plugin-backup-") || name.startsWith(".packdeck-undo-")).map((name) => path.join(dir, name))
      : [],
  );
}

function makeWorkspace(t: TestContext, createSettings = true) {
  const root = plainFolder("packdeck-undo-access-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes: Homes = defaultHomes(root);
  const files = {
    claude: path.join(homes.claude, "settings.json"),
    codex: path.join(homes.codex, "config.toml"),
    antigravity: path.join(homes.gemini, "config.json"),
    antigravitySkills: path.join(homes.gemini, "skills.json"),
    grok: path.join(homes.grok, "config.toml"),
    pi: path.join(homes.pi!, "settings.json"),
  };
  for (const dir of [homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi!]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const init = {
    claude: '{"theme":"dark"}\n',
    codex: 'model = "gpt-5"\n',
    antigravity: '{"theme":"dark"}\n',
    antigravitySkills: '{"exclude":[]}\n',
    grok: 'model = "grok-4"\n',
    pi: '{"skills":[]}\n',
  };
  if (createSettings) {
    fs.writeFileSync(files.claude, init.claude);
    fs.writeFileSync(files.codex, init.codex);
    fs.writeFileSync(files.antigravity, init.antigravity);
    fs.writeFileSync(files.antigravitySkills, init.antigravitySkills);
    fs.writeFileSync(files.grok, init.grok);
    fs.writeFileSync(files.pi, init.pi);
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  engine.add(matt);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "matt", "tdd");
  return { root, homes, files, init, engine, dirs: [homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi!] };
}

function stripSettingsFileFlag(packdeckHome: string): void {
  const historyPath = path.join(packdeckHome, "plugin-history.json");
  const history = JSON.parse(fs.readFileSync(historyPath, "utf8")) as { sets: Array<{ targets: Array<Record<string, unknown>> }> };
  for (const set of history.sets) {
    for (const target of set.targets) delete target.settingsFile;
  }
  fs.writeFileSync(historyPath, JSON.stringify(history, null, 2) + "\n");
}

test("bounded check: plugins.apply and plugins.undo preserve modes, secondary group, Linux POSIX ACLs, private capture, post-Apply tightening, legacy history, and bounded ACL probes", (t) => {
  const primaryGid = process.getgid?.();
  const secondaryGid = process.getgroups?.().find((gid) => gid !== primaryGid);

  // 1. Exhaustive POSIX mode matrix with secondary group across built-in settings files.
  if (posix) {
    for (const mode of [0o600, 0o640, 0o644, 0o660] as const) {
      const { files, init, engine, dirs } = makeWorkspace(t, true);
      for (const file of [files.claude, files.codex, files.antigravity, files.grok]) {
        if (secondaryGid !== undefined) fs.chownSync(file, -1, secondaryGid);
        fs.chmodSync(file, mode);
      }
      const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
      engine.plugins.undo(set.id);
      for (const [key, file] of [["claude", files.claude], ["codex", files.codex], ["antigravity", files.antigravity], ["grok", files.grok]] as const) {
        assert.equal(fs.readFileSync(file, "utf8"), init[key], `${key} bytes after undo (0o${mode.toString(8)})`);
        const st = fs.lstatSync(file);
        assert.equal(st.mode & 0o777, mode, `${key} mode after undo (0o${mode.toString(8)})`);
        if (secondaryGid !== undefined) assert.equal(st.gid, secondaryGid, `${key} gid after undo (0o${mode.toString(8)})`);
      }
      assert.deepEqual(strayFiles(dirs), []);
    }
  }

  // 2. Private capture + real Linux POSIX ACLs + secondary gid + post-Apply tightening + legacy history.
  const aclCheck = makeWorkspace(t, true);
  if (linuxPosixAclAvailable(aclCheck.root)) {
    for (const legacy of [false, true]) {
      const { homes, files, init, engine, dirs } = makeWorkspace(t, true);
      const aclTargets = [files.claude, files.codex, files.antigravity];
      const expectedAcl = new Map<string, string>();
      for (const file of aclTargets) {
        if (secondaryGid !== undefined) fs.chownSync(file, -1, secondaryGid);
        fs.chmodSync(file, 0o600);
        expectedAcl.set(file, setNamedUserAcl(file));
      }
      fs.chmodSync(files.grok, 0o644);

      const stagedZeroModes: Array<{ target: string; size: bigint; mode: number }> = [];
      const cpSyncSettingsHits: string[] = [];
      const origEnsure = settingsAclOps.ensurePrivateStaging;
      const origCp = fs.cpSync;
      const allSettings = new Set(Object.values(files).map((f) => path.resolve(f)));
      t.mock.method(settingsAclOps, "ensurePrivateStaging", (sourceFile: string, target: string, identity: fs.BigIntStats) => {
        const st = fs.lstatSync(target, { bigint: true });
        stagedZeroModes.push({ target, size: st.size, mode: Number(st.mode & 0o777n) });
        return origEnsure(sourceFile, target, identity);
      });
      t.mock.method(fs, "cpSync", (src: fs.PathLike, dest: fs.PathLike, options?: fs.CopySyncOptions) => {
        const resolvedSrc = path.resolve(String(src));
        const resolvedDest = path.resolve(String(dest));
        if (allSettings.has(resolvedSrc) || allSettings.has(resolvedDest)) cpSyncSettingsHits.push(`${resolvedSrc}->${resolvedDest}`);
        return origCp(src, dest, options);
      });

      const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
      const history = JSON.parse(fs.readFileSync(path.join(homes.packdeck, "plugin-history.json"), "utf8")) as {
        sets: Array<{ id: string; targets: Array<{ path: string; settingsFile?: boolean; agentSettings?: string }> }>;
      };
      const entry = history.sets.find((s) => s.id === set.id)!;
      const beforeDir = path.join(homes.packdeck, "plugin-history", set.id, "before");
      entry.targets.forEach((target, idx) => {
        if (!target.settingsFile && !target.agentSettings) return;
        const copy = path.join(beforeDir, String(idx));
        if (!fs.existsSync(copy)) return;
        assert.equal(fs.lstatSync(copy).mode & 0o777, 0o600, `saved Undo copy for ${target.path} must be private 0o600`);
      });

      // Tighten Grok after Apply to 0o600 + secondary gid + custom POSIX ACL without changing bytes.
      if (secondaryGid !== undefined) fs.chownSync(files.grok, -1, secondaryGid);
      fs.chmodSync(files.grok, 0o600);
      const expectedGrokAcl = setNamedUserAcl(files.grok);

      if (legacy) stripSettingsFileFlag(homes.packdeck);

      engine.plugins.undo(set.id);
      t.mock.restoreAll();

      assert.deepEqual(cpSyncSettingsHits, [], `fs.cpSync must never copy settings files (legacy=${legacy})`);
      assert.ok(stagedZeroModes.length >= 8, `expected private staging checks for capture, apply, and undo (got ${stagedZeroModes.length})`);
      for (const obs of stagedZeroModes) {
        assert.equal(obs.size, 0n, `private staging file ${obs.target} was non-empty before verification`);
        assert.equal(obs.mode, 0o600, `private staging file ${obs.target} was not 0o600 before verification`);
      }

      for (const [key, file] of [["claude", files.claude], ["codex", files.codex], ["antigravity", files.antigravity]] as const) {
        assert.equal(fs.readFileSync(file, "utf8"), init[key], `${key} bytes after undo (legacy=${legacy})`);
        assert.equal(readLinuxAclRaw(file), expectedAcl.get(file), `${key} POSIX ACL preserved after undo (legacy=${legacy})`);
        if (secondaryGid !== undefined) assert.equal(fs.lstatSync(file).gid, secondaryGid, `${key} gid preserved after undo (legacy=${legacy})`);
      }
      assert.equal(fs.readFileSync(files.grok, "utf8"), init.grok);
      assert.equal(readLinuxAclRaw(files.grok), expectedGrokAcl, `post-Apply tightened Grok ACL must not widen on undo (legacy=${legacy})`);
      if (secondaryGid !== undefined) assert.equal(fs.lstatSync(files.grok).gid, secondaryGid);
      assert.deepEqual(strayFiles(dirs), []);
    }
  }

  // 3. Linux ACL probe bound on plain existing settings during capture (0) and undo (<= 4 per settings file).
  if (process.platform === "linux") {
    const { homes, files, engine } = makeWorkspace(t, true);
    let claudeProbes = 0;
    const origRead = settingsAclOps.readAcl;
    t.mock.method(settingsAclOps, "readAcl", (target: string) => {
      if (path.resolve(target) === path.resolve(files.claude) || path.dirname(path.resolve(target)) === path.resolve(homes.claude)) {
        claudeProbes++;
      }
      return origRead(target);
    });
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
    assert.ok(claudeProbes <= 4, `apply made ${claudeProbes} Claude ACL probes (expected <= 4, 0 from capture)`);
    claudeProbes = 0;
    engine.plugins.undo(set.id);
    t.mock.restoreAll();
    assert.ok(claudeProbes <= 4, `undo made ${claudeProbes} Claude ACL probes (expected <= 4)`);
  }
});

test("bounded check: held Codex and Antigravity safeUndoAgentSettings writes and Packdeck-created settings removal preserve access rules across Undo and rollback", (t) => {
  const primaryGid = process.getgid?.();
  const secondaryGid = process.getgroups?.().find((gid) => gid !== primaryGid);

  // 1. Mixed Codex Undo where safeUndoAgentSettings writes checked.text (holding a stale cached plugin disabled)
  // over both an existing config.toml and a Packdeck-created config.toml.
  for (const existedBefore of [true, false]) {
    const root = plainFolder("packdeck-undo-codex-held-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.codex, { recursive: true });
    const config = path.join(homes.codex, "config.toml");
    const baseline = 'model = "gpt-5"\n';
    if (existedBefore) fs.writeFileSync(config, baseline);
    let allowAdd = true;
    const engine = openEngine({
      home: homes.packdeck,
      homes,
      allowRoots: [root],
      registerWithCli: true,
      runner: {
        run(command, args) {
          if (command !== "codex") return { code: 0, stdout: "", stderr: "" };
          if (args[1] === "add" && !allowAdd) return { code: 1, stdout: "", stderr: "refresh failed" };
          const slug = args[2].split("@")[0];
          const cached = path.join(homes.codex, "plugins", "cache", "packdeck", slug);
          if (args[1] === "add") fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", slug), path.join(cached, "0.0.0"), { recursive: true });
          if (args[1] === "remove") fs.rmSync(cached, { recursive: true, force: true });
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    });
    const pack = engine.add(toolkit);
    engine.createProfile("Daily mix");
    engine.addToProfile("Daily mix", pack.id);
    engine.on("Daily mix");
    const hook = engine.parts().find((part) => "hash" in part && part.label === "hook on PostToolUse matching Edit|Write");
    assert.ok(hook && "hash" in hook);
    engine.allowPart(hook.id, hook.hash);
    allowAdd = false;
    engine.denyPart(hook.id);

    const hasAcl = linuxPosixAclAvailable(root);
    if (posix) {
      if (secondaryGid !== undefined) fs.chownSync(config, -1, secondaryGid);
      fs.chmodSync(config, 0o600);
    }
    const expectedAcl = hasAcl ? setNamedUserAcl(config) : null;

    const set = engine.plugins.apply({
      operations: [
        { op: "switch", id: "profile:Daily mix", enabled: false },
        { op: "remove-member", profile: "profile:Daily mix", pack: `pack:${pack.id}` },
        { op: "remove", id: `pack:${pack.id}` },
      ],
    });
    const undone = engine.plugins.undo(set.id);
    assert.ok(undone.effects.some((line) => /Codex: left pd-daily-mix off/.test(line)));
    assert.match(fs.readFileSync(config, "utf8"), /\[plugins\."pd-daily-mix@packdeck"\]\r?\nenabled = false/);
    if (posix) {
      if (secondaryGid !== undefined) assert.equal(fs.lstatSync(config).gid, secondaryGid, `held Codex Undo dropped gid (existedBefore=${existedBefore})`);
      if (hasAcl) assert.equal(readLinuxAclRaw(config), expectedAcl, `held Codex Undo dropped ACL (existedBefore=${existedBefore})`);
      else assert.equal(fs.lstatSync(config).mode & 0o777, 0o600);
    }
    assert.deepEqual(strayFiles([homes.codex]), []);
  }

  // 2. Antigravity foreign-copy held Undo: partial hold (writes checked.text !== live) and full hold (checked.text === live).
  for (const partial of [true, false]) {
    const root = plainFolder("packdeck-undo-agy-held-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const homes = defaultHomes(root);
    fs.mkdirSync(homes.gemini, { recursive: true });
    const config = path.join(homes.gemini, "config.json");
    fs.writeFileSync(config, '{"plugins":{"pd-work":{"enabled":false},"pd-other":{"enabled":false}}}\n');
    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    const pack = engine.add(toolkit);
    engine.createProfile("Work");
    engine.addToProfile("Work", pack.id);
    if (partial) engine.createProfile("Other");

    const hasAcl = linuxPosixAclAvailable(root);
    if (posix) {
      if (secondaryGid !== undefined) fs.chownSync(config, -1, secondaryGid);
      fs.chmodSync(config, 0o600);
    }
    const expectedAcl = hasAcl ? setNamedUserAcl(config) : null;

    const ops = partial
      ? [{ op: "switch" as const, id: "profile:Work", enabled: true }, { op: "switch" as const, id: "profile:Other", enabled: true }]
      : [{ op: "switch" as const, id: "profile:Work", enabled: true }];
    const set = engine.plugins.apply({ operations: ops });

    // Place a foreign (unrecorded) Antigravity plugin copy for pd-work so Undo holds pd-work while restoring pd-other.
    const copy = path.join(homes.gemini, "plugins", "pd-work");
    fs.cpSync(path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), copy, { recursive: true });
    const beforeInode = fs.lstatSync(config, { bigint: true }).ino;
    let applyAclCalls = 0;
    const origApplyAcl = settingsAclOps.applyAcl;
    t.mock.method(settingsAclOps, "applyAcl", (file: string, target: string, access: Parameters<typeof origApplyAcl>[2]) => {
      if (path.resolve(file) === path.resolve(config)) applyAclCalls++;
      return origApplyAcl(file, target, access);
    });

    engine.plugins.undo(set.id);
    t.mock.restoreAll();
    const parsed = JSON.parse(fs.readFileSync(config, "utf8")) as { plugins: Record<string, { enabled: boolean }> };
    assert.equal(parsed.plugins["pd-work"].enabled, true);
    if (partial) {
      assert.equal(parsed.plugins["pd-other"].enabled, false);
      assert.ok(applyAclCalls >= 1, "partial hold must apply preserved access rules");
    } else {
      assert.equal(fs.lstatSync(config, { bigint: true }).ino, beforeInode, "full-hold no-op must leave file untouched");
      assert.equal(applyAclCalls, 0, "full-hold no-op must not stage or rewrite untouched config.json");
    }
    if (posix) {
      if (secondaryGid !== undefined) assert.equal(fs.lstatSync(config).gid, secondaryGid);
      if (hasAcl) assert.equal(readLinuxAclRaw(config), expectedAcl);
      else assert.equal(fs.lstatSync(config).mode & 0o777, 0o600);
    }
    assert.deepEqual(strayFiles([homes.gemini]), []);
  }

  // 3. Packdeck-created settings file (before === "-"): clean removal, refusal on 0o444/hardlink, and mid-Undo rollback preserving gid + ACL.
  {
    const { root, homes, files, engine, dirs } = makeWorkspace(t, false);
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
    assert.equal(fs.existsSync(files.claude), true);
    const claudeAfterApply = fs.readFileSync(files.claude, "utf8");
    const hasAcl = linuxPosixAclAvailable(root);
    if (posix) {
      if (secondaryGid !== undefined) fs.chownSync(files.claude, -1, secondaryGid);
      fs.chmodSync(files.claude, 0o600);
    }
    const expectedClaudeAcl = hasAcl ? setNamedUserAcl(files.claude) : null;

    // Hard link refuses removal untouched before spawning external ACL reads.
    const hardlink = path.join(root, "claude-created-hardlink.json");
    fs.linkSync(files.claude, hardlink);
    let claudeReadAclCalls = 0;
    const origReadAcl = settingsAclOps.readAcl;
    t.mock.method(settingsAclOps, "readAcl", (target: string) => {
      if (path.resolve(target) === path.resolve(files.claude)) claudeReadAclCalls++;
      return origReadAcl(target);
    });
    try {
      assert.throws(() => engine.plugins.undo(set.id), /hard link/);
      assert.equal(claudeReadAclCalls, 0, "hard-linked created file must refuse before spawning ACL reads");
      assert.equal(fs.readFileSync(files.claude, "utf8"), claudeAfterApply);
    } finally {
      t.mock.restoreAll();
      fs.unlinkSync(hardlink);
    }

    // Read-only 0o444 refuses removal untouched (and mid-Undo rollback preserves claude gid + ACL when codex is 0o444).
    if (nonRootPosix) {
      fs.chmodSync(files.codex, 0o444);
      try {
        assert.throws(() => engine.plugins.undo(set.id), /EACCES|EPERM/);
      } finally {
        fs.chmodSync(files.codex, 0o644);
      }
      assert.equal(fs.readFileSync(files.claude, "utf8"), claudeAfterApply);
      if (secondaryGid !== undefined) assert.equal(fs.lstatSync(files.claude).gid, secondaryGid, "durable rollback of created settings removal dropped gid");
      if (hasAcl) assert.equal(readLinuxAclRaw(files.claude), expectedClaudeAcl, "durable rollback of created settings removal dropped ACL");
      assert.equal(engine.plugins.history().sets.length, 1);
      assert.deepEqual(strayFiles(dirs), []);
    }

    // Late chmod during atomicRemoveSettings's final ACL probe refuses removal untouched.
    if (nonRootPosix) {
      fs.chmodSync(files.claude, 0o644);
      const origRead = settingsAclOps.readAcl;
      let probes = 0;
      let tightened = false;
      t.mock.method(settingsAclOps, "readAcl", (target: string) => {
        const result = origRead(target);
        if (path.resolve(target) === path.resolve(files.claude)) {
          probes++;
          if (probes === 2) {
            tightened = true;
            fs.chmodSync(files.claude, 0o600);
          }
        }
        return result;
      });
      assert.throws(() => engine.plugins.undo(set.id), /changed permissions, owner, or access rules/);
      t.mock.restoreAll();
      assert.equal(tightened, true);
      assert.equal(fs.lstatSync(files.claude).mode & 0o777, 0o600);
      if (hasAcl) setNamedUserAcl(files.claude);
    }

    // Durable recovery of a parked created-file removal verifies step.settingsAccess on the parked backup.
    if (nonRootPosix) {
      const origRename = fs.renameSync;
      let tamperedBackup = false;
      t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        if (tamperedBackup && path.resolve(String(from)) === path.resolve(files.codex)) {
          throw new Error("abort after parking claude removal");
        }
        const out = origRename(from, to);
        if (!tamperedBackup && path.resolve(String(from)) === path.resolve(files.claude) && path.basename(String(to)).startsWith(".plugin-backup-")) {
          tamperedBackup = true;
          fs.chmodSync(String(to), 0o644);
        }
        return out;
      });
      assert.throws(() => engine.plugins.undo(set.id), /recovery copy for .* is missing or changed/);
      t.mock.restoreAll();
      assert.equal(tamperedBackup, true);
      // Restore backup mode to original so pending recovery finishes cleanly before continuing.
      const pending = JSON.parse(fs.readFileSync(path.join(homes.packdeck, ".plugin-write.json"), "utf8")) as {
        steps: Array<{ file: string; backup: string; settingsAccess?: { mode?: number; acl: string | null } }>;
      };
      const claudeStep = pending.steps.find((s) => path.resolve(s.file) === path.resolve(files.claude))!;
      assert.ok(claudeStep.settingsAccess, "removal step must record settingsAccess in .plugin-write.json");
      if (hasAcl) {
        fs.chmodSync(claudeStep.backup, 0o600);
        setNamedUserAcl(claudeStep.backup);
      } else {
        fs.chmodSync(claudeStep.backup, 0o600);
      }
      recoverPluginWrites(homes.packdeck);
      assert.equal(fs.readFileSync(files.claude, "utf8"), claudeAfterApply);
    }

    // Clean Undo removes the Packdeck-created settings files cleanly.
    engine.plugins.undo(set.id);
    assert.equal(fs.existsSync(files.claude), false);
    assert.equal(fs.existsSync(files.codex), false);
    assert.deepEqual(strayFiles(dirs), []);
  }
});

test("bounded check: registered-harness switch Undo preserves permissions, secondary group, and POSIX ACLs on JSON and TOML and refuses untouched on unpreservable access", only, async (t) => {
  const primaryGid = process.getgid?.();
  const secondaryGid = process.getgroups?.().find((gid) => gid !== primaryGid);
  const templates = [
    ["json-disabled-list", '{"skills":{"disabled":["beta"]}}\n'],
    ["toml-disabled-list", '[skills]\ndisabled = ["beta"]\n'],
  ] as const;

  for (const [template, before] of templates) {
    for (const legacy of [false, true]) {
      const made = harnessScratch(t, template, before);
      const hasAcl = linuxPosixAclAvailable(made.dir);
      if (posix) {
        if (secondaryGid !== undefined) fs.chownSync(made.file, -1, secondaryGid);
        fs.chmodSync(made.file, 0o600);
      }
      const expectedAcl = hasAcl ? setNamedUserAcl(made.file) : null;
      made.approve();
      await made.flip("alpha");

      // Saved Undo copy in plugin-history must be private 0o600.
      const setId = made.engine.plugins.history().sets[0].id;
      const beforeDir = path.join(made.home, "plugin-history", setId, "before");
      const savedSettingsCopy = path.join(beforeDir, "1");
      if (posix) assert.equal(fs.lstatSync(savedSettingsCopy).mode & 0o777, 0o600, `${template} Undo capture copy must be 0o600`);

      if (legacy) stripSettingsFileFlag(made.home);

      made.engine.plugins.undo();
      assert.equal(made.read(), before, `${template} bytes restored (legacy=${legacy})`);
      assert.equal(fs.existsSync(path.join(made.home, "harness-switches.json")), false);
      if (posix) {
        if (secondaryGid !== undefined) assert.equal(fs.lstatSync(made.file).gid, secondaryGid, `${template} gid preserved (legacy=${legacy})`);
        if (hasAcl) assert.equal(readLinuxAclRaw(made.file), expectedAcl, `${template} ACL preserved (legacy=${legacy})`);
        else assert.equal(fs.lstatSync(made.file).mode & 0o777, 0o600);
      }
      assert.deepEqual(strayFiles([made.orbit]), []);
    }

    // Post-switch tightening (0o644 -> 0o600 + gid + ACL) is retained on Undo, never widened back to 0o644.
    if (posix) {
      const tightened = harnessScratch(t, template, before);
      fs.chmodSync(tightened.file, 0o644);
      tightened.approve();
      await tightened.flip("alpha");
      if (secondaryGid !== undefined) fs.chownSync(tightened.file, -1, secondaryGid);
      fs.chmodSync(tightened.file, 0o600);
      const hasAcl = linuxPosixAclAvailable(tightened.dir);
      const expectedTightAcl = hasAcl ? setNamedUserAcl(tightened.file) : null;
      tightened.engine.plugins.undo();
      assert.equal(tightened.read(), before, `${template} tightened bytes restored`);
      if (secondaryGid !== undefined) assert.equal(fs.lstatSync(tightened.file).gid, secondaryGid);
      if (hasAcl) assert.equal(readLinuxAclRaw(tightened.file), expectedTightAcl);
      else assert.equal(fs.lstatSync(tightened.file).mode & 0o777, 0o600);
      assert.deepEqual(strayFiles([tightened.orbit]), []);
    }

    // Refusal untouched on registered-harness Undo rolls back harness-switches.json and keeps History.
    const refused = harnessScratch(t, template, before);
    const hasAcl = linuxPosixAclAvailable(refused.dir);
    if (posix) {
      if (secondaryGid !== undefined) fs.chownSync(refused.file, -1, secondaryGid);
      fs.chmodSync(refused.file, 0o600);
    }
    const expectedAcl = hasAcl ? setNamedUserAcl(refused.file) : null;
    refused.approve();
    await refused.flip("alpha");
    const switchedText = refused.read();
    const switchesBefore = fs.readFileSync(path.join(refused.home, "harness-switches.json"), "utf8");
    const setsBefore = refused.engine.plugins.history().sets.length;
    const newestSetId = refused.engine.plugins.history().sets[0].id;

    t.mock.method(settingsAclOps, "applyAcl", (file: string) => {
      throw new Error(`${file} has custom access rules, and Packdeck needs setfacl to preserve them`);
    });
    assert.throws(() => refused.engine.plugins.undo(), /custom access rules/);
    t.mock.restoreAll();

    assert.equal(refused.read(), switchedText, `${template} settings untouched after Undo refusal`);
    assert.equal(fs.readFileSync(path.join(refused.home, "harness-switches.json"), "utf8"), switchesBefore, `${template} harness-switches.json rolled back`);
    assert.equal(refused.engine.plugins.history().sets.length, setsBefore);
    assert.equal(refused.engine.plugins.history().sets[0].id, newestSetId);
    if (posix) {
      if (secondaryGid !== undefined) assert.equal(fs.lstatSync(refused.file).gid, secondaryGid);
      if (hasAcl) assert.equal(readLinuxAclRaw(refused.file), expectedAcl);
    }
    assert.deepEqual(strayFiles([refused.orbit]), []);
  }
});

test("bounded check: Undo refuses untouched across links, read-only, foreign owner/group, unpreservable/default ACLs, late mutations, durable rollback tightening, removed-file recreation, and platform hook failures", (t) => {
  const primaryGid = process.getgid?.();
  const secondaryGid = process.getgroups?.().find((gid) => gid !== primaryGid);

  // 1. Direct putBack() refuses any settingsFile target rather than falling through to fs.cpSync.
  {
    const dir = plainFolder("packdeck-putback-guard-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, "{}\n");
    assert.throws(
      () => putBack([{ path: file, settingsFile: true, before: "f:0", after: writeDigest(file) }], dir, () => false),
      /settings-aware Undo/,
    );
  }

  // 2. Unpreservable ACL refuses untouched and rolls back earlier settings target with its gid + ACL intact.
  {
    const { root, files, engine, dirs } = makeWorkspace(t, true);
    const hasAcl = linuxPosixAclAvailable(root);
    if (posix) {
      for (const file of [files.claude, files.codex]) {
        if (secondaryGid !== undefined) fs.chownSync(file, -1, secondaryGid);
        fs.chmodSync(file, 0o600);
      }
    }
    const claudeAcl = hasAcl ? setNamedUserAcl(files.claude) : null;
    const codexAcl = hasAcl ? setNamedUserAcl(files.codex) : null;
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
    const claudeAfter = fs.readFileSync(files.claude, "utf8");
    const codexAfter = fs.readFileSync(files.codex, "utf8");

    const origApply = settingsAclOps.applyAcl;
    t.mock.method(settingsAclOps, "applyAcl", (file: string, target: string, access: Parameters<typeof origApply>[2]) => {
      if (path.resolve(file) === path.resolve(files.codex)) {
        throw new Error(`${file} has custom access rules, and Packdeck needs setfacl to preserve them`);
      }
      return origApply(file, target, access);
    });
    assert.throws(() => engine.plugins.undo(set.id), /custom access rules/);
    t.mock.restoreAll();

    assert.equal(fs.readFileSync(files.claude, "utf8"), claudeAfter);
    assert.equal(fs.readFileSync(files.codex, "utf8"), codexAfter);
    assert.equal(engine.plugins.history().sets.length, 1);
    if (posix) {
      if (secondaryGid !== undefined) {
        assert.equal(fs.lstatSync(files.claude).gid, secondaryGid);
        assert.equal(fs.lstatSync(files.codex).gid, secondaryGid);
      }
      if (hasAcl) {
        assert.equal(readLinuxAclRaw(files.claude), claudeAcl);
        assert.equal(readLinuxAclRaw(files.codex), codexAcl);
      }
    }
    assert.deepEqual(strayFiles(dirs), []);
  }

  // 3. Simulated macOS/Windows ensurePrivateStaging refusal on capture() and on undoNewest() writes zero settings bytes and rolls back cleanly.
  {
    const { homes, files, init, engine, dirs } = makeWorkspace(t, true);
    let wroteStagingBytes = false;
    const origWriteSync = fs.writeSync;
    t.mock.method(settingsAclOps, "ensurePrivateStaging", (sourceFile: string) => {
      throw new Error(`Packdeck could not ensure private staging access for ${sourceFile}`);
    });
    t.mock.method(fs, "writeSync", ((...args: unknown[]) => {
      wroteStagingBytes = true;
      return (origWriteSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof fs.writeSync);
    assert.throws(
      () => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] }),
      /private staging access/,
    );
    t.mock.restoreAll();
    assert.equal(wroteStagingBytes, false, "capture() must write zero bytes after ensurePrivateStaging refusal");
    assert.equal(fs.readFileSync(files.claude, "utf8"), init.claude);
    assert.equal(engine.plugins.history().sets.length, 0);

    // Now Apply cleanly, then fail ensurePrivateStaging during Undo.
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
    const claudeAfter = fs.readFileSync(files.claude, "utf8");
    let wroteUndoTemp = false;
    const origWriteFile = fs.writeFileSync;
    t.mock.method(settingsAclOps, "ensurePrivateStaging", (sourceFile: string) => {
      throw new Error(`Packdeck could not ensure private staging access for ${sourceFile}`);
    });
    t.mock.method(fs, "writeFileSync", (target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
      if (typeof target === "string" && path.dirname(target) === path.resolve(homes.claude) && target.endsWith(".tmp")) {
        wroteUndoTemp = true;
      }
      return (origWriteFile as (...args: unknown[]) => unknown)(target, data, options);
    });
    assert.throws(() => engine.plugins.undo(set.id), /private staging access/);
    t.mock.restoreAll();
    assert.equal(wroteUndoTemp, false, "Undo must write zero bytes after ensurePrivateStaging refusal");
    assert.equal(fs.readFileSync(files.claude, "utf8"), claudeAfter);
    assert.equal(engine.plugins.history().sets.length, 1);
    assert.deepEqual(strayFiles(dirs), []);
  }

  // 4. Hard link, symlink, and read-only 0o444 refuse Undo untouched.
  {
    const { root, files, engine, dirs } = makeWorkspace(t, true);
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
    const claudeAfter = fs.readFileSync(files.claude, "utf8");

    const hardlink = path.join(root, "undo-hardlink.json");
    fs.linkSync(files.claude, hardlink);
    try {
      assert.throws(() => engine.plugins.undo(set.id), /hard link/);
      assert.equal(fs.readFileSync(files.claude, "utf8"), claudeAfter);
      assert.equal(fs.lstatSync(files.claude).nlink, 2);
    } finally {
      fs.unlinkSync(hardlink);
    }

    if (canLinkFiles(t, root)) {
      const target = path.join(root, "real-claude.json");
      fs.renameSync(files.claude, target);
      fs.symlinkSync(target, files.claude, "file");
      try {
        assert.throws(() => engine.plugins.undo(set.id), /changed after this set|not a plain settings/);
        assert.equal(fs.lstatSync(files.claude).isSymbolicLink(), true);
        assert.equal(fs.readFileSync(target, "utf8"), claudeAfter);
      } finally {
        fs.unlinkSync(files.claude);
        fs.renameSync(target, files.claude);
      }
    }

    if (nonRootPosix) {
      fs.chmodSync(files.claude, 0o444);
      try {
        assert.throws(() => engine.plugins.undo(set.id), /EACCES|EPERM/);
        assert.equal(fs.readFileSync(files.claude, "utf8"), claudeAfter);
        assert.equal(fs.lstatSync(files.claude).mode & 0o777, 0o444);
      } finally {
        fs.chmodSync(files.claude, 0o644);
      }
    }
    assert.equal(engine.plugins.history().sets.length, 1);
    assert.deepEqual(strayFiles(dirs), []);
  }

  if (!posix) return;

  // 5. Foreign owner (uid) allow vs EPERM, and foreign group (gid) EPERM across all modes.
  for (const outcome of ["allow", "eperm"] as const) {
    const { homes, files, init, engine, dirs } = makeWorkspace(t, true);
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
    const claudeAfter = fs.readFileSync(files.claude, "utf8");
    fs.chmodSync(files.claude, 0o640);
    const origLstat = fs.lstatSync;
    const origChown = fs.chownSync;
    const origChmod = fs.chmodSync;
    const fakeUid = (process.getuid?.() ?? 1000) + 12345;
    const fakeGid = (process.getgid?.() ?? 1000) + 12345;
    const chowned = new Set<string>();
    const order: string[] = [];

    t.mock.method(fs, "lstatSync", ((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stat = origLstat(target, options as never);
      const resolved = path.resolve(String(target));
      if (stat && (resolved === path.resolve(files.claude) || chowned.has(resolved))) {
        const useBig = Boolean(options && typeof options === "object" && (options as { bigint?: boolean }).bigint);
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
          uid: useBig ? BigInt(fakeUid) : fakeUid,
          gid: useBig ? BigInt(fakeGid) : fakeGid,
        });
      }
      return stat;
    }) as typeof fs.lstatSync);
    t.mock.method(fs, "chownSync", (target: fs.PathLike, uid: number, gid: number) => {
      const resolved = path.resolve(String(target));
      if (path.dirname(resolved) === path.resolve(homes.claude) && (path.basename(resolved).startsWith(".settings.json.") || path.basename(resolved).startsWith(".plugin-backup-"))) {
        if (path.basename(resolved).startsWith(".settings.json.")) order.push(`chown:${uid}:${gid}`);
        if (outcome === "eperm") throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        chowned.add(resolved);
        return;
      }
      return origChown(target, uid, gid);
    });
    t.mock.method(fs, "chmodSync", (target: fs.PathLike, mode: fs.Mode) => {
      const resolved = path.resolve(String(target));
      if (path.dirname(resolved) === path.resolve(homes.claude) && path.basename(resolved).startsWith(".settings.json.")) {
        order.push(`chmod:${Number(mode) & 0o777}`);
      }
      return origChmod(target, mode);
    });

    if (outcome === "eperm") {
      assert.throws(() => engine.plugins.undo(set.id), /belongs to another user/);
      t.mock.restoreAll();
      assert.equal(fs.readFileSync(files.claude, "utf8"), claudeAfter);
      assert.equal(engine.plugins.history().sets.length, 1);
      assert.deepEqual(strayFiles(dirs), []);
    } else {
      engine.plugins.undo(set.id);
      t.mock.restoreAll();
      assert.equal(fs.readFileSync(files.claude, "utf8"), init.claude);
      assert.deepEqual(order, [`chown:${fakeUid}:${fakeGid}`, `chmod:${0o640}`]);
    }
  }

  for (const mode of [0o600, 0o640, 0o644, 0o660, 0o604] as const) {
    const { homes, files, engine, dirs } = makeWorkspace(t, true);
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
    const claudeAfter = fs.readFileSync(files.claude, "utf8");
    fs.chmodSync(files.claude, mode);
    const origLstat = fs.lstatSync;
    const origChown = fs.chownSync;
    const fakeGid = (process.getgid?.() ?? 1000) + 23456;
    t.mock.method(fs, "lstatSync", ((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stat = origLstat(target, options as never);
      if (stat && path.resolve(String(target)) === path.resolve(files.claude)) {
        const useBig = Boolean(options && typeof options === "object" && (options as { bigint?: boolean }).bigint);
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { gid: useBig ? BigInt(fakeGid) : fakeGid });
      }
      return stat;
    }) as typeof fs.lstatSync);
    t.mock.method(fs, "chownSync", (target: fs.PathLike, uid: number, gid: number) => {
      if (path.dirname(String(target)) === path.resolve(homes.claude) && path.basename(String(target)).startsWith(".settings.json.")) {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      }
      return origChown(target, uid, gid);
    });
    assert.throws(() => engine.plugins.undo(set.id), /belongs to another group/, `mode 0o${mode.toString(8)}`);
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(files.claude, "utf8"), claudeAfter);
    assert.deepEqual(strayFiles(dirs), []);
  }

  // 6. Parent directory default ACL during Undo: stripped cleanly when setfacl works, refused untouched without getfacl/setfacl.
  {
    const { root, homes, files, init, engine, dirs } = makeWorkspace(t, true);
    if (linuxPosixAclAvailable(root)) {
      fs.chmodSync(files.claude, 0o600);
      const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
      const claudeAfter = fs.readFileSync(files.claude, "utf8");
      const setDef = spawnSync("setfacl", ["-P", "-d", "-m", "u:nobody:r", "--", homes.claude], { encoding: "utf8" });
      assert.equal(setDef.status, 0, setDef.stderr);

      const noAclBin = path.join(root, "no-acl-bin");
      fs.mkdirSync(noAclBin);
      fs.writeFileSync(path.join(noAclBin, "getfacl"), "#!/bin/sh\necho 'getfacl: Operation not supported' >&2\nexit 1\n", { mode: 0o755 });
      const oldPath = process.env.PATH;
      try {
        process.env.PATH = `${noAclBin}:${oldPath ?? ""}`;
        assert.throws(() => engine.plugins.undo(set.id), /clear inherited access rules/);
        assert.equal(fs.readFileSync(files.claude, "utf8"), claudeAfter);
      } finally {
        process.env.PATH = oldPath;
      }

      engine.plugins.undo(set.id);
      assert.equal(fs.readFileSync(files.claude, "utf8"), init.claude);
      assert.equal(settingsAclOps.readAcl(files.claude), null);
      assert.equal(fs.lstatSync(files.claude).mode & 0o777, 0o600);
      assert.deepEqual(strayFiles(dirs), []);
    }
  }

  // 7. Late chmod during final external ACL probe and mid-journaling chmod during Undo are caught and refused untouched.
  if (nonRootPosix) {
    const { files, engine, dirs } = makeWorkspace(t, true);
    fs.chmodSync(files.claude, 0o644);
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
    const claudeAfter = fs.readFileSync(files.claude, "utf8");

    const origRead = settingsAclOps.readAcl;
    let probes = 0;
    let tightened = false;
    t.mock.method(settingsAclOps, "readAcl", (target: string) => {
      const result = origRead(target);
      if (path.resolve(target) === path.resolve(files.claude)) {
        probes++;
        if (probes === 2) {
          tightened = true;
          fs.chmodSync(files.claude, 0o600);
        }
      }
      return result;
    });
    assert.throws(() => engine.plugins.undo(set.id), /changed permissions, owner, or access rules/);
    t.mock.restoreAll();
    assert.equal(tightened, true);
    assert.equal(fs.lstatSync(files.claude).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(files.claude, "utf8"), claudeAfter);
    assert.deepEqual(strayFiles(dirs), []);

    // Mid-journaling mutation right after .plugin-write.json records prepared step for claude.
    fs.chmodSync(files.claude, 0o644);
    const origRename = fs.renameSync;
    let mutatedDuringJournal = false;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      const out = origRename(from, to);
      if (!mutatedDuringJournal && path.basename(String(to)) === ".plugin-write.json") {
        const pending = JSON.parse(fs.readFileSync(String(to), "utf8")) as { steps?: Array<{ file: string; phase: string }> };
        if (pending.steps?.some((step) => path.resolve(step.file) === path.resolve(files.claude) && step.phase === "prepared")) {
          mutatedDuringJournal = true;
          fs.chmodSync(files.claude, 0o600);
        }
      }
      return out;
    });
    assert.throws(() => engine.plugins.undo(set.id), /changed permissions, owner, or access rules/);
    t.mock.restoreAll();
    assert.equal(mutatedDuringJournal, true);
    assert.equal(fs.lstatSync(files.claude).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(files.claude, "utf8"), claudeAfter);
    assert.deepEqual(strayFiles(dirs), []);
  }

  // 8. Durable Undo rollback refuses to widen permissions tightened after Undo published an earlier settings file.
  if (nonRootPosix) {
    const { homes, files, init, engine } = makeWorkspace(t, true);
    fs.chmodSync(files.claude, 0o644);
    const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
    const origRename = fs.renameSync;
    let tightenedAfterPublish = false;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (tightenedAfterPublish && path.resolve(String(to)) === path.resolve(files.codex)) {
        throw new Error("abort after post-Undo tighten");
      }
      const out = origRename(from, to);
      if (!tightenedAfterPublish && path.resolve(String(to)) === path.resolve(files.claude)) {
        tightenedAfterPublish = true;
        fs.chmodSync(files.claude, 0o600);
      }
      return out;
    });
    assert.throws(() => engine.plugins.undo(set.id), /changed permissions, owner, or access rules/);
    t.mock.restoreAll();
    assert.equal(tightenedAfterPublish, true);
    assert.equal(fs.lstatSync(files.claude).mode & 0o777, 0o600, "durable Undo rollback must not widen tightened 0o600 back to 0o644");
    assert.equal(fs.readFileSync(files.claude, "utf8"), init.claude);
    assert.throws(() => recoverPluginWrites(homes.packdeck), /changed permissions, owner, or access rules/);
    assert.equal(fs.lstatSync(files.claude).mode & 0o777, 0o600);
  }

  // 9. Set that removes an existing settings file (before !== "-" && after === "-"): beforeAccess recreates it with
  // original mode/gid/ACL on Undo, and missing beforeAccess refuses untouched.
  {
    const { root, homes, files, init, engine } = makeWorkspace(t, true);
    const hasAcl = linuxPosixAclAvailable(root);
    if (secondaryGid !== undefined) fs.chownSync(files.claude, -1, secondaryGid);
    fs.chmodSync(files.claude, 0o600);
    const expectedAcl = hasAcl ? setNamedUserAcl(files.claude) : null;
    const setId = applyFileSet(homes.packdeck, "Remove test settings file", [{ path: files.claude, settingsFile: true }], () => {
      atomicRemoveSettings(files.claude);
    });
    assert.equal(fs.existsSync(files.claude), false);

    // Strip or corrupt beforeAccess to verify missing/invalid saved access refuses untouched instead of recreating with default umask.
    const historyPath = path.join(homes.packdeck, "plugin-history.json");
    const savedHistory = fs.readFileSync(historyPath, "utf8");
    for (const mutated of [undefined, {}, { acl: null }]) {
      const broken = JSON.parse(savedHistory) as { sets: Array<{ targets: Array<Record<string, unknown>> }> };
      if (mutated === undefined) delete broken.sets[0].targets[0].beforeAccess;
      else broken.sets[0].targets[0].beforeAccess = mutated;
      fs.writeFileSync(historyPath, JSON.stringify(broken, null, 2) + "\n");
      assert.throws(() => engine.plugins.undo(setId), /missing saved access rules to recreate/);
      assert.equal(fs.existsSync(files.claude), false);
    }

    // Restore beforeAccess and confirm Undo recreates with exact bytes, mode, gid, and POSIX ACL.
    fs.writeFileSync(historyPath, savedHistory);
    engine.plugins.undo(setId);
    assert.equal(fs.readFileSync(files.claude, "utf8"), init.claude);
    if (secondaryGid !== undefined) assert.equal(fs.lstatSync(files.claude).gid, secondaryGid);
    if (hasAcl) assert.equal(readLinuxAclRaw(files.claude), expectedAcl);
    else assert.equal(fs.lstatSync(files.claude).mode & 0o777, 0o600);

    // Multi-step remove -> recreate (0o644, primary gid) -> remove must preserve the ORIGINAL pre-set access (0o600 + gid + ACL), not the degraded later step.
    const multiId = applyFileSet(homes.packdeck, "Remove, recreate, remove settings file", [{ path: files.claude, settingsFile: true }], () => {
      atomicRemoveSettings(files.claude);
      atomicWriteSettings(files.claude, '{"temp":true}\n', { createMode: 0o644 });
      atomicRemoveSettings(files.claude);
    });
    assert.equal(fs.existsSync(files.claude), false);
    engine.plugins.undo(multiId);
    assert.equal(fs.readFileSync(files.claude, "utf8"), init.claude);
    if (secondaryGid !== undefined) assert.equal(fs.lstatSync(files.claude).gid, secondaryGid);
    if (hasAcl) assert.equal(readLinuxAclRaw(files.claude), expectedAcl);
    else assert.equal(fs.lstatSync(files.claude).mode & 0o777, 0o600);
  }
});

test("real two-process concurrent reads during plugins.apply and plugins.undo observe only exact complete byte versions and preserve ACLs", async (t) => {
  const { root, homes, files, init, engine } = makeWorkspace(t, true);
  const primaryGid = process.getgid?.();
  const secondaryGid = process.getgroups?.().find((gid) => gid !== primaryGid);
  const hasAcl = linuxPosixAclAvailable(root);
  if (posix) {
    for (const file of [files.claude, files.codex]) {
      if (secondaryGid !== undefined) fs.chownSync(file, -1, secondaryGid);
      fs.chmodSync(file, 0o600);
    }
  }
  const claudeAcl = hasAcl ? setNamedUserAcl(files.claude) : null;
  const codexAcl = hasAcl ? setNamedUserAcl(files.codex) : null;

  const marketplace = path.join(homes.packdeck, "generated", "marketplace");
  const claudeOn = `{\n  "enabledPlugins": {"pd-daily@packdeck": true},\n  "extraKnownMarketplaces": {"packdeck": {"source":{"source":"directory","path":${JSON.stringify(marketplace)}}}},"theme":"dark"}\n`;
  const codexOn = `model = "gpt-5"\n\n[marketplaces.packdeck]\nsource_type = "local"\nsource = ${JSON.stringify(marketplace)}\n\n[plugins."pd-daily@packdeck"]\nenabled = true\n`;

  const stopFlag = path.join(root, "stop");
  const readerScript = `
    import fs from "node:fs";
    const [claude, codex, stop, validClaudeJson, validCodexJson] = process.argv.slice(1);
    const validClaude = new Set(JSON.parse(validClaudeJson));
    const validCodex = new Set(JSON.parse(validCodexJson));
    const seenClaude = new Set();
    const seenCodex = new Set();
    let reads = 0, empty = 0, bad = 0, sample = "";
    process.stdout.write("READY\\n");
    while (!fs.existsSync(stop)) {
      for (const [file, valid, seen, label] of [[claude, validClaude, seenClaude, "claude"], [codex, validCodex, seenCodex, "codex"]]) {
        const text = fs.readFileSync(file, "utf8");
        reads++;
        if (text.length === 0) { empty++; if (!sample) sample = label + " empty"; }
        else if (!valid.has(text)) { bad++; if (!sample) sample = label + " unexpected: " + JSON.stringify(text.slice(0, 80)); }
        else seen.add(text);
      }
    }
    process.stdout.write(JSON.stringify({ reads, empty, bad, distinctClaude: seenClaude.size, distinctCodex: seenCodex.size, sample }) + "\\n");
  `;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "--eval", readerScript, files.claude, files.codex, stopFlag, JSON.stringify([init.claude, claudeOn]), JSON.stringify([init.codex, codexOn])],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  let signalled = false;
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (!signalled && stdout.includes("READY\n")) { signalled = true; resolveReady(); }
  });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const closed = new Promise<number | null>((resolve) => {
    child.on("close", (code) => {
      if (!signalled) rejectReady(new Error(`reader exited early (${code}): ${stderr}`));
      resolve(code);
    });
  });

  await ready;
  try {
    for (let i = 0; i < 8; i++) {
      const set = engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] });
      engine.plugins.undo(set.id);
    }
  } finally {
    fs.writeFileSync(stopFlag, "1");
  }

  const code = await closed;
  assert.equal(code, 0, stderr);
  const report = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
    reads: number;
    empty: number;
    bad: number;
    distinctClaude: number;
    distinctCodex: number;
    sample: string;
  };
  assert.ok(report.reads > 100, `expected >100 concurrent reads, got ${report.reads}`);
  assert.equal(report.empty, 0, `observed empty reads: ${JSON.stringify(report)}`);
  assert.equal(report.bad, 0, `observed unexpected reads: ${JSON.stringify(report)}`);
  assert.equal(report.distinctClaude, 2, `expected both exact Claude states: ${JSON.stringify(report)}`);
  assert.equal(report.distinctCodex, 2, `expected both exact Codex states: ${JSON.stringify(report)}`);
  if (posix) {
    for (const [file, acl] of [[files.claude, claudeAcl], [files.codex, codexAcl]] as const) {
      if (secondaryGid !== undefined) assert.equal(fs.lstatSync(file).gid, secondaryGid);
      if (hasAcl) assert.equal(readLinuxAclRaw(file), acl);
    }
  }
});
