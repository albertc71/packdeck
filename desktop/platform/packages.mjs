import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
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

function powershell(script, input) {
  const prelude = "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'\n"
    + "$in = [Console]::In.ReadToEnd() | ConvertFrom-Json\n";
  const encoded = Buffer.from(prelude + script, 'utf16le').toString('base64');
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  const result = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { input: JSON.stringify(input ?? {}), encoding: 'utf8', timeout: 120_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

const NSIS_STATE_SCRIPT = `
$target = [System.IO.Path]::GetFullPath([string]$in.target).TrimEnd('\\')
$keys = @()
$base = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
if (Test-Path $base) {
  foreach ($item in Get-ChildItem $base -ErrorAction SilentlyContinue) {
    $props = Get-ItemProperty $item.PSPath -ErrorAction SilentlyContinue
    if (-not $props) { continue }
    $loc = if ($props.InstallLocation) { [string]$props.InstallLocation } else { '' }
    $uninst = if ($props.UninstallString) { [string]$props.UninstallString } else { '' }
    $name = if ($props.DisplayName) { [string]$props.DisplayName } else { '' }
    if ($name -like 'Packdeck*' -or $loc.TrimEnd('\\') -ieq $target -or $uninst.IndexOf($target, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
      $keys += $item.PSChildName
    }
  }
}
$shortcuts = @()
foreach ($folder in [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs')) {
  if ($folder -and (Test-Path $folder)) {
    foreach ($lnk in Get-ChildItem -Path $folder -Filter 'Packdeck*.lnk' -Recurse -ErrorAction SilentlyContinue) {
      $shortcuts += $lnk.FullName
    }
  }
}
[pscustomobject]@{ keys = @($keys | Sort-Object -Unique); shortcuts = @($shortcuts | Sort-Object -Unique) } | ConvertTo-Json -Compress
`;

const UNINSTALL_WAIT_SCRIPT = `
$target = [System.IO.Path]::GetFullPath([string]$in.target).TrimEnd('\\')
$deadline = (Get-Date).AddSeconds(60)
do {
  $procs = @(Get-CimInstance Win32_Process | Where-Object {
    $p = $_.ExecutablePath
    ($p -and $p.StartsWith($target + '\\', 'OrdinalIgnoreCase')) -or
    ($p -and $p -match '\\\\~nsu[^\\\\]*\\\\Un_.*\\.exe$')
  })
  $left = @()
  if (Test-Path $target) {
    $left = @(Get-ChildItem -Path $target -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
  }
  $base = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  $keysLeft = @()
  foreach ($key in @($in.keys)) {
    if (Test-Path (Join-Path $base $key)) { $keysLeft += $key }
  }
  $shortcutsLeft = @()
  foreach ($lnk in @($in.shortcuts)) {
    if (Test-Path $lnk) { $shortcutsLeft += $lnk }
  }
  if ($procs.Count -eq 0 -and $left.Count -eq 0 -and $keysLeft.Count -eq 0 -and $shortcutsLeft.Count -eq 0) { break }
  Start-Sleep -Milliseconds 500
} while ((Get-Date) -lt $deadline)
[pscustomobject]@{
  procs = $procs.Count
  files = $left
  keys = $keysLeft
  shortcuts = $shortcutsLeft
  exists = (Test-Path $target)
} | ConvertTo-Json -Compress
`;

export function defaultUserData(productName = 'Packdeck', options = {}) {
  const targetPlatform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (targetPlatform === 'win32') {
    const roaming = powershell("[Environment]::GetFolderPath('ApplicationData')");
    assert.ok(roaming, 'roaming ApplicationData path missing');
    return path.win32.join(roaming, productName);
  }
  if (targetPlatform === 'darwin') {
    assert.ok(typeof env.HOME === 'string' && path.posix.isAbsolute(env.HOME), 'HOME path missing');
    return path.posix.join(env.HOME, 'Library', 'Application Support', productName);
  }
  // Per the XDG spec, non-absolute XDG_CONFIG_HOME is ignored so defaultUserData always returns an absolute path.
  if (typeof env.XDG_CONFIG_HOME === 'string' && path.posix.isAbsolute(env.XDG_CONFIG_HOME)) {
    return path.posix.join(env.XDG_CONFIG_HOME, productName);
  }
  assert.ok(typeof env.HOME === 'string' && path.posix.isAbsolute(env.HOME), 'HOME path missing');
  return path.posix.join(env.HOME, '.config', productName);
}

export function nsisState(target) {
  return JSON.parse(powershell(NSIS_STATE_SCRIPT, { target }));
}

export function snapshotFiles(root) {
  const entries = {};
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        assert.ok(entry.isFile(), `expected regular file: ${full}`);
        entries[path.relative(root, full).replaceAll('\\', '/')] = digest(full);
      }
    }
  };
  walk(root);
  return entries;
}

