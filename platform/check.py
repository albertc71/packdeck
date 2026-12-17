"""Run from a trusted checkout. Only the staged tree is writable inside the test."""
import argparse
import contextlib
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
import unicodedata

sys.path.insert(0, str(Path(__file__).resolve().parent))


from output import checked

# A Linux round's length. The check hears it too, so it can stop and name a stage that runs out of time before this ends it.
ROUND_SECONDS = 5400


def listen(taken):
    # The child must find nothing on the controller's port. A Windows guest has its own listeners, so skip theirs.
    for _ in range(50):
        outside = socket.socket()
        outside.bind(('127.0.0.1', 0))
        if not taken(outside.getsockname()[1]):
            outside.listen()
            return outside
        outside.close()
    raise RuntimeError('No controller port free in the guest')


def stage_repo(revision, repo):
    """Unpack committed blobs at revision into repo, rejecting case or Unicode aliases."""
    fingerprint = hashlib.sha256()
    seen_files = {}
    seen_dirs = {}
    listing = subprocess.check_output(['git', 'ls-tree', '-rz', revision])
    for entry in listing.rstrip(b'\0').split(b'\0'):
        if not entry:
            continue
        header, raw_name = entry.split(b'\t', 1)
        mode, kind, oid = header.decode().split()
        name = Path(raw_name.decode())
        if mode not in ('100644', '100755') or kind != 'blob' or name.is_absolute() or '..' in name.parts or not name.parts:
            raise ValueError('Expected regular committed files')
        folded = tuple(unicodedata.normalize('NFD', part).casefold() for part in name.parts)
        for depth in range(1, len(folded)):
            prefix = folded[:depth]
            if prefix in seen_files:
                raise ValueError('Colliding file and folder path in repository tree')
            existing = seen_dirs.setdefault(prefix, name.parts[:depth])
            if existing != name.parts[:depth]:
                raise ValueError('Colliding normalized folder path in repository tree')
        if folded in seen_dirs:
            raise ValueError('Colliding file and folder path in repository tree')
        existing_file = seen_files.setdefault(folded, name.parts)
        if existing_file != name.parts:
            raise ValueError('Colliding normalized file path in repository tree')
        data = subprocess.check_output(['git', 'cat-file', 'blob', oid])
        location = repo / name
        location.parent.mkdir(parents=True, exist_ok=True)
        location.write_bytes(data)
        location.chmod(int(mode, 8) & 0o777)
        fingerprint.update(entry + b'\0')
    return fingerprint.hexdigest()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('cache', type=Path)
    parser.add_argument('mode', choices=['smoke', 'full', 'broad', 'unpacked', 'installed', 'guards', 'cli'])
    parser.add_argument('--manifest', type=Path)
    parser.add_argument('--root-failures-fd', type=int)
    parser.add_argument('--windows-guest', type=Path, metavar='LAUNCHER',
                        help='run in the disposable Windows VM this launcher manages, instead of on this computer')
    parser.add_argument('--disposable-macos-host', action='store_true',
                        help='confirm this macOS computer is disposable before configuring pf and an ephemeral trial user')
    parser.add_argument('--attempts-fd', type=int,
                        help="write a Windows or macOS round's unexpected network attempts, one JSON line each, to this inherited file")
    options = parser.parse_args()
    machine = platform.machine().lower()
    if sys.platform == 'linux':
        if machine != 'x86_64':
            parser.error('Expected Linux x64')
    elif sys.platform == 'darwin':
        if machine != 'arm64':
            parser.error('Expected macOS arm64')
    else:
        parser.error('Blocked: no supported private desktop and loopback adapter on this platform')
    if (options.mode == 'installed') != bool(options.manifest):
        parser.error('installed requires a candidate manifest')
    if options.windows_guest and (sys.platform != 'linux' or options.mode not in ('guards', 'cli', 'smoke', 'full')):
        parser.error('The Windows guest runs guards, cli, smoke and full from Linux x64')
    if not (options.cache / 'ready').is_file():
        parser.error('stage a clean cache first')
    revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
    with contextlib.ExitStack() as stack:
        guest = None
        sandbox = None
        if options.windows_guest:
            # Only this path imports the Windows adapter, so a Linux round never depends on it.
            from windows import Guest
            guest = stack.enter_context(Guest(options.windows_guest))
            image = guest.os
        elif sys.platform == 'darwin':
            from macos import Isolation
            sandbox = stack.enter_context(Isolation(disposable=options.disposable_macos_host))
            image = sandbox.os
        else:
            node = Path(shutil.which('node')).resolve()
            release = platform.freedesktop_os_release()
            image = release['ID'] + '-' + release.get('VERSION_ID', 'rolling')
        if not re.fullmatch('[a-zA-Z0-9_.-]+', image):
            raise ValueError('Unexpected OS identifier')
        print('CHECK OS ' + image + (' arm64' if sandbox else ' x64'))
        work = sandbox.work if sandbox else Path(stack.enter_context(tempfile.TemporaryDirectory(prefix='packdeck-'))).resolve()
        trial_root = sandbox.trial_dir if sandbox else work
        (trial_root / 'home').mkdir(mode=0o700, exist_ok=True)
        repo = trial_root / 'repo'
        content_digest = stage_repo(revision, repo)
        shutil.copytree(options.cache, trial_root / 'cache')
        kind = None
        candidate_digests = {}
        if options.manifest:
            from candidate import stage
            # Keep staged candidate and manifest outside the trial-writable folder on macOS.
            candidate_root = work if sandbox else trial_root
            kind = stage(options.manifest, candidate_root, revision)
            for item in sorted((candidate_root / 'candidate').rglob('*')):
                if item.is_file():
                    with item.open('rb') as stream:
                        candidate_digests[item.relative_to(candidate_root)] = hashlib.file_digest(stream, 'sha256').hexdigest()
        outside = stack.enter_context(listen(guest.listening if guest else lambda port: False))
        port = outside.getsockname()[1]
        with socket.create_connection(('127.0.0.1', port), 2):
            outside.accept()[0].close()
        port2 = None
        if sandbox:
            outside2 = stack.enter_context(listen(lambda _port: False))
            port2 = outside2.getsockname()[1]
            with socket.create_connection(('127.0.0.1', port2), 2):
                outside2.accept()[0].close()
        if not guest and not sandbox:
            from linux import command
            cmd = command(work, node, 'AppImage' if options.mode == 'broad' else kind, options.mode)
        print(f'tree {revision} {"win32" if guest else sys.platform} {options.mode}', flush=True)
        print('CHECK content ' + content_digest, flush=True)
        if guest:
            result = guest.run(work, options.mode, port, revision)
        elif sandbox:
            result = sandbox.run(work, options.mode, port, revision, extra_port=port2, candidate_digests=candidate_digests)
        else:
            result = subprocess.run([*cmd, options.mode, str(port), revision, str(ROUND_SECONDS)], cwd=repo, capture_output=True,
                                    timeout=ROUND_SECONDS)
        # Only the trusted controller inherits this anonymous file. Neither a path supplied by a test nor a public stream is safe.
        if options.root_failures_fd is not None and options.root_failures_fd > 2 and options.mode in ('full', 'broad') and result.returncode:
            with os.fdopen(options.root_failures_fd, 'wb') as failures:
                for line in result.stderr.splitlines():
                    if line.startswith(b'ROOT '):
                        failures.write(line[5:] + b'\n')
        controller = guest or sandbox
        for line in result.stdout.splitlines():
            # In a guest or macOS round, drained workers and completion are this controller's to report once its own trace agrees.
            if line.startswith(b'CHECK ') and not (controller and line.rstrip() in (b'CHECK workers-drained', b'CHECK complete')):
                print(checked(line.decode('ascii').rstrip('\r')))
        if result.returncode or b'CHECK complete' not in [line.rstrip() for line in result.stdout.splitlines()]:
            raise RuntimeError('Missing completion evidence or failed check')
        if controller:
            attempts = os.fdopen(options.attempts_fd, 'wb') if options.attempts_fd is not None and options.attempts_fd > 2 else None
            with attempts or contextlib.nullcontext():
                controller.contained(attempts)
            print('CHECK workers-drained')
            print('CHECK complete')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('BLOCKED or FAILED:', type(error).__name__)
        sys.exit(1)
