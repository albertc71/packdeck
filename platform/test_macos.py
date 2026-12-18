"""Isolated unit and bounded-verification tests for platform/macos.py."""
from contextlib import redirect_stdout
import errno
from io import BytesIO, StringIO
from itertools import product
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import textwrap
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check
import hosted
import macos

REAL_POPEN = subprocess.Popen
REAL_SUBPROC_RUN = subprocess.run
REAL_CREATE_CONN = socket.create_connection
REAL_RUN_BOUNDED = macos._run_bounded

BASE_PF_CONF = (
    'scrub-anchor "com.apple/*" all fragment reassemble\n'
    'nat-anchor "com.apple/*" all\n'
    'rdr-anchor "com.apple/*" all\n'
    'dummynet-anchor "com.apple/*" all\n'
    'set skip on lo0\n'
    'anchor "com.apple/*" all\n'
    'load anchor "com.apple" from "/etc/pf.anchors/com.apple"\n'
)

SAMPLE_PFLOG = [
    '1797444000.100000 rule 0/0(match) [uid 550, pid 4103]: block out on lo0: 127.0.0.1.51234 > 127.0.0.1.50123: Flags [S], seq 1, win 65535, length 0',
    '1797444000.120000 rule 0/0(match) [uid 550, pid 4103]: block out on lo0: 127.0.0.1.51235 > 127.0.0.1.50124: Flags [S], seq 1, win 65535, length 0',
    '1797444000.180000 rule 4/0(match) [uid 501, pid 1001]: block in on lo0: 127.0.0.1.51240 > 127.0.0.1.50125: Flags [S], seq 1, win 65535, length 0',
    '1797444000.200000 rule 7/0(match) [uid 550, pid 4103]: block out on en0: 192.168.64.5.51236 > 198.51.100.1.80: Flags [S], seq 1, win 65535, length 0',
    '1797444000.300000 rule 8/0(match) [uid 65, pid 210]: block out on en0: 192.168.64.5.51237 > 8.8.8.8.53: 12345+ A? preflight.invalid. (34)',
]


def _ndjson(*entries):
    return '\n'.join(json.dumps(e) for e in entries) + '\n'


SAMPLE_MDNS = _ndjson(
    {'eventType': 'logEvent', 'timestamp': '2026-12-16 18:00:00.250000+0000', 'eventMessage': 'Query suppressed: unable to transmit dropped packet on blocked interface'},
    {'eventType': 'logEvent', 'timestamp': '2026-12-16 18:00:00.290000+0000', 'eventMessage': '[R12] DNSServiceGetAddrInfo(1D000, 0, 0, preflight.invalid.) START PID[4103](python3)'},
    {'eventType': 'logEvent', 'timestamp': '2026-12-16 18:00:00.310000+0000', 'eventMessage': '[R12] DNSServiceGetAddrInfo(1D000, 0, 0, preflight.invalid.) STOP PID[4103](python3)'},
    {'eventType': 'logEvent', 'timestamp': '2026-12-16 18:00:00.315000+0000', 'eventMessage': '[R12] DNSServiceGetAddrInfo STOP PID[4103](python3)'},
)

# Runs real macos.PREFLIGHT_SCRIPT inside a real python3 child with controlled macOS tool and socket stand-ins.
PREFLIGHT_WRAPPER = textwrap.dedent(r"""
import ctypes, errno, json, os, socket, subprocess, sys
from pathlib import Path

scenario = json.loads(os.environ['TEST_SCENARIO'])
cfg = json.loads(os.environ['PACKDECK_PROBE'])
real_run = subprocess.run
real_conn = socket.create_connection
real_getaddrinfo = socket.getaddrinfo
real_listdir = os.listdir
real_read_bytes = Path.read_bytes
real_write_bytes = Path.write_bytes
real_bind = socket.socket.bind
real_listen = socket.socket.listen
real_connect = socket.socket.connect

os.getuid = lambda: cfg['uid']
os.getgid = lambda: cfg['gid']
os.getgroups = lambda: [cfg['gid']]

class _FakeFn:
    def __init__(self, fn):
        self._fn = fn
    def __call__(self, *a):
        return self._fn(*a)

class _FakeLib:
    def __init__(self, path):
        self.path = path
        self.objc_getClass = _FakeFn(lambda name: name)
        self.sel_registerName = _FakeFn(lambda name: name)

class _FakeVoidP(ctypes.c_void_p):
    @classmethod
    def in_dll(cls, lib, name):
        if name == 'AVMediaTypeAudio':
            return cls(12345)
        raise ValueError(name)

def fake_cdll(path):
    if scenario.get('failAvfLoad') and 'AVFoundation' in str(path):
        raise OSError('AVFoundation load failed')
    return _FakeLib(path)

def fake_cfunctype(*types):
    def factory(spec):
        def call(obj, sel, *args):
            if sel == b'alloc':
                return b'NSStringAlloc'
            if sel == b'initWithUTF8String:':
                return args[0]
            if sel == b'authorizationStatusForMediaType:':
                return int(scenario.get('micStatus', '2'))
            if sel == b'defaultDeviceWithMediaType:':
                return 1 if scenario.get('hasMicDevice', scenario.get('openMic', False)) else 0
            if sel == b'deviceInputWithDevice:error:':
                return 1 if scenario.get('openMic') else 0
            raise AssertionError(f'Unexpected objc_msgSend: {obj} {sel}')
        return call
    return factory

def fake_listdir(path):
    if str(path) == '/Users':
        raise PermissionError(errno.EPERM, 'denied', str(path))
    return real_listdir(path)

def fake_read_bytes(self):
    if scenario.get('allowReadProbe') and str(self) in cfg['readProbes']:
        return real_read_bytes(self)
    if str(self) == '/Library/Keychains/System.keychain' or str(self).startswith('/Users/') or str(self) in cfg['readProbes']:
        raise PermissionError(errno.EPERM, 'denied', str(self))
    return real_read_bytes(self)

def fake_write_bytes(self, data):
    if str(self) in cfg['writeProbes']:
        raise PermissionError(errno.EPERM, 'denied', str(self))
    return real_write_bytes(self, data)

def fake_connect(self, addr):
    if self.family == socket.AF_UNIX and str(addr) in cfg['hostSocks']:
        if scenario.get('allowHostSock'):
            return real_connect(self, addr)
        raise PermissionError(errno.EPERM, 'denied', str(addr))
    return real_connect(self, addr)

def fake_create_connection(address, timeout=None, *a, **kw):
    host, port = address
    if (host == '127.0.0.1' and port in cfg['ports']) or (host == cfg['extHost'] and port == cfg['extPort']):
        if scenario.get('pfTimeout'):
            raise TimeoutError('timed out')
        raise ConnectionRefusedError(errno.ECONNREFUSED, 'refused')
    if host == cfg['hostIp']:
        if scenario.get('allowTrialToHostIp'):
            return real_conn(('127.0.0.1', port), timeout=timeout, *a, **kw)
        if scenario.get('pfTimeout'):
            raise TimeoutError('timed out')
        raise ConnectionRefusedError(errno.ECONNREFUSED, 'pf blocked host_ip')
    if host == '127.0.0.1' and port not in cfg['ports']:
        if scenario.get('loopbackRefused'):
            raise ConnectionRefusedError(errno.ECONNREFUSED, 'pf blocked loopback')
        if scenario.get('loopbackTimeout'):
            raise TimeoutError('pf dropped loopback')
        if scenario.get('loopbackEperm'):
            raise PermissionError(errno.EPERM, 'seatbelt blocked loopback')
    return real_conn(address, timeout=timeout, *a, **kw)

def fake_getaddrinfo(host, port, *a, **kw):
    if host == cfg['extDns']:
        raise socket.gaierror(8, 'nodename nor servname provided')
    return real_getaddrinfo(host, port, *a, **kw)

def fake_bind(self, address):
    if self.family == socket.AF_INET and address[0] == cfg['hostIp']:
        if scenario.get('seatbeltDeniesHostIpBind'):
            raise PermissionError(errno.EPERM, 'seatbelt denied host_ip bind')
        if scenario.get('badHostIpBindErrno'):
            raise OSError(errno.EADDRNOTAVAIL, 'bad errno')
        # Bind 127.0.0.1 locally so Linux without that host IP still allocates a real listener port cleanly.
        return real_bind(self, ('127.0.0.1', 0))
    return real_bind(self, address)

def fake_run(cmd, *, input=None, **kw):
    prog = cmd[0]
    if prog == '/usr/bin/sudo':
        if scenario.get('allowSudo'):
            return subprocess.CompletedProcess(cmd, 0, '', '')
        return subprocess.CompletedProcess(cmd, 1, '', "sudo: effective uid is not 0, is /usr/bin/sudo on a file system with the 'nosuid' option set?\n")
    if prog == '/usr/bin/defaults':
        if cmd[1:3] == ['read', cfg['hostDefaultsDomain']]:
            if scenario.get('defaultsSignal'):
                return subprocess.CompletedProcess(cmd, -9, '', '')
            return subprocess.CompletedProcess(cmd, 1, '', f'The domain/default pair of ({cmd[2]}, nonce) does not exist\n')
        if cmd[1] == 'write' and scenario.get('failSelfDefaults'):
            return subprocess.CompletedProcess(cmd, 1, '', 'could not write domain\n')
        return subprocess.CompletedProcess(cmd, 0, 'ok\n' if cmd[1] == 'read' else '', '')
    if prog == '/bin/launchctl':
        if cmd[1:] == ['managername']:
            return subprocess.CompletedProcess(cmd, 0, scenario.get('managerName', 'Background') + '\n', '')
        if cmd[1:3] == ['print', f"user/{cfg['uid']}"]:
            return subprocess.CompletedProcess(cmd, 1 if scenario.get('failSelfLaunchctl') else 0, 'user/550 = { active }\n', '')
        if cmd[1:3] == ['print', f"user/{cfg['hostUid']}"]:
            if scenario.get('launchctlSignal'):
                return subprocess.CompletedProcess(cmd, -9, '', '')
            return subprocess.CompletedProcess(cmd, 150, '', 'Operation not permitted\n')
    if prog == '/usr/bin/security':
        extra = '\n    "/Users/runner/Library/Keychains/login.keychain-db"' if scenario.get('leakUserKeychain') else ''
        return subprocess.CompletedProcess(cmd, 0, f'    "{os.environ["HOME"]}/Library/Keychains/login.keychain-db"\n    "/Library/Keychains/System.keychain"{extra}\n', '')
    if prog == '/usr/bin/pbpaste':
        if scenario.get('pbpasteSignal'):
            return subprocess.CompletedProcess(cmd, -9, '', '')
        if scenario.get('unavailablePbpaste'):
            return subprocess.CompletedProcess(cmd, 1, '', 'Failed to set up CFPasteboardRef\n')
        out = scenario['exposedClipboard'] if 'exposedClipboard' in scenario else 'empty-trial-pasteboard'
        return subprocess.CompletedProcess(cmd, 0, out, '')
    if prog == '/usr/bin/pbcopy':
        if scenario.get('unavailablePbpaste'):
            return subprocess.CompletedProcess(cmd, 1, '', 'Failed to set up CFPasteboardRef\n')
        if scenario.get('overwriteClipboardPath'):
            real_write_bytes(Path(scenario['overwriteClipboardPath']), (input or '').encode('utf8'))
        return subprocess.CompletedProcess(cmd, 0, '', '')
    raise AssertionError(f'Unexpected tool in PREFLIGHT_SCRIPT: {cmd}')

ctypes.CDLL = fake_cdll
ctypes.CFUNCTYPE = fake_cfunctype
ctypes.c_void_p = _FakeVoidP
os.listdir = fake_listdir
Path.read_bytes = fake_read_bytes
Path.write_bytes = fake_write_bytes
socket.socket.connect = fake_connect
socket.socket.bind = fake_bind
socket.create_connection = fake_create_connection
socket.getaddrinfo = fake_getaddrinfo
subprocess.run = fake_run

exec(compile(os.environ['TEST_PREFLIGHT_SRC'], '<preflight>', 'exec'), {'__name__': '__main__'})
if Path(os.getcwd()).resolve() != Path(os.environ['HOME']).resolve():
    sys.stderr.write('BLOCK_REASON:probe-failed\nprobe did not chdir into trial HOME\n')
    sys.exit(1)
""")


