// Intent, from docs/agent-commands.md: an agent command counts as finished only once everything it started has
// stopped, a time limit stops all of it, and Packdeck stops with an error when it cannot confirm that. On Node.js 26.1
// or newer the launcher and the leftover check are Node.js scripts that call Windows through node:ffi. Here the real
// scripts run against a simulated Windows, in every order of events up to the bounds below, on every platform; the
// Windows-only tests run them against Windows.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { quoteWindowsArgument } from "../src/engine.ts";
import { candidateNode, jobLauncher, jobState, nodeCheck, nodeLauncher, POWERSHELL_LIMITED } from "../src/windows-job.ts";

class Exit extends Error {
  code: number;
  constructor(code: number) {
    super("exit");
    this.code = code;
  }
}

const compiled = (script: string) => new Function("require", "process", "performance", "Atomics", script) as (...world: unknown[]) => void;
const launch = compiled(nodeLauncher);
const check = compiled(nodeCheck);

const NEVER = Infinity;
// Each names one Windows call, or one file write, that fails.
const failures = ["none", "CreateJobObjectW", "SetInformationJobObject", "CreateProcessW", "AssignProcessToJobObject", "AssignProcessToJobObject and TerminateProcess", "started", "ResumeThread", "GetExitCodeProcess", "QueryInformationJobObject", "TerminateJobObject", "result"] as const;

interface Case {
  // Milliseconds after the command is let run at which it exits, and at which the program it leaves behind does.
  exits: number;
  child: number | null;
  limit: number;
  // Milliseconds after the launcher starts; before 0 means the cancel was already there.
  cancel: number | null;
  endWithCommand: boolean;
  // Whether what TerminateJobObject ends is ever seen gone.
  drains: boolean;
  fails: (typeof failures)[number];
}

