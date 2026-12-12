import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { accept, frame, header, maxMessage, maxModule, type Point } from './protocol.ts';

declare const WORKER_SHA256: string;
declare const WORKER_HOST: string;
declare const WORKER_PATH: string;

export function unavailable(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') return 'Code off: Windows LPAC, handles and job enforcement are unverified.';
  if (platform === 'darwin') return 'Code off: macOS XPC signing and sandbox enforcement are unverified.';
  if (platform !== 'linux' || arch !== 'x64') return 'Code off: unsupported worker platform.';
  return 'Code requires desktop approval and a verified Linux worker.';
}

let active = false;

// Internal transport only. No CLI command, engine method or renderer request exposes it.
export async function invoke(module: Uint8Array, point: Point, generation: bigint, input: Uint8Array, signal: AbortSignal, dispatch: (send: () => void) => void = send => send()) {
  if (WORKER_HOST !== `${process.platform}-${process.arch}` || !WORKER_SHA256) throw Error(unavailable());
  const start = performance.now();
  const scope = header(point, generation);
  if (!(module instanceof Uint8Array) || !(input instanceof Uint8Array) || active || signal.aborted || !module.byteLength || module.byteLength > maxModule ||
      !input.byteLength || input.byteLength > maxMessage - scope.length) throw Error('Worker unavailable or input outside limits');
  active = true;
  try {
    const request = Buffer.concat([frame(Buffer.from(module)), frame(Buffer.concat([scope, input]))]);
    const file = fileURLToPath(new URL(WORKER_PATH, import.meta.url));
    const linux = process.platform === 'linux';
    let fd: number;
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch { throw Error('Worker missing or inaccessible'); }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 32 << 20 || createHash('sha256').update(readFileSync(fd)).digest('hex') !== WORKER_SHA256) {
        throw Error('Worker identity mismatch');
      }
      if (signal.aborted || performance.now() - start >= 2000) throw Error('Worker expired');
      // Linux takes a nonblocking flock on this open description before
      // closing fd 3. Retain our copy through exit, including cancellation.
      const args = [String(process.pid)];
      if (process.platform === 'win32') args.push(WORKER_SHA256);
      const child = spawn(linux ? `/proc/self/fd/${fd}` : file, args, {
        cwd: process.platform === 'win32' ? undefined : '/', env: {}, windowsHide: true,
        stdio: linux ? ['pipe', 'pipe', 'ignore', fd] : ['pipe', 'pipe', 'ignore'],
      });
      return await new Promise<object>((resolve, reject) => {
        let ready = false;
        let failed = false;
        let killFailed = false;
        const chunks: Buffer[] = [];
        let size = 0;
        function stop() {
          if (failed) return;
          failed = true;
          child.stdin?.destroy();
          child.stdout?.destroy();
          if (child.pid && child.exitCode === null && child.signalCode === null) {
            try { killFailed = !child.kill('SIGKILL'); }
            catch { killFailed = true; }
          }
        }
        const timer = setTimeout(stop, Math.max(1, 2000 - (performance.now() - start)));
        child.once('close', code => {
          clearTimeout(timer);
          signal.removeEventListener('abort', stop);
          if (killFailed) return reject(Error('Worker kill failed; channel closed'));
          if (!ready) return reject(Error('Worker unavailable: check helper identity, platform confinement and launch limits'));
          if (code === 72) return reject(Error('Guest or frame rejected'));
          try {
            const result = accept(Buffer.concat(chunks), scope, code, failed || signal.aborted, performance.now() - start);
            if (performance.now() - start >= 2000) throw Error();
            resolve(result);
          } catch { reject(Error('Plugin failed or result rejected')); }
        });
        child.on('error', stop);
        child.stdin?.on('error', stop);
        child.stdout?.on('error', stop);
        if (!child.stdin || !child.stdout) {
          stop();
          clearTimeout(timer);
          reject(Error('Worker pipes unavailable'));
          return;
        }
        signal.addEventListener('abort', stop, { once: true });
        if (signal.aborted) return stop();
        child.stdout.on('data', (chunk: Buffer) => {
          if (failed) return;
          size += chunk.length;
          if (size > (ready ? maxMessage + 4 : 4)) return stop();
          chunks.push(chunk);
          if (!ready && size === 4) {
            if (!Buffer.concat(chunks).equals(Buffer.from('PDL1')) || signal.aborted || performance.now() - start >= 2000) return stop();
            ready = true;
            chunks.length = size = 0;
            try {
              dispatch(() => {
                if (signal.aborted || performance.now() - start >= 2000) return stop();
                child.stdin!.end(request);
              });
            } catch { stop(); }
          }
        });
      });
    } finally { closeSync(fd); }
  } finally { active = false; }
}
