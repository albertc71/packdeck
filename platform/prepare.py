"""Networked staging only. Never execute checkout, dependency or installer code here."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tarfile
import tomllib
import urllib.request


class RegistryOnly(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError('Unexpected registry redirect')


def fetch(url, file):
    file.parent.mkdir(parents=True, exist_ok=True)
    opener = urllib.request.build_opener(RegistryOnly) if url.startswith(('https://registry.npmjs.org/', 'https://static.crates.io/')) else urllib.request.build_opener()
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


def prepare(root, cache, broad, cli=False, *, source_worker=False):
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
    target = {'linux': 'linux-x64', 'win32': 'win32-x64', 'darwin': 'darwin-arm64'}[sys.platform]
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
    if (broad or source_worker) and sys.platform == 'linux':
        worker(root, cache)
    if broad:
        # The locked builder verifies these archives against its own checksums before extraction.
        tools = [('7zip@1.0.0', '7zip-' + target.replace('win32', 'win') + '.tar.gz')]
        if sys.platform == 'linux':
            tools += [('appimage-12.0.1', 'appimage-12.0.1.7z'), ('fpm@2.1.4', 'fpm-1.17.0-ruby-3.4.3-linux-amd64.7z')]
        if os.name == 'nt':
            tools += [(name, name + '.7z') for name in ('nsis-3.0.4.1', 'nsis-resources-3.4.1', 'winCodeSign-2.6.0')]
        for tag, name in tools:
            fetch(f'https://github.com/electron-userland/electron-builder-binaries/releases/download/{tag}/{name}', cache / 'builder' / tag / name)
    (cache / 'ready').touch()


if __name__ == '__main__':
    prepare(Path.cwd(), Path(sys.argv[1]).resolve(), '--broad' in sys.argv, '--cli' in sys.argv)
