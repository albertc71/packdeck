import assert from 'node:assert/strict';

// A skipped assertion has to name a known limitation. Never print a test name or its diagnostic in a public job.
function category(name, reason, suite, exe) {
  const win = process.platform === 'win32';
  if (name === 'the packaged app carries every configured fuse' && suite === 'e2e' && (!exe || exe.endsWith('.AppImage'))) return 'separate-fuses';
  if (suite === 'root') {
    if (/^(this volume tells letter case apart|the disk tells letter cases apart|only a volume that treats letter case|no case-sensitive folder)/i.test(reason)) return 'volume-case';
    if (reason.startsWith('set PACKDECK_TEST_NO_BIRTH_TIME_DIR')) return 'volume-birthtime';
    if (reason === 'macOS access entries' && process.platform !== 'darwin') return 'mac-acl';
    if (reason === 'disconnected Antigravity') return 'disconnected';
    if (!win && !reason && /^(the Windows job launcher|when Packdeck cannot confirm claude stopped)/.test(name)) return 'windows-job';
    if (win && !reason && /^(cancelling a Claude Code Send|a Claude Code Send whose output)/.test(name)) return 'posix-group';
  }
  if (!win && /^(only Windows|folder owners apart|the job launcher runs only on Windows|jobs exist only on Windows|Git's read-only object)/.test(reason)) return 'windows';
  if (win && /^(Windows (has no|reads no|finds only)|a Windows console|the watcher runs only|the (slow git|stuck git|login shell)|POSIX stand-in|needs macOS or Linux|needs script\(1\))/.test(reason)) return 'posix';
  throw Error('unexpected skip');
}

export function report(text, suite, exe) {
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
    const kind = category(match[1], match[2] || '', suite, exe);
    reasons[kind] = (reasons[kind] || 0) + 1;
  }
  assert.equal(Object.values(reasons).reduce((a, b) => a + b, 0), skipped);
  if (suite === 'e2e' && process.platform === 'linux') assert.match(text, /Copy's clipboard check passed on X display :\d+/);
  if (suite === 'e2e' && exe && !exe.endsWith('.AppImage')) {
    assert.match(text, /^ok \d+ - the packaged app carries every configured fuse\s*$/m);
  }
  console.log(`CHECK ${suite} passed=${passed} skipped=${skipped} ${JSON.stringify(reasons)}`);
}
