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
  type WindowsSecurityBackendKind,
} from "../src/settings-access.ts";
import { atomicWriteSettings } from "../src/transaction.ts";
import type { Homes } from "../src/types.ts";
import { plainFolder } from "./scratch-folder.ts";

// Intent: On Windows, a standard user can turn a profile on and off when Claude Code and Codex settings
// files already exist, in the installed app and the Microsoft Store app, and each file keeps its access rules.
//
// Rule: For every valid Windows DACL SDDL, applying the planned DACL mode and ACE list onto a privately locked file
// reproduces the exact protection state and every explicit and inherited access entry (ignoring only Windows'
// auto-inheritance metadata flags AI and AR), any change to protection, null DACL, or any ACE fails verification, and
// private staging lock verifies that only the current account has access under a protected DACL.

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
// parent directory's inheritable ACEs and mark the header AI; null DACL writes D:NO_ACCESS_CONTROL.
function simulateNtfsApply(plan: { sddl: string; mode: "protected" | "unprotected" | "null" }, parentInheritedAces: string[]): string {
  if (plan.mode === "null") {
    assert.equal(plan.sddl, "D:NO_ACCESS_CONTROL");
    return "D:NO_ACCESS_CONTROL";
  }
  const aceBody = plan.sddl.replace(/^D:P?/, "");
  if (plan.mode === "protected") {
    assert.ok(plan.sddl.startsWith("D:P"));
    return `D:PAI${aceBody}`;
  }
  assert.ok(plan.sddl.startsWith("D:") && !plan.sddl.startsWith("D:P"));
  return `D:AI${aceBody}${parentInheritedAces.join("")}`;
}

