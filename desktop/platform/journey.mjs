import { offlineArgs } from "../platform/offline.ts";
import { stripAgentEnv } from "../../test/agent-env.ts";
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { requireDenied } from './boundary.mjs';
import { debuggerEndpoint } from './endpoint.mjs';
import { complete, restore, verify } from './evidence.mjs';
import { assertFilesIntact, defaultUserData, digest, snapshotFiles } from './packages.mjs';
import { step } from './steps.mjs';

const win = process.platform === 'win32';
const mac = process.platform === 'darwin';
const macHost = mac && process.env.PACKDECK_UNISOLATED_MAC_HOST === '1';
const home = process.env.HOME;
const repo = path.resolve(import.meta.dirname, '../..');
const actionMode = process.argv[2];
const upgradeStep = actionMode === 'upgrade-seed' || actionMode === 'upgrade-verify';
const scope = process.env.PACKDECK_DESKTOP_EXE ? 'package' : 'source';
const outside = path.join(home, (upgradeStep ? 'upgrade' : scope) + ' café');
const profile = 'Daily';
const results = {};
const record = key => { results[key] = true; console.log(`CHECK ${key}`); };

function link(prefixName = 'prefix') {
  step('link');
  fs.mkdirSync(outside);
  const prefix = path.join(home, prefixName);
  process.env.npm_config_prefix = prefix;
  const launch = (file, args, cwd) => execFileSync(win ? 'cmd.exe' : file,
    win ? ['/d', '/c', file, ...args] : args, { cwd, encoding: 'utf8', timeout: 60000 });
  launch(win ? 'npm.cmd' : 'npm', ['link', '--offline', '--ignore-scripts', '--no-audit'], repo);
  process.env.PATH = (win ? prefix : path.join(prefix, 'bin')) + path.delimiter + process.env.PATH;
  const cli = (...args) => launch(win ? 'packdeck.cmd' : 'packdeck', args, outside);
  fs.cpSync(path.join(repo, 'test/fixtures/matt'), path.join(outside, 'matt'), { recursive: true });
  const pack = JSON.parse(cli('add', 'matt', '--json'));
  assert.equal(pack.id, 'matt');
  cli('profile', 'create', profile);
  cli('profile', 'add', profile, '--pack', 'matt');
  const saved = JSON.parse(cli('status', '--json')).profiles.find(item => item.name === profile);
  assert.deepEqual(saved.members, [{ packId: 'matt' }]);
  record('linked');
}

async function windowCheck(start, action, dataName = scope + '-electron') {
  step(`${start}-start`);
  const { chromium } = await import('playwright-core');
  const exe = process.env.PACKDECK_DESKTOP_EXE;
  const data = path.isAbsolute(dataName) ? dataName : path.join(home, dataName);
  const portFile = path.join(data, 'DevToolsActivePort');
  fs.rmSync(portFile, { force: true });
  const { offDesktopBus, requireTestDisplay, runElectronProof, watchElectron } = await import('../test/electron-cleanup.ts');
  const executable = exe || createRequire(import.meta.url)('electron');
  const args = [
    ...(exe ? [] : [path.join(repo, 'desktop')]), `--user-data-dir=${data}`, '--remote-debugging-port=0',
    ...offlineArgs, '--disable-background-networking', '--disable-component-update',
    ...(mac ? [] : ['--password-store=basic', '--use-mock-keychain']),
  ];
  const options = { cwd: outside, stdio: 'ignore' };
  let main;
  async function check(child, connected) {
    const exit = once(child, 'exit');
    const browser = await chromium.connectOverCDP(
      await debuggerEndpoint(portFile, () => child.exitCode === null && !child.signalCode));
    connected(browser);
    const session = await browser.newBrowserCDPSession();
    const { processInfo } = await session.send('SystemInfo.getProcessInfo');
    main = processInfo.find(info => info.type === 'browser').id;
    if (exe?.endsWith('.AppImage')) {
      verify(`/proc/${main}/exe`, results.binaryHash);
      assert.ok(!fs.readFileSync(`/proc/${main}/cmdline`, 'utf8').split('\0').includes('--no-sandbox'));
    } else assert.equal(main, child.pid);
    step(`${start}-panel`);
    const context = browser.contexts()[0];
    const page = context.pages()[0] ?? await context.waitForEvent('page');
    await page.waitForURL(/panel\.html$/);
    await page.locator('#content button').first().waitFor();
    step(`${start}-profile`);
    const nav = page.getByRole('navigation', { name: 'Packdeck sections' });
    await nav.getByRole('button', { name: /^Profiles/ }).click();
    const toggle = page.locator('.list').getByRole('switch', { name: 'Switch Daily' });
    await toggle.waitFor();
    await page.locator('.list .row-main').filter({ has: page.getByText(profile, { exact: true }) }).click();
    assert.match(await page.locator('.detail').innerText(), /WHOLE PACKS\s+matt\b/i);
    await action(page, nav, toggle);
    step(`${start}-close`);
    if (mac) {
      // Closing the last window leaves the Mac app running. Send Quit to this application only.
      execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e',
        `ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${child.pid}).terminate`]);
    } else await page.close({ runBeforeUnload: true });
    const timer = new AbortController();
    let ended;
    try {
      ended = await Promise.race([exit, delay(60000, 'quit timed out', { signal: timer.signal })]);
    } finally { timer.abort(); }
    assert.notEqual(ended, 'quit timed out');
    step(`${start}-exit`);
    assert.deepEqual(ended, [0, null]);
    // A wrapper can exit successfully after its Electron child crashed. Its status is not the child's.
    assert.equal(main, child.pid, 'Electron quit unverified through a separate runtime');
    step(`${start}-cleanup`);
  }
  // The direct proof helper is POSIX only; on Windows the shared cleanup stops the app's whole tree with taskkill.
  if (!exe?.endsWith('.AppImage') && !win) return runElectronProof(executable, args, options, check);
  requireTestDisplay();
  const wrapper = spawn(executable, args, { ...options, env: offDesktopBus(), detached: !win });
  await once(wrapper, 'spawn');
  const stop = watchElectron(wrapper, () => main);
  let browser;
  const failures = [];
  try { await check(wrapper, connection => { browser = connection; }); } catch (error) { failures.push(error); }
  try { await browser?.close(); } catch (error) { failures.push(error); }
  try {
    const { normal, ended } = await stop();
    assert.ok(normal, ended);
  } catch (error) { failures.push(error); }
  if (failures.length) throw new AggregateError(failures, 'Electron proof or cleanup failed');
}

