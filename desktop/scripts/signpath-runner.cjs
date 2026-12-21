'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { openSync, closeSync } = require('node:fs');

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const root = process.env.PACKDECK_SIGNING_ROOT;
const roles = ['app', 'uninstaller', 'installer'];
async function optional(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function requireBuilder() {
  const state = await optional(path.join(root, 'pid.json'));
  if (!Number.isSafeInteger(state?.pid) || state.pid <= 0) throw new Error('Missing builder process identity');
  try { process.kill(state.pid, 0); }
  catch (error) { if (error.code === 'ESRCH') throw new Error('Release builder exited unexpectedly'); else throw error; }
}
function releaseTargets(builder) {
  // Explicit x64 targets keep package.json per-target arch arrays from widening the signed build while sharing one signed win-unpacked directory.
  return builder.Platform.WINDOWS.createTarget(['nsis', 'zip'], builder.Arch.x64);
}
async function main(command, role) {
  if (!root || process.env.RUNNER_OS !== 'Windows' || process.env.GITHUB_ACTIONS !== 'true') throw new Error('Signing runner requires a Windows Actions job');
  if (command === 'start') {
    await fs.mkdir(root, { recursive: false });
    const log = openSync(path.join(root, 'builder.log'), 'wx');
    const child = spawn(process.execPath, [__filename, 'build'], { detached: true, stdio: ['ignore', log, log], env: process.env });
    closeSync(log);
    child.unref();
    await fs.writeFile(path.join(root, 'pid.json'), JSON.stringify({ pid: child.pid }), { flag: 'wx' });
    return;
  }
  if (command === 'build') {
    try {
      for (const key of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD']) delete process.env[key];
      const builder = require('electron-builder');
      const config = JSON.parse(await fs.readFile(path.resolve(__dirname, '..', 'release-sign-win.json'), 'utf8'));
      const version = require('app-builder-lib/package.json').version;
      if (version !== '26.18.0') throw new Error('Revalidate signing order for this electron-builder version');
      await builder.build({ targets: releaseTargets(builder), publish: 'never', config });
      for (const phase of roles) if (!await optional(path.join(root, phase, 'response.json'))) throw new Error(`Missing ${phase} verification`);
      await fs.writeFile(path.join(root, 'result.json'), JSON.stringify({ success: true }), { flag: 'wx' });
    } catch (error) {
      await fs.writeFile(path.join(root, 'result.json'), JSON.stringify({ success: false, error: String(error) }), { flag: 'wx' });
      throw error;
    }
    return;
  }
  if (command === 'wait') {
    if (!roles.includes(role)) throw new Error('Unknown signing phase');
    const deadline = Date.now() + 30 * 60_000;
    while (Date.now() < deadline) {
      const result = await optional(path.join(root, 'result.json'));
      if (result) throw new Error(`Builder finished before ${role}: ${result.error || 'missing phase'}`);
      await requireBuilder();
      const request = await optional(path.join(root, role, 'request.json'));
      if (request) {
        if (request.role !== role || !/^[0-9a-f-]{36}$/.test(request.nonce) || !/^[0-9a-f]{64}$/.test(request.unsignedHash)) throw new Error('Invalid signing request');
        return;
      }
      await pause(500);
    }
    throw new Error(`Timed out waiting for ${role}`);
  }
  if (command === 'finish') {
    const deadline = Date.now() + 30 * 60_000;
    while (Date.now() < deadline) {
      const result = await optional(path.join(root, 'result.json'));
      if (result) { if (!result.success) throw new Error(result.error); return; }
      await requireBuilder();
      await pause(500);
    }
    throw new Error('Builder did not finish');
  }
  if (command === 'cleanup') {
    try {
      const pid = await optional(path.join(root, 'pid.json'));
      if (pid?.pid && !await optional(path.join(root, 'result.json'))) {
        try { execFileSync('taskkill', ['/PID', String(pid.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (error) { if (error.status !== 128) throw error; }
      }
    } finally {
      try { console.log(await fs.readFile(path.join(root, 'builder.log'), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return;
  }
  throw new Error('Unknown signing runner command');
}
if (require.main === module) {
  main(process.argv[2], process.argv[3]).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { releaseTargets };
