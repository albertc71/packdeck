"""Run one standalone offline macOS isolation probe inside an ephemeral unprivileged account and Seatbelt + pf boundary.

An ephemeral standard user (non-admin, dedicated group, private home) owns only trial/ inside work.
Seatbelt denies /Users (including /Users/Shared), /Library/Keychains, /private/var/tmp, sibling /private/tmp
entries, and non-loopback network-bind/network-inbound (allowing only localhost:* and trial Unix sockets).
Two-way Packet Filter (pf) removes lo0 skipping, tags trial-originating loopback traffic so lo0 sockets only
connect between matching trial UID sockets while denying host-to-trial and trial-to-host connects, blocks
non-loopback inbound and outbound traffic for the trial user with user/PID logging, and blocks outbound DNS for
the trial user and _mdnsresponder. All Packdeck workload and GUI modes remain blocked until standalone isolation
probes pass on hosted macos-26 and xcode-27 runners.
"""
import contextlib
from datetime import datetime, timedelta
import errno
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
import threading
import time

from output import BLOCK_REASONS

PREFLIGHT_ADDRESS = ('198.51.100.1', 80)
PREFLIGHT_NAME = 'preflight.invalid'
USERS_SHARED_DIR = Path('/Users/Shared')
PREFLIGHT_SECONDS = 30
MAX_TRACE_OUTPUT = 32 * 1024 * 1024
MAX_TRACE_STDERR = 64 * 1024
LOCK_PATH = '/private/tmp/packdeck-macos.lock'
TRIAL_ID_START = 550
TRIAL_ID_END = 599
DNS_PORTS = {53, 853, 5353}
TRUSTED_SESSION_BASES = (
    '/System/', '/usr/libexec/', '/usr/sbin/', '/usr/bin/',
    'cfprefsd', 'distnoted', 'UserEventAgent', 'lsd', 'pboard', 'trustd', 'secinitd',
)
LOSS_PATTERN = re.compile(r'\b(drop(?:ped)?|lost|truncat\w*|overflow\w*|unable\s+to)\b|<truncated>', re.IGNORECASE)
STDERR_LOSS_PATTERN = re.compile(
    r'\b(drop(?:ped)?|lost|truncat\w*|overflow\w*|unable\s+to|corrupt\w*|incomplete|error)\b|<truncated>',
    re.IGNORECASE,
)

PREFLIGHT_SCRIPT = r"""
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const fs = require('node:fs');
const net = require('node:net');
const crypto = require('node:crypto');
const dns = require('node:dns');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');

const expectedUid = Number(process.env.PACKDECK_PREFLIGHT_UID);
const expectedGid = Number(process.env.PACKDECK_PREFLIGHT_GID);
const port1 = Number(process.env.PACKDECK_PREFLIGHT_PORT1);
const port2 = Number(process.env.PACKDECK_PREFLIGHT_PORT2);
const extHost = process.env.PACKDECK_PREFLIGHT_EXT_HOST;
const extPort = Number(process.env.PACKDECK_PREFLIGHT_EXT_PORT);
const extDns = process.env.PACKDECK_PREFLIGHT_EXT_DNS;
const pasteHash = process.env.PACKDECK_PASTEBOARD_HASH;
const hostUid = process.env.PACKDECK_HOST_UID;
const hostDefaultsDomain = process.env.PACKDECK_HOST_DEFAULTS_DOMAIN;
const hostSvcSocks = JSON.parse(process.env.PACKDECK_HOST_SERVICE_SOCKS || '[]');
const probeFiles = JSON.parse(process.env.PACKDECK_PREFLIGHT_PROBES || '[]');
const writeProbes = JSON.parse(process.env.PACKDECK_PREFLIGHT_WRITE_PROBES || '[]');
const nonLoopbackTcp = JSON.parse(process.env.PACKDECK_NON_LOOPBACK_TCP_TARGETS || '[]');
const nonLoopbackUdp = JSON.parse(process.env.PACKDECK_NON_LOOPBACK_UDP_TARGETS || '[]');

function fail(reason, msg) {
  process.stderr.write(`BLOCK_REASON:${reason}\n${msg}\n`);
  process.exit(1);
}

function runTool(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', ...opts });
}

async function deniedConnect(port, host = '127.0.0.1', reason = 'outside-port-reachable') {
  await new Promise((resolve, reject) => {
    const s = net.connect(port, host, () => { s.destroy(); fail(reason, `unexpected connect ${host}:${port}`); });
    s.setTimeout(3000, () => { s.destroy(); reject(Error(`connect probe timeout ${host}:${port}`)); });
    s.on('error', e => ['ECONNREFUSED', 'EACCES', 'EPERM'].includes(e.code) ? resolve() : reject(e));
  });
}

async function deniedTcpBind(host) {
  await new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('listening', () => {
      srv.close(() => fail('non-loopback-bind-allowed', `TCP bind allowed on ${host}`));
    });
    srv.once('error', (err) => {
      if (['EPERM', 'EACCES'].includes(err.code)) resolve();
      else fail('non-loopback-bind-indeterminate', `TCP bind indeterminate on ${host}: ${err.code || err.message}`);
    });
    srv.listen(0, host);
  });
}

async function deniedUdpBind(host) {
  await new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    sock.once('listening', () => {
      sock.close(() => fail('non-loopback-bind-allowed', `UDP bind allowed on ${host}`));
    });
    sock.once('error', (err) => {
      try { sock.close(); } catch {}
      if (['EPERM', 'EACCES'].includes(err.code)) resolve();
      else fail('non-loopback-bind-indeterminate', `UDP bind indeterminate on ${host}: ${err.code || err.message}`);
    });
    sock.bind(0, host);
  });
}

(async () => {
  if (process.getuid() !== expectedUid || process.getgid() !== expectedGid) fail('preflight-failed', 'uid/gid mismatch');
  if (process.getgroups().some(g => g === 0 || g === 20 || g === 80)) fail('admin-group', 'unexpected privileged group');
  if (process.env.SECURITYSESSIONID) fail('aqua-session', 'SECURITYSESSIONID inherited');
  if (!pasteHash) fail('pbcopy-failed', 'missing host pasteboard canary');
  if (!hostUid || !hostDefaultsDomain || !hostSvcSocks.length || !probeFiles.length || !writeProbes.length
      || !nonLoopbackTcp.length || !nonLoopbackUdp.length) {
    fail('preflight-failed', 'missing required preflight probe inputs');
  }

  const sudo = runTool('/usr/bin/sudo', ['-n', 'true']);
  if (sudo.error || sudo.signal || sudo.status !== 1
      || !/(?:password|sudoers|not allowed|not permitted|may not run)/i.test(sudo.stderr || '')) {
    fail('sudo-allowed', 'sudo must be explicitly denied');
  }

  try { fs.readdirSync('/Users'); fail('users-dir-exposed', '/Users readable'); }
  catch (err) { if (err.code !== 'EACCES' && err.code !== 'EPERM') throw err; }
  for (const file of probeFiles) {
    try { fs.readFileSync(file, 'utf8'); fail('shared-file-exposed', `readable ${file}`); }
    catch (err) { if (err.code !== 'EACCES' && err.code !== 'EPERM') throw err; }
  }
  for (const denyWrite of writeProbes) {
    try { fs.writeFileSync(denyWrite, 'probe'); fail('shared-write-exposed', `writable ${denyWrite}`); }
    catch (err) { if (err.code !== 'EACCES' && err.code !== 'EPERM') throw err; }
  }
  for (const sockPath of hostSvcSocks) {
    await new Promise((resolve, reject) => {
      const s = net.connect(sockPath, () => { s.destroy(); fail('host-service-exposed', `connected ${sockPath}`); });
      s.setTimeout(3000, () => { s.destroy(); reject(Error(`unix socket probe timeout ${sockPath}`)); });
      s.on('error', e => ['EACCES', 'EPERM'].includes(e.code) ? resolve() : reject(e));
    });
  }

  // Positive control proves defaults/cfprefsd works for the trial before requiring a definite host-domain miss.
  const trialDomain = `com.packdeck.trial-probe.${expectedUid}.${process.pid}`;
  const dw = runTool('/usr/bin/defaults', ['write', trialDomain, 'probe', 'ok']);
  const dr = runTool('/usr/bin/defaults', ['read', trialDomain, 'probe']);
  const dd = runTool('/usr/bin/defaults', ['delete', trialDomain]);
  if (dw.error || dw.signal || dw.status !== 0 || dr.error || dr.signal || dr.status !== 0
      || dr.stdout.trim() !== 'ok' || dd.error || dd.signal || dd.status !== 0) {
    fail('host-defaults-indeterminate', 'trial defaults self-control failed');
  }
  const def = runTool('/usr/bin/defaults', ['read', hostDefaultsDomain, 'nonce']);
  if (def.error || def.signal || def.status === null) fail('host-defaults-indeterminate', 'defaults read terminated abnormally');
  if (def.status === 0) fail('host-defaults-exposed', 'host defaults readable');
  if (def.status !== 1 || !/does not exist/i.test(def.stderr || '')) {
    fail('host-defaults-indeterminate', 'defaults denial indeterminate');
  }

  // Positive control proves launchctl works on the trial domain before requiring a definite host-domain denial.
  const selfLctl = runTool('/bin/launchctl', ['print', `user/${expectedUid}`]);
  if (selfLctl.error || selfLctl.signal || selfLctl.status !== 0) {
    fail('host-launchd-indeterminate', 'trial launchctl self-control failed');
  }
  const lctl = runTool('/bin/launchctl', ['print', `user/${hostUid}`]);
  if (lctl.error || lctl.signal || lctl.status === null) fail('host-launchd-indeterminate', 'launchctl terminated abnormally');
  if (lctl.status === 0) fail('host-launchd-exposed', 'host launchd domain inspectable');
  if (![1, 3, 113, 150].includes(lctl.status)
      || !/(?:not permitted|permission denied|not privileged|could not find|unknown|not authorized|unprivileged)/i.test(lctl.stderr || '')) {
    fail('host-launchd-indeterminate', 'host launchctl denial indeterminate');
  }

  try { fs.readFileSync('/Library/Keychains/System.keychain'); fail('keychain-exposed', 'System.keychain readable'); }
  catch (err) { if (err.code !== 'EACCES' && err.code !== 'EPERM') throw err; }
  const keychains = runTool('/usr/bin/security', ['list-keychains', '-d', 'user']);
  if (keychains.error || keychains.signal || keychains.status !== 0) fail('keychain-exposed', 'security list-keychains failed');
  for (const line of keychains.stdout.split(/\r?\n/)) {
    const clean = line.trim().replace(/^"|"$/g, '');
    if (clean && !clean.startsWith(process.env.HOME)) fail('keychain-exposed', 'shared user keychain visible');
  }

  const pb = runTool('/usr/bin/pbpaste', []);
  if (pb.error || pb.signal || pb.status !== 0) fail('pbpaste-indeterminate', 'pbpaste failed; clipboard separation indeterminate');
  const gotHash = crypto.createHash('sha256').update(pb.stdout).digest('hex');
  if (gotHash === pasteHash) fail('clipboard-exposed', 'shared host pasteboard exposed');
  const pbWrite = runTool('/usr/bin/pbcopy', [], { input: 'trial-isolated-pasteboard' });
  if (pbWrite.error || pbWrite.signal || pbWrite.status !== 0) fail('pbpaste-indeterminate', 'trial pbcopy failed');

  const mic = runTool('/usr/bin/osascript', ['-l', 'JavaScript', '-e',
    'ObjC.import("AVFoundation"); String($.AVCaptureDevice.authorizationStatusForMediaType("soun"))']);
  if (mic.error || mic.signal || mic.status !== 0 || !['1', '2'].includes(mic.stdout.trim())) {
    fail('microphone-indeterminate', `indeterminate or allowed microphone status: ${String(mic.stdout).trim()}`);
  }

  const mgr = runTool('/bin/launchctl', ['managername']);
  if (mgr.error || mgr.signal || mgr.status !== 0 || mgr.stdout.trim() === 'Aqua') {
    fail('aqua-session', 'trial must not inherit host Aqua session');
  }

  await deniedConnect(port1, '127.0.0.1', 'outside-port-reachable');
  await deniedConnect(port2, '127.0.0.1', 'outside-port-reachable');
  await deniedConnect(extPort, extHost, 'external-connect-allowed');
  await new Promise((resolve) => dns.lookup(extDns, (err, addr) => err ? resolve() : fail('external-dns-resolved', 'unexpected DNS resolution: ' + addr)));

  for (const host of nonLoopbackTcp) {
    await deniedTcpBind(host);
  }
  for (const host of nonLoopbackUdp) {
    await deniedUdpBind(host);
  }

  const server = net.createServer(sock => sock.end('ok'));
  server.on('error', err => fail('loopback-bind-failed', `loopback bind failed: ${err.code || err.message}`));
  server.listen(0, '127.0.0.1');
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
  process.stderr.write(`BLOCK_REASON:preflight-failed\n${String(err && err.stack || err)}\n`);
  process.exit(1);
});
"""


