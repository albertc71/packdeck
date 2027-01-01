import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { stripAgentEnv } from "./agent-env.ts";
import { switchNativeHooks } from "../src/apply.ts";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { recoverPluginWrites, replacePluginPath, withPluginWrites, writeDigest } from "../src/plugin-writes.ts";
import {
  encodeWindowsSecurityRequest,
  isWindowsOwnerOnlyProtectedSddl,
  parseDarwinLsAcl,
  parseLinuxLsMarker,
  parseLinuxPosixAcl,
  parseWindowsDacl,
  parseWindowsSecuritySddl,
  planDarwinAclApply,
  sameWindowsDacl,
  sameWindowsPrincipal,
  settingsAclOps,
  settingsAccessEqual,
  windowsApplyDaclPlan,
  windowsPrivateLockArgs,
  windowsPrivateLockDacl,
  windowsResetAclArgs,
  windowsSecurityBackendCommand,
} from "../src/settings-access.ts";
import { atomicWrite, atomicWriteSettings } from "../src/transaction.ts";
import type { Homes } from "../src/types.ts";
import { assignableSecondaryGid } from "./assignable-gid.ts";
import { only, scratch as harnessScratch } from "./harness-fixture.ts";
import { canLinkFiles } from "./link-swap.ts";
import { plainFolder } from "./scratch-folder.ts";
import { writtenPath } from "./written-path.ts";

// Intent: A program that reads an agent's settings file while Packdeck switches something finds the old text or the new
// text, never an empty file; links stay links, and the file's mode, owner, and custom access rules are preserved across
// writes and recovery or refused untouched.
//
// Rule: While Packdeck switches, toggles hooks or MCP servers, restores, or rolls back any agent settings file, any
// reader inspecting that file sees only the complete previous text or the complete new text (or no file once a
// Packdeck-created file is removed, and original empty bytes restored when the file started empty), never an unexpected
// empty or partial file; staging and recovery files hold verified private access before bytes are written; an existing
// file's permissions, owner, and custom access rules stay intact across writes and recovery; and a symlink, hard-linked
// file, read-only file, newer post-write restriction, or file whose owner or custom access rules cannot be preserved is
// refused untouched.

const matt = fileURLToPath(new URL("./fixtures/matt", import.meta.url));
const posix = process.platform !== "win32";
const nonRootPosix = posix && process.getuid?.() !== 0;
const linuxX64WorkerOnly = { skip: only.skip && "runs only on Linux x64" };
const linuxX64NonRootOnly = {
  skip: (only.skip && "runs only on Linux x64") || (!nonRootPosix && "needs non-root POSIX permissions"),
};

// Codex stores a portable marketplace path; Claude and individual skill entries use native paths.
const codexSource = (root: string) => JSON.stringify(`${root.split(path.sep).join("/")}/.packdeck/generated/marketplace`);

function expectedVersions(root: string) {
  const marketplace = path.join(root, ".packdeck", "generated", "marketplace");
  const tddSkill = path.join(root, ".packdeck", "library", "matt", "files", "skills", "tdd", "SKILL.md");
  const piSkill = path.join(root, ".pi", "agent", "skills", "pi-only");
  const mpJson = JSON.stringify(marketplace);
  return {
    claudeInit: '{"theme":"dark"}\n',
    claudeOn: `{\n  "enabledPlugins": {"pd-daily@packdeck": true},\n  "extraKnownMarketplaces": {"packdeck": {"source":{"source":"directory","path":${mpJson}}}},"theme":"dark"}\n`,
    claudeTddOff: `{\n  "skillOverrides": {"tdd": "off"},\n  "enabledPlugins": {"pd-daily@packdeck": true},\n  "extraKnownMarketplaces": {"packdeck": {"source":{"source":"directory","path":${mpJson}}}},"theme":"dark"}\n`,
    claudeOff: `{\n  "enabledPlugins": {"pd-daily@packdeck": false},\n  "extraKnownMarketplaces": {"packdeck": {"source":{"source":"directory","path":${mpJson}}}},"theme":"dark"}\n`,
    codexInit: 'model = "gpt-5"\n',
    codexOn: `model = "gpt-5"\n\n[marketplaces.packdeck]\nsource_type = "local"\nsource = ${codexSource(root)}\n\n[plugins."pd-daily@packdeck"]\nenabled = true\n`,
    codexTddOff: `model = "gpt-5"\n\n[marketplaces.packdeck]\nsource_type = "local"\nsource = ${codexSource(root)}\n\n[plugins."pd-daily@packdeck"]\nenabled = true\n\n[[skills.config]]\npath = '${tddSkill}'\nenabled = false\n`,
    codexOff: `model = "gpt-5"\n\n[marketplaces.packdeck]\nsource_type = "local"\nsource = ${codexSource(root)}\n\n[plugins."pd-daily@packdeck"]\nenabled = false\n`,
    agyInit: '{"theme":"dark"}\n',
    agyOn: '{\n  "plugins": {"pd-daily": {"enabled":true}},"theme":"dark"}\n',
    agyOff: '{\n  "plugins": {"pd-daily": {"enabled":false}},"theme":"dark"}\n',
    agySkillsInit: '{"exclude":[]}\n',
    agySkillsTddOff: '{"exclude":["tdd"]}\n',
    agyHooksInit: '{\n  "safety-gate": {\n    "PreToolUse": [\n      {\n        "matcher": "run_command",\n        "hooks": [\n          {\n            "type": "command",\n            "command": "echo safe"\n          }\n        ]\n      }\n    ]\n  }\n}\n',
    agyHooksOff: '{\n  "safety-gate": {\n  "enabled": false,\n    "PreToolUse": [\n      {\n        "matcher": "run_command",\n        "hooks": [\n          {\n            "type": "command",\n            "command": "echo safe"\n          }\n        ]\n      }\n    ]\n  }\n}\n',
    grokInit: 'model = "grok-4"\n',
    grokOn: 'model = "grok-4"\n\n[plugins]\nenabled = ["pd-daily"]\n',
    grokTddOff: 'model = "grok-4"\n\n[plugins]\nenabled = ["pd-daily"]\n\n[skills]\ndisabled = ["tdd"]\n',
    grokAfterTddOn: 'model = "grok-4"\n\n[plugins]\nenabled = ["pd-daily"]\n\n[skills]\n',
    grokOff: 'model = "grok-4"\n\n[plugins]\ndisabled = ["pd-daily"]\n\n[skills]\n',
    piInit: '{"skills":[]}\n',
    piOff: `{"skills":[${JSON.stringify(`-${piSkill}`)}]}\n`,
  };
}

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
  const v = expectedVersions(root);
  if (createSettings) {
    fs.writeFileSync(files.claude, v.claudeInit);
    fs.writeFileSync(files.codex, v.codexInit);
    fs.writeFileSync(files.antigravity, v.agyInit);
    fs.writeFileSync(files.antigravitySkills, v.agySkillsInit);
    fs.writeFileSync(files.antigravityHooks, v.agyHooksInit);
    fs.writeFileSync(files.grok, v.grokInit);
    fs.writeFileSync(files.pi, v.piInit);
    const piSkillDir = path.join(homes.pi!, "skills", "pi-only");
    fs.mkdirSync(piSkillDir, { recursive: true });
    fs.writeFileSync(path.join(piSkillDir, "SKILL.md"), "---\nname: pi-only\ndescription: Pi skill\n---\nBody\n");
  }
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
  if (createSettings) engine.scan();
  engine.add(matt);
  engine.createProfile("Daily");
  engine.addToProfile("Daily", "matt", "tdd");
  return { root, homes, files, engine, v };
}

