import { tap } from 'node:test/reporters';
import path from 'node:path';

// TAP drops the source of a bare test.skip. Preserve its origin so unrelated skips cannot borrow that exception.
export default async function* report(events) {
  async function* tagged() {
    for await (const event of events) {
      const { type, data } = event;
      // TAP escapes names and can include test output that resembles a failure. Keep actual events on the captured error stream.
      if (process.env.PACKDECK_ROOT_FAILURES === '1' && type === 'test:fail' && !data.todo && data.details.error?.failureType !== 'subtestsFailed') {
        const file = data.file && path.basename(data.file);
        process.stderr.write('ROOT ' + JSON.stringify({ name: data.name, file, line: data.line }) + '\n');
      }
      if (type === 'test:pass' && data.skip === true && data.file) {
        const file = path.basename(data.file);
        if (file === 'antigravity-send.test.ts') data.skip = 'disconnected Antigravity';
        if (file === 'plugin-parts.test.ts' && /^(installing in a second Antigravity|restore (replaces only the Antigravity|sends Antigravity|sends no install|only names a copy|gives no install|does not record or advise|advises installing|withholds reinstall|reports a failed install|keeps a failed install)|an Antigravity install)/.test(data.name)) {
          data.skip = 'disconnected Antigravity';
        }
      }
      yield event;
    }
  }
  yield* tap(tagged());
}
