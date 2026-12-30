import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes } from "../src/paths.ts";
import { recoverPluginWrites, withPluginWrites, writeDigest } from "../src/plugin-writes.ts";
import {
  applyWindowsAcl,
  captureSettingsAccess,
  encodeWindowsSecurityRequest,
  ensureWindowsPrivateStaging,
  isWindowsOwnerOnlyProtectedSddl,
  parseWindowsDacl,
  resetWindowsNewFileAcl,
  sameWindowsDacl,
  settingsAclOps,
  settingsAccessEqual,
  windowsApplyDaclPlan,
  windowsPrivateLockArgs,
  windowsPrivateLockDacl,
  windowsResetAclArgs,
  windowsSecurityBackendCommand,
  windowsSecurityClmReadCommand,
} from "../src/settings-access.ts";
import { atomicWriteSettings, withWriteLock } from "../src/transaction.ts";
import type { Homes } from "../src/types.ts";
import { candidateNode } from "../src/windows-job.ts";
import { plainFolder, scratchFolder } from "./scratch-folder.ts";

// Intent: On Windows, a standard user can turn a profile on and off when Claude Code and Codex settings
// files already exist, in the installed app and the Microsoft Store app, and each file keeps its access rules.
//
// The plan must preserve every explicit and inherited entry and the protection state, ignoring AI/AR metadata.
// Null DACLs grant access now, but only the unprotected form can inherit later. An empty DACL denies access.

const matt = fileURLToPath(new URL("./fixtures/matt", import.meta.url));
const USER_SID = "S-1-5-21-1639116603-2414839417-4048854061-1001";
const OTHER_SID = "S-1-5-21-1639116603-2414839417-4048854061-1002";
const ADMIN_SID = "S-1-5-21-1639116603-2414839417-4048854061-500";

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

// Independent simulated Windows NTFS DACL application (does not reuse parseWindowsDacl or windowsApplyDaclPlan):
// protected writes replace the DACL with SE_DACL_PROTECTED (+ AI); unprotected writes merge explicit ACEs with the
// parent directory's inheritable ACEs and mark the header AI.
function simulateNtfsApply(plan: { sddl: string; mode: "protected" | "unprotected" }, parentInheritedAces: string[]): string {
  const aceBody = plan.sddl.replace(/^D:P?/, "");
  if (plan.mode === "protected") {
    assert.ok(plan.sddl.startsWith("D:P"));
    return `D:PAI${aceBody}`;
  }
  assert.ok(plan.sddl.startsWith("D:") && !plan.sddl.startsWith("D:P"));
  return `D:AI${aceBody}${parentInheritedAces.join("")}`;
}

test("property test (seed 20261226): Windows DACL plans preserve protection and entries under simulated inheritance and reject changed rules", () => {
  const rng = mulberry32(20261226);
  const cases = Number(process.env.PACKDECK_WIN_DACL_CASES || "500");
  const unprotectedFlags = ["", "AI", "AR", "AIAR"] as const;
  const protectedFlags = ["P", "PAI", "PAR", "PAIAR"] as const;
  const principals = ["SY", "BA", "BU", "AU", "WD", "LA", USER_SID, OTHER_SID] as const;
  const rights = ["FA", "FR", "FW", "FX", "0x1301bf", "0x1200a9", "SDGXGWGR"] as const;
  const explicitFlagSets = ["", "OI", "CI", "NP", "OICI"] as const;
  const inheritedFlagSets = ["ID", "OIID", "CIID", "OICIID", "0x10", "0x13"] as const;

  const makeAce = (inherited: boolean): { text: string; plainAllowOwner: boolean } => {
    const conditional = rng() < 0.15;
    const type = conditional ? (rng() < 0.5 ? "XA" : "XD") : (rng() < 0.8 ? "A" : "D");
    const flags = inherited ? pick(rng, inheritedFlagSets) : pick(rng, explicitFlagSets);
    const mask = pick(rng, rights);
    const sid = pick(rng, principals);
    const text = conditional
      ? `(${type};${flags};${mask};;;${sid};(Member_of {SID(BA)}))`
      : `(${type};${flags};${mask};;;${sid})`;
    return { text, plainAllowOwner: !conditional && type === "A" && sid === USER_SID };
  };

  for (let i = 0; i < cases; i++) {
    const kind = i % 20 === 0 ? "null" : rng() < 0.45 ? "protected" : "unprotected";
    if (kind === "null") {
      const protectedList = i % 40 !== 0;
      const flags = protectedList ? pick(rng, protectedFlags) : pick(rng, unprotectedFlags);
      const original = `D:${flags}NO_ACCESS_CONTROL`;
      const expected = protectedList ? "D:PNO_ACCESS_CONTROL" : "D:NO_ACCESS_CONTROL";
      const flipped = protectedList ? "D:NO_ACCESS_CONTROL" : "D:PNO_ACCESS_CONTROL";
      assert.equal(sameWindowsDacl(original, flipped), false, `case ${i}: flipped protection on null DACL`);
      assert.equal(settingsAccessEqual({ acl: original, winOwner: USER_SID }, { acl: flipped, winOwner: USER_SID }), false);
      assert.equal(parseWindowsDacl(original)?.isProtected, protectedList);
      assert.deepEqual(windowsApplyDaclPlan(original), {
        sddl: expected, mode: protectedList ? "protected" : "unprotected", pureInherited: false,
      });
      assert.equal(sameWindowsDacl(original, expected), true);
      assert.equal(sameWindowsDacl(original, "D:"), false);
      assert.equal(sameWindowsDacl(original, "D:P"), false);
      assert.equal(isWindowsOwnerOnlyProtectedSddl(original, USER_SID), false);
      continue;
    }

    const explicitCount = Math.floor(rng() * 5);
    const inheritedCount = kind === "unprotected" ? Math.floor(rng() * 4) : 0;
    const explicit = Array.from({ length: explicitCount }, () => makeAce(false));
    const inherited = Array.from({ length: inheritedCount }, () => makeAce(true));
    const headerFlags = kind === "protected" ? pick(rng, protectedFlags) : pick(rng, unprotectedFlags);
    const allAces = [...explicit.map((a) => a.text), ...inherited.map((a) => a.text)];
    const original = `D:${headerFlags}${allAces.join("")}`;

    const plan = windowsApplyDaclPlan(original);
    assert.ok(plan, `case ${i}: failed to plan valid DACL ${original}`);
    assert.equal(plan.mode, kind);
    assert.equal(plan.pureInherited, kind === "unprotected" && explicit.length === 0);

    const applied = simulateNtfsApply(plan, inherited.map((a) => a.text));
    assert.equal(sameWindowsDacl(applied, original), true, `case ${i}: ${applied} vs ${original}`);
    assert.equal(
      settingsAccessEqual({ acl: original, winOwner: USER_SID }, { acl: applied, winOwner: USER_SID }),
      true,
      `case ${i}: settingsAccessEqual mismatch`,
    );

    // Flipping protection P must ALWAYS fail verification.
    const flippedProtection = kind === "protected" ? `D:AI${allAces.join("")}` : `D:PAI${allAces.join("")}`;
    assert.equal(sameWindowsDacl(flippedProtection, original), false, `case ${i}: flipped P was accepted`);

    // Adding an extra ACE (such as SYSTEM or Everyone leaking in) must ALWAYS fail verification.
    const leaked = `${applied}(A;;FR;;;WD)`;
    assert.equal(sameWindowsDacl(leaked, original), false, `case ${i}: extra ACE was accepted`);

    // Dropping an ACE when non-empty must ALWAYS fail verification.
    if (allAces.length > 0) {
      const dropped = `D:${kind === "protected" ? "PAI" : "AI"}${allAces.slice(1).join("")}`;
      assert.equal(sameWindowsDacl(dropped, original), false, `case ${i}: dropped ACE was accepted`);
    }

    // Drifted parent inheritance on an unprotected DACL must ALWAYS fail read-back verification.
    if (kind === "unprotected") {
      const drifted = simulateNtfsApply(plan, [...inherited.map((a) => a.text), "(A;ID;FR;;;BU)"]);
      assert.equal(sameWindowsDacl(drifted, original), false, `case ${i}: drifted parent inheritance was accepted`);
    }

    // Owner-only protected staging check must hold iff protected, non-empty, and every ACE is plain allow for USER_SID.
    const expectedOwnerOnly = kind === "protected" && explicit.length > 0 && explicit.every((a) => a.plainAllowOwner);
    assert.equal(isWindowsOwnerOnlyProtectedSddl(original, USER_SID), expectedOwnerOnly, `case ${i}: owner-only mismatch for ${original}`);
  }

  // Malformed or unknown DACL flags must fail closed.
  for (const bad of [
    "",
    "O:SYD:P(A;;FA;;;SY)",
    "D:X(A;;FA;;;SY)",
    "D:PXYZ(A;;FA;;;SY)",
    "D:P(A;;FA;;;SY",
    "D:P(A;;FA;;;SY)trailing",
    "D:P(A;BAD;FA;;;SY)",
    "D:P(A;;FA;;;)",
    "D:NO_ACCESS_CONTROL(A;;FA;;;SY)",
  ]) {
    assert.equal(parseWindowsDacl(bad), null, `expected parseWindowsDacl to reject ${bad}`);
    assert.equal(windowsApplyDaclPlan(bad), null, `expected windowsApplyDaclPlan to reject ${bad}`);
    assert.equal(sameWindowsDacl(bad, bad), false, `expected sameWindowsDacl to fail closed on ${bad}`);
  }
  assert.equal(isWindowsOwnerOnlyProtectedSddl("D:PAI(A;;FA;;;LA)", ADMIN_SID), true);
  assert.equal(isWindowsOwnerOnlyProtectedSddl("D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;S-1-5-21-1-1001)", "S-1-5-21-1-1001"), false);
  assert.throws(() => windowsPrivateLockDacl("not-a-sid"), /validate the current Windows user SID/);
});

