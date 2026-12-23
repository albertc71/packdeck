"""Networked staging only. Never execute checkout, dependency or installer code here."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import platform
import re
import shutil
import sys
import tarfile
import tomllib
import urllib.request

# Rust 1.100.1 for x86_64-unknown-linux-gnu. The digests are the xz_hash values of channel-rust-1.100.1.toml,
# whose signature checks against the Rust release key 108F 6620 5EAE B0AA A8DD 5E1C 85AB 96E6 FA1B E5FE.
RUST_VERSION, RUST_DATE = '1.100.1', '2026-11-27'
RUST_ARCHIVES = {
    'rustc': 'e8e8f0a79da23a7526aea34f2da59e96ea8f51e4ef5e5a3831f71f41e63a495e',
    'cargo': 'f0a81f7ea2e3238e85fadb3b9f5bc03111ed368697a04dd350567f6ed836d638',
    'rust-std': '27c6ff8ce7d6a968dc98c74e0c214a92a1e7b61d7c2b027189040bc649a4bdc1',
}


# Microsoft's Visual C++ x64 runtime installer, which a Windows guest round installs before smoke, full, installed,
# portable and broad: Electron's installer loads a module built against that runtime, and Windows does not ship it.
# The address names its SHA-256.
VC_RUNTIME = ('https://download.visualstudio.microsoft.com/download/pr/ced55bd0-7b56-4221-832d-ba87f2f40e8c/'
              'CC0FF0EB1DC3F5188AE6300FAEF32BF5BEEBA4BDD6E8E445A9184072096B713B/VC_redist.x64.exe')


class RegistryOnly(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError('Unexpected registry redirect')


def fetch(url, file):
    file.parent.mkdir(parents=True, exist_ok=True)
    opener = urllib.request.build_opener(RegistryOnly) if url.startswith(('https://registry.npmjs.org/', 'https://static.crates.io/', 'https://static.rust-lang.org/')) else urllib.request.build_opener()
    with opener.open(url, timeout=120) as response, file.open('xb') as out:
        shutil.copyfileobj(response, out)


def worker(root, cache):
    # Use Cargo's directory source format. Networked Cargo would resolve proposed manifests and config.
    vendor = cache / 'cargo/vendor'
    vendor.mkdir(parents=True)
    lock = tomllib.loads((root / 'runner/Cargo.lock').read_text())
    for item in lock['package']:
        if 'source' not in item and item['name'] == 'packdeck-worker':
            continue
        name, version = item['name'], item['version']
        if (item['source'] != 'registry+https://github.com/rust-lang/crates.io-index'
                or not re.fullmatch(r'[a-zA-Z0-9_-]+', name) or not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version)):
            raise ValueError('Expected locked crates.io dependency')
        package = f'{name}-{version}'
        archive = vendor / (package + '.crate')
        fetch(f'https://static.crates.io/crates/{name}/{archive.name}', archive)
        with archive.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != item['checksum']:
                raise ValueError('Crate digest mismatch')
        files = {}
        with tarfile.open(archive, 'r:gz') as crate:
            for member in crate:
                path = Path(member.name)
                if not member.isfile() or path.parts[0] != package or '..' in path.parts:
                    raise ValueError('Expected regular crate file')
                dest = vendor / path
                dest.parent.mkdir(parents=True, exist_ok=True)
                data = crate.extractfile(member).read()
                with dest.open('xb') as output:
                    output.write(data)
                files[str(path.relative_to(package))] = hashlib.sha256(data).hexdigest()
        archive.unlink()
        (vendor / package / '.cargo-checksum.json').write_text(json.dumps(dict(package=item['checksum'], files=files)))
    (vendor.parent / 'config.toml').write_text(
        '[source.crates-io]\nreplace-with = "locked"\n[source.locked]\ndirectory = "/trial/cache/cargo/vendor"\n')


def toolchain(cache):
    # For a host with no Rust on PATH. Lay the components out as their install.sh would, without running it;
    # the launcher mounts the result read-only and never executes it outside the boundary.
    if sys.platform != 'linux' or platform.machine() != 'x86_64':
        raise ValueError('The staged Rust toolchain serves only the Linux x64 adapter')
    target = 'x86_64-unknown-linux-gnu'
    sysroot = cache / 'rust'
    sysroot.mkdir()
    for name, digest in RUST_ARCHIVES.items():
        package = f'{name}-{RUST_VERSION}-{target}'
        component = f'{name}-{target}' if name == 'rust-std' else name
        archive = cache / (package + '.tar.xz')
        fetch(f'https://static.rust-lang.org/dist/{RUST_DATE}/{archive.name}', archive)
        with archive.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != digest:
                raise ValueError('Rust archive mismatch')
        count = 0
        with tarfile.open(archive, 'r:xz') as tar:
            for member in tar:
                path = Path(member.name)
                if path.is_absolute() or '..' in path.parts or path.parts[0] != package or not (member.isfile() or member.isdir()):
                    raise ValueError('Expected regular toolchain file')
                # Files beside the component folder are installer metadata, and its manifest.in lists exactly the
                # component's other files.
                if member.isfile() and len(path.parts) > 2 and path.parts[1] == component and path.parts[2:] != ('manifest.in',):
                    dest = sysroot.joinpath(*path.parts[2:])
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    with dest.open('xb') as output:
                        shutil.copyfileobj(tar.extractfile(member), output)
                    dest.chmod(member.mode & 0o755)
                    count += 1
        archive.unlink()
        if not count:
            raise ValueError('Empty Rust component')


def node_windows(root, cache):
    # The node.exe the Windows app carries, which desktop/scripts/build-node.mjs unpacks without a network.
    pinned = json.loads((root / 'desktop/node-windows.json').read_text())
    version, digest = pinned['version'], pinned['archiveSha256']
    if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version) or not re.fullmatch(r'[0-9a-f]{64}', digest):
        raise ValueError('Expected a pinned Node.js release')
    archive = cache / 'node-windows' / 'node.zip'
    fetch(f'https://nodejs.org/dist/v{version}/node-v{version}-win-x64.zip', archive)
    with archive.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != digest:
            raise ValueError('Node.js archive mismatch')


TARGETS = {'linux': 'linux-x64', 'win32': 'win32-x64', 'darwin': 'darwin-arm64'}


def prepare(root, cache, broad, cli=False, *, source_worker=False, rust=False, target=None):
    # A target other than this computer's stages a cache for a guest, such as the Windows VM check.py --windows-guest runs.
    target = target or TARGETS[sys.platform]
    if target not in TARGETS.values():
        raise ValueError('Unknown target')
    if rust and target != 'linux-x64':
        raise ValueError('The staged Rust toolchain serves only the Linux x64 adapter')
    cache.mkdir(mode=0o700)
    archives = {}
    for folder in ([root] if cli else [root, root / 'desktop']):
        lock = json.loads((folder / 'package-lock.json').read_text())
        for key, item in lock['packages'].items():
            if not key or (item.get('inBundle') and 'resolved' not in item):
                continue
            url, integrity = item.get('resolved', ''), item.get('integrity', '')
            if (not re.fullmatch(r'https://registry\.npmjs\.org/(?:@[\w.~-]+/)?[\w.~-]+/-/[\w.+~-]+\.tgz', url, re.ASCII)
                    or '..' in url or not re.fullmatch(r'sha512-[A-Za-z0-9+/]{86}==', integrity)):
                raise ValueError('Only integrity-locked registry tarballs may be staged')
            digest = base64.b64decode(integrity[7:], validate=True).hex()
            # npm reads locked tarballs by digest from cacache. Never resolve a proposed graph online.
            file = cache / 'npm/_cacache/content-v2/sha512' / digest[:2] / digest[2:4] / digest[4:]
            archives[file] = (url, digest)
            if key == 'node_modules/electron' and folder != root:
                electron = file
    for file, (url, digest) in archives.items():
        fetch(url, file)
        with file.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha512').hexdigest() != digest:
                raise ValueError('Registry archive mismatch')
    if cli:
        (cache / 'ready').touch()
        return
    version = lock['packages']['node_modules/electron']['version']
    if not re.fullmatch(r'\d+\.\d+\.\d+', version):
        raise ValueError('Expected a stable locked Electron release')
    base = f'https://github.com/electron/electron/releases/download/v{version}'
    name = f'electron-v{version}-{target}.zip'
    archive = cache / 'electron' / hashlib.sha256(base.encode()).hexdigest() / name
    fetch(f'{base}/{name}', archive)
    with tarfile.open(electron, 'r:gz') as package:
        member = package.getmember('package/checksums.json')
        if not member.isfile():
            raise ValueError('Expected packaged Electron checksums')
        checks = json.load(package.extractfile(member))
    with archive.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != checks[name]:
            raise ValueError('Electron archive mismatch')
    (archive.parent.parent / 'SHASUMS256.txt').write_text(f'{checks[name]}  {name}\n')
    if target == 'win32-x64':
        runtime = cache / 'vcruntime' / 'VC_redist.x64.exe'
        fetch(VC_RUNTIME, runtime)
        with runtime.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != VC_RUNTIME.split('/')[-2].lower():
                raise ValueError('Visual C++ runtime installer mismatch')
    if (broad or source_worker) and target == 'linux-x64':
        worker(root, cache)
    if rust:
        toolchain(cache)
    if broad:
        # The locked builder verifies these archives against its own checksums before extraction.
        tools = [('7zip@1.0.0', '7zip-' + target.replace('win32', 'win') + '.tar.gz')]
        if target == 'linux-x64':
            tools += [('appimage-12.0.1', 'appimage-12.0.1.7z'), ('fpm@2.1.4', 'fpm-1.17.0-ruby-3.4.3-linux-amd64.7z')]
        if target == 'win32-x64':
            tools += [(name, name + '.7z') for name in ('nsis-3.0.4.1', 'nsis-resources-3.4.1', 'winCodeSign-2.6.0')]
            node_windows(root, cache)
        if target == 'darwin-arm64':
            tools.append(('dmg-builder@1.2.5', 'dmgbuild-bundle-arm64-75c8a6c.tar.gz'))
        for tag, name in tools:
            fetch(f'https://github.com/electron-userland/electron-builder-binaries/releases/download/{tag}/{name}', cache / 'builder' / tag / name)
    (cache / 'ready').touch()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('cache', type=Path)
    parser.add_argument('--broad', action='store_true')
    parser.add_argument('--cli', action='store_true')
    parser.add_argument('--rust', action='store_true')
    parser.add_argument('--target', choices=sorted(TARGETS.values()),
                        help="stage for another computer's check, such as the Windows guest check.py --windows-guest runs")
    options = parser.parse_args()
    if options.rust and (options.target or TARGETS[sys.platform]) != 'linux-x64':
        parser.error('--rust stages the Linux x64 toolchain only')
    prepare(Path.cwd(), options.cache.resolve(), options.broad, options.cli, rust=options.rust, target=options.target)
