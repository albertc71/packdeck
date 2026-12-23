// Intent: on Windows every owner-and-access check of Packdeck's private files reads the file's owner and access
// list as it stands, but a PowerShell start for each check made serial test runs take hours. One PowerShell per
// process now answers check after check. These tests hold the reader to what the per-check starts gave: each request
// is answered by the program, in order, from what it reads then, and takes only the answer bearing its own number; a
// failure, a stop, a time limit or a cancel gives no answer; a request never reaches the program as code; and the
// program neither keeps Packdeck running nor outlives it.
import assert from "node:assert/strict";
import child, { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { READER_IDLE_MS } from "../src/accounts.ts";
import { descriptorReader } from "../src/descriptor-reader.ts";

const standIn = path.join(import.meta.dirname, "descriptor-stand-in.mjs");
const readerModule = pathToFileURL(path.join(import.meta.dirname, "..", "src", "descriptor-reader.ts")).href;

function scratch(t: import("node:test").TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-reader-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const record = path.join(root, "record.jsonl");
  const command = () => ({ file: process.execPath, args: [standIn], env: { ...process.env, STAND_IN_RECORD: record } });
  const recorded = () => fs.existsSync(record) ? fs.readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number; args?: string[]; line?: string }) : [];
  return { root, command, recorded };
}

// Every program the reader starts from here on, so a test can drive the output of one the reader has stopped.
function started(t: import("node:test").TestContext): ChildProcess[] {
  const programs: ChildProcess[] = [];
  const start = child.spawn;
  child.spawn = function (this: unknown, ...args: Parameters<typeof start>) {
    const program = start.apply(this, args);
    programs.push(program);
    return program;
  } as typeof start;
  syncBuiltinESMExports();
  t.after(() => {
    child.spawn = start;
    syncBuiltinESMExports();
  });
  return programs;
}

// The pid of the stand-in that gave an answer; anything but an answer fails the test.
function answerPid(answer: string | null): number {
  const pid = Number(/^O:(\d+)\|/.exec(answer ?? "")?.[1]);
  assert.ok(Number.isSafeInteger(pid) && pid > 0, `an answer from the stand-in, not ${JSON.stringify(answer)}`);
  return pid;
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};
async function gone(pid: number, within: number): Promise<boolean> {
  for (const until = Date.now() + within; Date.now() < until; await new Promise((resolve) => setTimeout(resolve, 50))) {
    if (!alive(pid)) return true;
  }
  return !alive(pid);
}

// Runs a script in a Node process of its own and gives its exit code, its first output and how long after that output
// it exited, so a slow start cannot fail a test of how soon it ends.
async function runScript(root: string, lines: string[], args: string[] = []) {
  const script = path.join(fs.mkdtempSync(path.join(root, "script-")), "reads.mts");
  fs.writeFileSync(script, lines.join("\n"));
  const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "inherit"] });
  let output = "";
  let printed = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    printed ||= performance.now();
    output += chunk;
  });
  const [code] = await once(child, "close");
  return { code, output: output.trim(), endedAfter: performance.now() - printed };
}

test("one program answers every request with its own lines, in order, and a request reaches it only as a numbered line of ASCII JSON", async (t) => {
  const { command, recorded } = scratch(t);
  const reader = descriptorReader(command, { timeoutMs: 60_000, idleMs: 60_000 });
  t.after(() => reader.close());
  const requests = ["File|C:\\one.json", "Directory|C:\\two\nFile|C:\\two\\three.json", "File|C:\\Ünïcødé 名前 a'$(whoami)`b\\c.json"];
  const answers = await Promise.all(requests.map((request) => reader.read(request)));
  const pid = answerPid(answers[0]);
  assert.deepEqual(answers, requests.map((request) => request.split("\n").map((item) => `O:${pid}|${item}`).join("\n")));
  assert.equal(await reader.read("File|C:\\four.json"), `O:${pid}|File|C:\\four.json`, "a later request goes to the same program");
  const lines = recorded();
  assert.deepEqual(lines.filter((entry) => entry.args).map((entry) => entry.args), [[]], "one program started, with no request in its arguments");
  const sent = lines.filter((entry) => entry.line !== undefined).map((entry) => entry.line!);
  assert.deepEqual(sent.map((line) => JSON.parse(line)), [...requests, "File|C:\\four.json"].map((text, index) => ({ id: index + 1, text })));
  // Windows PowerShell reads its input in the PC's own code page, which would change any other character.
  for (const line of sent) assert.match(line, /^[\x20-\x7e]+$/);
});