test("bounded check: Windows security helper bridge handles both backends, CLM restrictions, owner and inheritance changes, helper errors and timeouts", async (t) => {
  const dir = plainFolder("packdeck-win-bridge-");
  t.after(() => {
    settingsAclOps.closeWindowsHelper();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Command builders keep paths off argv, strip NODE_*/OPENSSL_* for ffi, strip PSModulePath for powershell, and omit /L.
  const prevNodeOpts = process.env.NODE_OPTIONS;
  const prevPsMod = process.env.PSModulePath;
  try {
    process.env.NODE_OPTIONS = "--inspect";
    process.env.PSModulePath = "C:\\Program Files\\PowerShell\\7\\Modules";
    const ffiCmd = windowsSecurityBackendCommand("C:\\Packdeck\\resources\\node\\node.exe");
    assert.equal(ffiCmd.kind, "ffi");
    assert.ok(ffiCmd.args.includes("--experimental-ffi"));
    assert.equal("NODE_OPTIONS" in ffiCmd.env, false);
    const psCmd = windowsSecurityBackendCommand(null);
    assert.equal(psCmd.kind, "powershell");
    assert.equal("PSModulePath" in psCmd.env, false);
    assert.ok(psCmd.args.includes("-InputFormat") && psCmd.args.includes("None"), "persistent PowerShell helper must pass -InputFormat None to avoid EOF stdin hang");
    assert.match(psCmd.args.join(" "), /\[Console\]::In\.ReadLine\(\)/);
    assert.match(psCmd.args.join(" "), /AccessControlSections\]::Access/);
    assert.doesNotMatch(psCmd.args.join(" "), /Set-Acl/);
    assert.doesNotMatch(psCmd.args.join(" "), /\$input\s*\|/);
    const clmReadCmd = windowsSecurityClmReadCommand(["C:\\Users\\t\\.claude\\settings.json"]);
    assert.equal(clmReadCmd.env.PACKDECK_SECURITY_PATHS, "C:\\Users\\t\\.claude\\settings.json");
    assert.equal(clmReadCmd.args.some((arg) => arg.includes("settings.json")), false);
    assert.equal(windowsPrivateLockArgs("C:\\Users\\t\\.claude\\a.tmp", USER_SID).includes("/L"), false);
    assert.equal(windowsResetAclArgs("C:\\Users\\t\\.claude\\a.tmp").includes("/L"), false);
    assert.equal(encodeWindowsSecurityRequest({ op: "read", targets: ["C:\\café\\settings.json"] }), '{"op":"read","targets":["C:\\\\caf\\u00e9\\\\settings.json"]}');
  } finally {
    if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = prevNodeOpts;
    if (prevPsMod === undefined) delete process.env.PSModulePath; else process.env.PSModulePath = prevPsMod;
  }

  const stateFile = path.join(dir, "acl-state.json");
  const target = path.join(dir, ".settings.json.tmp");
  const targetWithUnicode = path.join(dir, "café-settings.json");
  fs.writeFileSync(target, "{}");
  fs.writeFileSync(targetWithUnicode, "{}");

  const parentInherited = `(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${USER_SID})`;
  const writeState = (map: Record<string, { owner: string; dacl: string }>, mode = "normal", pidFile = "") => {
    fs.writeFileSync(stateFile, JSON.stringify({ map, mode, pidFile, parentInherited }));
  };

  // Stand-in helper speaking the exact JSON-line protocol over stdin/stdout inside the real Worker bridge.
  const helperScript = path.join(dir, "win-helper.cjs");
  fs.writeFileSync(helperScript, `
    const fs = require("node:fs");
    const readline = require("node:readline");
    const [statePath, kind] = process.argv.slice(2);
    const readState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
    const saveState = (st) => fs.writeFileSync(statePath, JSON.stringify(st));
    const st0 = readState();
    if (st0.pidFile) fs.writeFileSync(st0.pidFile, String(process.pid));
    if (st0.mode === "ffi-crash" && kind === "ffi") process.exit(42);
    if (st0.mode === "clm" && kind === "powershell") {
      // Keep the stdout pipe alive past the helper's exit. EOF on the second process's stdin releases the reply.
      require("node:child_process").spawn(process.execPath, ["-e", 'process.stdin.resume().on("end", () => console.log("CLM"))'], {
        stdio: ["pipe", "inherit", "inherit"], windowsHide: true,
      });
      process.exit(0);
    }
    if (kind === "powershell" && st0.mode !== "no-start") console.log("READY");
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const req = JSON.parse(line);
      const st = readState();
      if (st.mode === "hang") {
        fs.appendFileSync(statePath + ".requests", req.op + "\\n");
        return;
      }
      if (st.mode === "bad-protocol") { process.stdout.write("GARBAGE\\n"); return; }
      if (req.op === "read") {
        if (st.mode === "record") saveState({ ...st, argv: [...process.execArgv, ...process.argv.slice(1)], line });
        const out = req.targets.map((t) => {
          let entry = st.map[t];
          if (!entry && st.inodes) {
            const info = fs.lstatSync(t, { bigint: true });
            entry = st.inodes[info.dev + ":" + info.ino];
          }
          if (!entry) throw new Error("missing " + t);
          return "O:" + entry.owner + "G:S-1-5-21-1-513" + entry.dacl;
        });
        process.stdout.write("OK " + req.id + " " + out.join("\\t") + "\\n");
        return;
      }
      if (req.op === "set") {
        if (kind === "ffi") {
          const expectedLinks = req.links === undefined ? 1 : Number(req.links);
          if (expectedLinks !== 1 && expectedLinks !== 2) {
            process.stdout.write("ERR " + req.id + " invalid expected link count\\n");
            return;
          }
          const nlink = fs.lstatSync(req.target).nlink;
          if (nlink !== expectedLinks) {
            process.stdout.write("ERR " + req.id + " " + (nlink > expectedLinks ? "target has multiple hard links" : "target link count does not match expected staging links") + "\\n");
            return;
          }
        }
        const copy = require("node:path").basename(req.target).startsWith(".plugin-backup-") ? "backup" : "replacement";
        if (st.mode === "backup" || st.mode === "replacement" || st.mode === "detach-acl") {
          const owner = Object.values(st.map)[0].owner;
          const info = fs.lstatSync(req.target, { bigint: true });
          const inodeKey = info.dev + ":" + info.ino;
          st.inodes ??= {};
          const shared = st.map[req.target] ?? st.inodes[inodeKey] ?? { owner };
          st.map[req.target] = shared;
          st.inodes[inodeKey] = shared;
          if (req.mode === "unprotected") (st.observed ??= []).push([copy, fs.statSync(req.target).size]);
        }
        const entry = st.map[req.target];
        if (!entry) { process.stdout.write("ERR " + req.id + " missing target\\n"); return; }
        if (st.mode === "leak-sy-ba") {
          entry.dacl = "D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;" + entry.owner + ")";
        } else if (st.mode === "stay-protected") {
          entry.dacl = "D:PAI(A;;FA;;;" + entry.owner + ")";
        } else if (st.mode === "drift-parent" || (st.mode === copy && req.mode === "unprotected")) {
          entry.dacl = "D:AI(A;ID;FA;;;SY)(A;ID;FR;;;WD)";
        } else if (req.sddl.endsWith("NO_ACCESS_CONTROL")) {
          const protect = req.mode === "protected";
          entry.dacl = protect !== (st.mode === "flip-null") ? "D:PNO_ACCESS_CONTROL" : "D:NO_ACCESS_CONTROL";
        } else if (req.mode === "protected") {
          entry.dacl = "D:PAI" + req.sddl.replace(/^D:P?/, "");
        } else {
          entry.dacl = "D:AI" + req.sddl.replace(/^D:/, "") + st.parentInherited;
        }
        saveState(st);
        process.stdout.write("OK " + req.id + " O:" + entry.owner + "G:S-1-5-21-1-513" + entry.dacl + "\\n");
      }
    });
  `);

  const origHelper = settingsAclOps.windowsHelper;
  const origClmRead = settingsAclOps.windowsClmRead;
  const origTimeout = settingsAclOps.timeoutMs;
  const origStartup = settingsAclOps.startupTimeoutMs;
  const origSid = settingsAclOps.currentWindowsSid;
  const origPath = process.env.PATH;
  t.after(() => {
    settingsAclOps.windowsHelper = origHelper;
    settingsAclOps.windowsClmRead = origClmRead;
    settingsAclOps.timeoutMs = origTimeout;
    settingsAclOps.startupTimeoutMs = origStartup;
    settingsAclOps.currentWindowsSid = origSid;
    process.env.PATH = origPath;
    settingsAclOps.closeWindowsHelper();
  });

  const startupLimit = 60_000;
  settingsAclOps.timeoutMs = startupLimit;
  settingsAclOps.currentWindowsSid = () => USER_SID;
  let availableNode: string | null = process.execPath;
  settingsAclOps.windowsHelper = () => {
    const { kind } = origHelper(availableNode);
    return { kind, file: process.execPath, args: [helperScript, stateFile, kind], env: { SystemRoot: process.env.SystemRoot } };
  };

  const trickyPath = "C:\\Users\\A & B %TEMP% ^test [café]\\settings.json";
  for (const kind of ["powershell", "ffi"]) {
    availableNode = kind === "ffi" ? process.execPath : null;
    writeState({ [trickyPath]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "record");
    settingsAclOps.readWindowsSecurity([trickyPath]);
    const recorded = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.deepEqual(recorded.argv, [helperScript, stateFile, kind]);
    assert.deepEqual(JSON.parse(recorded.line).targets, [trickyPath]);
    assert.match(recorded.line, /^[\x20-\x7e]+$/);
  }

  // The stand-in adds AI even for a file under a parent without that mark, as NTFS can do on restore.
  const shapes = [
    { name: "non-AI inherited (.claude)", dacl: `D:${parentInherited}` },
    { name: "AI inherited (autofolder)", dacl: `D:AI${parentInherited}` },
    { name: "protected owner-only", dacl: `D:PAI(A;;FA;;;${USER_SID})` },
    { name: "protected custom readers", dacl: `D:PAI(A;;FR;;;BU)(A;;FA;;;${USER_SID})` },
    { name: "mixed explicit + inherited", dacl: `D:AI(A;;FR;;;BU)${parentInherited}` },
    { name: "explicit deny + inherited", dacl: `D:AI(D;;0x6;;;BU)${parentInherited}` },
    { name: "unprotected null DACL", dacl: "D:NO_ACCESS_CONTROL" },
    { name: "protected null DACL", dacl: "D:PNO_ACCESS_CONTROL" },
  ];
  for (const shape of shapes) {
    writeState({
      [target]: { owner: USER_SID, dacl: `D:${parentInherited}` },
      [targetWithUnicode]: { owner: USER_SID, dacl: shape.dacl },
    });
    ensureWindowsPrivateStaging(targetWithUnicode, target);
    const locked = settingsAclOps.readWindowsSecurity([target])[0];
    assert.equal(isWindowsOwnerOnlyProtectedSddl(locked.dacl, USER_SID), true, `${shape.name}: must lock owner-only`);
    applyWindowsAcl(targetWithUnicode, target, { acl: shape.dacl, winOwner: USER_SID });
    const restored = settingsAclOps.readWindowsSecurity([target])[0];
    assert.equal(sameWindowsDacl(restored.dacl, shape.dacl), true, `${shape.name}: ${restored.dacl} vs ${shape.dacl}`);
    if (shape.dacl.endsWith("NO_ACCESS_CONTROL")) {
      writeState({ [target]: locked }, "flip-null");
      assert.throws(() => applyWindowsAcl(targetWithUnicode, target, { acl: shape.dacl, winOwner: USER_SID }), /could not verify preserved/);
    }
  }

  writeState({ [target]: { owner: USER_SID, dacl: `D:PAI(A;;FA;;;${USER_SID})` } });
  resetWindowsNewFileAcl(targetWithUnicode, target);
  assert.equal(parseWindowsDacl(settingsAclOps.readWindowsSecurity([target])[0].dacl)?.isProtected, false);
  writeState({ [target]: { owner: USER_SID, dacl: `D:PAI(A;;FA;;;${USER_SID})` } }, "stay-protected");
  assert.throws(() => resetWindowsNewFileAcl(targetWithUnicode, target), /default inherited access rules/);

  // The bundled FFI helper enforces the exact link count: one by default, two for a staged witness, never an extra link.
  const ffiWitness = path.join(dir, "ffi-witness");
  const ffiExtra = path.join(dir, "ffi-extra");
  writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } });
  assert.throws(() => ensureWindowsPrivateStaging(targetWithUnicode, target, 2n), /link count does not match/);
  fs.linkSync(target, ffiWitness);
  try {
    assert.throws(() => ensureWindowsPrivateStaging(targetWithUnicode, target), /multiple hard links/);
    assert.throws(() => applyWindowsAcl(targetWithUnicode, target, { acl: `D:PAI(A;;FA;;;${USER_SID})`, winOwner: USER_SID }), /multiple hard links/);
    assert.throws(() => resetWindowsNewFileAcl(targetWithUnicode, target), /multiple hard links/);
    ensureWindowsPrivateStaging(targetWithUnicode, target, 2n);
    applyWindowsAcl(targetWithUnicode, target, { acl: `D:${parentInherited}`, winOwner: USER_SID }, 2n);
    resetWindowsNewFileAcl(targetWithUnicode, target, 2n);
    fs.linkSync(target, ffiExtra);
    try {
      assert.throws(() => ensureWindowsPrivateStaging(targetWithUnicode, target, 2n), /multiple hard links/);
      assert.throws(() => applyWindowsAcl(targetWithUnicode, target, { acl: `D:PAI(A;;FA;;;${USER_SID})`, winOwner: USER_SID }, 2n), /multiple hard links/);
      assert.throws(() => resetWindowsNewFileAcl(targetWithUnicode, target, 2n), /multiple hard links/);
    } finally {
      fs.unlinkSync(ffiExtra);
    }
  } finally {
    fs.unlinkSync(ffiWitness);
  }

  writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "leak-sy-ba");
  assert.throws(() => ensureWindowsPrivateStaging(targetWithUnicode, target), /verify private staging access/);
  writeState({ [target]: { owner: USER_SID, dacl: `D:PAI(A;;FA;;;${USER_SID})` } });
  assert.throws(() => applyWindowsAcl(targetWithUnicode, target, { acl: `D:${parentInherited}`, winOwner: OTHER_SID }), /belongs to another owner/);
  writeState({ [target]: { owner: USER_SID, dacl: `D:PAI(A;;FA;;;${USER_SID})` } }, "drift-parent");
  assert.throws(() => applyWindowsAcl(targetWithUnicode, target, { acl: `D:${parentInherited}`, winOwner: USER_SID }), /inherited access rules.*reset inheritance/i);
  assert.throws(() => applyWindowsAcl(targetWithUnicode, target, { acl: `D:(A;;FR;;;BU)${parentInherited}`, winOwner: USER_SID }), /could not verify preserved/);

  // Interrupted Apply and switch callers use module-mode eval. Import the real writers there with Windows
  // selected only for their platform dispatch, then drive both kinds of copy against the stand-in.
  const source = path.join(dir, "settings.json");
  const original = '{"theme":"dark"}\n';
  fs.writeFileSync(source, original);
  const driver = `
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    const { settingsAclOps } = await import(${JSON.stringify(new URL("../src/settings-access.ts", import.meta.url).href)});
    const { atomicWriteSettings } = await import(${JSON.stringify(new URL("../src/transaction.ts", import.meta.url).href)});
    const { withPluginWrites, writeDigest } = await import(${JSON.stringify(new URL("../src/plugin-writes.ts", import.meta.url).href)});
    Object.defineProperty(process, "platform", { value: platform });
    const [home, file, helper, state, sid, copy] = process.argv.slice(1);
    settingsAclOps.timeoutMs = 60_000;
    settingsAclOps.currentWindowsSid = () => sid;
    settingsAclOps.windowsHelper = () => ({ kind: "ffi", file: process.execPath, args: [helper, state, "ffi"], env: { SystemRoot: process.env.SystemRoot } });
    const replace = () => atomicWriteSettings(file, '{"theme":"light"}');
    try {
      if (copy === "backup") withPluginWrites(home, replace, [[file, writeDigest(file)]]);
      else replace();
    } catch (error) {
      console.log(error.message);
    } finally { settingsAclOps.closeWindowsHelper(); }
  `;
  for (const copy of ["replacement", "backup"]) {
    writeState({ [source]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, copy);
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", driver, dir, source, helperScript, stateFile, USER_SID, copy], {
      encoding: "utf8", windowsHide: true, env: { HOME: dir, USERPROFILE: dir, SystemRoot: process.env.SystemRoot },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /inherited access rules.*reset inheritance/i);
    const { observed } = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.deepEqual(observed, copy === "backup" ? [["replacement", 0], ["backup", 0]] : [["replacement", 0]]);
    assert.equal(fs.readFileSync(source, "utf8"), original);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name !== path.basename(target) && (name.endsWith(".tmp") || name.startsWith(".plugin-backup-") || name.startsWith(".packdeck-settings-"))), []);
  }

  // First publication (without any sharing retry) must verify the detached source's ACL on direct, journaled and rollback routes.
  const detachDriver = `
    import fs from "node:fs";
    import path from "node:path";
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    const { settingsAclOps } = await import(${JSON.stringify(new URL("../src/settings-access.ts", import.meta.url).href)});
    const { atomicWriteSettings, withWriteLock } = await import(${JSON.stringify(new URL("../src/transaction.ts", import.meta.url).href)});
    const { withPluginWrites, writeDigest } = await import(${JSON.stringify(new URL("../src/plugin-writes.ts", import.meta.url).href)});
    Object.defineProperty(process, "platform", { value: platform });
    const [home, file, helper, state, sid, route] = process.argv.slice(1);
    settingsAclOps.timeoutMs = 60_000;
    settingsAclOps.currentWindowsSid = () => sid;
    settingsAclOps.windowsHelper = () => ({ kind: "ffi", file: process.execPath, args: [helper, state, "ffi"], env: { SystemRoot: process.env.SystemRoot } });
    const origUnlink = fs.unlinkSync;
    let tampered = false;
    fs.unlinkSync = (p) => {
      const name = path.basename(String(p));
      const hit = !tampered && path.dirname(String(p)) === path.dirname(file) && (route === "rollback" ? name.startsWith(".plugin-backup-") : name.endsWith(".tmp"));
      let inodeKey;
      if (hit) {
        const info = fs.lstatSync(p, { bigint: true });
        inodeKey = info.dev + ":" + info.ino;
      }
      origUnlink(p);
      if (hit && inodeKey) {
        tampered = true;
        const st = JSON.parse(fs.readFileSync(state, "utf8"));
        st.inodes[inodeKey].dacl = "D:PAI(A;;FA;;;" + sid + ")(A;;FR;;;WD)";
        fs.writeFileSync(state, JSON.stringify(st));
      }
    };
    const next = '{"theme":"light"}\\n';
    try {
      withWriteLock(home, () => {
        if (route === "direct") atomicWriteSettings(file, next);
        else withPluginWrites(home, () => {
          atomicWriteSettings(file, next);
          if (route === "rollback") throw new Error("abort for rollback");
        }, [[file, writeDigest(file)]]);
      });
      console.log("UNEXPECTED_PASS");
    } catch (error) {
      console.log((tampered ? "TAMPERED:" : "UNTAMPERED:") + (error instanceof Error ? error.message : String(error)));
    } finally {
      fs.unlinkSync = origUnlink;
      settingsAclOps.closeWindowsHelper();
    }
  `;
  for (const route of ["direct", "journal", "rollback"] as const) {
    const rdir = scratchFolder(t, `packdeck-detach-${route}-`);
    const rfile = path.join(rdir, "settings.json");
    fs.writeFileSync(rfile, original);
    writeState({ [rfile]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "detach-acl");
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", detachDriver, rdir, rfile, helperScript, stateFile, USER_SID, route], {
      encoding: "utf8", windowsHide: true, env: { HOME: rdir, USERPROFILE: rdir, SystemRoot: process.env.SystemRoot },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^TAMPERED:/, `${route}: ${result.stdout}`);
    assert.match(result.stdout, /changed permissions, owner, or access rules|recovery copy.+missing or changed/, `${route}: ${result.stdout}`);
    assert.equal(fs.readFileSync(rfile, "utf8"), route === "rollback" ? '{"theme":"light"}\n' : original, `${route}: tampered copy must not be published`);
  }

  // A failed probe selects PowerShell, but a crash after selection must not replay a request on another backend.
  settingsAclOps.closeWindowsHelper();
  writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "ffi-crash");
  assert.throws(() => settingsAclOps.readWindowsSecurity([target]), /exit 42/);
  availableNode = null;
  assert.equal(settingsAclOps.readWindowsSecurity([target])[0].owner, USER_SID);

  // In Constrained Language Mode the persistent process exits before reading a request. Only a separate
  // Get-Acl and icacls are available; neither can put back arbitrary explicit entries.
  if (process.platform !== "win32") {
    const fakeBin = path.join(dir, "fake-icacls-bin");
    const icaclsLog = path.join(dir, "icacls-calls.jsonl");
    const clmReadScript = path.join(dir, "fake-clm-read.cjs");
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(clmReadScript, `
      const fs = require("node:fs");
      const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
      for (const t of (process.env.PACKDECK_SECURITY_PATHS || "").split("\\n").filter(Boolean)) {
        const entry = st.map[t];
        if (!entry) process.exit(1);
        process.stdout.write("O:" + entry.owner + "G:S-1-5-21-1-513" + entry.dacl + "\\n");
      }
    `);
    const fakeIcacls = path.join(fakeBin, "icacls");
    fs.writeFileSync(fakeIcacls, `#!${process.execPath}
      const fs = require("node:fs");
      const args = process.argv.slice(2);
      fs.appendFileSync(${JSON.stringify(icaclsLog)}, JSON.stringify(args) + "\\n");
      if (args.includes("/L")) { process.stderr.write("unexpected /L flag"); process.exit(1); }
      const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
      const file = args[0];
      if (args.includes("/inheritance:r")) st.map[file].dacl = "D:PAI(A;;FA;;;" + st.map[file].owner + ")";
      else if (args.includes("/reset")) st.map[file].dacl = "D:AI" + st.parentInherited;
      fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(st));
    `, { mode: 0o755 });
    process.env.PATH = `${fakeBin}:${origPath ?? ""}`;
    settingsAclOps.closeWindowsHelper();
    settingsAclOps.windowsClmRead = (targets: string[]) => ({
      file: process.execPath,
      args: [clmReadScript],
      env: { PACKDECK_SECURITY_PATHS: targets.join("\n") },
    });

    writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "clm");
    ensureWindowsPrivateStaging(targetWithUnicode, target);
    assert.equal(isWindowsOwnerOnlyProtectedSddl(settingsAclOps.readWindowsSecurity([target])[0].dacl, USER_SID), true);
    applyWindowsAcl(targetWithUnicode, target, { acl: `D:${parentInherited}`, winOwner: USER_SID });
    assert.equal(sameWindowsDacl(settingsAclOps.readWindowsSecurity([target])[0].dacl, `D:${parentInherited}`), true);
    ensureWindowsPrivateStaging(targetWithUnicode, target);
    applyWindowsAcl(targetWithUnicode, target, { acl: `D:PAI(A;;FA;;;${USER_SID})`, winOwner: USER_SID });
    resetWindowsNewFileAcl(targetWithUnicode, target);
    assert.equal(parseWindowsDacl(settingsAclOps.readWindowsSecurity([target])[0].dacl)?.isProtected, false);
    const witness = path.join(dir, "witness");
    fs.linkSync(target, witness);
    try {
      ensureWindowsPrivateStaging(targetWithUnicode, target, 2n);
      applyWindowsAcl(targetWithUnicode, target, { acl: `D:${parentInherited}`, winOwner: USER_SID }, 2n);
      resetWindowsNewFileAcl(targetWithUnicode, target, 2n);
      assert.throws(() => ensureWindowsPrivateStaging(targetWithUnicode, target, 1n), /no longer an owned plain file/);
    } finally {
      fs.unlinkSync(witness);
    }
    ensureWindowsPrivateStaging(targetWithUnicode, target);
    assert.throws(
      () => applyWindowsAcl(targetWithUnicode, target, { acl: `D:PAI(A;;FR;;;BU)(A;;FA;;;${USER_SID})`, winOwner: USER_SID }),
      /Constrained Language Mode/,
    );
    const recordedCalls = fs.readFileSync(icaclsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
    assert.ok(recordedCalls.length >= 4);
    for (const call of recordedCalls) assert.equal(call.includes("/L"), false, `CLM icacls call passed /L: ${JSON.stringify(call)}`);
    settingsAclOps.windowsClmRead = undefined;
  }

  settingsAclOps.closeWindowsHelper();
  writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "bad-protocol");
  assert.throws(() => settingsAclOps.readWindowsSecurity([target]), /protocol mismatch/);

  // A cold helper has no request to replay. A stalled reply can follow a write that already took effect.
  settingsAclOps.closeWindowsHelper();
  settingsAclOps.startupTimeoutMs = 200;
  writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "no-start");
  assert.throws(() => settingsAclOps.readWindowsSecurity([target]), /timed out starting PowerShell before reading access rules/);
  settingsAclOps.startupTimeoutMs = origStartup;

  const pidFile = path.join(dir, "hung.pid");
  // Warm the helper with a normal read first so the child PID is definitely live before injecting a hang.
  writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "normal", pidFile);
  assert.equal(settingsAclOps.readWindowsSecurity([target])[0].owner, USER_SID);
  const hungPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(hungPid) && hungPid > 0);
  settingsAclOps.timeoutMs = 200;
  writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "hang", pidFile);
  assert.throws(() => settingsAclOps.readWindowsSecurity([target]), /timed out reading access rules/);
  let alive = true;
  for (const until = Date.now() + 10_000; Date.now() < until;) {
    try { process.kill(hungPid, 0); } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
      alive = false;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(alive, false, `hung helper pid ${hungPid} survived timeout cleanup`);

  settingsAclOps.timeoutMs = startupLimit;
  writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "normal");
  assert.equal(settingsAclOps.readWindowsSecurity([target])[0].owner, USER_SID);
  settingsAclOps.timeoutMs = 200;
  writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "hang");
  assert.throws(() => ensureWindowsPrivateStaging(targetWithUnicode, target), /timed out locking private staging access/);
  assert.equal(fs.readFileSync(`${stateFile}.requests`, "utf8"), "read\nset\n", "a stalled request must not be replayed");
});

