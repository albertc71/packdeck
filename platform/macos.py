"""Run one offline round on macOS inside an ephemeral unprivileged account with pf network isolation.

An ephemeral standard user (non-admin, dedicated group, private home) owns the trial folder. Packet Filter (pf)
removes lo0 skipping, blocks the trial user from the outside controller port on loopback, passes other loopback
traffic, blocks all non-loopback outbound traffic for the trial user with user/PID logging, and blocks external DNS
while capturing pflog0 and mDNSResponder logs. This controller judges the trace itself and tears down the user,
folder and firewall state on exit.
"""
import contextlib
from datetime import datetime, timedelta
import fcntl
import ipaddress
import json
import os
from pathlib import Path
import platform
import pwd
import re
import shutil
import subprocess
import sys
import tempfile
import time

CANARY_ADDRESS = ('192.0.2.1', 80)
CANARY_NAME = 'blocked.invalid'
ROUND_SECONDS = 5400
MAX_CAPTURED_OUTPUT = 16 * 1024 * 1024
LOCK_PATH = '/private/tmp/packdeck-macos.lock'
TRIAL_ID_START = 550
TRIAL_ID_END = 599
DNS_PORTS = {53, 853, 5353}
SYSTEM_MDNS_CLIENTS = {
    'apsd', 'airportd', 'bird', 'cloudd', 'configd', 'identityservicesd', 'mDNSResponder',
    'nsurlsessiond', 'rapportd', 'Runner.Listener', 'Runner.Worker', 'sharingd',
    'softwareupdated', 'symptomsd', 'trustd',
}


class Unsupported(RuntimeError):
    """The host cannot provide the unprivileged account, session or firewall isolation this adapter requires."""


class UnexpectedAttempt(RuntimeError):
    """The trace holds a network attempt the round did not expect."""


class MaskedLookup(UnexpectedAttempt):
    """A trial process resolved a hostname whose name was redacted in the unified log."""


class MissingCanary(UnexpectedAttempt):
    """The trace lacked an expected denied port, canary connect or attributed canary DNS lookup."""


class TraceError(RuntimeError):
    """Packet capture or unified logging did not record a complete trace."""


class WorkerRemained(RuntimeError):
    """A trial process was still running after the check ended."""


def _privileged(args, *, input=None, timeout=60, check=True):
    cmd = list(args) if os.getuid() == 0 else ['sudo', '-n', *args]
    return subprocess.run(cmd, input=input, capture_output=True, text=True, timeout=timeout, check=check)


def _mdns_uid():
    try:
        return pwd.getpwnam('_mdnsresponder').pw_uid
    except KeyError:
        return 65


def _pf_rules(base_conf, uid, outside_port, mdns_uid=65):
    """Build a complete pf ruleset preserving /etc/pf.conf order with user-scoped lo0 isolation."""
    kept = [line for line in base_conf.splitlines() if not re.match(r'^\s*set\s+skip\s+on\s+lo0\b', line)]
    trial_rules = [
        '# Packdeck macOS trial isolation',
        f'block return out log (user) quick on lo0 proto {{ tcp, udp }} from any to {{ 127.0.0.1, ::1 }} port {int(outside_port)} user {int(uid)}',
        f'pass out quick on lo0 proto {{ tcp, udp }} from any to any user {int(uid)} tag PACKDECK_TRIAL no state',
        f'pass in quick on lo0 proto {{ tcp, udp }} from any to any user {int(uid)} tagged PACKDECK_TRIAL no state',
        'block return in log (user) quick on lo0 proto { tcp, udp } from any to any tagged PACKDECK_TRIAL',
        f'block return out log (user) quick on lo0 from any to any user {int(uid)}',
        'pass quick on lo0 all',
        f'block return out log (user) quick on !lo0 from any to any user {int(uid)}',
        f'block return out log (user) quick on !lo0 proto {{ tcp, udp }} from any to any port {{ 53, 853, 5353 }} user {{ {int(uid)}, {int(mdns_uid)} }}',
    ]
    out = []
    inserted = False
    for line in kept:
        if not inserted and re.match(r'^\s*(?:anchor|load\s+anchor|block|pass)\b', line):
            out.extend(trial_rules)
            inserted = True
        out.append(line)
    if not inserted:
        out.extend(trial_rules)
    return '\n'.join(out) + '\n'


