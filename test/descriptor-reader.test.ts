// Intent: on Windows every owner-and-access check of Packdeck's private files reads the file's owner and access
// list as it stands, but a PowerShell start for each check made serial test runs take hours. One PowerShell per
// process now answers check after check. These tests hold the reader to what the per-check starts gave: each request
// is answered by the program, in order, from what it reads then; a failure, a stop, a time limit or a cancel gives
// no answer; a request never reaches the program as code; and the program neither keeps Packdeck running nor outlives it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { READER_IDLE_MS } from "../src/accounts.ts";
import { descriptorReader } from "../src/descriptor-reader.ts";

const standIn = path.join(import.meta.dirname, "descriptor-stand-in.mjs");

function scratch(t: import("node:test").TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-reader-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const record = path.join(root, "record.jsonl");
  const command = () => ({ file: process.execPath, args: [standIn], env: { ...process.env, STAND_IN_RECORD: record } });
  const recorded = () => fs.existsSync(record) ? fs.readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number; args?: string[]; line?: string }) : [];
  return { root, command, recorded };
}

const answerPid = (answer: string | null) => Number(/^O:(\d+)\|/.exec(answer ?? "")?.[1]);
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

test("one program answers every request with its own lines, in order, and a request reaches it only as a base64 line", async (t) => {
  const { command, recorded } = scratch(t);
  const reader = descriptorReader(command, { timeoutMs: 60_000, idleMs: 60_000 });
  t.after(() => reader.close());
  const requests = ["File|C:\\one.json", "Directory|C:\\two\nFile|C:\\two\\three.json", "File|C:\\Ünïcødé 名前 a'$(whoami)`b\\c.json"];
  const answers = await Promise.all(requests.map((request) => reader.read(request)));
  const pid = answerPid(answers[0]);
  assert.ok(pid > 0);
  assert.deepEqual(answers, requests.map((request) => request.split("\n").map((item) => `O:${pid}|${item}`).join("\n")));
  assert.equal(answerPid(await reader.read("File|C:\\four.json")), pid, "a later request goes to the same program");
  const lines = recorded();
  assert.deepEqual(lines.filter((entry) => entry.args).map((entry) => entry.args), [[]], "one program started, with no request in its arguments");
  assert.deepEqual(lines.filter((entry) => entry.line !== undefined).map((entry) => entry.line), [...requests, "File|C:\\four.json"].map((request) => Buffer.from(request, "utf8").toString("base64")));
});

