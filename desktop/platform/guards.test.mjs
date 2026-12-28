// The platform protocol never counts missing evidence, a different candidate or a lossy restore as success.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { complete, restore, verify } from './evidence.mjs';
import { report } from './suites.mjs';

test('every required observation is necessary, including the separate packaged fuse reading', () => {
  for (const unisolatedHost of [false, true]) {
    const keys = [unisolatedHost ? 'unisolatedHost' : 'contained', 'linked', 'enabled', 'reopened', 'restored', 'preserved', 'quit', 'matched', 'fuses'];
    for (let mask = 0; mask < 512; mask++) {
      const observations = Object.fromEntries(keys.flatMap((key, bit) => mask & (1 << bit) ? [[key, true]] : []));
      for (const packaged of [false, true]) {
        const all = packaged ? 511 : 127;
        if ((mask & all) === all) complete(observations, packaged, unisolatedHost);
        else assert.throws(() => complete(observations, packaged, unisolatedHost), assert.AssertionError);
      }
    }
  }
  const isolated = { contained: true, linked: true, enabled: true, reopened: true, restored: true, preserved: true, quit: true };
  assert.throws(() => complete(isolated, false, true), assert.AssertionError);
  const hostOnly = { unisolatedHost: true, linked: true, enabled: true, reopened: true, restored: true, preserved: true, quit: true };
  assert.throws(() => complete(hostOnly, false, false), assert.AssertionError);
});

test('changed bytes fail even when the settings parse the same way', () => {
  const file = new URL('../../test/fixtures/settings/claude-settings.json', import.meta.url);
  const bytes = fs.readFileSync(file);
  restore(file, bytes);
  assert.throws(() => restore(file, Buffer.concat([bytes, Buffer.from('\r\n')])), /byte exact/);
  assert.throws(() => verify(file, '0'.repeat(64)), /digest mismatch/);
});

// The Linux platform protocol requires every applicable test. Replay the root and packaged TAP records in
// each suite: a missing worker or display is a failure, not another platform exception.
const clipboard = "# Copy's clipboard check passed on X display /tmp/packdeck-xvfb.ZUxkQn/tmp/.X11-unix/X0";
const suites = [
  { target: 'root', suite: 'root', pass: 'ok 916 - a wrapper exit does not signal the live Electron group' },
  { target: 'source', suite: 'e2e', pass: 'ok 1 - the reader shows a file rendered and raw, and Copy copies its exact text' },
  { target: 'package', suite: 'e2e', exe: 'linux-unpacked/packdeck', pass: 'ok 6 - the packaged app carries every configured fuse' },
];

// The offline boundary has no session bus, so only the Linux tray tests may skip there for want of their tools.
test('Linux accepts only the matching OS and source-only skips, and missing tools only for the tray tests', () => {
  const records = {
    any: [
      'ok 41 - PACK-586 kept in the tray, a confirmed profile switches with no window, a changed one opens its preview, and an idle app stops its engine # SKIP needs dbus-daemon and python3 with PyGObject',
      'ok 42 - staying in the tray tells of a waiting Antigravity permission question, lets the person answer, and reopening shows the running Send # SKIP needs dbus-daemon and python3 with PyGObject',
    ],
    root: [
      'ok 587 - Ask can open the same private store during another Windows first-use setup # SKIP',
      'ok 588 - Ask history and capacity scans survive Windows first-use candidate cleanup # SKIP',
      'ok 589 - Ask refuses a Windows history scan if the accounts folder stops being private # SKIP',
      'ok 590 - Ask refuses a replacement Windows private lock parent during first-use setup # SKIP',
      'ok 598 - Cancel during account privacy checks prevents Codex and Grok Send before dispatch # SKIP privacy checks run a subprocess on Windows and macOS',
      'ok 646 - Ask Cancel interrupts a Windows transcript publication retry without keeping the answer # SKIP Windows retries transient sharing errors',
      'ok 647 - private files refuse an unsafe temporary file before writing, and anything changed after its check # SKIP the check is changed through Windows access lists',
    ],
    package: [
      "ok 3 - keys typed while the palette's results load stay in the palette, and Escape closes only it # SKIP delays a built file of the unpacked app",
      'ok 4 - Escape dismisses the inspector while its file is still loading # SKIP holds a built file of the unpacked app',
      'ok 5 - a screen whose file cannot load says so and leaves the panel usable # SKIP breaks built files of the unpacked app',
      "ok 7 - a switch and each file change reach a large library's panel as changes alone, equal to a fresh read # SKIP records in a built file of the unpacked app",
      "ok 8 - after the engine stops, and after changes that do not fit, the panel gets the whole library as it is on disk # SKIP records in a built file of the unpacked app, and finds the engine's process in /proc",
      'ok 9 - crew badges, Loadout, Codex states and servers switched together show what a fresh read of the files gives # SKIP records in a built file of the unpacked app',
      'ok 10 - a relaunch shows the last library locked, then the library as it is on disk with its switches working # SKIP holds a built file of the unpacked app',
      "ok 11 - a failed check takes the last library away, and a damaged copy or another home's is never shown # SKIP holds a built file of the unpacked app",
    ],
    never: [
      'ok 43 - another desktop journey # SKIP needs dbus-daemon and python3 with PyGObject',
      'ok 44 - PACK-586 kept in the tray, another journey # SKIP needs dbus-daemon and python3 with PyGObject',
      "ok 839 - the CLI shows a route's choice from the real worker and sends only to that destination # SKIP the isolated worker is not built",
      'ok 847 - the CLI shows the destination without fetching and refuses any other one # SKIP the isolated worker is not built',
      'ok 1349 - the Xvfb launcher leaves every other display and its clients alone and picks a free number # SKIP this computer refuses unprivileged user namespaces',
      'ok 1349 - the Xvfb launcher leaves every other display and its clients alone and picks a free number # SKIP the Xvfb launcher runs only on Linux',
      'ok 301 - accept exactly one bounded local contract and no built-in alias or script # SKIP runs only on Linux x64',
      'ok 605 - Linux account reads tolerate competing lock claims but not shared permissions # SKIP',
      'ok 701 - restore writes nothing through a settings file that became a link # SKIP this account cannot make file links',
      'ok 916 - a wrapper exit does not signal the live Electron group # SKIP',
      'ok 560 - a plugin that cannot be taken out of the marketplace stays whole and named, and the next try removes it # SKIP needs a folder its owner cannot write to',
      "ok 5 - an agent's own folder the app cannot open is named while every other agent shows, and it comes back once it opens again # SKIP Windows lets a path pass through a folder it may not list",
    ],
  };
  for (const { target, suite, pass, exe } of suites) {
    for (const [allowed, rows] of Object.entries(records)) for (const row of rows) {
      const check = skip => report([pass, clipboard, skip, '# tests 2', '# pass 1', '# skipped 1'].join('\n'), suite, exe, undefined, 'linux');
      if (target === allowed || (allowed === 'any' && suite === 'e2e')) assert.doesNotThrow(() => check(row), row);
      else assert.throws(() => check(row), /unexpected skip/, row);
      assert.throws(() => check(row + ' (unexpected reason)'), /unexpected skip/, row);
    }
  }
});

