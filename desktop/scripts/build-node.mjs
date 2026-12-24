// Puts Node.js's own node.exe, unchanged and still signed by the OpenJS Foundation, in dist-node for the Windows app.
// Packdeck runs agent commands through it: the Node.js inside Electron is built without node:ffi. Its version and
// digests are pinned in node-windows.json; docs/windows-release-signing.md says how to move them.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// An archive staged beforehand, for a build with no network.
const staged = process.env.PACKDECK_NODE_ARCHIVE;
if (process.platform !== 'win32' && !staged) process.exit(0);

const { version, archiveSha256, executableSha256 } = JSON.parse(readFileSync(new URL('../node-windows.json', import.meta.url), 'utf8'));
const out = process.env.PACKDECK_NODE_OUT || fileURLToPath(new URL('../dist-node/', import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const complete = folder => existsSync(join(folder, 'LICENSE')) && existsSync(join(folder, 'node.exe')) && digest(readFileSync(join(folder, 'node.exe'))) === executableSha256;
if (complete(out)) process.exit(0);

const name = `node-v${version}-win-x64`;
let archive;
if (staged) archive = readFileSync(staged);
else {
  const response = await fetch(`https://nodejs.org/dist/v${version}/${name}.zip`);
  if (!response.ok) throw Error(`Node.js ${version} did not download: HTTP ${response.status}`);
  archive = Buffer.from(await response.arrayBuffer());
}
if (digest(archive) !== archiveSha256) throw Error(`The Node.js ${version} archive does not match its pinned SHA-256`);

const work = `${out.replace(/[\\/]+$/, '')}.partial`;
rmSync(work, { force: true, recursive: true });
mkdirSync(work, { recursive: true });
writeFileSync(join(work, 'node.zip'), archive);
// Windows' own tar reads ZIP files; a tar found on PATH, such as Git's, may not.
const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'bsdtar';
execFileSync(tar, ['-xf', 'node.zip', '--strip-components=1', `${name}/node.exe`, `${name}/LICENSE`], { cwd: work, stdio: 'inherit' });
rmSync(join(work, 'node.zip'));
if (!complete(work)) throw Error(`node.exe from Node.js ${version} does not match its pinned SHA-256`);
rmSync(out, { force: true, recursive: true });
renameSync(work, out);
console.log(`Node.js ${version} for the Windows app is in ${out}`);
