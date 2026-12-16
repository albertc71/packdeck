import { tap } from 'node:test/reporters';
import path from 'node:path';

// These tests run only on Linux x64, where the isolated worker runs, and skip with no reason elsewhere. Files that also
// hold tests for every platform name their Linux x64 tests, so a bare skip of another test there is still unexpected.
const every = /^/;
const linuxOnly = new Map([['code-routes.test.ts', every], ['code-sources.test.ts', every], ['code-views.test.ts', every],
  ['harness-switch.test.ts', every], ['harness-switch-property.test.ts', /^in random orders of switching/],
  ['lock-cleanup-result.test.ts', /^(code view |skill switch )/]]);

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
        if (linuxOnly.get(file)?.test(data.name)) data.skip = 'runs only on Linux x64';
        if (file === 'plugin-parts.test.ts' && /^(installing in a second Antigravity|restore (replaces only the Antigravity|sends Antigravity|sends no install|only names a copy|gives no install|does not record or advise|advises installing|withholds reinstall|reports a failed install|keeps a failed install)|an Antigravity install)/.test(data.name)) {
          data.skip = 'disconnected Antigravity';
        }
      }
      yield event;
    }
  }
  yield* tap(tagged());
}
