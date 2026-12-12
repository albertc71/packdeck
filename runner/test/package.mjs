import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const dir = resolve(process.argv[2]);
const worker = join(dir, 'packdeck-worker');
const { invoke, unavailable } = await import(pathToFileURL(join(dir, 'client.mjs')));
const input = Buffer.from('{"rows":[]}');

// A view guest with exported memory and packdeck_v1(i32) -> i64. The default
// body returns its input at offset zero; alternate bodies exercise guest limits.
function guest({ memory = [0, 1], code = [0x20, 0, 0xad], start = false, table = false, wasi = false } = {}) {
  const name = text => [text.length, ...Buffer.from(text)];
  const section = (id, ...data) => [id, data.length, ...data];
  return Buffer.from([0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, 2, 96, 1, 127, 1, 126, 96, 0, 0),
    ...(wasi ? section(2, 1, ...name('wasi_snapshot_preview1'), ...name('sched_yield'), 0, 0) : []),
    ...section(3, 2, 0, 1), ...(table ? section(4, 1, 0x70, 0, 0x81, 0x20) : []),
    ...section(5, 1, ...memory),
    ...section(7, 2, ...name('memory'), 2, 0, ...name('packdeck_v1'), 0, Number(wasi)),
    ...(start ? section(8, 1) : []),
    ...section(10, 2, code.length + 2, 0, ...code, 11, 2, 0, 11)]);
}
const call = (bytes, data = input, signal = new AbortController().signal) => invoke(bytes, 'view', 1n, data, signal);

test('Report unavailable grants and unverified targets separately', () => {
  assert.match(unavailable(), /approval/);
  assert.match(unavailable('darwin'), /XPC/);
  assert.match(unavailable('win32'), /LPAC/);
});

test('Two independent guest calls return their own view data', async () => {
  assert.deepEqual(await call(guest()), { rows: [] });
  assert.deepEqual(await call(guest(), Buffer.from('{}')), {});
});

const failures = {
  'WASI import': guest({ wasi: true }), 'start function': guest({ start: true }),
  'shared memory': guest({ memory: [3, 1, 1] }), 'over 32 MiB': guest({ memory: [0, 0x81, 4] }),
  'table over 4096': guest({ table: true }), 'trap': guest({ code: [0] }),
  'loop exhausts fuel': guest({ code: [3, 64, 12, 0, 11, 0] }),
  'recursive stack': guest({ code: [32, 0, 16, 0] }),
  'oversized result': guest({ code: [66, 128, 128, 16] }), 'invalid code': Buffer.of(1),
  'over 5 MiB': Buffer.alloc(5 * 1024 * 1024 + 1),
};
for (const [label, bytes] of Object.entries(failures)) {
  test(`Reject ${label} without fallback`, async () => assert.rejects(call(bytes), bytes.length > 5 * 1024 * 1024 ? /outside limits/ : /Guest or frame rejected/));
}

test('Reject excess input and discard cancelled work without queuing another launch', async () => {
  await assert.rejects(call(guest(), Buffer.alloc(256 * 1024)), /outside limits/);
  const controller = new AbortController();
  const first = call(guest(), input, controller.signal);
  await assert.rejects(call(guest()), /unavailable/);
  controller.abort();
  await assert.rejects(first);
  await assert.rejects(call(guest(), input, controller.signal));
});

test('Reject a replaced executable before launch', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'worker-'));
  t.after(() => rmSync(scratch, { recursive: true }));
  cpSync(dir, scratch, { recursive: true });
  writeFileSync(join(scratch, 'packdeck-worker'), 'replaced');
  const other = await import(pathToFileURL(join(scratch, 'client.mjs')));
  await assert.rejects(other.invoke(guest(), 'view', 1n, input, new AbortController().signal), /identity mismatch/);
});

test('Native policy independently denies personal files, sockets, child creation and extra descriptors', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'canaries-'));
  t.after(() => rmSync(scratch, { recursive: true }));
  const paths = ['document', 'library', 'account'].map(file => join(scratch, file));
  for (const file of paths) writeFileSync(file, 'disposable');
  for (const probe of [...paths, 'socket', 'child', 'descriptor']) {
    const result = spawnSync(worker, [String(process.pid), probe], { env: {}, stdio: ['pipe', 'pipe', 'ignore', 'pipe'] });
    assert.equal(result.status, 0, `${probe}: ${result.signal}`);
  }
  for (const file of paths) assert.equal(readFileSync(file, 'utf8'), 'disposable');
});

test('Missing parent binding or ambient environment fails before readiness', () => {
  for (const [parent, env] of [[0, {}], [process.pid, { CANARY: 'disposable' }]]) {
    const result = spawnSync(worker, [String(parent)], { env });
    assert.equal(result.status, 70);
    assert.equal(result.stdout.length, 0);
  }
});

test('A stalled request reaches the native wall deadline', async () => {
  const child = spawn(worker, [String(process.pid)], { env: {} });
  const exit = once(child, 'exit');
  assert.equal(String((await once(child.stdout, 'data'))[0]), 'PDL1');
  assert.deepEqual(await exit, [null, 'SIGALRM']);
});

test('Loss of the parent kills the worker before a request or EOF', () => {
  const result = spawnSync('python3', [fileURLToPath(new URL('./parent-loss.py', import.meta.url)), worker], { timeout: 5000 });
  assert.equal(result.status, 0, String(result.stderr));
});

test('Missing Landlock or seccomp never falls back', () => {
  const file = fileURLToPath(new URL('./missing-policy.py', import.meta.url));
  const result = spawnSync('python3', [file, worker]);
  assert.equal(result.status, 0, String(result.stderr));
});