test("a failed answer gives nothing, and the same program answers the next request with only its own lines", async (t) => {
  const { command } = scratch(t);
  const reader = descriptorReader(command, { timeoutMs: 60_000, idleMs: 60_000 });
  t.after(() => reader.close());
  const pid = answerPid(await reader.read("File|C:\\before.json"));
  assert.equal(await reader.read("fail"), null);
  assert.equal(await reader.read("File|C:\\after.json"), `O:${pid}|File|C:\\after.json`);
});

test("a program that stops answering is stopped after the time limit, failing every request waiting on it", async (t) => {
  const { command, recorded } = scratch(t);
  const reader = descriptorReader(command, { timeoutMs: 1_000, idleMs: 60_000 });
  t.after(() => reader.close());
  const asked = performance.now();
  // Whether or not the program has started by the limit, neither request gets an answer.
  assert.deepEqual(await Promise.all([reader.read("hang"), reader.read("File|C:\\behind.json")]), [null, null]);
  // Node may fire a timer up to a millisecond before this clock reads its delay.
  assert.ok(performance.now() - asked >= 990, "no request failed before the time limit");
  for (const { pid } of recorded().filter((entry) => entry.args)) assert.ok(await gone(pid, 10_000), "the stopped program has ended");
});

test("a program that ends part way through an answer fails that request, and the next request gets only its own answer from another", async (t) => {
  const { command } = scratch(t);
  const reader = descriptorReader(command, { timeoutMs: 60_000, idleMs: 60_000 });
  t.after(() => reader.close());
  const first = answerPid(await reader.read("File|C:\\before.json"));
  const asked = performance.now();
  assert.equal(await reader.read("exit"), null);
  assert.ok(performance.now() - asked < 10_000, "the end, not the minute's time limit, failed the request");
  const answer = await reader.read("File|C:\\after.json");
  const second = answerPid(answer);
  assert.notEqual(second, first);
  assert.equal(answer, `O:${second}|File|C:\\after.json`);
});

test("an answer bearing another request's number stops the program, failing every request waiting on it", async (t) => {
  const { command } = scratch(t);
  const reader = descriptorReader(command, { timeoutMs: 60_000, idleMs: 60_000 });
  t.after(() => reader.close());
  const first = answerPid(await reader.read("File|C:\\before.json"));
  // The program answers the first request twice; the second answer, and every answer after it, is out of step.
  assert.deepEqual(await Promise.all([reader.read("extra"), reader.read("File|C:\\second.json"), reader.read("File|C:\\third.json")]), ["", null, null]);
  assert.ok(await gone(first, 10_000), "the program out of step with its requests has ended");
  const answer = await reader.read("File|C:\\after.json");
  const second = answerPid(answer);
  assert.notEqual(second, first);
  assert.equal(answer, `O:${second}|File|C:\\after.json`);
  // An answer numbered for the next request, given before that request's own.
  assert.deepEqual(await Promise.all([reader.read("wrong"), reader.read("File|C:\\next.json")]), [null, null]);
  assert.ok(await gone(second, 10_000));
});

test("a cancelled request gives nothing at once, and its late answer goes to no other request", async (t) => {
  const { command } = scratch(t);
  const reader = descriptorReader(command, { timeoutMs: 60_000, idleMs: 60_000 });
  t.after(() => reader.close());
  const pid = answerPid(await reader.read("File|C:\\warm.json"));
  const cancelled = new AbortController();
  const slow = reader.read("slow|C:\\cancelled.json", cancelled.signal);
  const next = reader.read("File|C:\\next.json");
  cancelled.abort();
  assert.equal(await slow, null);
  assert.equal(await next, `O:${pid}|File|C:\\next.json`);
  assert.equal(await reader.read("File|C:\\cancelled-first.json", AbortSignal.abort()), null);
  assert.equal(await reader.read("File|C:\\last.json"), `O:${pid}|File|C:\\last.json`);
  // A cancelled request answered with the number of the request behind it: had the cancel taken it out of line, that
  // answer would have gone to the request behind.
  const misnumbered = new AbortController();
  const wrong = reader.read("wrong", misnumbered.signal);
  const behind = reader.read("File|C:\\behind.json");
  misnumbered.abort();
  assert.deepEqual(await Promise.all([wrong, behind]), [null, null]);
  assert.ok(await gone(pid, 10_000), "the program out of step with its requests has ended");
});