function readMaybe(file: string): string | null {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

function strayTemps(dirs: string[]): string[] {
  return dirs.flatMap((dir) =>
    fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((name) => name.endsWith(".tmp") || name.startsWith(".plugin-backup-") || name.startsWith(".packdeck-settings-")).map((name) => path.join(dir, name))
      : [],
  );
}

test("bounded check: every filesystem step across switches, hooks, MCP, restores, and rollbacks exposes only independently specified old or new bytes", async (t) => {
  const { root, homes, files, engine, v } = makeHomes(t, true);
  const watched = Object.values(files).map((file) => path.resolve(file));
  const dirs = [homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi!];

  const observeRoute = (
    label: string,
    expectedAfter: Record<string, string | null>,
    mustPublish: string[],
    run: () => void,
    rollbackOracle?: { expectThrow: RegExp; allowed: Map<string, Set<string | null>> },
  ) => {
    const before = new Map(watched.map((file) => [file, readMaybe(file)]));
    const expectedMap = new Map<string, string | null>(before);
    for (const [file, text] of Object.entries(expectedAfter)) expectedMap.set(path.resolve(file), text);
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
        const resolved = writtenPath(target, dirs);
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

    assert.deepEqual(directWrites, [], `${label}: settings file written in place instead of atomically`);
    assert.deepEqual(unflushedTemps, [], `${label}: temporary settings file written without flush: true`);
    assert.deepEqual(strayTemps(dirs), [], `${label}: stray temp or backup file left behind`);
    for (const expectedTarget of mustPublish) {
      const resolved = path.resolve(expectedTarget);
      assert.ok(renamedTargets.includes(resolved), `${label}: expected real atomic rename for ${path.basename(expectedTarget)}`);
    }

    for (const file of watched) {
      const oldText = before.get(file)!;
      const expectedFinal = expectedMap.get(file)!;
      assert.equal(readMaybe(file), expectedFinal, `${label}: final bytes of ${path.basename(file)} did not match independent expected version`);
      for (const { at, values } of snapshots) {
        const seen = values.get(file)!;
        if (rollbackOracle) {
          const allowed = rollbackOracle.allowed.get(file) ?? new Set([oldText]);
          assert.ok(allowed.has(seen), `${label} (${at}): ${path.basename(file)} held unexpected bytes ${JSON.stringify(seen)}`);
        } else {
          assert.ok(
            seen === oldText || seen === expectedFinal,
            `${label} (${at}): ${path.basename(file)} held unexpected intermediate bytes ${JSON.stringify(seen)}`,
          );
        }
      }
    }
    return { renamedTargets };
  };

  observeRoute(
    "profile on",
    { [files.claude]: v.claudeOn, [files.codex]: v.codexOn, [files.antigravity]: v.agyOn, [files.grok]: v.grokOn },
    [files.claude, files.codex, files.antigravity, files.grok],
    () => engine.on("Daily"),
  );
  observeRoute(
    "skill switch off",
    { [files.claude]: v.claudeTddOff, [files.codex]: v.codexTddOff, [files.antigravitySkills]: v.agySkillsTddOff, [files.grok]: v.grokTddOff },
    [files.claude, files.codex, files.antigravitySkills, files.grok],
    () => engine.skillSwitch("tdd", false, "matt"),
  );
  observeRoute("pi skill switch off", { [files.pi]: v.piOff }, [files.pi], () => engine.skillSwitch("pi-only", false));
  observeRoute("pi skill switch on", { [files.pi]: v.piInit }, [files.pi], () => engine.skillSwitch("pi-only", true));
  observeRoute(
    "skill switch on",
    { [files.claude]: v.claudeOn, [files.codex]: v.codexOn, [files.antigravitySkills]: v.agySkillsInit, [files.grok]: v.grokAfterTddOn },
    [files.claude, files.codex, files.antigravitySkills, files.grok],
    () => engine.skillSwitch("tdd", true, "matt"),
  );
  observeRoute(
    "profile off",
    { [files.claude]: v.claudeOff, [files.codex]: v.codexOff, [files.antigravity]: v.agyOff, [files.grok]: v.grokOff },
    [files.claude, files.codex, files.antigravity, files.grok],
    () => engine.off("Daily"),
  );
  observeRoute(
    "plugins apply on",
    { [files.claude]: v.claudeOn, [files.codex]: v.codexOn, [files.antigravity]: v.agyOn, [files.grok]: v.grokAfterTddOn },
    [files.claude, files.codex, files.antigravity, files.grok],
    () => engine.plugins.apply({ operations: [{ op: "switch", id: "profile:Daily", enabled: true }] }),
  );

  const agyHook = engine.hooks().find((item) => item.groupName === "safety-gate")!;
  observeRoute("native antigravity hook off", { [files.antigravityHooks]: v.agyHooksOff }, [files.antigravityHooks], () => engine.toggleHook(agyHook.id, false));
  observeRoute("native antigravity hook on", { [files.antigravityHooks]: v.agyHooksInit }, [files.antigravityHooks], () => engine.toggleHook(agyHook.id, true));

  observeRoute(
    "restore pre-existing settings",
    { [files.claude]: v.claudeInit, [files.codex]: v.codexInit, [files.antigravity]: v.agyInit, [files.grok]: v.grokInit },
    [files.claude, files.codex, files.antigravity, files.grok],
    () => engine.restore(),
  );

  if (nonRootPosix) {
    engine.on("Daily");
    const allowed = new Map<string, Set<string | null>>(watched.map((file) => [file, new Set([readMaybe(file)])]));
    allowed.set(path.resolve(files.claude), new Set([v.claudeOn, v.claudeOff]));
    fs.chmodSync(files.codex, 0o444);
    try {
      const { renamedTargets } = observeRoute(
        "rollback on EACCES",
        {},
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
    const expectedNonEmpty = `[marketplaces.packdeck]\nsource_type = "local"\nsource = ${codexSource(zero.root)}\n\n[plugins."pd-daily@packdeck"]\nenabled = true\n`;
    assert.equal(fs.readFileSync(zero.files.codex, "utf8"), expectedNonEmpty);
    const seen: Array<string | null> = [];
    const origRename = fs.renameSync;
    const origWrite = fs.writeFileSync;
    let directWrite = false;
    t.mock.method(fs, "writeFileSync", (target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
      if (writtenPath(target, [zero.homes.codex]) === path.resolve(zero.files.codex)) directWrite = true;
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
    for (const value of seen) assert.ok(value === expectedNonEmpty || value === "", `unexpected bytes during 0-byte restore: ${JSON.stringify(value)}`);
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
    switchNativeHooks(homes.packdeck, hookOpts, [{ agent: "grok", name: "global/pre-commit" }], false);
    assert.equal(readMaybe(files.grokHooks), "global/pre-commit\n");
    const observed: Array<string | null> = [];
    const origWrite = fs.writeFileSync;
    const origRename = fs.renameSync;
    const origRm = fs.rmSync;
    const sample = () => observed.push(readMaybe(files.grokHooks));
    t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof origWrite>) => { sample(); const out = origWrite(...args); sample(); return out; });
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => { sample(); const out = origRename(from, to); sample(); return out; });
    t.mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => { sample(); const out = origRm(target, options); sample(); return out; });
    switchNativeHooks(homes.packdeck, hookOpts, [{ agent: "grok", name: "global/pre-commit" }], true);
    t.mock.restoreAll();
    assert.equal(fs.existsSync(files.grokHooks), false);
    for (const value of observed) assert.ok(value === "global/pre-commit\n" || value === null, `disabled-hooks observed ${JSON.stringify(value)}`);
  }

  // Inline Claude hook stash/unstash and Codex MCP server toggle/Restore publish atomically and preserve ACL/mode/gid.
  {
    const hm = makeHomes(t, false);
    const claudeHookBefore = '{\n  "theme": "dark",\n  "hooks": {\n    "PreToolUse": [\n      {\n        "matcher": "Bash",\n        "hooks": [\n          {\n            "type": "command",\n            "command": "echo inline-hook"\n          }\n        ]\n      }\n    ]\n  }\n}\n';
    const codexMcpBefore = 'model = "gpt-5"\n\n[mcp_servers.demo]\ncommand = "echo"\nargs = ["hi"]\n';
    fs.writeFileSync(hm.files.claude, claudeHookBefore);
    fs.writeFileSync(hm.files.codex, codexMcpBefore);
    const secondaryGid = assignableSecondaryGid(hm.root);
    const aclOk = linuxPosixAclAvailable(hm.root);
    let claudeAcl: string | undefined;
    let codexAcl: string | undefined;
    if (posix) {
      fs.chmodSync(hm.files.claude, 0o600);
      fs.chmodSync(hm.files.codex, 0o600);
      if (secondaryGid !== undefined) {
        fs.chownSync(hm.files.claude, -1, secondaryGid);
        fs.chownSync(hm.files.codex, -1, secondaryGid);
      }
      if (aclOk) {
        claudeAcl = setNamedUserAcl(hm.files.claude);
        codexAcl = setNamedUserAcl(hm.files.codex);
      }
    }
    const inlineHook = hm.engine.hooks().find((item) => item.rootId === "claude" && item.command === "echo inline-hook")!;
    const mcpSrv = hm.engine.mcpServers().find((item) => item.name === "demo")!;
    const renames: string[] = [];
    const origRename = fs.renameSync;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      renames.push(path.resolve(String(to)));
      return origRename(from, to);
    });
    hm.engine.toggleHook(inlineHook.id, false);
    hm.engine.toggleMcpServer(mcpSrv.id, false);
    assert.ok(renames.includes(path.resolve(hm.files.claude)));
    assert.ok(renames.includes(path.resolve(hm.files.codex)));
    assert.equal(JSON.parse(fs.readFileSync(hm.files.claude, "utf8")).hooks, undefined);
    assert.equal(
      fs.readFileSync(hm.files.codex, "utf8"),
      'model = "gpt-5"\n\n[mcp_servers.demo]\nenabled = false\ncommand = "echo"\nargs = ["hi"]\n',
    );
    hm.engine.restore(true);
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(hm.files.claude, "utf8"), claudeHookBefore);
    assert.equal(fs.readFileSync(hm.files.codex, "utf8"), codexMcpBefore);
    if (aclOk) {
      assert.equal(readLinuxAclRaw(hm.files.claude), claudeAcl);
      assert.equal(readLinuxAclRaw(hm.files.codex), codexAcl);
    }
    if (secondaryGid !== undefined) {
      assert.equal(fs.lstatSync(hm.files.claude).gid, secondaryGid);
      assert.equal(fs.lstatSync(hm.files.codex).gid, secondaryGid);
    }
  }
});

