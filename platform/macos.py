"""Run one offline round on macOS inside an ephemeral unprivileged account with pf network isolation.

An ephemeral standard user (non-admin, dedicated group, private home) owns the trial folder. Packet Filter (pf)
removes lo0 skipping, blocks the trial user from the outside controller port on loopback, passes other loopback
traffic, blocks all non-loopback outbound traffic for the trial user with user/PID logging, and blocks external DNS
while capturing pflog0 and mDNSResponder logs. This controller judges the trace itself and tears down the user,
folder and firewall state on exit.
"""
import contextlib
from datetime import datetime, timedelta
import ipaddress
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time

CANARY_ADDRESS = ('192.0.2.1', 80)
CANARY_NAME = 'blocked.invalid'
# Chromium probes for a local IPv6 source address by connecting a UDP socket here without sending a packet.
PROBE_ADDRESS = ('2001:4860:4860::8888', 443)
ROUND_SECONDS = 5400
TRIAL_ID_START = 550
TRIAL_ID_END = 599
DNS_PORTS = {53, 853, 5353}
SYSTEM_MDNS_CLIENTS = {
    'apsd', 'airportd', 'bird', 'cloudd', 'configd', 'identityservicesd', 'mDNSResponder',
    'nsurlsessiond', 'rapportd', 'Runner.Listener', 'Runner.Worker', 'sharingd',
    'softwareupdated', 'symptomsd', 'trustd',
}


class Unsupported(RuntimeError):
    """The host cannot provide the unprivileged account or firewall isolation this adapter requires."""


class UnexpectedAttempt(RuntimeError):
    """The trace holds a network attempt the round did not expect, or lacks the canary or port denial."""


class WorkerRemained(RuntimeError):
    """A trial process was still running after the check ended."""


def _privileged(args, *, input=None, timeout=60, check=True):
    cmd = list(args) if os.getuid() == 0 else ['sudo', '-n', *args]
    return subprocess.run(cmd, input=input, capture_output=True, text=True, timeout=timeout, check=check)


