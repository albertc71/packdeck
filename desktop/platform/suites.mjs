import assert from 'node:assert/strict';

// Only the source run can change individual built files. A packaged app reads them from its sealed archive.
const sourceOnly = new Map([
  ["keys typed while the palette's results load stay in the palette, and Escape closes only it", 'delays a built file of the unpacked app'],
  ["Escape dismisses an item's panel while its file is still loading", 'holds a built file of the unpacked app'],
  ['a screen whose file cannot load says so and leaves the panel usable', 'breaks built files of the unpacked app'],
  ["a switch and each file change reach a large library's panel as changes alone, equal to a fresh read", 'records in a built file of the unpacked app'],
  ['after the engine stops, and after changes that do not fit, the panel gets the whole library as it is on disk', "records in a built file of the unpacked app, and finds the engine's process in /proc"],
  ['crew badges, Loadout, Codex states and servers switched together show what a fresh read of the files gives', 'records in a built file of the unpacked app'],
  ['a relaunch shows the last library locked, then the library as it is on disk with its switches working', 'holds a built file of the unpacked app'],
  ["a failed check takes the last library away, and a damaged copy or another home's is never shown", 'holds a built file of the unpacked app'],
]);
const windowsOnly = new Map([
  ['Ask can open the same private store during another Windows first-use setup', ''],
  ['Ask history and capacity scans survive Windows first-use candidate cleanup', ''],
  ['Ask refuses a Windows history scan if the accounts folder stops being private', ''],
  ['Ask refuses a replacement Windows private lock parent during first-use setup', ''],
  ['Ask Cancel interrupts a Windows transcript publication retry without keeping the answer', 'Windows retries transient sharing errors'],
  ['private files refuse an unsafe temporary file before writing, and anything changed after its check', 'the check is changed through Windows access lists'],
]);

// Tests that run only on Linux x64 and skip with no reason elsewhere. The reporter names whole files of them.
const linuxOnly = new Set([
  'Linux account reads tolerate competing lock claims but not shared permissions',
  'local view approval, explicit open and CLI withdrawal',
  'harness skill switch: approval, preview, Apply and Undo',
  'an AI route shows its choice before Send, and a link parser its destination before fetching',
]);
const linuxReasons = new Set(['runs only on Linux x64', "the report reads Linux's /proc", 'the Xvfb launcher runs only on Linux', 'the tray test runs only on Linux',
  "records in a built file of the unpacked app, and finds the engine's process in /proc", 'test isolation is checked only on Linux']);
// Linux tray journeys that need a private session bus and PyGObject, which the offline boundary omits.
const linuxTrayTests = new Set([
  'PACK-586 kept in the tray, a confirmed profile switches with no window, a changed one opens its preview, and an idle app stops its engine',
  'staying in the tray tells of a waiting Antigravity permission question, lets the person answer, and reopening shows the running Send',
]);
// Tests of process groups, POSIX file modes and names that skip with no reason on Windows.
const posixOnly = new Set([
  'proofs disconnect and quit main first, retaining both UI and exit failures',
  'an early main exit sweeps the surviving helper during the journey',
  'a wrapper exit does not signal the live Electron group',
  'Studio keeps literal POSIX backslashes separate and refuses trimmed tagging aliases',
  'a recovery leaves an unreadable folder Packdeck did not publish alone and still finishes',
]);

const olderThanFfi = version => {
  const [major, minor] = version.split('.').map(Number);
  return major < 26 || (major === 26 && minor < 1);
};

