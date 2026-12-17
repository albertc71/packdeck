"""Run one offline round on macOS inside an ephemeral unprivileged account with pf network isolation.

An ephemeral standard user (non-admin, dedicated group, private home) owns only the trial subtree.
Two-way Packet Filter (pf) removes lo0 skipping, tags trial-originating loopback traffic so loopback sockets only
connect between matching trial UID sockets while host listeners and host-to-trial connects fail, blocks all
non-loopback outbound traffic for the trial user with user/PID logging, and blocks outbound DNS for the trial user
and _mdnsresponder while capturing pflog0 and mDNSResponder logs. A trusted controller preflight proves session,
loopback, and host-resource boundaries inside launchctl asuser <uid> before starting proposed repository code.
"""
import contextlib
from datetime import datetime, timedelta
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import platform
import pwd
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time

CANARY_ADDRESS = ('192.0.2.1', 80)
CANARY_NAME = 'blocked.invalid'
ROUND_SECONDS = 5400
MAX_CAPTURED_OUTPUT = 16 * 1024 * 1024
MAX_TRACE_OUTPUT = 32 * 1024 * 1024
LOCK_PATH = '/private/tmp/packdeck-macos.lock'
TRIAL_ID_START = 550
TRIAL_ID_END = 599
DNS_PORTS = {53, 853, 5353}
GUI_MODES = {'smoke', 'full', 'broad', 'unpacked', 'installed'}
SYSTEM_MDNS_CLIENTS = {
    'apsd', 'airportd', 'bird', 'cloudd', 'configd', 'identityservicesd', 'mDNSResponder',
    'nsurlsessiond', 'rapportd', 'Runner.Listener', 'Runner.Worker', 'sharingd',
    'softwareupdated', 'symptomsd', 'trustd',
}
TRUSTED_SESSION_BASES = (
    '/System/', '/usr/libexec/', '/usr/sbin/', '/usr/bin/',
    'cfprefsd', 'distnoted', 'UserEventAgent', 'lsd', 'pboard', 'trustd', 'secinitd',
)

