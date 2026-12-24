import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../../runner/', import.meta.url));
const validation = process.argv.includes('--validation');
const out = fileURLToPath(new URL(validation ? '../dist-runner-validation/' : '../dist-runner/', import.meta.url));
rmSync(out, { force: true, recursive: true });
mkdirSync(out);
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const targets = {
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'win32-x64': 'x86_64-pc-windows-msvc',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
};
const host = `${process.platform}-${process.arch}`;
const linux = process.platform === 'linux';
const target = (linux || validation) && targets[host];
let digest = '';
let relative = 'packdeck-worker';
if (validation && !target) throw Error('No native validation build for this target');
if (target) {
  if (!execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).split(/\r?\n/).includes(`host: ${target}`)) throw Error('Native Rust toolchain required');
  const command = linux ? ['build', '--bin', 'packdeck-worker'] : ['rustc', '--lib', '--crate-type', 'staticlib'];
  const messages = execFileSync('cargo', [...command, '--target', target, '--locked', '--offline', '--release',
    '--target-dir', join(root, 'target'), '--message-format=json-render-diagnostics'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  const artifacts = messages.trim().split('\n').map(line => JSON.parse(line))
    .filter(m => m.reason === 'compiler-artifact' && m.manifest_path === join(root, 'Cargo.toml'))
    .flatMap(m => linux ? [m.executable] : m.filenames.filter(f => /\.(a|lib)$/.test(f))).filter(Boolean);
  if (artifacts.length !== 1) throw Error('Missing or ambiguous native worker artifact');
  const [artifact] = artifacts;
  if (linux) {
    copyFileSync(artifact, join(out, relative));
    chmodSync(join(out, relative), 0o755);
  } else if (process.platform === 'win32') {
    relative += '.exe';
    execFileSync('cl.exe', ['/std:c++17', '/EHsc', '/O2', '/MD', join(root, 'windows/launcher.cpp'), artifact,
      `/Fe:${join(out, relative)}`, 'ntdll.lib', 'ws2_32.lib', 'bcrypt.lib', 'userenv.lib', 'advapi32.lib', 'ole32.lib',
      'synchronization.lib', 'dbghelp.lib', 'kernel32.lib', '/link', '/DYNAMICBASE', '/NXCOMPAT'], { cwd: join(root, 'target'), stdio: 'inherit' });
  } else {
    const app = 'PackdeckRunner.app/Contents';
    const service = `${app}/XPCServices/dev.packdeck.worker.xpc/Contents`;
    relative = `${app}/MacOS/packdeck-client`;
    for (const bundle of [app, service]) mkdirSync(join(out, bundle, 'MacOS'), { recursive: true });
    copyFileSync(join(root, 'macos/Info.plist'), join(out, service, 'Info.plist'));
    copyFileSync(join(root, 'macos/client.plist'), join(out, app, 'Info.plist'));
    const compile = (source, exe, ...extra) => execFileSync('clang', ['-O2', '-fobjc-arc', '-fblocks', '-mmacosx-version-min=14.4',
      join(root, 'macos', source), ...extra, '-framework', 'Foundation', '-framework', 'Security', '-o', exe], { stdio: 'inherit' });
    const exe = join(out, service, 'MacOS/packdeck-worker');
    compile('service.m', exe, artifact);
    // Do not sign or search for keys. Unsealed bundles must fail closed.
    compile('client.m', join(out, relative), `-DWORKER_SHA256="${hash(exe)}"`);
    copyFileSync(join(root, 'macos/service.entitlements'), join(out, 'service.entitlements'));
  }
  digest = hash(join(out, relative));
}
await build({ entryPoints: [join(root, 'client.ts')], outfile: join(out, 'client.mjs'), bundle: true,
  platform: 'node', format: 'esm', target: 'node22', define: { WORKER_SHA256: JSON.stringify(digest),
    WORKER_HOST: JSON.stringify(host), WORKER_PATH: JSON.stringify(relative) } });
if (validation) {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const config = manifest.build;
  config.extraResources = [{ from: 'dist-runner-validation', to: 'runner' }];
  delete config.linux.extraResources;
  delete config.win.extraResources;
  config.directories.output = 'release/validation';
  writeFileSync(join(out, '../release-runner-validation.json'), JSON.stringify(config));
}
