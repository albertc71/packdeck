import { report } from './suites.mjs';
import { verify } from './evidence.mjs';
import { assertFilesIntact, built, defaultUserData, install, installExe, installedUninstallInfo, nsisState, snapshotFiles, staged, uninstallExe, digest } from './packages.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deniedRoutes, requireNoAttempts, decoys, requireDenied, requireDrained } from './boundary.mjs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { failedOutput, parseRootShard, roundDeadline, runStage, stageCap } from './stage.mjs';
import { stoppedStep } from './steps.mjs';

const [mode, port, revision, seconds, ...tests] = process.argv.slice(2);
const deadline = roundDeadline(seconds);
const root = path.resolve('..');
const cache = path.join(root, 'cache');
const home = path.join(root, 'home');
const linux = process.platform === 'linux';
const win = process.platform === 'win32';
const mac = process.platform === 'darwin';
const macHost = mac && process.env.PACKDECK_UNISOLATED_MAC_HOST === '1';
let localLookups = 0;
let phase = 'containment';
let last;
const reporter = `--test-reporter=${new URL('./reporter.mjs', import.meta.url).href}`;
function run(label, args, env = process.env) {
  phase = label;
  const graphical = linux && ['icons', 'ui', 'e2e', 'source-journey', 'package-journey'].includes(label) && mode !== 'cli';
  const audit = path.join(home, 'connect.log');
  if (graphical) {
    fs.rmSync(audit, { force: true });
    args = ['strace', '-f', '--seccomp-bpf', '-qq', '-yy', '-e', 'status=failed', '-e', 'trace=connect', '-o', audit, ...args];
  }
  const result = runStage(stageCap(label, process.platform, process.env.PACKDECK_TEST_CONCURRENCY),
    win && args[0] === 'npm' ? 'cmd.exe' : args[0],
    win && args[0] === 'npm' ? ['/d', '/c', 'npm.cmd', ...args.slice(1)] : args.slice(1),
    { env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }, deadline);
  const journeyed = result.failed && args.includes('desktop/platform/journey.mjs');
  last = { label, stdout: result.stdout, stderr: result.stderr, step: journeyed ? stoppedStep(result.stdout) : undefined };
  // A controller that passes no round length predates this record and refuses it, which would also drop the private
  // report that follows CHECK failed <stage>.
  if (result.timedOut && seconds !== undefined) console.log('CHECK timeout ' + label);
  if (result.failed) {
    for (const line of (result.stderr || '').split('\n')) {
      if (line.startsWith('ROOT ')) process.stderr.write(line + '\n');
    }
  }
  assert.ok(!result.failed, label);
  if (graphical) {
    // Chromium probes for a local IPv6 source address via UDP connect. No packet is sent. Never exempt
    // a TCP connection, sendto, another destination, or a route miss without that exact syscall.
    const lines = fs.readFileSync(audit, 'utf8').split('\n');
    fs.unlinkSync(audit);
    localLookups += lines.filter(line => /^\d+\s+connect\(\d+<UDPv6:\[\d+\]>, \{sa_family=AF_INET6, sin6_port=htons\(443\), sin6_flowinfo=htonl\(0\), inet_pton\(AF_INET6, "2001:4860:4860::8888", &sin6_addr\), sin6_scope_id=0\}, 28\) = -1 ENETUNREACH /.test(line)).length;
  }
  console.log('CHECK ' + label);
  return result.stdout;
}