test("a stopped program's late output goes to no later request", async (t) => {
  const { command } = scratch(t);
  const programs = started(t);
  const reader = descriptorReader(command, { timeoutMs: 60_000, idleMs: 60_000 });
  t.after(() => reader.close());
  const cancelled = new AbortController();
  const stopped = reader.read("hang", cancelled.signal);
  cancelled.abort();
  assert.equal(await stopped, null);
  const next = reader.read("File|C:\\next.json");
  assert.equal(programs.length, 2, "the next request started another program");
  // Output the stopped program still had on its way arrives while the next program reads: a line, then an answer
  // numbered for the next request.
  programs[0].stdout!.emit("data", "O:stale|C:\\next.json\nEND 2\n");
  const answer = await next;
  assert.equal(answer, `O:${answerPid(answer)}|File|C:\\next.json`);
});

test("a program left with only cancelled requests is stopped at once, and the next request starts another", async (t) => {
  const { command } = scratch(t);
  const reader = descriptorReader(command, { timeoutMs: 60_000, idleMs: 60_000 });
  t.after(() => reader.close());
  const first = answerPid(await reader.read("File|C:\\warm.json"));
  const cancelled = new AbortController();
  const hung = reader.read("hang", cancelled.signal);
  cancelled.abort();
  assert.equal(await hung, null);
  // Well inside the minute the request's time limit would have taken.
  assert.ok(await gone(first, 5_000), "the program nobody waits on has ended");
  // A live request answered while a cancelled one waits behind it: that answer ends the last live wait.
  const live = reader.read("slow|C:\\live.json");
  const behind = new AbortController();
  const hungBehind = reader.read("hang", behind.signal);
  behind.abort();
  assert.equal(await hungBehind, null);
  const answer = await live;
  const second = answerPid(answer);
  assert.notEqual(second, first);
  assert.equal(answer, `O:${second}|slow|C:\\live.json`);
  assert.ok(await gone(second, 5_000), "the program left with only a cancelled request has ended");
  const third = answerPid(await reader.read("File|C:\\after.json"));
  assert.ok(third !== first && third !== second);
});

test("a program idle for the idle limit ends, and the next request starts another", async (t) => {
  const { command } = scratch(t);
  const reader = descriptorReader(command, { timeoutMs: 60_000, idleMs: 300 });
  t.after(() => reader.close());
  const first = answerPid(await reader.read("File|C:\\one.json"));
  assert.ok(await gone(first, 10_000), "the idle program has ended");
  const second = answerPid(await reader.read("File|C:\\two.json"));
  assert.notEqual(second, first);
});

test("a program that cannot start fails the request", async (t) => {
  const { root } = scratch(t);
  const reader = descriptorReader(() => ({ file: path.join(root, "no-such-program"), args: [], env: {} }), { timeoutMs: 60_000, idleMs: 60_000 });
  t.after(() => reader.close());
  assert.equal(await reader.read("File|C:\\one.json"), null);
});

test("a broken output pipe fails the request waiting on it without ending the process, and the next request starts another program", async (t) => {
  const { root, command } = scratch(t);
  // A process of its own, since an unhandled pipe error would end it. The first request is never answered, so only the
  // broken pipe can settle it.
  const { code, output } = await runScript(root, [
    `import child from "node:child_process";`,
    `import { syncBuiltinESMExports } from "node:module";`,
    `const start = child.spawn;`,
    `let breaks = 1;`,
    `child.spawn = function (...args) { const started = start.apply(this, args); if (breaks-- > 0) setImmediate(() => started.stdout.destroy(new Error("broken pipe"))); return started; };`,
    `syncBuiltinESMExports();`,
    `const { descriptorReader } = await import(${JSON.stringify(readerModule)});`,
    `const reader = descriptorReader(() => (${JSON.stringify(command())}), { timeoutMs: 60_000, idleMs: 60_000 });`,
    `const first = await reader.read("hang");`,
    `const second = await reader.read("File|C:\\\\two.json");`,
    `reader.close();`,
    `console.log(JSON.stringify([first, second]));`,
  ]);
  assert.equal(code, 0);
  const [first, second] = JSON.parse(output) as [string | null, string | null];
  assert.equal(first, null);
  assert.equal(second, `O:${answerPid(second)}|File|C:\\two.json`);
});

