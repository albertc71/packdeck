import assert from 'node:assert/strict';

// Only the source run can delay or remove individual chunks. A packaged app reads them from its sealed archive.
const sourceOnly = new Map([
  ["keys typed while the palette's results load stay in the palette, and Escape closes only it", 'delays a built file of the unpacked app'],
  ['Escape dismisses the inspector while its file is still loading', 'holds a built file of the unpacked app'],
  ['a screen whose file cannot load says so and leaves the panel usable', 'breaks built files of the unpacked app'],
]);
const windowsOnly = new Map([
  ['Ask can open the same private store during another Windows first-use setup', ''],
  ['Ask history and capacity scans survive Windows first-use candidate cleanup', ''],
  ['Ask refuses a Windows history scan if the accounts folder stops being private', ''],
  ['Ask refuses a replacement Windows private lock parent during first-use setup', ''],
  ['Ask Cancel interrupts a Windows transcript publication retry without keeping the answer', 'Windows retries transient sharing errors'],
  ['private files refuse an unsafe temporary file before writing, and anything changed after its check', 'the check is changed through Windows access lists'],
]);

// A skipped assertion has to name a known limitation. Never print a test name or its diagnostic in a public job.
function category(name, reason, suite, exe, platform) {
  const win = platform === 'win32';
  if (name === 'the packaged app carries every configured fuse' && suite === 'e2e' && (!exe || exe.endsWith('.AppImage'))) return 'separate-fuses';
  if (suite === 'e2e' && exe && sourceOnly.get(name) === reason) return 'source-only';
  if (suite === 'root') {
    if (!win && windowsOnly.get(name) === reason) return 'windows';
    if (!win && platform !== 'darwin' && name === 'Cancel during account privacy checks prevents Codex and Grok Send before dispatch'
        && reason === 'privacy checks run a subprocess on Windows and macOS') return 'windows-or-mac';
    if (/^(this volume tells letter case apart|the disk tells letter cases apart|only a volume that treats letter case|no case-sensitive folder)/i.test(reason)) return 'volume-case';
    if (reason.startsWith('set PACKDECK_TEST_NO_BIRTH_TIME_DIR')) return 'volume-birthtime';
    if (reason === 'macOS access entries' && platform !== 'darwin') return 'mac-acl';
    if (reason === 'disconnected Antigravity') return 'disconnected';
    if (!win && !reason && /^(the Windows job launcher|when Packdeck cannot confirm claude stopped)/.test(name)) return 'windows-job';
    if (win && !reason && /^(cancelling a Claude Code Send|a Claude Code Send whose output)/.test(name)) return 'posix-group';
  }
  if (!win && /^(only Windows|folder owners apart|the job launcher runs only on Windows|jobs exist only on Windows|Git's read-only object)/.test(reason)) return 'windows';
  if (win && /^(Windows (has no|reads no|finds only)|a Windows console|the watcher runs only|the (slow git|stuck git|login shell)|POSIX stand-in|needs macOS or Linux|needs script\(1\))/.test(reason)) return 'posix';
}

// The guard suite passes another platform to check that platform's rules wherever it runs.
export function report(text, suite, exe, unexpectedSkip, platform = process.platform) {
  const count = field => {
    const rows = [...text.matchAll(new RegExp(`^[#ℹ] ${field} (\\d+)\\s*$`, 'gm'))];
    assert.equal(rows.length, 1, field);
    return Number(rows[0][1]);
  };
  const passed = count('pass');
  const skipped = count('skipped');
  assert.ok(passed > 0 && passed + skipped === count('tests'));
  if (suite === 'guards' || suite === 'worker') assert.equal(skipped, 0, 'skipped safety checks');
  const reasons = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*ok \d+ - (.+?) # SKIP(?: (.*))?$/);
    if (!match) continue;
    const kind = category(match[1], match[2] || '', suite, exe, platform);
    if (!kind) {
      unexpectedSkip?.(match[1]);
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