async function isolate() {
  // Linux checks namespaces; a Windows guest removes the network device and traces attempts; an explicit
  // --unisolated-mac-host run stays unisolated on the host OS and checks scratch home, scrubbed PATH and mock keychain.
  assert.ok(linux ? process.arch === 'x64' && home === '/trial/home'
    : win ? process.arch === 'x64' && home === 'C:\\Trial\\home'
      : macHost && process.arch === 'arm64' && home === path.join(root, 'home')
        && path.resolve(home) !== path.resolve(os.userInfo().homedir));
  assert.equal(process.env.HOME, home);
  assert.notEqual(process.getuid?.(), 0);
  assert.match(revision, /^[a-f0-9]{40}$/);
  if (linux) {
    for (const ns of ['net', 'pid']) {
      const outer = process.env['OUTSIDE_' + ns.toUpperCase()];
      assert.ok(outer && outer !== fs.readlinkSync(`/proc/self/ns/${ns}`));
    }
    assert.match(fs.readFileSync('/proc/self/status', 'utf8'), /^CapEff:\s*0+$/m);
    assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
    assert.equal(fs.existsSync('/run/user/' + process.getuid()), false);
  }
  if (win) {
    const whoami = flag => {
      const result = spawnSync(path.join(process.env.SystemRoot, 'System32', 'whoami.exe'), [flag, '/fo', 'csv', '/nh'], { encoding: 'utf8' });
      assert.ifError(result.error);
      assert.equal(result.status, 0);
      return result.stdout;
    };
    const identity = whoami('/user') + whoami('/groups');
    // A filtered administrator still lists Administrators as a deny-only group, so any mention of it fails.
    assert.doesNotMatch(identity, /"S-1-5-(18|19|20|32-544)"/);
    assert.match(identity, /"S-1-16-8192"/);
    assert.doesNotMatch(identity, /"S-1-16-(12288|16384)"/);
    assert.ok(Object.values(os.networkInterfaces()).flat().every(address => address.internal));
    // The guest agent runs commands as SYSTEM; its channel must stay closed to the check.
    assert.throws(() => fs.openSync('\\\\.\\Global\\org.qemu.guest_agent.0', 'r+'));
  }
  if (macHost) {
    const entries = process.env.PATH.split(path.delimiter).map(entry => path.resolve(entry));
    const realLocalBin = path.resolve(os.userInfo().homedir, '.local', 'bin');
    assert.ok(!entries.includes('/opt/homebrew/bin') && !entries.includes(realLocalBin), 'unscrubbed PATH');
  } else {
    await requireDenied(port);
  }
  Object.assign(process.env, {
    PACKDECK_OFFLINE_CHECK: '1', PACKDECK_ROOT_FAILURES: '1', PACKDECK_REGISTER_CLI: '0', PACKDECK_HOME: path.join(home, 'packdeck-library'), PACKDECK_ACCOUNTS_HOME: path.join(home, 'accounts'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), GIT_TERMINAL_PROMPT: '0',
    npm_config_offline: 'true', npm_config_update_notifier: 'false', npm_config_cache: path.join(cache, 'npm'), npm_config_audit: 'false', npm_config_fund: 'false',
    electron_config_cache: path.join(cache, 'electron'), ELECTRON_BUILDER_CACHE: path.join(cache, 'builder'), CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    ...(win ? { PACKDECK_NODE_ARCHIVE: path.join(cache, 'node-windows', 'node.zip') } : {}),
  });
  for (const agent of ['CLAUDE', 'CODEX', 'GEMINI', 'GROK', 'PI']) {
    const folder = path.join(home, agent.toLowerCase());
    fs.mkdirSync(folder);
    process.env[`PACKDECK_${agent}_HOME`] = folder;
  }
  for (const name of ['CLAUDE', 'CODEX', 'GEMINI', 'GROK', 'PI', 'AGENTS', 'CURSOR', 'CURSOR_SYSTEM', 'COPILOT', 'KIMI', 'KIMI_CODE', 'CONFIG_AGENTS', 'OPENCODE']) {
    process.env[`PACKDECK_${name}_SKILLS`] = path.join(home, 'skills', name);
  }
  const paths = [...process.env.PATH.split(path.delimiter), path.join(home, '.local/bin'), '/usr/local/bin', ...(macHost ? [] : ['/opt/homebrew/bin'])];
  if (win) paths.push(path.join(process.env.LOCALAPPDATA, 'agy/bin'));
  for (const dir of paths) for (const name of ['agy', 'claude', 'codex', 'grok']) {
    for (const suffix of win ? ['', '.exe', '.cmd', '.bat', '.com'] : ['']) assert.ok(!fs.existsSync(path.join(dir, name + suffix)));
  }
  const { findAgy } = await import('../../src/antigravity.ts');
  assert.equal(findAgy(process.env), null);
  if (!win) {
    const shell = path.join(home, 'login');
    fs.writeFileSync(shell, '#!/bin/sh\nexec /bin/sh -c "$2"\n', { mode: 0o700 });
    process.env.SHELL = shell;
    assert.equal(run('login-path', [shell, '-ilc', 'printf %s "$PATH"']), process.env.PATH);
  }
  console.log(`CHECK ${macHost ? 'unisolated-host' : 'contained'} ${process.platform} ${process.arch} ${process.version}`);
}