export function assertFilesIntact(root, expected) {
  const actual = snapshotFiles(root);
  assert.deepEqual(actual, expected, 'local data changed');
}

// The declared dependency that brings each library Electron 45 links to a bare Debian 12 or 13 or Ubuntu 22.04, 24.04 or
// 26.04; libudev1, libc6 and libgcc-s1 are there already, because apt needs them. electron-builder's default list has no
// libgbm1 or ALSA, and setting build.deb.depends replaces that list, so package.json repeats it. ALSA needs both names:
// Ubuntu 24.04 fills plain libasound2 with liboss4-salsa-asound2, and older releases have no libasound2t64.
const BROUGHT_BY = {
  'libgtk-3-0': ['libgtk-3.so.0', 'libglib-2.0.so.0', 'libgobject-2.0.so.0', 'libgio-2.0.so.0', 'libatk-1.0.so.0',
    'libatk-bridge-2.0.so.0', 'libatspi.so.0', 'libcups.so.2', 'libdbus-1.so.3', 'libcairo.so.2', 'libpango-1.0.so.0',
    'libX11.so.6', 'libXcomposite.so.1', 'libXdamage.so.1', 'libXext.so.6', 'libXfixes.so.3', 'libXrandr.so.2',
    'libexpat.so.1', 'libxcb.so.1', 'libxkbcommon.so.0'],
  'libnss3': ['libnspr4.so', 'libnss3.so', 'libnssutil3.so', 'libsmime3.so'],
  'libgbm1': ['libgbm.so.1'],
  'libasound2t64 | libasound2': ['libasound.so.2'],
};
const ON_EVERY_SYSTEM = ['libudev.so.1', 'libc.so.6', 'libm.so.6', 'libdl.so.2', 'libpthread.so.0', 'libgcc_s.so.1', 'ld-linux-x86-64.so.2'];