def _parse_dst(text):
    """Parse destination (ip_version, ip_str, port) from a tcpdump packet line."""
    match = re.search(r'>\s+([0-9a-fA-F:.]+)\.(\d+):', text)
    if not match:
        return None
    host, port = match[1], int(match[2])
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return None
    return (ip.version, str(ip), port)


def _loopback_target(target):
    if target is None:
        return False
    _, host, _ = target
    ip = ipaddress.ip_address(host)
    return ip.is_loopback or (ip.version == 6 and ip.ipv4_mapped is not None and ip.ipv4_mapped.is_loopback)


def parse_pflog(lines):
    """Decode tcpdump -n -e -tt output from pflog0 into structured events."""
    events = []
    for order, line in enumerate(lines):
        if not line.strip():
            continue
        act = re.search(r'\b(block|pass)\s+(in|out)\s+on\s+(\S+):', line)
        if not act:
            raise ValueError(f'Unparseable pflog line: {line!r}')
        uid_match = re.search(r'\[uid\s+(\d+)(?:,\s*pid\s+(\d+))?\]', line)
        target = _parse_dst(line)
        if ', UDP,' in line or ': UDP,' in line or 'proto UDP' in line or (target and target[2] in DNS_PORTS and 'Flags [' not in line):
            proto = 'UDP'
        elif 'Flags [' in line or 'proto TCP' in line:
            proto = 'TCP'
        else:
            proto = 'OTHER'
        qmatch = re.search(r'\b(?:A|AAAA|HTTPS|SRV|PTR|TXT|CNAME|ANY|MX|NS)\?\s+([^\s(]+)', line)
        events.append({
            'order': order,
            'kind': 'pf',
            'action': act[1],
            'direction': act[2],
            'iface': act[3],
            'uid': int(uid_match[1]) if uid_match else None,
            'pid': int(uid_match[2]) if uid_match and uid_match[2] else None,
            'proto': proto,
            'target': target,
            'qname': qmatch[1].rstrip('.').casefold() if qmatch else None,
        })
    return events


def parse_mdns(lines):
    """Extract mDNSResponder client queries from macOS unified log lines."""
    events = []
    for order, line in enumerate(lines):
        if 'mDNSResponder' not in line:
            continue
        pid_match = re.search(r'client pid:\s*(\d+)\s*\(([^)]+)\)', line)
        if not pid_match:
            continue
        host_match = re.search(r'\b(?:hostname|qname):\s*([^\s,]+)', line)
        hostname = host_match[1].rstrip('.').casefold() if host_match else None
        if hostname and (hostname.startswith('<') or hostname == 'private'):
            hostname = None
        events.append({
            'order': order,
            'kind': 'lookup',
            'pid': int(pid_match[1]),
            'proc': pid_match[2].strip(),
            'hostname': hostname,
        })
    return events


def judge(
    pf_events,
    mdns_events,
    trial_uid,
    outside_port,
    trial_pids=(),
    non_trial_pids=(),
    own_names=(),
    outside_port_2=None,
    mdns_uid=65,
):
    """Judge a macOS round's trace.

    A round passes only when:
    1. Every block event for the trial is one of:
       - outbound loopback to 127.0.0.1:<outside_port> or ::1:<outside_port>,
       - inbound/outbound loopback to outside_port_2 (independent host listener check),
       - TCP connect to the canary address 192.0.2.1:80 on !lo0 (counted once).
       UDP datagrams to any external destination (including 2001:4860:4860::8888:443) fail;
       only no-packet connect() probes emit nothing on pflog0.
    2. All expected denials, exactly one canary connect, an attributed trial mDNSResponder lookup
       for blocked.invalid, and a blocked mDNSResponder query packet for blocked.invalid occurred.
    3. No trial or unattributed non-system process looked up any masked or other external hostname.
    """
    names = {name.rstrip('.').casefold() for name in own_names} | {'localhost'}
    trial_pid_set = set(trial_pids)
    non_trial_pid_set = set(non_trial_pids)
    unexpected = []
    outside_denials = 0
    outside2_denials = 0
    canary_connects = 0
    pf_canary_dns = 0
    mdns_canary_dns = 0
    primary_targets = ((4, '127.0.0.1', outside_port), (6, '::1', outside_port))
    secondary_targets = (
        ((4, '127.0.0.1', outside_port_2), (6, '::1', outside_port_2))
        if outside_port_2 is not None else ()
    )

    for event in pf_events:
        if event['action'] != 'block':
            continue
        direction = event['direction']
        target = event['target']
        uid = event['uid']
        iface = event['iface']
        if direction == 'out':
            if uid == trial_uid:
                if iface == 'lo0' and target in primary_targets:
                    outside_denials += 1
                    continue
                if iface == 'lo0' and target in secondary_targets:
                    outside2_denials += 1
                    continue
                if iface != 'lo0' and target == (4, *CANARY_ADDRESS) and event['proto'] == 'TCP':
                    canary_connects += 1
                    continue
                unexpected.append(event)
            elif uid == mdns_uid and iface != 'lo0' and target and target[2] in DNS_PORTS and event['qname']:
                if event['qname'] == CANARY_NAME:
                    pf_canary_dns += 1
        elif direction == 'in' and iface == 'lo0':
            if target in primary_targets:
                continue
            if target in secondary_targets:
                outside2_denials += 1
                continue
            if uid is not None and uid != trial_uid:
                unexpected.append(event)

    for event in mdns_events:
        pid = event['pid']
        if pid in non_trial_pid_set:
            continue
        if pid not in trial_pid_set and event['proc'] in SYSTEM_MDNS_CLIENTS:
            continue
        host = event['hostname']
        if host == CANARY_NAME:
            mdns_canary_dns += 1
        elif host is not None and host in names:
            continue
        else:
            unexpected.append(event)

    canary = (
        outside_denials >= 1
        and (outside2_denials >= 1 if outside_port_2 is not None else True)
        and canary_connects == 1
        and mdns_canary_dns >= 1
        and pf_canary_dns >= 1
    )
    return unexpected, canary