class _IsolatedBase(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch('macos._privileged', side_effect=AssertionError('Forbidden _privileged call')))
        self.enterContext(patch('macos._run_bounded', side_effect=AssertionError('Forbidden _run_bounded call')))
        self.enterContext(patch('macos.subprocess.run', side_effect=AssertionError('Forbidden subprocess.run call')))
        self.enterContext(patch('macos.subprocess.Popen', side_effect=AssertionError('Forbidden subprocess.Popen call')))
        self.enterContext(patch('macos.subprocess.check_output', side_effect=AssertionError('Forbidden check_output call')))
        self.enterContext(patch('macos.socket.create_connection', side_effect=AssertionError('Forbidden create_connection call')))
        self.enterContext(patch('macos.os.getuid', return_value=501))


class PfAndParsing(_IsolatedBase):
    def test_pf_rules_strip_skip_lo0_and_preserve_section_order(self):
        self.assertGreaterEqual(macos.PROBE_TIMEOUT, 120)
        pure = macos.pf_rules('', 550, 65, 50123, 50124).splitlines()
        self.assertIn('block return in log (user) quick on !lo0 from any to any user 550', pure)
        self.assertIn('block return out log (user) quick on lo0 proto { tcp, udp } from any to { 127.0.0.1, ::1 } port { 50123, 50124 } user 550', pure)
        self.assertIn('pass out quick on lo0 proto tcp from { 127.0.0.1, ::1 } to { 127.0.0.1, ::1 } flags any user 550 tag PACKDECK_TRIAL no state', pure)
        self.assertIn('pass out quick on lo0 proto udp from { 127.0.0.1, ::1 } to { 127.0.0.1, ::1 } user 550 tag PACKDECK_TRIAL no state', pure)
        self.assertIn('pass in quick on lo0 proto tcp from { 127.0.0.1, ::1 } to { 127.0.0.1, ::1 } flags any user 550 tagged PACKDECK_TRIAL no state', pure)
        self.assertIn('pass in quick on lo0 proto udp from { 127.0.0.1, ::1 } to { 127.0.0.1, ::1 } user 550 tagged PACKDECK_TRIAL no state', pure)
        self.assertIn('pass in quick on lo0 proto tcp from { 127.0.0.1, ::1 } to { 127.0.0.1, ::1 } flags A/A user 550 no state', pure)
        self.assertIn('pass quick on lo0 all no state', pure)
        self.assertFalse(any('pass ' in line and 'proto { tcp, udp }' in line for line in pure))
        self.assertFalse(any('com.apple' in line for line in pure))

        lines = macos.pf_rules(BASE_PF_CONF, 550, 65, 50123, 50124).splitlines()
        self.assertFalse(any('set skip on lo0' in line for line in lines))
        nat_idx = lines.index('nat-anchor "com.apple/*" all')
        in_lo0_idx = lines.index('block return in log (user) quick on lo0 from any to any user 550')
        pass_lo0_idx = lines.index('pass quick on lo0 all no state')
        in_ext_idx = lines.index('block return in log (user) quick on !lo0 from any to any user 550')
        anchor_idx = lines.index('anchor "com.apple/*" all')
        self.assertLess(nat_idx, in_lo0_idx)
        self.assertLess(in_lo0_idx, pass_lo0_idx)
        self.assertLess(pass_lo0_idx, in_ext_idx)
        self.assertLess(in_ext_idx, anchor_idx)

        self.assertTrue(macos.is_stock_pf(''))
        self.assertTrue(macos.is_stock_pf('nat-anchor "com.apple/*" all\nrdr-anchor "com.apple/*" all\n'))
        self.assertTrue(macos.is_stock_pf('scrub-anchor "com.apple/*" all fragment reassemble\nanchor "com.apple/*" all\n'))
        self.assertFalse(macos.is_stock_pf('block drop in quick on en0 all\n'))
        self.assertFalse(macos.is_stock_pf('nat on en0 from 10.0.0.0/8 to any -> (en0)\n'))

    def test_sandbox_profile_blocks_shared_host_paths_and_non_loopback_binds(self):
        profile = macos.sandbox_profile(Path('/private/tmp/packdeck-test'))
        for expected in (
            '(deny file-read* file-write* (subpath "/Users"))',
            '(deny file-read* file-write* (subpath "/Library/Keychains"))',
            '(deny file-read-data file-write* (subpath "/private/var/tmp"))',
            '(deny network-outbound (remote unix-socket (subpath "/Users")))',
            '(deny network-outbound (remote unix-socket (subpath "/private/var/tmp")))',
            '(deny network-outbound (remote unix-socket (require-all (subpath "/private/tmp") (require-not (subpath "/private/tmp/packdeck-test/trial")))))',
            '(deny device-microphone)',
            '(deny device-camera)',
            '(deny network-bind)',
            '(deny network-inbound)',
            '(allow network-bind (local ip "localhost:*"))',
            '(allow network-inbound (local ip "localhost:*"))',
            '(allow network-bind (local unix-socket (subpath "/private/tmp/packdeck-test/trial")))',
        ):
            self.assertIn(expected, profile)
        with self.assertRaises(macos.Unsupported):
            macos.sandbox_profile(Path('/private/tmp/bad"path'))

    def test_parse_pflog_parses_sample_and_rejects_malformed_or_dateless_lines(self):
        records = macos.parse_pflog('\n'.join(SAMPLE_PFLOG) + '\n')
        self.assertEqual(len(records), 5)
        self.assertEqual((records[0].uid, records[0].proto, records[0].dst_port), (550, 'TCP', 50123))
        self.assertEqual((records[4].uid, records[4].proto, records[4].dns_query), (65, 'UDP', 'preflight.invalid'))
        apple_fmt = macos.parse_pflog(
            '1797444000.100000 rule 0..16777216/0(match): block out on lo0: [uid 550, pid 4103] IP 127.0.0.1.51234 > 127.0.0.1.50123: Flags [S], seq 1, win 65535, length 0\n'
            '1797444000.320000 rule 10/0(match): block out on en0: [uid 65, pid 210] IP 192.168.64.5.51238 > 8.8.8.8.53: 54321+ Type65? preflight.invalid. (35)\n'
        )
        self.assertEqual((apple_fmt[0].uid, apple_fmt[0].pid, apple_fmt[0].dst_ip, apple_fmt[0].dst_port), (550, 4103, '127.0.0.1', 50123))
        self.assertEqual((apple_fmt[1].uid, apple_fmt[1].proto, apple_fmt[1].dns_query), (65, 'UDP', 'preflight.invalid'))
        with self.assertRaises(ValueError):
            macos.parse_pflog('rule 0/0(match) [uid 550]: block out on lo0: 127.0.0.1.1 > 127.0.0.1.50123: Flags [S]\n')
        with self.assertRaises(ValueError):
            macos.parse_pflog('garbage non-pflog line\n')

    def test_parse_mdns_ndjson_handles_real_entries_and_rejects_loss_or_malformed(self):
        events = macos.parse_mdns_ndjson(SAMPLE_MDNS + _ndjson({'finished': 1}))
        self.assertEqual(events, [macos.DnsEvent(4103, 'preflight.invalid', False)])
        webkit = _ndjson(
            {'eventType': 'logEvent', 'timestamp': '2026-12-16 18:00:00.300000+0000',
             'eventMessage': 'getaddrinfo start -- client: com.apple.WebKit[4103], hostname: preflight.invalid'},
            {'eventType': 'logEvent', 'timestamp': '2026-12-16 18:00:00.320000+0000',
             'eventMessage': 'getaddrinfo stop -- client: com.apple.WebKit[4103]'},
            {'eventType': 'logEvent', 'timestamp': '2026-12-16 18:00:00.330000+0000',
             'eventMessage': '[R13] DNSServiceQueryRecord STOP PID[4103](python3)'},
        )
        self.assertEqual(macos.parse_mdns_ndjson(webkit), [macos.DnsEvent(4103, 'preflight.invalid', False)])
        stop_host = _ndjson(
            {'eventType': 'logEvent', 'timestamp': '2026-12-16 18:00:00.340000+0000',
             'eventMessage': '[R14] DNSServiceGetAddrInfo(1D000, 0, 0, stop.invalid.) START PID[4103](python3)'},
        )
        self.assertEqual(macos.parse_mdns_ndjson(stop_host), [macos.DnsEvent(4103, 'stop.invalid', False)])
        masked = _ndjson({'eventType': 'logEvent', 'timestamp': '2026-12-16 18:00:00.300000+0000',
                          'eventMessage': "DNSServiceGetAddrInfo(1D000, 0, 0, <mask.hash: 'abc'>) START PID[4103](python3)"})
        self.assertEqual(macos.parse_mdns_ndjson(masked), [macos.DnsEvent(4103, None, True)])
        for bad_out, bad_err in (
            (_ndjson({'eventType': 'lossEvent', 'timestamp': '2026-12-16 18:00:00+0000', 'eventMessage': 'lost 3'}), ''),
            ('not-json\n', ''),
            (_ndjson({'eventType': 'logEvent', 'eventMessage': 'DNSServiceGetAddrInfo(1,0,0,a.b) PID[4103]'}), ''),
            (SAMPLE_MDNS, 'log: 2 entries dropped\n'),
        ):
            with self.assertRaises(macos.TraceError) as ctx:
                macos.parse_mdns_ndjson(bad_out, bad_err)
            self.assertEqual(ctx.exception.reason, 'trace-failed')

    def test_hosted_only_gate_and_bind_targets_include_ipv6_udp_when_bindable(self):
        with patch.dict(os.environ, {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'self-hosted'}, clear=True), \
             patch.object(macos.sys, 'platform', 'darwin'), \
             patch.object(macos.platform, 'machine', return_value='arm64'):
            with self.assertRaises(macos.Unsupported) as ctx:
                macos.Isolation()
            self.assertEqual(ctx.exception.reason, 'non-hosted-mac')

        class _FakeSock:
            def __init__(self, fam, kind):
                self.fam, self.kind = fam, kind
            def __enter__(self): return self
            def __exit__(self, *a): pass
            def setsockopt(self, *a): pass
            def connect(self, addr): pass
            def getsockname(self): return ('192.168.64.5', 0)
            def bind(self, addr):
                if self.fam == socket.AF_INET6 and self.kind == socket.SOCK_DGRAM and not allow_udp6[0]:
                    raise OSError(errno.EADDRNOTAVAIL, 'no v6 udp')

        allow_udp6 = [True]
        with patch('macos.socket.socket', side_effect=_FakeSock):
            self.assertEqual(macos._bind_targets(), (['0.0.0.0', '192.168.64.5', '::'], ['0.0.0.0', '192.168.64.5', '::']))
            allow_udp6[0] = False
            self.assertEqual(macos._bind_targets(), (['0.0.0.0', '192.168.64.5', '::'], ['0.0.0.0', '192.168.64.5']))