async function main() {
  const rootShard = parseRootShard(process.env.PACKDECK_ROOT_SHARD);
  delete process.env.PACKDECK_ROOT_SHARD;
  assert.ok(!rootShard || (linux && mode === 'full'), 'root sharding is only for Linux full rounds');
  await isolate();
  const checkDecoys = decoys(home);
  const node = process.execPath;
  const npm = (...args) => ['npm', '--prefix', 'desktop', ...args];
  const display = args => linux ? ['sh', 'desktop/scripts/with-xvfb.sh', ...args] : args;
  report(run('guards', [node, '--test', reporter, 'desktop/platform/guards.test.mjs']), 'guards');
  phase = 'containment';
  const routes = linux ? deniedRoutes() : 0;
  async function finish() {
    phase = 'cleanup';
    if (linux) await requireDrained();
    checkDecoys();
    // In a guest the controller checks the drain after this process ends and reports it.
    if (linux) {
      requireNoAttempts(routes + localLookups);
      console.log('CHECK workers-drained');
    }
  }
  if (mode === 'guards') return finish();
  for (const tool of ['npm', 'git']) {
    const version = run(tool, [tool, '--version']).match(/\b\d+\.\d+\.\d+/)[0];
    console.log(`CHECK ${tool} ${version}`);
  }
  run('root-install', ['npm', 'ci']);
  fs.writeFileSync(path.join(home, 'boundary.json'), JSON.stringify(
    macHost ? { contained: false, unisolatedHost: true, port: 0, revision } : { contained: true, port, revision }));
  if (mode === 'cli') {
    journey();
    return finish();
  }
  const suite = (name, command, exe) => {
    const env = { ...process.env, NODE_OPTIONS: reporter };
    if (exe) env.PACKDECK_DESKTOP_EXE = exe;
    const output = run(name, command, env);
    report(output, name, exe, skipped => {
      process.stderr.write('ROOT ' + JSON.stringify({ name: skipped, unexpectedSkip: true }) + '\n');
    });
  };
  if (mode === 'root') {
    // The type check npm test runs first covers the desktop app too, whose packages this mode does not install.
    suite('root', ['npm', 'test', '--ignore-scripts', '--', ...tests]);
    return finish();
  }
  run('desktop-install', npm('ci'));
  const electron = JSON.parse(fs.readFileSync('desktop/node_modules/electron/package.json')).version;
  assert.match(electron, /^\d+\.\d+\.\d+$/);
  console.log(`CHECK Electron ${electron} display=${linux ? 'Xvfb' : win ? 'Windows' : 'Aqua'}`);
  if (mode === 'broad' || mode === 'full') {
    // The CLI route and link parser tests need the real worker too.
    if (linux) run('build-runner', npm('run', 'build:runner'));
    if (rootShard) console.log(`CHECK root-shard ${rootShard.raw}`);
    suite('root', ['npm', 'test', ...(rootShard ? ['--', `--test-shard=${rootShard.raw}`] : [])]);
    if (rootShard && rootShard.index !== 1) return finish();
    suite('icons', display(npm('run', 'test:icons')));
    suite('ui', display(npm('run', 'test:ui')));
    suite('e2e', npm('run', linux ? 'test:e2e:xvfb' : 'test:e2e'));
  }
  run('build', npm('run', 'build'));
  function journey(candidate) {
    const env = { ...process.env };
    if (candidate) env.PACKDECK_DESKTOP_EXE = candidate.exe;
    const args = [node, 'desktop/platform/journey.mjs', mode];
    const output = run(candidate ? 'package-journey' : 'source-journey', mode === 'cli' ? args : display(args), env);
    for (const key of mode === 'cli' ? ['linked'] : ['linked', 'enabled', 'reopened', 'restored', 'preserved', 'quit']) {
      assert.ok(output.split(/\r?\n/).includes(`CHECK ${key}`));
      console.log(`CHECK ${key}`);
    }
  }
  // On Windows and macOS electron-builder checks the OS cache folder for SHASUMS256.txt instead of electron_config_cache.
  const dist = () => run('dist', npm('run', 'dist', ...(win || mac ? ['--', `-c.electronDownload.cache=${path.join(cache, 'electron')}`] : [])));
  if (mode === 'portable') {
    assert.ok(win);
    report(run('portable-release', [node, '--test', reporter, 'test/windows-signing-order.test.ts', 'test/windows-release-gate.test.ts']), 'portable-release');
    dist();
    phase = 'package-integrity';
    const { version } = JSON.parse(fs.readFileSync('desktop/package.json', 'utf8'));
    const installer = built();
    assert.equal(path.basename(installer.file), `Packdeck Setup ${version}.exe`);
    const file = path.join(path.dirname(installer.file), `Packdeck-${version}-win.zip`);
    const sha256 = digest(file);
    for (const artifact of [installer, { file, sha256 }]) {
      console.log(`CHECK artifact ${path.basename(artifact.file)} ${artifact.sha256}`);
    }
    const target = path.join(root, 'Portable Packdeck');
    const before = nsisState(target);
    const candidate = await install({ kind: 'zip', file, sha256 }, run, { target });
    fs.writeFileSync(path.join(home, 'candidate.json'), JSON.stringify(candidate));
    journey(candidate);
    suite('e2e', npm('run', 'test:e2e'), candidate.exe);
    phase = 'package-integrity';
    verify(file, sha256);
    assert.deepEqual(nsisState(target), before, 'portable launch registered an installer or shortcut');
    console.log('CHECK no-install-registration');
    return finish();
  }
  if (mode !== 'installed' && mode !== 'unpacked') journey();
  if (['installed', 'broad', 'unpacked'].includes(mode)) {
    if (mode !== 'installed') {
      // Only the Linux packages carry the runner's binary, so only they build and test it.
      if (linux) {
        for (const tool of ['rustc', 'cargo']) {
          const version = run(tool, [tool, '--version']).match(/^\w+ (\d+\.\d+\.\d+) /)[1];
          console.log(`CHECK ${tool} ${version}`);
        }
        console.log(`CHECK cargo-lock ${digest('runner/Cargo.lock')}`);
      }
      dist();
    }
    phase = 'package-integrity';
    const input = mode === 'installed' ? staged() : built();
    let candidate;
    let upgradeState;
    if (win && input.kind === 'exe' && input.upgradeFrom) {
      const target = path.join(root, 'installed');
      const before = nsisState(target);
      console.log(`CHECK upgrade-from ${verify(input.upgradeFrom, input.upgradeFromHash)}`);
      const prevExe = installExe(input.upgradeFrom, target, run, 'install-previous');
      const prevInfo = installedUninstallInfo(target, before);
      const prevBinaryHash = digest(prevExe);
      fs.writeFileSync(path.join(home, 'upgrade-previous.json'), JSON.stringify({ exe: prevExe, binaryHash: prevBinaryHash }));
      const seedOutput = run('upgrade-seed', [node, 'desktop/platform/journey.mjs', 'upgrade-seed'],
        { ...process.env, PACKDECK_DESKTOP_EXE: prevExe });
      assert.ok(seedOutput.split(/\r?\n/).includes('CHECK upgrade-seed'));
      upgradeState = JSON.parse(fs.readFileSync(path.join(home, 'upgrade-manifest.json'), 'utf8'));
      candidate = await install(input, run, { target, before, label: 'upgrade' });
      candidate.uninstallKeys = [...new Set([...prevInfo.keys, ...(candidate.uninstallKeys || [])])];
      candidate.createdShortcuts = [...new Set([...prevInfo.shortcuts, ...(candidate.createdShortcuts || [])])];
      if (input.sha256 !== input.upgradeFromHash) {
        assert.notEqual(candidate.binaryHash, prevBinaryHash, 'upgrade did not replace Packdeck.exe');
      }
      fs.writeFileSync(path.join(home, 'candidate.json'), JSON.stringify(candidate));
      const verifyOutput = run('upgrade-verify', [node, 'desktop/platform/journey.mjs', 'upgrade-verify'],
        { ...process.env, PACKDECK_DESKTOP_EXE: candidate.exe });
      assert.ok(verifyOutput.split(/\r?\n/).includes('CHECK upgraded'));
      console.log('CHECK upgraded');
    } else {
      candidate = await install(input, run);
    }
    if (linux && (mode !== 'installed' || input.kind === 'deb')) {
      const dir = path.join(path.dirname(mode === 'installed' ? candidate.exe : input.unpacked), 'resources/runner');
      console.log(`CHECK worker-binary ${digest(path.join(dir, 'packdeck-worker'))}`);
      console.log(`CHECK worker-client ${digest(path.join(dir, 'client.mjs'))}`);
      suite('worker', [node, 'runner/test/package.mjs', dir]);
    }
    if (mode === 'unpacked') {
      assert.ok(linux);
      candidate.exe = input.unpacked;
      console.log('CHECK unpacked-only');
    }
    phase = 'package-integrity';
    fs.writeFileSync(path.join(home, 'candidate.json'), JSON.stringify(candidate));
    verify(candidate.file, candidate.sha256);
    journey(candidate);
    suite('e2e', npm('run', linux ? 'test:e2e:xvfb' : 'test:e2e'), candidate.exe);
    phase = 'package-integrity';
    verify(candidate.file, candidate.sha256);
    if (win && input.kind === 'exe') {
      phase = 'uninstall';
      const userData = defaultUserData('Packdeck');
      const protectedDirs = [path.join(home, 'packdeck-library', 'installed')];
      if (upgradeState) protectedDirs.push(path.join(home, 'upgrade-data'));
      const snapshots = protectedDirs.map(dir => ({ dir, exists: fs.existsSync(dir), files: fs.existsSync(dir) ? snapshotFiles(dir) : null }));
      const userDataExists = fs.existsSync(userData);
      const userDataFiles = userDataExists ? snapshotFiles(userData) : null;
      uninstallExe(candidate, run);
      for (const entry of snapshots) {
        assert.equal(fs.existsSync(entry.dir), entry.exists, `uninstall changed ${entry.dir}`);
        if (entry.exists) assertFilesIntact(entry.dir, entry.files);
      }
      assert.equal(fs.existsSync(userData), userDataExists, `uninstall changed ${userData}`);
      if (userDataExists) assertFilesIntact(userData, userDataFiles);
    }
  }
  await finish();
}
main().then(() => console.log('CHECK complete'), () => {
  if (last?.label === phase) process.stderr.write(failedOutput(phase, last));
  console.log(`CHECK failed ${phase}`);
  // Last, because a controller from before this record refuses it and reports nothing that follows.
  if (last?.label === phase && last.step) console.log(`CHECK stopped ${phase} ${last.step}`);
  process.exitCode = 1;
});