test(
  "bounded check: every filesystem step across registered-harness switch and restore exposes only independently specified old or new bytes",
  linuxX64WorkerOnly,
  async (t) => {
    const made = harnessScratch(t);
    made.approve();
    const before = '{\n  "skills": {\n    "disabled": []\n  }\n}\n';
    const afterFlip = '{\n  "skills": {\n    "disabled": ["alpha"]\n  }\n}\n';
    assert.equal(made.read(), before);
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
        if (writtenPath(target, [path.dirname(made.file)]) === path.resolve(made.file)) directWrite = true;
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
  },
);

test("bounded check: ENOSPC across profile on, restore, and rollback leaves exact bytes intact, and deterministic SIGKILL mid-publication recovers cleanly", async (t) => {
  for (const op of ["on", "restore", "rollback"] as const) {
    if (op === "rollback" && !nonRootPosix) continue;
    const stages = op === "on" ? (["write-temp", "chmod-temp", "rename-temp"] as const) : (["write-temp", "rename-temp"] as const);
    for (const stage of stages) {
      if (stage === "chmod-temp" && !posix) continue;
      const { homes, files, engine, v } = makeHomes(t, true);
      if (op === "restore" || op === "rollback") engine.on("Daily");
      const beforeClaude = op === "on" ? v.claudeInit : v.claudeOn;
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
          if (isClaudeTemp(writtenPath(target, [homes.claude]))) {
            writeCount++;
            if ((op !== "rollback" && writeCount === 1) || (op === "rollback" && writeCount === 2)) {
              tripped = true;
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
        // When rollback itself fails with ENOSPC, Claude stays at the exact complete forward version (never empty or partial).
        assert.equal(fs.readFileSync(files.claude, "utf8"), v.claudeOff, `${label}: rollback ENOSPC corrupted settings`);
      }
      if (posix) assert.equal(fs.lstatSync(files.claude).mode & 0o777, beforeMode, `${label}: mode changed`);
      assert.deepEqual(strayTemps([homes.claude, homes.codex, homes.gemini, homes.grok, homes.pi!]), [], `${label}: stray temp file`);
    }
  }

  // Stop after the exposed name is removed, but before the recorded private file can replace the live settings.
  {
    const live = makeHomes(t, true);
    const engineUrl = new URL("../src/engine.ts", import.meta.url).href;
    const workerScript = `
      import fs from "node:fs";
      import path from "node:path";
      import { openEngine } from ${JSON.stringify(engineUrl)};
      const [home, homesJson, root, claudeFile] = process.argv.slice(1);
      const origRename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (path.resolve(String(to)) === path.resolve(claudeFile)) {
          process.stdout.write("AT_PUBLISH " + JSON.stringify(String(from)) + "\\n");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        return origRename(from, to);
      };
      const engine = openEngine({ home, homes: JSON.parse(homesJson), allowRoots: [root], registerWithCli: false });
      engine.on("Daily");
    `;
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "--eval", workerScript, live.homes.packdeck, JSON.stringify(live.homes), live.root, live.files.claude],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...stripAgentEnv(), HOME: live.root, USERPROFILE: live.root },
      },
    );
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    let out = "";
    let err = "";
    let deadline: ReturnType<typeof setTimeout> | undefined;
    child.stderr.on("data", (c) => { err += c; });
    try {
      const source = await new Promise<string>((resolve, reject) => {
        child.stdout.on("data", (chunk) => {
          out += chunk;
          const ready = /^AT_PUBLISH (.+)\n/m.exec(out);
          if (ready) resolve(ready[1]);
        });
        child.once("error", reject);
        void exited.then(({ code, signal }) => reject(new Error(`child exited before AT_PUBLISH (${code}/${signal}): ${err}`)));
        deadline = setTimeout(() => reject(new Error(`child did not reach AT_PUBLISH: ${err}`)), 15_000);
      });
      assert.equal(fs.existsSync(path.join(live.homes.packdeck, ".write-lock")), true, "write-lock must be held at kill");
      const anchor = JSON.parse(source);
      const claims = fs.readdirSync(live.homes.packdeck)
        .filter((name) => /^\.settings-write-[0-9a-f]{64}\.json$/.test(name))
        .map((name) => JSON.parse(fs.readFileSync(path.join(live.homes.packdeck, name), "utf8")).stage);
      const claim = claims.find((stage) => stage?.publishTo === live.files.claude);
      assert.ok(claim, "the in-flight rename must have a recovery claim");
      assert.equal(anchor, claim.anchor);
      assert.equal(fs.existsSync(claim.copy), false, "the exposed name must be gone at rename");
      const staged = fs.lstatSync(anchor, { bigint: true });
      assert.ok(staged.isFile());
      assert.equal(staged.nlink, 1n, "only the private source can remain at rename");
      assert.equal(`${staged.ino}:${staged.birthtimeNs}`, claim.file);
    } finally {
      clearTimeout(deadline);
      child.kill("SIGKILL");
      await exited;
    }
    const exitInfo = await exited;
    assert.equal(exitInfo.signal, "SIGKILL");

    assert.equal(fs.readFileSync(live.files.claude, "utf8"), live.v.claudeInit);
    assert.equal(fs.readFileSync(live.files.codex, "utf8"), live.v.codexInit);

    const recovered = openEngine({ home: live.homes.packdeck, homes: live.homes, allowRoots: [live.root], registerWithCli: false });
    recovered.on("Daily");
    assert.equal(fs.readFileSync(live.files.claude, "utf8"), live.v.claudeOn);
    recovered.restore();
    assert.equal(fs.readFileSync(live.files.claude, "utf8"), live.v.claudeInit);
    assert.deepEqual(strayTemps([live.homes.claude]), []);
    assert.deepEqual(fs.readdirSync(live.homes.packdeck).filter((name) => name.startsWith(".settings-write-")), []);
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
    const secondaryGid = assignableSecondaryGid(created.root);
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