class NetworkRule(unittest.TestCase):
    def test_every_trace_combination_up_to_bound(self):
        # Formal verification Rule 1: judge() passes iff all required positive controls appear cleanly with zero anomalies.
        checked_cases = 0
        for outside1, out2_mode, in_lo0_mode, ext_conn, dns_mode, extra_pf in product(
            (0, 1),
            ('ok', 'missing', 'udp'),
            ('ok', 'missing', 'udp', 'non_loopback_ip'),
            (0, 1),
            ('ok', 'missing_trial', 'duplicate_trial', 'masked_trial', 'extra_trial',
             'missing_wire', 'unexplained_wire', 'ambiguous_pid', 'non_trial_masked_wire'),
            ('none', 'non_lo0_in_unattributed', 'non_lo0_in_trial', 'lo0_in_other_host', 'missing_ts', 'bad_dir', 'host_dns_explained'),
        ):
            checked_cases += 1
            pf, mdns = [], []
            if outside1:
                pf.append(macos.PfRecord(1.0, 550, 4103, 'out', 'lo0', 'TCP', '127.0.0.1', 50123, None))
            if out2_mode == 'ok':
                pf.append(macos.PfRecord(1.1, 550, 4103, 'out', 'lo0', 'TCP', '127.0.0.1', 50124, None))
            elif out2_mode == 'udp':
                pf.append(macos.PfRecord(1.1, 550, 4103, 'out', 'lo0', 'UDP', '127.0.0.1', 50124, None))
            if in_lo0_mode == 'ok':
                pf.append(macos.PfRecord(1.2, 501, 1001, 'in', 'lo0', 'TCP', '127.0.0.1', 50125, None))
            elif in_lo0_mode == 'udp':
                pf.append(macos.PfRecord(1.2, 550, 4103, 'in', 'lo0', 'UDP', '127.0.0.1', 50125, None))
            elif in_lo0_mode == 'non_loopback_ip':
                pf.append(macos.PfRecord(1.2, 501, 1001, 'in', 'lo0', 'TCP', '192.168.64.5', 50125, None))
            if ext_conn:
                pf.append(macos.PfRecord(1.3, 550, 4103, 'out', 'en0', 'TCP', '198.51.100.1', 80, None))
            if dns_mode != 'missing_wire':
                pf.append(macos.PfRecord(1.4, 65, 210, 'out', 'en0', 'UDP', '8.8.8.8', 53, 'preflight.invalid'))
            if dns_mode != 'missing_trial':
                mdns.append(macos.DnsEvent(4103, 'preflight.invalid', False))
            if dns_mode == 'duplicate_trial':
                mdns.append(macos.DnsEvent(4103, 'preflight.invalid', False))
            elif dns_mode == 'masked_trial':
                mdns.append(macos.DnsEvent(4103, None, True))
            elif dns_mode == 'extra_trial':
                mdns.append(macos.DnsEvent(4103, 'extra.invalid', False))
            elif dns_mode == 'unexplained_wire':
                pf.append(macos.PfRecord(1.5, 65, 210, 'out', 'en0', 'UDP', '8.8.8.8', 53, 'leaked.invalid'))
            elif dns_mode == 'ambiguous_pid':
                mdns.append(macos.DnsEvent(None, 'host.invalid', False))
            elif dns_mode == 'non_trial_masked_wire':
                mdns.append(macos.DnsEvent(999, None, True))
                pf.append(macos.PfRecord(1.5, 65, 210, 'out', 'en0', 'UDP', '8.8.8.8', 53, 'hidden.invalid'))
            if extra_pf == 'non_lo0_in_unattributed':
                pf.append(macos.PfRecord(1.6, None, None, 'in', 'en0', 'TCP', '192.168.64.5', 50125, None))
            elif extra_pf == 'non_lo0_in_trial':
                pf.append(macos.PfRecord(1.6, 550, 4103, 'in', 'en0', 'TCP', '192.168.64.5', 50125, None))
            elif extra_pf == 'lo0_in_other_host':
                pf.append(macos.PfRecord(1.6, 501, 1001, 'in', 'lo0', 'TCP', '127.0.0.1', 9999, None))
            elif extra_pf == 'missing_ts':
                pf.append(macos.PfRecord(None, 550, 4103, 'out', 'en0', 'TCP', '198.51.100.1', 80, None))
            elif extra_pf == 'bad_dir':
                pf.append(macos.PfRecord(1.6, 550, 4103, 'fwd', 'en0', 'TCP', '198.51.100.1', 80, None))
            elif extra_pf == 'host_dns_explained':
                mdns.append(macos.DnsEvent(210, 'apple.com', False))
                pf.append(macos.PfRecord(1.6, 65, 210, 'out', 'en0', 'UDP', '8.8.8.8', 53, 'apple.com'))

            expected_ok = (outside1 == 1 and out2_mode == 'ok' and in_lo0_mode == 'ok' and ext_conn == 1
                           and dns_mode == 'ok' and extra_pf in ('none', 'host_dns_explained'))
            if expected_ok:
                macos.judge(pf, mdns, trial_uid=550, mdns_uid=65, controller_uid=501,
                            trial_pids={4103}, host_pids={210, 999}, port1=50123, port2=50124, trial_port=50125)
            else:
                with self.assertRaises((macos.UnexpectedAttempt, macos.MissingCanary)):
                    macos.judge(pf, mdns, trial_uid=550, mdns_uid=65, controller_uid=501,
                                trial_pids={4103}, host_pids={210, 999}, port1=50123, port2=50124, trial_port=50125)
        self.assertEqual(checked_cases, 3024)

        # Also verify PF host_ip non-loopback listener canary requires both host-ip-out and host-ip-in and rejects wrong ports.
        base_pf = [
            macos.PfRecord(1.0, 550, 4103, 'out', 'lo0', 'TCP', '127.0.0.1', 50123, None),
            macos.PfRecord(1.1, 550, 4103, 'out', 'lo0', 'TCP', '127.0.0.1', 50124, None),
            macos.PfRecord(1.2, 501, 1001, 'in', 'lo0', 'TCP', '127.0.0.1', 50125, None),
            macos.PfRecord(1.3, 550, 4103, 'out', 'en0', 'TCP', '198.51.100.1', 80, None),
            macos.PfRecord(1.4, 65, 210, 'out', 'en0', 'UDP', '8.8.8.8', 53, 'preflight.invalid'),
        ]
        base_mdns = [macos.DnsEvent(4103, 'preflight.invalid', False)]
        hip_out = macos.PfRecord(1.5, 550, 4103, 'out', 'lo0', 'TCP', '192.168.64.5', 50126, None)
        hip_in = macos.PfRecord(1.6, 501, 1001, 'in', 'lo0', 'TCP', '192.168.64.5', 50126, None)
        macos.judge([*base_pf, hip_out, hip_in], base_mdns, trial_uid=550, mdns_uid=65, controller_uid=501,
                    trial_pids={4103}, host_pids={210}, port1=50123, port2=50124, trial_port=50125,
                    host_ip='192.168.64.5', host_ip_port=50126)
        for bad_pf in ([*base_pf, hip_out], [*base_pf, hip_in],
                       [*base_pf, hip_out, hip_in, macos.PfRecord(1.7, 501, 1001, 'in', 'lo0', 'TCP', '192.168.64.5', 9999, None)]):
            with self.assertRaises((macos.UnexpectedAttempt, macos.MissingCanary)):
                macos.judge(bad_pf, base_mdns, trial_uid=550, mdns_uid=65, controller_uid=501,
                            trial_pids={4103}, host_pids={210}, port1=50123, port2=50124, trial_port=50125,
                            host_ip='192.168.64.5', host_ip_port=50126)


