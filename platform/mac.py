"""Run one unisolated offline round directly on a macOS arm64 host.

Apple's virtualization framework enforces a 4 GB minimum for a macOS 26 guest, which cannot run safely on an 8 GB Mac.
When the caller explicitly opts in with --unisolated-mac-host, this adapter runs committed HEAD code in a fresh scratch
folder with an official Node 24 binary, a scrubbed environment (excluding Homebrew and user-home agent binaries), decoy
files and mock Chromium keychain flags, stops any lingering trial processes on failure, timeout or interrupt, fails a
passing round if any process outlived it, and removes the scratch folder.

This is NOT isolation: the check runs under the signed-in macOS account with access to the host network, loopback and
live Aqua desktop. It records CHECK unisolated-host instead of CHECK contained.
"""
import contextlib
import getpass
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time

SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
AGENT_BINS = ('agy', 'claude', 'codex', 'grok')
# Match the 15 GiB free-space floor so a round's cache copy, build and DMG cannot fill the host disk.
FREE_BYTES = 15 << 30
ROUND_SECONDS = 5400
DRAIN_SECONDS = 10


class Unsupported(RuntimeError):
    """This computer or Node binary does not meet the direct macOS host prerequisites."""


class LowDisk(RuntimeError):
    """This computer has too little free disk for a round."""


class WorkerRemained(RuntimeError):
    """A process started from the trial folder outlived the check."""


def verify_node(node_path):
    """Verify node_path is an official Node 24 executable beside npm in a directory with no real agent CLIs."""
    if not node_path:
        raise Unsupported('Official Node 24 is required; pass --node or put it on PATH')
    candidate = Path(node_path)
    if not candidate.is_file() or not os.access(candidate, os.X_OK):
        raise Unsupported('Node executable not found')
    node_dir = candidate.parent.resolve()
    node_exe = node_dir / candidate.name
    npm_exe = node_dir / 'npm'
    if not npm_exe.is_file() or not os.access(npm_exe, os.X_OK):
        raise Unsupported('Expected npm beside the Node 24 binary')
    # Reject shared directories like /opt/homebrew/bin or ~/.local/bin that also hold real agent CLIs.
    if any((node_dir / name).exists() for name in AGENT_BINS):
        raise Unsupported('Node bin directory must not hold real agent binaries (agy, claude, codex, grok)')
    result = subprocess.run([str(node_exe), '-v'], capture_output=True, text=True, timeout=30)
    version = result.stdout.strip()
    if result.returncode or not re.fullmatch(r'v24\.\d+\.\d+', version):
        raise Unsupported(f'Expected official Node 24, got {version or "error"}')
    return node_dir, node_exe, version


def macos_version():
    result = subprocess.run(['/usr/bin/sw_vers', '-productVersion'], capture_output=True, text=True, timeout=30, check=True)
    version = result.stdout.strip()
    if not re.fullmatch(r'\d{2}(\.\d{1,3}){1,2}', version):
        raise Unsupported(f'Unexpected macOS version: {version}')
    return version


def build_env(work, node_dir, user, concurrency=''):
    """Return a minimal environment pointing HOME, TMPDIR and PATH strictly at the scratch round and Node 24."""
    env = {
        'HOME': str(work / 'home'),
        'TMPDIR': str(work / 'tmp'),
        'PATH': f'{node_dir}:{SYSTEM_PATH}',
        'USER': user,
        'LOGNAME': user,
        'LANG': 'en_US.UTF-8',
        'PACKDECK_UNISOLATED_MAC_HOST': '1',
    }
    if re.fullmatch(r'[1-9][0-9]*', concurrency):
        env['PACKDECK_TEST_CONCURRENCY'] = concurrency
    return env


def remaining_pids(work, ps_output, lsof_output, self_pid):
    """Return PIDs still tied to work by command line, working directory or loaded file."""
    prefix = str(Path(work).resolve()) + '/'
    found = set()
    for line in ps_output.splitlines():
        if prefix in line:
            parts = line.strip().split(None, 1)
            if parts and parts[0].isdigit():
                found.add(int(parts[0]))
    pid = None
    for line in lsof_output.splitlines():
        if line.startswith('p') and line[1:].isdigit():
            pid = int(line[1:])
        elif pid is not None and line.startswith('n' + prefix):
            found.add(pid)
    found.discard(self_pid)
    return found


def left_processes(work):
    ps = subprocess.run(['/bin/ps', '-axww', '-o', 'pid=,command='], capture_output=True, text=True, timeout=30, check=True)
    lsof = subprocess.run(['/usr/sbin/lsof', '-nP', '-u', str(os.getuid()), '-a', '-d', 'cwd,txt', '-F', 'pn'],
                          capture_output=True, text=True, timeout=30)
    # lsof exits 1 when no files match, which means zero lingering descriptors.
    lsof_out = lsof.stdout if lsof.returncode in (0, 1) else ''
    return remaining_pids(work, ps.stdout, lsof_out, os.getpid())


