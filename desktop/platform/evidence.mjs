import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';

export function verify(file, expected) {
  assert.match(expected, /^[a-f0-9]{64}$/);
  const actual = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  assert.equal(actual, expected, 'candidate digest mismatch');
  return actual;
}

export function complete(result, packaged, unisolatedHost = false) {
  const required = [unisolatedHost ? 'unisolatedHost' : 'contained', 'linked', 'enabled', 'reopened', 'restored', 'preserved', 'quit'];
  if (packaged) required.push('matched', 'fuses');
  for (const field of required) assert.equal(result[field], true, field);
}

export function restore(file, expected) {
  assert.deepEqual(fs.readFileSync(file), expected, 'restore must be byte exact');
}
