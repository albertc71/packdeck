import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

// Chromium writes the port, a line break and its own path, with nothing after them to mark the end. The path ends in a
// UUID, so only the UUID's full length tells the whole file from one still being written.
const WHOLE = /^(\d+)\n(\/devtools\/browser\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/;

// Chromium creates the port file and then fills it in. Until it closes the file, Windows refuses every other reader with
// EBUSY, and other systems hand over what is there so far, so neither the file's existence nor one read is enough.
export async function debuggerEndpoint(file, running, every = 100) {
  for (let look = 0; ; look++) {
    let seen;
    try {
      seen = fs.readFileSync(file, 'utf8');
      const whole = WHOLE.exec(seen);
      if (whole) return `ws://127.0.0.1:${whole[1]}${whole[2]}`;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EBUSY') throw error;
      seen = error.code;
    }
    assert.ok(look < 600 && running(), `missing debugging endpoint, last read ${JSON.stringify(seen)}`);
    await delay(every);
  }
}