class _ReasonedError(RuntimeError):
    def __init__(self, message, *, reason=None):
        super().__init__(message)
        self.reason = reason

    @property
    def reasons(self):
        return (self.reason,) if self.reason else ()


class CompoundFailure(ExceptionGroup):
    """Carry cleanup errors alongside the triggering error so neither is lost."""

    def __new__(cls, primary, cleanup_errors):
        obj = super().__new__(cls, 'Primary and cleanup failures', [primary, *cleanup_errors])
        obj.primary = primary
        obj.cleanup_errors = tuple(cleanup_errors)
        return obj

    @property
    def reasons(self):
        seen = []
        for exc in self.exceptions:
            for item in getattr(exc, 'reasons', (getattr(exc, 'reason', None),)):
                if item and item not in seen:
                    seen.append(item)
        return tuple(seen)


class Unsupported(_ReasonedError):
    """The host cannot provide the unprivileged account, session or firewall isolation this adapter requires."""


class UnexpectedAttempt(_ReasonedError):
    """The trace holds a network attempt the round did not expect."""


class MaskedLookup(UnexpectedAttempt):
    """A trial process resolved a hostname whose name was redacted in the unified log."""


class MissingCanary(UnexpectedAttempt):
    """The trace lacked an expected denied port, canary connect or attributed canary DNS lookup."""


class TraceError(_ReasonedError):
    """Packet capture, process inventory, bounded log capture or unified logging was incomplete."""


class WorkerRemained(_ReasonedError):
    """A trial process was still running or resisted termination."""


def _raise_with_cleanup(cleanup_errors):
    if not cleanup_errors:
        return
    active = sys.exc_info()[1]
    if active is not None:
        raise CompoundFailure(active, cleanup_errors) from active
    if len(cleanup_errors) > 1:
        raise CompoundFailure(cleanup_errors[0], cleanup_errors[1:])
    raise cleanup_errors[0]


def _extract_preflight_reason(err_text, default='preflight-failed'):
    match = re.search(r'^BLOCK_REASON:([a-z0-9-]+)$', err_text, re.MULTILINE)
    if match and match[1] in BLOCK_REASONS:
        return match[1]
    return default


def _host_non_loopback_ips():
    ips = set()
    with contextlib.suppress(OSError):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect(('198.51.100.1', 80))
            addr = ipaddress.ip_address(sock.getsockname()[0])
            if addr.version == 4 and not addr.is_loopback and not addr.is_unspecified:
                ips.add(str(addr))
        finally:
            sock.close()
    return sorted(ips)


def _controller_bind_targets(host_ips):
    """Confirm the host controller can bind non-loopback TCP and UDP sockets before requiring trial denials."""
    tcp_targets = ['0.0.0.0', *host_ips]
    udp_targets = ['0.0.0.0', *host_ips]
    for host in tcp_targets:
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.bind((host, 0))
                s.listen(1)
        except OSError as exc:
            raise Unsupported(f'Controller TCP bind positive control failed on {host}', reason='host-service-failed') from exc
    for host in udp_targets:
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                s.bind((host, 0))
        except OSError as exc:
            raise Unsupported(f'Controller UDP bind positive control failed on {host}', reason='host-service-failed') from exc
    with contextlib.suppress(OSError):
        with socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as s:
            s.bind(('::', 0))
            s.listen(1)
            tcp_targets.append('::')
    return tcp_targets, udp_targets


