import { report } from './suites.mjs';
import { verify } from './evidence.mjs';
import { built, staged, install, digest } from './packages.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deniedRoutes, requireNoAttempts, decoys, requireDenied, requireDrained } from './boundary.mjs';
import os from 'node:os';
import net from 'node:net';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { roundDeadline, runStage, stageCap } from './stage.mjs';

const [mode, port, revision, seconds] = process.argv.slice(2);
const deadline = roundDeadline(seconds);
const root = path.resolve('..');
const cache = path.join(root, 'cache');
const home = path.join(root, 'home');
const linux = process.platform === 'linux';
const win = process.platform === 'win32';
const mac = process.platform === 'darwin';
let localLookups = 0;
let phase = 'containment';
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
  // A controller that passes no round length predates this record and refuses it, which would also drop the private
  // root report that follows CHECK failed root.
  if (result.timedOut && seconds !== undefined) console.log('CHECK timeout ' + label);
  if (label === 'root' && result.failed) {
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
  // Windows and macOS rounds have no Linux namespaces: their controllers block external traffic and judge the trace.
  assert.ok(linux ? process.arch === 'x64' && home === '/trial/home'
    : win ? process.arch === 'x64' && home === 'C:\\Trial\\home'
    : mac && process.arch === 'arm64' && root.startsWith('/private/tmp/packdeck-') && home === path.join(root, 'home'));
  assert.equal(process.env.HOME, home);
  assert.notEqual(process.getuid?.(), 0);
  assert.match(revision, /^[a-f0-9]{40}$/);
  if (mac) {
    assert.notEqual(process.getgid?.(), 0);
    assert.ok(!process.getgroups?.().some(gid => gid === 20 || gid === 80));
    assert.equal(fs.statSync(home).mode & 0o077, 0);
    const sudoProbe = spawnSync('/usr/bin/sudo', ['-n', 'true'], { stdio: 'ignore' });
    assert.ifError(sudoProbe.error);
    assert.ok(sudoProbe.status !== null && sudoProbe.status !== 0, 'sudo must be refused');
    assert.ok(!process.env.SECURITYSESSIONID);
    for (const entry of fs.readdirSync('/Users')) {
      if (entry === 'Shared' || entry.startsWith('.')) continue;
      for (const priv of ['Library/Keychains', '.ssh', '.claude', '.codex', '.gemini', 'Desktop', 'Documents']) {
        assert.throws(
          () => fs.readdirSync(path.join('/Users', entry, priv)),
          err => err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'ENOENT',
        );
      }
    }
    if (process.env.PACKDECK_HOST_PROBE_FILE) {
      assert.throws(
        () => fs.readFileSync(process.env.PACKDECK_HOST_PROBE_FILE, 'utf8'),
        err => err.code === 'EACCES' || err.code === 'EPERM',
      );
    }
    const keychains = spawnSync('/usr/bin/security', ['list-keychains'], { encoding: 'utf8' });
    assert.ifError(keychains.error);
    assert.equal(keychains.status, 0);
    for (const line of keychains.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      assert.ok(!line.includes('/Users/') || line.includes(home), 'shared user keychain visible');
    }
    const mgr = spawnSync('/bin/launchctl', ['managername'], { encoding: 'utf8' });
    assert.ifError(mgr.error);
    assert.equal(mgr.status, 0);
    const manager = mgr.stdout.trim();
    const guiSession = spawnSync('/bin/launchctl', ['print', `gui/${process.getuid()}`], { encoding: 'utf8' });
    assert.ifError(guiSession.error);
    assert.ok(!(manager === 'Aqua' && guiSession.status !== 0), 'shared host Aqua session');
    if (!['guards', 'cli'].includes(mode)) {
      assert.equal(manager, 'Aqua', 'missing private Aqua session');
      assert.equal(guiSession.status, 0, 'missing user Aqua domain');
      const appkit = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', 'ObjC.import("AppKit"); $.NSApplication.sharedApplication; "ok"'], { encoding: 'utf8' });
      assert.ifError(appkit.error);
      assert.equal(appkit.status, 0, 'Aqua WindowServer unavailable');
    }
  }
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
  await requireDenied(port);
  if (process.env.PACKDECK_OUTSIDE_PORT_2) {
    await requireDenied(process.env.PACKDECK_OUTSIDE_PORT_2);
  }
  const internal = net.createServer(socket => socket.end('ok')).listen(0, '127.0.0.1');
  await once(internal, 'listening');
  try {
    const reply = await new Promise((resolve, reject) => {
      const sock = net.connect(internal.address().port, '127.0.0.1');
      let body = '';
      sock.setEncoding('utf8');
      sock.setTimeout(3000, () => { sock.destroy(); reject(Error('loopback timed out')); });
      sock.on('data', chunk => { body += chunk; });
      sock.on('end', () => resolve(body));
      sock.on('error', reject);
    });
    assert.equal(reply, 'ok');
  } finally { internal.close(); }
  if (mac && fs.existsSync(path.join(cache, 'electron'))) {
    // electron-builder's @electron/get cache reads ~/Library/Caches/electron rather than electron_config_cache.
    const libCache = path.join(home, 'Library/Caches');
    fs.mkdirSync(libCache, { recursive: true });
    fs.cpSync(path.join(cache, 'electron'), path.join(libCache, 'electron'), { recursive: true });
  }
  Object.assign(process.env, {
    PACKDECK_OFFLINE_CHECK: '1', PACKDECK_REGISTER_CLI: '0', PACKDECK_HOME: path.join(home, 'library'), PACKDECK_ACCOUNTS_HOME: path.join(home, 'accounts'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), GIT_TERMINAL_PROMPT: '0',
    npm_config_offline: 'true', npm_config_update_notifier: 'false', npm_config_cache: path.join(cache, 'npm'), npm_config_audit: 'false', npm_config_fund: 'false',
    electron_config_cache: path.join(cache, 'electron'), ELECTRON_BUILDER_CACHE: path.join(cache, 'builder'), CSC_IDENTITY_AUTO_DISCOVERY: 'false',
  });
  for (const agent of ['CLAUDE', 'CODEX', 'GEMINI', 'GROK', 'PI']) {
    const folder = path.join(home, agent.toLowerCase());
    fs.mkdirSync(folder);
    process.env[`PACKDECK_${agent}_HOME`] = folder;
  }
  for (const name of ['CLAUDE', 'CODEX', 'GEMINI', 'GROK', 'PI', 'AGENTS', 'CURSOR', 'CURSOR_SYSTEM', 'COPILOT', 'KIMI', 'KIMI_CODE', 'CONFIG_AGENTS', 'OPENCODE']) {
    process.env[`PACKDECK_${name}_SKILLS`] = path.join(home, 'skills', name);
  }
  const paths = [...process.env.PATH.split(path.delimiter), path.join(home, '.local/bin'), '/usr/local/bin', '/opt/homebrew/bin'];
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
  console.log(`CHECK contained ${process.platform} ${process.arch} ${process.version}`);
}