test("a failed answer gives nothing, and the same program still answers the next request", async (t) => {
  const { command } = scratch(t);
  const reader = descriptorReader(command, { timeoutMs: 60_000, idleMs: 60_000 });
  t.after(() => reader.close());
  const first = answerPid(await reader.read("File|C:\\before.json"));
  assert.equal(await reader.read("fail"), null);
  assert.equal(answerPid(await reader.read("File|C:\\after.json")), first);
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

test("a program that ends while a request waits fails that request, and the next request starts another", async (t) => {
  const { command } = scratch(t);
  const reader = descriptorReader(command, { timeoutMs: 60_000, idleMs: 60_000 });
  t.after(() => reader.close());
  const first = answerPid(await reader.read("File|C:\\before.json"));
  assert.equal(await reader.read("exit"), null);
  const second = answerPid(await reader.read("File|C:\\after.json"));
  assert.ok(second > 0 && second !== first);
});

test("an answer nobody asked for stops the program, and the next request starts another", async (t) => {
  const { command } = scratch(t);
  const reader = descriptorReader(command, { timeoutMs: 60_000, idleMs: 60_000 });
  t.after(() => reader.close());
  const first = answerPid(await reader.read("File|C:\\before.json"));
  assert.equal(await reader.read("extra"), "");
  assert.ok(await gone(first, 10_000), "the program out of step with its requests has ended");
  const second = answerPid(await reader.read("File|C:\\after.json"));
  assert.ok(second > 0 && second !== first);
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
});

test("a program idle for the idle limit ends, and the next request starts another", async (t) => {
  const { command } = scratch(t);
  const reader = descriptorReader(command, { timeoutMs: 60_000, idleMs: 300 });
  t.after(() => reader.close());
  const first = answerPid(await reader.read("File|C:\\one.json"));
  assert.ok(await gone(first, 10_000), "the idle program has ended");
  const second = answerPid(await reader.read("File|C:\\two.json"));
  assert.ok(second > 0 && second !== first);
});

test("a program that cannot start fails the request", async (t) => {
  const { root } = scratch(t);
  const reader = descriptorReader(() => ({ file: path.join(root, "no-such-program"), args: [], env: {} }), { timeoutMs: 60_000, idleMs: 60_000 });
  t.after(() => reader.close());
  assert.equal(await reader.read("File|C:\\one.json"), null);
});

test("an idle program never keeps its process running, and ends once that process has ended", async (t) => {
  const { root, command } = scratch(t);
  const script = path.join(root, "reads.mts");
  fs.writeFileSync(script, [
    `import { descriptorReader } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "..", "src", "descriptor-reader.ts")).href)};`,
    `const reader = descriptorReader(() => (${JSON.stringify(command())}), { timeoutMs: 60_000, idleMs: 60_000 });`,
    `console.log(await reader.read("File|C:\\\\one.json"));`,
  ].join("\n"));
  const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(child, "exit");
  const [chunk] = await once(child.stdout, "data");
  const answered = performance.now();
  const [code] = await exited;
  assert.equal(code, 0);
  // Measured from the answer, so a slow start cannot fail it; the idle limit is a minute.
  assert.ok(performance.now() - answered < 10_000, "the process ended while its program waited for more requests");
  const pid = answerPid(String(chunk).trim());
  assert.ok(pid > 0);
  assert.ok(await gone(pid, 10_000), "the program ended with its process");
});

// The checks of one process share one PowerShell, which sees an access list changed between two reads, and a process
// with nothing left to do ends at once, long before the reader's idle limit, taking its PowerShell with it.
test("on Windows, private files' checks share one PowerShell, see each access change, and end with their process", { skip: process.platform !== "win32" && "only Windows reads access lists through PowerShell" }, async (t) => {
  const { root } = scratch(t);
  const accountsHome = path.join(root, "accounts");
  const script = path.join(root, "reads.mts");
  fs.writeFileSync(script, [
    `import child from "node:child_process";`,
    `import { syncBuiltinESMExports } from "node:module";`,
    `import path from "node:path";`,
    `const starts = [];`,
    `const start = child.spawn;`,
    `child.spawn = function (file, ...rest) { const started = start.call(this, file, ...rest); if (/powershell/i.test(file)) starts.push(started.pid); return started; };`,
    `syncBuiltinESMExports();`,
    `const { openAccounts } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "..", "src", "accounts.ts")).href)});`,
    `const [accountsHome, library] = process.argv.slice(2);`,
    `const files = openAccounts(accountsHome, library).privateFiles("conversations");`,
    `const icacls = path.join(process.env.SystemRoot, "System32", "icacls.exe");`,
    `const file = path.join(accountsHome, "conversations", "a.json");`,
    `const read = async () => { try { return (await files.read(["a.json"])).map((found) => found.text).join(); } catch (error) { return error.message; } };`,
    `await files.locked(undefined, () => files.write("a.json", "{}"));`,
    `const reads = [await read()];`,
    `child.spawnSync(icacls, [file, "/grant", "*S-1-1-0:(R)", "/q"]);`,
    `reads.push(await read());`,
    `child.spawnSync(icacls, [file, "/remove:g", "*S-1-1-0", "/q"]);`,
    `reads.push(await read());`,
    `console.log(JSON.stringify({ reads, starts }));`,
  ].join("\n"));
  const child = spawn(process.execPath, [script, accountsHome, path.join(root, "library")], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(child, "exit");
  const [chunk] = await once(child.stdout, "data");
  const done = performance.now();
  const [code] = await exited;
  assert.equal(code, 0);
  assert.ok(performance.now() - done < READER_IDLE_MS / 2, "the process ended while its PowerShell waited for more checks");
  const { reads, starts } = JSON.parse(String(chunk)) as { reads: string[]; starts: number[] };
  assert.equal(reads[0], "{}");
  assert.match(reads[1], /the file .* can be opened by other accounts/);
  assert.equal(reads[2], "{}");
  assert.equal(starts.length, 1, "one PowerShell answered every check of the write and the three reads");
  assert.ok(await gone(starts[0], 10_000), "the PowerShell ended with its process");
});
