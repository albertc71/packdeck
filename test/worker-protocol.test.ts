import assert from 'node:assert/strict';
import test from 'node:test';
import { accept, frame, header, points } from '../runner/protocol.ts';

test('Single-use worker contract: only one current, timely result survives a clean exit', () => {
  const data = Buffer.from('{"rows":[]}');
  for (const point of points) {
    const scope = header(point, 3n);
    for (let mask = 0; mask < 256; ++mask) {
      const received = Buffer.from(scope);
      for (const [bit, offset] of [3, 4, 5, 21].entries()) {
        if (mask & (1 << bit)) received[offset] ^= 1;
      }
      const result = frame(Buffer.concat([received, data]));
      const read = () => accept(mask & 16 ? Buffer.concat([result, result]) : result, scope,
        mask & 32 ? 1 : 0, Boolean(mask & 64), mask & 128 ? 2000 : 1999);
      if (mask === 0) assert.deepEqual(read(), { rows: [] });
      else assert.throws(read, /Discarded/, `${point} mismatch mask ${mask}`);
    }
  }
});

test('Untrusted worker messages must be bounded, unambiguous UTF-8 objects', () => {
  const scope = header('view', 1n);
  for (const invalid of [Buffer.of(255), Buffer.from('{"id":0,"id":1}'), Buffer.from('[]'),
    Buffer.from('{"x":1e500}'), Buffer.from(JSON.stringify({ name: 'a'.repeat(256 * 1024) }))]) {
    assert.throws(() => accept(frame(Buffer.concat([scope, invalid])), scope, 0, false, 10));
  }
});