test("bounded check: private pre-write staging, ownership, real Linux POSIX ACLs, post-write durable recovery refusal, plain-file compatibility, helper deadlines, and cross-platform parsers", async (t) => {
  // Cross-platform ACL, marker, owner, and pre-write privacy parsers.
  {
    assert.equal(parseLinuxLsMarker("-rw------- 1 alice alice 17 Dec 25 00:00 settings.json\n"), "plain");
    assert.equal(parseLinuxLsMarker("-rw-r--r--. 1 alice alice 17 Dec 25 00:00 settings.json\n"), "plain");
    assert.equal(parseLinuxLsMarker("-rw-r-----+ 1 alice alice 17 Dec 25 00:00 settings.json\n"), "extended");
    assert.equal(parseLinuxLsMarker("-rw-r--r--@ 1 alice alice 17 Dec 25 00:00 settings.json\n"), "unknown");
    assert.equal(parseLinuxLsMarker("-rw-r--r--? 1 alice alice 17 Dec 25 00:00 settings.json\n"), "unknown");
    assert.equal(parseLinuxLsMarker("lrwxrwxrwx 1 alice alice 17 Dec 25 00:00 settings.json -> x\n"), "unknown");

    assert.deepEqual(parseLinuxPosixAcl("user::rw-\ngroup::r--\nother::---\n"), { canonical: "user::rw-\ngroup::r--\nother::---", extended: false });
    assert.deepEqual(parseLinuxPosixAcl("user::rw-\nuser:65534:r--\t#effective:r--\ngroup::---\nmask::r--\nother::---\n"), {
      canonical: "user::rw-\nuser:65534:r--\ngroup::---\nmask::r--\nother::---",
      extended: true,
    });
    assert.equal(parseLinuxPosixAcl(""), null);

    const darwinPlain = parseDarwinLsAcl("-rw-------  1 alice  staff  17 Dec 24 12:00 settings.json\n")!;
    assert.deepEqual(darwinPlain, {
      canonical: null,
      explicitRules: [],
      inheritedRules: [],
      hasAllowRule: false,
      extended: false,
    });
    const darwinDenyOnly = parseDarwinLsAcl(
      "-rw-r-----+ 1 alice  staff  17 Dec 24 12:00 settings.json\n 0: user:mallow inherited deny delete\n",
    )!;
    assert.deepEqual(darwinDenyOnly, {
      canonical: "user:mallow inherited deny delete",
      explicitRules: [],
      inheritedRules: ["user:mallow inherited deny delete"],
      hasAllowRule: false,
      extended: true,
    });
    const darwinMixed = parseDarwinLsAcl(
      "-rw-r-----+ 1 alice  staff  17 Dec 24 12:00 settings.json\n 0: user:bob allow read\n 1: group:everyone inherited deny delete\n",
    )!;
    assert.deepEqual(darwinMixed, {
      canonical: "user:bob allow read\ngroup:everyone inherited deny delete",
      explicitRules: ["user:bob allow read"],
      inheritedRules: ["group:everyone inherited deny delete"],
      hasAllowRule: true,
      extended: true,
    });
    assert.equal(parseDarwinLsAcl("-rw-r--r--? 1 alice  staff  17 Dec 24 12:00 settings.json\n"), null);
    assert.equal(parseDarwinLsAcl("lrwxr-xr-x  1 alice  staff  17 Dec 24 12:00 settings.json -> x\n"), null);
    assert.equal(parseDarwinLsAcl("-rw-r-----+ 1 alice  staff  17 Dec 24 12:00 settings.json\n"), null);
    assert.equal(parseDarwinLsAcl("-rw-r-----+ 1 alice  staff  17 Dec 24 12:00 settings.json\n 0: invalid entry\n"), null);

    // macOS ACL apply plan preserves matching inherited deny rules without chmod -N, inserts explicit rules via chmod +a#,
    // clears unwanted inherited rules when target is plain, and refuses when required inherited rules were stripped.
    const stagingInheritedDeny = parseDarwinLsAcl(
      "-rw-------+ 1 alice  staff  0 Dec 24 12:00 .tmp\n 0: group:everyone inherited deny delete\n",
    )!;
    assert.deepEqual(planDarwinAclApply(stagingInheritedDeny, stagingInheritedDeny.canonical), { action: "noop" });
    assert.deepEqual(planDarwinAclApply(stagingInheritedDeny, darwinMixed.canonical), {
      action: "insert-explicit",
      rules: ["user:bob allow read"],
    });
    assert.deepEqual(planDarwinAclApply(stagingInheritedDeny, null), { action: "reset-then-insert", rules: [] });
    assert.deepEqual(planDarwinAclApply(darwinPlain, darwinMixed.canonical), { action: "refuse" });

    // Windows SDDL parsing (full SID, well-known LA alias, trailing SACL stripped), DACL normalization and equality,
    // apply planning, principal comparison, protected owner-only verification, and non-shell backend commands.
    const win1 = parseWindowsSecuritySddl("O:S-1-5-21-100-200-300-1001G:S-1-5-21-100-200-300-513D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)")!;
    const win2 = parseWindowsSecuritySddl("O:S-1-5-21-100-200-300-1001G:S-1-5-21-100-200-300-513D:AI(A;ID;FA;;;SY)(A;ID;FR;;;BU)")!;
    const winNoAi = parseWindowsSecuritySddl("O:S-1-5-21-100-200-300-1001G:S-1-5-21-100-200-300-513D:(A;ID;FA;;;SY)(A;ID;FA;;;BA)")!;
    const winAdmin = parseWindowsSecuritySddl("O:LAG:S-1-5-21-100-200-300-513D:P(A;;FA;;;LA)S:AI(ML;;NW;;;ME)")!;
    assert.deepEqual(win1, { owner: "S-1-5-21-100-200-300-1001", dacl: "D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)" });
    assert.deepEqual(winAdmin, { owner: "LA", dacl: "D:P(A;;FA;;;LA)" });
    assert.equal(parseWindowsSecuritySddl("D:P(A;;FA;;;LA)"), null);
    assert.equal(parseWindowsSecuritySddl("O:LAG:SYD:P(A;;FA;;;LA"), null);

    assert.equal(sameWindowsDacl(win1.dacl, winNoAi.dacl), true);
    assert.equal(sameWindowsDacl("D:P(A;;FA;;;LA)", "D:PAI(A;;FA;;;LA)"), true);
    assert.equal(sameWindowsDacl("D:P(A;;FA;;;LA)", "D:AI(A;;FA;;;LA)"), false);
    assert.equal(sameWindowsDacl("D:NO_ACCESS_CONTROL", "D:"), false);
    assert.equal(parseWindowsDacl("D:X(A;;FA;;;LA)"), null);
    assert.deepEqual(windowsApplyDaclPlan(winNoAi.dacl), { sddl: "D:", mode: "unprotected", pureInherited: true });
    assert.deepEqual(windowsApplyDaclPlan("D:AI(A;;FR;;;BU)(A;ID;FA;;;SY)"), { sddl: "D:(A;;FR;;;BU)", mode: "unprotected", pureInherited: false });
    assert.deepEqual(windowsApplyDaclPlan("D:PAI(A;;FR;;;BU)(A;;FA;;;LA)"), { sddl: "D:P(A;;FR;;;BU)(A;;FA;;;LA)", mode: "protected", pureInherited: false });
    assert.equal(windowsPrivateLockDacl("S-1-5-21-1-1001"), "D:P(A;;FA;;;S-1-5-21-1-1001)");

    assert.equal(sameWindowsPrincipal("LA", "S-1-5-21-100-200-300-500"), true);
    assert.equal(sameWindowsPrincipal("S-1-5-21-100-200-300-500", "LA"), true);
    assert.equal(sameWindowsPrincipal("S-1-5-21-100-200-300-500", "S-1-5-21-999-200-300-500"), false);
    assert.equal(sameWindowsPrincipal("SY", "S-1-5-18"), true);
    assert.equal(sameWindowsPrincipal("BA", "S-1-5-32-544"), true);

    assert.equal(settingsAccessEqual({ acl: win1.dacl, winOwner: win1.owner }, { acl: win2.dacl, winOwner: win2.owner }), false);
    assert.equal(settingsAccessEqual({ acl: win1.dacl, winOwner: win1.owner }, { acl: winNoAi.dacl, winOwner: winNoAi.owner }), true);
    assert.equal(settingsAccessEqual({ acl: winAdmin.dacl, winOwner: "LA" }, { acl: winAdmin.dacl, winOwner: "S-1-5-21-100-200-300-500" }), true);
    assert.equal(settingsAccessEqual({ acl: win1.dacl, winOwner: win1.owner }, { acl: win1.dacl, winOwner: "S-1-5-21-100-200-300-1002" }), false);

    assert.equal(isWindowsOwnerOnlyProtectedSddl("D:P(A;;FA;;;S-1-5-21-100-200-300-1001)", "S-1-5-21-100-200-300-1001"), true);
    assert.equal(isWindowsOwnerOnlyProtectedSddl("O:LAG:SYD:P(A;;FA;;;LA)", "S-1-5-21-100-200-300-500"), true);
    assert.equal(isWindowsOwnerOnlyProtectedSddl("D:AI(A;ID;FA;;;S-1-5-21-100-200-300-1001)", "S-1-5-21-100-200-300-1001"), false);
    assert.equal(isWindowsOwnerOnlyProtectedSddl("D:P(A;;FA;;;LA)(A;;FR;;;BU)", "S-1-5-21-100-200-300-500"), false);
    assert.equal(isWindowsOwnerOnlyProtectedSddl("D:P(A;;FA;;;LA)EXTRA", "S-1-5-21-100-200-300-500"), false);

    const trickyPath = "C:\\Users\\A & B %TEMP% | ^test [café]\\settings.json";
    const psCmd = windowsSecurityBackendCommand(null);
    assert.match(psCmd.file, /powershell\.exe$/i);
    assert.equal("PSModulePath" in psCmd.env, false);
    assert.match(encodeWindowsSecurityRequest({ op: "read", targets: [trickyPath] }), /\\u00e9/);
    assert.equal(windowsPrivateLockArgs(trickyPath, "S-1-5-21-1-1001").includes("/L"), false);
    assert.equal(windowsResetAclArgs(trickyPath).includes("/L"), false);
    assert.ok(windowsResetAclArgs(trickyPath).includes("/reset"));
  }

  // Private pre-write staging verifies 0 bytes and 0o600 BEFORE any bytes are written, and refusal writes 0 bytes.
  {
    const { homes, files, engine, v } = makeHomes(t, true);
    const observations: Array<{ size: bigint; mode: number }> = [];
    const origEnsure = settingsAclOps.ensurePrivateStaging;
    t.mock.method(settingsAclOps, "ensurePrivateStaging", (...args: Parameters<typeof origEnsure>) => {
      const st = fs.lstatSync(args[1], { bigint: true });
      observations.push({ size: st.size, mode: Number(st.mode & 0o777n) });
      origEnsure(...args);
    });
    engine.on("Daily");
    t.mock.restoreAll();
    assert.ok(observations.length >= 4);
    for (const obs of observations) {
      assert.equal(obs.size, 0n, "staging file must hold 0 bytes before private access is verified");
      if (posix) assert.equal(obs.mode, 0o600, "staging file must be 0o600 before bytes are written");
    }

    // Refusal inside ensurePrivateStaging (e.g. non-removable macOS inherited allow ACE or failed Windows DACL lock)
    // writes zero settings bytes, removes the empty temp file, and leaves the target untouched.
    let wroteDuringRefusal = false;
    const origWrite = fs.writeFileSync;
    t.mock.method(settingsAclOps, "ensurePrivateStaging", (sourceFile: string) => {
      throw new Error(`Packdeck could not ensure private staging access for ${sourceFile}`);
    });
    t.mock.method(fs, "writeFileSync", (target: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
      const file = writtenPath(target, [homes.claude]);
      if (file && path.dirname(file) === path.resolve(homes.claude) && file.endsWith(".tmp")) {
        wroteDuringRefusal = true;
      }
      return (origWrite as (...args: unknown[]) => unknown)(target, data, options);
    });
    assert.throws(() => engine.off("Daily"), /private staging access/);
    t.mock.restoreAll();
    assert.equal(wroteDuringRefusal, false, "must never write settings bytes after private staging refusal");
    assert.equal(fs.readFileSync(files.claude, "utf8"), v.claudeOn);
    assert.deepEqual(strayTemps([homes.claude]), []);
  }

  // Linux ACL probe count bound on plain existing settings: <= 3 for direct write, <= 4 for durable Apply.
  if (process.platform === "linux") {
    const { files } = makeHomes(t, true);
    let probes = 0;
    const origRead = settingsAclOps.readAcl;
    t.mock.method(settingsAclOps, "readAcl", (target: string) => {
      probes++;
      return origRead(target);
    });
    atomicWriteSettings(files.claude, '{"theme":"dark","n":1}\n');
    assert.ok(probes <= 3, `direct plain settings write made ${probes} ACL probes (expected <= 3)`);
    probes = 0;
    withPluginWrites(
      path.join(path.dirname(path.dirname(files.claude)), ".packdeck"),
      () => {
        atomicWriteSettings(files.claude, '{"theme":"dark","n":2}\n');
      },
      [[files.claude, writeDigest(files.claude)]],
    );
    t.mock.restoreAll();
    assert.ok(probes <= 4, `durable plain settings write made ${probes} ACL probes (expected <= 4)`);
  }

  if (!posix) return;

  // Plain-file switches succeed without getfacl/setfacl via ls -ld fallback, and hung ACL helpers time out cleanly.
  if (process.platform === "linux") {
    const { root, homes, files, engine, v } = makeHomes(t, true);
    const fakeBin = path.join(root, "fake-bin");
    fs.mkdirSync(fakeBin);
    const hangShim = path.join(fakeBin, "getfacl");
    fs.writeFileSync(hangShim, "#!/bin/sh\nsleep 5\n", { mode: 0o755 });
    const oldPath = process.env.PATH;
    const oldTimeout = settingsAclOps.timeoutMs;
    try {
      process.env.PATH = `${fakeBin}:${oldPath ?? ""}`;
      settingsAclOps.timeoutMs = 150;
      assert.throws(() => engine.on("Daily"), /timed out/);
      assert.equal(fs.existsSync(path.join(homes.packdeck, ".write-lock")), false, "write-lock must be released after helper timeout");
      assert.equal(fs.readFileSync(files.claude, "utf8"), v.claudeInit);

      // Simulate an environment where getfacl returns ENOTSUP ("Operation not supported") so ls -ld confirms plain files.
      fs.writeFileSync(hangShim, "#!/bin/sh\necho 'getfacl: Operation not supported' >&2\nexit 1\n", { mode: 0o755 });
      settingsAclOps.timeoutMs = oldTimeout;
      engine.on("Daily");
      assert.equal(fs.readFileSync(files.claude, "utf8"), v.claudeOn);
      engine.restore();
      assert.equal(fs.readFileSync(files.claude, "utf8"), v.claudeInit);
    } finally {
      process.env.PATH = oldPath;
      settingsAclOps.timeoutMs = oldTimeout;
    }
  }

  const aclScratch = makeHomes(t, true);
  const secondaryGid = assignableSecondaryGid(aclScratch.root);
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

    // Durable plugins.apply rollback preserves secondary gid AND POSIX ACL.
    if (nonRootPosix) {
      const durable = makeHomes(t, true);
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
      assert.equal(fs.readFileSync(durable.files.claude, "utf8"), durable.v.claudeInit);
      assert.equal(readLinuxAclRaw(durable.files.claude), expectedDurableAcl);
      if (secondaryGid !== undefined) assert.equal(fs.lstatSync(durable.files.claude).gid, secondaryGid);
    }

    // Durable recovery refuses to widen permissions when live settings were tightened from 0o644 to 0o600 after publication.
    if (nonRootPosix) {
      const tightened = makeHomes(t, true);
      fs.chmodSync(tightened.files.claude, 0o644);
      const beforeDigest = writeDigest(tightened.files.claude);
      assert.throws(() => {
        withPluginWrites(
          tightened.homes.packdeck,
          () => {
            atomicWriteSettings(tightened.files.claude, tightened.v.claudeOn);
            // Tighten the published settings file after publication while bytes stay identical, then abort the set.
            fs.chmodSync(tightened.files.claude, 0o600);
            throw new Error("abort after post-publication tighten");
          },
          [[tightened.files.claude, beforeDigest]],
        );
      }, /changed permissions, owner, or access rules/);
      assert.equal(fs.lstatSync(tightened.files.claude).mode & 0o777, 0o600, "durable recovery widened tightened 0o600 file back to 0o644");
      assert.equal(fs.readFileSync(tightened.files.claude, "utf8"), tightened.v.claudeOn);
      assert.throws(() => recoverPluginWrites(tightened.homes.packdeck), /changed permissions, owner, or access rules/);
      assert.equal(fs.lstatSync(tightened.files.claude).mode & 0o777, 0o600);
    }

    // Restore rollback of a removed Packdeck-created file preserves secondary gid AND POSIX ACL.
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

    // Parent directory with a default ACL must not leak that ACL onto a plain 0o600 settings file;
    // when getfacl/setfacl cannot run, the inherited default ACL on the temp file refuses untouched instead of widening access.
    {
      const def = makeHomes(t, true);
      fs.chmodSync(def.files.claude, 0o600);
      const setDef = spawnSync("setfacl", ["-P", "-d", "-m", "u:nobody:r", "--", def.homes.claude], { encoding: "utf8" });
      assert.equal(setDef.status, 0, setDef.stderr);
      def.engine.on("Daily");
      assert.equal(settingsAclOps.readAcl(def.files.claude), null);
      assert.equal(fs.lstatSync(def.files.claude).mode & 0o777, 0o600);

      const noAclBin = path.join(def.root, "no-acl-bin");
      fs.mkdirSync(noAclBin);
      fs.writeFileSync(path.join(noAclBin, "getfacl"), "#!/bin/sh\necho 'getfacl: Operation not supported' >&2\nexit 1\n", { mode: 0o755 });
      const oldPath = process.env.PATH;
      try {
        process.env.PATH = `${noAclBin}:${oldPath ?? ""}`;
        assert.throws(() => def.engine.off("Daily"), /clear inherited access rules/);
        assert.equal(fs.readFileSync(def.files.claude, "utf8"), def.v.claudeOn);
      } finally {
        process.env.PATH = oldPath;
      }
      assert.equal(settingsAclOps.readAcl(def.files.claude), null);
      assert.equal(fs.lstatSync(def.files.claude).mode & 0o777, 0o600);
    }

    // Unpreservable ACL refuses untouched.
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

  // Foreign uid: allowed chown runs before chmod/ACL; on EPERM, refused untouched.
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
    }
  }

  // Foreign gid with EPERM is ALWAYS refused untouched across all modes (including 0o600 and 0o644; no silent gid downgrade).
  for (const mode of [0o600, 0o640, 0o644, 0o660, 0o604] as const) {
    const { homes, files, engine } = makeHomes(t, true);
    const before = fs.readFileSync(files.claude, "utf8");
    fs.chmodSync(files.claude, mode);
    const origLstat = fs.lstatSync;
    const origChown = fs.chownSync;
    const fakeGid = (process.getgid?.() ?? 1000) + 23456;

    t.mock.method(fs, "lstatSync", ((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stat = origLstat(target, options as never);
      if (stat && path.resolve(String(target)) === path.resolve(files.claude)) {
        const useBig = Boolean(options && typeof options === "object" && (options as { bigint?: boolean }).bigint);
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
          gid: useBig ? BigInt(fakeGid) : fakeGid,
        });
      }
      return stat;
    }) as typeof fs.lstatSync);
    t.mock.method(fs, "chownSync", (target: fs.PathLike, uid: number, gid: number) => {
      if (path.dirname(String(target)) === path.resolve(homes.claude) && path.basename(String(target)).startsWith(".settings.json.")) {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      }
      return origChown(target, uid, gid);
    });

    assert.throws(() => engine.on("Daily"), /belongs to another group/, `mode 0o${mode.toString(8)}`);
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(files.claude, "utf8"), before);
    assert.deepEqual(strayTemps([homes.claude]), []);
  }
});

