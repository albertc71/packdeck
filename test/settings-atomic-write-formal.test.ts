import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { editGrokDisabledHook } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import {
  formatWindowsIcaclsRestore,
  parseDarwinLsAcl,
  parseLinuxPosixAcl,
  parseWindowsIcaclsSddl,
  settingsAclOps,
} from "../src/settings-access.ts";
import { atomicWrite, atomicWriteSettings } from "../src/transaction.ts";
import type { Homes } from "../src/types.ts";
import { scratch as harnessScratch } from "./harness-fixture.ts";
import { canLinkFiles } from "./link-swap.ts";
import { plainFolder } from "./scratch-folder.ts";

// Intent: A program that reads an agent's settings file while Packdeck switches something finds the old text or the new
// text, never an empty file; links stay links, and the file's mode, owner, and custom access rules are preserved across
// writes and recovery or refused untouched.
//
// Rule: While Packdeck switches, toggles hooks, restores, or rolls back any agent settings file, any reader inspecting
// that file sees only the complete previous text or the complete new text (or no file once a Packdeck-created file is
// removed, and original empty bytes restored when the file started empty), never an unexpected empty or partial file;
// an existing file's permissions, owner, and custom access rules stay intact across writes and recovery, and a symlink,
// hard-linked file, read-only file, or file whose owner or custom access rules cannot be preserved is refused untouched.

const matt = fileURLToPath(new URL("./fixtures/matt", import.meta.url));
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

function makeHomes(t: TestContext, createSettings = true) {
  const root = plainFolder("packdeck-atomic-settings-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homes: Homes = defaultHomes(root);
  const files = {
    claude: path.join(homes.claude, "settings.json"),
    codex: path.join(homes.codex, "config.toml"),
    antigravity: path.join(homes.gemini, "config.json"),
    antigravitySkills: path.join(homes.gemini, "skills.json"),
    antigravityHooks: path.join(homes.gemini, "hooks.json"),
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
    fs.writeFileSync(
      files.antigravityHooks,
      JSON.stringify(
        {
          "safety-gate": {
            PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "echo safe" }] }],
          },
        },
        null,
        2,
      ) + "\n",
    );
    fs.writeFileSync(files.grok, 'model = "grok-4"\n');
    fs.writeFileSync(files.pi, '{"skills":[]}\n');
    const piSkillDir = path.join(homes.pi!, "skills", "pi-only");
    fs.mkdirSync(piSkillDir, { recursive: true });
    fs.writeFileSync(path.join(piSkillDir, "SKILL.md"), "---\nname: pi-only\ndescription: Pi skill\n---\nBody\n");
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  if (createSettings) engine.scan();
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

