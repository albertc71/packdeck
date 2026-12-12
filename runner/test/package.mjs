import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { openSync, closeSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const dir = resolve(process.argv[2]);
const linux = process.platform === 'linux';
const relative = linux ? 'packdeck-worker' : process.platform === 'win32' ? 'packdeck-worker.exe' : 'PackdeckRunner.app/Contents/MacOS/packdeck-client';
const worker = join(dir, relative);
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
  assert.match(unavailable('linux', 'x64'), /approval/);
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
  'oversized result inside five pages': guest({ memory: [0, 5], code: [66, 128, 128, 16] }), 'invalid code': Buffer.of(1),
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
  writeFileSync(join(scratch, relative), 'replaced');
  const other = await import(pathToFileURL(join(scratch, 'client.mjs')));
  await assert.rejects(other.invoke(guest(), 'view', 1n, input, new AbortController().signal), /identity mismatch/);
});

test('Finite recursion at 128 frames succeeds and one more frame traps', async () => {
  // Recurse n-1 times, dropping each inner result and returning the original length.
  const module = guest({ code: [32, 0, 65, 1, 75, 4, 64, 32, 0, 65, 1, 107, 16, 0, 26, 11, 32, 0, 173] });
  const value = n => ({ x: 'a'.repeat(n - 8) });
  assert.deepEqual(await call(module, Buffer.from(JSON.stringify(value(128)))), value(128));
  await assert.rejects(call(module, Buffer.from(JSON.stringify(value(129)))), /Guest or frame rejected/);
});

test('Cancel after dispatch: no result, no automatic replay', async () => {
  const controller = new AbortController();
  const launches = [];
  let cancelledAt;
  const events = channel('child_process');
  function observe({ process: child }) {
    launches.push(child);
    child.once('spawn', () => {
      // Write the complete request to the real pipe but withhold EOF. The
      // worker must still be waiting when the cancellation reaches the client.
      child.stdin.end = bytes => {
        child.stdin.write(bytes, error => {
          if (error) return;
          cancelledAt = performance.now();
          controller.abort();
        });
        return child.stdin;
      };
    });
  }
  events.subscribe(observe);
  try {
    await assert.rejects(call(guest(), input, controller.signal));
    assert.equal(controller.signal.aborted, true);
    assert.equal(launches.length, 1);
    assert.ok(performance.now() - cancelledAt < 1500, 'cancellation waited for the wall deadline');
    assert.ok(launches[0].signalCode === 'SIGKILL' || launches[0].exitCode === 73,
      `expected termination, got ${launches[0].signalCode ?? launches[0].exitCode}`);
  } finally { events.unsubscribe(observe); }
});

function native(t) {
  const fd = openSync(worker, 'r');
  t.after(() => closeSync(fd));
  return { env: {}, stdio: ['pipe', 'pipe', 'ignore', fd], timeout: 4500 };
}

async function ready(child) {
  const data = await Promise.race([
    once(child.stdout, 'data').then(([chunk]) => String(chunk)),
    once(child, 'exit').then(([code, signal]) => `closed: ${code || signal}`),
  ]);
  assert.equal(data, 'PDL1');
}

function request(generation, module = guest(), payload = input) {
  const header = Buffer.alloc(29);
  header.write('PDW1');
  header[4] = 1;
  header[21] = generation;
  const frame = bytes => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(bytes.length);
    return Buffer.concat([size, bytes]);
  };
  return Buffer.concat([frame(module), frame(Buffer.concat([header, payload]))]);
}