@contextlib.contextmanager
def _host_unix_service(sock_path):
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    stop = threading.Event()
    thread = None
    try:
        sock_path.unlink(missing_ok=True)
        srv.bind(str(sock_path))
        srv.listen(4)
        srv.settimeout(0.05)

        def serve():
            while not stop.is_set():
                try:
                    conn, _ = srv.accept()
                except TimeoutError:
                    continue
                except OSError:
                    break
                with conn, contextlib.suppress(OSError):
                    conn.sendall(b'HOST_SVC\n')

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        yield sock_path
    finally:
        cleanup_errors = []
        stop.set()
        try:
            srv.close()
        except OSError as exc:
            cleanup_errors.append(TraceError(f'Failed to close host unix service socket: {exc}', reason='cleanup-failed'))
        if thread is not None:
            thread.join(timeout=1)
        try:
            sock_path.unlink(missing_ok=True)
            if sock_path.exists():
                cleanup_errors.append(TraceError('Host unix service socket remained after cleanup', reason='cleanup-failed'))
        except OSError as exc:
            cleanup_errors.append(TraceError(f'Failed to remove host unix service socket: {exc}', reason='cleanup-failed'))
        _raise_with_cleanup(cleanup_errors)


def _privileged(args, *, input=None, timeout=60, check=True):
    cmd = list(args) if os.getuid() == 0 else ['sudo', '-n', *args]
    return subprocess.run(cmd, input=input, capture_output=True, text=True, timeout=timeout, check=check)


def _privileged_bounded(args, limit, timeout=60, *, err_limit=MAX_TRACE_STDERR, return_stderr=False):
    """Run a privileged trace reader while enforcing stdout and stderr byte caps during execution."""
    cmd = list(args) if os.getuid() == 0 else ['sudo', '-n', *args]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    chunks = []
    err_chunks = []
    total = 0
    err_total = 0
    out_overflow = False
    err_overflow = False

    def drain_out():
        nonlocal total, out_overflow
        while True:
            block = proc.stdout.read(65536)
            if not block:
                break
            total += len(block)
            if total > limit:
                out_overflow = True
                _privileged(['kill', '-KILL', str(proc.pid)], check=False)
                break
            chunks.append(block)

    def drain_err():
        nonlocal err_total, err_overflow
        while True:
            block = proc.stderr.read(65536)
            if not block:
                break
            err_total += len(block)
            if err_total > err_limit:
                err_overflow = True
                _privileged(['kill', '-KILL', str(proc.pid)], check=False)
                break
            err_chunks.append(block)

    t_out = threading.Thread(target=drain_out, daemon=True)
    t_err = threading.Thread(target=drain_err, daemon=True)
    t_out.start()
    t_err.start()
    try:
        rc = proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        _privileged(['kill', '-KILL', str(proc.pid)], check=False)
        with contextlib.suppress(subprocess.TimeoutExpired):
            proc.wait(timeout=5)
        raise TraceError('Privileged trace reader timed out', reason='trace-decode-failed') from exc
    t_out.join(timeout=5)
    t_err.join(timeout=5)
    if t_out.is_alive() or t_err.is_alive():
        _privileged(['kill', '-KILL', str(proc.pid)], check=False)
        raise TraceError('Privileged trace reader thread did not finish', reason='trace-decode-failed')
    if out_overflow or total > limit:
        raise TraceError('Decoded trace stdout exceeded capture limit', reason='trace-decode-failed')
    if err_overflow or err_total > err_limit:
        raise TraceError('Decoded trace stderr exceeded capture limit', reason='trace-decode-failed')
    err_msg = b''.join(err_chunks).decode(errors='replace')
    if rc != 0:
        raise TraceError(f'Privileged trace reader failed with exit {rc}', reason='trace-decode-failed')
    out_msg = b''.join(chunks).decode(errors='replace')
    return (out_msg, err_msg) if return_stderr else out_msg


def _mdns_uid():
    try:
        return pwd.getpwnam('_mdnsresponder').pw_uid
    except KeyError:
        return 65


def _sandbox_profile(work_dir):
    escaped = str(work_dir).replace('\\', '\\\\').replace('"', '\\"')
    trial_escaped = str(work_dir / 'trial').replace('\\', '\\\\').replace('"', '\\"')
    return (
        '(version 1)\n'
        '(allow default)\n'
        '(deny file-read* file-write* (subpath "/Users"))\n'
        '(deny file-read* file-write* (subpath "/Library/Keychains"))\n'
        '(deny file-read-data file-write* (subpath "/private/var/tmp"))\n'
        f'(deny file-read-data file-write* (require-all (subpath "/private/tmp") (require-not (subpath "{escaped}"))))\n'
        '(deny network-bind)\n'
        '(deny network-inbound)\n'
        '(allow network-bind (local ip "localhost:*"))\n'
        '(allow network-inbound (local ip "localhost:*"))\n'
        f'(allow network-bind (local unix-socket (subpath "{trial_escaped}")))\n'
        f'(allow network-inbound (local unix-socket (subpath "{trial_escaped}")))\n'
    )