test("bounded check: every filesystem step across switches, hooks, registered-harness restore, restores, and rollbacks exposes only exact old or new settings bytes", async (t) => {
  const { root, homes, files, engine } = makeHomes(t, true);
  const watched = Object.values(files).map((file) => path.resolve(file));
  const dirs = [homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi!];

  const observeRoute = (
    label: string,
    mustPublish: string[],
    run: () => void,
    rollbackOracle?: { expectThrow: RegExp; allowed: Map<string, Set<string | null>> },
  ) => {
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
    ];

    try {
      if (rollbackOracle) assert.throws(run, rollbackOracle.expectThrow, label);
      else run();
    } finally {
      for (const mock of mocks) mock.mock.restore();
    }

    const after = new Map(watched.map((file) => [file, readMaybe(file)]));
    assert.deepEqual(directWrites, [], `${label}: settings file written in place instead of atomically`);
    assert.deepEqual(unflushedTemps, [], `${label}: temporary settings file written without flush: true`);
    assert.deepEqual(strayTemps(dirs), [], `${label}: stray temp file left behind`);
    for (const expectedTarget of mustPublish) {
      const resolved = path.resolve(expectedTarget);
      assert.ok(renamedTargets.includes(resolved), `${label}: expected real atomic rename for ${path.basename(expectedTarget)}`);
    }

    for (const file of watched) {
      const oldText = before.get(file)!;
      const newText = after.get(file)!;
      for (const { at, values } of snapshots) {
        const seen = values.get(file)!;
        if (rollbackOracle) {
          const allowed = rollbackOracle.allowed.get(file) ?? new Set([oldText]);
          assert.ok(allowed.has(seen), `${label} (${at}): ${path.basename(file)} held unexpected bytes ${JSON.stringify(seen)}`);
        } else {
          assert.ok(
            seen === oldText || seen === newText,
            `${label} (${at}): ${path.basename(file)} held unexpected intermediate bytes ${JSON.stringify(seen)}`,
          );
        }
      }
      if (rollbackOracle) {
        assert.equal(after.get(file), oldText, `${label}: ${path.basename(file)} did not roll back to exact old bytes`);
      }
    }
    return { renamedTargets };
  };

  observeRoute("profile on", [files.claude, files.codex, files.antigravity, files.grok], () => engine.on("Daily"));
  observeRoute("skill switch off", [files.claude, files.antigravitySkills, files.grok], () => engine.skillSwitch("tdd", false, "matt"));
  observeRoute("pi skill switch off", [files.pi], () => engine.skillSwitch("pi-only", false));
  observeRoute("pi skill switch on", [files.pi], () => engine.skillSwitch("pi-only", true));
  observeRoute("skill switch on", [files.claude, files.antigravitySkills, files.grok], () => engine.skillSwitch("tdd", true, "matt"));
  const claudeWhileOn = readMaybe(files.claude)!;
  observeRoute("profile off", [files.claude, files.codex, files.antigravity, files.grok], () => engine.off("Daily"));
  const claudeWhileOff = readMaybe(files.claude)!;
  assert.notEqual(claudeWhileOn, claudeWhileOff);

  observeRoute("plugins apply on", [files.claude, files.codex, files.antigravity, files.grok], () =>
    engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] }),
  );

  const agyHook = engine.hooks().find((item) => item.groupName === "safety-gate")!;
  observeRoute("native antigravity hook off", [files.antigravityHooks], () => engine.toggleHook(agyHook.id, false));
  observeRoute("native antigravity hook on", [files.antigravityHooks], () => engine.toggleHook(agyHook.id, true));

  observeRoute("restore pre-existing settings", [files.claude, files.codex, files.antigravity, files.grok], () => engine.restore());

  // Failed switch rollback: independently specify exact allowed forward and rolled-back bytes for Claude.
  if (nonRootPosix) {
    engine.on("Daily");
    const allowed = new Map<string, Set<string | null>>(watched.map((file) => [file, new Set([readMaybe(file)])]));
    allowed.set(path.resolve(files.claude), new Set([claudeWhileOn, claudeWhileOff]));
    fs.chmodSync(files.codex, 0o444);
    try {
      const { renamedTargets } = observeRoute(
        "rollback on EACCES",
        [files.claude],
        () => engine.off("Daily"),
        { expectThrow: /EACCES|EPERM/, allowed },
      );
      assert.ok(
        renamedTargets.filter((target) => target === path.resolve(files.claude)).length >= 2,
        "expected Claude settings to publish forward and roll back atomically",
      );
    } finally {
      fs.chmodSync(files.codex, 0o644);
    }
    engine.restore();
  }

  // Pre-existing 0-byte empty settings file: switch turns it non-empty, Restore returns exact empty bytes atomically.
  {
    const zero = makeHomes(t, false);
    fs.writeFileSync(zero.files.codex, "");
    zero.engine.on("Daily");
    const afterOn = fs.readFileSync(zero.files.codex, "utf8");
    assert.ok(afterOn.length > 0);
    const seen: Array<string | null> = [];
    const origRename = fs.renameSync;
    const origWrite = fs.writeFileSync;
    let directWrite = false;
    t.mock.method(fs, "writeFileSync", (target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
      if (typeof target === "string" && path.resolve(target) === path.resolve(zero.files.codex)) directWrite = true;
      seen.push(readMaybe(zero.files.codex));
      const out = (origWrite as (...args: unknown[]) => unknown)(target, data, options);
      seen.push(readMaybe(zero.files.codex));
      return out;
    });
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      seen.push(readMaybe(zero.files.codex));
      const out = origRename(from, to);
      seen.push(readMaybe(zero.files.codex));
      return out;
    });
    zero.engine.restore();
    t.mock.restoreAll();
    assert.equal(directWrite, false);
    assert.equal(fs.readFileSync(zero.files.codex, "utf8"), "");
    for (const value of seen) assert.ok(value === afterOn || value === "", `unexpected bytes during 0-byte restore: ${JSON.stringify(value)}`);
  }

  // Packdeck-created settings files: Restore removes them directly without writing an empty file first.
  const created = makeHomes(t, false);
  const createdFiles = [created.files.claude, created.files.codex, created.files.grok].map((file) => path.resolve(file));
  created.engine.on("Daily");
  {
    const before = new Map(createdFiles.map((file) => [file, readMaybe(file)]));
    for (const file of createdFiles) assert.ok(before.get(file), `expected ${path.basename(file)} to be created`);
    const origWrite = fs.writeFileSync;
    const origRename = fs.renameSync;
    const origRm = fs.rmSync;
    const check = (at: string) => {
      for (const file of createdFiles) {
        const value = readMaybe(file);
        assert.ok(value === before.get(file) || value === null, `${at}: ${path.basename(file)} held ${JSON.stringify(value)}`);
      }
    };
    t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof origWrite>) => { check("before write"); const out = origWrite(...args); check("after write"); return out; });
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => { check("before rename"); const out = origRename(from, to); check("after rename"); return out; });
    t.mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => { check("before rm"); const out = origRm(target, options); check("after rm"); return out; });
    created.engine.restore();
    t.mock.restoreAll();
    for (const file of createdFiles) assert.equal(fs.existsSync(file), false);
  }

  // Grok disabled-hooks created by Packdeck: re-enabling the only disabled hook removes it directly without emptying.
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

  // Registered-harness switch and Restore publish atomically with exact old or new bytes at every filesystem step.
  {
    const made = harnessScratch(t);
    made.approve();
    const before = made.read();
    const afterFlip = '{\n  "skills": {\n    "disabled": ["alpha"]\n  }\n}\n';
    for (const [label, expectedAfter, run] of [
      ["registered-harness switch", afterFlip, async () => { await made.flip("alpha"); }],
      ["registered-harness restore", before, async () => { assert.deepEqual(made.engine.restore(), []); }],
    ] as const) {
      const start = made.read();
      const seen: Array<string | null> = [];
      let directWrite = false;
      let renamed = false;
      const origWrite = fs.writeFileSync;
      const origRename = fs.renameSync;
      t.mock.method(fs, "writeFileSync", (target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
        if (typeof target === "string" && path.resolve(target) === path.resolve(made.file)) directWrite = true;
        seen.push(readMaybe(made.file));
        const out = (origWrite as (...args: unknown[]) => unknown)(target, data, options);
        seen.push(readMaybe(made.file));
        return out;
      });
      t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        if (path.resolve(String(to)) === path.resolve(made.file)) renamed = true;
        seen.push(readMaybe(made.file));
        const out = origRename(from, to);
        seen.push(readMaybe(made.file));
        return out;
      });
      await run();
      t.mock.restoreAll();
      assert.equal(directWrite, false, `${label}: wrote in place`);
      assert.equal(renamed, true, `${label}: expected real atomic rename`);
      assert.equal(made.read(), expectedAfter, `${label}: final bytes mismatch`);
      for (const value of seen) assert.ok(value === start || value === expectedAfter, `${label}: unexpected bytes ${JSON.stringify(value)}`);
    }
  }
});

