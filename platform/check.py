"""Run from a trusted checkout. Only the staged tree is writable inside the test."""
import argparse
import hashlib
import os
import platform
import re
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))


from output import checked


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('cache', type=Path)
    parser.add_argument('mode', choices=['smoke', 'full', 'broad', 'unpacked', 'installed', 'guards', 'cli'])
    parser.add_argument('--manifest', type=Path)
    parser.add_argument('--root-failures-fd', type=int)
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
        # Read committed blobs, never an index, smudge filter, symlink or edited working file.
        listing = subprocess.check_output(['git', 'ls-tree', '-rz', revision])
        for entry in listing.rstrip(b'\0').split(b'\0'):
            header, raw_name = entry.split(b'\t', 1)
            mode, kind, oid = header.decode().split()
            name = Path(raw_name.decode())
            if mode not in ('100644', '100755') or kind != 'blob' or name.is_absolute() or '..' in name.parts:
                raise ValueError('Expected regular committed files')
            data = subprocess.check_output(['git', 'cat-file', 'blob', oid])
            location = repo / name
            location.parent.mkdir(parents=True, exist_ok=True)
            location.write_bytes(data)
            location.chmod(int(mode, 8) & 0o777)
            fingerprint.update(entry + b'\0')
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
        cmd = command(work, node, 'AppImage' if options.mode == 'broad' else kind, options.mode)
        print(f'tree {revision} {sys.platform} {options.mode}', flush=True)
        print('CHECK content ' + fingerprint.hexdigest(), flush=True)
        result = subprocess.run([*cmd, options.mode, str(port), revision], cwd=repo, capture_output=True, timeout=5400)
        # Only the trusted controller inherits this anonymous file. Neither a path supplied by a test nor a public stream is safe.
        if options.root_failures_fd is not None and options.root_failures_fd > 2 and options.mode == 'full' and result.returncode:
            with os.fdopen(options.root_failures_fd, 'wb') as failures:
                for line in result.stderr.splitlines():
                    if line.startswith(b'ROOT '):
                        failures.write(line[5:] + b'\n')
        for line in result.stdout.splitlines():
            if line.startswith(b'CHECK '):
                print(checked(line.decode('ascii')))
        if result.returncode or b'CHECK complete' not in result.stdout.splitlines():
            raise RuntimeError('Missing completion evidence or failed check')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('BLOCKED or FAILED:', type(error).__name__)
        sys.exit(1)