async function main() {
  await isolate();
  const checkDecoys = decoys(home);
  const node = process.execPath;
  const npm = (...args) => ['npm', '--prefix', 'desktop', ...args];
  const display = args => linux ? ['sh', 'desktop/scripts/with-xvfb.sh', ...args] : args;
  report(run('guards', [node, '--test', '--test-reporter=tap', 'desktop/platform/guards.test.mjs']), 'guards');
  const routes = linux ? deniedRoutes() : 0;
  async function finish() {
    phase = 'cleanup';
    if (linux || mac) await requireDrained();
    checkDecoys();
    // In a Windows guest the controller traces the drain and every attempt after this process ends, and reports both.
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
  fs.writeFileSync(path.join(home, 'boundary.json'), JSON.stringify({ contained: true, port, revision }));
  if (mode === 'cli') {
    journey();
    return finish();
  }
  run('desktop-install', npm('ci'));
  const electron = JSON.parse(fs.readFileSync('desktop/node_modules/electron/package.json')).version;
  assert.match(electron, /^\d+\.\d+\.\d+$/);
  console.log(`CHECK Electron ${electron} display=${linux ? 'Xvfb' : win ? 'Windows' : 'Aqua'}`);
  const suite = (name, command, exe) => {
    const env = { ...process.env, NODE_OPTIONS: `--test-reporter=${new URL('./reporter.mjs', import.meta.url).href}` };
    if (name === 'root') env.PACKDECK_ROOT_FAILURES = '1';
    if (exe) env.PACKDECK_DESKTOP_EXE = exe;
    const output = run(name, command, env);
    report(output, name, exe, skipped => {
      if (name === 'root') process.stderr.write('ROOT ' + JSON.stringify({ name: skipped, unexpectedSkip: true }) + '\n');
    });
  };
  if (mode === 'broad' || mode === 'full') {
    // The CLI route and link parser tests need the real worker too.
    if (linux) run('build-runner', npm('run', 'build:runner'));
    suite('root', ['npm', 'test']);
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
  if (mode !== 'installed' && mode !== 'unpacked') journey();
  if (['installed', 'broad', 'unpacked'].includes(mode)) {
    if (mode !== 'installed') {
      if (linux) {
        for (const tool of ['rustc', 'cargo']) {
          const version = run(tool, [tool, '--version']).match(/^\w+ (\d+\.\d+\.\d+) /)[1];
          console.log(`CHECK ${tool} ${version}`);
        }
        console.log(`CHECK cargo-lock ${digest('runner/Cargo.lock')}`);
      }
      run('dist', npm('run', 'dist'));
    }
    phase = 'package-integrity';
    const input = mode === 'installed' ? staged() : built();
    const candidate = await install(input, run);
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
    fs.writeFileSync(path.join(home, 'candidate.json'), JSON.stringify(candidate));
    verify(candidate.file, candidate.sha256);
    journey(candidate);
    suite('e2e', npm('run', linux ? 'test:e2e:xvfb' : 'test:e2e'), candidate.exe);
    verify(candidate.file, candidate.sha256);
  }
  await finish();
}
main().then(() => console.log('CHECK complete'), () => { console.log(`CHECK failed ${phase}`); process.exitCode = 1; });