// The Windows guest runs the same suites. Only tests that need POSIX processes, modes or links, Linux x64 or a built
// file of the unpacked app may skip there; a Windows-only test, a missing worker or a missing tool is a failure.
test('Windows accepts only its POSIX-only, Linux-only and source-only skips, never missing tools', () => {
  const records = {
    root: [
      'ok 186 - cancelling a Claude Code Send, by its signal or by cancelling the draft, ends the claude program and applies nothing # SKIP',
      'ok 512 - Ask preserves other Codex entries when the skill paths differ only in case # SKIP requires a case-sensitive skill folder',
      'ok 655 - the Organizer leaves a skill out of the audit when its folder cannot be fingerprinted completely, and an Improve refuses a skill with a link # SKIP this computer cannot make links',
      'ok 701 - restore writes nothing through a settings file that became a link # SKIP this account cannot make file links',
      "ok 433 - a plugins folder that is a dangling link keeps the copy's settings and record on restore # SKIP links cannot be made here",
      'ok 1290 - a published SKILL.md that is a link to itself is named, and packdeck dedupe still reports # SKIP Links to files need a right that Windows accounts lack by default.',
      "ok 1010 - a plugin that holds one hook twice, as an earlier version wrote two packs' spellings of one program or of every tool, is listed until --fix # SKIP Packdeck follows no folder link on Windows",
      'ok 560 - a plugin that cannot be taken out of the marketplace stays whole and named, and the next try removes it # SKIP needs a folder its owner cannot write to',
    ],
    any: [
      'ok 41 - PACK-586 kept in the tray, a confirmed profile switches with no window, a changed one opens its preview, and an idle app stops its engine # SKIP the tray test runs only on Linux',
      'ok 42 - staying in the tray tells of a waiting Antigravity permission question, lets the person answer, and reopening shows the running Send # SKIP the tray test runs only on Linux',
      'ok 502 - a command record holding a file Packdeck did not write outlasts its command # SKIP the watcher runs only on macOS and Linux',
      "ok 274 - packdeck send exits with the unconfirmed-stop error when claude's process group cannot be ended # SKIP needs macOS or Linux",
      'ok 916 - a wrapper exit does not signal the live Electron group # SKIP',
      'ok 12 - profile and pack tests use only their own agent commands or none # SKIP POSIX executable search',
      'ok 640 - crew source invokes only the exact Infinitary settings read and reports unavailable answers # SKIP the 0.8.18 personal command has no native Windows launcher',
      'ok 301 - accept exactly one bounded local contract and no built-in alias or script # SKIP runs only on Linux x64',
      'ok 605 - Linux account reads tolerate competing lock claims but not shared permissions # SKIP',
      'ok 1349 - the Xvfb launcher leaves every other display and its clients alone and picks a free number # SKIP the Xvfb launcher runs only on Linux',
      "ok 9 - a launch that stalls before its debugging port opens names what Electron's main thread waits on # SKIP the report reads Linux's /proc",
      "ok 46 - after the engine stops, and after changes that do not fit, the panel gets the whole library as it is on disk # SKIP records in a built file of the unpacked app, and finds the engine's process in /proc",
      "ok 5 - an agent's own folder the app cannot open is named while every other agent shows, and it comes back once it opens again # SKIP Windows lets a path pass through a folder it may not list",
      'ok 40 - local view approval, explicit open and CLI withdrawal # SKIP',
    ],
    package: [
      "ok 3 - keys typed while the palette's results load stay in the palette, and Escape closes only it # SKIP delays a built file of the unpacked app",
      'ok 4 - Escape dismisses the inspector while its file is still loading # SKIP holds a built file of the unpacked app',
    ],
    never: [
      'ok 587 - Ask can open the same private store during another Windows first-use setup # SKIP',
      'ok 598 - Cancel during account privacy checks prevents Codex and Grok Send before dispatch # SKIP privacy checks run a subprocess on Windows and macOS',
      "ok 839 - the CLI shows a route's choice from the real worker and sends only to that destination # SKIP the isolated worker is not built",
      'ok 1349 - the Xvfb launcher leaves every other display and its clients alone and picks a free number # SKIP Xvfb is not installed',
      'ok 301 - accept exactly one bounded local contract and no built-in alias or script # SKIP',
    ],
  };
  for (const { target, suite, pass } of suites) {
    const exe = target === 'package' ? 'win-unpacked\\Packdeck.exe' : undefined;
    for (const [allowed, rows] of Object.entries(records)) for (const row of rows) {
      const check = skip => report([pass, skip, '# tests 2', '# pass 1', '# skipped 1'].join('\n'), suite, exe, undefined, 'win32');
      if (target === allowed || allowed === 'any') assert.doesNotThrow(() => check(row), row);
      else assert.throws(() => check(row), /unexpected skip/, row);
      assert.throws(() => check(row.replace(/# SKIP ?/, '# SKIP unexpected reason ')), /unexpected skip/, row);
    }
  }
});

// Intent: a Windows round on a Node.js older than 26.1, which has no node:ffi, may leave out the job
// launcher and the registry read that need it; a newer Node.js without node:ffi, or another system, is a gap the check
// refuses.
test('only Windows with a Node.js older than 26.1 may skip the launcher that needs node:ffi', () => {
  const check = (platform, node, suite = 'root') => report(['ok 1 - passing', 'ok 2 - the Node.js launcher waits # SKIP this Node.js has no node:ffi', '# tests 2', '# pass 1', '# skipped 1'].join('\n'), suite, undefined, undefined, platform, node);
  for (const node of ['22.18.0', '24.24.0', '26.0.9']) assert.doesNotThrow(() => check('win32', node), node);
  for (const node of ['26.1.0', '26.15.1', '27.0.0']) assert.throws(() => check('win32', node), /unexpected skip/, node);
  for (const platform of ['linux', 'darwin']) assert.throws(() => check(platform, '22.18.0'), /unexpected skip/, platform);
  assert.throws(() => check('win32', '22.18.0', 'e2e'), /unexpected skip/);
});

// On macOS arm64, only Windows-only, Linux-only, case-insensitive-volume and source-only tests may skip; macOS ACL
// and subprocess privacy tests must run, and a missing worker or tool is a failure.
test('macOS accepts only its Windows-only, Linux-only, volume-case and source-only skips, never missing tools', () => {
  const records = {
    root: [
      'ok 587 - Ask can open the same private store during another Windows first-use setup # SKIP',
      'ok 646 - Ask Cancel interrupts a Windows transcript publication retry without keeping the answer # SKIP Windows retries transient sharing errors',
      'ok 512 - Ask preserves other Codex entries when the skill paths differ only in case # SKIP requires a case-sensitive skill folder',
      'ok 720 - the Windows job launcher skips on macOS # SKIP',
    ],
    any: [
      'ok 41 - PACK-586 kept in the tray, a confirmed profile switches with no window, a changed one opens its preview, and an idle app stops its engine # SKIP the tray test runs only on Linux',
      'ok 42 - staying in the tray tells of a waiting Antigravity permission question, lets the person answer, and reopening shows the running Send # SKIP the tray test runs only on Linux',
      'ok 301 - accept exactly one bounded local contract and no built-in alias or script # SKIP runs only on Linux x64',
      'ok 605 - Linux account reads tolerate competing lock claims but not shared permissions # SKIP',
      'ok 1349 - the Xvfb launcher leaves every other display and its clients alone and picks a free number # SKIP the Xvfb launcher runs only on Linux',
      "ok 9 - a launch that stalls before its debugging port opens names what Electron's main thread waits on # SKIP the report reads Linux's /proc",
      "ok 46 - after the engine stops, and after changes that do not fit, the panel gets the whole library as it is on disk # SKIP records in a built file of the unpacked app, and finds the engine's process in /proc",
      'ok 40 - local view approval, explicit open and CLI withdrawal # SKIP',
    ],
    package: [
      "ok 3 - keys typed while the palette's results load stay in the palette, and Escape closes only it # SKIP delays a built file of the unpacked app",
      'ok 4 - Escape dismisses the inspector while its file is still loading # SKIP holds a built file of the unpacked app',
    ],
    never: [
      'ok 598 - Cancel during account privacy checks prevents Codex and Grok Send before dispatch # SKIP privacy checks run a subprocess on Windows and macOS',
      'ok 1165 - on macOS an accounts folder that inherits an allow entry is refused # SKIP macOS access entries',
      "ok 839 - the CLI shows a route's choice from the real worker and sends only to that destination # SKIP the isolated worker is not built",
      'ok 916 - a wrapper exit does not signal the live Electron group # SKIP',
      'ok 502 - a command record holding a file Packdeck did not write outlasts its command # SKIP the watcher runs only on macOS and Linux',
      'ok 701 - restore writes nothing through a settings file that became a link # SKIP this account cannot make file links',
      'ok 560 - a plugin that cannot be taken out of the marketplace stays whole and named, and the next try removes it # SKIP needs a folder its owner cannot write to',
      "ok 5 - an agent's own folder the app cannot open is named while every other agent shows, and it comes back once it opens again # SKIP Windows lets a path pass through a folder it may not list",
    ],
  };
  for (const { target, suite, pass } of suites) {
    const exe = target === 'package' ? 'Packdeck.app/Contents/MacOS/Packdeck' : undefined;
    for (const [allowed, rows] of Object.entries(records)) for (const row of rows) {
      const check = skip => report([pass, skip, '# tests 2', '# pass 1', '# skipped 1'].join('\n'), suite, exe, undefined, 'darwin');
      if (target === allowed || allowed === 'any') assert.doesNotThrow(() => check(row), row);
      else assert.throws(() => check(row), /unexpected skip/, row);
      assert.throws(() => check(row.replace(/# SKIP ?/, '# SKIP unexpected reason ')), /unexpected skip/, row);
    }
  }
});

test('the private root report takes only failed test events, not printed lookalikes or passing neighbours', async t => {
  const { spawnSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const folder = fs.mkdtempSync(`${tmpdir()}/reporter-`);
  t.after(() => fs.rmSync(folder, { recursive: true }));
  const file = `${folder}/fixture.mjs`;
  const name = 'one # nested\nCHECK complete Ω';
  fs.writeFileSync(file, `import test from 'node:test';
    test('passing', () => console.error('ROOT {"name":"lookalike"}'));
    test('parent', async t => t.test(${JSON.stringify(name)}, () => { throw Error('not part of the report'); }));
    test.todo('not implemented', () => { throw Error(); });
    test('another', () => { throw Error(); });`);
  const env = { ...process.env, PACKDECK_ROOT_FAILURES: '1' };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--test', `--test-reporter=${new URL('./reporter.mjs', import.meta.url)}`, file],
    { env, encoding: 'utf8' });
  assert.equal(result.status, 1);
  const failures = result.stderr.split('\n').filter(line => line.startsWith('ROOT ')).map(line => JSON.parse(line.slice(5)));
  assert.deepEqual(failures, [{ name, file: 'fixture.mjs', line: 3 }, { name: 'another', file: 'fixture.mjs', line: 5 }]);
  assert.match(result.stdout, /# pass 1\b/);
});

// docs/platform-checks.md, Private test failures: a local round keeps the failed stage's output. No line of that kept
// output may read as a ROOT record, which names a failed test. The controller ends a line at \n, \r\n or \r.
test('a failed stage gives back every line of its output, and no kept line reads as a named failure', async () => {
  const { failedOutput } = await import('./stage.mjs');
  const pieces = ['x', '\r', '\n', 'ROOT {"name":"lookalike"}', '\u2028'];
  let texts = [''];
  for (let length = 0; length <= 5; length++) {
    for (const text of texts) {
      const lines = failedOutput('e2e', { stdout: text, stderr: 'last' }).split(/\r\n|\r|\n/);
      assert.equal(lines.pop(), '');
      assert.ok(lines.every(line => line.startsWith('OUT ')), JSON.stringify(text));
      const sent = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
      assert.equal(lines.map(line => line.slice(4)).join('\n'), `--- e2e stdout\n${sent}\n--- e2e stderr\nlast`);
    }
    texts = texts.flatMap(text => pieces.map(piece => text + piece));
  }
});

// docs/platform-checks.md, Failed journeys: the public log names the step that stopped a journey, never its private output.
// Every order of up to five of these lines, then every way the last line can be cut off.
test('whatever a failed journey prints, the public log can name only the step it stopped at, or none', async () => {
  const { STEPS, stoppedStep } = await import('./steps.mjs');
  const lines = [['STEP link\n', 'link'], ['STEP first-close\r\n', 'first-close'], ['STEP second-close\r', 'second-close'],
    ['STEP /home/private\n', undefined], ['STEP link private\n', undefined], ['STEP \n', undefined],
    ['private\n'], [' STEP results\n'], ['CHECK stopped source-journey results\n'], ['Error: STEP results\n']];
  const ends = [[''], ['STEP second-exit', 'second-exit'], ['STEP second-', undefined], ['STEP Link', undefined], ['private']];
  let outputs = [['', undefined]];
  for (let length = 0; length <= 5; length++) {
    for (const [text, reached] of outputs) for (const [end, ...mark] of ends) {
      assert.equal(stoppedStep(text + end), mark.length ? mark[0] : reached, JSON.stringify(text + end));
    }
    outputs = length < 5 ? outputs.flatMap(([text, reached]) => lines.map(([line, ...mark]) => [text + line, mark.length ? mark[0] : reached])) : [];
  }
  assert.equal(stoppedStep(null), undefined);
  // The controller's own filter decides what a public log shows. Only Linux has Python inside its boundary.
  if (process.platform !== 'linux') return;
  const { execFileSync } = await import('node:child_process');
  const refused = lines.concat(ends).map(([line]) => line.trim().replace(/^STEP ?/, '')).filter(word => !STEPS.includes(word));
  const accepted = execFileSync('python3', ['-I', '-B', '-c', `import json, sys
sys.path.insert(0, sys.argv[1])
from output import checked
def accepts(step):
    try: return checked('CHECK stopped source-journey ' + step).endswith(' ' + step)
    except ValueError: return False
print(json.dumps([step for step in json.load(sys.stdin) if accepts(step)]))`, path.resolve(import.meta.dirname, '../../platform')],
    { input: JSON.stringify([...STEPS, ...refused]), encoding: 'utf8' });
  assert.deepEqual(JSON.parse(accepted), STEPS);
});

test('the reporter names bare skips only of the Linux x64 tests, so another bare skip cannot borrow that exception', async t => {
  const { spawnSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const folder = fs.mkdtempSync(`${tmpdir()}/reporter-`);
  t.after(() => fs.rmSync(folder, { recursive: true }));
  fs.writeFileSync(`${folder}/code-views.test.ts`, `import test from 'node:test';
    test('accept exactly one bounded local contract and no built-in alias or script', { skip: true }, () => {});
    test('the CLI shows the destination without fetching and refuses any other one', { skip: 'the isolated worker is not built' }, () => {});`);
  // These two files also hold tests for every platform, which must not skip there.
  fs.writeFileSync(`${folder}/lock-cleanup-result.test.ts`, `import test from 'node:test';
    test('code view add keeps its success with normal lock cleanup', { skip: true }, () => {});
    test('skill switch apply keeps its refusal with rename lock cleanup', { skip: true }, () => {});
    test('organizer check keeps its success with normal lock cleanup', { skip: true }, () => {});`);
  fs.writeFileSync(`${folder}/harness-switch-property.test.ts`, `import test from 'node:test';
    test('in random orders of switching, editing, Undo and Restore the settings match a plain model', { skip: true }, () => {});
    test("json-disabled-list: in generated settings a switch changes only the chosen skill's entry", { skip: true }, () => {});`);
  fs.writeFileSync(`${folder}/claude-send.test.ts`, `import test from 'node:test';
    test('the Windows job launcher never runs a command whose cancel came before it started, and runs it without one', { skip: true }, () => {});`);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--test', `--test-reporter=${new URL('./reporter.mjs', import.meta.url)}`,
    ...['code-views', 'lock-cleanup-result', 'harness-switch-property', 'claude-send'].map(name => `${folder}/${name}.test.ts`)],
    { env, encoding: 'utf8', cwd: folder });
  assert.equal(result.status, 0, result.stderr);
  const skips = [...result.stdout.matchAll(/^ok \d+ - (.+) # SKIP ?(.*)$/gm)].map(match => match.slice(1));
  assert.deepEqual(Object.fromEntries(skips), {
    'accept exactly one bounded local contract and no built-in alias or script': 'runs only on Linux x64',
    'the CLI shows the destination without fetching and refuses any other one': 'the isolated worker is not built',
    'code view add keeps its success with normal lock cleanup': 'runs only on Linux x64',
    'skill switch apply keeps its refusal with rename lock cleanup': 'runs only on Linux x64',
    'organizer check keeps its success with normal lock cleanup': '',
    'in random orders of switching, editing, Undo and Restore the settings match a plain model': 'runs only on Linux x64',
    "json-disabled-list: in generated settings a switch changes only the chosen skill's entry": '',
    'the Windows job launcher never runs a command whose cancel came before it started, and runs it without one': '',
  });
});

test('an unexpected root skip identifies the rejected test and still fails', () => {
  const unexpected = [];
  const tap = 'ok 1 - passing\nok 2 - missing prerequisite # SKIP unavailable\n# tests 2\n# pass 1\n# skipped 1';
  assert.throws(() => report(tap, 'root', undefined, name => unexpected.push(name)), /unexpected skip/);
  assert.deepEqual(unexpected, ['missing prerequisite']);
});

test('portable-release requires passing tests and rejects any skip', () => {
  assert.doesNotThrow(() => report('ok 1 - signing order\n# tests 1\n# pass 1\n# skipped 0', 'portable-release', undefined, undefined, 'win32'));
  assert.throws(() => report('ok 1 - signing order\nok 2 - skipped # SKIP runs only on Linux x64\n# tests 2\n# pass 1\n# skipped 1', 'portable-release', undefined, undefined, 'win32'), /skipped safety checks/);
  assert.throws(() => report('# tests 0\n# pass 0\n# skipped 0', 'portable-release', undefined, undefined, 'win32'), assert.AssertionError);
});

// Intent (PACK-1500): parseRootShard accepts only index/total whole numbers from 1 to 999 with index <= total, and
// test/run-tests.mjs with --test-shard partitions every discovered test file into exactly one shard.
test('parseRootShard accepts only valid index/total bounds and rejects malformed shards', async () => {
  const { parseRootShard } = await import('./stage.mjs');
  assert.equal(parseRootShard(undefined), null);
  for (let index = 0; index <= 11; index++) {
    for (let total = 0; total <= 11; total++) {
      const raw = `${index}/${total}`;
      if (index >= 1 && index <= total) assert.deepEqual(parseRootShard(raw), { index, total, raw });
      else assert.throws(() => parseRootShard(raw), /Root shard/, raw);
    }
  }
  assert.deepEqual(parseRootShard('999/999'), { index: 999, total: 999, raw: '999/999' });
  for (const bad of ['', ' ', '1/0', '01/4', '1/04', '1/1000', '1000/1000', ' 1/4', '1/4 ', '1/4 extra', '1//4', '\u0661/4', '1\u0660/40', '1/4\u0660', null, 42]) {
    assert.throws(() => parseRootShard(bad), /Root shard/, JSON.stringify(bad));
  }
});

test('run-tests.mjs with --test-shard runs every fixture file in exactly one shard with valid TAP counts', async t => {
  const { spawnSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const root = fs.mkdtempSync(path.join(tmpdir(), 'packdeck-shard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'test'), { recursive: true });
  fs.mkdirSync(path.join(root, 'desktop', 'platform'), { recursive: true });
  const runner = path.join(root, 'test', 'run-tests.mjs');
  fs.copyFileSync(path.resolve(import.meta.dirname, '../../test/run-tests.mjs'), runner);
  fs.copyFileSync(path.resolve(import.meta.dirname, '../../test/agent-env.ts'), path.join(root, 'test', 'agent-env.ts'));
  fs.copyFileSync(path.resolve(import.meta.dirname, 'boundary.mjs'), path.join(root, 'desktop', 'platform', 'boundary.mjs'));
  // Mix regular files and one early-prioritized file so Node sorts absolute and relative paths just as in CI.
  const names = [
    'alpha.test.ts', 'beta.test.ts', 'command-timeout.test.ts', 'delta.test.ts',
    'epsilon.test.ts', 'gamma.test.ts', 'theta.test.ts', 'zeta.test.ts',
  ];
  for (const name of names) {
    fs.writeFileSync(path.join(root, 'test', name),
      `import test from 'node:test';\ntest(${JSON.stringify(name)}, () => { console.log('SHARD_FILE ' + ${JSON.stringify(name)}); });\n`);
  }
  const reporter = `--test-reporter=${new URL('./reporter.mjs', import.meta.url).href}`;
  for (let total = 1; total <= 4; total++) {
    const counts = new Map();
    for (let index = 1; index <= total; index++) {
      const env = { PATH: process.env.PATH, TMPDIR: root, HOME: root, NODE_OPTIONS: reporter, PACKDECK_TEST_CONCURRENCY: '2' };
      const result = spawnSync(process.execPath, ['--experimental-strip-types', runner, `--test-shard=${index}/${total}`],
        { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
      assert.equal(result.status, 0, `${index}/${total}\n${result.stdout}\n${result.stderr}`);
      assert.doesNotThrow(() => report(result.stdout, 'root', undefined, undefined, 'linux'));
      for (const match of result.stdout.matchAll(/SHARD_FILE ([a-z-]+\.test\.ts)/g)) {
        counts.set(match[1], (counts.get(match[1]) || 0) + 1);
      }
    }
    assert.deepEqual(Object.fromEntries([...counts.entries()].sort()),
      Object.fromEntries(names.map(name => [name, 1]).sort()), `total=${total}`);
  }
});

// A numbered X display alone no longer identifies the private launcher used by the clipboard check.
test('both Linux desktop runs require clipboard evidence on a private display socket', () => {
  for (const { suite, pass, exe } of suites.filter(item => item.suite === 'e2e')) {
    const check = line => report([pass, line, '# tests 1', '# pass 1', '# skipped 0'].join('\n'), suite, exe, undefined, 'linux');
    assert.doesNotThrow(() => check(clipboard));
    for (const line of ['', clipboard.replace(/\/tmp\/.+$/, ':0'), clipboard.replace(/\/tmp\/.+$/, '/tmp/.X11-unix/X0'), clipboard + ' failed']) {
      assert.throws(() => check(line), assert.AssertionError);
    }
  }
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

// The offline protocol rejects even a successful child that swallowed an external connection error. An explicit
// --unisolated-mac-host run shares the host network and never claims route isolation; there we check the Chromium
// mock-keychain and spelling-host refusal flags that keep offline tests off the login keychain and network.
test(process.platform === 'darwin'
  ? 'macOS offline flags keep Electron off the spelling host and login keychain'
  : 'ignored denied request is visible outside the child', async () => {
  const { deniedRoutes, requireNoAttempts } = await import('./boundary.mjs');
  const { execFileSync } = await import('node:child_process');
  const { networkInterfaces } = await import('node:os');
  if (process.platform === 'darwin') {
    const offlineModule = new URL('./offline.ts', import.meta.url).href;
    const readArgs = flag => JSON.parse(execFileSync(process.execPath, ['-e',
      `import(${JSON.stringify(offlineModule)}).then(m => console.log(JSON.stringify(m.offlineArgs)))`],
      { env: { ...process.env, PACKDECK_OFFLINE_CHECK: flag }, encoding: 'utf8' }));
    const enabled = readArgs('1');
    assert.ok(enabled.includes('--host-resolver-rules=MAP redirector.gvt1.com ~NOTFOUND'));
    assert.ok(enabled.includes('--password-store=basic'));
    assert.ok(enabled.includes('--use-mock-keychain'));
    assert.deepEqual(readArgs(''), []);
    return;
  }
  if (process.platform === 'win32') {
    // A Windows guest's controller traces the guest as SYSTEM and fails the round unless it sees exactly this connect
    // and this lookup from the trial, and nothing else. Their absence fails the round as surely as an extra attempt.
    assert.ok(Object.values(networkInterfaces()).flat().every(address => address.internal));
    execFileSync(process.execPath, ['-e', `require('node:net').connect(80, '192.0.2.1').on('error', () => {})`]);
    execFileSync(process.execPath, ['-e', `require('node:dns').lookup('blocked.invalid', () => {})`]);
    return;
  }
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

// One-worker root in a Windows guest outlived a fixed 30-minute command limit, and the round reported only "failed
// root". The rule: a stage with time left gets a limit above zero that ends by the check's deadline and within its cap,
// and only that cap or that deadline cuts it short; a stage with no time left gets no limit at all, so it never starts.
test('no stage runs unbounded or past the deadline, and only its cap or the deadline cuts it short', async () => {
  const { roundDeadline, stageCap, stageLimit } = await import('./stage.mjs');
  const start = Date.UTC(2026, 11, 17, 15);
  // A 5,400-second round leaves 88 minutes once its two-minute reserve is set aside.
  const deadline = roundDeadline('5400', start);
  assert.equal(deadline, start + 88 * 60_000);
  const serial = stageCap('root', 'win32', '1');
  const other = stageCap('e2e', 'win32', '1');
  assert.deepEqual([serial, other], [Infinity, 1_800_000]);
  for (const args of [['root', 'win32', '4'], ['root', 'win32', undefined], ['root', 'win32', '01'], ['root', 'linux', '1'],
    ['root', 'darwin', '1'], ['guards', 'win32', '1'], ['icons', 'win32', '1'], ['Root', 'win32', '1']]) {
    assert.equal(stageCap(...args), 1_800_000, JSON.stringify(args));
  }
  assert.equal(stageLimit(serial, deadline, start), 5_280_000);
  assert.equal(stageLimit(other, deadline, start), 1_800_000);
  assert.equal(stageLimit(serial, deadline, deadline - 1_800_001), 1_800_001);
  assert.equal(stageLimit(other, deadline, deadline - 1_800_001), 1_800_000);
  assert.equal(stageLimit(other, deadline, deadline - 1), 1);
  for (const now of [deadline, deadline + 1, deadline + 60_000]) assert.equal(stageLimit(serial, deadline, now), 0);
  // Every whole millisecond within 3 of the deadline, of each cap and of the whole round, for each kind of cap.
  const edges = [0, 1, 1_800_000, 5_280_000].flatMap(edge => [-3, -2, -1, 0, 1, 2, 3].map(step => edge + step));
  let cases = 0;
  for (const cap of [1, 1_800_000, Infinity]) for (const left of edges) {
    const now = deadline - left;
    const limit = stageLimit(cap, deadline, now);
    if (left < 1) assert.equal(limit, 0);
    else {
      assert.ok(Number.isInteger(limit) && limit >= 1 && limit <= cap && now + limit <= deadline, `${cap} ${left}`);
      assert.ok(limit === cap || now + limit === deadline, `${cap} ${left}`);
    }
    cases++;
  }
  assert.equal(cases, 3 * 28);
});

test('a controller that passes no round length gets the 5,400-second Linux round it always had', async () => {
  const { roundDeadline } = await import('./stage.mjs');
  assert.equal(roundDeadline(undefined, 0), 5_280_000);
  for (const seconds of ['', '0', '-1', '1.5', '1e3', ' 60', '60 ', '1000000']) {
    assert.throws(() => roundDeadline(seconds, 0), /whole seconds/, JSON.stringify(seconds));
  }
});

test('a stage that outlives its limit fails even if it exits 0, and one with no time left never starts', async t => {
  const { runStage } = await import('./stage.mjs');
  // Left alone, the stand-in ends by itself after 20 seconds with status 7, so a missing limit fails instead of hanging.
  const slow = runStage(Infinity, process.execPath,
    ['-e', `process.on('SIGTERM', () => process.exit(0)); setTimeout(() => process.exit(7), 20000)`], { encoding: 'utf8' },
    Date.now() + 2000);
  assert.deepEqual([slow.timedOut, slow.failed, slow.error?.code], [true, true, 'ETIMEDOUT']);
  const { tmpdir } = await import('node:os');
  const folder = fs.mkdtempSync(`${tmpdir()}/stage-`);
  t.after(() => fs.rmSync(folder, { recursive: true }));
  const marker = `${folder}/started`;
  const write = ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`];
  const late = runStage(Infinity, process.execPath, write, { encoding: 'utf8' }, Date.now() - 1);
  assert.deepEqual([late.timedOut, late.failed, late.status, fs.existsSync(marker)], [true, true, null, false]);
  // The same command with time left does write its marker, so the missing marker above means it never started.
  const control = runStage(1_800_000, process.execPath, write, { encoding: 'utf8' }, Date.now() + 60_000);
  assert.deepEqual([control.timedOut, control.failed, control.status, fs.readFileSync(marker, 'utf8')], [false, false, 0, 'started']);
});

// A Windows round failed with EBUSY on the installed app's second start: the journey read the port file as soon as it
// existed, while it was still open. The rule: whatever part of the file is written so far, and while Windows refuses to
// share it, the journey keeps waiting, and it connects only to the address the app wrote in full.
test('the journey takes the debugging address only once the port file is whole and can be read', async t => {
  const { debuggerEndpoint } = await import('./endpoint.mjs');
  const { tmpdir } = await import('node:os');
  const folder = fs.mkdtempSync(`${tmpdir()}/endpoint-`);
  t.after(() => fs.rmSync(folder, { recursive: true }));
  const win = process.platform === 'win32';
  // Chromium 156 opens the file with no sharing on Windows. libuv's UV_FS_O_EXLOCK does the same there, and Node has no
  // name for it.
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | (win ? 0x10000000 : 0);
  const written = '43481\n/devtools/browser/f3ae8531-8c80-4380-8eb4-3d3d677dbcd1'; // as Electron 45.6.1 wrote it
  for (let cut = 0; cut <= written.length; cut++) {
    const file = path.join(folder, `${cut}`);
    let held;
    const steps = [
      () => {
        held = fs.openSync(file, flags);
        fs.writeSync(held, written.slice(0, cut));
        if (win) assert.throws(() => fs.readFileSync(file), { code: 'EBUSY' });
      },
      () => {
        fs.writeSync(held, written.slice(cut));
        fs.closeSync(held);
        held = undefined;
      },
    ];
    // The wait asks whether the app still runs after each look that found no address, so the writer moves on exactly then.
    const endpoint = await debuggerEndpoint(file, () => { steps.shift()(); return true; }, 1)
      .finally(() => { if (held !== undefined) fs.closeSync(held); });
    assert.equal(endpoint, 'ws://127.0.0.1:43481/devtools/browser/f3ae8531-8c80-4380-8eb4-3d3d677dbcd1', `cut at ${cut}`);
  }
});

test('staged reads optional upgradeFrom only for Windows exe manifests', async t => {
  const { staged } = await import('./packages.mjs');
  const { tmpdir } = await import('node:os');
  const folder = fs.mkdtempSync(`${tmpdir()}/staged-`);
  t.after(() => fs.rmSync(folder, { recursive: true }));
  const pkgHash = 'a'.repeat(64);
  const prevHash = 'b'.repeat(64);
  fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify({
    revision: '0'.repeat(40), kind: 'exe',
    package: { path: 'Packdeck-Setup.exe', sha256: pkgHash },
    upgradeFrom: { path: 'Packdeck-Setup-0.2.0.exe', sha256: prevHash },
  }));
  const withUpgrade = staged(folder);
  assert.equal(withUpgrade.file, path.join(folder, 'Packdeck.exe'));
  assert.equal(withUpgrade.sha256, pkgHash);
  assert.equal(withUpgrade.upgradeFrom, path.join(folder, 'previous.exe'));
  assert.equal(withUpgrade.upgradeFromHash, prevHash);

  fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify({
    revision: '0'.repeat(40), kind: 'exe',
    package: { path: 'Packdeck-Setup.exe', sha256: pkgHash },
  }));
  const plain = staged(folder);
  assert.equal(plain.upgradeFrom, undefined);

  fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify({
    revision: '0'.repeat(40), kind: 'AppImage',
    package: { path: 'Packdeck.AppImage', sha256: pkgHash },
    upgradeFrom: { path: 'prev.AppImage', sha256: prevHash },
  }));
  assert.throws(() => staged(folder), assert.AssertionError);
});

test('built picks up upgrade-from.json only for Windows exe candidates', async t => {
  const { built } = await import('./packages.mjs');
  const { tmpdir } = await import('node:os');
  const folder = fs.mkdtempSync(`${tmpdir()}/built-`);
  t.after(() => fs.rmSync(folder, { recursive: true }));
  const releaseDir = path.join(folder, 'release');
  const candidateDir = path.join(folder, 'candidate');
  fs.mkdirSync(releaseDir);
  fs.mkdirSync(candidateDir);
  fs.writeFileSync(path.join(releaseDir, 'Packdeck Setup 0.2.0.exe'), 'setup-bytes');
  const prevHash = 'c'.repeat(64);
  const plain = built({ platform: 'win32', releaseDir, candidateDir });
  assert.equal(plain.kind, 'exe');
  assert.equal(plain.upgradeFrom, undefined);

  fs.writeFileSync(path.join(candidateDir, 'upgrade-from.json'), JSON.stringify({ sha256: prevHash }));
  const withUpgrade = built({ platform: 'win32', releaseDir, candidateDir });
  assert.equal(withUpgrade.upgradeFrom, path.join(candidateDir, 'previous.exe'));
  assert.equal(withUpgrade.upgradeFromHash, prevHash);

  fs.writeFileSync(path.join(candidateDir, 'upgrade-from.json'), JSON.stringify({ sha256: 'not-a-hash' }));
  assert.throws(() => built({ platform: 'win32', releaseDir, candidateDir }), assert.AssertionError);
});

test('snapshotFiles and assertFilesIntact detect changed, missing, and extra local data files', async t => {
  const { assertFilesIntact, snapshotFiles } = await import('./packages.mjs');
  const { tmpdir } = await import('node:os');
  const folder = fs.mkdtempSync(`${tmpdir()}/upgrade-data-`);
  t.after(() => fs.rmSync(folder, { recursive: true }));
  fs.mkdirSync(path.join(folder, 'library'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'library', 'profiles.json'), '[{"name":"Daily"}]');
  fs.writeFileSync(path.join(folder, 'settings.json'), '{\r\n  "note": "café 茶"\r\n}\r\n');
  const before = snapshotFiles(folder);
  assert.doesNotThrow(() => assertFilesIntact(folder, before));

  fs.writeFileSync(path.join(folder, 'settings.json'), '{\n  "note": "café 茶"\n}\n');
  assert.throws(() => assertFilesIntact(folder, before), /local data changed/);

  fs.writeFileSync(path.join(folder, 'settings.json'), '{\r\n  "note": "café 茶"\r\n}\r\n');
  fs.writeFileSync(path.join(folder, 'extra.txt'), 'surprise');
  assert.throws(() => assertFilesIntact(folder, before), /local data changed/);

  fs.unlinkSync(path.join(folder, 'extra.txt'));
  fs.unlinkSync(path.join(folder, 'library', 'profiles.json'));
  assert.throws(() => assertFilesIntact(folder, before), /local data changed/);
});

test('verifyFuses checks all six configured electronFuses and fails on any mismatch', async () => {
  const { verifyFuses } = await import('./packages.mjs');
  const FuseV1Options = {
    RunAsNode: 0,
    EnableNodeOptionsEnvironmentVariable: 1,
    EnableNodeCliInspectArguments: 2,
    EnableEmbeddedAsarIntegrityValidation: 3,
    OnlyLoadAppFromAsar: 4,
    EnableCookieEncryption: 5,
  };
  const constants = { FuseState: { ENABLE: 49, DISABLE: 48 } };
  const goodWire = [48, 48, 48, 49, 49, 49];
  const count = await verifyFuses('Packdeck.exe', 'desktop/package.json', {
    fuses: { FuseV1Options, getCurrentFuseWire: async () => goodWire },
    constants,
  });
  assert.equal(count, 6);
  for (let index = 0; index < 6; index++) {
    const badWire = [...goodWire];
    badWire[index] = badWire[index] === 49 ? 48 : 49;
    await assert.rejects(() => verifyFuses('Packdeck.exe', 'desktop/package.json', {
      fuses: { FuseV1Options, getCurrentFuseWire: async () => badWire },
      constants,
    }), assert.AssertionError);
  }
});

// The deb has to bring every library the app links to a bare Debian or Ubuntu. These are the readings of the 0.3.0
// package built with electron-builder's default list: it installed there without ALSA and GBM, so the app could not start.
test('the deb declares every library the app links, and a list without ALSA and GBM is refused', async () => {
  const { undeclaredLibraries } = await import('./packages.mjs');
  const linked = ['ld-linux-x86-64.so.2', 'libX11.so.6', 'libXcomposite.so.1', 'libXdamage.so.1', 'libXext.so.6', 'libXfixes.so.3',
    'libXrandr.so.2', 'libasound.so.2', 'libatk-1.0.so.0', 'libatk-bridge-2.0.so.0', 'libatspi.so.0', 'libc.so.6', 'libcairo.so.2',
    'libcups.so.2', 'libdbus-1.so.3', 'libdl.so.2', 'libexpat.so.1', 'libgbm.so.1', 'libgcc_s.so.1', 'libgio-2.0.so.0',
    'libglib-2.0.so.0', 'libgobject-2.0.so.0', 'libgtk-3.so.0', 'libm.so.6', 'libnspr4.so', 'libnss3.so', 'libnssutil3.so',
    'libpango-1.0.so.0', 'libpthread.so.0', 'libsmime3.so', 'libudev.so.1', 'libxcb.so.1', 'libxkbcommon.so.0'];
  const defaults = ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libatspi2.0-0', 'libuuid1', 'libsecret-1-0'];
  assert.deepEqual(undeclaredLibraries(linked, defaults), ['libasound.so.2', 'libgbm.so.1']);
  // On Ubuntu 24.04 this name alone installs another sound library.
  assert.deepEqual(undeclaredLibraries(linked, [...defaults, 'libgbm1', 'libasound2']), ['libasound.so.2']);
  const { depends } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).build.deb;
  assert.deepEqual(undeclaredLibraries(linked, depends), []);
  assert.deepEqual(undeclaredLibraries([...linked, 'libpipewire-0.3.so.0'], depends), ['libpipewire-0.3.so.0']);
});

// Intent: defaultUserData resolves Electron's default userData folder on macOS (~/Library/Application Support) and
// Linux ($XDG_CONFIG_HOME when absolute, otherwise ~/.config), never reading APPDATA on non-Windows and failing closed
// when HOME is needed but missing, empty, or relative.
test('defaultUserData resolves Linux XDG or .config and macOS Application Support without reading APPDATA', async () => {
  const { defaultUserData } = await import('./packages.mjs');
  const homes = [
    { value: '/trial/home', base: '/trial/home' },
    { value: '/Users/trial/', base: '/Users/trial' },
    { value: '/trial/home café', base: '/trial/home café' },
    { value: undefined, base: null },
    { value: '', base: null },
    { value: '   ', base: null },
    { value: 'relative/home', base: null },
    { value: 'C:\\Users\\trial', base: null },
  ];
  const xdgs = [
    { value: '/trial/xdg', base: '/trial/xdg' },
    { value: '/trial/xdg/', base: '/trial/xdg' },
    { value: '/trial/café config', base: '/trial/café config' },
    { value: undefined, base: null },
    { value: '', base: null },
    { value: '   ', base: null },
    { value: 'relative/xdg', base: null },
    { value: ' /trial/xdg', base: null },
    { value: 'C:\\Users\\trial\\AppData\\Roaming', base: null },
  ];
  const noises = [
    {},
    { APPDATA: '/canary/appdata' },
    { appdata: '/canary/lower' },
    { AppData: '/canary/mixed' },
    { APPDATA: '/canary/appdata', xdg_config_home: '/canary/lower-xdg', home: '/canary/lower-home' },
  ];
  const productNames = [undefined, 'Packdeck', 'Packdeck Beta'];
  let cases = 0;
  for (const platform of ['linux', 'darwin', 'freebsd']) {
    for (const home of homes) {
      for (const xdg of xdgs) {
        for (const noise of noises) {
          for (const productName of productNames) {
            const env = { ...noise };
            if (home.value !== undefined) env.HOME = home.value;
            if (xdg.value !== undefined) env.XDG_CONFIG_HOME = xdg.value;
            const call = () => defaultUserData(productName, { platform, env });
            const name = productName ?? 'Packdeck';
            const label = JSON.stringify({ platform, env, productName });
            if (platform === 'darwin') {
              if (home.base === null) assert.throws(call, assert.AssertionError, label);
              else assert.equal(call(), `${home.base}/Library/Application Support/${name}`, label);
            } else if (xdg.base !== null) {
              assert.equal(call(), `${xdg.base}/${name}`, label);
            } else if (home.base === null) {
              assert.throws(call, assert.AssertionError, label);
            } else {
              assert.equal(call(), `${home.base}/.config/${name}`, label);
            }
            cases++;
          }
        }
      }
    }
  }
  assert.equal(cases, 3 * 8 * 9 * 5 * 3);

  // Spawn a clean child process so default process.env lookup is checked without mutating this runner's environment.
  if (process.platform !== 'win32') {
    const { execFileSync } = await import('node:child_process');
    const mod = new URL('./packages.mjs', import.meta.url).href;
    const probe = env => execFileSync(process.execPath, ['--input-type=module', '-e',
      `import { defaultUserData } from ${JSON.stringify(mod)}; console.log(defaultUserData());`],
      { env, encoding: 'utf8' }).trim();
    const withoutXdg = probe({ HOME: '/trial/home', APPDATA: '/canary/appdata' });
    const withXdg = probe({ HOME: '/trial/home', APPDATA: '/canary/appdata', XDG_CONFIG_HOME: '/trial/xdg' });
    if (process.platform === 'darwin') {
      assert.equal(withoutXdg, '/trial/home/Library/Application Support/Packdeck');
      assert.equal(withXdg, '/trial/home/Library/Application Support/Packdeck');
    } else {
      assert.equal(withoutXdg, '/trial/home/.config/Packdeck');
      assert.equal(withXdg, '/trial/xdg/Packdeck');
    }
  }
});