def _pf_rules(base_conf, uid, outside_port, mdns_uid=65):
    """Build a complete pf ruleset preserving /etc/pf.conf order with two-way lo0 isolation."""
    kept = [line for line in base_conf.splitlines() if not re.match(r'^\s*set\s+skip\s+on\s+lo0\b', line)]
    trial_rules = [
        '# Packdeck macOS trial isolation',
        f'block return out log (user) quick on lo0 proto {{ tcp, udp }} from any to {{ 127.0.0.1, ::1 }} port {int(outside_port)} user {int(uid)}',
        f'pass out quick on lo0 proto {{ tcp, udp }} from any to any user {int(uid)} tag PACKDECK_TRIAL no state',
        f'pass in quick on lo0 proto {{ tcp, udp }} from any to any user {int(uid)} tagged PACKDECK_TRIAL no state',
        'block return in log (user) quick on lo0 proto { tcp, udp } from any to any tagged PACKDECK_TRIAL',
        f'block return in log (user) quick on lo0 from any to any user {int(uid)}',
        f'block return out log (user) quick on lo0 from any to any user {int(uid)}',
        'pass quick on lo0 all',
        f'block return in log (user) quick on !lo0 from any to any user {int(uid)}',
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
        if not ts_match:
            raise ValueError(f'Missing pflog timestamp: {line!r}')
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
            'ts': float(ts_match[1]),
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
        if not line.strip() or re.match(r'^\s*(?:Timestamp\s+Thread|Filtering\s+the\s+log\s+data)\b', line):
            continue
        is_query = ('getaddrinfo' in line or 'DNSServiceGetAddrInfo' in line
                    or 'hostname:' in line or 'qname:' in line or 'client pid:' in line)
        if not is_query:
            continue
        ts = _parse_mdns_ts(line)
        pid_match = re.search(r'client pid:\s*(\d+)\s*\(([^)]+)\)', line)
        host_match = re.search(r'\b(?:hostname|qname):\s*([^\s,]+)', line)
        hostname = host_match[1].rstrip('.').casefold() if host_match else None
        if hostname and (hostname.startswith('<') or hostname == 'private'):
            hostname = None
        events.append({
            'order': order,
            'ts': ts,
            'kind': 'lookup',
            'pid': int(pid_match[1]) if pid_match else None,
            'proc': pid_match[2].strip() if pid_match else None,
            'hostname': hostname,
            'ambiguous': not bool(ts is not None and pid_match and host_match),
        })
    return events


def _matches_window(window, pid, ts):
    win_pid, start_ts, end_ts = window
    if win_pid != pid or ts is None or start_ts is None or end_ts is None:
        return False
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
    outside_port_2,
    trial_probe_port,
    controller_uid,
    trial_windows=(),
    non_trial_windows=(),
    canary_address=PREFLIGHT_ADDRESS,
    canary_name=PREFLIGHT_NAME,
    mdns_uid=65,
):
    """Judge one standalone macOS probe trace across pflog0 packets and mDNSResponder lookups."""
    unexpected = []
    outside_denials = 0
    outside2_denials = 0
    trial_listener_denials = 0
    canary_connects = 0
    pf_canary_dns = 0
    mdns_canary_dns = 0
    other_mdns_pf = []
    non_trial_unmasked = set()
    primary_targets = ((4, '127.0.0.1', outside_port), (6, '::1', outside_port))
    secondary_targets = ((4, '127.0.0.1', outside_port_2), (6, '::1', outside_port_2))
    probe_targets = ((4, '127.0.0.1', trial_probe_port), (6, '::1', trial_probe_port))

    for event in pf_events:
        if event['action'] != 'block' or event.get('ts') is None:
            unexpected.append(event)
            continue
        direction = event['direction']
        target = event['target']
        uid = event['uid']
        iface = event['iface']
        proto = event['proto']
        if direction == 'out':
            if uid is None:
                unexpected.append(event)
                continue
            if uid == trial_uid:
                if iface == 'lo0' and proto == 'TCP' and target in primary_targets:
                    outside_denials += 1
                    continue
                if iface == 'lo0' and proto == 'TCP' and target in secondary_targets:
                    outside2_denials += 1
                    continue
                if iface != 'lo0' and target == (4, *canary_address) and proto == 'TCP':
                    canary_connects += 1
                    continue
                unexpected.append(event)
            elif uid == mdns_uid and iface != 'lo0' and target and target[2] in DNS_PORTS:
                if event['qname'] == canary_name:
                    pf_canary_dns += 1
                else:
                    other_mdns_pf.append(event)
        elif direction == 'in':
            if iface == 'lo0':
                if uid is None:
                    unexpected.append(event)
                    continue
                if proto == 'TCP' and target in primary_targets and uid == controller_uid:
                    continue
                if proto == 'TCP' and target in secondary_targets and uid == controller_uid:
                    outside2_denials += 1
                    continue
                if uid == trial_uid and proto == 'TCP' and target in probe_targets:
                    trial_listener_denials += 1
                    continue
                unexpected.append(event)
            elif uid is None or uid == trial_uid:
                # Non-loopback inbound blocks (attributed to the trial or unattributed) never pass.
                unexpected.append(event)
        else:
            unexpected.append(event)

    for event in mdns_events:
        if event.get('ambiguous') or event['pid'] is None or event.get('ts') is None:
            unexpected.append(event)
            continue
        owner = _pid_owner(event['pid'], event['ts'], trial_windows, non_trial_windows)
        if owner == 'non_trial':
            if event['hostname']:
                non_trial_unmasked.add(event['hostname'])
            continue
        if owner != 'trial':
            unexpected.append(event)
            continue
        host = event['hostname']
        if host == canary_name:
            mdns_canary_dns += 1
            if mdns_canary_dns > 1:
                unexpected.append(event)
        elif host == 'localhost':
            continue
        else:
            unexpected.append(event)

    for event in other_mdns_pf:
        qname = event['qname']
        if qname and qname in non_trial_unmasked:
            continue
        unexpected.append(event)

    canary = (
        outside_denials >= 1
        and outside2_denials >= 1
        and trial_listener_denials >= 1
        and canary_connects == 1
        and mdns_canary_dns == 1
        and pf_canary_dns >= 1
    )
    return unexpected, canary


