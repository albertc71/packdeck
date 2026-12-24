import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { classify, createSigner, prepareAppVersion, verifyPreparedApp } = require('../desktop/scripts/signpath-hook.cjs');

async function preparedServices() {
  const header = await readFile(new URL('../desktop/package.json', import.meta.url), 'utf8');
  const integrity = [{ file: 'resources\\app.asar', alg: 'SHA256', value: createHash('sha256').update(header).digest('hex') }];
  return {
    fuses: { FuseV1Options: { RunAsNode: 0, EnableNodeOptionsEnvironmentVariable: 1, EnableNodeCliInspectArguments: 2, EnableEmbeddedAsarIntegrityValidation: 3, OnlyLoadAppFromAsar: 4, EnableCookieEncryption: 5 }, getCurrentFuseWire: async () => [48, 48, 48, 49, 49, 49] },
    FuseState: { ENABLE: 49, DISABLE: 48 },
    readAsarHeader: async () => ({ header }),
    readResource: () => ({ entries: [{ type: 'INTEGRITY', id: 'ELECTRONASAR', bin: Buffer.from(JSON.stringify(integrity)) }] }),
  };
}

// PACK-391 orders the app, NSIS uninstaller and installer. PACK-434 adds no signing role for the ZIP.
test('Windows signing accepts only the next allowlisted executable and skips known Electron files', () => {
  const output = path.resolve('desktop/release');
  const files = [
    path.join(output, 'win-unpacked', 'Packdeck.exe'),
    path.join(output, 'Packdeck-Setup-0.2.0.__uninstaller.exe'),
    path.join(output, 'Packdeck-Setup-0.2.0.exe'),
  ];
  const names = ['app', 'uninstaller', 'installer'];
  for (let next = 0; next <= files.length; next++) {
    for (let index = 0; index < files.length; index++) {
      if (index === next) assert.equal(classify(files[index], output, '0.2.0', next), names[index]);
      else assert.throws(() => classify(files[index], output, '0.2.0', next), /out-of-order/i);
    }
    // The DLLs in Electron 45.8.2's win32-x64 archive. electron-builder passes each to the hook, and one unnamed here
    // stops every release before the first signing request.
    for (const dll of ['d3dcompiler_47.dll', 'dxcompiler.dll', 'electron_wer.dll', 'ffmpeg.dll', 'vk_swiftshader.dll', 'vulkan-1.dll']) {
      assert.equal(classify(path.join(output, 'win-unpacked', dll), output, '0.2.0', next), 'skip');
    }
    // The app carries Node.js's own signed program, which must keep that signature.
    assert.equal(classify(path.join(output, 'win-unpacked', 'resources', 'node', 'node.exe'), output, '0.2.0', next), 'skip');
    assert.throws(() => classify(path.join(output, 'win-unpacked', 'resources', 'node', 'other.exe'), output, '0.2.0', next), /Unlisted/);
    assert.throws(() => classify(path.join(output, 'Packdeck-0.2.0-win.zip'), output, '0.2.0', next), /Unlisted/);
    assert.throws(() => classify(path.join(output, 'win-unpacked', 'other.dll'), output, '0.2.0', next), /Unlisted/);
    assert.throws(() => classify(path.join(tmpdir(), 'elevate-staging-abcd', 'resources', 'elevate.exe'), output, '0.2.0', next), /Unlisted/);
  }
});

test('PACK-391 release build does not package the third-party elevation helper', async () => {
  const config = JSON.parse(await readFile(new URL('../desktop/release-sign-win.json', import.meta.url), 'utf8'));
  assert.equal(config.nsis.packElevateHelper, false);
});

test('protected release runner locks build targets to x64 NSIS and ZIP regardless of package.json win.target', () => {
  const desktopRequire = createRequire(new URL('../desktop/package.json', import.meta.url));
  const builder = desktopRequire('electron-builder');
  const builderRequire = createRequire(desktopRequire.resolve('electron-builder'));
  const { computeArchToTargetNamesMap } = builderRequire('app-builder-lib/out/targets/targetFactory');
  const { releaseTargets } = require('../desktop/scripts/signpath-runner.cjs');
  const targetMap = releaseTargets(builder);
  const raw = targetMap.get(builder.Platform.WINDOWS);
  assert.ok(raw, 'release targets must configure Windows');
  const resolved = computeArchToTargetNamesMap(
    raw,
    { platformSpecificBuildOptions: { target: [{ target: 'portable', arch: ['ia32', 'arm64'] }] }, defaultTarget: ['nsis'] },
    builder.Platform.WINDOWS,
  );
  assert.deepEqual([...resolved.entries()], [[builder.Arch.x64, ['nsis', 'zip']]]);
});