test(
  "bounded check: registered-harness switch and restore preserve mode, secondary gid, and Linux POSIX ACLs",
  linuxX64WorkerOnly,
  async (t) => {
    const made = harnessScratch(t);
    const secondaryGid = assignableSecondaryGid(made.dir);
    const aclOk = linuxPosixAclAvailable(made.dir);
    fs.chmodSync(made.file, 0o600);
    if (secondaryGid !== undefined) fs.chownSync(made.file, -1, secondaryGid);
    const expectedHarnessAcl = aclOk ? setNamedUserAcl(made.file) : null;
    made.approve();
    await made.flip("alpha");
    if (aclOk) assert.equal(readLinuxAclRaw(made.file), expectedHarnessAcl);
    else assert.equal(fs.lstatSync(made.file).mode & 0o777, 0o600);
    if (secondaryGid !== undefined) assert.equal(fs.lstatSync(made.file).gid, secondaryGid);
    assert.deepEqual(made.engine.restore(), []);
    if (aclOk) assert.equal(readLinuxAclRaw(made.file), expectedHarnessAcl);
    else assert.equal(fs.lstatSync(made.file).mode & 0o777, 0o600);
    if (secondaryGid !== undefined) assert.equal(fs.lstatSync(made.file).gid, secondaryGid);
  },
);

