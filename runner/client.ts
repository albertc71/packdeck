import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { accept, frame, header, maxMessage, maxModule, type Point } from './protocol.ts';

declare const WORKER_SHA256: string;

export function unavailable(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') return 'Code off: Windows LPAC, handles and job enforcement are unverified.';
  if (platform === 'darwin') return 'Code off: macOS XPC signing and sandbox enforcement are unverified.';
  if (platform !== 'linux' || arch !== 'x64') return 'Code off: unsupported worker platform.';
  return 'Code off: plugin approval and revocation are not installed.';
}

let active = false;

// Internal transport only. No CLI command, engine method or renderer request exposes it.
export async function invoke(module: Uint8Array, point: Point, generation: bigint, input: Uint8Array, signal: AbortSignal) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !WORKER_SHA256) throw Error(unavailable());
  const start = performance.now();
  const scope = header(point, generation);
  if (!(module instanceof Uint8Array) || !(input instanceof Uint8Array) || active || signal.aborted || !module.byteLength || module.byteLength > maxModule ||
      !input.byteLength || input.byteLength > maxMessage - scope.length) throw Error('Worker unavailable or input outside limits');
  active = true;
  try {
    const request = Buffer.concat([frame(Buffer.from(module)), frame(Buffer.concat([scope, input]))]);
    const file = fileURLToPath(new URL('./packdeck-worker', import.meta.url));
    let fd: number;
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch { throw Error('Worker missing or inaccessible'); }
    let child;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 32 << 20 || createHash('sha256').update(readFileSync(fd)).digest('hex') !== WORKER_SHA256) {
        throw Error('Worker identity mismatch');
      }
      if (signal.aborted || performance.now() - start >= 2000) throw Error('Worker expired');
      // Execute the checked inode, not a second lookup of a replaceable pathname.
      child = spawn(`/proc/self/fd/${fd}`, [String(process.pid)], { cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
    } finally { closeSync(fd); }
    return await new Promise<object>((resolve, reject) => {
      let ready = false;
      let failed = false;
      const chunks: Buffer[] = [];
      let size = 0;
      function stop() {
        failed = true;
        child.stdin.destroy();
        if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
      const timer = setTimeout(stop, Math.max(1, 2000 - (performance.now() - start)));
      signal.addEventListener('abort', stop, { once: true });
      child.once('error', stop);
      child.stdin.once('error', stop);
      child.stdout.once('error', stop);
      child.stdout.on('data', (chunk: Buffer) => {
        if (failed) return;
        size += chunk.length;
        if (size > (ready ? maxMessage + 4 : 4)) return stop();
        chunks.push(chunk);
        if (!ready && size === 4) {
          if (!Buffer.concat(chunks).equals(Buffer.from('PDL1')) || signal.aborted || performance.now() - start >= 2000) return stop();
          ready = true;
          chunks.length = size = 0;
          child.stdin.end(request);
        }
      });
      child.once('close', code => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        if (!ready) return reject(Error('Worker unavailable: check helper integrity, parent, resource limits, Landlock ABI 3+ and seccomp'));
        if (code === 72) return reject(Error('Guest or frame rejected'));
        try {
          const result = accept(Buffer.concat(chunks), scope, code, failed || signal.aborted, performance.now() - start);
          if (performance.now() - start >= 2000) throw Error();
          resolve(result);
        } catch { reject(Error('Plugin failed or result rejected')); }
      });
    });
  } finally { active = false; }
}