// Runs the launcher in a simulated Windows and returns what truly happened there, never what the launcher believed.
function simulate(given: Case) {
  let now = 0;
  let terminated = false;
  let killOnClose = false;
  let assigned = false;
  let created = false;
  let killedAlone = false;
  let resumedAt: number | null = null;
  let startedWritten = false;
  let resultFailed = false;
  let result: string | undefined;
  let aliveAtResult = false;
  let environment: Record<string, string | undefined> = {};
  const problems: string[] = [];
  const fails = (name: string) => given.fails.split(" and ").includes(name);
  const cancelled = () => given.cancel !== null && now >= given.cancel;
  // A launcher that never ends would otherwise hang the test rather than fail it.
  const pass = (ms: number) => {
    now += ms;
    if (now > 60_000) throw new Exit(NEVER);
  };
  const ended = () => terminated && given.drains;
  const commandAlive = () => created && !killedAlone && !ended() && (resumedAt === null || now < resumedAt + given.exits);
  // The program left behind starts with the command and joins its job.
  const childAlive = () => given.child !== null && resumedAt !== null && !ended() && now < resumedAt + given.child;
  const alive = () => commandAlive() || childAlive();
  const env: Record<string, string> = {
    PACKDECK_JOB_LINE: "agent.exe go",
    PACKDECK_JOB_LIMIT: String(given.limit),
    PACKDECK_JOB_NAME: "Local\\packdeck-1",
    PACKDECK_JOB_RESULT: "record/result",
    PACKDECK_JOB_ASIDE: JSON.stringify({ NODE_OPTIONS: "--agent" }),
    ...(given.cancel === null ? {} : { PACKDECK_JOB_CANCEL: "record/cancel" }),
    ...(given.endWithCommand ? { PACKDECK_JOB_END_WITH_COMMAND: "1" } : {}),
  };
  const functions = {
    CreateJobObjectW: () => (fails("CreateJobObjectW") ? 0n : 1n),
    SetInformationJobObject(_job: bigint, kind: number, limits: Buffer) {
      if (fails("SetInformationJobObject")) return 0;
      killOnClose = kind === 9 && limits.readUInt32LE(16) === 0x2000;
      return 1;
    },
    CreateProcessW(_file: null, line: Buffer, _a: null, _b: null, _inherit: number, flags: number, _env: null, _dir: null, _startup: Buffer, info: Buffer) {
      assert.equal(line.toString("utf16le"), "agent.exe go\0");
      if (fails("CreateProcessW")) return 0;
      if (flags !== 4) problems.push("the command was not created suspended");
      if (!killOnClose) problems.push("a stopped launcher would leave the job running");
      created = true;
      environment = { ...env };
      info.writeBigUInt64LE(2n, 0);
      info.writeBigUInt64LE(3n, 8);
      return 1;
    },
    AssignProcessToJobObject() {
      if (fails("AssignProcessToJobObject")) return 0;
      assigned = true;
      return 1;
    },
    ResumeThread() {
      if (fails("ResumeThread")) return 0xffffffff;
      if (!assigned) problems.push("the command ran outside the job");
      if (!startedWritten) problems.push("the command ran before a later Packdeck could tell");
      resumedAt = now;
      return 1;
    },
    WaitForSingleObject(_handle: bigint, ms: number) {
      const until = now + ms;
      while (now < until && commandAlive()) pass(25);
      return commandAlive() ? 0x102 : 0;
    },
    GetExitCodeProcess(_process: bigint, status: Buffer) {
      if (fails("GetExitCodeProcess")) return 0;
      status.writeUInt32LE(7);
      return 1;
    },
    QueryInformationJobObject(_job: bigint, kind: number, accounting: Buffer) {
      if (fails("QueryInformationJobObject")) return 0;
      assert.equal(kind, 1);
      accounting.writeUInt32LE(Number(commandAlive()) + Number(childAlive()), 40);
      return 1;
    },
    TerminateJobObject() {
      if (fails("TerminateJobObject")) return 0;
      terminated = true;
      return 1;
    },
    TerminateProcess() {
      if (fails("TerminateProcess")) return 0;
      if (resumedAt !== null) problems.push("the command was ended without what it started");
      killedAlone = true;
      return 1;
    },
    GetStdHandle: () => 4n,
    SetHandleInformation: () => 1,
    ProcessIdToSessionId(_pid: number, session: Buffer) {
      session.writeUInt32LE(1);
      return 1;
    },
    FormatMessageW: () => 0,
    GetLastError: () => 5,
  };
  const files = {
    existsSync: () => cancelled(),
    writeSync: () => 0,
    writeFileSync(file: string, text: string) {
      if (path.basename(file) === "started") {
        if (fails("started")) throw new Error("ENOENT");
        startedWritten = true;
        return;
      }
      // Only the first try fails, so a second, different answer would get through.
      if (fails("result") && !resultFailed) {
        resultFailed = true;
        throw new Error("ENOSPC");
      }
      result = text;
      aliveAtResult = alive();
    },
  };
  const modules: Record<string, unknown> = { "node:ffi": { dlopen: () => ({ functions }) }, "node:fs": files, "node:path": path };
  let code = 1;
  try {
    launch((name: string) => modules[name], { env, pid: 1, exit: (value: number) => { throw new Exit(value); } }, { now: () => now }, { wait: (_a: unknown, _b: number, _c: number, ms: number) => pass(ms) });
  } catch (error) {
    // An error the launcher does not catch ends Node.js with code 1.
    code = error instanceof Exit ? error.code : 1;
  }
  return { result, code, problems, aliveAtResult, created, ran: resumedAt !== null, startedWritten, endedAt: now, exitedAlone: resumedAt !== null && resumedAt + given.exits <= now, environment };
}

test("the Node.js launcher reports an end only once nothing the command started is left, in every order of exits, limits, cancels and failures", () => {
  let cases = 0;
  const seen = new Set<string>();
  for (const exits of [0, 25, 100, NEVER]) for (const child of [null, 50, 175, NEVER]) for (const limit of [75, 200, 0xfffffffe]) for (const cancel of [null, -1, 0, 50, 125]) {
    // Without either, a command that never ends has nothing to end it.
    if (limit === 0xfffffffe && cancel === null && (exits === NEVER || child === NEVER)) continue;
    for (const endWithCommand of [false, true]) for (const drains of [true, false]) for (const fails of failures) {
      const given: Case = { exits, child, limit, cancel, endWithCommand, drains, fails };
      const about = JSON.stringify(given, (_key, value) => (value === NEVER ? "never" : value));
      const got = simulate(given);
      cases += 1;
      seen.add(String(got.result));
      assert.deepEqual(got.problems, [], about);
      assert.ok([undefined, "exited", "stopped", "not-started"].includes(got.result), about);
      if (got.result !== undefined) assert.equal(got.aliveAtResult, false, `something still ran when the launcher said "${got.result}": ${about}`);
      if (got.result === "not-started") assert.equal(got.ran, false, `the command ran: ${about}`);
      if (got.result === "exited" || got.result === "stopped") assert.equal(got.ran, true, `the command never ran: ${about}`);
      if (got.result === "exited") {
        assert.equal(got.exitedAlone, true, `the command had not ended: ${about}`);
        assert.equal(got.code, fails === "GetExitCodeProcess" ? 1 : 7, about);
      }
      // Packdeck may hear nothing only when Windows, or the disk, refused what would have told it.
      if (got.result === undefined) assert.ok(!drains || fails !== "none", `no answer: ${about}`);
      if (cancel !== null && cancel < 0) assert.equal(got.ran, false, `a command cancelled before it started ran: ${about}`);
      // The limit, one 50 ms look at the job, and ten seconds to see it end.
      const stop = Math.min(limit, cancel === null ? NEVER : Math.max(cancel, 0));
      assert.ok(got.endedAt <= stop + 50 + 10_050, `the launcher went on past its limit: ${about}`);
      if (got.created) {
        assert.equal(got.environment.NODE_OPTIONS, "--agent", "the command gets the variables kept from the launcher");
        assert.deepEqual(Object.keys(got.environment).filter((name) => name.startsWith("PACKDECK_JOB_")), [], "the command gets none of the launcher's controls");
      }
    }
  }
  assert.deepEqual([...seen].sort(), ["exited", "not-started", "stopped", "undefined"], "the orders reached every ending");
  // 233 orders of events, each with both ways to end, both ways to drain and every failure.
  assert.equal(cases, 233 * 2 * 2 * failures.length);
});