if (linux) {
  test('Native policy independently denies personal files, sockets, child creation and extra descriptors', t => {
    const scratch = mkdtempSync(join(tmpdir(), 'canaries-'));
    t.after(() => rmSync(scratch, { recursive: true }));
    const paths = ['document', 'library', 'account'].map(file => join(scratch, file));
    for (const file of paths) writeFileSync(file, 'disposable');
    const options = native(t);
    options.stdio.push('pipe');
    for (const probe of [...paths, 'socket', 'child', 'descriptor']) {
      const result = spawnSync(worker, [String(process.pid), probe], options);
      assert.equal(result.status, 0, `${probe}: ${result.signal}`);
    }
    for (const file of paths) assert.equal(readFileSync(file, 'utf8'), 'disposable');
  });

  test('Missing parent binding or ambient environment fails before readiness', t => {
    for (const [parent, env] of [[0, {}], [process.pid, { CANARY: 'disposable' }]]) {
      const result = spawnSync(worker, [String(parent)], { ...native(t), env });
      assert.equal(result.status, 70);
      assert.equal(result.stdout.length, 0);
    }
  });

  test('A stalled request reaches the native wall deadline', async t => {
    const child = spawn(worker, [String(process.pid)], native(t));
    const exit = once(child, 'exit');
    await ready(child);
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

  test('Reject generation zero at the native receiver', t => {
    const result = spawnSync(worker, [String(process.pid)], { ...native(t), input: request(0) });
    assert.equal(result.status, 72);
    assert.equal(String(result.stdout), 'PDL1');
  });

  test('Separate clients cannot overlap workers from the same installation', async t => {
    const child = spawn(worker, [String(process.pid)], native(t));
    const exit = once(child, 'exit');
    try {
      await ready(child);
      await assert.rejects(call(guest()), /launch limits/);
    } finally { child.kill('SIGKILL'); await exit; }
  });

  test('A lost reply channel stops a dispatched call with its parent alive', async t => {
    const child = spawn(worker, [String(process.pid)], native(t));
    const exit = once(child, 'exit');
    await ready(child);
    child.stdin.write(request(1));
    // Withhold EOF so a fast guest cannot finish before the disconnect.
    child.stdout.destroy();
    assert.deepEqual(await exit, [73, null]);
  });
} else {
  test('Native package separately denies file, socket and child canaries', t => {
    const scratch = mkdtempSync(join(tmpdir(), 'canaries-'));
    t.after(() => rmSync(scratch, { recursive: true }));
    const args = [String(process.pid)];
    if (process.platform === 'win32') args.push(createHash('sha256').update(readFileSync(worker)).digest('hex'));
    for (const name of ['document', 'library', 'account']) {
      const canary = join(scratch, name);
      writeFileSync(canary, 'disposable');
      const result = spawnSync(worker, [...args, canary], { env: {}, timeout: 4500 });
      assert.equal(result.status, 0, `${name}: native confinement unverified`);
      assert.equal(readFileSync(canary, 'utf8'), 'disposable');
    }
  });
}

if (process.platform === 'win32') {
  test('Windows broker stops a stalled worker when its reply reader disconnects', async () => {
    const hash = createHash('sha256').update(readFileSync(worker)).digest('hex');
    const child = spawn(worker, [String(process.pid), hash], { env: {}, timeout: 4500, windowsHide: true });
    const exit = once(child, 'exit');
    await ready(child);
    // Leave stdin open and the broker parent alive. Only the reader disappears.
    child.stdin.write(Buffer.of(1));
    const disconnected = performance.now();
    child.stdout.destroy();
    assert.deepEqual(await exit, [73, null]);
    assert.ok(performance.now() - disconnected < 1500);
  });

  test('Windows broker enforces the deadline while a large reply remains undrained', async () => {
    const hash = createHash('sha256').update(readFileSync(worker)).digest('hex');
    const child = spawn(worker, [String(process.pid), hash], { env: {}, timeout: 4500, windowsHide: true });
    const exit = once(child, 'exit');
    try {
      await ready(child);
      const payload = Buffer.from(JSON.stringify({ rows: ['x'.repeat(240 * 1024)] }));
      // Leave the reader open after one chunk. The rest exceeds the Windows
      // pipe quota even after Node buffers another chunk in the paused stream.
      let received = 0;
      child.stdout.once('data', chunk => {
        received = chunk.length;
        child.stdout.pause();
      });
      const start = performance.now();
      child.stdin.end(request(1, guest({ memory: [0, 4] }), payload));
      assert.deepEqual(await exit, [74, null]);
      assert.ok(received > 0 && received < payload.length);
      assert.ok(performance.now() - start < 3000, 'broker exceeded the native deadline plus exit allowance');
    } finally { child.stdout.destroy(); }
  });
}
