"""Run from a trusted checkout. Only the staged tree is writable inside the test."""
import argparse
import hashlib
import platform
import re
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('cache', type=Path)
    parser.add_argument('mode', choices=['smoke', 'full', 'broad', 'unpacked', 'installed', 'guards', 'cli'])
    parser.add_argument('--manifest', type=Path)
    options = parser.parse_args()
    if sys.platform != 'linux':
        parser.error('Blocked: no supported private desktop and loopback adapter on this platform')
    if platform.machine() != 'x86_64':
        parser.error('Expected Linux x64')
    if (options.mode == 'installed') != bool(options.manifest):
        parser.error('installed requires a candidate manifest')
    if not (options.cache / 'ready').is_file():
        parser.error('stage a clean cache first')
    node = Path(shutil.which('node')).resolve()
    revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
    release = platform.freedesktop_os_release()
    image = release['ID'] + '-' + release.get('VERSION_ID', 'rolling')
    if not re.fullmatch('[a-zA-Z0-9_.-]+', image):
        raise ValueError('Unexpected OS identifier')
    print('CHECK OS ' + image + ' x64')
    with tempfile.TemporaryDirectory(prefix='packdeck-') as tmp, socket.socket() as outside:
        work = Path(tmp).resolve()
        (work / 'home').mkdir(mode=0o700)
        repo = work / 'repo'
        fingerprint = hashlib.sha256()
        # Omit .git, untracked local files, installed modules and ignored build output.
        for name in subprocess.check_output(['git', 'ls-files', '-z']).decode().split('\0'):
            if not name:
                continue
            if Path(name).resolve() != Path.cwd().resolve() / name or not Path(name).is_file():
                raise ValueError('Expected regular project files')
            (repo / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(name, repo / name)
            fingerprint.update(name.encode() + b'\0' + hashlib.sha256((repo / name).read_bytes()).digest())
        shutil.copytree(options.cache, work / 'cache')
        kind = None
        if options.manifest:
            from candidate import stage
            kind = stage(options.manifest, work, revision)
        outside.bind(('127.0.0.1', 0))
        outside.listen()
        port = outside.getsockname()[1]
        with socket.create_connection(('127.0.0.1', port), 2):
            outside.accept()[0].close()
        from linux import command
        cmd = command(work, node, 'AppImage' if options.mode == 'broad' else kind)
        print(f'tree {revision} {sys.platform} {options.mode}', flush=True)
        print('CHECK content ' + fingerprint.hexdigest(), flush=True)
        result = subprocess.run([*cmd, options.mode, str(port), revision], cwd=repo, capture_output=True, timeout=5400)
        for line in result.stdout.splitlines():
            if line.startswith(b'CHECK ') and len(line) < 512:
                print(line.decode('ascii'))
        if result.returncode or b'CHECK complete' not in result.stdout.splitlines():
            raise RuntimeError('Missing completion evidence or failed check')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('BLOCKED or FAILED:', type(error).__name__)
        sys.exit(1)
