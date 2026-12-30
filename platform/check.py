"""Run from a trusted checkout. Only the staged tree is writable inside the test."""
import argparse
import contextlib
import hashlib
import os
import platform
import re
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))


from output import checked, parse_root_shard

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


class RoundTerminated(BaseException):
    pass


@contextlib.contextmanager
def round_resources(native_linux):
    active = stopping = False

    def terminate(_signum, _frame):
        nonlocal stopping
        # A second SIGTERM must not interrupt a subprocess wait or the cleanup it is unwinding into.
        if not stopping:
            stopping = True
            if active:
                raise RoundTerminated

    def workspace_ready():
        nonlocal active
        active = True
        if stopping:
            raise RoundTerminated

    previous = signal.signal(signal.SIGTERM, terminate) if native_linux else None
    try:
        with contextlib.ExitStack() as stack:
            try:
                yield stack, workspace_ready
            finally:
                active = False
    finally:
        if native_linux:
            signal.signal(signal.SIGTERM, previous)
        if stopping:
            raise RoundTerminated


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('cache', type=Path)
    parser.add_argument('mode', choices=['smoke', 'full', 'broad', 'unpacked', 'installed', 'portable', 'guards', 'cli', 'root'])
    parser.add_argument('tests', nargs='*', metavar='TEST',
                        help='root test files committed at HEAD for root to run, such as test/apply.test.ts')
    parser.add_argument('--manifest', type=Path)
    parser.add_argument('--upgrade-from', type=Path,
                        help='previous Windows NSIS installer for a broad guest round to upgrade from')
    parser.add_argument('--upgrade-from-sha256',
                        help='expected lowercase SHA-256 digest of --upgrade-from')
    parser.add_argument('--root-failures-fd', type=int)
    parser.add_argument('--root-shard', metavar='I/N',
                        help='run only root test shard I/N in isolated Linux full mode; shard 1/N also runs desktop stages')
    guests = parser.add_mutually_exclusive_group()
    guests.add_argument('--windows-guest', type=Path, metavar='LAUNCHER',
                        help='run in the disposable Windows VM this launcher manages, instead of on this computer')
    guests.add_argument('--unisolated-mac-host', action='store_true',
                        help='explicitly run unisolated scratch-folder checks directly on this macOS arm64 host')
    parser.add_argument('--node', type=Path, metavar='NODE',
                        help='official Node 24 executable for --unisolated-mac-host')
    parser.add_argument('--attempts-fd', type=int,
                        help="write a Windows round's unexpected network attempts, one JSON line each, to this inherited file")
    options = parser.parse_args()
    if options.node and not options.unisolated_mac_host:
        parser.error('--node is only for --unisolated-mac-host')
    if options.unisolated_mac_host:
        if sys.platform != 'darwin' or platform.machine() != 'arm64':
            parser.error('The unisolated macOS host runner runs only on a macOS arm64 computer')
        if options.attempts_fd is not None:
            parser.error('An unisolated macOS host round traces no network attempts')
    else:
        if sys.platform != 'linux':
            parser.error('Blocked: no supported private desktop and loopback adapter on this platform')
        if platform.machine() != 'x86_64':
            parser.error('Expected Linux x64')
    if (options.mode == 'installed') != bool(options.manifest):
        parser.error('installed requires a candidate manifest')
    if options.windows_guest and options.mode in ('unpacked', 'root'):
        parser.error(options.mode + ' is not supported by the Windows guest')
    if options.mode == 'portable' and not options.windows_guest:
        parser.error('portable requires a Windows guest')
    if options.unisolated_mac_host and options.mode not in ('guards', 'cli', 'smoke', 'full', 'installed', 'broad'):
        parser.error('This target runs guards, cli, smoke, full, installed and broad')
    if bool(options.upgrade_from) != bool(options.upgrade_from_sha256):
        parser.error('--upgrade-from and --upgrade-from-sha256 must be given together')
    if options.upgrade_from and not (options.windows_guest and options.mode == 'broad'):
        parser.error('--upgrade-from is only for Windows guest broad rounds; installed takes upgradeFrom in its manifest')
    if (options.mode == 'root') != bool(options.tests):
        parser.error('root needs the test files to run, and no other mode takes any')
    if options.root_shard is not None:
        if options.mode != 'full' or options.windows_guest or options.unisolated_mac_host:
            parser.error('--root-shard is only for isolated Linux full rounds')
        try:
            parse_root_shard(options.root_shard)
        except ValueError as error:
            parser.error(str(error))
    if not (options.cache / 'ready').is_file():
        parser.error('stage a clean cache first')
    revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
    if options.tests:
        committed = subprocess.check_output(['git', 'ls-tree', '-z', '--name-only', revision, 'test/'], text=True).split('\0')
        for name in options.tests:
            if name not in committed or not name.endswith('.test.ts'):
                parser.error(f'{name} is not a root test file committed at HEAD')
    with round_resources(not options.windows_guest and not options.unisolated_mac_host) as (stack, workspace_ready):
        guest = None
        arch = 'x64'
        if options.windows_guest or options.unisolated_mac_host:
            # Only a guest or Mac host round imports its adapter, so a Linux round never depends on one.
            if options.windows_guest:
                from windows import Guest
                guest = stack.enter_context(Guest(options.windows_guest))
            else:
                from mac import Host
                guest = stack.enter_context(Host(options.node))
            image, arch = guest.os, guest.arch
        else:
            node = Path(shutil.which('node')).resolve()
            release = platform.freedesktop_os_release()
            image = release['ID'] + '-' + release.get('VERSION_ID', 'rolling')
        if not re.fullmatch('[a-zA-Z0-9_.-]+', image):
            raise ValueError('Unexpected OS identifier')
        print('CHECK OS ' + image + ' ' + arch)
        work = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix='packdeck-'))).resolve()
        # A signal cannot unwind the round until the directory has an owner to clean it up.
        workspace_ready()
        if guest and hasattr(guest, 'cleanup'):
            # Register after TemporaryDirectory so LIFO runs host cleanup while work still exists.
            stack.callback(guest.cleanup, work)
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
        target = guest.platform if guest else sys.platform
        kind = None
        if options.manifest:
            from candidate import stage
            kind = stage(options.manifest, work, revision, target)
        if options.upgrade_from:
            from candidate import stage_upgrade
            stage_upgrade(options.upgrade_from, options.upgrade_from_sha256, work)
        if options.unisolated_mac_host:
            port = 0
        else:
            outside = stack.enter_context(listen(guest.listening if guest else lambda port: False))
            port = outside.getsockname()[1]
            with socket.create_connection(('127.0.0.1', port), 2):
                outside.accept()[0].close()
        if not guest:
            from linux import command
            cmd = command(work, node, 'AppImage' if options.mode == 'broad' else kind, options.mode,
                          root_shard=options.root_shard)
        print(f'tree {revision} {target} {options.mode}', flush=True)
        print('CHECK content ' + fingerprint.hexdigest(), flush=True)
        lost = None
        if guest:
            try:
                result = guest.run(work, options.mode, port, revision)
            except Exception as error:
                # An adapter that lost sight of the check hands over what the check had written by then.
                if not hasattr(error, 'written'):
                    raise
                result, lost = error.written, error
        else:
            result = subprocess.run([*cmd, options.mode, str(port), revision, str(ROUND_SECONDS), *options.tests], cwd=repo,
                                    capture_output=True, timeout=ROUND_SECONDS)
        # Only the trusted controller inherits this anonymous file. Neither a path supplied by a test nor a public stream is safe.
        if options.root_failures_fd is not None and options.root_failures_fd > 2 and (lost or result.returncode):
            with os.fdopen(options.root_failures_fd, 'wb') as failures:
                for line in result.stderr.splitlines():
                    if line.startswith(b'ROOT '):
                        failures.write(line[5:] + b'\n')
        # A hosted controller passes that file, and its computer is not the owner's, so only a local round keeps the output.
        kept = [line[4:] + b'\n' for line in result.stderr.splitlines() if line.startswith(b'OUT ')]
        if kept and options.root_failures_fd is None:
            fd, path = tempfile.mkstemp(prefix='packdeck-failed-')
            with os.fdopen(fd, 'wb') as output:
                output.writelines(kept)
            print('Private output of the failed stage:', path, file=sys.stderr)
        for line in result.stdout.splitlines():
            # In a guest, drained workers and completion are this controller's to report, once its own trace agrees.
            if line.startswith(b'CHECK ') and not (guest and line.rstrip() in (b'CHECK workers-drained', b'CHECK complete')):
                print(checked(line.decode('ascii').rstrip('\r')))
        # Whatever it had written, a check nobody saw end has not passed.
        if lost:
            raise lost
        if result.returncode or b'CHECK complete' not in [line.rstrip() for line in result.stdout.splitlines()]:
            raise RuntimeError('Missing completion evidence or failed check')
        if (options.root_shard is not None
                and f'CHECK root-shard {options.root_shard}'.encode('ascii') not in [line.rstrip() for line in result.stdout.splitlines()]):
            raise RuntimeError('Missing root shard evidence')
        if guest:
            attempts = os.fdopen(options.attempts_fd, 'wb') if options.attempts_fd is not None and options.attempts_fd > 2 else None
            with attempts or contextlib.nullcontext():
                guest.contained(attempts)
            print('CHECK workers-drained')
            print('CHECK complete')


if __name__ == '__main__':
    try:
        main()
    except RoundTerminated:
        signal.signal(signal.SIGTERM, signal.SIG_DFL)
        signal.raise_signal(signal.SIGTERM)
    except Exception as error:
        print('BLOCKED or FAILED:', type(error).__name__)
        sys.exit(1)
