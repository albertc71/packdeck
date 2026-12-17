import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export async function requireDenied(port) {
  await new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), '127.0.0.1', () => { socket.destroy(); reject(Error('outside reachable')); });
    socket.setTimeout(3000, () => { socket.destroy(); reject(Error('inconclusive probe')); });
    socket.on('error', e => ['ECONNREFUSED', 'EACCES', 'EPERM'].includes(e.code) ? resolve() : reject(e));
  });
}

export function decoys(home) {
  const token = randomBytes(24).toString('hex');
  const defaults = ['.claude/settings.json', '.codex/config.toml', '.gemini/config/config.json', '.grok/config.toml', '.packdeck/decoy'];
  for (const file of defaults) {
    const destination = path.join(home, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, token, { flag: 'wx' });
  }
  const roots = ['.claude', '.codex', '.gemini', '.grok', '.packdeck', '.pi', '.agents', '.cursor', '.copilot',
    '.kimi', '.kimi-code', '.config/agents', '.config/opencode', '.local/state/packdeck'];
  const snapshot = () => roots.flatMap(relative => {
    const directory = path.join(home, relative);
    if (!fs.existsSync(directory)) return [];
    assert.ok(fs.lstatSync(directory).isDirectory());
    return ['', ...fs.readdirSync(directory, { recursive: true }).sort()].map(child => {
      const file = path.join(directory, child);
      const { mode, ino, ctimeMs } = fs.lstatSync(file);
      return [relative, child, mode, ino, ctimeMs];
    });
  });
  const initial = snapshot();
  return () => {
    assert.deepEqual(snapshot(), initial, 'default tree changed');
    for (const file of defaults) assert.equal(fs.readFileSync(path.join(home, file), 'utf8'), token);
    console.log('CHECK decoys-intact');
  };
}

// Wait for every other process under this namespace or trial account to exit before checking decoys.
export async function requireDrained() {
  const { setTimeout: delay } = await import('node:timers/promises');
  if (process.platform === 'darwin') {
    const uid = process.getuid();
    const baseline = new Set(
      (process.env.PACKDECK_SESSION_BASELINE_PIDS || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
        .map(Number)
        .filter(Number.isSafeInteger),
    );
    for (let attempt = 0; attempt <= 100; attempt++) {
      const output = execFileSync('/bin/sh', ['-c', 'echo $$ && exec ps -axo pid=,uid='], { encoding: 'utf8' });
      const lines = output.trim().split(/\r?\n/);
      const selfPs = Number(lines[0]);
      const remaining = lines.slice(1).filter(line => {
        const parts = line.trim().split(/\s+/);
        if (parts.length !== 2) return false;
        const pid = Number(parts[0]);
        return Number(parts[1]) === uid && pid !== process.pid && pid !== selfPs && !baseline.has(pid);
      });
      if (!remaining.length) return;
      await delay(100);
    }
    throw Error('worker remained after exit');
  }
  for (let attempt = 0; attempt <= 100; attempt++) {
    const remaining = fs.readdirSync('/proc').filter(name => {
      if (!/^\d+$/.test(name) || Number(name) === process.pid || name === '1') return false;
      try {
        return !/^State:\s*Z/m.test(fs.readFileSync(`/proc/${name}/status`, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return false;
      }
    });
    if (!remaining.length) return;
    await delay(100);
  }
  throw Error('worker remained after exit');
}

// Network namespace counters include descendants even when their launchers ignore connection errors.
export function deniedRoutes() {
  const [keys, values] = fs.readFileSync('/proc/net/snmp', 'utf8').split('\n').map(line => line.split(/\s+/));
  const ipv4 = Number(values[keys.indexOf('OutNoRoutes')]);
  const ipv6 = Number(fs.readFileSync('/proc/net/snmp6', 'utf8').match(/^Ip6OutNoRoutes\s+(\d+)/m)?.[1]);
  assert.ok(Number.isSafeInteger(ipv4 + ipv6));
  return ipv4 + ipv6;
}

export function requireNoAttempts(start) {
  assert.equal(deniedRoutes(), start, 'unexpected network attempt');
}