def _pf_rules(base_conf, uid, outside_port):
    """Build a complete pf ruleset preserving /etc/pf.conf order without skipping lo0."""
    kept = [line for line in base_conf.splitlines() if not re.match(r'^\s*set\s+skip\s+on\s+lo0\b', line)]
    trial_rules = [
        '# Packdeck macOS trial isolation',
        f'block return out log (user) quick on lo0 proto tcp from any to 127.0.0.1 port {int(outside_port)} user {int(uid)}',
        f'block return out log (user) quick on lo0 proto tcp from any to ::1 port {int(outside_port)} user {int(uid)}',
        'pass quick on lo0 all',
        f'block return out log (user) quick on !lo0 from any to any user {int(uid)}',
        'block return out log (user) quick on !lo0 proto { tcp, udp } from any to any port { 53, 853, 5353 }',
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
            continue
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


def judge(pf_events, mdns_events, trial_uid, outside_port, trial_pids=(), non_trial_pids=(), own_names=()):
    """Judge a macOS round's trace.

    A round passes only when:
    1. Every block-out event owned by trial_uid is one of:
       - loopback to 127.0.0.1:<outside_port> or ::1:<outside_port> (controller denial),
       - TCP connect to the canary address 192.0.2.1:80 on !lo0 (counted),
       - UDP connect to Chromium's IPv6 probe address 2001:4860:4860::8888:443 on !lo0.
    2. At least one outside-port denial and exactly one canary connect occurred.
    3. At least one canary DNS lookup occurred (via pflog0 port-53 qname == blocked.invalid or a
       trial/non-system mDNSResponder query), and no trial process looked up any other external hostname.
    """
    names = {name.rstrip('.').casefold() for name in own_names} | {'localhost'}
    trial_pid_set = set(trial_pids)
    non_trial_pid_set = set(non_trial_pids)
    unexpected = []
    outside_denials = 0
    canary_connects = 0
    canary_dns = 0

    for event in pf_events:
        if event['action'] != 'block' or event['direction'] != 'out':
            continue
        target = event['target']
        uid = event['uid']
        iface = event['iface']
        if uid == trial_uid:
            if iface == 'lo0' and target in ((4, '127.0.0.1', outside_port), (6, '::1', outside_port)):
                outside_denials += 1
                continue
            if iface != 'lo0' and target == (4, *CANARY_ADDRESS) and event['proto'] == 'TCP':
                canary_connects += 1
                continue
            if iface != 'lo0' and target == (6, *PROBE_ADDRESS) and event['proto'] == 'UDP':
                continue
            if _loopback_target(target) and iface == 'lo0':
                continue
            unexpected.append(event)
        elif iface != 'lo0' and target and target[2] in DNS_PORTS and event['qname']:
            if event['qname'] == CANARY_NAME:
                canary_dns += 1

    for event in mdns_events:
        pid = event['pid']
        if pid in non_trial_pid_set:
            continue
        if pid not in trial_pid_set and event['proc'] in SYSTEM_MDNS_CLIENTS:
            continue
        host = event['hostname']
        if host == CANARY_NAME:
            canary_dns += 1
        elif host is not None and host not in names:
            unexpected.append(event)

    canary = outside_denials >= 1 and canary_connects == 1 and canary_dns >= 1
    return unexpected, canary


class Isolation:
    """One offline macOS round: ephemeral unprivileged account, pf isolation, pflog0/mDNS trace, full cleanup."""

    def __init__(self):
        if sys.platform != 'darwin' or platform.machine() != 'arm64':
            raise Unsupported('Expected macOS arm64')
        self.uid = None
        self.gid = None
        self.user = None
        self.work = None
        self._pf_was_enabled = False
        self._pf_conf_backup = None
        self._tcpdump = None
        self._start_time = None
        self._outside_port = None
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
            self.work = Path(tempfile.mkdtemp(prefix='packdeck-', dir='/private/tmp')).resolve()
            self._stack.callback(self._cleanup)
            (self.work / 'home').mkdir(mode=0o700)
            (self.work / 'tmp').mkdir(mode=0o700)
            (self.work / 'repo').mkdir(mode=0o755)
            (self.work / 'control').mkdir(mode=0o700)
            self._create_identity()
            self._stage_node()
            self._pf_conf_backup = Path('/etc/pf.conf').read_text()
            info = _privileged(['pfctl', '-s', 'info']).stdout
            self._pf_was_enabled = 'Status: Enabled' in info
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
        chosen = next((i for i in range(TRIAL_ID_START, TRIAL_ID_END + 1) if i not in taken), None)
        if chosen is None:
            raise Unsupported('No free UID/GID for ephemeral macOS trial user')
        self.uid = chosen
        self.gid = chosen
        self.user = f'pd_trial_{os.getpid()}_{chosen}'
        _privileged(['dscl', '.', '-create', f'/Groups/{self.user}'])
        _privileged(['dscl', '.', '-create', f'/Groups/{self.user}', 'PrimaryGroupID', str(self.gid)])
        _privileged(['dscl', '.', '-create', f'/Users/{self.user}'])
        _privileged(['dscl', '.', '-create', f'/Users/{self.user}', 'UserShell', '/bin/sh'])
        _privileged(['dscl', '.', '-create', f'/Users/{self.user}', 'RealName', 'Packdeck Trial'])
        _privileged(['dscl', '.', '-create', f'/Users/{self.user}', 'UniqueID', str(self.uid)])
        _privileged(['dscl', '.', '-create', f'/Users/{self.user}', 'PrimaryGroupID', str(self.gid)])
        _privileged(['dscl', '.', '-create', f'/Users/{self.user}', 'NFSHomeDirectory', str(self.work / 'home')])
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
        """Hand repo, home, cache and tmp to the trial user while keeping control and node root-owned."""
        _privileged(['chown', '0:0', str(work)])
        _privileged(['chmod', '0755', str(work)])
        for sub in ('home', 'repo', 'cache', 'tmp'):
            target = work / sub
            if target.exists():
                _privileged(['chown', '-R', f'{self.uid}:{self.gid}', str(target)])
                _privileged(['chmod', '-N', str(target)], check=False)
        _privileged(['chmod', '0700', str(work / 'home'), str(work / 'tmp')])
        _privileged(['chown', '0:0', str(work / 'control')])
        _privileged(['chmod', '0700', str(work / 'control')])

    def _sample_processes(self):
        ps = subprocess.run(['ps', '-axo', 'pid=,uid='], capture_output=True, text=True)
        for line in ps.stdout.splitlines():
            parts = line.split()
            if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                pid, uid = int(parts[0]), int(parts[1])
                if uid == self.uid:
                    self._trial_pids.add(pid)
                else:
                    self._non_trial_pids.add(pid)

    def _stop_tcpdump(self):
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

    def _restore_pf(self):
        if self._pf_conf_backup is not None:
            _privileged(['pfctl', '-f', '/etc/pf.conf'], check=False)
            if not self._pf_was_enabled:
                _privileged(['pfctl', '-d'], check=False)
            self._pf_conf_backup = None

    def _kill_trial_processes(self):
        if self.uid is None:
            return
        ps = subprocess.run(['ps', '-axo', 'pid=,uid='], capture_output=True, text=True)
        for line in ps.stdout.splitlines():
            parts = line.split()
            if len(parts) == 2 and parts[1].isdigit() and int(parts[1]) == self.uid:
                _privileged(['kill', '-KILL', parts[0]], check=False)

    def _cleanup(self):
        try:
            self._stop_tcpdump()
        finally:
            try:
                self._restore_pf()
            finally:
                try:
                    self._kill_trial_processes()
                finally:
                    if self.user:
                        _privileged(['dscl', '.', '-delete', f'/Users/{self.user}'], check=False)
                        _privileged(['dscl', '.', '-delete', f'/Groups/{self.user}'], check=False)
                    if self.work and self.work.exists():
                        _privileged(['rm', '-rf', str(self.work)], check=False)

    def run(self, work, mode, port, revision):
        self._outside_port = int(port)
        self.prepare_tree(work)
        control = work / 'control'
        pf_file = control / 'pf.conf'
        pf_file.write_text(_pf_rules(self._pf_conf_backup, self.uid, port))
        _privileged(['chown', '0:0', str(pf_file)])
        _privileged(['chmod', '0600', str(pf_file)])
        _privileged(['pfctl', '-n', '-f', str(pf_file)])
        _privileged(['ifconfig', 'pflog0', 'create'], check=False)
        _privileged(['ifconfig', 'pflog0', 'up'])
        pcap = control / 'pflog.pcap'
        self._tcpdump = subprocess.Popen(
            ['sudo', '-n', 'tcpdump', '-i', 'pflog0', '-s', '512', '-n', '-e', '-U', '-w', str(pcap)]
            if os.getuid() != 0 else ['tcpdump', '-i', 'pflog0', '-s', '512', '-n', '-e', '-U', '-w', str(pcap)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        deadline = time.monotonic() + 5
        while not pcap.exists() and time.monotonic() < deadline:
            if self._tcpdump.poll() is not None:
                raise Unsupported('tcpdump on pflog0 exited early')
            time.sleep(0.05)
        self._start_time = (datetime.now() - timedelta(seconds=1)).strftime('%Y-%m-%d %H:%M:%S')
        _privileged(['pfctl', '-f', str(pf_file)])
        if not self._pf_was_enabled:
            _privileged(['pfctl', '-e'], check=False)

        env_vars = {
            'HOME': str(work / 'home'),
            'PATH': f"{work / 'node/bin'}:/usr/bin:/bin:/usr/sbin:/sbin",
            'LANG': 'C.UTF-8',
            'LC_ALL': 'C.UTF-8',
            'SHELL': '/bin/sh',
            'TMPDIR': str(work / 'tmp'),
            'USER': self.user,
            'LOGNAME': self.user,
            'XDG_CACHE_HOME': str(work / 'cache'),
        }
        concurrency = os.environ.get('PACKDECK_TEST_CONCURRENCY', '')
        if re.fullmatch(r'[1-9][0-9]*', concurrency):
            env_vars['PACKDECK_TEST_CONCURRENCY'] = concurrency
        env_args = [f'{k}={v}' for k, v in env_vars.items()]
        cmd = [
            'sudo', '-n', '-u', self.user, 'env', '-i', *env_args,
            str(work / 'node/bin/node'), 'desktop/platform/check.mjs', mode, str(int(port)), revision,
        ]
        self._sample_processes()
        proc = subprocess.Popen(cmd, cwd=work / 'repo', stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        deadline = time.monotonic() + ROUND_SECONDS
        while proc.poll() is None:
            self._sample_processes()
            if time.monotonic() > deadline:
                proc.kill()
                raise TimeoutError('A macOS check round did not finish in time')
            time.sleep(0.05)
        stdout, stderr = proc.communicate()
        return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)

    def contained(self, attempts=None):
        """Wait for trial workers to drain, stop trace capture, and judge pflog0 + mDNSResponder logs."""
        drain_deadline = time.monotonic() + 10
        remaining = set()
        while True:
            ps = subprocess.run(['ps', '-axo', 'pid=,uid='], capture_output=True, text=True)
            remaining = {
                int(parts[0]) for line in ps.stdout.splitlines()
                for parts in [line.split()]
                if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit() and int(parts[1]) == self.uid
            }
            if not remaining or time.monotonic() >= drain_deadline:
                break
            time.sleep(0.1)

        end_time = (datetime.now() + timedelta(seconds=1)).strftime('%Y-%m-%d %H:%M:%S')
        self._stop_tcpdump()
        self._restore_pf()
        pcap = self.work / 'control/pflog.pcap'
        pf_out = _privileged(['tcpdump', '-n', '-e', '-tt', '-r', str(pcap)]).stdout if pcap.exists() else ''
        mdns_out = _privileged([
            'log', 'show', '--predicate', 'subsystem == "com.apple.mDNSResponder"',
            '--info', '--start', self._start_time, '--end', end_time,
        ], check=False).stdout
        pf_events = parse_pflog(pf_out.splitlines())
        mdns_events = parse_mdns(mdns_out.splitlines())
        unexpected, canary = judge(pf_events, mdns_events, self.uid, self._outside_port, self._trial_pids, self._non_trial_pids)
        if attempts is not None:
            for event in unexpected:
                attempts.write(json.dumps(event).encode() + b'\n')
        if unexpected or not canary:
            raise UnexpectedAttempt(f'{len(unexpected)} unexpected network attempts, canary seen: {canary}')
        if remaining:
            raise WorkerRemained('A trial process outlived the check')