async function run() {
  step('boundary');
  const root = win ? 'C:\\Trial' : macHost ? path.resolve(repo, '..') : process.platform === 'linux' && '/trial';
  assert.ok(root && home === path.join(root, 'home') && repo === path.join(root, 'repo'));
  const kept = stripAgentEnv(process.env, home);
  for (const key of Object.keys(process.env)) {
    if (!(key in kept)) delete process.env[key];
  }
  process.env.USERPROFILE = home;
  if (win) {
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
  }
  const boundary = JSON.parse(fs.readFileSync(path.join(home, 'boundary.json')));
  if (macHost) {
    assert.equal(boundary.contained, false);
    assert.equal(boundary.unisolatedHost, true);
    results.unisolatedHost = true;
  } else {
    assert.equal(boundary.contained, true);
    await requireDenied(boundary.port);
    results.contained = boundary.contained;
  }
  step('files');
  if (upgradeStep) {
    const upgradeRoot = path.join(home, 'upgrade-data');
    const upgradeElectron = defaultUserData('Packdeck');
    const upgradeManifest = path.join(home, 'upgrade-manifest.json');
    const uiPrefs = path.join(upgradeElectron, 'ui-prefs.json');
    const settings = path.join(upgradeRoot, 'claude', 'settings.json');
    const codex = path.join(upgradeRoot, 'codex', 'config.toml');
    process.env.PACKDECK_HOME = path.join(upgradeRoot, 'library');
    process.env.PACKDECK_CLAUDE_HOME = path.join(upgradeRoot, 'claude');
    process.env.PACKDECK_CODEX_HOME = path.join(upgradeRoot, 'codex');
    for (const key of Object.keys(process.env)) {
      if (/^PACKDECK_.*(HOME|SKILLS)$/.test(key) && !['PACKDECK_HOME', 'PACKDECK_CLAUDE_HOME', 'PACKDECK_CODEX_HOME'].includes(key)) {
        process.env[key] = path.join(upgradeRoot, 'agents', key);
        fs.mkdirSync(process.env[key], { recursive: true });
      }
    }
    if (actionMode === 'upgrade-seed') {
      const previous = JSON.parse(fs.readFileSync(path.join(home, 'upgrade-previous.json'), 'utf8'));
      results.binaryHash = previous.binaryHash;
      verify(process.env.PACKDECK_DESKTOP_EXE, results.binaryHash);
      assert.equal(process.env.PACKDECK_DESKTOP_EXE, previous.exe);
      for (const dir of [upgradeRoot, upgradeElectron, path.dirname(settings), path.dirname(codex)]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(settings, Buffer.from('{\r\n  "theme": "dark", "note": "upgrade café 茶"\r\n}\r\n'), { mode: 0o600 });
      fs.copyFileSync(path.join(repo, 'test/fixtures/settings/codex-config.toml'), codex);
      fs.writeFileSync(uiPrefs, JSON.stringify({ theme: 'dark', zoom: 1.1 }) + '\n');
      link('upgrade-prefix');
      await windowCheck('first', async () => {}, upgradeElectron);
      step('results');
      const saved = {
        files: snapshotFiles(upgradeRoot),
        uiPrefsHash: digest(uiPrefs),
      };
      fs.writeFileSync(upgradeManifest, JSON.stringify(saved));
      record('upgrade-seed');
      return;
    }
    const metadata = JSON.parse(fs.readFileSync(path.join(home, 'candidate.json'), 'utf8'));
    results.binaryHash = metadata.binaryHash;
    verify(process.env.PACKDECK_DESKTOP_EXE, results.binaryHash);
    assert.equal(process.env.PACKDECK_DESKTOP_EXE, metadata.exe);
    const saved = JSON.parse(fs.readFileSync(upgradeManifest, 'utf8'));
    assertFilesIntact(upgradeRoot, saved.files);
    verify(uiPrefs, saved.uiPrefsHash);
    await windowCheck('first', async () => {}, upgradeElectron);
    record('upgraded');
    return;
  }
  if (scope === 'package') {
    const metadata = JSON.parse(fs.readFileSync(path.join(home, 'candidate.json')));
    results.binaryHash = metadata.binaryHash;
    if (!process.env.PACKDECK_DESKTOP_EXE.endsWith('.AppImage')) verify(process.env.PACKDECK_DESKTOP_EXE, results.binaryHash);
    assert.equal(process.env.PACKDECK_DESKTOP_EXE, metadata.exe);
    results.matched = metadata.matched && verify(metadata.file, metadata.sha256) === metadata.sha256;
    results.fuses = metadata.fuses === 6;
    assert.ok(results.matched && results.fuses);
    for (const key of Object.keys(process.env)) {
      if (/^PACKDECK_.*(HOME|SKILLS)$/.test(key)) {
        process.env[key] = path.join(process.env[key], 'installed');
        fs.mkdirSync(process.env[key], { recursive: true });
      }
    }
  }
  link();
  if (process.argv[2] === 'cli') return;
  step('files');
  const settings = path.join(process.env.PACKDECK_CLAUDE_HOME, 'settings.json');
  const original = Buffer.from('{\r\n  "theme": "dark", "note": "café 茶"\r\n}\r\n');
  fs.writeFileSync(settings, original, { mode: 0o600 });
  const codex = path.join(process.env.PACKDECK_CODEX_HOME, 'config.toml');
  fs.copyFileSync(path.join(repo, 'test/fixtures/settings/codex-config.toml'), codex);
  const before = fs.readFileSync(codex, 'utf8');
  await windowCheck('first', async (page, nav, toggle) => {
    step('first-palette');
    await page.keyboard.press(mac ? 'Meta+k' : 'Control+k');
    await page.locator('.command-palette').waitFor();
    await page.keyboard.press('Escape');
    step('first-switch');
    await toggle.click();
    step('first-confirm');
    await page.getByRole('button', { name: 'Confirm switch', exact: true }).click();
    step('first-turned-on');
    await page.locator('[data-slot=packdeck-brand] [data-slot=badge]', { hasText: '1 profile on' }).waitFor();
    step('first-saved');
    assert.equal(JSON.parse(fs.readFileSync(settings)).enabledPlugins['pd-daily@packdeck'], true);
    assert.notEqual(fs.readFileSync(codex, 'utf8'), before);
    record('enabled');
  });
  // Appending a line would edit Packdeck's last TOML table, not the unrelated top-level setting.
  const note = 'model = "café" # later edit';
  step('later-edit');
  const enabled = fs.readFileSync(codex, 'utf8');
  fs.writeFileSync(codex, enabled.replace('model = "kept"', note));
  await windowCheck('second', async (page, nav, toggle) => {
    step('second-kept');
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    record('reopened');
    step('second-restore');
    await nav.getByRole('button', { name: /^Settings/ }).click();
    for (const name of ['Restore settings', 'Confirm restore']) await page.getByRole('button', { name, exact: true }).click();
    step('second-turned-off');
    await page.locator('[data-slot=packdeck-brand] [data-slot=badge]', { hasText: 'No profiles on' }).waitFor();
    step('second-saved');
    restore(settings, original);
    if (!win) assert.equal(fs.statSync(settings).mode & 0o077, 0);
    record('restored');
    const after = fs.readFileSync(codex, 'utf8');
    assert.ok(after.includes(note) && after.includes('# keep this comment') && !after.includes('pd-daily'));
    record('preserved');
  });
  record('quit');
  step('results');
  complete(results, !!process.env.PACKDECK_DESKTOP_EXE, macHost);
}
await run();
