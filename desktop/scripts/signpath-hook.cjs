'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const phases = ['app', 'uninstaller', 'installer'];
const electronDlls = new Set(['chrome_elf.dll', 'd3dcompiler_47.dll', 'dxcompiler.dll', 'dxil.dll', 'electron_wer.dll', 'ffmpeg.dll', 'libegl.dll', 'libglesv2.dll', 'vk_swiftshader.dll', 'vulkan-1.dll']);
let signer;

async function prepareAppVersion(file, version) {
  const requireBuilder = createRequire(require.resolve('electron-builder'));
  const { NtExecutable, NtExecutableResource, Resource } = requireBuilder('resedit');
  const executable = NtExecutable.from(await fs.readFile(file));
  const resources = NtExecutableResource.from(executable);
  const versions = Resource.VersionInfo.fromEntries(resources.entries);
  if (versions.length !== 1) throw new Error('Missing or ambiguous application version resource');
  const languages = versions[0].getAllLanguagesForStringValues();
  if (languages.length === 0) throw new Error('Application version resource has no language');
  for (const language of languages) versions[0].setStringValues(language, { ProductVersion: version });
  versions[0].outputToResourceEntries(resources.entries);
  resources.outputResource(executable);
  await fs.writeFile(file, Buffer.from(executable.generate()));
}

async function verifyPreparedApp(file, services) {
  const desktop = path.resolve(__dirname, '..');
  if (!services) {
    const requireBuilder = createRequire(require.resolve('electron-builder'));
    const { NtExecutable, NtExecutableResource } = requireBuilder('resedit');
    services = {
      fuses: require('@electron/fuses'),
      FuseState: require('@electron/fuses/dist/constants').FuseState,
      readAsarHeader: requireBuilder('app-builder-lib/out/asar/asar').readAsarHeader,
      readResource: bytes => NtExecutableResource.from(NtExecutable.from(bytes)),
    };
  }
  const { fuses, FuseState, readAsarHeader, readResource } = services;
  const config = JSON.parse(await fs.readFile(path.join(desktop, 'package.json'), 'utf8'));
  const required = { runAsNode: false, enableNodeOptionsEnvironmentVariable: false, enableNodeCliInspectArguments: false, enableEmbeddedAsarIntegrityValidation: true, onlyLoadAppFromAsar: true, enableCookieEncryption: true };
  const wire = await fuses.getCurrentFuseWire(file);
  for (const [name, enabled] of Object.entries(required)) {
    const index = fuses.FuseV1Options[name[0].toUpperCase() + name.slice(1)];
    if (config.build.electronFuses[name] !== enabled || wire[index] !== (enabled ? FuseState.ENABLE : FuseState.DISABLE)) throw new Error(`Incorrect Electron fuse: ${name}`);
  }
  const bytes = await fs.readFile(file);
  const resource = readResource(bytes);
  const entries = resource.entries.filter(item => item.type === 'INTEGRITY' && item.id === 'ELECTRONASAR');
  if (entries.length !== 1) throw new Error('Missing or ambiguous ASAR integrity resource');
  const integrity = JSON.parse(Buffer.from(entries[0].bin).toString('utf8'));
  const asar = path.join(path.dirname(file), 'resources', 'app.asar');
  const expectedHash = hash((await readAsarHeader(asar)).header);
  if (!Array.isArray(integrity) || integrity.length !== 1 || integrity[0].file !== 'resources\\app.asar' || integrity[0].alg !== 'SHA256' || integrity[0].value !== expectedHash) {
    throw new Error('ASAR integrity does not match packaged application');
  }
}

function classify(file, output, version, index, ownedDlls = []) {
  file = path.resolve(file);
  const expected = [path.join(output, 'win-unpacked', 'Packdeck.exe'), path.join(output, `Packdeck-Setup-${version}.__uninstaller.exe`), path.join(output, `Packdeck-Setup-${version}.exe`)];
  const actual = expected.findIndex(candidate => candidate.toLowerCase() === file.toLowerCase());
  if (actual === -1) {
    if (ownedDlls.some(relative => path.resolve(output, 'win-unpacked', relative).toLowerCase() === file.toLowerCase())) return 'skip';
    const name = path.basename(file).toLowerCase();
    if (path.dirname(file).toLowerCase() === path.join(output, 'win-unpacked').toLowerCase() && electronDlls.has(name)) return 'skip';
    if (file.toLowerCase() === path.join(output, 'win-unpacked', 'resources', 'elevate.exe').toLowerCase()) return 'skip';
    // Node.js's own program keeps the OpenJS Foundation's signature; verify-windows-package.ps1 checks its digest.
    if (file.toLowerCase() === path.join(output, 'win-unpacked', 'resources', 'node', 'node.exe').toLowerCase()) return 'skip';
    throw new Error(`Unlisted signing target: ${name}`);
  }
  if (actual !== index) throw new Error(`Out-of-order signing target: ${path.basename(file)}`);
  return phases[index];
}

