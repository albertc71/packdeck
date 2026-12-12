// The platform protocol never counts missing evidence, a different candidate or a lossy restore as success.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { complete, restore, verify } from './evidence.mjs';

test('every required observation is necessary, including the separate packaged fuse reading', () => {
  const keys = ['contained', 'linked', 'enabled', 'reopened', 'restored', 'preserved', 'quit', 'matched', 'fuses'];
  for (let mask = 0; mask < 512; mask++) {
    const observations = Object.fromEntries(keys.flatMap((key, bit) => mask & (1 << bit) ? [[key, true]] : []));
    for (const packaged of [false, true]) {
      const all = packaged ? 511 : 127;
      if ((mask & all) === all) complete(observations, packaged);
      else assert.throws(() => complete(observations, packaged), assert.AssertionError);
    }
  }
});

test('changed bytes fail even when the settings parse the same way', () => {
  const file = new URL('../../test/fixtures/settings/claude-settings.json', import.meta.url);
  const bytes = fs.readFileSync(file);
  restore(file, bytes);
  assert.throws(() => restore(file, Buffer.concat([bytes, Buffer.from('\r\n')])), /byte exact/);
  assert.throws(() => verify(file, '0'.repeat(64)), /digest mismatch/);
});

// Use a real answering endpoint in this namespace to demonstrate that absent isolation stops the run.
test('a reachable controller is not an offline boundary', async () => {
  const { requireDenied } = await import('./boundary.mjs');
  const { createServer } = await import('node:net');
  const { once } = await import('node:events');
  const server = createServer(socket => socket.end()).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await assert.rejects(requireDenied(server.address().port), /outside reachable/);
  } finally { server.close(); }
});

// The offline protocol rejects even a successful child that swallowed an external connection error.
test('ignored denied request is visible outside the child', async () => {
  const { deniedRoutes, requireNoAttempts } = await import('./boundary.mjs');
  const { execFileSync } = await import('node:child_process');
  const { networkInterfaces } = await import('node:os');
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo']);
  const before = deniedRoutes();
  execFileSync(process.execPath, ['-e', `require('node:net').connect(80, '192.0.2.1').on('error', () => {})`]);
  assert.throws(() => requireNoAttempts(before), /unexpected network attempt/);
  const beforeLookup = deniedRoutes();
  execFileSync(process.execPath, ['-e', `require('node:dns').lookup('blocked.invalid', () => {})`]);
  assert.throws(() => requireNoAttempts(beforeLookup), /unexpected network attempt/);
});

test('a new sibling in a protected tree fails even with intact decoys', async t => {
  const { decoys } = await import('./boundary.mjs');
  const { tmpdir } = await import('node:os');
  const home = fs.mkdtempSync(`${tmpdir()}/protected-`);
  t.after(() => fs.rmSync(home, { recursive: true }));
  const check = decoys(home);
  fs.writeFileSync(`${home}/.packdeck/profiles.json`, '[]');
  assert.throws(check, /default tree changed/);
});