test("bounded check: ENOSPC across profile on, restore, and rollback leaves settings intact, and real SIGKILL recovers cleanly", async (t) => {
  for (const op of ["on", "restore", "rollback"] as const) {
    if (op === "rollback" && !nonRootPosix) continue;
    const stages = op === "on" ? (["write-temp", "chmod-temp", "rename-temp"] as const) : (["write-temp", "rename-temp"] as const);
    for (const stage of stages) {
      if (stage === "chmod-temp" && !posix) continue;
      const { homes, files, engine } = makeHomes(t, true);
      if (op === "restore" || op === "rollback") engine.on("Daily");
      const beforeClaude = fs.readFileSync(files.claude, "utf8");
      const beforeMode = fs.lstatSync(files.claude).mode & 0o777;
      const origWrite = fs.writeFileSync;
      const origChmod = fs.chmodSync;
      const origRename = fs.renameSync;
      let claudeRenameCount = 0;
      let tripped = false;
      const enospc = () => Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });

      if (op === "rollback") {
        // Trigger rollback by making Codex read-only, then inject ENOSPC on the second Claude write (the rollback itself).
        fs.chmodSync(files.codex, 0o444);
      }

      const isClaudeTemp = (target: unknown) =>
        typeof target === "string" && path.dirname(target) === path.resolve(homes.claude) && path.basename(target).startsWith(".settings.json.");

      if (stage === "write-temp") {
        let writeCount = 0;
        t.mock.method(fs, "writeFileSync", (target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
          if (isClaudeTemp(target)) {
            writeCount++;
            if ((op !== "rollback" && writeCount === 1) || (op === "rollback" && writeCount === 2)) {
              tripped = true;
              origWrite(target, "", { flag: "wx" });
              throw enospc();
            }
          }
          return (origWrite as (...args: unknown[]) => unknown)(target, data, options);
        });
      } else if (stage === "chmod-temp") {
        t.mock.method(fs, "chmodSync", (target: fs.PathLike, mode: fs.Mode) => {
          if (!tripped && isClaudeTemp(String(target))) {
            tripped = true;
            throw enospc();
          }
          return origChmod(target, mode);
        });
      } else {
        t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
          if (path.resolve(String(to)) === path.resolve(files.claude)) {
            claudeRenameCount++;
            if ((op !== "rollback" && claudeRenameCount === 1) || (op === "rollback" && claudeRenameCount === 2)) {
              tripped = true;
              throw enospc();
            }
          }
          return origRename(from, to);
        });
      }

      const label = `ENOSPC during ${op} at ${stage}`;
      try {
        if (op === "on") assert.throws(() => engine.on("Daily"), /ENOSPC/, label);
        else if (op === "restore") assert.throws(() => engine.restore(), /ENOSPC/, label);
        else assert.throws(() => engine.off("Daily"), /ENOSPC/, label);
      } finally {
        t.mock.restoreAll();
        if (op === "rollback") fs.chmodSync(files.codex, 0o644);
      }
      assert.equal(tripped, true, label);
      if (op !== "rollback") {
        assert.equal(fs.readFileSync(files.claude, "utf8"), beforeClaude, `${label}: settings changed`);
      } else {
        // When rollback itself fails with ENOSPC, Claude stays at the valid complete forward text (never empty or partial).
        const after = fs.readFileSync(files.claude, "utf8");
        assert.ok(after.length > 0 && JSON.parse(after).theme === "dark", `${label}: settings corrupted`);
      }
      if (posix) assert.equal(fs.lstatSync(files.claude).mode & 0o777, beforeMode, `${label}: mode changed`);
      assert.deepEqual(strayTemps([homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi!]), [], `${label}: stray temp file`);
    }
  }

  {
    const live = makeHomes(t, true);
    const ref = makeHomes(t, true);
    const norm = (s: string) => s.replaceAll(ref.root, live.root);
    const validClaude = new Set<string>([norm(fs.readFileSync(ref.files.claude, "utf8"))]);
    const validCodex = new Set<string>([norm(fs.readFileSync(ref.files.codex, "utf8"))]);
    ref.engine.on("Daily");
    validClaude.add(norm(fs.readFileSync(ref.files.claude, "utf8")));
    validCodex.add(norm(fs.readFileSync(ref.files.codex, "utf8")));
    ref.engine.off("Daily");
    validClaude.add(norm(fs.readFileSync(ref.files.claude, "utf8")));
    validCodex.add(norm(fs.readFileSync(ref.files.codex, "utf8")));
    const engineUrl = new URL("../src/engine.ts", import.meta.url).href;
    const workerScript = `
      import { openEngine } from ${JSON.stringify(engineUrl)};
      const [home, homesJson, root] = process.argv.slice(1);
      const engine = openEngine({ home, homes: JSON.parse(homesJson), allowRoots: [root], registerWithCli: false });
      for (let i = 0; i < 40; i++) {
        engine.on("Daily");
        if (i === 0) process.stdout.write("STARTED\\n");
        engine.off("Daily");
      }
    `;
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "--eval", workerScript, live.homes.packdeck, JSON.stringify(live.homes), live.root],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk) => {
        out += chunk;
        if (out.includes("STARTED\n")) resolve();
      });
      child.on("close", (code) => {
        if (!out.includes("STARTED\n")) reject(new Error(`child exited before STARTED (${code})`));
      });
    });
    child.kill("SIGKILL");
    await new Promise((resolve) => child.on("close", resolve));

    assert.ok(validClaude.has(fs.readFileSync(live.files.claude, "utf8")), "Claude settings after SIGKILL was not a complete valid version");
    assert.ok(validCodex.has(fs.readFileSync(live.files.codex, "utf8")), "Codex settings after SIGKILL was not a complete valid version");

    // A fresh engine recovers any dead write-lock and finishes switching and restoring cleanly.
    const recovered = openEngine({ home: live.homes.packdeck, homes: live.homes, allowRoots: [live.root], registerWithCli: false });
    recovered.on("Daily");
    assert.equal(JSON.parse(fs.readFileSync(live.files.claude, "utf8")).enabledPlugins["pd-daily@packdeck"], true);
    recovered.restore();
    assert.equal(fs.readFileSync(live.files.claude, "utf8"), '{"theme":"dark"}\n');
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

  const primaryGid = process.getgid?.();
  const secondaryGid = process.getgroups?.().find((gid) => gid !== primaryGid);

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

    // Restore rollback of a removed Packdeck-created file recreates it atomically with both saved mode and secondary gid.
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
    if (secondaryGid !== undefined) fs.chownSync(created.files.claude, -1, secondaryGid);
    fs.chmodSync(created.files.codex, mode);
    try {
      assert.throws(() => created.engine.restore(), /EACCES|EPERM/, `restore rollback created with codex 0o${mode.toString(8)}`);
      assert.equal(fs.readFileSync(created.files.claude, "utf8"), createdBefore);
      const rolled = fs.lstatSync(created.files.claude);
      assert.equal(rolled.mode & 0o777, 0o600);
      if (secondaryGid !== undefined) assert.equal(rolled.gid, secondaryGid);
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
    assert.equal(fs.lstatSync(homes.claude).isSymbolicLink(), true);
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
      assert.equal(fs.lstatSync(files.claude).isSymbolicLink(), true);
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

test("bounded check: ownership, real Linux POSIX ACLs across writes and durable rollbacks, parent default ACLs, and cross-platform ACL parsers", async (t) => {
  // Cross-platform ACL parsers on realistic Linux, macOS, and Windows outputs.
  {
    const plainLinux = parseLinuxPosixAcl("user::rw-\ngroup::r--\nother::---\n");
    assert.deepEqual(plainLinux, { canonical: "user::rw-\ngroup::r--\nother::---", extended: false });
    const extLinux = parseLinuxPosixAcl("user::rw-\nuser:65534:r--\t#effective:r--\ngroup::---\nmask::r--\nother::---\n");
    assert.deepEqual(extLinux, { canonical: "user::rw-\nuser:65534:r--\ngroup::---\nmask::r--\nother::---", extended: true });
    assert.equal(parseLinuxPosixAcl(""), null);

    const plainDarwin = parseDarwinLsAcl("-rw-------  1 alice  staff  17 Dec 24 12:00 settings.json\n");
    assert.deepEqual(plainDarwin, { canonical: null, explicitRules: [], extended: false });
    const extDarwin = parseDarwinLsAcl(
      "-rw-r-----+ 1 alice  staff  17 Dec 24 12:00 settings.json\n 0: user:bob allow read\n 1: group:everyone inherited deny delete\n",
    );
    assert.deepEqual(extDarwin, {
      canonical: "user:bob allow read\ngroup:everyone inherited deny delete",
      explicitRules: ["user:bob allow read"],
      extended: true,
    });

    const inheritedWin = parseWindowsIcaclsSddl("\uFEFFsettings.json\r\nD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)\r\n");
    assert.deepEqual(inheritedWin, { sddl: "D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)", nontrivial: false });
    const protectedWin = parseWindowsIcaclsSddl("\uFEFFsettings.json\r\nD:P(A;;FA;;;S-1-5-21-1001)\r\n");
    assert.deepEqual(protectedWin, { sddl: "D:P(A;;FA;;;S-1-5-21-1001)", nontrivial: true });
    const explicitWin = parseWindowsIcaclsSddl("\uFEFFsettings.json\r\nD:AI(A;;FR;;;S-1-5-21-1002)(A;ID;FA;;;SY)\r\n");
    assert.deepEqual(explicitWin, { sddl: "D:AI(A;;FR;;;S-1-5-21-1002)(A;ID;FA;;;SY)", nontrivial: true });
    assert.equal(formatWindowsIcaclsRestore(".tmp", "D:P(A;;FA;;;SY)").toString("utf16le"), "\uFEFF.tmp\r\nD:P(A;;FA;;;SY)\r\n");
  }

  if (!posix) return;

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

  const aclScratch = makeHomes(t, true);
  if (linuxPosixAclAvailable(aclScratch.root)) {
    fs.chmodSync(aclScratch.files.claude, 0o600);
    if (secondaryGid !== undefined) fs.chownSync(aclScratch.files.claude, -1, secondaryGid);
    const expectedClaudeAcl = setNamedUserAcl(aclScratch.files.claude);

    fs.chmodSync(aclScratch.files.antigravityHooks, 0o600);
    if (secondaryGid !== undefined) fs.chownSync(aclScratch.files.antigravityHooks, -1, secondaryGid);
    const expectedHooksAcl = setNamedUserAcl(aclScratch.files.antigravityHooks);

    aclScratch.engine.on("Daily");
    assert.equal(readLinuxAclRaw(aclScratch.files.claude), expectedClaudeAcl);
    if (secondaryGid !== undefined) assert.equal(fs.lstatSync(aclScratch.files.claude).gid, secondaryGid);

    const agyHook = aclScratch.engine.hooks().find((item) => item.groupName === "safety-gate")!;
    aclScratch.engine.toggleHook(agyHook.id, false);
    assert.equal(readLinuxAclRaw(aclScratch.files.antigravityHooks), expectedHooksAcl);
    if (secondaryGid !== undefined) assert.equal(fs.lstatSync(aclScratch.files.antigravityHooks).gid, secondaryGid);
    aclScratch.engine.toggleHook(agyHook.id, true);
    assert.equal(readLinuxAclRaw(aclScratch.files.antigravityHooks), expectedHooksAcl);

    if (nonRootPosix) {
      fs.chmodSync(aclScratch.files.codex, 0o444);
      try {
        assert.throws(() => aclScratch.engine.off("Daily"), /EACCES|EPERM/);
      } finally {
        fs.chmodSync(aclScratch.files.codex, 0o644);
      }
      assert.equal(readLinuxAclRaw(aclScratch.files.claude), expectedClaudeAcl);
      if (secondaryGid !== undefined) assert.equal(fs.lstatSync(aclScratch.files.claude).gid, secondaryGid);
    }

    aclScratch.engine.restore();
    assert.equal(readLinuxAclRaw(aclScratch.files.claude), expectedClaudeAcl);
    if (secondaryGid !== undefined) assert.equal(fs.lstatSync(aclScratch.files.claude).gid, secondaryGid);

    if (nonRootPosix) {
      const durable = makeHomes(t, true);
      const beforeClaude = fs.readFileSync(durable.files.claude, "utf8");
      fs.chmodSync(durable.files.claude, 0o600);
      if (secondaryGid !== undefined) fs.chownSync(durable.files.claude, -1, secondaryGid);
      const expectedDurableAcl = setNamedUserAcl(durable.files.claude);
      fs.chmodSync(durable.files.codex, 0o444);
      try {
        assert.throws(
          () => durable.engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] }),
          /EACCES|EPERM/,
        );
      } finally {
        fs.chmodSync(durable.files.codex, 0o644);
      }
      assert.equal(fs.readFileSync(durable.files.claude, "utf8"), beforeClaude);
      assert.equal(readLinuxAclRaw(durable.files.claude), expectedDurableAcl);
      if (secondaryGid !== undefined) assert.equal(fs.lstatSync(durable.files.claude).gid, secondaryGid);
    }

    if (nonRootPosix) {
      const created = makeHomes(t, false);
      created.engine.on("Daily");
      const createdBefore = fs.readFileSync(created.files.claude, "utf8");
      fs.chmodSync(created.files.claude, 0o600);
      if (secondaryGid !== undefined) fs.chownSync(created.files.claude, -1, secondaryGid);
      const createdAcl = setNamedUserAcl(created.files.claude);
      fs.chmodSync(created.files.codex, 0o444);
      try {
        assert.throws(() => created.engine.restore(), /EACCES|EPERM/);
      } finally {
        fs.chmodSync(created.files.codex, 0o644);
      }
      assert.equal(fs.readFileSync(created.files.claude, "utf8"), createdBefore);
      assert.equal(readLinuxAclRaw(created.files.claude), createdAcl);
      if (secondaryGid !== undefined) assert.equal(fs.lstatSync(created.files.claude).gid, secondaryGid);
    }

    {
      const def = makeHomes(t, true);
      fs.chmodSync(def.files.claude, 0o600);
      const setDef = spawnSync("setfacl", ["-P", "-d", "-m", "u:nobody:r", "--", def.homes.claude], { encoding: "utf8" });
      assert.equal(setDef.status, 0, setDef.stderr);
      def.engine.on("Daily");
      assert.equal(settingsAclOps.readAcl(def.files.claude), null);
      assert.equal(fs.lstatSync(def.files.claude).mode & 0o777, 0o600);
    }

    {
      const made = harnessScratch(t);
      fs.chmodSync(made.file, 0o600);
      if (secondaryGid !== undefined) fs.chownSync(made.file, -1, secondaryGid);
      const expectedHarnessAcl = setNamedUserAcl(made.file);
      made.approve();
      await made.flip("alpha");
      assert.equal(readLinuxAclRaw(made.file), expectedHarnessAcl);
      if (secondaryGid !== undefined) assert.equal(fs.lstatSync(made.file).gid, secondaryGid);
      assert.deepEqual(made.engine.restore(), []);
      assert.equal(readLinuxAclRaw(made.file), expectedHarnessAcl);
      if (secondaryGid !== undefined) assert.equal(fs.lstatSync(made.file).gid, secondaryGid);
    }

    {
      const refused = makeHomes(t, true);
      const before = fs.readFileSync(refused.files.claude, "utf8");
      fs.chmodSync(refused.files.claude, 0o600);
      const acl = setNamedUserAcl(refused.files.claude);
      t.mock.method(settingsAclOps, "applyAcl", (file: string) => {
        throw new Error(`${file} has custom access rules, and Packdeck needs setfacl to preserve them`);
      });
      assert.throws(() => refused.engine.on("Daily"), /custom access rules/);
      t.mock.restoreAll();
      assert.equal(fs.readFileSync(refused.files.claude, "utf8"), before);
      assert.equal(readLinuxAclRaw(refused.files.claude), acl);
      assert.deepEqual(strayTemps([refused.homes.claude]), []);
    }
  }

  // Foreign uid: if chown succeeds (root / CAP_CHOWN), chown runs before chmod/ACL; on EPERM, refused untouched.
  for (const outcome of ["allow", "eperm"] as const) {
    const { homes, files, engine } = makeHomes(t, true);
    const before = fs.readFileSync(files.claude, "utf8");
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
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: fakeUid, gid: fakeGid });
      }
      return stat;
    }) as typeof fs.lstatSync);
    t.mock.method(fs, "chownSync", (target: fs.PathLike, uid: number, gid: number) => {
      const resolved = path.resolve(String(target));
      if (path.dirname(resolved) === path.resolve(homes.claude) && path.basename(resolved).startsWith(".settings.json.")) {
        order.push(`chown:${uid}:${gid}`);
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

  // Foreign gid with EPERM: refused when group bits differ from other bits (0o640, 0o660, 0o604) or custom ACL exists; allowed for plain 0o600/0o644.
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

test("bounded check: concurrent mutations before rename and during plugin Apply journaling, registered-harness stale mode, generic atomicWrite isolation, and temp ownership cleanup", async (t) => {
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
      expected: /changed permissions, owner, or access rules/,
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

  // Mid-journaling mutation during durable plugins.apply (after replacePluginPath writes .plugin-write.json, before rename).
  if (nonRootPosix) {
    const { homes, files, engine } = makeHomes(t, true);
    const before = fs.readFileSync(files.claude, "utf8");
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
    assert.throws(
      () => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] }),
      /changed permissions, owner, or access rules/,
    );
    t.mock.restoreAll();
    assert.equal(mutatedDuringJournal, true);
    assert.equal(fs.lstatSync(files.claude).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(files.claude, "utf8"), before);
    assert.deepEqual(strayTemps([homes.claude]), []);
  }

  // Registered-harness Restore retains a chmod that lands between readSettings and atomicWriteSettings.
  if (nonRootPosix) {
    const made = harnessScratch(t);
    fs.chmodSync(made.file, 0o644);
    made.approve();
    await made.flip("alpha");
    assert.equal(fs.lstatSync(made.file).mode & 0o777, 0o644);
    const origRead = fs.readFileSync;
    let tightened = false;
    t.mock.method(fs, "readFileSync", ((target: fs.PathOrFileDescriptor, options?: unknown) => {
      const out = (origRead as (...args: unknown[]) => unknown)(target, options);
      if (!tightened && typeof target === "string" && path.resolve(target) === path.resolve(made.file)) {
        tightened = true;
        fs.chmodSync(made.file, 0o600);
      }
      return out;
    }) as typeof fs.readFileSync);
    assert.deepEqual(made.engine.restore(), []);
    t.mock.restoreAll();
    assert.equal(tightened, true);
    assert.equal(fs.lstatSync(made.file).mode & 0o777, 0o600);
  }

  // Generic atomicWrite (used by unrelated callers such as profile export --out) keeps default-branch replacement behavior.
  {
    const dir = plainFolder("packdeck-generic-atomic-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const exported = path.join(dir, "export.json");
    fs.writeFileSync(exported, '{"old":true}\n');
    const alias = path.join(dir, "export-hardlink.json");
    fs.linkSync(exported, alias);
    if (nonRootPosix) fs.chmodSync(exported, 0o444);
    atomicWrite(exported, '{"new":true}\n');
    assert.equal(fs.readFileSync(exported, "utf8"), '{"new":true}\n');
    assert.equal(fs.readFileSync(alias, "utf8"), '{"old":true}\n');
  }

  // Temp cleanup on EEXIST never deletes an unowned file for either generic atomicWrite or atomicWriteSettings.
  for (const [label, writer] of [
    ["atomicWrite", (file: string, text: string) => atomicWrite(file, text)],
    ["atomicWriteSettings", (file: string, text: string) => atomicWriteSettings(file, text)],
  ] as const) {
    const dir = plainFolder("packdeck-temp-own-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const target = path.join(dir, "settings.json");
    fs.writeFileSync(target, '{"theme":"dark"}\n');
    const origWrite = fs.writeFileSync;
    let unownedPath = "";
    t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
      if (typeof file === "string" && path.dirname(file) === dir && file.endsWith(".tmp")) {
        unownedPath = file;
        origWrite(file, "someone-else", { flag: "wx" });
        throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
      }
      return (origWrite as (...args: unknown[]) => unknown)(file, data, options);
    });
    assert.throws(() => writer(target, '{"theme":"light"}\n'), /EEXIST/, label);
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(unownedPath, "utf8"), "someone-else", `${label} deleted unowned EEXIST path`);
    fs.rmSync(unownedPath, { force: true });
  }

  {
    const root = plainFolder("packdeck-dir-swap-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stagingDir = path.join(root, "claude");
    const movedAside = path.join(root, "claude-moved");
    fs.mkdirSync(stagingDir);
    const target = path.join(stagingDir, "settings.json");
    fs.writeFileSync(target, '{"theme":"dark"}\n');
    let decoyPath = "";
    assert.throws(
      () =>
        atomicWriteSettings(target, '{"theme":"light"}\n', {
          confirm: () => {
            const tempName = fs.readdirSync(stagingDir).find((name) => name.endsWith(".tmp"))!;
            fs.renameSync(stagingDir, movedAside);
            fs.mkdirSync(stagingDir);
            decoyPath = path.join(stagingDir, tempName);
            fs.writeFileSync(decoyPath, "decoy");
            throw new Error("abort after folder swap");
          },
        }),
      /parent folder changed/,
    );
    assert.equal(fs.readFileSync(decoyPath, "utf8"), "decoy");
  }
});