test("an idle program, or one left with a cancelled request, never keeps its process running, and ends once that process has ended", { timeout: 120_000 }, async (t) => {
  const { root, command } = scratch(t);
  for (const cancelLast of [false, true]) {
    const { code, output, endedAfter } = await runScript(root, [
      `import { descriptorReader } from ${JSON.stringify(readerModule)};`,
      `const reader = descriptorReader(() => (${JSON.stringify(command())}), { timeoutMs: 60_000, idleMs: 60_000 });`,
      `const answer = await reader.read("File|C:\\\\one.json");`,
      `let late = null;`,
      `if (${cancelLast}) { const cancel = new AbortController(); late = reader.read("hang", cancel.signal); cancel.abort(); }`,
      `console.log(JSON.stringify([answer, await late]));`,
    ]);
    assert.equal(code, 0);
    // The idle limit and the cancelled request's time limit are each a minute.
    assert.ok(endedAfter < 10_000, `the process ended while its program waited, ${cancelLast ? "with a cancelled request" : "idle"}`);
    const [answer, late] = JSON.parse(output) as [string, string | null];
    assert.equal(late, null);
    assert.ok(await gone(answerPid(answer), 10_000), "the program ended with its process");
  }
});

// The checks of one process share one PowerShell, which sees an access list changed between two reads, and a process
// with nothing left to do ends at once, long before the reader's idle limit, taking its PowerShell with it. A standard
// account cannot give a file to another account, so the descriptor hook stands in for another owner of the file and
// then of its folder, after the same PowerShell has answered for them.
test("on Windows, private files' checks share one PowerShell, see each access and owner change, and end with their process", { skip: process.platform !== "win32" && "only Windows reads access lists through PowerShell" }, async (t) => {
  const { root } = scratch(t);
  const accountsHome = path.join(root, "accounts");
  const { code, output, endedAfter } = await runScript(root, [
    `import child from "node:child_process";`,
    `import { syncBuiltinESMExports } from "node:module";`,
    `import path from "node:path";`,
    `const starts = [];`,
    `const start = child.spawn;`,
    `child.spawn = function (file, ...rest) { const started = start.call(this, file, ...rest); if (/powershell/i.test(file)) starts.push(started.pid); return started; };`,
    `syncBuiltinESMExports();`,
    `const { openAccounts } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "..", "src", "accounts.ts")).href)});`,
    `const [accountsHome, library] = process.argv.slice(2);`,
    `const foreign = new Set();`,
    `const descriptor = (target, sddl) => foreign.has(target) ? sddl.replace(/^O:S-1-[0-9-]+/, "O:S-1-5-21-1000-1000-1000-1001") : sddl;`,
    `const files = openAccounts(accountsHome, library, { descriptor }).privateFiles("conversations");`,
    `const icacls = path.join(process.env.SystemRoot, "System32", "icacls.exe");`,
    `const folder = path.join(accountsHome, "conversations");`,
    `const file = path.join(folder, "a.json");`,
    `const read = async () => { try { return (await files.read(["a.json"])).map((found) => found.text).join(); } catch (error) { return error.message; } };`,
    `await files.locked(undefined, () => files.write("a.json", "{}"));`,
    `const reads = [await read()];`,
    `child.spawnSync(icacls, [file, "/grant", "*S-1-1-0:(R)", "/q"]);`,
    `reads.push(await read());`,
    `child.spawnSync(icacls, [file, "/remove:g", "*S-1-1-0", "/q"]);`,
    `reads.push(await read());`,
    `for (const owned of [file, folder]) {`,
    `  foreign.add(owned);`,
    `  reads.push(await read());`,
    `  foreign.delete(owned);`,
    `  reads.push(await read());`,
    `}`,
    `console.log(JSON.stringify({ reads, starts }));`,
  ], [accountsHome, path.join(root, "library")]);
  assert.equal(code, 0);
  assert.ok(endedAfter < READER_IDLE_MS / 2, "the process ended while its PowerShell waited for more checks");
  const { reads, starts } = JSON.parse(output) as { reads: string[]; starts: number[] };
  assert.equal(reads.length, 7);
  assert.equal(reads[0], "{}");
  assert.match(reads[1], /^the file .*a\.json can be opened by other accounts/);
  assert.equal(reads[2], "{}");
  assert.match(reads[3], /^the file .*a\.json belongs to another account/);
  assert.equal(reads[4], "{}");
  assert.match(reads[5], /^the conversations folder .* belongs to another account/);
  assert.equal(reads[6], "{}");
  assert.equal(starts.length, 1, "one PowerShell answered every check of the write and the seven reads");
  assert.ok(await gone(starts[0], 10_000), "the PowerShell ended with its process");
});