PREFLIGHT_SCRIPT = r"""
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');

const expectedUid = Number(process.env.PACKDECK_PREFLIGHT_UID);
const expectedGid = Number(process.env.PACKDECK_PREFLIGHT_GID);
const port1 = Number(process.env.PACKDECK_PREFLIGHT_PORT1);
const port2 = Number(process.env.PACKDECK_PREFLIGHT_PORT2);
const guiMode = process.env.PACKDECK_PREFLIGHT_GUI === '1';
const pasteHash = process.env.PACKDECK_PASTEBOARD_HASH || '';
const probeFiles = JSON.parse(process.env.PACKDECK_PREFLIGHT_PROBES || '[]');

async function denied(port) {
  await new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => { s.destroy(); reject(Error('outside reachable: ' + port)); });
    s.setTimeout(3000, () => { s.destroy(); reject(Error('outside probe timeout: ' + port)); });
    s.on('error', e => ['ECONNREFUSED', 'EACCES', 'EPERM'].includes(e.code) ? resolve() : reject(e));
  });
}

(async () => {
  assert.equal(process.getuid(), expectedUid);
  assert.equal(process.getgid(), expectedGid);
  assert.ok(!process.getgroups().some(g => g === 0 || g === 20 || g === 80));
  assert.ok(!process.env.SECURITYSESSIONID);
  const sudo = spawnSync('/usr/bin/sudo', ['-n', 'true'], { stdio: 'ignore' });
  assert.ifError(sudo.error);
  assert.ok(sudo.status !== null && sudo.status !== 0, 'sudo must be denied');

  for (const file of probeFiles) {
    assert.throws(() => fs.readFileSync(file, 'utf8'), err => err.code === 'EACCES' || err.code === 'EPERM');
  }
  for (const entry of fs.readdirSync('/Users')) {
    if (entry === 'Shared' || entry.startsWith('.')) continue;
    for (const priv of ['Library/Keychains', '.ssh', '.claude', '.codex', '.gemini', 'Desktop', 'Documents']) {
      assert.throws(
        () => fs.readdirSync(path.join('/Users', entry, priv)),
        err => err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'ENOENT',
      );
    }
  }
  const keychains = spawnSync('/usr/bin/security', ['list-keychains'], { encoding: 'utf8' });
  assert.ifError(keychains.error);
  assert.equal(keychains.status, 0);
  for (const line of keychains.stdout.split(/\r?\n/)) {
    if (line.trim() && line.includes('/Users/') && !line.includes(process.env.HOME)) {
      throw Error('shared user keychain exposed');
    }
  }
  if (pasteHash) {
    const pb = spawnSync('/usr/bin/pbpaste', [], { encoding: 'utf8' });
    assert.ifError(pb.error);
    if (pb.status === 0) {
      const gotHash = crypto.createHash('sha256').update(pb.stdout).digest('hex');
      assert.notEqual(gotHash, pasteHash, 'shared host pasteboard exposed');
    }
  }
  const mic = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e',
    'ObjC.import("AVFoundation"); String($.AVCaptureDevice.authorizationStatusForMediaType("soun"))'], { encoding: 'utf8' });
  if (mic.status === 0) assert.notEqual(mic.stdout.trim(), '3', 'microphone access granted');

  const mgr = spawnSync('/bin/launchctl', ['managername'], { encoding: 'utf8' });
  assert.ifError(mgr.error);
  assert.equal(mgr.status, 0);
  const manager = mgr.stdout.trim();
  const gui = spawnSync('/bin/launchctl', ['print', `gui/${expectedUid}`], { encoding: 'utf8' });
  assert.ifError(gui.error);
  assert.ok(!(manager === 'Aqua' && gui.status !== 0), 'inherited host Aqua session');
  if (guiMode) {
    assert.equal(manager, 'Aqua', 'missing private Aqua session');
    assert.equal(gui.status, 0, 'missing user Aqua domain');
    const appkit = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e',
      'ObjC.import("AppKit"); $.NSApplication.sharedApplication; "ok"'], { encoding: 'utf8' });
    assert.ifError(appkit.error);
    assert.equal(appkit.status, 0, 'Aqua WindowServer unavailable');
  }

  await denied(port1);
  await denied(port2);

  const server = net.createServer(sock => sock.end('ok')).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const innerPort = server.address().port;
  const body = await new Promise((resolve, reject) => {
    const s = net.connect(innerPort, '127.0.0.1');
    let data = '';
    s.setEncoding('utf8');
    s.setTimeout(3000, () => { s.destroy(); reject(Error('internal loopback timeout')); });
    s.on('data', chunk => { data += chunk; });
    s.on('end', () => resolve(data));
    s.on('error', reject);
  });
  assert.equal(body, 'ok');
  process.stdout.write(`READY ${innerPort}\n`);
  process.stdin.resume();
  await once(process.stdin, 'end');
  server.close();
})().catch(err => {
  process.stderr.write(String(err && err.stack || err) + '\n');
  process.exit(1);
});
"""


class Unsupported(RuntimeError):
    """The host cannot provide the unprivileged account, session or firewall isolation this adapter requires."""


class UnexpectedAttempt(RuntimeError):
    """The trace holds a network attempt the round did not expect."""


class MaskedLookup(UnexpectedAttempt):
    """A trial process resolved a hostname whose name was redacted in the unified log."""


class MissingCanary(UnexpectedAttempt):
    """The trace lacked an expected denied port, canary connect or attributed canary DNS lookup."""