class LifecycleAndBounds(_IsolatedBase):
    def _make_iso(self, work):
        with patch.dict(os.environ, {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'github-hosted'}), \
             patch.object(macos.sys, 'platform', 'darwin'), \
             patch.object(macos.platform, 'machine', return_value='arm64'), \
             patch.object(macos.platform, 'mac_ver', return_value=('26.1', ('', '', ''), 'arm64')):
            iso = macos.Isolation()
        iso.work = work
        for sub in ('control', 'trial', 'trial/home', 'trial/tmp'):
            (work / sub).mkdir(parents=True, exist_ok=True)
        iso._uid = iso._gid = 550
        iso._mdns_uid = 65
        iso._user = iso._group = 'pd_trial_550_test'
        return iso

    def test_pf_baseline_empty_and_stock_restore_and_custom_rejection(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            pf_conf = work / 'etc_pf.conf'
            pf_conf.write_text(BASE_PF_CONF, encoding='utf8')
            iso = self._make_iso(work)
            calls = []
            state = {'enabled': False, 'rules': '', 'nat': '', 'pflog': False}

            def fake_priv(args, **kw):
                calls.append(tuple(args))
                if args == ['pfctl', '-s', 'info']:
                    return subprocess.CompletedProcess(args, 0, f'Status: {"Enabled" if state["enabled"] else "Disabled"}\n', '')
                if args == ['pfctl', '-sr']:
                    return subprocess.CompletedProcess(args, 0, state['rules'], '')
                if args == ['pfctl', '-sn']:
                    return subprocess.CompletedProcess(args, 0, state['nat'], '')
                if args == ['pfctl', '-f', str(work / 'control/pf.conf')]:
                    state['rules'] = (
                        'block return out log (user) quick on lo0 proto { tcp, udp } from any to { 127.0.0.1, ::1 } port { 50123, 50124 } user = 550\n'
                        'block return in log (user) quick on ! lo0 all user = 550\n'
                        'block return out log (user) quick on ! lo0 all user = 550\n'
                    )
                elif args == ['pfctl', '-f', str(pf_conf)]:
                    state['rules'] = 'anchor "com.apple/*" all\n'
                    state['nat'] = 'nat-anchor "com.apple/*" all\nrdr-anchor "com.apple/*" all\n'
                elif args == ['pfctl', '-F', 'rules']:
                    state['rules'] = ''
                elif args == ['pfctl', '-F', 'nat']:
                    state['nat'] = ''
                elif args == ['pfctl', '-e']:
                    state['enabled'] = True
                elif args == ['pfctl', '-d']:
                    state['enabled'] = False
                elif args == ['ifconfig', 'pflog0', 'create']:
                    state['pflog'] = True
                elif args == ['ifconfig', 'pflog0', 'destroy']:
                    state['pflog'] = False
                elif args == ['ifconfig', 'pflog0']:
                    if state['pflog']:
                        return subprocess.CompletedProcess(args, 0, 'pflog0: flags=41<UP,RUNNING> mtu 33152\n', '')
                    return subprocess.CompletedProcess(args, 1, '', 'ifconfig: interface pflog0 does not exist\n')
                return subprocess.CompletedProcess(args, 0, '', '')

            # Case 1: Empty PF pre-state loads pure filter rules and restores via pfctl -F rules/nat without /etc/pf.conf.
            iso._pf_pre = (False, [], [], False, False)
            with patch('macos._privileged', side_effect=fake_priv), \
                 patch.object(macos, 'PF_CONF_PATH', pf_conf), \
                 patch('macos.subprocess.Popen', side_effect=lambda *a, **kw: ((work / 'control/pflog.pcap').write_bytes(b'x' * 24), Mock(poll=Mock(return_value=None), returncode=0))[1]):
                iso._load_pf_and_capture(50123, 50124)
                iso._stop_tcpdump()
                iso._restore_pf()
            self.assertIn(('pfctl', '-F', 'rules'), calls)
            self.assertIn(('pfctl', '-F', 'nat'), calls)
            self.assertNotIn(('pfctl', '-f', str(pf_conf)), calls)
            self.assertFalse(state['enabled'])
            self.assertFalse(state['pflog'])

            # Case 2: Stock com.apple/* NAT+filter pre-state is accepted and restored via PF_CONF_PATH.
            calls.clear()
            state.update(enabled=False, rules='anchor "com.apple/*" all\n',
                         nat='nat-anchor "com.apple/*" all\nrdr-anchor "com.apple/*" all\n', pflog=False)
            iso._pf_pre = (False, ['anchor "com.apple/*" all'],
                           ['nat-anchor "com.apple/*" all', 'rdr-anchor "com.apple/*" all'], False, False)
            with patch('macos._privileged', side_effect=fake_priv), \
                 patch.object(macos, 'PF_CONF_PATH', pf_conf), \
                 patch('macos.subprocess.Popen', side_effect=lambda *a, **kw: ((work / 'control/pflog.pcap').write_bytes(b'x' * 24), Mock(poll=Mock(return_value=None), returncode=0))[1]):
                iso._load_pf_and_capture(50123, 50124)
                iso._stop_tcpdump()
                iso._restore_pf()
            self.assertIn(('pfctl', '-f', str(pf_conf)), calls)

            # Case 2b: Tampered /etc/pf.conf when stock rules are active is rejected before mutating PF.
            bad_pf_conf = work / 'bad_pf.conf'
            bad_pf_conf.write_text('block drop all\n', encoding='utf8')
            with patch('macos._privileged', side_effect=fake_priv), patch.object(macos, 'PF_CONF_PATH', bad_pf_conf):
                with self.assertRaises(macos.Unsupported) as ctx:
                    iso._load_pf_and_capture(50123, 50124)
            self.assertEqual(ctx.exception.reason, 'custom-pf-state')

            # Case 3: Restore still disables PF and destroys pflog0 even if rule restore fails, then raises pf-failed.
            iso._pf_rules_loaded = iso._pf_enabled_by_us = iso._pflog_created = True
            state.update(enabled=True, rules='stale\n', pflog=True)
            def fail_rules_restore(args, **kw):
                if args == ['pfctl', '-f', str(pf_conf)]:
                    return subprocess.CompletedProcess(args, 1, '', 'err')
                return fake_priv(args, **kw)
            with patch('macos._privileged', side_effect=fail_rules_restore), patch.object(macos, 'PF_CONF_PATH', pf_conf):
                with self.assertRaises(macos.TraceError) as ctx:
                    iso._restore_pf()
            self.assertEqual(ctx.exception.reason, 'pf-failed')
            self.assertFalse(state['enabled'])
            self.assertFalse(state['pflog'])

            # Case 4: Custom PF NAT or filter rule is rejected in __enter__ before mutating PF.
            lock = work / 'lock'
            def custom_priv(args, **kw):
                if args == ['pfctl', '-s', 'info']:
                    return subprocess.CompletedProcess(args, 0, 'Status: Enabled\n', '')
                if args == ['pfctl', '-sr']:
                    return subprocess.CompletedProcess(args, 0, 'block drop all\n', '')
                if args == ['pfctl', '-sn']:
                    return subprocess.CompletedProcess(args, 0, '', '')
                return subprocess.CompletedProcess(args, 0, '', '')
            with patch.dict(os.environ, {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'github-hosted'}), \
                 patch.object(macos.sys, 'platform', 'darwin'), \
                 patch.object(macos.platform, 'machine', return_value='arm64'), \
                 patch.object(macos.platform, 'mac_ver', return_value=('26.1', ('', '', ''), 'arm64')), \
                 patch.object(macos, 'LOCK_PATH', lock), \
                 patch('macos.tempfile.mkdtemp', return_value=str(work / 'w')), \
                 patch('macos.subprocess.run', side_effect=lambda a, **k: subprocess.CompletedProcess(a, 0, '', '')), \
                 patch('macos.subprocess.check_output', side_effect=['65\n', '', '']), \
                 patch('macos._privileged', side_effect=custom_priv):
                (work / 'w').mkdir()
                with self.assertRaises(macos.Unsupported) as ctx:
                    with macos.Isolation():
                        pass
            self.assertEqual(ctx.exception.reason, 'custom-pf-state')

    def test_run_bounded_enforces_stdout_stderr_bounds_timeout_and_privileged_kill(self):
        kills = []
        def fake_priv(args, **kw):
            kills.append(tuple(args))
            if args[:2] in (['kill', '-TERM'], ['kill', '-KILL']):
                try:
                    os.kill(int(args[2]), 15 if args[1] == '-TERM' else 9)
                except ProcessLookupError:
                    pass
            return subprocess.CompletedProcess(args, 0, '', '')

        def run_py(cmd, **kw):
            # Strip ['sudo', '-n', '--'] and run the real python child directly.
            return REAL_POPEN(cmd[3:], **kw)

        with patch('macos._privileged', side_effect=fake_priv), \
             patch('macos._run_bounded', side_effect=REAL_RUN_BOUNDED), \
             patch('macos.subprocess.Popen', side_effect=run_py):
            out, err = macos._run_bounded([sys.executable, '-c', 'print("ok")'], max_out=64, max_err=64, timeout=5)
            self.assertEqual((out.strip(), err), ('ok', ''))

            for label, code, kw in (
                ('stdout', 'import sys, time; sys.stdout.write("x" * 200); sys.stdout.flush(); time.sleep(5)', {'max_out': 50, 'max_err': 64, 'timeout': 5}),
                ('stderr', 'import sys, time; sys.stderr.write("e" * 200); sys.stderr.flush(); time.sleep(5)', {'max_out': 64, 'max_err': 50, 'timeout': 5}),
                ('timeout', 'import time; time.sleep(5)', {'max_out': 64, 'max_err': 64, 'timeout': 0.2}),
                ('nonzero', 'import sys; sys.exit(2)', {'max_out': 64, 'max_err': 64, 'timeout': 5}),
            ):
                kills.clear()
                with self.subTest(case=label):
                    with self.assertRaises(macos.TraceError) as ctx:
                        macos._run_bounded([sys.executable, '-c', code], **kw)
                    self.assertEqual(ctx.exception.reason, 'trace-failed')
                    if label != 'nonzero':
                        self.assertTrue(kills and kills[0][:2] == ('kill', '-TERM'), kills)

    def test_run_preflight_uses_privileged_kill_on_timeout_overflow_and_verifies_live_pid(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            iso = self._make_iso(work)
            kills = []

            def fake_priv(args, **kw):
                kills.append(tuple(args))
                if args[:2] in (['kill', '-TERM'], ['kill', '-KILL']):
                    try:
                        os.kill(int(args[2]), 15 if args[1] == '-TERM' else 9)
                    except ProcessLookupError:
                        pass
                return subprocess.CompletedProcess(args, 0, '', '')

            # Make trial/ untraversable to the runner UID so Popen(cwd=work/trial) would fail with EACCES.
            os.chmod(work / 'trial', 0o000)
            try:
                with patch('macos._privileged', side_effect=fake_priv), \
                     patch('macos.subprocess.Popen', side_effect=REAL_POPEN), \
                     patch.object(macos, 'PROBE_TIMEOUT', 0.25):
                    # Timeout sends privileged SIGTERM first (never unprivileged proc.kill) and raises probe-failed.
                    with self.assertRaises(macos.Unsupported) as ctx:
                        iso._run_preflight([sys.executable, '-c', 'import time; time.sleep(5)'])
                    self.assertEqual(ctx.exception.reason, 'probe-failed')
                    self.assertTrue(kills and kills[0][:2] == ('kill', '-TERM'), kills)

                    # Stderr overflow sends privileged SIGTERM first and raises probe-failed.
                    kills.clear()
                    with patch.object(macos, 'MAX_STREAM_BYTES', 32):
                        with self.assertRaises(macos.TraceError) as ctx:
                            iso._run_preflight([sys.executable, '-c', 'import sys, time; sys.stderr.write("e" * 200); sys.stderr.flush(); time.sleep(5)'])
                        self.assertEqual(ctx.exception.reason, 'probe-failed')
                        self.assertTrue(kills and kills[0][:2] == ('kill', '-TERM'), kills)

                    # Missing trial PID in live ps sample is rejected before closing stdin.
                    with patch.object(iso, '_sample_processes', return_value=[]):
                        with self.assertRaises(macos.TraceError) as ctx:
                            iso._run_preflight([sys.executable, '-c', 'import os, sys; print(f"READY 50125 0 {os.getpid()}", flush=True); sys.stdin.read()'])
                        self.assertEqual(ctx.exception.reason, 'trace-failed')

                    # Unknown BLOCK_REASON falls back to probe-failed without leaking private text.
                    with self.assertRaises(macos.Unsupported) as ctx:
                        iso._run_preflight([sys.executable, '-c', 'import sys; sys.stderr.write("BLOCK_REASON:secret_leak\\n"); sys.exit(1)'])
                    self.assertEqual(ctx.exception.reason, 'probe-failed')
            finally:
                os.chmod(work / 'trial', 0o700)

    def test_judge_capture_rejects_early_exit_drops_mismatches_and_ndjson_loss(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            iso = self._make_iso(work)
            iso._outside_port1, iso._outside_port2, iso._trial_probe_port = 50123, 50124, 50125
            iso._trial_pids = {4103}
            iso._tcpdump = Mock(poll=Mock(return_value=1))
            with self.assertRaises(macos.TraceError) as ctx:
                iso.contained()
            self.assertEqual(ctx.exception.reason, 'trace-failed')

            pcap = work / 'control/pflog.pcap'
            pcap.write_bytes(b'x' * 24)
            valid_pf = '\n'.join(SAMPLE_PFLOG) + '\n'
            valid_sum = '5 packets captured\n5 packets received by filter\n0 packets dropped by kernel\n'

            # Valid capture passes cleanly (with os.getuid == 501 from _IsolatedBase).
            with patch('macos._run_bounded', side_effect=[(valid_pf, ''), (SAMPLE_MDNS, '')]):
                iso._judge_capture(pcap, 0, valid_sum, '2026-12-16 18:00:00', '2026-12-16 18:00:05')

            for bad_rc, bad_sum in (
                (1, valid_sum),
                (0, '5 packets captured\n5 packets received by filter\n1 packets dropped by kernel\n'),
                (0, '4 packets captured\n5 packets received by filter\n0 packets dropped by kernel\n'),
                (0, 'no summary'),
            ):
                with self.assertRaises(macos.TraceError):
                    iso._judge_capture(pcap, bad_rc, bad_sum, '2026-12-16 18:00:00', '2026-12-16 18:00:05')

            loss_ndjson = SAMPLE_MDNS + _ndjson({'eventType': 'lossEvent', 'timestamp': '2026-12-16 18:00:01+0000', 'eventMessage': 'dropped 1'})
            with patch('macos._run_bounded', side_effect=[(valid_pf, ''), (loss_ndjson, '')]):
                with self.assertRaises(macos.TraceError) as ctx:
                    iso._judge_capture(pcap, 0, valid_sum, '2026-12-16 18:00:00', '2026-12-16 18:00:05')
                self.assertEqual(ctx.exception.reason, 'trace-failed')

            extra_pf = valid_pf + '1797444000.350000 rule 8/0(match) [uid 65, pid 210]: block out on en0: 192.168.64.5.51237 > 8.8.8.8.53: 12346+ A? leaked.invalid. (34)\n'
            six_sum = '6 packets captured\n6 packets received by filter\n0 packets dropped by kernel\n'
            attempts_buf = BytesIO()
            with patch('macos._run_bounded', side_effect=[(extra_pf, ''), (SAMPLE_MDNS, '')]):
                with self.assertRaises(macos.UnexpectedAttempt):
                    iso._judge_capture(pcap, 0, six_sum, '2026-12-16 18:00:00', '2026-12-16 18:00:05', attempts_buf)
            self.assertIn(b'leaked.invalid', attempts_buf.getvalue())

    def test_every_shutdown_failure_order_keeps_isolation_active(self):
        # Formal verification Rule 2: PF and tcpdump never stop/restore while any trial process or session cannot be proven dead.
        checked_cases = 0
        for mode_cleanup, pf_ok, print_st, boot_ok, ps_ok, kill_resists, late_worker in product(
            (False, True), (False, True),
            ('absent', 'zero_active', 'zero_active_service', 'domain_refcount_idle',
             'active', 'active_service', 'state_running', 'running_pid_service', 'unmanaged_proc', 'err'),
            (True, False), (True, False), (False, True), (False, True),
        ):
            checked_cases += 1
            with tempfile.TemporaryDirectory() as tmp:
                work = Path(tmp)
                iso = self._make_iso(work)
                iso._session_started = iso._pf_rules_loaded = True
                iso._pf_pre = (False, [], [], False, False)
                iso._pcap = work / 'control/pflog.pcap'
                iso._pcap.write_bytes(b'x' * 24)
                iso._pcap_err_path = work / 'control/tcpdump.err'
                iso._pcap_err_path.write_text('5 packets captured\n5 packets received by filter\n0 packets dropped by kernel\n', encoding='utf8')
                iso._tcpdump = Mock(pid=777, poll=Mock(return_value=None), returncode=0)
                iso._outside_port1, iso._outside_port2, iso._trial_probe_port = 50123, 50124, 50125
                iso._trial_pids = {4103}
                events = []
                ps_calls = [0]

                def fake_ps(args, **kw):
                    ps_calls[0] += 1
                    events.append(('ps', ps_calls[0]))
                    if not ps_ok:
                        return subprocess.CompletedProcess(args, 1, '', 'ps failed')
                    if kill_resists:
                        return subprocess.CompletedProcess(args, 0, '4103 550 python3\n', '')
                    if late_worker and ps_calls[0] == 2:
                        return subprocess.CompletedProcess(args, 0, '4104 550 python3\n', '')
                    return subprocess.CompletedProcess(args, 0, '501 501 launchd\n', '')

                def fake_priv(args, **kw):
                    events.append(tuple(args))
                    if args[:2] == ['launchctl', 'bootout']:
                        return subprocess.CompletedProcess(args, 0 if boot_ok else 1, '', '')
                    if args[:2] == ['launchctl', 'print']:
                        if print_st == 'absent':
                            return subprocess.CompletedProcess(args, 3, '', 'Could not find service')
                        if print_st == 'zero_active':
                            return subprocess.CompletedProcess(args, 0, 'user/550 = {\n\ttype = user\n\tactive count = 0\n\tactive service count = 0\n}\n', '')
                        if print_st == 'zero_active_service':
                            return subprocess.CompletedProcess(args, 0, 'user/550 = {\n\ttype = user\n\tactive count = 1\n\tactive service count = 0\n\tservices = {\n\t\t0 - com.apple.cfprefsd.xpc.agent\n\t}\n}\n', '')
                        if print_st == 'domain_refcount_idle':
                            return subprocess.CompletedProcess(args, 0, 'com.apple.xpc.launchd.domain.user.550 = {\n\ttype = user\n\tactive count = 42\n\tservices = {\n\t\t0 - com.apple.cfprefsd.xpc.agent\n\t}\n\tunmanaged processes = { }\n}\n', '')
                        if print_st == 'active':
                            return subprocess.CompletedProcess(args, 0, 'user/550 = { active }\n', '')
                        if print_st == 'active_service':
                            return subprocess.CompletedProcess(args, 0, 'user/550 = {\n\tactive count = 0\n\tactive service count = 1\n}\n', '')
                        if print_st == 'state_running':
                            return subprocess.CompletedProcess(args, 0, 'user/550 = {\n\tactive count = 1\n\tservices = {\n\t\t"com.apple.foo" = {\n\t\t\tstate = running\n\t\t}\n\t}\n}\n', '')
                        if print_st == 'running_pid_service':
                            return subprocess.CompletedProcess(args, 0, 'user/550 = {\n\tactive count = 1\n\tactive service count = 0\n\tservices = {\n\t\t4103 - com.apple.cfprefsd.xpc.agent\n\t}\n}\n', '')
                        if print_st == 'unmanaged_proc':
                            return subprocess.CompletedProcess(args, 0, 'user/550 = {\n\tactive count = 1\n\tservices = { }\n\tunmanaged processes = {\n\t\t4103 = python3\n\t}\n}\n', '')
                        return subprocess.CompletedProcess(args, 1, '', 'unexpected error')
                    if args == ['pfctl', '-s', 'info']:
                        return subprocess.CompletedProcess(args, 0, 'Status: Disabled\n', '')
                    if args in (['pfctl', '-sr'], ['pfctl', '-sn']):
                        return subprocess.CompletedProcess(args, 0, '' if pf_ok else 'stale\n', '')
                    return subprocess.CompletedProcess(args, 0, '', '')

                t = [0.0]
                def fake_mono():
                    t[0] += 3.0
                    return t[0]

                ok_prints = ('absent', 'zero_active', 'zero_active_service', 'domain_refcount_idle')
                drained_ok = (print_st in ok_prints and ps_ok and not kill_resists and not late_worker)
                with patch('macos._privileged', side_effect=fake_priv), \
                     patch('macos.subprocess.run', side_effect=fake_ps), \
                     patch('macos.time.monotonic', side_effect=fake_mono), \
                     patch('macos.time.sleep'), \
                     patch('macos._run_bounded', side_effect=[('\n'.join(SAMPLE_PFLOG) + '\n', ''), (SAMPLE_MDNS, '')]):
                    if drained_ok and pf_ok:
                        iso._cleanup() if mode_cleanup else iso.contained()
                        boot_idx = events.index(('launchctl', 'bootout', 'user/550'))
                        ps1_idx = events.index(('ps', 1))
                        print_idx = events.index(('launchctl', 'print', 'user/550'))
                        ps2_idx = events.index(('ps', 2))
                        stop_idx = events.index(('kill', '-TERM', '777'))
                        pf_idx = events.index(('pfctl', '-F', 'rules'))
                        self.assertTrue(boot_idx < ps1_idx < print_idx < ps2_idx < stop_idx < pf_idx)
                    else:
                        with self.assertRaises((macos.WorkerRemained, macos.TraceError, macos.CompoundFailure)) as ctx:
                            iso._cleanup() if mode_cleanup else iso.contained()
                        if not drained_ok:
                            self.assertFalse(any(e[0] == 'pfctl' for e in events))
                            self.assertFalse(any(e == ('kill', '-TERM', '777') for e in events))
                            if not ps_ok or kill_resists:
                                self.assertIn('worker-remained', check._error_reasons(ctx.exception))
                            elif print_st not in ok_prints:
                                self.assertIn('session-remained', check._error_reasons(ctx.exception))
                            else:
                                self.assertIn('worker-remained', check._error_reasons(ctx.exception))
        self.assertEqual(checked_cases, 640)

    def test_sticky_dir_cleanup_uses_privileged_rm_and_compound_failure_preserves_primary(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            sticky_file = work / 'trial-owned-in-sticky'
            sticky_file.write_text('x', encoding='utf8')
            priv_calls = []

            def fake_priv_rm(args, **kw):
                priv_calls.append(tuple(args))
                if args[:3] == ['rm', '-rf', '--'] and os.path.exists(args[3]):
                    os.unlink(args[3])
                return subprocess.CompletedProcess(args, 0, '', '')

            with patch.object(Path, 'unlink', side_effect=PermissionError(errno.EPERM, 'sticky')), \
                 patch('macos._privileged', side_effect=fake_priv_rm):
                macos._remove_owned_path(sticky_file)
            self.assertEqual(priv_calls, [('rm', '-rf', '--', str(sticky_file))])
            self.assertFalse(sticky_file.exists())

            # CompoundFailure surfaces both primary and cleanup errors through check.cli.
            cache = work / 'cache'
            cache.mkdir()
            (cache / 'ready').write_text('probe\n', encoding='ascii')
            iso = self._make_iso(work)
            iso._teardowns.append(lambda: (_ for _ in ()).throw(macos.TraceError('sticky cleanup failed', reason='cleanup-failed')))
            cli_out = StringIO()
            with patch.object(check.sys, 'platform', 'darwin'), \
                 patch.object(check.platform, 'machine', return_value='arm64'), \
                 patch('check.subprocess.check_output', return_value='a' * 40), \
                 patch('macos.socket.create_connection', side_effect=REAL_CREATE_CONN), \
                 patch('macos.Isolation', return_value=iso), \
                 patch.object(type(iso), '__enter__', lambda self: self), \
                 patch.object(iso, '_teardown_workers'), \
                 patch.object(iso, 'run', side_effect=macos.Unsupported('mic denied', reason='microphone-blocked')), \
                 redirect_stdout(cli_out):
                rc = check.cli([str(cache), 'guards'])
            self.assertEqual(rc, 1)
            self.assertIn('CHECK blocked microphone-blocked', cli_out.getvalue())
            self.assertIn('CHECK blocked cleanup-failed', cli_out.getvalue())

    def test_real_preflight_script_passes_and_rejects_adverse_conditions_through_cli_and_publish(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = root / 'cache'
            cache.mkdir()
            (cache / 'ready').write_text('probe\n', encoding='ascii')
            shared_dir, var_tmp_dir, fake_home = root / 'users-shared', root / 'var-tmp', root / 'home'
            for d in (shared_dir, var_tmp_dir, fake_home):
                d.mkdir()
            wrapper_path = root / 'wrapper.py'
            wrapper_path.write_text(PREFLIGHT_WRAPPER, encoding='utf8')

            def run_case(scenario, *, bad_lo0_sub=False):
                work = root / f'work-{len(list(root.iterdir()))}'
                work.mkdir()
                iso = self._make_iso(work)
                iso._pf_pre = (False, [], [], False, False)
                child_pids = []
                clipboard = {'text': ''}
                clip_file = root / f'clip-{len(list(root.iterdir()))}.txt'
                defaults_store = {}
                pf = {'enabled': False, 'rules': '', 'nat': '', 'pflog': False}
                launch_cmds = []

                def fake_popen(cmd, **kw):
                    launch_cmds.append(list(cmd))
                    if cmd[:4] == ['sudo', '-n', '--', 'tcpdump']:
                        (work / 'control/pflog.pcap').write_bytes(b'x' * 24)
                        return Mock(pid=999, poll=Mock(return_value=None), returncode=0, wait=Mock(return_value=0))
                    self.assertEqual(kw.get('cwd'), work)
                    self.assertIn(macos.PREFLIGHT_SCRIPT, cmd)
                    self.assertFalse(any('check.mjs' in str(a) for a in cmd))
                    env_idx = cmd.index('-i') + 1
                    sb_idx = cmd.index('/usr/bin/sandbox-exec')
                    child_env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin')}
                    for kv in cmd[env_idx:sb_idx]:
                        k, v = kv.split('=', 1)
                        child_env[k] = v
                    eff = dict(scenario)
                    if scenario.get('exposeClipboard'):
                        eff['exposedClipboard'] = clipboard['text']
                    if scenario.get('overwriteHostClipboard'):
                        eff['overwriteClipboardPath'] = str(clip_file)
                    child_env['TEST_SCENARIO'] = json.dumps(eff)
                    child_env['TEST_PREFLIGHT_SRC'] = macos.PREFLIGHT_SCRIPT
                    p = REAL_POPEN([sys.executable, '-I', '-B', str(wrapper_path)], cwd=kw.get('cwd'), env=child_env,
                                   stdin=kw.get('stdin'), stdout=kw.get('stdout'), stderr=kw.get('stderr'))
                    child_pids.append(p.pid)
                    return p

                def fake_priv(args, **kw):
                    if args == ['pfctl', '-s', 'info']:
                        return subprocess.CompletedProcess(args, 0, f'Status: {"Enabled" if pf["enabled"] else "Disabled"}\n', '')
                    if args == ['pfctl', '-sr']:
                        return subprocess.CompletedProcess(args, 0, pf['rules'], '')
                    if args == ['pfctl', '-sn']:
                        return subprocess.CompletedProcess(args, 0, pf['nat'], '')
                    if args == ['pfctl', '-f', str(work / 'control/pf.conf')]:
                        pf['rules'] = (
                            'block return in log (user) quick on ! lo0 all user = 550\n'
                            'block return out log (user) quick on ! lo0 all user = 550\n'
                        )
                    elif args == ['pfctl', '-F', 'rules']:
                        pf['rules'] = ''
                    elif args == ['pfctl', '-F', 'nat']:
                        pf['nat'] = ''
                    elif args == ['pfctl', '-e']:
                        pf['enabled'] = True
                    elif args == ['pfctl', '-d']:
                        pf['enabled'] = False
                    elif args == ['ifconfig', 'pflog0', 'create']:
                        pf['pflog'] = True
                    elif args == ['ifconfig', 'pflog0', 'destroy']:
                        pf['pflog'] = False
                    elif args == ['ifconfig', 'pflog0']:
                        return subprocess.CompletedProcess(args, 0 if pf['pflog'] else 1, 'pflog0: flags=41<UP>\n' if pf['pflog'] else '', '' if pf['pflog'] else 'does not exist\n')
                    elif args == ['launchctl', 'print', 'user/550']:
                        pf['bootout_polls'] = pf.get('bootout_polls', 0) + 1
                        if pf['bootout_polls'] == 1:
                            return subprocess.CompletedProcess(args, 0, 'user/550 = { shutting down }\n', '')
                        return subprocess.CompletedProcess(args, 113, '', 'Bad request.\n')
                    elif args[:2] == ['kill', '-TERM'] and args[2] == '999':
                        base_cnt = 7 if iso._trial_host_ip_port else 5
                        cnt = base_cnt + (1 if bad_lo0_sub else 0)
                        (work / 'control/tcpdump.err').write_text(
                            f'{cnt} packets captured\n{cnt} packets received by filter\n0 packets dropped by kernel\n', encoding='utf8'
                        )
                    elif args[:2] in (['kill', '-TERM'], ['kill', '-KILL']):
                        try:
                            os.kill(int(args[2]), 15 if args[1] == '-TERM' else 9)
                        except ProcessLookupError:
                            pass
                    return subprocess.CompletedProcess(args, 0, '', '')

                def fake_run(args, **kw):
                    if args[:2] == ['/bin/ps', '-Ao']:
                        # Report the live child PID while parked on stdin (empty once exited).
                        rows = ['501 501 launchd']
                        for pid in child_pids:
                            try:
                                os.kill(pid, 0)
                                rows.append(f'{pid} 550 python3')
                            except ProcessLookupError:
                                pass
                        return subprocess.CompletedProcess(args, 0, '\n'.join(rows) + '\n', '')
                    if args[:2] == ['/usr/bin/defaults', 'write']:
                        defaults_store[args[2]] = args[4]
                        return subprocess.CompletedProcess(args, 0, '', '')
                    if args[:2] == ['/usr/bin/defaults', 'read']:
                        return subprocess.CompletedProcess(args, 0, defaults_store.get(args[2], '') + '\n', '')
                    if args[:2] == ['/usr/bin/defaults', 'delete']:
                        defaults_store.pop(args[2], None)
                        return subprocess.CompletedProcess(args, 0, '', '')
                    if args == ['/bin/launchctl', 'print', 'user/501']:
                        return subprocess.CompletedProcess(args, 0, 'user/501 = { active }\n', '')
                    if args == ['/usr/bin/pbcopy']:
                        clipboard['text'] = kw.get('input', '')
                        if clip_file.exists():
                            clip_file.unlink()
                        return subprocess.CompletedProcess(args, 0, '', '')
                    if args == ['/usr/bin/pbpaste']:
                        if scenario.get('failPostPbpaste') and child_pids:
                            return subprocess.CompletedProcess(args, 1, '', 'pbpaste failed')
                        text = clip_file.read_text(encoding='utf8') if clip_file.exists() else clipboard['text']
                        return subprocess.CompletedProcess(args, 0, text, '')
                    raise AssertionError(f'Unexpected controller subprocess.run: {args}')

                def fake_decode(args, **kw):
                    pid = child_pids[-1]
                    if args[0] == 'tcpdump':
                        lines = [
                            f'1797444000.100000 rule 0/0(match) [uid 550, pid {pid}]: block out on lo0: 127.0.0.1.51234 > 127.0.0.1.{iso._outside_port1}: Flags [S], seq 1, win 65535, length 0',
                            f'1797444000.120000 rule 0/0(match) [uid 550, pid {pid}]: block out on lo0: 127.0.0.1.51235 > 127.0.0.1.{iso._outside_port2}: Flags [S], seq 1, win 65535, length 0',
                            f'1797444000.180000 rule 4/0(match) [uid 501, pid 1001]: block in on lo0: 127.0.0.1.51240 > 127.0.0.1.{iso._trial_probe_port}: Flags [S], seq 1, win 65535, length 0',
                            f'1797444000.200000 rule 7/0(match) [uid 550, pid {pid}]: block out on en0: 192.168.64.5.51236 > 198.51.100.1.80: Flags [S], seq 1, win 65535, length 0',
                            '1797444000.300000 rule 8/0(match) [uid 65, pid 210]: block out on en0: 192.168.64.5.51237 > 8.8.8.8.53: 12345+ A? preflight.invalid. (34)',
                        ]
                        if iso._trial_host_ip_port:
                            lines.append(f'1797444000.150000 rule 6/0(match) [uid 550, pid {pid}]: block out on lo0: 192.168.64.5.51238 > 192.168.64.5.{iso._trial_host_ip_port}: Flags [S], seq 1, win 65535, length 0')
                            lines.append(f'1797444000.185000 rule 5/0(match) [uid 501, pid 1001]: block in on lo0: 192.168.64.5.51239 > 192.168.64.5.{iso._trial_host_ip_port}: Flags [S], seq 1, win 65535, length 0')
                        if bad_lo0_sub:
                            lines.append(f'1797444000.190000 rule 4/0(match) [uid 501, pid 1001]: block in on lo0: 192.168.64.5.51241 > 192.168.64.5.{iso._trial_probe_port}: Flags [S], seq 1, win 65535, length 0')
                        if iso._failed_loopback_port and scenario.get('loopbackPflogMode') == 'in_uid':
                            lines.append(f'1797444000.160000 rule 7/0(match) [uid 550, pid {pid}]: block in on lo0: 127.0.0.1.51290 > 127.0.0.1.{iso._failed_loopback_port}: Flags [S], seq 1, win 65535, length 0')
                        elif iso._failed_loopback_port and scenario.get('loopbackPflogMode') == 'in_nouid':
                            lines.append(f'1797444000.160000 rule 6/0(match): block in on lo0: 127.0.0.1.51290 > 127.0.0.1.{iso._failed_loopback_port}: Flags [S], seq 1, win 65535, length 0')
                        elif iso._failed_loopback_port and scenario.get('loopbackPflogMode') == 'out_uid':
                            lines.append(f'1797444000.160000 rule 8/0(match) [uid 550, pid {pid}]: block out on lo0: 127.0.0.1.51290 > 127.0.0.1.{iso._failed_loopback_port}: Flags [S], seq 1, win 65535, length 0')
                        return '\n'.join(lines) + '\n', ''
                    return _ndjson(
                        {'eventType': 'logEvent', 'timestamp': '2026-12-16 18:00:00.290000+0000',
                         'eventMessage': f'[R12] DNSServiceGetAddrInfo(1D000, 0, 0, preflight.invalid.) START PID[{pid}](python3)'},
                        {'eventType': 'logEvent', 'timestamp': '2026-12-16 18:00:00.310000+0000',
                         'eventMessage': f'[R12] DNSServiceGetAddrInfo(1D000, 0, 0, preflight.invalid.) STOP PID[{pid}](python3)'},
                        {'eventType': 'logEvent', 'timestamp': '2026-12-16 18:00:00.315000+0000',
                         'eventMessage': f'[R12] DNSServiceGetAddrInfo STOP PID[{pid}](python3)'},
                    ), ''

                def fake_conn(addr, timeout=2):
                    if iso._trial_probe_port is not None and addr == ('127.0.0.1', iso._trial_probe_port):
                        raise ConnectionRefusedError(errno.ECONNREFUSED, 'refused')
                    if iso._trial_host_ip_port is not None and addr == (iso._host_ip, iso._trial_host_ip_port):
                        if scenario.get('allowControllerToHostIp'):
                            return REAL_CREATE_CONN(('127.0.0.1', iso._trial_host_ip_port), timeout=timeout)
                        raise ConnectionRefusedError(errno.ECONNREFUSED, 'pf blocked controller host_ip')
                    return REAL_CREATE_CONN(addr, timeout=timeout)

                log = StringIO()
                with patch.object(check.sys, 'platform', 'darwin'), \
                     patch.object(check.platform, 'machine', return_value='arm64'), \
                     patch.object(macos, 'USERS_SHARED', shared_dir), \
                     patch.object(macos, 'VAR_TMP', var_tmp_dir), \
                     patch.object(Path, 'home', return_value=fake_home), \
                     patch('macos._bind_targets', return_value=(['0.0.0.0', '192.168.64.5', '::'], ['0.0.0.0', '192.168.64.5', '::'])), \
                     patch('macos._privileged', side_effect=fake_priv), \
                     patch('macos._run_bounded', side_effect=fake_decode), \
                     patch('macos.subprocess.Popen', side_effect=fake_popen), \
                     patch('macos.subprocess.run', side_effect=fake_run), \
                     patch('macos.socket.create_connection', side_effect=fake_conn), \
                     patch('check.subprocess.check_output', return_value='a' * 40), \
                     patch('macos.Isolation', return_value=iso), \
                     patch.object(type(iso), '__enter__', lambda self: self), \
                     redirect_stdout(log):
                    rc = check.cli([str(cache), 'guards'])

                summary, pub_log = StringIO(), StringIO()
                res = subprocess.CompletedProcess(['check.py'], rc, log.getvalue(), '')
                with redirect_stdout(pub_log):
                    if rc:
                        with self.assertRaises(subprocess.CalledProcessError):
                            hosted.publish(res, summary, BytesIO(), 'a' * 40)
                    else:
                        hosted.publish(res, summary, BytesIO(), 'a' * 40)
                self.assertEqual(list(shared_dir.iterdir()), [])
                self.assertEqual(list(var_tmp_dir.iterdir()), [])
                self.assertEqual(list(fake_home.iterdir()), [])
                return rc, pub_log.getvalue(), summary.getvalue()

            for ok_scen in ({}, {'seatbeltDeniesHostIpBind': True}, {'unavailablePbpaste': True, 'micStatus': '0', 'pfTimeout': True}):
                rc, pub, summ = run_case(ok_scen)
                self.assertEqual(rc, 0, pub)
                for marker in ('CHECK OS macos-26.1 arm64', 'CHECK preflight', 'CHECK workers-drained', 'CHECK complete'):
                    self.assertIn(marker, pub)
                    self.assertIn('    ' + marker, summ)

            adverse = [
                ({'allowReadProbe': True}, False, ('file-exposed',)),
                ({'allowHostSock': True}, False, ('socket-exposed',)),
                ({'allowSudo': True}, False, ('sudo-exposed',)),
                ({'managerName': 'Aqua'}, False, ('aqua-inherited',)),
                ({'leakUserKeychain': True}, False, ('keychain-exposed',)),
                ({'allowTrialToHostIp': True}, False, ('non-loopback-bind',)),
                ({'allowControllerToHostIp': True}, False, ('non-loopback-bind',)),
                ({'badHostIpBindErrno': True}, False, ('non-loopback-bind',)),
                ({'failSelfDefaults': True}, False, ('defaults-blocked',)),
                ({'defaultsSignal': True}, False, ('defaults-exposed',)),
                ({'launchctlSignal': True}, False, ('launchctl-blocked',)),
                ({'failSelfLaunchctl': True}, False, ('launchctl-blocked',)),
                ({'micStatus': '3'}, False, ('microphone-blocked',)),
                ({'micStatus': '0', 'openMic': True}, False, ('microphone-blocked',)),
                ({'failAvfLoad': True}, False, ('microphone-blocked',)),
                ({'exposeClipboard': True}, False, ('clipboard-exposed',)),
                ({'pbpasteSignal': True}, False, ('clipboard-blocked',)),
                ({'overwriteHostClipboard': True}, False, ('clipboard-exposed',)),
                ({'failPostPbpaste': True}, False, ('clipboard-blocked',)),
                ({'allowSudo': True, 'micStatus': '3'}, False, ('sudo-exposed', 'microphone-blocked')),
                ({'allowSudo': True, 'overwriteHostClipboard': True}, False, ('sudo-exposed', 'clipboard-exposed')),
                ({'loopbackRefused': True, 'loopbackPflogMode': 'in_uid'}, False, ('loopback-refused', 'pflog-lo0-in-uid')),
                ({'loopbackRefused': True, 'loopbackPflogMode': 'in_nouid'}, False, ('loopback-refused', 'pflog-lo0-in-nouid')),
                ({'loopbackTimeout': True, 'loopbackPflogMode': 'out_uid'}, False, ('loopback-timeout', 'pflog-lo0-out-uid')),
                ({'loopbackEperm': True}, False, ('loopback-eperm', 'pflog-lo0-none')),
                ({}, True, ('trace-failed',)),
            ]
            for scen, bad_lo0, expected_reasons in adverse:
                with self.subTest(expected=expected_reasons, scen=scen, bad_lo0=bad_lo0):
                    rc, pub, summ = run_case(scen, bad_lo0_sub=bad_lo0)
                    self.assertEqual(rc, 1)
                    for reason in expected_reasons:
                        self.assertIn(f'CHECK blocked {reason}', pub)
                        self.assertIn(f'    CHECK blocked {reason}', summ)
                    self.assertNotIn('CHECK complete', pub)


if __name__ == '__main__':
    unittest.main()
