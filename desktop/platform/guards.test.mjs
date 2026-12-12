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