class TraceError(RuntimeError):
    """Packet capture, bounded log capture or unified logging did not record a complete trace."""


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
    """Build a complete pf ruleset preserving /etc/pf.conf order with two-way lo0 isolation."""
    kept = [line for line in base_conf.splitlines() if not re.match(r'^\s*set\s+skip\s+on\s+lo0\b', line)]
    trial_rules = [
        '# Packdeck macOS trial isolation',
        f'block return out log (user) quick on lo0 proto {{ tcp, udp }} from any to {{ 127.0.0.1, ::1 }} port {int(outside_port)} user {int(uid)}',
        f'pass out quick on lo0 proto {{ tcp, udp }} from any to any user {int(uid)} tag PACKDECK_TRIAL no state',
        f'pass in quick on lo0 proto {{ tcp, udp }} from any to any user {int(uid)} tagged PACKDECK_TRIAL no state',
        'block return in log (user) quick on lo0 proto { tcp, udp } from any to any tagged PACKDECK_TRIAL',
        f'block return in log (user) quick on lo0 proto {{ tcp, udp }} from any to any user {int(uid)}',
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


def _parse_mdns_ts(line):
    match = re.match(r'^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?[+-]\d{4})\s+', line)
    if not match:
        return None
    return datetime.fromisoformat(match[1]).timestamp()


def parse_pflog(lines):
    """Decode tcpdump -n -e -tt output from pflog0 into structured events."""
    events = []
    for order, line in enumerate(lines):
        if not line.strip():
            continue
        act = re.search(r'\b(block|pass)\s+(in|out)\s+on\s+(\S+):', line)
        if not act:
            raise ValueError(f'Unparseable pflog line: {line!r}')
        ts_match = re.match(r'^(\d+(?:\.\d+)?)\s+', line)
        uid_match = re.search(r'\[uid\s+(\d+)(?:,\s*pid\s+(\d+))?\]', line)
        target = _parse_dst(line)
        if ', UDP,' in line or ': UDP,' in line or 'proto UDP' in line or (target and target[2] in DNS_PORTS and 'Flags [' not in line):
            proto = 'UDP'
        elif 'Flags [' in line or 'proto TCP' in line:
            proto = 'TCP'
        else:
            proto = 'OTHER'
        if act[1] == 'block' and proto in ('TCP', 'UDP') and target is None:
            raise ValueError(f'Unparseable pflog destination: {line!r}')
        qmatch = re.search(r'\b(?:A|AAAA|HTTPS|SRV|PTR|TXT|CNAME|ANY|MX|NS)\?\s+([^\s(]+)', line)
        events.append({
            'order': order,
            'ts': float(ts_match[1]) if ts_match else None,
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
    """Extract mDNSResponder client queries from macOS unified log lines without silent drops."""
    events = []
    for order, line in enumerate(lines):
        if not line.strip() or re.match(r'^\s*Timestamp\s+Thread\s+', line):
            continue
        is_query = ('getaddrinfo' in line or 'DNSServiceGetAddrInfo' in line
                    or 'hostname:' in line or 'qname:' in line or 'client pid:' in line)
        if not is_query:
            continue
        pid_match = re.search(r'client pid:\s*(\d+)\s*\(([^)]+)\)', line)
        host_match = re.search(r'\b(?:hostname|qname):\s*([^\s,]+)', line)
        hostname = host_match[1].rstrip('.').casefold() if host_match else None
        if hostname and (hostname.startswith('<') or hostname == 'private'):
            hostname = None
        events.append({
            'order': order,
            'ts': _parse_mdns_ts(line),
            'kind': 'lookup',
            'pid': int(pid_match[1]) if pid_match else None,
            'proc': pid_match[2].strip() if pid_match else None,
            'hostname': hostname,
            'ambiguous': not bool(pid_match and host_match),
        })
    return events


def _matches_window(window, pid, ts):
    win_pid, start_ts, end_ts = window
    if win_pid != pid:
        return False
    if ts is None or start_ts is None or end_ts is None:
        return True
    return start_ts - 0.2 <= ts <= end_ts + 0.2


def _pid_owner(pid, ts, trial_windows, non_trial_windows):
    in_trial = any(_matches_window(w, pid, ts) for w in trial_windows)
    in_non_trial = any(_matches_window(w, pid, ts) for w in non_trial_windows)
    if in_trial and not in_non_trial:
        return 'trial'
    if in_non_trial and not in_trial:
        return 'non_trial'
    return 'unknown'


def judge(
    pf_events,
    mdns_events,
    trial_uid,
    outside_port,
    trial_windows=(),
    non_trial_windows=(),
    own_names=(),
    outside_port_2=None,
    trial_probe_ports=(),
    mdns_uid=65,
):
    """Judge a macOS round's trace.

    A round passes only when:
    1. Every block event for the trial is one of:
       - outbound loopback to 127.0.0.1:<outside_port> or ::1:<outside_port>,
       - inbound/outbound loopback to outside_port_2 (independent host listener check),
       - inbound loopback to trial_probe_ports targeting trial_uid (outside-to-trial denial),
       - TCP connect to the canary address 192.0.2.1:80 on !lo0 (counted once).
       Outbound blocks lacking a parsed UID always fail; UDP datagrams always fail.
    2. All expected denials, exactly one canary connect, exactly one attributed trial-lifetime
       mDNSResponder lookup for blocked.invalid, and at least one blocked _mdnsresponder query packet
       for blocked.invalid occurred.
    3. No trial or unattributed non-system process made any masked, duplicate, or external lookup.
    """
    names = {name.rstrip('.').casefold() for name in own_names} | {'localhost'}
    probe_port_set = set(trial_probe_ports)
    unexpected = []
    outside_denials = 0
    outside2_denials = 0
    trial_listener_denials = 0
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
            if uid is None:
                unexpected.append(event)
                continue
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
            if uid == trial_uid and target and target[1] in ('127.0.0.1', '::1') and target[2] in probe_port_set:
                trial_listener_denials += 1
                continue
            if uid is not None:
                unexpected.append(event)

    for event in mdns_events:
        if event.get('ambiguous') or event['pid'] is None:
            unexpected.append(event)
            continue
        owner = _pid_owner(event['pid'], event.get('ts'), trial_windows, non_trial_windows)
        if owner == 'non_trial':
            continue
        if owner == 'unknown':
            if event['proc'] in SYSTEM_MDNS_CLIENTS:
                continue
            unexpected.append(event)
            continue
        host = event['hostname']
        if host == CANARY_NAME:
            mdns_canary_dns += 1
            if mdns_canary_dns > 1:
                unexpected.append(event)
        elif host is not None and host in names:
            continue
        else:
            unexpected.append(event)

    canary = (
        outside_denials >= 1
        and (outside2_denials >= 1 if outside_port_2 is not None else True)
        and (trial_listener_denials >= 1 if probe_port_set else True)
        and canary_connects == 1
        and mdns_canary_dns == 1
        and pf_canary_dns >= 1
    )
    return unexpected, canary


class Isolation:
    """One offline macOS round: ephemeral unprivileged account, isolated session, two-way pf, trace, full cleanup."""

    def __init__(self, disposable=False):
        if sys.platform != 'darwin' or platform.machine() != 'arm64':
            raise Unsupported('Expected macOS arm64')
        hosted_ci = (os.environ.get('GITHUB_ACTIONS') == 'true'
                     and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted')
        if not disposable and not hosted_ci:
            raise Unsupported('macOS pf and account changes require --disposable-macos-host or a GitHub-hosted runner')
        self.uid = None
        self.gid = None
        self.user = None
        self.work = None
        self.trial_dir = None
        self._lock_file = None
        self._group_created = False
        self._user_created = False
        self._session_started = False
        self._baseline_session_pids = set()
        self._pf_was_enabled = False
        self._pf_enabled_by_us = False
        self._pf_rules_loaded = False
        self._pf_conf_backup = None
        self._pflog_existed = False
        self._pflog_was_up = False
        self._pflog_created = False
        self._pflog_up_by_us = False
        self._tcpdump = None
        self._tcpdump_err = None
        self._start_time = None
        self._outside_port = None
        self._outside_port_2 = None
        self._trial_probe_ports = set()
        self._mdns_uid = _mdns_uid()
        self._process_windows = {}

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
            self._start_session()
            self._pf_conf_backup = Path('/etc/pf.conf').read_text()
            info = _privileged(['pfctl', '-s', 'info']).stdout
            self._pf_was_enabled = 'Status: Enabled' in info
            pflog_info = _privileged(['ifconfig', 'pflog0'], check=False)
            self._pflog_existed = pflog_info.returncode == 0
            self._pflog_was_up = self._pflog_existed and bool(re.search(r'<[^>]*\bUP\b', pflog_info.stdout))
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
        self._group_created = True
        _privileged(['dscl', '.', '-create', f'/Groups/{self.user}', 'PrimaryGroupID', str(self.gid)])
        _privileged(['dscl', '.', '-create', f'/Users/{self.user}'])
        self._user_created = True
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

    def _start_session(self):
        _privileged(['chown', f'{self.uid}:{self.gid}', str(self.trial_dir / 'home')])
        _privileged(['chmod', '0700', str(self.trial_dir / 'home')])
        _privileged(['launchctl', 'enable', f'user/{self.uid}'], check=False)
        if _privileged(['launchctl', 'print', f'user/{self.uid}'], check=False).returncode != 0:
            _privileged(['su', '-m', self.user, '-c', '/usr/bin/true'], check=False)
        probe = _privileged(['launchctl', 'asuser', str(self.uid), '/usr/bin/true'], check=False)
        if probe.returncode != 0:
            raise Unsupported('Cannot start an isolated launchctl user session for trial account')
        self._session_started = True
        for pid, uid, _lstart, comm in self._list_processes(check=True, with_comm=True):
            if uid == self.uid:
                if not any(comm.startswith(prefix) or os.path.basename(comm) == prefix for prefix in TRUSTED_SESSION_BASES):
                    raise Unsupported(f'Unexpected baseline process under trial account: {comm}')
                self._baseline_session_pids.add(pid)

    def _stop_session(self, *, check=False):
        if self._session_started and self.uid is not None:
            _privileged(['launchctl', 'bootout', f'user/{self.uid}'], check=False)
            self._session_started = False
        _ = check

    def prepare_tree(self, work, protect_candidate=False):
        """Hand trial subtree to the trial user while protecting control, node and staged candidates."""
        _privileged(['chown', f'{os.getuid()}:{os.getgid()}', str(work), str(work / 'control')])
        _privileged(['chmod', '0755', str(work)])
        _privileged(['chmod', '0700', str(work / 'control')])
        _privileged(['chown', '-R', f'{self.uid}:{self.gid}', str(work / 'trial')])
        _privileged(['chmod', '-R', '-N', str(work / 'trial')], check=False)
        _privileged(['chmod', '0755', str(work / 'trial')])
        _privileged(['chmod', '0700', str(work / 'trial/home'), str(work / 'trial/tmp')])
        candidate = work / 'candidate'
        if protect_candidate and candidate.exists():
            _privileged(['chown', '-R', '0:0', str(candidate)])
            _privileged(['chmod', '-R', 'a+rX,go-w', str(candidate)])

    def _list_processes(self, *, check=True, with_comm=False):
        fmt = 'pid=,uid=,lstart=,comm=' if with_comm else 'pid=,uid=,lstart='
        ps = subprocess.run(['ps', '-axo', fmt], capture_output=True, text=True, check=check)
        rows = []
        pattern = re.compile(
            r'^\s*(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})'
            + (r'\s+(.+?)\s*$' if with_comm else r'\s*$')
        )
        for line in ps.stdout.splitlines():
            match = pattern.match(line)
            if not match:
                continue
            pid, uid = int(match[1]), int(match[2])
            lstart = datetime.strptime(' '.join(match[3].split()), '%a %b %d %H:%M:%S %Y').timestamp()
            if with_comm:
                rows.append((pid, uid, lstart, match[4]))
            else:
                rows.append((pid, uid, lstart))
        return rows

    def _sample_processes(self):
        now = time.time()
        for pid, uid, lstart in self._list_processes(check=True):
            key = (pid, lstart, uid)
            if key not in self._process_windows:
                self._process_windows[key] = [min(now, lstart), now]
            else:
                self._process_windows[key][1] = now

    def _kill_trial_processes(self, *, include_session=True, check=True):
        if self.uid is None:
            return
        rows = self._list_processes(check=check)
        for pid, uid, _ in rows:
            if uid == self.uid and (include_session or pid not in self._baseline_session_pids):
                _privileged(['kill', '-KILL', str(pid)], check=False)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            remaining = [
                pid for pid, uid, _ in self._list_processes(check=check)
                if uid == self.uid and (include_session or pid not in self._baseline_session_pids)
            ]
            if not remaining:
                return
            for pid in remaining:
                _privileged(['kill', '-KILL', str(pid)], check=False)
            time.sleep(0.05)
        raise WorkerRemained('Trial or session process resisted termination')

    def _stop_tcpdump(self):
        rc = None
        err_text = ''
        if self._tcpdump is not None:
            proc = self._tcpdump
            self._tcpdump = None
            was_running = proc.poll() is None
            if was_running:
                _privileged(['kill', '-TERM', str(proc.pid)], check=False)
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    _privileged(['kill', '-KILL', str(proc.pid)], check=False)
                    proc.wait(timeout=5)
            rc = proc.returncode if was_running else 'exited_early'
        if self._tcpdump_err is not None:
            self._tcpdump_err.close()
            self._tcpdump_err = None
        err_path = self.work / 'control/tcpdump.err' if self.work else None
        if err_path and err_path.exists():
            err_text = err_path.read_text(errors='replace')
        return rc, err_text

    def _restore_pf(self, *, strict=False):
        try:
            if self._pf_rules_loaded:
                _privileged(['pfctl', '-f', '/etc/pf.conf'], check=strict)
                self._pf_rules_loaded = False
            if self._pf_enabled_by_us:
                _privileged(['pfctl', '-d'], check=strict)
                self._pf_enabled_by_us = False
            if self._pflog_created:
                _privileged(['ifconfig', 'pflog0', 'destroy'], check=strict)
                self._pflog_created = False
            elif self._pflog_up_by_us:
                _privileged(['ifconfig', 'pflog0', 'down'], check=strict)
                self._pflog_up_by_us = False
        finally:
            self._pf_conf_backup = None

    def _cleanup(self):
        errors = []
        try:
            self._stop_session()
            try:
                self._kill_trial_processes(include_session=True, check=False)
            except BaseException as err:
                errors.append(err)
        finally:
            try:
                self._stop_tcpdump()
            finally:
                try:
                    self._restore_pf(strict=False)
                finally:
                    try:
                        if self._user_created and self.user:
                            res = _privileged(['dscl', '.', '-delete', f'/Users/{self.user}'], check=False)
                            if res.returncode == 0:
                                self._user_created = False
                            else:
                                errors.append(RuntimeError('Failed to remove ephemeral trial user'))
                        if self._group_created and self.user:
                            res = _privileged(['dscl', '.', '-delete', f'/Groups/{self.user}'], check=False)
                            if res.returncode == 0:
                                self._group_created = False
                            else:
                                errors.append(RuntimeError('Failed to remove ephemeral trial group'))
                        if self.work and self.work.exists():
                            _privileged(['rm', '-rf', str(self.work)], check=False)
                    finally:
                        if self._lock_file is not None:
                            fcntl.flock(self._lock_file.fileno(), fcntl.LOCK_UN)
                            self._lock_file.close()
                            self._lock_file = None
        if errors and sys.exc_info()[0] is None:
            raise errors[0]

    def _trial_command_prefix(self, env_vars):
        env_args = [f'{k}={v}' for k, v in env_vars.items()]
        return ['sudo', '-n', 'launchctl', 'asuser', str(self.uid), 'sudo', '-n', '-u', self.user, 'env', '-i', *env_args]

    def _run_preflight(self, work, mode, port, port2, env_vars, control):
        host_probe_dir = Path.home() / f'.packdeck-host-probe-{os.getpid()}'
        host_probe_dir.mkdir(mode=0o700, exist_ok=True)
        host_probe_file = host_probe_dir / 'secret.txt'
        host_probe_file.write_text(secrets.token_hex(16))
        host_probe_file.chmod(0o600)
        ctrl_probe_file = control / 'secret.txt'
        ctrl_probe_file.write_text(secrets.token_hex(16))
        ctrl_probe_file.chmod(0o600)

        paste_hash = ''
        paste_set = False
        if shutil.which('/usr/bin/pbcopy'):
            paste_nonce = secrets.token_hex(16)
            pbcopy = subprocess.run(['/usr/bin/pbcopy'], input=paste_nonce, text=True, capture_output=True)
            if pbcopy.returncode == 0:
                paste_set = True
                paste_hash = hashlib.sha256(paste_nonce.encode()).hexdigest()

        try:
            preflight_env = dict(env_vars)
            preflight_env.update({
                'PACKDECK_PREFLIGHT_UID': str(self.uid),
                'PACKDECK_PREFLIGHT_GID': str(self.gid),
                'PACKDECK_PREFLIGHT_PORT1': str(int(port)),
                'PACKDECK_PREFLIGHT_PORT2': str(int(port2)),
                'PACKDECK_PREFLIGHT_GUI': '1' if mode in GUI_MODES else '0',
                'PACKDECK_PASTEBOARD_HASH': paste_hash,
                'PACKDECK_PREFLIGHT_PROBES': json.dumps([str(host_probe_file), str(ctrl_probe_file)]),
            })
            cmd = [*self._trial_command_prefix(preflight_env), str(work / 'node/bin/node'), '-e', PREFLIGHT_SCRIPT]
            proc = subprocess.Popen(
                cmd,
                cwd=work / 'trial',
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            ready = proc.stdout.readline().strip()
            match = re.fullmatch(r'READY (\d+)', ready)
            if not match:
                err = proc.stderr.read()
                proc.kill()
                proc.wait(timeout=5)
                raise Unsupported(f'Isolation preflight failed: {err.strip() or ready or proc.returncode}')
            inner_port = int(match[1])
            self._trial_probe_ports.add(inner_port)
            try:
                with socket.create_connection(('127.0.0.1', inner_port), 2) as conn:
                    conn.close()
                raise Unsupported('Host outside controller reached live trial loopback listener')
            except OSError:
                pass
            proc.stdin.close()
            _, err = proc.communicate(timeout=15)
            if proc.returncode != 0:
                raise Unsupported(f'Isolation preflight rejected boundary: {err.strip()}')
            return host_probe_file
        finally:
            if paste_set:
                subprocess.run(['/usr/bin/pbcopy'], input='', text=True, capture_output=True)
            shutil.rmtree(host_probe_dir, ignore_errors=True)
            ctrl_probe_file.unlink(missing_ok=True)

    def _verify_candidate(self, work, candidate_digests):
        for rel, digest in candidate_digests.items():
            target = work / rel
            if not target.is_file():
                raise Unsupported('Staged candidate file disappeared')
            with target.open('rb') as stream:
                if hashlib.file_digest(stream, 'sha256').hexdigest() != digest:
                    raise Unsupported('Staged candidate digest changed')

    def run(self, work, mode, port, revision, *, extra_port=None, candidate_digests=None):
        if extra_port is None:
            raise Unsupported('Second independent outside listener is required on macOS')
        self._outside_port = int(port)
        self._outside_port_2 = int(extra_port)
        digests = dict(candidate_digests or {})
        self.prepare_tree(work, protect_candidate=bool(digests))
        self._verify_candidate(work, digests)

        control = work / 'control'
        pf_file = control / 'pf.conf'
        pf_file.write_text(_pf_rules(self._pf_conf_backup, self.uid, port, mdns_uid=self._mdns_uid))
        pf_file.chmod(0o600)
        _privileged(['pfctl', '-n', '-f', str(pf_file)])
        if not self._pflog_existed:
            _privileged(['ifconfig', 'pflog0', 'create'])
            self._pflog_created = True
        if not self._pflog_was_up:
            _privileged(['ifconfig', 'pflog0', 'up'])
            self._pflog_up_by_us = True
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
        self._pf_rules_loaded = True
        _privileged(['pfctl', '-f', str(pf_file)])
        if not self._pf_was_enabled:
            self._pf_enabled_by_us = True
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
            'PACKDECK_OUTSIDE_PORT_2': str(self._outside_port_2),
            'PACKDECK_SESSION_BASELINE_PIDS': ','.join(str(p) for p in sorted(self._baseline_session_pids)),
        }
        if digests and (work / 'candidate').exists():
            env_vars['PACKDECK_CANDIDATE_DIR'] = str(work / 'candidate')
        concurrency = os.environ.get('PACKDECK_TEST_CONCURRENCY', '')
        if re.fullmatch(r'[1-9][0-9]*', concurrency):
            env_vars['PACKDECK_TEST_CONCURRENCY'] = concurrency

        self._sample_processes()
        # Prove isolation inside the live trial session before running any repository code.
        host_probe_file = self._run_preflight(work, mode, port, extra_port, env_vars, control)

        # Recreate a fresh host file probe for check.mjs's isolate() check and remove after exit.
        probe_dir = host_probe_file.parent
        probe_dir.mkdir(mode=0o700, exist_ok=True)
        host_probe_file.write_text(secrets.token_hex(16))
        host_probe_file.chmod(0o600)
        env_vars['PACKDECK_HOST_PROBE_FILE'] = str(host_probe_file)
        print('CHECK preflight', flush=True)

        cmd = [*self._trial_command_prefix(env_vars), str(work / 'node/bin/node'),
               'desktop/platform/check.mjs', mode, str(int(port)), revision]
        out_path = control / 'stdout.log'
        err_path = control / 'stderr.log'
        try:
            with out_path.open('w+b') as out_f, err_path.open('w+b') as err_f:
                os.chmod(out_path, 0o600)
                os.chmod(err_path, 0o600)
                proc = subprocess.Popen(cmd, cwd=trial / 'repo', stdout=out_f, stderr=err_f)
                deadline = time.monotonic() + ROUND_SECONDS
                while proc.poll() is None:
                    self._sample_processes()
                    if out_path.stat().st_size > MAX_CAPTURED_OUTPUT or err_path.stat().st_size > MAX_CAPTURED_OUTPUT:
                        _privileged(['kill', '-KILL', str(proc.pid)], check=False)
                        proc.wait(timeout=10)
                        raise TraceError('Trial output exceeded capture limit')
                    if time.monotonic() > deadline:
                        _privileged(['kill', '-KILL', str(proc.pid)], check=False)
                        proc.wait(timeout=10)
                        raise TimeoutError('A macOS check round did not finish in time')
                    time.sleep(0.05)
        finally:
            shutil.rmtree(probe_dir, ignore_errors=True)
        self._verify_candidate(work, digests)
        if out_path.stat().st_size > MAX_CAPTURED_OUTPUT or err_path.stat().st_size > MAX_CAPTURED_OUTPUT:
            raise TraceError('Trial output exceeded capture limit')
        stdout = out_path.read_bytes()
        stderr = err_path.read_bytes()
        return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)

    def contained(self, attempts=None):
        """Wait for trial workers to drain, stop session, verify capture continuity, restore pf, and judge trace."""
        if self._tcpdump is None or self._tcpdump.poll() is not None:
            raise TraceError('tcpdump on pflog0 exited before worker drain')

        drain_deadline = time.monotonic() + 10
        remaining = set()
        while True:
            self._sample_processes()
            remaining = {
                pid for pid, uid, _ in self._list_processes(check=True)
                if uid == self.uid and pid not in self._baseline_session_pids
            }
            if not remaining or time.monotonic() >= drain_deadline:
                break
            time.sleep(0.1)

        if remaining:
            self._kill_trial_processes(include_session=False, check=True)
        self._stop_session()
        self._kill_trial_processes(include_session=True, check=True)

        end_time = (datetime.now() + timedelta(seconds=1)).strftime('%Y-%m-%d %H:%M:%S')
        td_rc, td_err = self._stop_tcpdump()
        self._restore_pf(strict=True)
        if td_rc not in (0, -15):
            raise TraceError(f'tcpdump exited with status {td_rc}')
        captured = re.search(r'(\d+)\s+packets captured', td_err)
        received = re.search(r'(\d+)\s+packets received by filter', td_err)
        dropped = re.search(r'(\d+)\s+packets dropped by kernel', td_err)
        if not (captured and received and dropped):
            raise TraceError('Missing tcpdump summary counters')
        if int(dropped[1]) > 0:
            raise TraceError(f'pflog0 dropped {dropped[1]} packets')

        pcap = self.work / 'control/pflog.pcap'
        if not pcap.is_file():
            raise TraceError('Missing pflog0 capture file')
        if pcap.stat().st_size > MAX_TRACE_OUTPUT:
            raise TraceError('pflog0 trace exceeded capture limit')
        pf_out = _privileged(['tcpdump', '-n', '-e', '-tt', '-r', str(pcap)]).stdout
        mdns_out = _privileged([
            'log', 'show', '--predicate', 'subsystem == "com.apple.mDNSResponder"',
            '--info', '--start', self._start_time, '--end', end_time,
        ]).stdout
        if len(pf_out.encode()) > MAX_TRACE_OUTPUT or len(mdns_out.encode()) > MAX_TRACE_OUTPUT:
            raise TraceError('Decoded trace exceeded capture limit')

        pf_events = parse_pflog(pf_out.splitlines())
        mdns_events = parse_mdns(mdns_out.splitlines())
        trial_windows = [(pid, s, e) for (pid, _, uid), (s, e) in self._process_windows.items() if uid == self.uid]
        non_trial_windows = [(pid, s, e) for (pid, _, uid), (s, e) in self._process_windows.items() if uid != self.uid]
        unexpected, canary = judge(
            pf_events,
            mdns_events,
            self.uid,
            self._outside_port,
            trial_windows,
            non_trial_windows,
            outside_port_2=self._outside_port_2,
            trial_probe_ports=self._trial_probe_ports,
            mdns_uid=self._mdns_uid,
        )
        if attempts is not None:
            for event in unexpected:
                attempts.write(json.dumps(event).encode() + b'\n')
        if unexpected:
            if all(event.get('kind') == 'lookup' and event.get('hostname') is None and not event.get('ambiguous') for event in unexpected):
                raise MaskedLookup(f'{len(unexpected)} masked trial DNS lookups')
            raise UnexpectedAttempt(f'{len(unexpected)} unexpected network attempts')
        if not canary:
            raise MissingCanary('Missing outside denial, host-to-trial denial, canary connect or attributed canary DNS lookup')
        if remaining:
            raise WorkerRemained('A trial process outlived the check')