test('PACK-391 signing bridge waits for the pre-sign check and each matching result', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'packdeck-signing-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = path.join(directory, 'release');
  const root = path.join(directory, 'signing');
  await mkdir(path.join(output, 'win-unpacked'), { recursive: true });
  await mkdir(root);
  const files = [path.join(output, 'win-unpacked', 'Packdeck.exe'), path.join(output, 'Packdeck-Setup-0.2.0.__uninstaller.exe'), path.join(output, 'Packdeck-Setup-0.2.0.exe')];
  const fixture = await readFile(new URL('../desktop/assets/icon.ico', import.meta.url));
  const signed = Buffer.concat([fixture, Buffer.from('keyless stand-in')]);
  const signedHash = createHash('sha256').update(signed).digest('hex');
  for (const file of files) await writeFile(file, fixture);
  const events = [];
  const services = await preparedServices();
  const sign = createSigner({ root, version: '0.2.0', output, prepareVersion: async () => {}, verifyApp: async file => { await verifyPreparedApp(file, services); events.push('fuses-and-asar'); }, onRequest: async request => {
    events.push(request.role);
    await writeFile(path.join(request.directory, 'signed.exe'), signed);
    await writeFile(path.join(request.directory, 'response.json'), JSON.stringify({ ...request, signedHash, authenticodeHash: 'a'.repeat(64) }));
  } });
  await assert.rejects(() => sign({ path: files[1], hash: 'sha256', isNest: false }), /Out-of-order/);
  for (const file of files) await sign({ path: file, hash: 'sha256', isNest: false });
  assert.deepEqual(events, ['fuses-and-asar', 'app', 'uninstaller', 'installer']);
  for (const file of files) assert.deepEqual(await readFile(file), signed);
});

test('PACK-391 batches only explicitly allowlisted owned DLLs after fuse and ASAR checks', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'packdeck-signing-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = path.join(directory, 'release');
  const root = path.join(directory, 'signing');
  const app = path.join(output, 'win-unpacked', 'Packdeck.exe');
  const dll = path.join(output, 'win-unpacked', 'resources', 'packdeck-core.dll');
  await mkdir(path.dirname(dll), { recursive: true });
  await mkdir(root);
  const fixture = await readFile(new URL('../desktop/assets/icon.ico', import.meta.url));
  const signed = Buffer.concat([fixture, Buffer.from('keyless stand-in')]);
  const signedHash = createHash('sha256').update(signed).digest('hex');
  await writeFile(app, fixture);
  await writeFile(dll, fixture);
  const events = [];
  const sign = createSigner({ root, version: '0.2.0', output, ownedDlls: ['resources/packdeck-core.dll'], prepareVersion: async () => {}, verifyApp: async () => { events.push('fuses-and-asar'); }, onRequest: async request => {
    events.push(request.role);
    await writeFile(path.join(request.directory, 'signed.exe'), signed);
    const signedDllDirectory = path.join(request.directory, 'signed', 'dlls');
    await mkdir(signedDllDirectory, { recursive: true });
    const dlls = [];
    for (const item of request.dlls) {
      await writeFile(path.join(signedDllDirectory, item.name), signed);
      dlls.push({ ...item, signedHash, authenticodeHash: 'a'.repeat(64) });
    }
    await writeFile(path.join(request.directory, 'response.json'), JSON.stringify({ ...request, dlls, signedHash, authenticodeHash: 'a'.repeat(64) }));
  } });
  await sign({ path: dll, hash: 'sha256', isNest: false });
  assert.deepEqual(await readFile(dll), fixture);
  await sign({ path: app, hash: 'sha256', isNest: false });
  assert.deepEqual(events, ['fuses-and-asar', 'app']);
  assert.deepEqual(await readFile(dll), signed);
  assert.throws(() => createSigner({ root, version: '0.2.0', output, ownedDlls: ['ffmpeg.dll'] }), /Electron DLLs/);
});