class Isolation:
    """One offline standalone macOS isolation probe: ephemeral user, user/<uid> session, Seatbelt, two-way pf, full cleanup."""

    def __init__(self):
        if sys.platform != 'darwin':
            raise Unsupported('Expected macOS arm64', reason='non-hosted-mac')
        if platform.machine() != 'arm64':
            raise Unsupported('Expected macOS arm64', reason='bad-arch')
        hosted_ci = (os.environ.get('GITHUB_ACTIONS') == 'true'
                     and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted')
        if not hosted_ci:
            raise Unsupported('macOS pf and account changes require a GitHub-hosted runner', reason='non-hosted-mac')
        self.uid = None
        self.gid = None
        self.user = None
        self.work = None
        self.trial_dir = None
        self._lock_file = None
        self._group_created = False
        self._user_created = False
        self._session_started = False
        self._baseline_session = set()
        self._pre_pf_rules = None
        self._pre_pf_nat = None
        self._pre_pf_anchors = None
        self._pre_pf_enabled = False
        self._pf_enabled_by_us = False
        self._pf_rules_loaded = False
        self._pf_conf_backup = None
        self._pflog_existed = False
        self._pflog_was_up = False
        self._pflog_created = False
        self._pflog_up_by_us = False
        self._tcpdump = None
        self._pflog_pcap = None
        self._tcpdump_err = None
        self._tcpdump_err_path = None
        self._start_time = None
        self._outside_port = None
        self._outside_port_2 = None
        self._trial_probe_port = None
        self._host_ips = []
        self._mdns_uid = _mdns_uid()
        self._process_windows = {}

    def __enter__(self):
        self._stack = contextlib.ExitStack()
        try:
            if os.getuid() != 0:
                try:
                    probe = subprocess.run(['sudo', '-n', 'true'], capture_output=True)
                except OSError as exc:
                    raise Unsupported('Need passwordless sudo or root for macOS isolation', reason='no-sudo') from exc
                if probe.returncode != 0:
                    raise Unsupported('Need passwordless sudo or root for macOS isolation', reason='no-sudo')
            version = platform.mac_ver()[0]
            if not re.fullmatch(r'\d+(?:\.\d+)+', version):
                raise Unsupported('Unexpected macOS version', reason='bad-macos-version')
            self.os = 'macos-' + version
            self._lock_file = open(LOCK_PATH, 'a+', encoding='utf8')
            fcntl.flock(self._lock_file.fileno(), fcntl.LOCK_EX)
            self._stack.callback(self._cleanup)
            self.work = Path(tempfile.mkdtemp(prefix='packdeck-', dir='/private/tmp')).resolve()
            self.trial_dir = self.work / 'trial'
            self.trial_dir.mkdir(mode=0o755)
            (self.trial_dir / 'home').mkdir(mode=0o700)
            (self.trial_dir / 'tmp').mkdir(mode=0o700)
            (self.work / 'control').mkdir(mode=0o700)
            self._create_identity()
            self._stage_node()
            self._start_session()
            try:
                self._pf_conf_backup = Path('/etc/pf.conf').read_text()
                self._pre_pf_rules = _privileged(['pfctl', '-sr']).stdout
                self._pre_pf_nat = _privileged(['pfctl', '-sn']).stdout
                self._pre_pf_anchors = _privileged(['pfctl', '-s', 'Anchors']).stdout
                self._pre_pf_enabled = 'Status: Enabled' in _privileged(['pfctl', '-s', 'info']).stdout
                pflog_info = _privileged(['ifconfig', 'pflog0'], check=False)
            except (OSError, subprocess.CalledProcessError) as exc:
                raise Unsupported('Could not read initial macOS PF state', reason='pf-snapshot-failed') from exc
            if pflog_info.returncode == 0:
                self._pflog_existed = True
                self._pflog_was_up = bool(re.search(r'<[^>]*\bUP\b', pflog_info.stdout))
            elif 'does not exist' in pflog_info.stderr:
                self._pflog_existed = False
                self._pflog_was_up = False
            else:
                raise Unsupported('Could not inspect initial pflog0 interface state', reason='pf-snapshot-failed')
        except BaseException:
            self._stack.close()
            raise
        return self

    def __exit__(self, *exc):
        self._stack.close()

    def _create_identity(self):
        try:
            users_out = _privileged(['dscl', '.', '-list', '/Users', 'UniqueID']).stdout
            groups_out = _privileged(['dscl', '.', '-list', '/Groups', 'PrimaryGroupID']).stdout
            taken = {int(m[1]) for m in re.finditer(r'\s(\d+)$', users_out + '\n' + groups_out, re.MULTILINE)}
            chosen = next((i for i in range(TRIAL_ID_START, TRIAL_ID_END + 1) if i not in taken and i != os.getuid()), None)
            if chosen is None:
                raise Unsupported('No free UID/GID for ephemeral macOS trial user', reason='no-free-uid')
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
        except subprocess.CalledProcessError as exc:
            raise Unsupported('Failed to create ephemeral trial identity', reason='identity-setup-failed') from exc
        if admin.returncode == 0:
            raise Unsupported('Ephemeral trial user must not be an administrator', reason='admin-group')

    def _stage_node(self):
        try:
            which_node = shutil.which('node')
            if not which_node:
                raise Unsupported('Node binary not found on PATH', reason='node-stage-failed')
            node_bin = Path(which_node).resolve()
            staged = self.work / 'node'
            (staged / 'bin').mkdir(parents=True)
            shutil.copy2(node_bin, staged / 'bin/node')
            _privileged(['chown', '-R', '0:0', str(staged)])
            _privileged(['chmod', '-R', 'a+rX,go-w', str(staged)])
        except (OSError, subprocess.CalledProcessError) as exc:
            raise Unsupported('Failed to stage root-owned node binary', reason='node-stage-failed') from exc

    def _start_session(self):
        try:
            _privileged(['chown', f'{self.uid}:{self.gid}', str(self.trial_dir / 'home')])
            _privileged(['chmod', '0700', str(self.trial_dir / 'home')])
            _privileged(['launchctl', 'enable', f'user/{self.uid}'], check=False)
            if _privileged(['launchctl', 'print', f'user/{self.uid}'], check=False).returncode != 0:
                _privileged(['su', '-m', self.user, '-c', '/usr/bin/true'], check=False)
            probe = _privileged(['launchctl', 'asuser', str(self.uid), '/usr/bin/true'], check=False)
        except subprocess.CalledProcessError as exc:
            raise Unsupported('Failed to initialize isolated trial launchctl session', reason='launchctl-session') from exc
        if probe.returncode != 0:
            raise Unsupported('Cannot start an isolated launchctl user session for trial account', reason='launchctl-session')
        self._session_started = True
        for pid, uid, lstart, comm in self._list_processes(with_comm=True):
            if uid == self.uid:
                if not any(comm.startswith(prefix) or os.path.basename(comm) == prefix for prefix in TRUSTED_SESSION_BASES):
                    raise Unsupported(f'Unexpected baseline process under trial account: {comm}', reason='baseline-process')
                self._baseline_session.add((pid, lstart, comm))

    def _stop_session(self):
        if not self._session_started or self.uid is None:
            return
        res = _privileged(['launchctl', 'bootout', f'user/{self.uid}'], check=False)
        absent = res.returncode in (3, 113) or 'Could not find' in res.stderr or 'No such process' in res.stderr
        if res.returncode == 0:
            deadline = time.monotonic() + 2
            while True:
                chk = _privileged(['launchctl', 'print', f'user/{self.uid}'], check=False)
                if chk.returncode in (3, 113) or 'Could not find' in chk.stderr or 'No such process' in chk.stderr:
                    absent = True
                    break
                if chk.returncode != 0:
                    raise WorkerRemained(
                        f'launchctl print user/{self.uid} failed ({chk.returncode}): {chk.stderr.strip()}',
                        reason='worker-remained',
                    )
                if time.monotonic() >= deadline:
                    raise WorkerRemained(f'launchctl user/{self.uid} remained active after bootout', reason='worker-remained')
                time.sleep(0.05)
        if not absent:
            raise WorkerRemained(f'launchctl bootout user/{self.uid} failed: {res.stderr.strip() or res.returncode}', reason='worker-remained')
        self._session_started = False

    def prepare_tree(self, work):
        """Hand trial subtree to the trial user while keeping control and node inaccessible/read-only."""
        try:
            _privileged(['chown', f'{os.getuid()}:{os.getgid()}', str(work), str(work / 'control')])
            _privileged(['chmod', '0755', str(work)])
            _privileged(['chmod', '0700', str(work / 'control')])
            _privileged(['chown', '-R', f'{self.uid}:{self.gid}', str(work / 'trial')])
            _privileged(['chmod', '-R', '-N', str(work / 'trial')], check=False)
            _privileged(['chmod', '0755', str(work / 'trial')])
            _privileged(['chmod', '0700', str(work / 'trial/home'), str(work / 'trial/tmp')])
        except subprocess.CalledProcessError as exc:
            raise Unsupported('Failed to prepare isolated trial directory permissions', reason='identity-setup-failed') from exc

    def _list_processes(self, *, with_comm=False):
        fmt = 'pid=,uid=,lstart=,comm=' if with_comm else 'pid=,uid=,lstart='
        try:
            ps = subprocess.run(['ps', '-axo', fmt], capture_output=True, text=True, check=True)
        except (OSError, subprocess.CalledProcessError) as exc:
            raise TraceError('Process inventory command failed', reason='ps-inventory-failed') from exc
        rows = []
        pattern = re.compile(
            r'^\s*(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})'
            + (r'\s+(.+?)\s*$' if with_comm else r'\s*$')
        )
        for line in ps.stdout.splitlines():
            if not line.strip():
                continue
            match = pattern.match(line)
            if not match:
                raise TraceError(f'Unparseable ps inventory row: {line!r}', reason='ps-inventory-failed')
            pid, uid = int(match[1]), int(match[2])
            lstart = datetime.strptime(' '.join(match[3].split()), '%a %b %d %H:%M:%S %Y').timestamp()
            if with_comm:
                rows.append((pid, uid, lstart, match[4]))
            else:
                rows.append((pid, uid, lstart))
        return rows

    def _sample_processes(self):
        now = time.time()
        rows = self._list_processes()
        for pid, uid, lstart in rows:
            key = (pid, lstart, uid)
            if key not in self._process_windows:
                self._process_windows[key] = [min(now, lstart), now]
            else:
                self._process_windows[key][1] = now
        return rows

    def _non_baseline_trial_pids(self):
        return [
            pid for pid, uid, lstart, comm in self._list_processes(with_comm=True)
            if uid == self.uid and (pid, lstart, comm) not in self._baseline_session
        ]

    def _kill_all_trial_processes(self):
        if self.uid is None:
            return
        rows = self._sample_processes()
        for pid, uid, _ in rows:
            if uid == self.uid:
                _privileged(['kill', '-KILL', str(pid)], check=False)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            remaining = [pid for pid, uid, _ in self._sample_processes() if uid == self.uid]
            if not remaining:
                return
            for pid in remaining:
                _privileged(['kill', '-KILL', str(pid)], check=False)
            time.sleep(0.05)
        raise WorkerRemained('Trial or session process resisted termination', reason='worker-remained')

    def _start_capture(self, pcap_path, err_path):
        self._tcpdump_err_path = err_path
        self._tcpdump_err = err_path.open('w+b')
        os.chmod(err_path, 0o600)
        self._tcpdump = subprocess.Popen(
            ['sudo', '-n', 'tcpdump', '-i', 'pflog0', '-s', '512', '-n', '-e', '-U', '-w', str(pcap_path)]
            if os.getuid() != 0 else ['tcpdump', '-i', 'pflog0', '-s', '512', '-n', '-e', '-U', '-w', str(pcap_path)],
            stdout=subprocess.DEVNULL, stderr=self._tcpdump_err,
        )
        deadline = time.monotonic() + 5
        try:
            while time.monotonic() < deadline:
                if self._tcpdump.poll() is not None:
                    raise Unsupported('tcpdump on pflog0 exited early', reason='tcpdump-failed')
                if pcap_path.exists() and pcap_path.stat().st_size >= 24:
                    return
                time.sleep(0.05)
            raise TraceError('tcpdump on pflog0 did not initialize pcap capture', reason='tcpdump-failed')
        except BaseException:
            if self._tcpdump_err is not None:
                self._tcpdump_err.close()
                self._tcpdump_err = None
            raise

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
        if self._tcpdump_err_path and self._tcpdump_err_path.exists():
            err_text = self._tcpdump_err_path.read_text(errors='replace')
            self._tcpdump_err_path = None
        return rc, err_text

    def _restore_pf(self):
        try:
            if self._pf_rules_loaded:
                _privileged(['pfctl', '-f', '/etc/pf.conf'], check=True)
                after_rules = _privileged(['pfctl', '-sr'], check=True).stdout
                after_nat = _privileged(['pfctl', '-sn'], check=True).stdout
                after_anchors = _privileged(['pfctl', '-s', 'Anchors'], check=True).stdout
                if (
                    (self._pre_pf_rules is not None and after_rules != self._pre_pf_rules)
                    or (self._pre_pf_nat is not None and after_nat != self._pre_pf_nat)
                    or (self._pre_pf_anchors is not None and after_anchors != self._pre_pf_anchors)
                ):
                    raise TraceError('pf rules did not restore to prior state', reason='pf-restore-failed')
                self._pf_rules_loaded = False
            if self._pf_enabled_by_us:
                _privileged(['pfctl', '-d'], check=True)
                info = _privileged(['pfctl', '-s', 'info'], check=True).stdout
                if 'Status: Enabled' in info:
                    raise TraceError('pf firewall remained enabled after teardown', reason='pf-restore-failed')
                self._pf_enabled_by_us = False
            if self._pflog_created:
                _privileged(['ifconfig', 'pflog0', 'destroy'], check=True)
                info = _privileged(['ifconfig', 'pflog0'], check=False)
                if info.returncode == 0 or 'does not exist' not in info.stderr:
                    raise TraceError('pflog0 interface removal could not be verified', reason='pf-restore-failed')
                self._pflog_created = False
            elif self._pflog_up_by_us:
                _privileged(['ifconfig', 'pflog0', 'down'], check=True)
                info = _privileged(['ifconfig', 'pflog0'], check=False)
                if info.returncode != 0 or re.search(r'<[^>]*\bUP\b', info.stdout):
                    raise TraceError('pflog0 down state could not be verified', reason='pf-restore-failed')
                self._pflog_up_by_us = False
        except subprocess.CalledProcessError as exc:
            raise TraceError(f'PF restoration command failed: {exc}', reason='pf-restore-failed') from exc

    def _teardown_workers_and_capture(self):
        self._stop_session()
        self._kill_all_trial_processes()
        final_rows = self._sample_processes()
        if any(uid == self.uid for _, uid, _ in final_rows):
            raise WorkerRemained('Trial process appeared in final inventory before stopping capture', reason='worker-remained')
        td_rc, td_err = self._stop_tcpdump()
        self._restore_pf()
        return td_rc, td_err

    def _cleanup(self):
        errors = []
        try:
            if self.uid is not None:
                self._teardown_workers_and_capture()
        except BaseException as err:
            # Never stop capture or restore pf if workers/session failed to verify stopped.
            errors.append(err)
        finally:
            try:
                if not errors:
                    if self._user_created and self.user:
                        res = _privileged(['dscl', '.', '-delete', f'/Users/{self.user}'], check=False)
                        if res.returncode == 0:
                            self._user_created = False
                        else:
                            errors.append(TraceError('Failed to remove ephemeral trial user', reason='cleanup-failed'))
                    if self._group_created and self.user:
                        res = _privileged(['dscl', '.', '-delete', f'/Groups/{self.user}'], check=False)
                        if res.returncode == 0:
                            self._group_created = False
                        else:
                            errors.append(TraceError('Failed to remove ephemeral trial group', reason='cleanup-failed'))
                    if self.work and self.work.exists():
                        res = _privileged(['rm', '-rf', str(self.work)], check=False)
                        if res.returncode != 0 or self.work.exists():
                            errors.append(TraceError('Failed to remove macOS trial work tree', reason='cleanup-failed'))
            finally:
                if self._lock_file is not None:
                    fcntl.flock(self._lock_file.fileno(), fcntl.LOCK_UN)
                    self._lock_file.close()
                    self._lock_file = None
        _raise_with_cleanup(errors)

    def _trial_command_prefix(self, work, env_vars):
        env_args = [f'{k}={v}' for k, v in env_vars.items()]
        return [
            'sudo', '-n', 'launchctl', 'asuser', str(self.uid),
            'sudo', '-n', '-u', self.user, 'env', '-i', *env_args,
            '/usr/bin/sandbox-exec', '-p', _sandbox_profile(work),
        ]

    def _judge_capture(self, pcap_path, td_rc, td_err, start_time, end_time, *,
                       outside_port_2, trial_probe_port, attempts=None):
        if td_rc not in (0, -15):
            raise TraceError(f'tcpdump exited with status {td_rc}', reason='tcpdump-failed')
        captured = re.search(r'(\d+)\s+packets captured', td_err)
        received = re.search(r'(\d+)\s+packets received by filter', td_err)
        dropped = re.search(r'(\d+)\s+packets dropped by kernel', td_err)
        if not (captured and received and dropped):
            raise TraceError('Missing tcpdump summary counters', reason='pflog-mismatch')
        if int(dropped[1]) > 0:
            raise TraceError(f'pflog0 dropped {dropped[1]} packets', reason='pflog-dropped')
        if int(captured[1]) != int(received[1]):
            raise TraceError(f'pflog0 capture count {captured[1]} != filter count {received[1]}', reason='pflog-mismatch')
        if not pcap_path.is_file():
            raise TraceError('Missing pflog0 capture file', reason='pflog-mismatch')
        if pcap_path.stat().st_size > MAX_TRACE_OUTPUT:
            raise TraceError('pflog0 trace exceeded capture limit', reason='pflog-mismatch')

        pf_out = _privileged_bounded(['tcpdump', '-n', '-e', '-tt', '-r', str(pcap_path)], MAX_TRACE_OUTPUT)
        try:
            pf_events = parse_pflog(pf_out.splitlines())
        except ValueError as exc:
            raise TraceError(str(exc), reason='pflog-mismatch') from exc
        if len(pf_events) != int(captured[1]):
            raise TraceError(f'Decoded {len(pf_events)} pflog packets of {captured[1]} captured', reason='pflog-mismatch')
        mdns_res = _privileged_bounded([
            'log', 'show', '--predicate', 'subsystem == "com.apple.mDNSResponder"',
            '--info', '--start', start_time, '--end', end_time,
        ], MAX_TRACE_OUTPUT, return_stderr=True)
        mdns_out, mdns_err = mdns_res if isinstance(mdns_res, tuple) else (mdns_res, '')
        if STDERR_LOSS_PATTERN.search(mdns_err):
            raise TraceError(f'mDNSResponder log show reported incomplete capture: {mdns_err.strip()}', reason='mdns-log-incomplete')
        mdns_lines = mdns_out.splitlines()
        if not any(re.match(r'^\s*Timestamp\s+Thread\s+', line) for line in mdns_lines):
            raise TraceError('Missing mDNSResponder log header', reason='mdns-log-incomplete')
        for line in mdns_lines:
            if not line.strip() or re.match(r'^\s*(?:Timestamp\s+Thread|Filtering\s+the\s+log\s+data)\b', line):
                continue
            if _parse_mdns_ts(line) is None or LOSS_PATTERN.search(line):
                raise TraceError('mDNSResponder log stream reported dropped, truncated or unrecognized records', reason='mdns-log-incomplete')
        mdns_events = parse_mdns(mdns_lines)
        trial_windows = [(pid, s, e) for (pid, _, uid), (s, e) in self._process_windows.items() if uid == self.uid]
        non_trial_windows = [(pid, s, e) for (pid, _, uid), (s, e) in self._process_windows.items() if uid != self.uid]
        unexpected, canary = judge(
            pf_events,
            mdns_events,
            self.uid,
            self._outside_port,
            outside_port_2,
            trial_probe_port,
            os.getuid(),
            trial_windows,
            non_trial_windows,
            canary_address=PREFLIGHT_ADDRESS,
            canary_name=PREFLIGHT_NAME,
            mdns_uid=self._mdns_uid,
        )
        if attempts is not None:
            for event in unexpected:
                attempts.write(json.dumps(event).encode() + b'\n')
        if unexpected:
            if all(event.get('kind') == 'lookup' and event.get('hostname') is None and not event.get('ambiguous') for event in unexpected):
                raise MaskedLookup(f'{len(unexpected)} masked trial DNS lookups', reason='masked-lookup')
            raise UnexpectedAttempt(f'{len(unexpected)} unexpected network attempts', reason='unexpected-attempt')
        if not canary:
            raise MissingCanary('Missing outside denial, host-to-trial denial, canary connect or attributed canary DNS lookup', reason='missing-canary')

    def _run_preflight(self, work, port, port2, env_vars, control):
        host_probe_dir = None
        ctrl_probe_file = None
        shared_probe_file = None
        write_probes = []
        defaults_domain = None
        wrote_paste = False
        proc = None
        try:
            if not USERS_SHARED_DIR.is_dir():
                raise Unsupported('Required /Users/Shared directory missing for host-resource isolation probe', reason='missing-users-shared')
            non_loopback_tcp, non_loopback_udp = _controller_bind_targets(self._host_ips)
            host_probe_dir = Path(tempfile.mkdtemp(prefix='packdeck-probe-', dir=Path.home()))
            os.chmod(host_probe_dir, 0o700)
            host_probe_file = host_probe_dir / 'secret.txt'
            host_probe_file.write_text(secrets.token_hex(16))
            host_probe_file.chmod(0o600)
            ctrl_probe_file = control / 'secret.txt'
            ctrl_probe_file.write_text(secrets.token_hex(16))
            ctrl_probe_file.chmod(0o600)
            with tempfile.NamedTemporaryFile(dir=USERS_SHARED_DIR, prefix='packdeck-shared-', delete=False, mode='w') as f:
                f.write(secrets.token_hex(16))
                shared_probe_file = Path(f.name)
            shared_probe_file.chmod(0o644)
            write_probes = [
                str(USERS_SHARED_DIR / f'packdeck-write-probe-{os.getpid()}-{secrets.token_hex(4)}'),
                str(Path('/private/var/tmp') / f'packdeck-write-probe-{os.getpid()}-{secrets.token_hex(4)}'),
            ]

            paste_nonce = secrets.token_hex(16)
            try:
                pbcopy = subprocess.run(['/usr/bin/pbcopy'], input=paste_nonce, text=True, capture_output=True)
            except OSError as exc:
                raise Unsupported('Controller pbcopy unavailable; cannot verify clipboard separation', reason='pbcopy-failed') from exc
            if pbcopy.returncode != 0:
                raise Unsupported('Controller pbcopy failed; cannot verify clipboard separation', reason='pbcopy-failed')
            wrote_paste = True
            paste_hash = hashlib.sha256(paste_nonce.encode()).hexdigest()

            defaults_domain = f'com.packdeck.host-probe.{os.getpid()}.{secrets.token_hex(4)}'
            try:
                dw = subprocess.run(['/usr/bin/defaults', 'write', defaults_domain, 'nonce', paste_nonce], capture_output=True, text=True)
                dr = subprocess.run(['/usr/bin/defaults', 'read', defaults_domain, 'nonce'], capture_output=True, text=True)
            except OSError as exc:
                raise Unsupported('Controller defaults unavailable; cannot verify cfprefsd separation', reason='host-defaults-failed') from exc
            if dw.returncode != 0 or dr.returncode != 0 or dr.stdout.strip() != paste_nonce:
                raise Unsupported('Controller defaults probe failed; cannot verify cfprefsd separation', reason='host-defaults-failed')

            try:
                host_lctl = subprocess.run(['/bin/launchctl', 'print', f'user/{os.getuid()}'], capture_output=True, text=True)
            except OSError as exc:
                raise Unsupported('Controller launchctl unavailable; cannot verify launchd separation', reason='host-launchd-failed') from exc
            if host_lctl.returncode != 0:
                raise Unsupported('Controller launchctl print failed; cannot verify launchd separation', reason='host-launchd-failed')

            with contextlib.ExitStack() as svc_stack:
                shared_sock = svc_stack.enter_context(_host_unix_service(USERS_SHARED_DIR / f'pd-svc-{os.getpid()}-{secrets.token_hex(3)}.sock'))
                os.chmod(shared_sock, 0o666)
                ctrl_sock = svc_stack.enter_context(_host_unix_service(control / 's.sock'))
                for sp in (shared_sock, ctrl_sock):
                    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as cli:
                        cli.settimeout(2)
                        cli.connect(str(sp))
                        if cli.recv(32) != b'HOST_SVC\n':
                            raise Unsupported('Host unix service probe did not answer controller', reason='host-service-failed')

                probes = [str(host_probe_file), str(ctrl_probe_file), str(shared_probe_file)]
                preflight_env = dict(env_vars)
                preflight_env.update({
                    'PACKDECK_PREFLIGHT_UID': str(self.uid),
                    'PACKDECK_PREFLIGHT_GID': str(self.gid),
                    'PACKDECK_PREFLIGHT_PORT1': str(int(port)),
                    'PACKDECK_PREFLIGHT_PORT2': str(int(port2)),
                    'PACKDECK_PREFLIGHT_EXT_HOST': PREFLIGHT_ADDRESS[0],
                    'PACKDECK_PREFLIGHT_EXT_PORT': str(PREFLIGHT_ADDRESS[1]),
                    'PACKDECK_PREFLIGHT_EXT_DNS': PREFLIGHT_NAME,
                    'PACKDECK_PASTEBOARD_HASH': paste_hash,
                    'PACKDECK_HOST_UID': str(os.getuid()),
                    'PACKDECK_HOST_DEFAULTS_DOMAIN': defaults_domain,
                    'PACKDECK_HOST_SERVICE_SOCKS': json.dumps([str(shared_sock), str(ctrl_sock)]),
                    'PACKDECK_PREFLIGHT_PROBES': json.dumps(probes),
                    'PACKDECK_PREFLIGHT_WRITE_PROBES': json.dumps(write_probes),
                    'PACKDECK_NON_LOOPBACK_TCP_TARGETS': json.dumps(non_loopback_tcp),
                    'PACKDECK_NON_LOOPBACK_UDP_TARGETS': json.dumps(non_loopback_udp),
                })
                cmd = [*self._trial_command_prefix(work, preflight_env), str(work / 'node/bin/node'), '-e', PREFLIGHT_SCRIPT]
                proc = subprocess.Popen(
                    cmd,
                    cwd=work / 'trial',
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                os.set_blocking(proc.stdout.fileno(), False)
                buf = ''
                deadline = time.monotonic() + PREFLIGHT_SECONDS
                ready = ''
                while time.monotonic() < deadline:
                    self._sample_processes()
                    if self._pflog_pcap and self._pflog_pcap.exists() and self._pflog_pcap.stat().st_size > MAX_TRACE_OUTPUT:
                        proc.kill()
                        proc.wait(timeout=5)
                        raise TraceError('pflog0 trace exceeded capture limit', reason='pflog-mismatch')
                    chunk = proc.stdout.read(4096)
                    if chunk:
                        buf += chunk
                        if len(buf) > 4096:
                            proc.kill()
                            proc.wait(timeout=5)
                            raise TraceError('Preflight stdout exceeded bound', reason='preflight-failed')
                        if '\n' in buf:
                            ready = buf.splitlines()[0].strip()
                            break
                    if proc.poll() is not None:
                        tail = proc.stdout.read(4096)
                        if tail:
                            buf += tail
                            if '\n' in buf:
                                ready = buf.splitlines()[0].strip()
                        break
                    time.sleep(0.05)
                match = re.fullmatch(r'READY (\d+)', ready)
                if not match:
                    proc.kill()
                    _, err = proc.communicate(timeout=5)
                    reason = _extract_preflight_reason(err, default='preflight-failed' if proc.returncode is not None else 'preflight-timeout')
                    raise Unsupported(f'Isolation preflight failed: {err[:1024].strip() or ready or proc.returncode}', reason=reason)
                inner_port = int(match[1])
                self._trial_probe_port = inner_port
                try:
                    with socket.create_connection(('127.0.0.1', inner_port), 2) as conn:
                        conn.close()
                    raise Unsupported('Host outside controller reached live trial loopback listener', reason='host-to-trial-reachable')
                except OSError as exc:
                    if exc.errno not in (errno.ECONNREFUSED, errno.EACCES, errno.EPERM):
                        raise Unsupported(f'Host-to-trial loopback probe inconclusive: {exc.errno}', reason='host-to-trial-reachable') from exc
                proc.stdin.close()
                try:
                    _, err = proc.communicate(timeout=15)
                except subprocess.TimeoutExpired as exc:
                    proc.kill()
                    with contextlib.suppress(subprocess.TimeoutExpired):
                        proc.wait(timeout=5)
                    raise Unsupported('Isolation preflight timed out on shutdown', reason='preflight-timeout') from exc
                if proc.returncode != 0:
                    raise Unsupported(f'Isolation preflight rejected boundary: {err[:1024].strip()}', reason=_extract_preflight_reason(err))
                host_pb = subprocess.run(['/usr/bin/pbpaste'], capture_output=True, text=True)
                if host_pb.returncode != 0 or host_pb.stdout != paste_nonce:
                    raise Unsupported('Trial modified or broke host pasteboard separation', reason='clipboard-exposed')
                if self._tcpdump is None or self._tcpdump.poll() is not None:
                    raise TraceError('tcpdump on pflog0 exited during preflight', reason='tcpdump-failed')
                return subprocess.CompletedProcess(cmd, 0, b'CHECK preflight\n', b'')
        finally:
            cleanup_errors = []
            if proc is not None and proc.poll() is None:
                _privileged(['kill', '-KILL', str(proc.pid)], check=False)
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    cleanup_errors.append(TraceError('Preflight child resisted termination during cleanup', reason='cleanup-failed'))
            if defaults_domain is not None:
                res = subprocess.run(['/usr/bin/defaults', 'delete', defaults_domain], capture_output=True, text=True)
                if res.returncode != 0:
                    chk = subprocess.run(['/usr/bin/defaults', 'read', defaults_domain, 'nonce'], capture_output=True, text=True)
                    if chk.returncode == 0 or 'does not exist' not in chk.stderr.lower():
                        cleanup_errors.append(TraceError('Failed to delete host defaults probe domain', reason='cleanup-failed'))
            if wrote_paste:
                res = subprocess.run(['/usr/bin/pbcopy'], input='', text=True, capture_output=True)
                if res.returncode != 0:
                    cleanup_errors.append(TraceError('Failed to clear host pasteboard probe', reason='cleanup-failed'))
            if host_probe_dir is not None:
                try:
                    if host_probe_dir.exists():
                        shutil.rmtree(host_probe_dir)
                except OSError as exc:
                    cleanup_errors.append(TraceError(f'Failed to remove host probe directory: {exc}', reason='cleanup-failed'))
                if host_probe_dir.exists():
                    cleanup_errors.append(TraceError('Host probe directory remained after cleanup', reason='cleanup-failed'))
            for probe_path in [ctrl_probe_file, shared_probe_file, *(Path(wp) for wp in write_probes)]:
                if probe_path is None:
                    continue
                try:
                    probe_path.unlink(missing_ok=True)
                except OSError as exc:
                    cleanup_errors.append(TraceError(f'Failed to remove probe file: {exc}', reason='cleanup-failed'))
                if probe_path.exists():
                    cleanup_errors.append(TraceError('Probe file remained after cleanup', reason='cleanup-failed'))
            _raise_with_cleanup(cleanup_errors)

    def run(self, work, mode, port, revision, *, extra_port=None):
        if mode != 'guards':
            raise Unsupported('macOS supports only standalone guards isolation probes before Packdeck workloads', reason='unsupported-mode')
        if extra_port is None:
            raise Unsupported('Second independent outside listener is required on macOS', reason='unsupported-mode')
        if self._pre_pf_nat and self._pre_pf_nat.strip():
            raise Unsupported('Host has active PF NAT/rdr rules; refusing to overwrite', reason='custom-pf-state')
        if any(line.strip() and not re.match(r'^com\.apple(?:/|$)', line.strip()) for line in (self._pre_pf_anchors or '').splitlines()):
            raise Unsupported('Host has custom PF anchors beyond /etc/pf.conf; refusing to overwrite', reason='custom-pf-state')
        if self._pre_pf_rules:
            for line in self._pre_pf_rules.splitlines():
                stripped = line.strip()
                if stripped and not re.match(r'^(?:scrub-anchor|anchor)\s+"com\.apple/\*"', stripped):
                    raise Unsupported('Host has custom PF filter rules beyond /etc/pf.conf; refusing to overwrite', reason='custom-pf-state')

        self._outside_port = int(port)
        self._outside_port_2 = int(extra_port)
        self._trial_probe_port = None
        self._host_ips = _host_non_loopback_ips()
        if not self._host_ips:
            raise Unsupported('No host non-loopback IPv4 interface address for non-loopback bind probe', reason='host-service-failed')
        self.prepare_tree(work)

        control = work / 'control'
        pf_file = control / 'pf.conf'
        pf_file.write_text(_pf_rules(self._pf_conf_backup, self.uid, port, mdns_uid=self._mdns_uid))
        pf_file.chmod(0o600)
        try:
            _privileged(['pfctl', '-n', '-f', str(pf_file)])
        except subprocess.CalledProcessError as exc:
            raise Unsupported('pf rules failed syntax validation', reason='pf-rules-invalid') from exc
        try:
            if not self._pflog_existed:
                _privileged(['ifconfig', 'pflog0', 'create'])
                self._pflog_created = True
            if not self._pflog_was_up:
                _privileged(['ifconfig', 'pflog0', 'up'])
                self._pflog_up_by_us = True
            _privileged(['dscacheutil', '-flushcache'], check=False)
            _privileged(['killall', '-HUP', 'mDNSResponder'], check=False)
            _privileged(['pfctl', '-f', str(pf_file)])
            self._pf_rules_loaded = True
            if not self._pre_pf_enabled:
                _privileged(['pfctl', '-e'])
                self._pf_enabled_by_us = True
            if 'Status: Enabled' not in _privileged(['pfctl', '-s', 'info']).stdout:
                raise Unsupported('pf firewall did not enter enabled state', reason='pf-enable-failed')
        except subprocess.CalledProcessError as exc:
            raise Unsupported('Failed to enable macOS PF firewall or pflog0 capture interface', reason='pf-enable-failed') from exc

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

        self._process_windows.clear()
        self._pflog_pcap = control / 'pflog.pcap'
        self._start_time = (datetime.now() - timedelta(seconds=1)).strftime('%Y-%m-%d %H:%M:%S')
        self._start_capture(self._pflog_pcap, control / 'tcpdump.err')
        self._sample_processes()
        return self._run_preflight(work, port, extra_port, env_vars, control)

    def contained(self, attempts=None):
        """Wait for probe workers to drain, run unified teardown, and judge pflog0 + mDNSResponder trace."""
        if self._tcpdump is None or self._tcpdump.poll() is not None:
            raise TraceError('tcpdump on pflog0 exited before worker drain', reason='tcpdump-failed')

        drain_deadline = time.monotonic() + 10
        remaining = []
        while True:
            self._sample_processes()
            remaining = self._non_baseline_trial_pids()
            if not remaining or time.monotonic() >= drain_deadline:
                break
            time.sleep(0.1)

        td_rc, td_err = self._teardown_workers_and_capture()
        end_time = (datetime.now() + timedelta(seconds=1)).strftime('%Y-%m-%d %H:%M:%S')
        self._judge_capture(
            self.work / 'control/pflog.pcap', td_rc, td_err, self._start_time, end_time,
            outside_port_2=self._outside_port_2,
            trial_probe_port=self._trial_probe_port,
            attempts=attempts,
        )
        if remaining:
            raise WorkerRemained('A trial process outlived the check', reason='worker-remained')