def reap_processes(work, timeout=None):
    """SIGKILL every process still tied to work until none remain or the deadline passes."""
    deadline = time.monotonic() + (DRAIN_SECONDS if timeout is None else timeout)
    while True:
        left = left_processes(work)
        if not left:
            return
        for pid in left:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.kill(pid, signal.SIGKILL)
        if time.monotonic() >= deadline:
            # Re-check once after the last SIGKILL pass so a fast exit is not misreported as surviving.
            still = left_processes(work)
            if not still:
                return
            raise WorkerRemained(f'Trial process survived cleanup: {sorted(still)}')
        time.sleep(0.2)


def protect_candidate(work):
    candidate = work / 'candidate'
    if not candidate.is_dir():
        return
    for root, dirs, files in os.walk(candidate, topdown=False):
        for name in files:
            os.chmod(Path(root) / name, 0o400)
        for name in dirs:
            os.chmod(Path(root) / name, 0o500)
    os.chmod(candidate, 0o500)


def unprotect_candidate(work):
    candidate = work / 'candidate'
    if not candidate.is_dir():
        return
    os.chmod(candidate, 0o700)
    for root, dirs, files in os.walk(candidate):
        for name in dirs:
            with contextlib.suppress(OSError):
                os.chmod(Path(root) / name, 0o700)
        for name in files:
            with contextlib.suppress(OSError):
                os.chmod(Path(root) / name, 0o600)


def detach_mount(work):
    mount = work / 'mount'
    if mount.exists() and os.path.ismount(mount):
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            subprocess.run(['/usr/bin/hdiutil', 'detach', '-force', str(mount)],
                           stdin=subprocess.DEVNULL, capture_output=True, timeout=60)


class Host:
    """One direct unisolated round on this macOS arm64 host."""

    platform = 'darwin'
    arch = 'arm64'

    def __init__(self, node=None):
        self._node_arg = node
        self._work = None

    def __enter__(self):
        if sys.platform != 'darwin' or platform.machine() != 'arm64':
            raise Unsupported('The unisolated macOS host runner runs only on macOS arm64')
        if os.geteuid() == 0:
            raise Unsupported('Do not run platform checks as root')
        node_choice = self._node_arg or shutil.which('node')
        self.node_dir, self.node_exe, self.node_version = verify_node(node_choice)
        if not Path('/usr/bin/git').is_file():
            raise Unsupported('Expected Git at /usr/bin/git')
        if shutil.disk_usage(tempfile.gettempdir()).free < FREE_BYTES:
            raise LowDisk('A round needs at least 15 GiB of free disk')
        self.os = 'macos-' + macos_version()
        return self

    def __exit__(self, *exc):
        return None

    def listening(self, port):
        return False

    def cleanup(self, work):
        """Stop lingering trial processes while work still exists, then detach mounts and restore candidate bits."""
        target = Path(work).resolve()
        try:
            reap_processes(target)
        finally:
            detach_mount(target)
            unprotect_candidate(target)

    def run(self, work, mode, port, revision):
        if not re.fullmatch(r'[a-z]+', mode) or not re.fullmatch(r'[0-9a-f]{40}', revision):
            raise ValueError('Unexpected round arguments')
        self._work = Path(work).resolve()
        (self._work / 'tmp').mkdir(mode=0o700, exist_ok=True)
        protect_candidate(self._work)
        env = build_env(self._work, self.node_dir, getpass.getuser(), os.environ.get('PACKDECK_TEST_CONCURRENCY', ''))
        failed = True
        try:
            result = subprocess.run(
                [str(self.node_exe), 'desktop/platform/check.mjs', mode, str(int(port)), revision, str(ROUND_SECONDS)],
                cwd=self._work / 'repo', env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=ROUND_SECONDS)
            failed = result.returncode != 0
            return result
        finally:
            try:
                if failed:
                    reap_processes(self._work)
            finally:
                detach_mount(self._work)
                unprotect_candidate(self._work)

    def contained(self, attempts=None):
        """Raise if any process started from the trial folder outlived a passing check, killing survivors first."""
        deadline = time.monotonic() + DRAIN_SECONDS
        while True:
            left = left_processes(self._work)
            if not left:
                return
            if time.monotonic() >= deadline:
                try:
                    reap_processes(self._work)
                finally:
                    raise WorkerRemained(f'Trial process outlived the check: {sorted(left)}')
            time.sleep(0.5)
