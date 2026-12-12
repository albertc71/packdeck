import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../../runner/', import.meta.url));
const out = fileURLToPath(new URL('../dist-runner/', import.meta.url));
rmSync(out, { force: true, recursive: true });
mkdirSync(out);
let digest = '';
if (process.platform === 'linux' && process.arch === 'x64') {
  if (!execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).includes('host: x86_64-unknown-linux-gnu')) throw Error('Use a native Linux x64 GNU toolchain');
  const dir = join(root, 'target');
  execFileSync('cargo', ['build', '--locked', '--offline', '--release', '--target-dir', dir], { cwd: root, stdio: 'inherit' });
  const helper = join(out, 'packdeck-worker');
  copyFileSync(join(dir, 'release', 'packdeck-worker'), helper);
  chmodSync(helper, 0o755);
  digest = createHash('sha256').update(readFileSync(helper)).digest('hex');
}
await build({ entryPoints: [join(root, 'client.ts')], outfile: join(out, 'client.mjs'), bundle: true,
  platform: 'node', format: 'esm', target: 'node22', define: { WORKER_SHA256: JSON.stringify(digest) } });