test("the Node.js leftover check says a job is gone only when Windows says so three times and could look in this session", () => {
  // What one look finds: a handle, no such job, access refused, or a last error something else wrote over.
  const looks = [{ job: 9n, error: 0 }, { job: 0n, error: 2 }, { job: 0n, error: 5 }, { job: 0n, error: 0x20000000 }];
  for (const session of ["", "1", "2"]) for (const first of looks) for (const second of looks) for (const third of looks) {
    const answers = [first, second, third];
    let look = 0;
    let error = 0;
    let code: number | undefined;
    const functions = {
      ProcessIdToSessionId: (_pid: number, own: Buffer) => own.writeUInt32LE(1),
      SetLastError: (value: number) => { error = value; },
      OpenJobObjectW(_access: number, _inherit: number, name: Buffer) {
        assert.equal(name.toString("utf16le"), "Local\\packdeck-1\0");
        const answer = answers[look++];
        if (!answer.job) error = answer.error;
        return answer.job;
      },
      GetLastError: () => error,
    };
    const process = { env: { PACKDECK_JOB_NAME: "Local\\packdeck-1", PACKDECK_JOB_SESSION: session }, pid: 1, exit: (value: number) => { code = value; } };
    check(() => ({ dlopen: () => ({ functions }) }), process, performance, Atomics);
    const gone = session !== "2" && answers.every((answer) => answer.job === 0n && answer.error === 2);
    assert.equal(code, gone ? 0 : 1, JSON.stringify({ session, errors: answers.map((answer) => answer.error) }));
  }
});

// Intent: Node.js 26.1 is the first with node:ffi, older versions keep the PowerShell scripts, and the desktop app,
// whose own Node.js has no node:ffi, uses the copy it carries.
test("the launcher runs on Node.js 26.1 or newer, on the desktop app's own copy, and otherwise on PowerShell", () => {
  const versions = (node: string, electron?: string) => ({ node, ...(electron ? { electron } : {}) }) as NodeJS.ProcessVersions;
  const own = "/usr/bin/node";
  for (const [node, expected] of [["22.18.0", null], ["24.23.0", null], ["26.0.9", null], ["26.1.0", own], ["26.15.1", own], ["27.0.0", own]] as const) {
    assert.equal(candidateNode(versions(node), own, undefined), expected, node);
  }
  assert.equal(candidateNode(versions("26.15.1", "46.0.0"), "Packdeck.exe", "resources"), path.join("resources", "node", "node.exe"));
  assert.equal(candidateNode(versions("26.15.1", "46.0.0"), "Packdeck.exe", undefined), null);
  const job = { line: "agent.exe", limitMs: 0xffffffff, name: "Local\\packdeck-1", result: "result" };
  const old = jobLauncher({ NODE_OPTIONS: "--agent" }, job, null);
  assert.match(old.file, /powershell\.exe$/);
  assert.equal(old.env.NODE_OPTIONS, "--agent");
  const current = jobLauncher({ NODE_OPTIONS: "--agent", node_extra_ca_certs: "ca.pem" }, job, own);
  assert.equal(current.file, own);
  assert.deepEqual([current.env.NODE_OPTIONS, current.env.node_extra_ca_certs], [undefined, undefined], "variables that change Node.js do not reach the launcher itself");
  // To Windows, 0xFFFFFFFF is no limit at all.
  for (const { env } of [old, current]) assert.equal(env.PACKDECK_JOB_LIMIT, String(0xfffffffe));
});