function createSigner({ root, version, output, ownedDlls = [], prepareVersion = prepareAppVersion, verifyApp = verifyPreparedApp, onRequest = async () => {}, pollMs = 500, timeoutMs = 90 * 60_000 }) {
  if (!Array.isArray(ownedDlls) || ownedDlls.some(relative => typeof relative !== 'string' || !/^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.dll$/i.test(relative) || relative.split('/').some(part => part === '.' || part === '..')) || new Set(ownedDlls.map(relative => relative.toLowerCase())).size !== ownedDlls.length) throw new Error('Invalid owned DLL allowlist');
  if (ownedDlls.some(relative => electronDlls.has(path.posix.basename(relative).toLowerCase()))) throw new Error('Electron DLLs cannot be allowlisted');
  let next = 0;
  return async function signTarget(task) {
    if (!root || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version || '') || task.hash !== 'sha256' || task.isNest) throw new Error('Invalid signing session');
    const file = path.resolve(task.path);
    const role = classify(file, output, version, next, ownedDlls);
    if (role === 'skip') return;
    if (role === 'app') {
      await prepareVersion(file, version);
      await verifyApp(file);
    }
    const directory = path.join(root, role);
    await fs.mkdir(directory, { recursive: false });
    const before = await fs.readFile(file);
    const unsignedHash = hash(before);
    const nonce = crypto.randomUUID();
    await fs.writeFile(path.join(directory, 'unsigned.exe'), before, { flag: 'wx' });
    const dlls = [];
    if (role === 'app' && ownedDlls.length) {
      await fs.mkdir(path.join(directory, 'dlls'));
      const unpacked = await fs.realpath(path.join(output, 'win-unpacked'));
      for (const [index, relative] of ownedDlls.entries()) {
        const target = path.resolve(unpacked, relative);
        const real = await fs.realpath(target);
        if (!real.toLowerCase().startsWith(unpacked.toLowerCase() + path.sep) || !(await fs.lstat(target)).isFile()) throw new Error('Owned DLL is outside the package or is not a file');
        const bytes = await fs.readFile(target);
        const name = `owned-${String(index).padStart(4, '0')}.dll`;
        await fs.writeFile(path.join(directory, 'dlls', name), bytes, { flag: 'wx' });
        dlls.push({ name, relative, unsignedHash: hash(bytes) });
      }
    }
    await fs.writeFile(path.join(directory, 'request.json'), JSON.stringify({ role, nonce, unsignedHash, dlls }), { flag: 'wx' });
    await onRequest({ directory, role, nonce, unsignedHash, dlls });
    const deadline = Date.now() + timeoutMs;
    let response;
    while (!response) {
      try { response = JSON.parse(await fs.readFile(path.join(directory, 'response.json'), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${role} signing`);
      if (!response) await wait(pollMs);
    }
    const signed = await fs.readFile(path.join(directory, 'signed.exe'));
    if (response.role !== role || response.nonce !== nonce || response.unsignedHash !== unsignedHash || !/^[0-9a-f]{64}$/.test(response.authenticodeHash || '') || response.signedHash !== hash(signed) || hash(await fs.readFile(file)) !== unsignedHash) throw new Error('Signing response does not match request');
    if (!Array.isArray(response.dlls) || response.dlls.length !== dlls.length) throw new Error('Signing response has the wrong DLL set');
    const signedDlls = [];
    for (const [index, item] of dlls.entries()) {
      const returned = response.dlls[index];
      const target = path.resolve(output, 'win-unpacked', item.relative);
      const bytes = await fs.readFile(path.join(directory, 'signed', 'dlls', item.name));
      if (returned?.name !== item.name || returned.unsignedHash !== item.unsignedHash || !/^[0-9a-f]{64}$/.test(returned.authenticodeHash || '') || returned.signedHash !== hash(bytes) || hash(await fs.readFile(target)) !== item.unsignedHash) throw new Error('DLL signing response does not match request');
      signedDlls.push({ target, bytes });
    }
    await fs.writeFile(file, signed);
    for (const item of signedDlls) await fs.writeFile(item.target, item.bytes);
    next++;
  };
}

async function sign(task) {
  if (!signer) signer = createSigner({ root: process.env.PACKDECK_SIGNING_ROOT, version: process.env.PACKDECK_RELEASE_VERSION, output: path.resolve(__dirname, '..', 'release'), ownedDlls: require('../signpath-owned-dlls.json') });
  return signer(task);
}

module.exports = { sign, classify, createSigner, prepareAppVersion, verifyPreparedApp };