test("real two-process concurrent reads during switches observe exact complete byte versions and real publications", async (t) => {
  // Pre-compute the exact set of complete byte versions produced across the switch sequence in an isolated reference home.
  const { root, files, engine } = makeHomes(t, true);
  const ref = makeHomes(t, true);
  const norm = (s: string) => s.replaceAll(ref.root, root);
  const validClaude = new Set<string>([norm(fs.readFileSync(ref.files.claude, "utf8"))]);
  const validCodex = new Set<string>([norm(fs.readFileSync(ref.files.codex, "utf8"))]);
  ref.engine.on("Daily");
  validClaude.add(norm(fs.readFileSync(ref.files.claude, "utf8")));
  validCodex.add(norm(fs.readFileSync(ref.files.codex, "utf8")));
  ref.engine.skillSwitch("tdd", false, "matt");
  validClaude.add(norm(fs.readFileSync(ref.files.claude, "utf8")));
  validCodex.add(norm(fs.readFileSync(ref.files.codex, "utf8")));
  ref.engine.skillSwitch("tdd", true, "matt");
  validClaude.add(norm(fs.readFileSync(ref.files.claude, "utf8")));
  validCodex.add(norm(fs.readFileSync(ref.files.codex, "utf8")));
  ref.engine.off("Daily");
  validClaude.add(norm(fs.readFileSync(ref.files.claude, "utf8")));
  validCodex.add(norm(fs.readFileSync(ref.files.codex, "utf8")));
  ref.engine.restore();
  validClaude.add(norm(fs.readFileSync(ref.files.claude, "utf8")));
  validCodex.add(norm(fs.readFileSync(ref.files.codex, "utf8")));
  assert.ok(validClaude.size >= 2);
  assert.ok(validCodex.size >= 2);

  const stopFlag = path.join(root, "stop");
  const readerScript = `
    import fs from "node:fs";
    const [claude, codex, stop, validClaudeJson, validCodexJson] = process.argv.slice(1);
    const validClaude = new Set(JSON.parse(validClaudeJson));
    const validCodex = new Set(JSON.parse(validCodexJson));
    const seenClaude = new Set();
    const seenCodex = new Set();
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
      } else if (!validClaude.has(text)) {
        bad++;
        if (!sample) sample = "claude unexpected: " + JSON.stringify(text.slice(0, 80));
      } else {
        seenClaude.add(text);
      }
      const toml = fs.readFileSync(codex, "utf8");
      reads++;
      if (toml.length === 0) {
        empty++;
        if (!sample) sample = "codex empty";
      } else if (!validCodex.has(toml)) {
        bad++;
        if (!sample) sample = "codex unexpected: " + JSON.stringify(toml.slice(0, 80));
      } else {
        seenCodex.add(toml);
      }
    }
    process.stdout.write(JSON.stringify({ reads, empty, bad, distinctClaude: seenClaude.size, distinctCodex: seenCodex.size, sample }) + "\\n");
  `;
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      readerScript,
      files.claude,
      files.codex,
      stopFlag,
      JSON.stringify([...validClaude]),
      JSON.stringify([...validCodex]),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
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
  const report = JSON.parse(lines.at(-1)!) as {
    reads: number;
    empty: number;
    bad: number;
    distinctClaude: number;
    distinctCodex: number;
    sample: string;
  };
  assert.ok(report.reads > 100, `expected concurrent reads, got ${report.reads}`);
  assert.equal(report.empty, 0, `observed empty file reads: ${JSON.stringify(report)}`);
  assert.equal(report.bad, 0, `observed unexpected/partial reads: ${JSON.stringify(report)}`);
  assert.ok(report.distinctClaude >= 2, `expected concurrent reader to observe >= 2 Claude versions, got ${report.distinctClaude}`);
  assert.ok(report.distinctCodex >= 2, `expected concurrent reader to observe >= 2 Codex versions, got ${report.distinctCodex}`);
});