// A skipped assertion has to name a known limitation. Never print a test name or its diagnostic in a public job.
function category(name, reason, suite, exe, platform, node) {
  const win = platform === 'win32';
  if (name === 'the packaged app carries every configured fuse' && suite === 'e2e' && (!exe || exe.endsWith('.AppImage'))) return 'separate-fuses';
  if (suite === 'e2e' && exe && sourceOnly.get(name) === reason) return 'source-only';
  if (suite === 'root') {
    if (!win && windowsOnly.get(name) === reason) return 'windows';
    if (!win && platform !== 'darwin' && name === 'Cancel during account privacy checks prevents Codex and Grok Send before dispatch'
        && reason === 'privacy checks run a subprocess on Windows and macOS') return 'windows-or-mac';
    if (/^(this volume tells letter case apart|the disk tells letter cases apart|only a volume that treats letter case|no case-sensitive folder|requires a case-sensitive)/i.test(reason)) return 'volume-case';
    if (reason.startsWith('set PACKDECK_TEST_NO_BIRTH_TIME_DIR')) return 'volume-birthtime';
    if (reason === 'macOS access entries' && platform !== 'darwin') return 'mac-acl';
    if (reason === 'disconnected Antigravity') return 'disconnected';
    if (!win && !reason && /^(the Windows job launcher|when Packdeck cannot confirm claude stopped)/.test(name)) return 'windows-job';
    // Node.js 26.1 is the first with node:ffi, so a newer one that skips this has a real gap. The category is an old one
    // because the hosted controller comes from the base revision and refuses a category it does not know.
    if (win && olderThanFfi(node) && reason === 'this Node.js has no node:ffi') return 'windows-job';
    if (win && !reason && /^(cancelling a Claude Code Send|a Claude Code Send whose output)/.test(name)) return 'posix-group';
    // A standard Windows account may not make links to files, and Packdeck compares a hook's program there by its written
    // path, through no linked folder.
    if (win && /^(this computer cannot make links|this account cannot make file links|links cannot be made here|Links to files need a right that Windows accounts lack by default\.|Packdeck follows no folder link on Windows)$/.test(reason)) return 'links';
    // chmod closes no folder on Windows. Elsewhere this reason means that the tests run as root, which stays refused.
    if (win && reason === 'needs a folder its owner cannot write to') return 'posix';
  }
  // The offline boundary offers no session bus and no PyGObject.
  if (platform === 'linux' && suite === 'e2e' && linuxTrayTests.has(name) && reason === 'needs dbus-daemon and python3 with PyGObject') return 'disconnected';
  if (platform !== 'linux' && (reason ? linuxReasons.has(reason) : linuxOnly.has(name))) return 'linux-only';
  if (win && !reason && posixOnly.has(name)) return 'posix';
  if (win && reason === 'Windows lets a path pass through a folder it may not list') return 'posix';
  if (!win && /^(only Windows|folder owners apart|the job launcher runs only on Windows|jobs exist only on Windows|Git's read-only object)/.test(reason)) return 'windows';
  if (win && /^(Windows (has no|reads no|finds only)|a Windows console|the watcher runs only|the (slow git|stuck git|login shell)|POSIX (stand-in|executable search|access bits)|needs macOS or Linux|needs script\(1\)|the [\d.]+ personal command has no native Windows launcher)/.test(reason)) return 'posix';
}

// Each skipped test with the known limitation that covers it, if any. It reads no counts, so the skips of a run that
// also failed can be judged.
export function skips(text, suite, exe, platform = process.platform, node = process.versions.node) {
  const found = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*ok \d+ - (.+?) # SKIP(?: (.*))?$/);
    if (match) found.push({ name: match[1], kind: category(match[1], match[2] || '', suite, exe, platform, node) });
  }
  return found;
}

// The guard suite passes another platform and Node.js version to check their rules wherever it runs.
export function report(text, suite, exe, unexpectedSkip, platform = process.platform, node = process.versions.node) {
  const count = field => {
    const rows = [...text.matchAll(new RegExp(`^[#ℹ] ${field} (\\d+)\\s*$`, 'gm'))];
    assert.equal(rows.length, 1, field);
    return Number(rows[0][1]);
  };
  const passed = count('pass');
  const skipped = count('skipped');
  assert.ok(passed > 0 && passed + skipped === count('tests'));
  if (suite === 'guards' || suite === 'worker' || suite === 'portable-release') assert.equal(skipped, 0, 'skipped safety checks');
  const reasons = {};
  for (const { name, kind } of skips(text, suite, exe, platform, node)) {
    if (!kind) {
      unexpectedSkip?.(name);
      throw Error('unexpected skip');
    }
    reasons[kind] = (reasons[kind] || 0) + 1;
  }
  assert.equal(Object.values(reasons).reduce((a, b) => a + b, 0), skipped);
  if (suite === 'e2e' && platform === 'linux') {
    assert.match(text, /^\s*# Copy's clipboard check passed on X display \/tmp\/packdeck-xvfb\.[a-zA-Z0-9]{6}\/tmp\/\.X11-unix\/X\d+$/m);
  }
  if (suite === 'e2e' && exe && !exe.endsWith('.AppImage')) {
    assert.match(text, /^ok \d+ - the packaged app carries every configured fuse\s*$/m);
  }
  console.log(`CHECK ${suite} passed=${passed} skipped=${skipped} ${JSON.stringify(reasons)}`);
}