const windows = process.platform === "win32";
const here = candidateNode(process.versions, process.execPath, undefined);

// Both launchers against Windows itself, as far as this Node.js has them.
for (const [name, node] of [["PowerShell", null], ["Node.js", here]] as const) {
  test(`the ${name} launcher waits for what the command left running, stops it at the limit, and its job is then gone`, { skip: (!windows && "job objects exist only on Windows") || (name === "Node.js" && !here && "this Node.js has no node:ffi"), timeout: 120_000 }, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck job test-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const late = path.join(root, "late");
    const leaves = (ms: number) => [process.execPath, "-e", "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => require(\"node:fs\").writeFileSync(process.argv[1], \"late\"), Number(process.argv[2]))', process.argv[1], process.argv[2]], { detached: true, stdio: 'ignore' }).unref(); process.exitCode = 7", late, String(ms)];
    const run = (command: string[], limitMs: number) => {
      const record = fs.mkdtempSync(path.join(root, "record-"));
      const job = `Local\\packdeck-${crypto.randomUUID()}`;
      const launcher = jobLauncher(process.env, { line: command.map(quoteWindowsArgument).join(" "), limitMs, name: job, result: path.join(record, "result") }, node);
      const { status, stderr } = spawnSync(launcher.file, launcher.args, { env: launcher.env, encoding: "utf8" });
      const read = (file: string) => (fs.existsSync(path.join(record, file)) ? fs.readFileSync(path.join(record, file), "utf8") : null);
      return { status, stderr, result: read("result"), state: jobState(job, read("started") ?? "", node) };
    };
    const waited = run(leaves(1_500), 60_000);
    assert.deepEqual([waited.result, waited.status, waited.state], ["exited", 7, "gone"], waited.stderr);
    assert.equal(fs.readFileSync(late, "utf8"), "late", "the launcher waited for the program the command left");
    fs.rmSync(late);
    const stopped = run(leaves(60_000), 5_000);
    assert.deepEqual([stopped.result, stopped.state], ["stopped", "gone"], stopped.stderr);
    assert.equal(fs.existsSync(late), false);
    const missing = run([path.join(root, "no such agent.exe")], 60_000);
    assert.equal(missing.result, "not-started");
    assert.match(missing.stderr, /^Could not start .*no such agent\.exe/);
  });
}

// Intent: where Windows limits PowerShell, Packdeck checks before it runs a command and records that nothing started.
// The limit is set inside the one PowerShell that runs the launcher, as Windows would set it before the script begins.
test("a PowerShell limited to Constrained Language Mode says so and starts nothing", { skip: !windows && "only Windows has Windows PowerShell", timeout: 60_000 }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck limited test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ran = path.join(root, "ran");
  const result = path.join(root, "result");
  const line = [process.execPath, "-e", "require('node:fs').writeFileSync(process.argv[1], '')", ran].map(quoteWindowsArgument).join(" ");
  // PowerShell 7 passes on a module path whose first folder holds its own copies, which Windows PowerShell finds but cannot load.
  const modules = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck modules test-"));
  t.after(() => fs.rmSync(modules, { recursive: true, force: true }));
  fs.mkdirSync(path.join(modules, "Microsoft.PowerShell.Management"));
  fs.writeFileSync(path.join(modules, "Microsoft.PowerShell.Management", "Microsoft.PowerShell.Management.psd1"), "@{ GUID = 'eefcb906-b326-4e99-9f54-8b4bb6ef3c6d'; ModuleVersion = '7.0.0.0'; CompatiblePSEditions = @('Core'); PowerShellVersion = '7.0'; CmdletsToExport = @('Set-Content') }");
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH")), PSModulePath: modules };
  const launcher = jobLauncher(env, { line, limitMs: 20_000, name: `Local\\packdeck-${crypto.randomUUID()}`, result }, null);
  const script = Buffer.from(launcher.args.pop()!, "base64").toString("utf16le");
  const limited = Buffer.from(`$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n${script}`, "utf16le").toString("base64");
  const { stderr } = spawnSync(launcher.file, [...launcher.args, limited], { env: launcher.env, encoding: "utf8" });
  assert.equal(fs.readFileSync(result, "utf8"), POWERSHELL_LIMITED, stderr);
  assert.deepEqual(fs.readdirSync(root), ["result"], "the command never ran");
});