test('PACK-391 release version matches the installer without losing application resources', async t => {
  if (process.platform !== 'win32') return t.skip('only Windows Electron has a PE executable');
  const desktopRequire = createRequire(new URL('../desktop/package.json', import.meta.url));
  const builderRequire = createRequire(desktopRequire.resolve('electron-builder'));
  const { NtExecutable, NtExecutableResource, Resource } = builderRequire('resedit');
  const directory = await mkdtemp(path.join(tmpdir(), 'packdeck-version-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'Packdeck.exe');
  await writeFile(file, await readFile(desktopRequire('electron')));
  const entries = bytes => NtExecutableResource.from(NtExecutable.from(bytes)).entries;
  const before = entries(await readFile(file));
  const preserved = before.filter(item => item.type !== 16);
  assert.ok(preserved.length > 0, 'The real Electron executable has non-version resources');
  await prepareAppVersion(file, '0.2.0');
  const after = entries(await readFile(file));
  const versions = Resource.VersionInfo.fromEntries(after);
  assert.equal(versions.length, 1);
  const languages = versions[0].getAllLanguagesForStringValues();
  assert.ok(languages.length > 0);
  for (const language of languages) assert.equal(versions[0].getStringValues(language).ProductVersion, '0.2.0');
  for (const item of preserved) {
    const match = after.find(candidate => candidate.type === item.type && candidate.id === item.id && candidate.lang === item.lang);
    assert.ok(match, `Resource ${item.type}/${item.id}/${item.lang} is preserved`);
    assert.deepEqual(Buffer.from(match.bin), Buffer.from(item.bin));
  }
});

test('PACK-391 pre-sign checks reject any incorrect Electron fuse', async () => {
  const file = fileURLToPath(new URL('../desktop/assets/icon.ico', import.meta.url));
  const services = await preparedServices();
  await verifyPreparedApp(file, services);
  for (let index = 0; index < 6; index++) {
    const wire = [48, 48, 48, 49, 49, 49];
    wire[index] = wire[index] === 48 ? 49 : 48;
    await assert.rejects(() => verifyPreparedApp(file, { ...services, fuses: { ...services.fuses, getCurrentFuseWire: async () => wire } }), /Incorrect Electron fuse/);
  }
});

test('PACK-391 pre-sign checks reject missing or altered ASAR integrity', async () => {
  const file = fileURLToPath(new URL('../desktop/assets/icon.ico', import.meta.url));
  const services = await preparedServices();
  await verifyPreparedApp(file, services);
  await assert.rejects(() => verifyPreparedApp(file, { ...services, readResource: () => ({ entries: [] }) }), /ASAR integrity/);
  await assert.rejects(() => verifyPreparedApp(file, { ...services, readAsarHeader: async () => ({ header: 'changed header' }) }), /ASAR integrity/);
});

test('PACK-391 signing bridge rejects a changed input or mismatched result', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'packdeck-signing-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = await readFile(new URL('../desktop/assets/icon.ico', import.meta.url));
  for (const fault of ['wrong-role', 'wrong-nonce', 'wrong-hash', 'changed-input', 'missing-authenticode']) {
    const root = path.join(directory, fault, 'signing');
    const output = path.join(directory, fault, 'release');
    const file = path.join(output, 'win-unpacked', 'Packdeck.exe');
    await mkdir(path.dirname(file), { recursive: true });
    await mkdir(root, { recursive: true });
    await writeFile(file, fixture);
    const sign = createSigner({ root, version: '0.2.0', output, prepareVersion: async () => {}, verifyApp: async () => {}, onRequest: async request => {
      const signed = Buffer.concat([fixture, Buffer.from('keyless stand-in')]);
      await writeFile(path.join(request.directory, 'signed.exe'), signed);
      if (fault === 'changed-input') await writeFile(file, 'changed after request');
      await writeFile(path.join(request.directory, 'response.json'), JSON.stringify({ ...request,
        role: fault === 'wrong-role' ? 'installer' : request.role,
        nonce: fault === 'wrong-nonce' ? 'different' : request.nonce,
        signedHash: fault === 'wrong-hash' ? '0'.repeat(64) : createHash('sha256').update(signed).digest('hex'),
        authenticodeHash: fault === 'missing-authenticode' ? '' : 'a'.repeat(64),
      }));
    } });
    await assert.rejects(() => sign({ path: file, hash: 'sha256', isNest: false }), /does not match/);
    assert.deepEqual(await readFile(file), fault === 'changed-input' ? Buffer.from('changed after request') : fixture);
  }
});
