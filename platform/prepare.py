"""Networked staging only. Never execute checkout, dependency or installer code here."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request


def fetch(url, file):
    file.parent.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(url, timeout=120) as response, file.open('xb') as out:
        shutil.copyfileobj(response, out)


def prepare(root, cache, broad, cli=False):
    cache.mkdir(mode=0o700)
    node = Path(shutil.which('node')).resolve()
    npm = node.parent / ('node_modules/npm/bin/npm-cli.js' if os.name == 'nt' else '../lib/node_modules/npm/bin/npm-cli.js')
    with tempfile.TemporaryDirectory() as scratch:
        env = {k: os.environ[k] for k in ('SystemRoot', 'ComSpec') if k in os.environ}
        env.update(HOME=scratch, USERPROFILE=scratch, PATH=str(node.parent), npm_config_cache=str(cache / 'npm'))
        for folder in ([root] if cli else [root, root / 'desktop']):
            for name in ('package.json', 'package-lock.json'):
                shutil.copyfile(folder / name, Path(scratch) / name)
            lock = json.loads((folder / 'package-lock.json').read_text())
            for key, item in lock['packages'].items():
                if item.get('inBundle') and 'resolved' not in item:
                    continue
                if key and (not re.fullmatch(r'https://registry\.npmjs\.org/[a-zA-Z0-9@_./+~-]+\.tgz', item.get('resolved', ''))
                            or not item.get('integrity', '').startswith('sha512-')):
                    raise ValueError('Only integrity-locked registry tarballs may be staged')
            subprocess.run([node, npm, 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier'],
                           cwd=scratch, env=env, check=True, capture_output=True)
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
        checks = json.loads((Path(scratch) / 'node_modules/electron/checksums.json').read_text())
        with archive.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != checks[name]:
                raise ValueError('Electron archive mismatch')
        (archive.parent.parent / 'SHASUMS256.txt').write_text(f'{checks[name]}  {name}\n')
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