test("property test (seed 20261226, 500 cases): Windows DACL plan round-trips protection and ACEs across AI/AR forms and rejects every semantic mutation", () => {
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
      const nullSddl = i % 40 === 0 ? "D:NO_ACCESS_CONTROL" : "D:PNO_ACCESS_CONTROL";
      const plan = windowsApplyDaclPlan(nullSddl)!;
      assert.deepEqual(plan, { sddl: "D:NO_ACCESS_CONTROL", mode: "null", pureInherited: false });
      const applied = simulateNtfsApply(plan, ["(A;ID;FA;;;SY)"]);
      assert.equal(sameWindowsDacl(applied, nullSddl), true);
      assert.equal(sameWindowsDacl(applied, "D:"), false);
      assert.equal(sameWindowsDacl(applied, "D:P"), false);
      assert.equal(isWindowsOwnerOnlyProtectedSddl(nullSddl, USER_SID), false);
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

test("bounded check: Windows security helper bridge handles ffi/powershell backends, transport fallback, CLM fallback/refusal, owner checks, protocol errors, and timeouts", async (t) => {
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
    const ffiCmd = windowsSecurityBackendCommand("ffi", "C:\\Packdeck\\resources\\node\\node.exe");
    assert.equal(ffiCmd.kind, "ffi");
    assert.ok(ffiCmd.args.includes("--experimental-ffi"));
    assert.equal("NODE_OPTIONS" in ffiCmd.env, false);
    const psCmd = windowsSecurityBackendCommand("powershell");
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
    if (st0.mode === "clm" && kind === "powershell") { process.stdout.write("CLM\\n"); process.exit(0); }
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const req = JSON.parse(line);
      const st = readState();
      if (st.mode === "hang") return;
      if (st.mode === "bad-protocol") { process.stdout.write("GARBAGE\\n"); return; }
      if (req.op === "read") {
        const out = req.targets.map((t) => {
          const entry = st.map[t];
          if (!entry) throw new Error("missing " + t);
          return "O:" + entry.owner + "G:S-1-5-21-1-513" + entry.dacl;
        });
        process.stdout.write("OK " + req.id + " " + out.join("\\t") + "\\n");
        return;
      }
      if (req.op === "set") {
        if (st.mode === "clm") { process.stdout.write("CLM " + req.id + "\\n"); return; }
        const entry = st.map[req.target];
        if (!entry) { process.stdout.write("ERR " + req.id + " missing target\\n"); return; }
        if (st.mode === "leak-sy-ba") {
          entry.dacl = "D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;" + entry.owner + ")";
        } else if (st.mode === "stay-protected") {
          entry.dacl = "D:PAI(A;;FA;;;" + entry.owner + ")";
        } else if (st.mode === "drift-parent") {
          entry.dacl = "D:AI(A;ID;FA;;;SY)(A;ID;FR;;;WD)";
        } else if (req.mode === "null") {
          entry.dacl = "D:NO_ACCESS_CONTROL";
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
  const origBackend = settingsAclOps.windowsBackend;
  const origTimeout = settingsAclOps.timeoutMs;
  const origSid = settingsAclOps.currentWindowsSid;
  const origPath = process.env.PATH;
  t.after(() => {
    settingsAclOps.windowsHelper = origHelper;
    settingsAclOps.windowsClmRead = origClmRead;
    settingsAclOps.windowsBackend = origBackend;
    settingsAclOps.timeoutMs = origTimeout;
    settingsAclOps.currentWindowsSid = origSid;
    process.env.PATH = origPath;
    settingsAclOps.closeWindowsHelper();
  });

  settingsAclOps.currentWindowsSid = () => USER_SID;
  settingsAclOps.windowsHelper = (kind: WindowsSecurityBackendKind) => ({
    kind,
    file: process.execPath,
    args: [helperScript, stateFile, kind],
    env: { ...process.env },
  });

  // 1. All 7 real Windows DACL shapes round-trip cleanly from a privately locked staging file (including non-AI -> AI).
  const shapes = [
    { name: "non-AI inherited (.claude)", dacl: `D:${parentInherited}` },
    { name: "AI inherited (autofolder)", dacl: `D:AI${parentInherited}` },
    { name: "protected owner-only", dacl: `D:PAI(A;;FA;;;${USER_SID})` },
    { name: "protected custom readers", dacl: `D:PAI(A;;FR;;;BU)(A;;FA;;;${USER_SID})` },
    { name: "mixed explicit + inherited", dacl: `D:AI(A;;FR;;;BU)${parentInherited}` },
    { name: "explicit deny + inherited", dacl: `D:AI(D;;FW;;;BU)${parentInherited}` },
    { name: "null DACL", dacl: "D:NO_ACCESS_CONTROL" },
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
  }

  // 2. Brand-new file reset restores unprotected parent inheritance; refuses if file stays protected.
  writeState({ [target]: { owner: USER_SID, dacl: `D:PAI(A;;FA;;;${USER_SID})` } });
  resetWindowsNewFileAcl(targetWithUnicode, target);
  assert.equal(parseWindowsDacl(settingsAclOps.readWindowsSecurity([target])[0].dacl)?.isProtected, false);
  writeState({ [target]: { owner: USER_SID, dacl: `D:PAI(A;;FA;;;${USER_SID})` } }, "stay-protected");
  assert.throws(() => resetWindowsNewFileAcl(targetWithUnicode, target), /default inherited access rules/);

  // 3. Refusals: leaked SY/BA during lock, foreign owner, and drifted parent inheritance on restore.
  writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "leak-sy-ba");
  assert.throws(() => ensureWindowsPrivateStaging(targetWithUnicode, target), /verify private staging access/);
  writeState({ [target]: { owner: USER_SID, dacl: `D:PAI(A;;FA;;;${USER_SID})` } });
  assert.throws(() => applyWindowsAcl(targetWithUnicode, target, { acl: `D:${parentInherited}`, winOwner: OTHER_SID }), /belongs to another owner/);
  writeState({ [target]: { owner: USER_SID, dacl: `D:PAI(A;;FA;;;${USER_SID})` } }, "drift-parent");
  assert.throws(() => applyWindowsAcl(targetWithUnicode, target, { acl: `D:${parentInherited}`, winOwner: USER_SID }), /could not verify preserved/);

  // 4. Transport fallback: ffi startup crash in auto mode falls back cleanly to powershell backend.
  settingsAclOps.closeWindowsHelper();
  settingsAclOps.windowsBackend = "auto";
  writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "ffi-crash");
  const readAfterFallback = settingsAclOps.readWindowsSecurity([target])[0];
  assert.equal(readAfterFallback.owner, USER_SID);

  // 5. Constrained Language Mode (CLM): persistent PowerShell emits CLM and exits immediately, switching reads to
  // the CLM-safe one-shot Get-Acl reader and lock/reset/pure-inherited writes to icacls without /L while refusing
  // custom explicit ACLs with a clear Constrained Language Mode message.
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
    settingsAclOps.windowsBackend = "powershell";
    settingsAclOps.windowsClmRead = (targets: string[]) => ({
      file: process.execPath,
      args: [clmReadScript],
      env: { ...process.env, PACKDECK_SECURITY_PATHS: targets.join("\n") },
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

  // 6. Protocol mismatch tears down the helper cleanly, and hung helper times out and kills its child PID.
  settingsAclOps.closeWindowsHelper();
  settingsAclOps.windowsBackend = "powershell";
  writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "bad-protocol");
  assert.throws(() => settingsAclOps.readWindowsSecurity([target]), /protocol mismatch/);

  const pidFile = path.join(dir, "hung.pid");
  settingsAclOps.closeWindowsHelper();
  // Warm the helper with a normal read first so the child PID is definitely live before injecting a hang.
  writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "normal", pidFile);
  assert.equal(settingsAclOps.readWindowsSecurity([target])[0].owner, USER_SID);
  const hungPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(hungPid) && hungPid > 0);
  settingsAclOps.timeoutMs = 200;
  writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "hang", pidFile);
  assert.throws(() => settingsAclOps.readWindowsSecurity([target]), /timed out/);
  let alive = true;
  for (let i = 0; i < 40; i++) {
    try { process.kill(hungPid, 0); } catch { alive = false; break; }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(alive, false, `hung helper pid ${hungPid} survived timeout cleanup`);

  // Helper recovers cleanly on the very next call after a timeout.
  settingsAclOps.timeoutMs = origTimeout;
  writeState({ [target]: { owner: USER_SID, dacl: `D:${parentInherited}` } }, "normal");
  assert.equal(settingsAclOps.readWindowsSecurity([target])[0].owner, USER_SID);
});

test("real Windows NTFS ACLs stay intact across switches, restore, rollback, durable recovery, and new files on both backends", {
  skip: process.platform !== "win32" && "only Windows has NTFS access lists",
}, (t) => {
  const sid = settingsAclOps.currentWindowsSid();
  const [major, minor] = process.versions.node.split(".").map(Number);
  const backends: WindowsSecurityBackendKind[] = major > 26 || (major === 26 && minor >= 1) ? ["ffi", "powershell"] : ["powershell"];

  const icacls = (args: string[]) => {
    const res = spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), args, { encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, `icacls ${args.join(" ")} failed: ${res.stderr} ${res.stdout}`);
  };

  for (const backend of backends) {
    settingsAclOps.closeWindowsHelper();
    settingsAclOps.windowsBackend = backend;
    t.after(() => {
      settingsAclOps.windowsBackend = "auto";
      settingsAclOps.closeWindowsHelper();
    });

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
      { label: "explicit deny + inherited", setup: (f: string) => { icacls([f, "/reset", "/q"]); icacls([f, "/deny", "*S-1-5-32-545:(W)", "/q"]); } },
    ];

    for (const variant of aclVariants) {
      variant.setup(claude);
      variant.setup(codex);
      const claudeBefore = settingsAclOps.readWindowsSecurity([claude])[0];
      const codexBefore = settingsAclOps.readWindowsSecurity([codex])[0];

      engine.on("Daily");
      assert.equal(JSON.parse(fs.readFileSync(claude, "utf8")).enabledPlugins["pd-daily@packdeck"], true, `${backend}/${variant.label}: claude on`);
      assert.match(fs.readFileSync(codex, "utf8"), /enabled = true/, `${backend}/${variant.label}: codex on`);
      const claudeOn = settingsAclOps.readWindowsSecurity([claude])[0];
      const codexOn = settingsAclOps.readWindowsSecurity([codex])[0];
      assert.equal(sameWindowsDacl(claudeOn.dacl, claudeBefore.dacl), true, `${backend}/${variant.label}: claude DACL on`);
      assert.equal(sameWindowsDacl(codexOn.dacl, codexBefore.dacl), true, `${backend}/${variant.label}: codex DACL on`);

      engine.off("Daily");
      assert.equal(JSON.parse(fs.readFileSync(claude, "utf8")).enabledPlugins["pd-daily@packdeck"], false, `${backend}/${variant.label}: claude off`);
      assert.match(fs.readFileSync(codex, "utf8"), /enabled = false/, `${backend}/${variant.label}: codex off`);
      const claudeOff = settingsAclOps.readWindowsSecurity([claude])[0];
      const codexOff = settingsAclOps.readWindowsSecurity([codex])[0];
      assert.equal(sameWindowsDacl(claudeOff.dacl, claudeBefore.dacl), true, `${backend}/${variant.label}: claude DACL off`);
      assert.equal(sameWindowsDacl(codexOff.dacl, codexBefore.dacl), true, `${backend}/${variant.label}: codex DACL off`);

      // Direct switch rollback on read-only Codex restores Claude with its DACL intact (verifying expectedAccess across AI normalization).
      fs.chmodSync(codex, 0o444);
      try {
        assert.throws(() => engine.on("Daily"), /EACCES|EPERM/, `${backend}/${variant.label}: read-only codex must refuse`);
      } finally {
        fs.chmodSync(codex, 0o666);
      }
      assert.equal(JSON.parse(fs.readFileSync(claude, "utf8")).enabledPlugins["pd-daily@packdeck"], false, `${backend}/${variant.label}: claude rolled back`);
      assert.equal(sameWindowsDacl(settingsAclOps.readWindowsSecurity([claude])[0].dacl, claudeBefore.dacl), true, `${backend}/${variant.label}: claude DACL after rollback`);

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
      assert.equal(sameWindowsDacl(settingsAclOps.readWindowsSecurity([claude])[0].dacl, claudeBefore.dacl), true, `${backend}/${variant.label}: durable rollback DACL`);

      engine.restore();
      assert.equal(fs.readFileSync(claude, "utf8"), '{"theme":"dark"}\n');
      assert.equal(fs.readFileSync(codex, "utf8"), 'model = "gpt-5"\n');
      assert.equal(sameWindowsDacl(settingsAclOps.readWindowsSecurity([claude])[0].dacl, claudeBefore.dacl), true, `${backend}/${variant.label}: claude DACL restore`);
      assert.equal(sameWindowsDacl(settingsAclOps.readWindowsSecurity([codex])[0].dacl, codexBefore.dacl), true, `${backend}/${variant.label}: codex DACL restore`);
    }

    // Post-publication tightening must cause durable recovery to refuse widening back.
    icacls([claude, "/reset", "/q"]);
    const beforeTightenDigest = writeDigest(claude);
    assert.throws(() => {
      withPluginWrites(
        homes.packdeck,
        () => {
          atomicWriteSettings(claude, '{"theme":"dark","tightened":true}\n');
          icacls([claude, "/inheritance:r", "/grant:r", `*${sid}:(F)`, "/q"]);
          throw new Error("abort after tighten");
        },
        [[claude, beforeTightenDigest]],
      );
    }, /changed permissions, owner, or access rules/);
    assert.equal(isWindowsOwnerOnlyProtectedSddl(settingsAclOps.readWindowsSecurity([claude])[0].dacl, sid), true);
    assert.throws(() => recoverPluginWrites(homes.packdeck), /changed permissions, owner, or access rules/);
    fs.rmSync(path.join(homes.packdeck, ".plugin-write.json"), { force: true });

    // Brand-new settings file resets to unprotected inherited rules.
    const freshFile = path.join(homes.claude, "fresh-settings.json");
    atomicWriteSettings(freshFile, '{"fresh":true}\n');
    assert.equal(parseWindowsDacl(settingsAclOps.readWindowsSecurity([freshFile])[0].dacl)?.isProtected, false);
  }
});