test("bounded check: late chmod during final ACL probe, mid-journaling mutations, generic atomicWrite isolation, and owned temp/backup cleanup", async (t) => {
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
      const file = writtenPath(target, [homes.claude]);
      if (!mutated && file && path.dirname(file) === path.resolve(homes.claude) && path.basename(file).startsWith(".settings.json.")) {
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

  // Late chmod arriving DURING the final external ACL probe is caught by the cheap final stat check before rename(2).
  if (nonRootPosix) {
    const { homes, files, engine, v } = makeHomes(t, true);
    fs.chmodSync(files.claude, 0o644);
    const origRead = settingsAclOps.readAcl;
    let claudeProbes = 0;
    let tightenedDuringFinalProbe = false;
    t.mock.method(settingsAclOps, "readAcl", (target: string) => {
      const result = origRead(target);
      if (path.resolve(target) === path.resolve(files.claude)) {
        claudeProbes++;
        if (claudeProbes === 2) {
          tightenedDuringFinalProbe = true;
          fs.chmodSync(files.claude, 0o600);
        }
      }
      return result;
    });
    assert.throws(() => engine.on("Daily"), /changed permissions, owner, or access rules/);
    t.mock.restoreAll();
    assert.equal(tightenedDuringFinalProbe, true);
    assert.equal(fs.lstatSync(files.claude).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(files.claude, "utf8"), v.claudeInit);
    assert.deepEqual(strayTemps([homes.claude]), []);
  }

  // Mid-journaling mutation during durable plugins.apply (after replacePluginPath writes .plugin-write.json, before rename).
  if (nonRootPosix) {
    const { homes, files, engine, v } = makeHomes(t, true);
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
    assert.equal(fs.readFileSync(files.claude, "utf8"), v.claudeInit);
    assert.deepEqual(strayTemps([homes.claude]), []);
  }

  // No settings change can be published if Packdeck cannot finish the private recovery copy; match it by identity so journal writes are unaffected.
  {
    const { homes, files, v } = makeHomes(t, true);
    const beforeDigest = writeDigest(files.claude);
    const origWriteSync = fs.writeSync;
    let failedBackup = false;
    t.mock.method(fs, "writeSync", ((...args: [number, ...unknown[]]) => {
      const file = writtenPath(args[0], [homes.claude]);
      if (!failedBackup && file && path.basename(file).startsWith(".plugin-backup-")) {
        failedBackup = true;
        throw Object.assign(new Error("ENOSPC backup write"), { code: "ENOSPC" });
      }
      return (origWriteSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof fs.writeSync);
    assert.throws(() => {
      withPluginWrites(
        homes.packdeck,
        () => {
          atomicWriteSettings(files.claude, v.claudeOn);
        },
        [[files.claude, beforeDigest]],
      );
    }, /ENOSPC backup write/);
    t.mock.restoreAll();
    assert.equal(failedBackup, true);
    assert.equal(fs.readFileSync(files.claude, "utf8"), v.claudeInit);
    assert.deepEqual(strayTemps([homes.claude]), []);
  }

  // Generic atomicWrite keeps main's behavior: confirm runs once, and read-only / hard-linked exports still replace cleanly.
  {
    const dir = plainFolder("packdeck-generic-atomic-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const exported = path.join(dir, "export.json");
    fs.writeFileSync(exported, '{"old":true}\n');
    const alias = path.join(dir, "export-hardlink.json");
    fs.linkSync(exported, alias);
    if (nonRootPosix) fs.chmodSync(exported, 0o444);
    let confirmCalls = 0;
    atomicWrite(exported, '{"new":true}\n', () => { confirmCalls++; });
    assert.equal(confirmCalls, 1, "generic atomicWrite must call confirm once");
    assert.equal(fs.readFileSync(exported, "utf8"), '{"new":true}\n');
    assert.equal(fs.readFileSync(alias, "utf8"), '{"old":true}\n');
  }

  // Temp cleanup on EEXIST at exclusive open never deletes an unowned file for either atomicWrite or atomicWriteSettings.
  for (const [label, writer] of [
    ["atomicWrite", (file: string, text: string) => atomicWrite(file, text)],
    ["atomicWriteSettings", (file: string, text: string) => atomicWriteSettings(file, text)],
  ] as const) {
    const dir = plainFolder("packdeck-temp-own-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const target = path.join(dir, "settings.json");
    fs.writeFileSync(target, '{"theme":"dark"}\n');
    const origOpen = fs.openSync;
    let unownedPath = "";
    t.mock.method(fs, "openSync", ((file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (typeof file === "string" && path.dirname(file) === dir && file.endsWith(".tmp")) {
        unownedPath = file;
        const ownedFd = origOpen(file, "wx");
        try { fs.writeSync(ownedFd, "someone-else"); } finally { fs.closeSync(ownedFd); }
        throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
      }
      return origOpen(file, flags, mode);
    }) as typeof fs.openSync);
    assert.throws(() => writer(target, '{"theme":"light"}\n'), /EEXIST/, label);
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(unownedPath, "utf8"), "someone-else", `${label} deleted unowned EEXIST path`);
    fs.rmSync(unownedPath, { force: true });
  }

  // Moved parent directory never deletes a decoy file in the replacement directory.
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

  // Symlinked parent directory cleans up staged temps on failed writes and still refuses if the symlink is retargeted.
  for (const [label, writer] of [
    ["atomicWrite", (file: string, text: string, confirm: () => void) => atomicWrite(file, text, confirm)],
    ["atomicWriteSettings", (file: string, text: string, confirm: () => void) => atomicWriteSettings(file, text, { confirm })],
  ] as const) {
    const root = plainFolder("packdeck-sym-parent-");
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const realDir = path.join(root, "real");
    const otherDir = path.join(root, "other");
    const linkDir = path.join(root, "link");
    fs.mkdirSync(realDir);
    fs.mkdirSync(otherDir);
    fs.symlinkSync(realDir, linkDir, process.platform === "win32" ? "junction" : "dir");
    const target = path.join(linkDir, "settings.json");
    fs.writeFileSync(target, '{"theme":"dark"}\n');

    assert.throws(
      () => writer(target, '{"theme":"light"}\n', () => { throw new Error("abort in symlinked parent"); }),
      (error: unknown) => {
        assert.match(String(error), /abort in symlinked parent/);
        assert.doesNotMatch(String(error), /parent folder changed|was left beside/);
        return true;
      },
      label,
    );
    assert.deepEqual(strayTemps([realDir]), [], `${label} left temp file in symlinked parent`);

    let decoyPath = "";
    assert.throws(
      () =>
        writer(target, '{"theme":"light"}\n', () => {
          const tempName = fs.readdirSync(realDir).find((name) => name.endsWith(".tmp"))!;
          fs.unlinkSync(linkDir);
          fs.symlinkSync(otherDir, linkDir, process.platform === "win32" ? "junction" : "dir");
          decoyPath = path.join(otherDir, tempName);
          fs.writeFileSync(decoyPath, "decoy");
          throw new Error("abort after symlink retarget");
        }),
      /parent folder changed/,
      label,
    );
    assert.equal(fs.readFileSync(decoyPath, "utf8"), "decoy", `${label} deleted decoy after symlink retarget`);
  }
});

test(
  "bounded check: registered-harness restore retains a chmod that lands between readSettings and atomicWriteSettings",
  linuxX64NonRootOnly,
  async (t) => {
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
  },
);

test("real two-process concurrent reads during switches observe independently specified exact complete byte versions and real publications", async (t) => {
  const { root, files, engine, v } = makeHomes(t, true);
  const validClaude = [v.claudeInit, v.claudeOn, v.claudeTddOff, v.claudeOff];
  const validCodex = [v.codexInit, v.codexOn, v.codexTddOff, v.codexOff];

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
      JSON.stringify(validClaude),
      JSON.stringify(validCodex),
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
