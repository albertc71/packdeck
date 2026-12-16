import { tap } from 'node:test/reporters';
import path from 'node:path';

// Every test in these files runs only on Linux x64, where the isolated worker runs, and skips with no reason elsewhere.
const linuxOnly = new Set(['code-routes.test.ts', 'code-sources.test.ts', 'code-views.test.ts', 'harness-switch.test.ts',
  'harness-switch-property.test.ts', 'lock-cleanup-result.test.ts']);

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
        if (linuxOnly.has(file)) data.skip = 'runs only on Linux x64';
        if (file === 'plugin-parts.test.ts' && /^(installing in a second Antigravity|restore (replaces only the Antigravity|sends Antigravity|sends no install|only names a copy|gives no install|does not record or advise|advises installing|withholds reinstall|reports a failed install|keeps a failed install)|an Antigravity install)/.test(data.name)) {
          data.skip = 'disconnected Antigravity';
        }
      }
      yield event;
    }
  }
  yield* tap(tagged());
}