// Every library linked by a program or library in the folder and not shipped in it, once each.
export function linkedLibraries(folder) {
  const files = fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name));
  const linked = new Set();
  for (const file of files) {
    const start = Buffer.alloc(4);
    const handle = fs.openSync(file);
    try { fs.readSync(handle, start, 0, 4, 0); } finally { fs.closeSync(handle); }
    if (!start.equals(Buffer.from('\x7fELF'))) continue;
    const result = spawnSync('readelf', ['-dW', file], { env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    for (const [, name] of result.stdout.matchAll(/\(NEEDED\)\s+Shared library: \[(.+)\]/g)) linked.add(name);
  }
  const shipped = new Set(files.map(file => path.basename(file)));
  return [...linked].filter(name => !shipped.has(name)).sort();
}

export function debDepends(file) {
  const control = spawnSync('sh', ['-c', 'ar p "$1" control.tar.xz | tar -xJO ./control', 'sh', file], { encoding: 'utf8' });
  assert.ifError(control.error);
  assert.equal(control.status, 0, control.stderr);
  const field = control.stdout.match(/^Depends: (.+)$/m);
  assert.ok(field, 'the deb declares no dependencies');
  return field[1].split(', ');
}

export function undeclaredLibraries(linked, depends) {
  const covered = new Set([...ON_EVERY_SYSTEM, ...depends.flatMap(name => BROUGHT_BY[name] ?? [])]);
  return linked.filter(name => !covered.has(name));
}

export function built(options = {}) {
  const targetPlatform = options.platform ?? process.platform;
  const releaseDir = options.releaseDir ?? release;
  const candidateDir = options.candidateDir ?? path.join(work, 'candidate');
  const kind = { linux: 'AppImage', win32: 'exe', darwin: 'dmg' }[targetPlatform];
  const file = unique(releaseDir, new RegExp(`\\.${kind}$`));
  const candidate = { kind, file, sha256: digest(file) };
  if (kind === 'AppImage') {
    const deb = unique(releaseDir, /\.deb$/);
    console.log(`CHECK deb-built-only ${digest(deb)}`);
    candidate.unpacked = unique(path.join(releaseDir, 'linux-unpacked'), /^packdeck(-desktop)?$/);
    candidate.unpackedHash = digest(candidate.unpacked);
    assert.deepEqual(undeclaredLibraries(linkedLibraries(path.dirname(candidate.unpacked)), debDepends(deb)), [],
      'the app links libraries its deb does not declare');
  }
  const upgradeFile = path.join(candidateDir, 'upgrade-from.json');
  if (kind === 'exe' && fs.existsSync(upgradeFile)) {
    const upgrade = JSON.parse(fs.readFileSync(upgradeFile, 'utf8'));
    assert.match(upgrade.sha256, /^[0-9a-f]{64}$/);
    candidate.upgradeFrom = path.join(candidateDir, 'previous.exe');
    candidate.upgradeFromHash = upgrade.sha256;
  }
  return candidate;
}

export function staged(folder = path.join(work, 'candidate')) {
  const manifest = JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8'));
  const candidate = {
    kind: manifest.kind,
    file: path.join(folder, 'Packdeck.' + manifest.kind),
    sha256: manifest.package.sha256,
    unpacked: path.join(folder, 'unpacked'),
    unpackedHash: manifest.unpacked?.sha256,
  };
  if (manifest.upgradeFrom) {
    assert.equal(manifest.kind, 'exe');
    candidate.upgradeFrom = path.join(folder, 'previous.exe');
    candidate.upgradeFromHash = manifest.upgradeFrom.sha256;
  }
  return candidate;
}

export async function verifyFuses(binary, configPath = 'desktop/package.json', fusesLib = null) {
  const fuses = fusesLib?.fuses ?? (await import('@electron/fuses')).default;
  const constants = fusesLib?.constants ?? (await import('@electron/fuses/dist/constants.js')).default;
  const wire = await fuses.getCurrentFuseWire(binary);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')).build.electronFuses;
  const flags = Object.entries(config).filter(([name]) => name !== 'resetAdHocDarwinSignature');
  assert.equal(flags.length, 6);
  for (const [name, enabled] of flags) {
    const option = fuses.FuseV1Options[name[0].toUpperCase() + name.slice(1)];
    assert.equal(wire[option], enabled ? constants.FuseState.ENABLE : constants.FuseState.DISABLE, name);
  }
  return flags.length;
}

export function installExe(file, target, run, label = 'install') {
  fs.mkdirSync(target, { recursive: true });
  run(label, [file, '/S', `/D=${target}`]);
  const exe = path.join(target, 'Packdeck.exe');
  assert.ok(fs.existsSync(exe), 'Packdeck.exe missing after NSIS install');
  return exe;
}

export function installedUninstallInfo(target, before = { keys: [], shortcuts: [] }) {
  const after = nsisState(target);
  const createdKeys = after.keys.filter(key => !before.keys.includes(key));
  const createdShortcuts = after.shortcuts.filter(shortcut => !before.shortcuts.includes(shortcut));
  assert.ok(createdKeys.length > 0, 'per-user Uninstall registry entry missing after NSIS install');
  return { keys: createdKeys, shortcuts: createdShortcuts };
}

export function uninstallExe(candidate, run) {
  const target = candidate.target;
  assert.ok(target && fs.existsSync(target), 'install directory missing before uninstall');
  const uninstaller = unique(target, /^Uninstall .*\.exe$/i);
  run('uninstall', [uninstaller, '/S']);
  const after = JSON.parse(powershell(UNINSTALL_WAIT_SCRIPT, {
    target,
    keys: candidate.uninstallKeys || [],
    shortcuts: candidate.createdShortcuts || [],
  }));
  assert.equal(after.procs, 0, 'uninstaller or app process still running');
  assert.deepEqual(after.files, [], `leftover files after uninstall: ${after.files.join(', ')}`);
  assert.deepEqual(after.keys, [], `leftover Uninstall keys after uninstall: ${after.keys.join(', ')}`);
  assert.deepEqual(after.shortcuts, [], `leftover shortcuts after uninstall: ${after.shortcuts.join(', ')}`);
  console.log('CHECK uninstalled');
}

export async function install(candidate, run, options = {}) {
  const { kind, file, sha256, unpacked, unpackedHash } = candidate;
  console.log(`CHECK candidate ${kind} ${verify(file, sha256)}`);
  const target = options.target ?? path.join(work, 'installed');
  if (kind !== 'exe') fs.mkdirSync(target);
  const before = kind === 'exe' && !options.before ? nsisState(target) : (options.before ?? { keys: [], shortcuts: [] });
  let exe;
  let uninstallKeys;
  let createdShortcuts;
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
    exe = installExe(file, target, run, options.label ?? 'install');
    const info = installedUninstallInfo(target, before);
    uninstallKeys = info.keys;
    createdShortcuts = info.shortcuts;
  } else if (kind === 'zip') {
    assert.equal(process.platform, 'win32');
    run('extract-zip', [path.join(process.env.SystemRoot, 'System32', 'tar.exe'), '-xf', file, '-C', target]);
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
  const fuses = await verifyFuses(binary);
  console.log(`CHECK fuses ${fuses}`);
  return { exe, binaryHash: digest(binary), sha256, file, matched, fuses, target,
    ...(kind === 'exe' ? { uninstallKeys, createdShortcuts } : {}) };
}