// VISION.md: edits during a sharing wait must be kept and named, including edits
// to copies Packdeck would otherwise remove on refusal or later recovery.
test("bounded check: Windows sharing waits recheck settings on direct writes, journaled writes and rollback", (t) => {
  const platform = process.platform;
  t.after(() => { Object.defineProperty(process, "platform", { value: platform }); });
  // The ACL code keeps the real host's platform. Exercise the Windows rename policy with real files.
  Object.defineProperty(process, "platform", { value: "win32" });
  const before = '{"theme":"dark"}\n', after = '{"theme":"light"}\n', edit = '{"theme":"auto"}\n';
  for (const route of ["direct", "journal", "rollback"]) {
    const events = ["released", "denied", "edit", "copy", "emptied", "permissions", "folder", "disk full"];
    if (route !== "rollback") events.push("swap empty", "swap same", "truncate blocked");
    if (route === "journal") events.push("backup", "swap backup blocked");
    for (const event of events) {
      const dir = scratchFolder(t, "packdeck-reader-");
      const file = path.join(dir, "settings.json");
      fs.writeFileSync(file, before);
      const rollback = route === "rollback";
      const live = rollback ? after : before;
      let attempts = 0;
      let blocked = "", editedCopy = "", refusal = "";
      const swap = event.startsWith("swap");
      const blockRecord = event.endsWith("blocked");
      const copyEdit = event === "swap same" ? after : event === "swap backup blocked" ? before
        : event === "copy" || event === "backup" ? edit : "";
      const rename = fs.renameSync;
      t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        if (blockRecord && editedCopy && path.basename(String(to)) === ".plugin-write.json") throw new Error("journal save blocked");
        if (to !== file || (fs.readFileSync(file, "utf8") === after) !== rollback) return rename(from, to);
        attempts++;
        if (attempts > 1 && event !== "denied") return rename(from, to);
        assert.ok(attempts < 50, "persistent denial must stop");
        assert.equal(fs.readFileSync(file, "utf8"), live);
        blocked = String(from);
        const code = event === "disk full" ? "ENOSPC" : "EPERM";
        throw Object.assign(new Error(code), { code });
      });
      // Only the backoff uses a single word. The security worker still needs its real waits.
      const wait = Atomics.wait;
      t.mock.method(Atomics, "wait", (signal: Int32Array, ...args: number[]) => {
        if (!blocked || signal.length !== 1) return Reflect.apply(wait, Atomics, [signal, ...args]);
        if (event === "edit") fs.writeFileSync(file, edit);
        if (event === "copy" || event === "emptied" || swap || blockRecord) editedCopy = blocked;
        if (event.includes("backup")) editedCopy = path.join(dir, fs.readdirSync(dir).find((name) => name.startsWith(".plugin-backup-"))!);
        if (swap) rename(editedCopy, path.join(dir, "aside"));
        if (editedCopy) fs.writeFileSync(editedCopy, copyEdit);
        if (blockRecord && route === "direct") {
          const unlink = fs.unlinkSync;
          t.mock.method(fs, "unlinkSync", (name: fs.PathLike) => {
            if (path.basename(String(name)).startsWith(".settings-write-")) throw new Error("record retirement blocked");
            return unlink(name);
          });
        }
        if (event === "permissions") fs.chmodSync(file, 0o444);
        if (event === "folder") {
          const stat = fs.lstatSync;
          t.mock.method(fs, "lstatSync", (...args: unknown[]) => {
            if (args[0] === dir) throw new Error("folder closed");
            return Reflect.apply(stat, fs, args);
          });
        }
        blocked = "";
        return "timed-out";
      });
      const write = () => {
        atomicWriteSettings(file, after, {
          checkFolder: () => { fs.lstatSync(dir); },
          confirm: () => { if (fs.readFileSync(file, "utf8") !== before) throw new Error("edited settings"); },
        });
        if (rollback) throw new Error("abort after publication");
      };
      const run = () => route === "direct" ? withWriteLock(dir, write) : withPluginWrites(dir, write);
      try {
        if (event === "released" && !rollback) run();
        else if (event === "released") assert.throws(run, /^Error: abort after publication$/);
        else assert.throws(run, (error: unknown) => {
          refusal = String(error);
          return /EPERM|EACCES|ENOSPC|changed|edited|cannot show|folder closed/.test(refusal);
        });
      } finally {
        t.mock.restoreAll();
        if (event === "permissions") fs.chmodSync(file, 0o600);
      }
      const label = `${route}: ${event}`;
      if (event === "denied") assert.ok(attempts > 1 && attempts < 50, label);
      else assert.equal(attempts, event === "released" ? 2 : 1, label);
      const wanted = event === "edit" ? edit : event === "released" ? (rollback ? before : after) : live;
      assert.equal(fs.readFileSync(file, "utf8"), wanted, label);
      if (event === "copy" || event === "emptied" || event === "backup" || swap || blockRecord) {
        assert.ok(editedCopy && refusal.includes(editedCopy), `${label}: missing copy path in ${refusal}`);
        assert.equal(fs.readFileSync(editedCopy, "utf8"), copyEdit, label);
        if (swap || blockRecord) {
          // A new process can only rely on the record that actually reached disk before the wait.
          const recovery = spawnSync(process.execPath, ["--input-type=module", "-e", `
            import { withWriteLock } from ${JSON.stringify(new URL("../src/transaction.ts", import.meta.url).href)};
            import { peekRecoveryNotes } from ${JSON.stringify(new URL("../src/plugin-writes.ts", import.meta.url).href)};
            const home = process.argv[1];
            try { withWriteLock(home, () => {}); } catch (error) { console.log(error.message); }
            console.log(...peekRecoveryNotes(home));
          `, dir], { encoding: "utf8", windowsHide: true, env: { HOME: dir, USERPROFILE: dir, SystemRoot: process.env.SystemRoot } });
          assert.equal(recovery.status, 0, recovery.stderr);
          assert.ok(recovery.stdout.includes(editedCopy), `${label}: missing copy path on recovery: ${recovery.stdout}`);
        } else {
          const recover = () => withWriteLock(dir, () => {});
          if (route === "direct") recover();
          else assert.throws(recover, (error: unknown) => String(error).includes(editedCopy), label);
        }
        assert.equal(fs.readFileSync(editedCopy, "utf8"), copyEdit, label);
        assert.equal(fs.readFileSync(file, "utf8"), wanted, label);
      }
      if (event === "denied" && rollback) {
        recoverPluginWrites(dir);
        assert.equal(fs.readFileSync(file, "utf8"), before);
      }
      if ((!rollback && event !== "folder") || (rollback && ["released", "denied"].includes(event))) {
        const copies = fs.readdirSync(dir).filter((name) => name.endsWith(".tmp") || name.startsWith(".plugin-backup-") || name.startsWith(".packdeck-settings-"));
        if (!editedCopy) {
          assert.deepEqual(copies, [], label);
        } else if (path.dirname(editedCopy) === dir) {
          assert.deepEqual(copies.filter((name) => !name.startsWith(".packdeck-settings-")), [path.basename(editedCopy)], label);
          assert.equal(copies.filter((name) => name.startsWith(".packdeck-settings-")).length, 1, label);
        } else {
          assert.deepEqual(copies, [path.basename(path.dirname(editedCopy))], label);
        }
      }
    }
  }

  // First publication without any sharing retry must still catch an edit to the detached anchor during final confirmation.
  for (const route of ["direct", "journal"] as const) {
    const dir = scratchFolder(t, `packdeck-first-edit-${route}-`);
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, before);
    let anchor = "";
    const run = () => {
      const write = () => atomicWriteSettings(file, after, {
        confirm: () => {
          if (fs.readdirSync(dir).some((name) => name.endsWith(".tmp"))) return;
          const owned = fs.readdirSync(dir)
            .filter((name) => name.startsWith(".packdeck-settings-"))
            .map((name) => path.join(dir, name, "owned"))
            .find((candidate) => fs.existsSync(candidate) && fs.lstatSync(candidate, { bigint: true }).nlink === 1n);
          if (owned) {
            anchor = owned;
            fs.writeFileSync(owned, edit);
          }
        },
      });
      return route === "direct" ? withWriteLock(dir, write) : withPluginWrites(dir, write);
    };
    let refusal = "";
    assert.throws(run, (error: unknown) => {
      refusal = String(error);
      return /changed|cannot show/.test(refusal);
    }, `${route}: first rename must refuse detached edit`);
    assert.ok(anchor && refusal.includes(anchor), `${route}: refusal must name kept anchor (${refusal})`);
    assert.equal(fs.readFileSync(file, "utf8"), before, `${route}: live settings must stay untouched`);
    assert.equal(fs.readFileSync(anchor, "utf8"), edit, `${route}: edited detached anchor must be kept`);
  }
  // Journaled first publication must also recheck the staged backup after options.confirm runs.
  {
    const dir = scratchFolder(t, "packdeck-first-edit-backup-");
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, before);
    let backupCopy = "";
    let refusal = "";
    assert.throws(() => withPluginWrites(dir, () => {
      atomicWriteSettings(file, after, {
        confirm: () => {
          if (fs.readdirSync(dir).some((name) => name.endsWith(".tmp"))) return;
          const found = fs.readdirSync(dir).find((name) => name.startsWith(".plugin-backup-"));
          if (found) {
            backupCopy = path.join(dir, found);
            fs.writeFileSync(backupCopy, edit);
          }
        },
      });
    }), (error: unknown) => {
      refusal = String(error);
      return /recovery copy.+changed/.test(refusal);
    }, "journal: first rename must refuse backup edit during final confirmation");
    assert.ok(backupCopy && refusal.includes(backupCopy), `journal backup: refusal must name kept copy (${refusal})`);
    assert.equal(fs.readFileSync(file, "utf8"), before, "journal backup: live settings must stay untouched");
    assert.equal(fs.readFileSync(backupCopy, "utf8"), edit, "journal backup: edited backup must be kept");
  }
  // Rollback first publication without any sharing retry must also catch an edit to the detached backup anchor.
  {
    const dir = scratchFolder(t, "packdeck-first-edit-rollback-");
    const file = path.join(dir, "settings.json");
    fs.writeFileSync(file, before);
    let rollingBack = false;
    let anchor = "";
    const tamperIfDetached = (target: string) => {
      if (rollingBack && !anchor && path.basename(target) === "owned" && fs.existsSync(target) && fs.lstatSync(target, { bigint: true }).nlink === 1n) {
        anchor = target;
        fs.writeFileSync(target, edit);
      }
    };
    const origReadAcl = settingsAclOps.readAcl;
    t.mock.method(settingsAclOps, "readAcl", (target: string) => {
      tamperIfDetached(target);
      return origReadAcl(target);
    });
    const origReadWin = settingsAclOps.readWindowsSecurity;
    t.mock.method(settingsAclOps, "readWindowsSecurity", (targets: string[]) => {
      for (const target of targets) tamperIfDetached(target);
      return origReadWin(targets);
    });
    let refusal = "";
    try {
      assert.throws(() => withPluginWrites(dir, () => {
        atomicWriteSettings(file, after);
        rollingBack = true;
        throw new Error("abort for rollback");
      }), (error: unknown) => {
        refusal = String(error);
        return /recovery copy.+missing or changed|changed/.test(refusal);
      }, "rollback: first rename must refuse detached backup edit");
    } finally {
      t.mock.restoreAll();
    }
    assert.ok(anchor && refusal.includes(anchor), `rollback: refusal must name kept anchor (${refusal})`);
    assert.equal(fs.readFileSync(file, "utf8"), after, "rollback: live settings must stay untouched");
    assert.equal(fs.readFileSync(anchor, "utf8"), edit, "rollback: edited detached backup must be kept");
  }
});

