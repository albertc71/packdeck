import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { verify } from './evidence.mjs';

const release = path.resolve('desktop/release');
const work = path.resolve('..');
export const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function unique(folder, pattern) {
  const entries = fs.readdirSync(folder).filter(name => pattern.test(name));
  assert.equal(entries.length, 1);
  return path.join(folder, entries[0]);
}

export function built() {
  const kind = { linux: 'AppImage', win32: 'exe', darwin: 'dmg' }[process.platform];
  const file = unique(release, new RegExp(`\\.${kind}$`));
  const candidate = { kind, file, sha256: digest(file) };
  if (kind === 'AppImage') {
    const deb = unique(release, /\.deb$/);
    console.log(`CHECK deb-built-only ${digest(deb)}`);
    candidate.unpacked = unique(path.join(release, 'linux-unpacked'), /^packdeck(-desktop)?$/);
    candidate.unpackedHash = digest(candidate.unpacked);
  }
  return candidate;
}

export function staged() {
  const folder = process.env.PACKDECK_CANDIDATE_DIR || path.join(work, 'candidate');
  const manifest = JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json')));
  return { kind: manifest.kind, file: path.join(folder, 'Packdeck.' + manifest.kind), sha256: manifest.package.sha256,
    unpacked: path.join(folder, 'unpacked'), unpackedHash: manifest.unpacked?.sha256 };
}

export async function install(candidate, run) {
  const { kind, file, sha256, unpacked, unpackedHash } = candidate;
  console.log(`CHECK candidate ${kind} ${verify(file, sha256)}`);
  const target = path.join(work, 'installed');
  fs.mkdirSync(target);
  let exe;
  if (kind === 'AppImage') {
    exe = file;
    console.log(`CHECK unpacked ${verify(unpacked, unpackedHash)}`);
  } else if (kind === 'dmg') {
    const mount = path.join(work, 'mount');
    run('mount', ['hdiutil', 'attach', '-readonly', '-nobrowse', '-mountpoint', mount, file]);
    try {
      run('copy', ['ditto', path.join(mount, 'Packdeck.app'), path.join(target, 'Packdeck.app')]);
    } finally { run('eject', ['hdiutil', 'detach', mount]); }
    exe = path.join(target, 'Packdeck.app/Contents/MacOS/Packdeck');
  } else if (kind === 'exe') {
    run('install', [file, '/S', `/D=${target}`]);
    exe = path.join(target, 'Packdeck.exe');
  } else {
    assert.equal(kind, 'deb');
    // Never elevate the test process. The worker pair ships outside the ASAR.
    run('compare-deb', ['dpkg-deb', '-x', file, target]);
    const dir = '/opt/Packdeck';
    const extracted = path.join(target, dir);
    const binary = unique(extracted, /^packdeck(-desktop)?$/);
    exe = path.join(dir, path.basename(binary));
    verify(exe, digest(binary));
    for (const resource of ['app.asar', 'runner/client.mjs', 'runner/packdeck-worker']) {
      verify(path.join(dir, 'resources', resource), digest(path.join(extracted, 'resources', resource)));
    }
  }
  const matched = verify(file, sha256) === sha256;
  const binary = kind === 'AppImage' ? unpacked : exe;
  const { default: fuses } = await import('@electron/fuses');
  const { default: constants } = await import('@electron/fuses/dist/constants.js');
  const wire = await fuses.getCurrentFuseWire(binary);
  const config = JSON.parse(fs.readFileSync('desktop/package.json')).build.electronFuses;
  const flags = Object.entries(config).filter(([name]) => name !== 'resetAdHocDarwinSignature');
  assert.equal(flags.length, 6);
  for (const [name, enabled] of flags) {
    const option = fuses.FuseV1Options[name[0].toUpperCase() + name.slice(1)];
    assert.equal(wire[option], enabled ? constants.FuseState.ENABLE : constants.FuseState.DISABLE, name);
  }
  console.log(`CHECK fuses ${flags.length}`);
  return { exe, binaryHash: digest(binary), sha256, file, matched, fuses: flags.length };
}
