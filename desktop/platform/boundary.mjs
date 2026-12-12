import assert from 'node:assert/strict';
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
  return () => {
    for (const file of defaults) {
      const location = path.join(home, file);
      assert.ok(fs.lstatSync(location).isFile() && fs.readFileSync(location, 'utf8') === token, 'default location changed');
    }
    console.log('CHECK decoys-intact');
  };
}

// The PID namespace contains only Bubblewrap's reaper, the checker and its descendants.
export async function requireDrained() {
  const { setTimeout: delay } = await import('node:timers/promises');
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