// Read the two files independently of Packdeck's reader, parser and equality checks. Use Windows' own
// owner and protection readings and keep every entry in order, omitting only the DACL header's AI/AR.
function windowsAccess(files: string[]) {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const script = `
    $ErrorActionPreference = 'Stop'
    foreach ($file in $env:FILES -split "\`n") {
      $acl = Get-Acl -LiteralPath $file
      $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
      $acl.AreAccessRulesProtected
      $acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access)
    }`;
  const result = spawnSync(path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
    "-NoProfile", "-NonInteractive", "-Command", script,
  ], { encoding: "utf8", windowsHide: true, env: { SystemRoot: systemRoot, FILES: files.join("\n") } });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, files.length * 3, result.stdout);
  return files.map((_, i) => {
    const [owner, protectedFlag, dacl] = lines.slice(3 * i, 3 * i + 3);
    assert.match(owner, /^S-1-[\d-]+$/);
    assert.match(protectedFlag, /^(True|False)$/);
    assert.match(dacl, /^D:(?:P|AI|AR)*\(/);
    return { owner, protected: protectedFlag === "True", entries: dacl.slice(dacl.indexOf("(")) };
  });
}

test("real Windows NTFS ACLs stay intact across switches, restore, rollback, durable recovery, and new files on both backends", {
  skip: process.platform !== "win32" && "only Windows has NTFS access lists",
}, (t) => {
  const sid = settingsAclOps.currentWindowsSid();
  const origHelper = settingsAclOps.windowsHelper;
  const detected = origHelper();
  const expectFfi = candidateNode(process.versions, process.execPath, undefined) !== null;
  assert.equal(detected.kind, expectFfi ? "ffi" : "powershell");
  const backends = expectFfi ? [detected, windowsSecurityBackendCommand(null)] : [detected];
  t.after(() => {
    settingsAclOps.windowsHelper = origHelper;
    settingsAclOps.closeWindowsHelper();
  });

  const icacls = (args: string[]) => {
    const res = spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), args, { encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, `icacls ${args.join(" ")} failed: ${res.stderr} ${res.stdout}`);
  };

  for (const command of backends) {
    const backend = command.kind;
    settingsAclOps.closeWindowsHelper();
    settingsAclOps.windowsHelper = () => command;

    const root = plainFolder(`packdeck-win-acl-${backend}-`);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const homes: Homes = defaultHomes(root);
    const claude = path.join(homes.claude, "settings.json");
    const codex = path.join(homes.codex, "config.toml");
    fs.mkdirSync(homes.claude, { recursive: true });
    fs.mkdirSync(homes.codex, { recursive: true });
    fs.writeFileSync(claude, '{"theme":"dark"}\n');
    fs.writeFileSync(codex, 'model = "gpt-5"\n');

    // Protect claude folder with explicit inheritable SY/BA/USER rules so child files exercise inheritance under a protected parent.
    icacls([homes.claude, "/inheritance:r", "/grant:r", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F", `*${sid}:(OI)(CI)F`, "/q"]);
    icacls([claude, "/reset", "/q"]);

    const engine = openEngine({ home: homes.packdeck, homes, allowRoots: [root], registerWithCli: false });
    engine.add(matt);
    engine.createProfile("Daily");
    engine.addToProfile("Daily", "matt", "tdd");

    const aclVariants = [
      { label: "inherited default", setup: (f: string) => icacls([f, "/reset", "/q"]) },
      { label: "protected owner-only", setup: (f: string) => icacls([f, "/inheritance:r", "/grant:r", `*${sid}:(F)`, "/q"]) },
      { label: "protected custom readers", setup: (f: string) => icacls([f, "/inheritance:r", "/grant:r", `*${sid}:(F)`, "*S-1-5-32-545:(R)", "/q"]) },
      { label: "mixed explicit + inherited", setup: (f: string) => { icacls([f, "/reset", "/q"]); icacls([f, "/grant", "*S-1-5-32-545:(R)", "/q"]); } },
      // Deny writing and appending data, not the synchronization and attribute rights needed to read and toggle read-only.
      { label: "explicit deny + inherited", setup: (f: string) => { icacls([f, "/reset", "/q"]); icacls([f, "/deny", "*S-1-5-32-545:(WD,AD)", "/q"]); } },
    ];

    for (const variant of aclVariants) {
      variant.setup(claude);
      variant.setup(codex);
      const before = windowsAccess([claude, codex]);
      const checkAccess = (stage: string) => {
        assert.deepEqual(windowsAccess([claude, codex]), before, `${backend}/${variant.label}: owner and access after ${stage}`);
      };

      engine.on("Daily");
      assert.equal(JSON.parse(fs.readFileSync(claude, "utf8")).enabledPlugins["pd-daily@packdeck"], true, `${backend}/${variant.label}: claude on`);
      assert.match(fs.readFileSync(codex, "utf8"), /enabled = true/, `${backend}/${variant.label}: codex on`);
      checkAccess("on");

      engine.off("Daily");
      assert.equal(JSON.parse(fs.readFileSync(claude, "utf8")).enabledPlugins["pd-daily@packdeck"], false, `${backend}/${variant.label}: claude off`);
      assert.match(fs.readFileSync(codex, "utf8"), /enabled = false/, `${backend}/${variant.label}: codex off`);
      checkAccess("off");

      // Direct switch rollback on read-only Codex restores Claude with its DACL intact (verifying expectedAccess across AI normalization).
      fs.chmodSync(codex, 0o444);
      try {
        assert.throws(() => engine.on("Daily"), /EACCES|EPERM/, `${backend}/${variant.label}: read-only codex must refuse`);
      } finally {
        fs.chmodSync(codex, 0o666);
      }
      assert.equal(JSON.parse(fs.readFileSync(claude, "utf8")).enabledPlugins["pd-daily@packdeck"], false, `${backend}/${variant.label}: claude rolled back`);
      checkAccess("rollback");

      // Durable plugin-write rollback preserves DACL and refuses post-write tightening.
      const beforeDigest = writeDigest(claude);
      assert.throws(() => {
        withPluginWrites(
          homes.packdeck,
          () => {
            atomicWriteSettings(claude, '{"theme":"dark","durable":1}\n');
            throw new Error("abort durable rollback");
          },
          [[claude, beforeDigest]],
        );
      }, /abort durable rollback/);
      checkAccess("durable rollback");

      engine.restore();
      assert.equal(fs.readFileSync(claude, "utf8"), '{"theme":"dark"}\n');
      assert.equal(fs.readFileSync(codex, "utf8"), 'model = "gpt-5"\n');
      checkAccess("restore");
    }

    // Post-publication tightening must cause durable recovery to refuse widening back.
    icacls([claude, "/reset", "/q"]);
    const beforeTightenDigest = writeDigest(claude);
    let tightened: ReturnType<typeof windowsAccess> | undefined;
    assert.throws(() => {
      withPluginWrites(
        homes.packdeck,
        () => {
          atomicWriteSettings(claude, '{"theme":"dark","tightened":true}\n');
          icacls([claude, "/inheritance:r", "/grant:r", `*${sid}:(F)`, "/q"]);
          tightened = windowsAccess([claude]);
          throw new Error("abort after tighten");
        },
        [[claude, beforeTightenDigest]],
      );
    }, /changed permissions, owner, or access rules/);
    assert.ok(tightened);
    assert.equal(tightened[0].protected, true);
    assert.ok(tightened[0].entries === `(A;;FA;;;${sid})` || (sid.endsWith("-500") && tightened[0].entries === "(A;;FA;;;LA)"));
    assert.deepEqual(windowsAccess([claude]), tightened);
    assert.throws(() => recoverPluginWrites(homes.packdeck), /changed permissions, owner, or access rules/);
    assert.deepEqual(windowsAccess([claude]), tightened);
    fs.rmSync(path.join(homes.packdeck, ".plugin-write.json"), { force: true });

    // Brand-new settings file resets to unprotected inherited rules.
    const freshFile = path.join(homes.claude, "fresh-settings.json");
    atomicWriteSettings(freshFile, '{"fresh":true}\n');
    assert.equal(windowsAccess([freshFile])[0].protected, false);

    // On real Windows FFI, set operations must accept a two-link witness only when requested and reject an extra link.
    if (backend === "ffi") {
      const linkTarget = path.join(homes.claude, "link-check.json");
      const linkWitness = path.join(homes.claude, "link-witness.json");
      const linkExtra = path.join(homes.claude, "link-extra.json");
      fs.writeFileSync(linkTarget, '{"link":true}\n');
      assert.throws(() => ensureWindowsPrivateStaging(linkTarget, linkTarget, 2n), /link count does not match/);
      fs.linkSync(linkTarget, linkWitness);
      try {
        assert.throws(() => ensureWindowsPrivateStaging(linkTarget, linkTarget), /multiple hard links/);
        assert.throws(() => resetWindowsNewFileAcl(linkTarget, linkTarget), /multiple hard links/);
        ensureWindowsPrivateStaging(linkTarget, linkTarget, 2n);
        assert.equal(windowsAccess([linkTarget])[0].protected, true);
        applyWindowsAcl(linkTarget, linkTarget, { acl: captureSettingsAccess(freshFile).acl, winOwner: sid }, 2n);
        assert.equal(windowsAccess([linkTarget])[0].protected, false);
        resetWindowsNewFileAcl(linkTarget, linkTarget, 2n);
        fs.linkSync(linkTarget, linkExtra);
        try {
          assert.throws(() => ensureWindowsPrivateStaging(linkTarget, linkTarget, 2n), /multiple hard links/);
          assert.throws(() => resetWindowsNewFileAcl(linkTarget, linkTarget, 2n), /multiple hard links/);
        } finally {
          fs.unlinkSync(linkExtra);
        }
      } finally {
        fs.unlinkSync(linkWitness);
      }
    }
  }
});