class Isolation:
    """One offline macOS round: ephemeral unprivileged account, pf isolation, pflog0/mDNS trace, full cleanup."""

    def __init__(self, disposable=False):
        if sys.platform != 'darwin' or platform.machine() != 'arm64':
            raise Unsupported('Expected macOS arm64')
        if not disposable and os.environ.get('GITHUB_ACTIONS') != 'true':
            raise Unsupported('macOS pf and account changes require --disposable-macos-host or GitHub Actions')
        self.uid = None
        self.gid = None
        self.user = None
        self.work = None
        self.trial_dir = None
        self._lock_file = None
        self._identity_created = False
        self._pf_was_enabled = False
        self._pf_conf_backup = None
        self._pflog_created = False
        self._tcpdump = None
        self._tcpdump_err = None
        self._start_time = None
        self._outside_port = None
        self._outside_port_2 = None
        self._mdns_uid = _mdns_uid()
        self._trial_pids = set()
        self._non_trial_pids = set()

    def __enter__(self):
        self._stack = contextlib.ExitStack()
        try:
            if os.getuid() != 0:
                probe = subprocess.run(['sudo', '-n', 'true'], capture_output=True)
                if probe.returncode != 0:
                    raise Unsupported('Need passwordless sudo or root for macOS isolation')
            version = platform.mac_ver()[0]
            if not re.fullmatch(r'\d+(?:\.\d+)+', version):
                raise Unsupported('Unexpected macOS version')
            self.os = 'macos-' + version
            self._lock_file = open(LOCK_PATH, 'a+', encoding='utf8')
            fcntl.flock(self._lock_file.fileno(), fcntl.LOCK_EX)
            self._stack.callback(self._cleanup)
            self.work = Path(tempfile.mkdtemp(prefix='packdeck-', dir='/private/tmp')).resolve()
            self.trial_dir = self.work / 'trial'
            self.trial_dir.mkdir(mode=0o755)
            (self.trial_dir / 'home').mkdir(mode=0o700)
            (self.trial_dir / 'tmp').mkdir(mode=0o700)
            (self.trial_dir / 'repo').mkdir(mode=0o755)
            (self.work / 'control').mkdir(mode=0o700)
            self._create_identity()
            self._stage_node()
            self._pf_conf_backup = Path('/etc/pf.conf').read_text()
            info = _privileged(['pfctl', '-s', 'info']).stdout
            self._pf_was_enabled = 'Status: Enabled' in info
            self._pflog_existed = _privileged(['ifconfig', 'pflog0'], check=False).returncode == 0
        except BaseException:
            self._stack.close()
            raise
        return self

    def __exit__(self, *exc):
        self._stack.close()

    def _create_identity(self):
        users_out = _privileged(['dscl', '.', '-list', '/Users', 'UniqueID']).stdout
        groups_out = _privileged(['dscl', '.', '-list', '/Groups', 'PrimaryGroupID']).stdout
        taken = {int(m[1]) for m in re.finditer(r'\s(\d+)$', users_out + '\n' + groups_out, re.MULTILINE)}
        chosen = next((i for i in range(TRIAL_ID_START, TRIAL_ID_END + 1) if i not in taken and i != os.getuid()), None)
        if chosen is None:
            raise Unsupported('No free UID/GID for ephemeral macOS trial user')
        self.uid = chosen
        self.gid = chosen
        self.user = f'pd_trial_{os.getpid()}_{chosen}'
        _privileged(['dscl', '.', '-create', f'/Groups/{self.user}'])
        self._identity_created = True
        _privileged(['dscl', '.', '-create', f'/Groups/{self.user}', 'PrimaryGroupID', str(self.gid)])
        _privileged(['dscl', '.', '-create', f'/Users/{self.user}'])
        _privileged(['dscl', '.', '-create', f'/Users/{self.user}', 'UserShell', '/bin/sh'])
        _privileged(['dscl', '.', '-create', f'/Users/{self.user}', 'RealName', 'Packdeck Trial'])
        _privileged(['dscl', '.', '-create', f'/Users/{self.user}', 'UniqueID', str(self.uid)])
        _privileged(['dscl', '.', '-create', f'/Users/{self.user}', 'PrimaryGroupID', str(self.gid)])
        _privileged(['dscl', '.', '-create', f'/Users/{self.user}', 'NFSHomeDirectory', str(self.trial_dir / 'home')])
        admin = _privileged(['dseditgroup', '-o', 'checkmember', '-m', self.user, 'admin'], check=False)
        if admin.returncode == 0:
            raise Unsupported('Ephemeral trial user must not be an administrator')

    def _stage_node(self):
        node_bin = Path(shutil.which('node')).resolve()
        node_root = node_bin.parent.parent
        npm_dir = node_root / 'lib/node_modules/npm'
        staged = self.work / 'node'
        (staged / 'bin').mkdir(parents=True)
        (staged / 'lib/node_modules').mkdir(parents=True)
        shutil.copy2(node_bin, staged / 'bin/node')
        shutil.copytree(npm_dir, staged / 'lib/node_modules/npm', symlinks=True)
        (staged / 'bin/npm').symlink_to('../lib/node_modules/npm/bin/npm-cli.js')
        _privileged(['chown', '-R', '0:0', str(staged)])
        _privileged(['chmod', '-R', 'a+rX,go-w', str(staged)])

    def prepare_tree(self, work):
        """Hand trial subtree to the trial user while keeping control controller-owned and node root-owned."""
        _privileged(['chown', f'{os.getuid()}:{os.getgid()}', str(work), str(work / 'control')])
        _privileged(['chmod', '0755', str(work)])
        _privileged(['chmod', '0700', str(work / 'control')])
        _privileged(['chown', '-R', f'{self.uid}:{self.gid}', str(work / 'trial')])
        _privileged(['chmod', '-R', '-N', str(work / 'trial')], check=False)
        _privileged(['chmod', '0755', str(work / 'trial')])
        _privileged(['chmod', '0700', str(work / 'trial/home'), str(work / 'trial/tmp')])

    def _list_processes(self, *, check=True):
        ps = subprocess.run(['ps', '-axo', 'pid=,uid='], capture_output=True, text=True, check=check)
        rows = []
        for line in ps.stdout.splitlines():
            parts = line.split()
            if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                rows.append((int(parts[0]), int(parts[1])))
        return rows

    def _sample_processes(self):
        for pid, uid in self._list_processes(check=True):
            if uid == self.uid:
                self._trial_pids.add(pid)
            else:
                self._non_trial_pids.add(pid)

    def _stop_tcpdump(self):
        rc = None
        err_text = ''
        if self._tcpdump is not None:
            proc = self._tcpdump
            self._tcpdump = None
            if proc.poll() is None:
                _privileged(['kill', '-TERM', str(proc.pid)], check=False)
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    _privileged(['kill', '-KILL', str(proc.pid)], check=False)
                    proc.wait(timeout=5)
            rc = proc.returncode
        if self._tcpdump_err is not None:
            self._tcpdump_err.close()
            self._tcpdump_err = None
        err_path = self.work / 'control/tcpdump.err' if self.work else None
        if err_path and err_path.exists():
            err_text = err_path.read_text(errors='replace')
        return rc, err_text

    def _restore_pf(self, *, strict=False):
        if self._pf_conf_backup is not None:
            try:
                _privileged(['pfctl', '-f', '/etc/pf.conf'], check=strict)
                if not self._pf_was_enabled:
                    _privileged(['pfctl', '-d'], check=strict)
                if self._pflog_created:
                    _privileged(['ifconfig', 'pflog0', 'destroy'], check=strict)
                    self._pflog_created = False
            finally:
                self._pf_conf_backup = None

    def _kill_trial_processes(self, *, check=True):
        if self.uid is None:
            return
        for pid, uid in self._list_processes(check=check):
            if uid == self.uid:
                _privileged(['kill', '-KILL', str(pid)], check=False)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            if not any(uid == self.uid for _, uid in self._list_processes(check=check)):
                return
            time.sleep(0.05)

    def _cleanup(self):
        try:
            self._stop_tcpdump()
        finally:
            try:
                self._kill_trial_processes(check=False)
            finally:
                try:
                    self._restore_pf(strict=False)
                finally:
                    try:
                        if self._identity_created and self.user:
                            _privileged(['dscl', '.', '-delete', f'/Users/{self.user}'], check=False)
                            _privileged(['dscl', '.', '-delete', f'/Groups/{self.user}'], check=False)
                        if self.work and self.work.exists():
                            _privileged(['rm', '-rf', str(self.work)], check=False)
                    finally:
                        if self._lock_file is not None:
                            fcntl.flock(self._lock_file.fileno(), fcntl.LOCK_UN)
                            self._lock_file.close()
                            self._lock_file = None

    def run(self, work, mode, port, revision, *, extra_port=None):
        self._outside_port = int(port)
        self._outside_port_2 = int(extra_port) if extra_port is not None else None
        self.prepare_tree(work)
        control = work / 'control'
        pf_file = control / 'pf.conf'
        pf_file.write_text(_pf_rules(self._pf_conf_backup, self.uid, port, mdns_uid=self._mdns_uid))
        pf_file.chmod(0o600)
        _privileged(['pfctl', '-n', '-f', str(pf_file)])
        if not self._pflog_existed:
            _privileged(['ifconfig', 'pflog0', 'create'])
            self._pflog_created = True
        _privileged(['ifconfig', 'pflog0', 'up'])
        pcap = control / 'pflog.pcap'
        self._tcpdump_err = (control / 'tcpdump.err').open('w+b')
        os.chmod(control / 'tcpdump.err', 0o600)
        self._tcpdump = subprocess.Popen(
            ['sudo', '-n', 'tcpdump', '-i', 'pflog0', '-s', '512', '-n', '-e', '-U', '-w', str(pcap)]
            if os.getuid() != 0 else ['tcpdump', '-i', 'pflog0', '-s', '512', '-n', '-e', '-U', '-w', str(pcap)],
            stdout=subprocess.DEVNULL, stderr=self._tcpdump_err,
        )
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if self._tcpdump.poll() is not None:
                raise Unsupported('tcpdump on pflog0 exited early')
            if pcap.exists() and pcap.stat().st_size >= 24:
                break
            time.sleep(0.05)
        else:
            if not pcap.exists() or pcap.stat().st_size < 24:
                raise TraceError('tcpdump on pflog0 did not initialize pcap capture')
        _privileged(['dscacheutil', '-flushcache'], check=False)
        _privileged(['killall', '-HUP', 'mDNSResponder'], check=False)
        self._start_time = (datetime.now() - timedelta(seconds=1)).strftime('%Y-%m-%d %H:%M:%S')
        _privileged(['pfctl', '-f', str(pf_file)])
        if not self._pf_was_enabled:
            _privileged(['pfctl', '-e'])
        if 'Status: Enabled' not in _privileged(['pfctl', '-s', 'info']).stdout:
            raise Unsupported('pf firewall did not enter enabled state')

        trial = work / 'trial'
        env_vars = {
            'HOME': str(trial / 'home'),
            'PATH': f"{work / 'node/bin'}:/usr/bin:/bin:/usr/sbin:/sbin",
            'LANG': 'C.UTF-8',
            'LC_ALL': 'C.UTF-8',
            'SHELL': '/bin/sh',
            'TMPDIR': str(trial / 'tmp'),
            'USER': self.user,
            'LOGNAME': self.user,
            'XDG_CACHE_HOME': str(trial / 'cache'),
        }
        if self._outside_port_2 is not None:
            env_vars['PACKDECK_OUTSIDE_PORT_2'] = str(self._outside_port_2)
        concurrency = os.environ.get('PACKDECK_TEST_CONCURRENCY', '')
        if re.fullmatch(r'[1-9][0-9]*', concurrency):
            env_vars['PACKDECK_TEST_CONCURRENCY'] = concurrency
        env_args = [f'{k}={v}' for k, v in env_vars.items()]
        trial_cmd = [
            str(work / 'node/bin/node'), 'desktop/platform/check.mjs', mode, str(int(port)), revision,
        ]
        use_asuser = _privileged(['launchctl', 'asuser', str(self.uid), '/usr/bin/true'], check=False).returncode == 0
        if use_asuser:
            cmd = ['sudo', '-n', 'launchctl', 'asuser', str(self.uid), 'sudo', '-n', '-u', self.user, 'env', '-i', *env_args, *trial_cmd]
        else:
            cmd = ['sudo', '-n', '-u', self.user, 'env', '-i', *env_args, *trial_cmd]
        out_path = control / 'stdout.log'
        err_path = control / 'stderr.log'
        self._sample_processes()
        with out_path.open('w+b') as out_f, err_path.open('w+b') as err_f:
            os.chmod(out_path, 0o600)
            os.chmod(err_path, 0o600)
            proc = subprocess.Popen(cmd, cwd=trial / 'repo', stdout=out_f, stderr=err_f)
            deadline = time.monotonic() + ROUND_SECONDS
            while proc.poll() is None:
                self._sample_processes()
                if time.monotonic() > deadline:
                    _privileged(['kill', '-KILL', str(proc.pid)], check=False)
                    proc.wait(timeout=10)
                    raise TimeoutError('A macOS check round did not finish in time')
                time.sleep(0.05)
        with out_path.open('rb') as out_f:
            stdout = out_f.read(MAX_CAPTURED_OUTPUT + 1)
        with err_path.open('rb') as err_f:
            stderr = err_f.read(MAX_CAPTURED_OUTPUT + 1)
        if len(stdout) > MAX_CAPTURED_OUTPUT or len(stderr) > MAX_CAPTURED_OUTPUT:
            raise TraceError('Trial output exceeded capture limit')
        return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)

    def contained(self, attempts=None):
        """Wait for trial workers to drain, stop trace capture, restore pf, and judge pflog0 + mDNSResponder logs."""
        drain_deadline = time.monotonic() + 10
        remaining = set()
        while True:
            remaining = {pid for pid, uid in self._list_processes(check=True) if uid == self.uid}
            if not remaining or time.monotonic() >= drain_deadline:
                break
            time.sleep(0.1)
        if remaining:
            self._kill_trial_processes(check=True)

        end_time = (datetime.now() + timedelta(seconds=1)).strftime('%Y-%m-%d %H:%M:%S')
        td_rc, td_err = self._stop_tcpdump()
        self._restore_pf(strict=True)
        if td_rc not in (0, -15):
            raise TraceError(f'tcpdump exited with status {td_rc}')
        dropped = re.search(r'(\d+)\s+packets dropped by kernel', td_err)
        if dropped and int(dropped[1]) > 0:
            raise TraceError(f'pflog0 dropped {dropped[1]} packets')
        pcap = self.work / 'control/pflog.pcap'
        if not pcap.is_file():
            raise TraceError('Missing pflog0 capture file')
        pf_out = _privileged(['tcpdump', '-n', '-e', '-tt', '-r', str(pcap)]).stdout
        mdns_out = _privileged([
            'log', 'show', '--predicate', 'subsystem == "com.apple.mDNSResponder"',
            '--info', '--start', self._start_time, '--end', end_time,
        ]).stdout
        pf_events = parse_pflog(pf_out.splitlines())
        mdns_events = parse_mdns(mdns_out.splitlines())
        unexpected, canary = judge(
            pf_events,
            mdns_events,
            self.uid,
            self._outside_port,
            self._trial_pids,
            self._non_trial_pids,
            outside_port_2=self._outside_port_2,
            mdns_uid=self._mdns_uid,
        )
        if attempts is not None:
            for event in unexpected:
                attempts.write(json.dumps(event).encode() + b'\n')
        if unexpected:
            if all(event.get('kind') == 'lookup' and event.get('hostname') is None for event in unexpected):
                raise MaskedLookup(f'{len(unexpected)} masked trial DNS lookups')
            raise UnexpectedAttempt(f'{len(unexpected)} unexpected network attempts')
        if not canary:
            raise MissingCanary('Missing outside denial, canary connect or attributed canary DNS lookup')
        if remaining:
            raise WorkerRemained('A trial process outlived the check')
