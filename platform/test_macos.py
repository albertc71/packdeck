"""Run with Python 3.11 or later and Node on any computer. These tests exercise macOS pf/Seatbelt rules,
pflog/mDNS parsing, bounded process-lifetime trace judgement, real PREFLIGHT_SCRIPT decisions, capture/teardown
failure ordering and disposable host checks without requiring macOS hardware."""
import contextlib
from contextlib import redirect_stdout
from datetime import datetime, timezone
from io import BytesIO, StringIO
from itertools import count, product
import errno
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check
import hosted
import macos


BASE_PF_CONF = """scrub-anchor "com.apple/*"
nat-anchor "com.apple/*"
rdr-anchor "com.apple/*"
dummynet-anchor "com.apple/*"
set skip on lo0
anchor "com.apple/*"
load anchor "com.apple" from "/etc/pf.anchors/com.apple"
"""

SAMPLE_PFLOG = [
    '1797444000.100000 rule 0/0(match) [uid 550, pid 4100]: block out on lo0: 127.0.0.1.51234 > 127.0.0.1.50123: Flags [S], seq 1, win 65535, length 0',
    '1797444000.150000 rule 3/0(match) [uid 501, pid 900]: block in on lo0: 127.0.0.1.51239 > 127.0.0.1.50124: Flags [S], seq 1, win 65535, length 0',
    '1797444000.180000 rule 4/0(match) [uid 550, pid 4104]: block in on lo0: 127.0.0.1.51240 > 127.0.0.1.50125: Flags [S], seq 1, win 65535, length 0',
    '1797444000.200000 rule 7/0(match) [uid 550, pid 4101]: block out on en0: 192.168.64.5.51235 > 198.51.100.1.80: Flags [S], seq 1, win 65535, length 0',
    '1797444000.300000 rule 8/0(match) [uid 65, pid 210]: block out on en0: 192.168.64.5.51236 > 8.8.8.8.53: 12345+ A? preflight.invalid. (35)',
    '1797444000.500000 rule 0/0(match) [uid 501, pid 900]: block out on en0: 192.168.64.5.51238 > 140.82.112.4.443: Flags [S], seq 1, win 65535, length 0',
]

SAMPLE_MDNS = [
    'Timestamp                       Thread     Type        Activity             PID    TTL',
    '2026-12-16 18:00:00.100000+0000 mDNSResponder: [com.apple.mDNSResponder:Default] [R1] getaddrinfo start -- hostname: preflight.invalid, client pid: 4103 (node)',
    '2026-12-16 18:00:00.200000+0000 mDNSResponder: [com.apple.mDNSResponder:Default] [R2] getaddrinfo start -- hostname: <mask.hash: \'def\'>, client pid: 312 (cloudd)',
]

REAL_POPEN = subprocess.Popen
REAL_PRIVILEGED_BOUNDED = macos._privileged_bounded

# Test-only Node preload simulating macOS Seatbelt, PF and CLI tool responses so the real PREFLIGHT_SCRIPT runs on Linux.
PREFLIGHT_PRELOAD_JS = r"""
const cp = require('node:child_process');
const dgram = require('node:dgram');
const dns = require('node:dns');
const fs = require('node:fs');
const net = require('node:net');

const scenario = JSON.parse(process.env.TEST_PREFLIGHT_SCENARIO || '{}');
const expectedUid = Number(process.env.PACKDECK_PREFLIGHT_UID);
const expectedGid = Number(process.env.PACKDECK_PREFLIGHT_GID);
const hostUid = process.env.PACKDECK_HOST_UID;
const hostDefaultsDomain = process.env.PACKDECK_HOST_DEFAULTS_DOMAIN;
const deniedFiles = new Set([
  '/Users',
  '/Library/Keychains/System.keychain',
  ...JSON.parse(process.env.PACKDECK_PREFLIGHT_PROBES || '[]'),
]);
const deniedWrites = new Set(JSON.parse(process.env.PACKDECK_PREFLIGHT_WRITE_PROBES || '[]'));
const deniedSocks = new Set(JSON.parse(process.env.PACKDECK_HOST_SERVICE_SOCKS || '[]'));
const deniedTcpBinds = new Set(JSON.parse(process.env.PACKDECK_NON_LOOPBACK_TCP_TARGETS || '[]'));
const deniedUdpBinds = new Set(JSON.parse(process.env.PACKDECK_NON_LOOPBACK_UDP_TARGETS || '[]'));
const deniedPorts = new Set([
  Number(process.env.PACKDECK_PREFLIGHT_PORT1),
  Number(process.env.PACKDECK_PREFLIGHT_PORT2),
]);
const extHost = process.env.PACKDECK_PREFLIGHT_EXT_HOST;
const extPort = Number(process.env.PACKDECK_PREFLIGHT_EXT_PORT);
const trialDefaults = new Map();

function makeErr(code, msg) {
  const err = new Error(msg || code);
  err.code = code;
  return err;
}

process.getuid = () => expectedUid;
process.getgid = () => expectedGid;
process.getgroups = () => [expectedGid];

const origReaddirSync = fs.readdirSync.bind(fs);
fs.readdirSync = (p, ...rest) => {
  if (deniedFiles.has(String(p))) throw makeErr('EACCES', `denied ${p}`);
  return origReaddirSync(p, ...rest);
};
const origReadFileSync = fs.readFileSync.bind(fs);
fs.readFileSync = (p, ...rest) => {
  if (deniedFiles.has(String(p))) throw makeErr('EACCES', `denied ${p}`);
  return origReadFileSync(p, ...rest);
};
const origWriteFileSync = fs.writeFileSync.bind(fs);
fs.writeFileSync = (p, ...rest) => {
  if (deniedWrites.has(String(p))) throw makeErr('EACCES', `denied ${p}`);
  return origWriteFileSync(p, ...rest);
};

const origConnect = net.connect.bind(net);
net.connect = (...args) => {
  const first = args[0];
  if (typeof first === 'string' && deniedSocks.has(first)) {
    if (scenario.allowHostSock) {
      return origConnect(...args);
    }
    const fake = new net.Socket();
    process.nextTick(() => fake.destroy(makeErr('EACCES', `seatbelt denied ${first}`)));
    return fake;
  }
  const port = typeof first === 'number' ? first : (first && first.port);
  const host = typeof args[1] === 'string' ? args[1] : (first && first.host) || '127.0.0.1';
  if ((host === '127.0.0.1' && deniedPorts.has(port)) || (host === extHost && port === extPort)) {
    const fake = new net.Socket();
    process.nextTick(() => fake.destroy(makeErr('ECONNREFUSED', `pf blocked ${host}:${port}`)));
    return fake;
  }
  return origConnect(...args);
};

const origListen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  const host = typeof args[1] === 'string' ? args[1] : (args[0] && args[0].host);
  if (host && deniedTcpBinds.has(host)) {
    if (scenario.allowTcpBind === host) {
      return origListen.call(this, 0, '127.0.0.1');
    }
    process.nextTick(() => this.emit('error', makeErr('EPERM', `seatbelt denied tcp bind ${host}`)));
    return this;
  }
  return origListen.apply(this, args);
};

const origBind = dgram.Socket.prototype.bind;
dgram.Socket.prototype.bind = function (...args) {
  const host = typeof args[1] === 'string' ? args[1] : (args[0] && args[0].address);
  if (host && deniedUdpBinds.has(host)) {
    if (scenario.allowUdpBind === host) {
      return origBind.call(this, 0, '127.0.0.1');
    }
    process.nextTick(() => this.emit('error', makeErr('EPERM', `seatbelt denied udp bind ${host}`)));
    return this;
  }
  return origBind.apply(this, args);
};

const origLookup = dns.lookup.bind(dns);
dns.lookup = (name, ...rest) => {
  const cb = rest[rest.length - 1];
  if (name === process.env.PACKDECK_PREFLIGHT_EXT_DNS && typeof cb === 'function') {
    process.nextTick(() => cb(makeErr('ENOTFOUND', `blocked ${name}`)));
    return;
  }
  return origLookup(name, ...rest);
};

cp.spawnSync = (cmd, args = [], opts = {}) => {
  if (cmd === '/usr/bin/sudo') {
    return { status: 1, signal: null, stdout: '', stderr: 'sudo: a password is required\n' };
  }
  if (cmd === '/usr/bin/defaults') {
    const [op, domain, key, val] = args;
    if (domain === hostDefaultsDomain) {
      if (scenario.defaultsSignal) return { status: null, signal: 'SIGKILL', stdout: '', stderr: '' };
      if (scenario.defaultsGenericErr) return { status: 2, signal: null, stdout: '', stderr: 'unexpected cfprefsd crash\n' };
      return { status: 1, signal: null, stdout: '', stderr: `The domain/default pair of (${domain}, ${key}) does not exist\n` };
    }
    if (op === 'write') { trialDefaults.set(`${domain}:${key}`, val); return { status: 0, signal: null, stdout: '', stderr: '' }; }
    if (op === 'read') return { status: 0, signal: null, stdout: `${trialDefaults.get(`${domain}:${key}`) || ''}\n`, stderr: '' };
    if (op === 'delete') { trialDefaults.delete(`${domain}:probe`); return { status: 0, signal: null, stdout: '', stderr: '' }; }
  }
  if (cmd === '/bin/launchctl') {
    if (args[0] === 'managername') return { status: 0, signal: null, stdout: 'Background\n', stderr: '' };
    if (args[0] === 'print' && args[1] === `user/${expectedUid}`) {
      if (scenario.selfLaunchdFail) return { status: 1, signal: null, stdout: '', stderr: 'service error\n' };
      return { status: 0, signal: null, stdout: `user/${expectedUid} = { active }\n`, stderr: '' };
    }
    if (args[0] === 'print' && args[1] === `user/${hostUid}`) {
      if (scenario.hostLaunchdSignal) return { status: null, signal: 'SIGKILL', stdout: '', stderr: '' };
      if (scenario.hostLaunchdGenericErr) return { status: 2, signal: null, stdout: '', stderr: 'internal error\n' };
      return { status: 113, signal: null, stdout: '', stderr: `Could not find service "user/${hostUid}" in domain\n` };
    }
  }
  if (cmd === '/usr/bin/security') {
    return { status: 0, signal: null, stdout: `    "${process.env.HOME}/Library/Keychains/login.keychain-db"\n`, stderr: '' };
  }
  if (cmd === '/usr/bin/pbpaste') {
    const text = scenario.pasteLeak !== undefined ? scenario.pasteLeak : 'isolated-empty';
    return { status: 0, signal: null, stdout: text, stderr: '' };
  }
  if (cmd === '/usr/bin/pbcopy') {
    return { status: 0, signal: null, stdout: '', stderr: '' };
  }
  if (cmd === '/usr/bin/osascript') {
    const status = scenario.micStatus !== undefined ? scenario.micStatus : '2';
    return { status: 0, signal: null, stdout: `${status}\n`, stderr: '' };
  }
  return { status: 1, signal: null, stdout: '', stderr: `unexpected tool ${cmd}` };
};
"""


def _forbid_host_effects(case):
    case.enterContext(patch('macos._privileged', side_effect=AssertionError('Forbidden _privileged call')))
    case.enterContext(patch('macos._privileged_bounded', side_effect=AssertionError('Forbidden _privileged_bounded call')))
    case.enterContext(patch('macos.subprocess.run', side_effect=AssertionError('Forbidden subprocess.run call')))
    case.enterContext(patch('macos.subprocess.Popen', side_effect=AssertionError('Forbidden subprocess.Popen call')))
    case.enterContext(patch('macos.socket.create_connection', side_effect=AssertionError('Forbidden socket.create_connection call')))


class PfAndParsing(unittest.TestCase):
    def setUp(self):
        _forbid_host_effects(self)

    def test_pf_rules_strip_skip_lo0_and_preserve_two_way_section_order(self):
        rules = macos._pf_rules(BASE_PF_CONF, 550, 50123, mdns_uid=65)
        lines = rules.splitlines()
        self.assertNotIn('set skip on lo0', lines)
        dummynet_idx = lines.index('dummynet-anchor "com.apple/*"')
        anchor_idx = lines.index('anchor "com.apple/*"')
        ordered = [
            'block return out log (user) quick on lo0 proto { tcp, udp } from any to { 127.0.0.1, ::1 } port 50123 user 550',
            'pass out quick on lo0 proto { tcp, udp } from any to any user 550 tag PACKDECK_TRIAL no state',
            'pass in quick on lo0 proto { tcp, udp } from any to any user 550 tagged PACKDECK_TRIAL no state',
            'block return in log (user) quick on lo0 proto { tcp, udp } from any to any tagged PACKDECK_TRIAL',
            'block return in log (user) quick on lo0 from any to any user 550',
            'block return out log (user) quick on lo0 from any to any user 550',
            'pass quick on lo0 all',
            'block return in log (user) quick on !lo0 from any to any user 550',
            'block return out log (user) quick on !lo0 from any to any user 550',
            'block return out log (user) quick on !lo0 proto { tcp, udp } from any to any port { 53, 853, 5353 } user { 550, 65 }',
        ]
        for line in ordered:
            self.assertIn(line, lines)
        indices = [lines.index(line) for line in ordered]
        self.assertLess(dummynet_idx, indices[0])
        self.assertEqual(indices, sorted(indices))
        self.assertLess(indices[-1], anchor_idx)

    def test_sandbox_profile_blocks_shared_host_paths_and_non_loopback_binds(self):
        profile = macos._sandbox_profile(Path('/private/tmp/packdeck-test'))
        self.assertIn('(deny file-read* file-write* (subpath "/Users"))', profile)
        self.assertIn('(deny file-read* file-write* (subpath "/Library/Keychains"))', profile)
        self.assertIn('(deny file-read-data file-write* (subpath "/private/var/tmp"))', profile)
        self.assertIn('(require-not (subpath "/private/tmp/packdeck-test"))', profile)
        self.assertIn('(deny network-bind)', profile)
        self.assertIn('(deny network-inbound)', profile)
        self.assertIn('(allow network-bind (local ip "localhost:*"))', profile)
        self.assertIn('(allow network-inbound (local ip "localhost:*"))', profile)
        self.assertIn('(allow network-bind (local unix-socket (subpath "/private/tmp/packdeck-test/trial")))', profile)

    def test_parse_pflog_rejects_unparseable_lines_and_missing_targets(self):
        with self.assertRaises(ValueError):
            macos.parse_pflog(['corrupted tcpdump line without rule header'])
        with self.assertRaises(ValueError):
            macos.parse_pflog(['rule 0/0(match) [uid 550]: block out on en0: 192.168.64.5.1 > 198.51.100.1.80: Flags [S]'])
        with self.assertRaises(ValueError):
            macos.parse_pflog(['1797444000.1 rule 0/0(match) [uid 550]: block out on en0: Flags [S]'])

    def test_parse_mdns_marks_missing_timestamp_or_client_as_ambiguous(self):
        events = macos.parse_mdns([
            'Timestamp                       Thread     Type        Activity             PID    TTL',
            '2026-12-16 18:00:00.100000+0000 mDNSResponder: [com.apple.mDNSResponder:Default] getaddrinfo start -- hostname: example.org',
            'mDNSResponder: [com.apple.mDNSResponder:Default] getaddrinfo start -- hostname: preflight.invalid, client pid: 4103 (node)',
        ])
        self.assertEqual(len(events), 2)
        self.assertTrue(events[0]['ambiguous'])
        self.assertIsNone(events[0]['pid'])
        self.assertTrue(events[1]['ambiguous'])
        self.assertIsNone(events[1]['ts'])

    def test_hosted_only_opt_in_rejects_personal_and_self_hosted_macs(self):
        with patch.object(macos.sys, 'platform', 'darwin'), \
             patch.object(macos.platform, 'machine', return_value='arm64'):
            with patch.dict(os.environ, {}, clear=True):
                with self.assertRaises(macos.Unsupported) as ctx:
                    macos.Isolation()
                self.assertEqual(ctx.exception.reason, 'non-hosted-mac')
            with patch.dict(os.environ, {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'self-hosted'}, clear=True):
                with self.assertRaises(macos.Unsupported) as ctx:
                    macos.Isolation()
                self.assertEqual(ctx.exception.reason, 'non-hosted-mac')
            with patch.dict(os.environ, {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'github-hosted'}, clear=True):
                iso = macos.Isolation()
                self.assertIsNotNone(iso)

    def test_unsupported_gui_and_installed_modes_fail_before_pf(self):
        with patch.object(macos.sys, 'platform', 'darwin'), \
             patch.object(macos.platform, 'machine', return_value='arm64'), \
             patch.dict(os.environ, {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'github-hosted'}, clear=True):
            iso = macos.Isolation()
            with patch.object(iso, 'prepare_tree', side_effect=AssertionError('Forbidden prepare_tree call')):
                for mode in ('cli', 'smoke', 'full', 'broad', 'unpacked', 'installed'):
                    with self.assertRaises(macos.Unsupported) as ctx:
                        iso.run(Path('/private/tmp/w'), mode, 50123, 'a' * 40, extra_port=50124)
                    self.assertEqual(ctx.exception.reason, 'unsupported-mode')

    def test_sample_round_passes_and_ignores_non_trial_traffic(self):
        pf_events = macos.parse_pflog(SAMPLE_PFLOG)
        mdns_events = macos.parse_mdns(SAMPLE_MDNS)
        ts = datetime(2026, 12, 16, 18, 0, 0, tzinfo=timezone.utc).timestamp()
        unexpected, canary = macos.judge(
            pf_events,
            mdns_events,
            550,
            50123,
            50124,
            50125,
            501,
            trial_windows=[(4103, ts - 1.0, ts + 2.0)],
            non_trial_windows=[(312, ts - 5.0, ts + 5.0)],
            mdns_uid=65,
        )
        self.assertEqual(unexpected, [])
        self.assertTrue(canary)


# Bounded check of the macOS standalone probe trace rule:
# A trace passes only when outside_port and outside_port_2 TCP denials (from controller_uid), host-to-trial
# loopback TCP denial on 127.0.0.1/::1, single external TCP canary connect, single attributed trial-lifetime DNS
# lookup for preflight.invalid, and blocked _mdnsresponder DNS packet all exist, and zero unattributed outbound or
# inbound (lo0 or !lo0) blocks, loopback non-loopback-IP substitutes, inbound !lo0 trial blocks, UDP datagrams,
# missing timestamps, overlapping/unknown/duplicate/masked/external/ambiguous lookups exist.
TRIAL_UID = 550
OTHER_UID = 501
MDNS_UID = 65
OUTSIDE_PORT = 50123
OUTSIDE_PORT_2 = 50124
TRIAL_PROBE_PORT = 50125
NOW = 1000.0


def _pf(action, iface, uid, proto, dst_ip, dst_port, qname=None, direction='out'):
    return {
        'kind': 'pf',
        'ts': NOW,
        'action': action,
        'direction': direction,
        'iface': iface,
        'uid': uid,
        'pid': 1000,
        'proto': proto,
        'target': (6 if ':' in dst_ip else 4, dst_ip, dst_port),
        'qname': qname,
    }


def _mdns(pid, proc, hostname, ts=NOW, ambiguous=False):
    return {'kind': 'lookup', 'ts': ts, 'pid': pid, 'proc': proc, 'hostname': hostname, 'ambiguous': ambiguous}


class NetworkRule(unittest.TestCase):
    def test_every_trace_combination_up_to_bound(self):
        cases = 0
        trial_windows = [
            (1001, 995.0, 1005.0),
            (1002, 995.0, 1005.0),
            (50, 995.0, 1005.0),
            (77, 995.0, 1005.0),
        ]
        non_trial_windows = [
            (200, 990.0, 1010.0),
            (201, 990.0, 1010.0),
            (50, 900.0, 950.0),
            # PID 77 overlaps both windows at NOW.
            (77, 995.0, 1005.0),
        ]
        for (
            outside_denials,
            outside2_mode,
            trial_listener_denials,
            canary_connects,
            canary_dns,
            extra,
        ) in product(
            (0, 1),
            ('none', 'controller', 'wrong_uid_in'),
            (0, 1),
            (0, 1, 2),
            (
                'none',
                'pflog_mdns',
                'mdns_only',
                'unknown_pid_mdns',
                'missing_ts_mdns',
                'reused_pid_both',
                'other_uid_with_mdns',
                'duplicate_mdns',
                'both',
            ),
            (
                'none',
                'udp_probe',
                'other_connect',
                'unattributed_pf_out',
                'unattributed_pf_in_lo0',
                'unattributed_pf_in_non_lo0',
                'inbound_lo0_non_loopback_ip',
                'inbound_non_lo0_trial',
                'host_hit_other_trial_port',
                'non_trial_known',
                'unknown_named_client',
                'overlapping_pid',
                'trial_masked',
                'trial_external',
                'ambiguous_mdns',
                'hidden_non_trial_wire_dns',
                'udp_replacing_loopback_tcp',
                'missing_pf_ts',
            ),
        ):
            cases += 1
            pf_events = [_pf('block', 'lo0', TRIAL_UID, 'TCP', '127.0.0.1', OUTSIDE_PORT)] * outside_denials
            if outside2_mode == 'controller':
                pf_events.append(_pf('block', 'lo0', OTHER_UID, 'TCP', '127.0.0.1', OUTSIDE_PORT_2, direction='in'))
            elif outside2_mode == 'wrong_uid_in':
                pf_events.append(_pf('block', 'lo0', None, 'TCP', '127.0.0.1', OUTSIDE_PORT_2, direction='in'))
            pf_events += [_pf('block', 'lo0', TRIAL_UID, 'TCP', '127.0.0.1', TRIAL_PROBE_PORT, direction='in')] * trial_listener_denials
            pf_events += [_pf('block', 'en0', TRIAL_UID, 'TCP', '198.51.100.1', 80)] * canary_connects
            if canary_dns in ('pflog_mdns', 'unknown_pid_mdns', 'missing_ts_mdns', 'reused_pid_both', 'duplicate_mdns', 'both'):
                pf_events.append(_pf('block', 'en0', MDNS_UID, 'UDP', '8.8.8.8', 53, qname='preflight.invalid'))
            elif canary_dns == 'other_uid_with_mdns':
                pf_events.append(_pf('block', 'en0', OTHER_UID, 'UDP', '8.8.8.8', 53, qname='preflight.invalid'))

            if extra == 'udp_probe':
                pf_events.append(_pf('block', 'en0', TRIAL_UID, 'UDP', '2001:4860:4860::8888', 443))
            elif extra == 'other_connect':
                pf_events.append(_pf('block', 'en0', TRIAL_UID, 'TCP', '198.51.100.10', 443))
            elif extra == 'unattributed_pf_out':
                pf_events.append(_pf('block', 'en0', None, 'TCP', '198.51.100.10', 443))
            elif extra == 'unattributed_pf_in_lo0':
                pf_events.append(_pf('block', 'lo0', None, 'TCP', '127.0.0.1', 9223, direction='in'))
            elif extra == 'unattributed_pf_in_non_lo0':
                pf_events.append(_pf('block', 'en0', None, 'TCP', '192.168.64.5', TRIAL_PROBE_PORT, direction='in'))
            elif extra == 'inbound_lo0_non_loopback_ip':
                pf_events.append(_pf('block', 'lo0', TRIAL_UID, 'TCP', '192.168.64.5', TRIAL_PROBE_PORT, direction='in'))
            elif extra == 'inbound_non_lo0_trial':
                pf_events.append(_pf('block', 'en0', TRIAL_UID, 'TCP', '192.168.64.5', TRIAL_PROBE_PORT, direction='in'))
            elif extra == 'host_hit_other_trial_port':
                pf_events.append(_pf('block', 'lo0', TRIAL_UID, 'TCP', '127.0.0.1', 9222, direction='in'))
            elif extra == 'hidden_non_trial_wire_dns':
                pf_events.append(_pf('block', 'en0', MDNS_UID, 'UDP', '8.8.8.8', 53, qname='evil.invalid'))
            elif extra == 'udp_replacing_loopback_tcp':
                pf_events.append(_pf('block', 'lo0', TRIAL_UID, 'UDP', '127.0.0.1', OUTSIDE_PORT))
            elif extra == 'missing_pf_ts':
                ev = _pf('block', 'lo0', TRIAL_UID, 'TCP', '127.0.0.1', OUTSIDE_PORT)
                ev['ts'] = None
                pf_events.append(ev)
            pf_events.append(_pf('block', 'en0', OTHER_UID, 'TCP', '198.51.100.10', 443))

            mdns_events = []
            if canary_dns in ('mdns_only', 'other_uid_with_mdns', 'both'):
                mdns_events.append(_mdns(1001, 'node', 'preflight.invalid'))
            elif canary_dns == 'unknown_pid_mdns':
                mdns_events.append(_mdns(9999, 'cloudd', 'preflight.invalid'))
            elif canary_dns == 'missing_ts_mdns':
                mdns_events.append(_mdns(1001, 'node', 'preflight.invalid', ts=None))
            elif canary_dns == 'reused_pid_both':
                mdns_events.append(_mdns(50, 'node', 'preflight.invalid', ts=NOW))
            elif canary_dns == 'duplicate_mdns':
                mdns_events.append(_mdns(1001, 'node', 'preflight.invalid'))
                mdns_events.append(_mdns(1002, 'node', 'preflight.invalid'))

            if extra == 'non_trial_known':
                mdns_events.append(_mdns(200, 'cloudd', 'gateway.icloud.com'))
            elif extra == 'unknown_named_client':
                mdns_events.append(_mdns(8888, 'cloudd', 'gateway.icloud.com'))
            elif extra == 'overlapping_pid':
                mdns_events.append(_mdns(77, 'node', 'localhost'))
            elif extra == 'trial_masked':
                mdns_events.append(_mdns(1002, 'node', None))
            elif extra == 'trial_external':
                mdns_events.append(_mdns(1002, 'node', 'example.org'))
            elif extra == 'ambiguous_mdns':
                mdns_events.append(_mdns(None, None, 'example.org', ambiguous=True))
            elif extra == 'hidden_non_trial_wire_dns':
                mdns_events.append(_mdns(200, 'cloudd', None))

            unexpected, canary = macos.judge(
                pf_events,
                mdns_events,
                TRIAL_UID,
                OUTSIDE_PORT,
                OUTSIDE_PORT_2,
                TRIAL_PROBE_PORT,
                OTHER_UID,
                trial_windows=trial_windows,
                non_trial_windows=non_trial_windows,
                mdns_uid=MDNS_UID,
            )
            bad_out2 = int(outside2_mode == 'wrong_uid_in')
            bad_dns = int(canary_dns in ('unknown_pid_mdns', 'missing_ts_mdns', 'duplicate_mdns'))
            bad_extra = int(extra in (
                'udp_probe',
                'other_connect',
                'unattributed_pf_out',
                'unattributed_pf_in_lo0',
                'unattributed_pf_in_non_lo0',
                'inbound_lo0_non_loopback_ip',
                'inbound_non_lo0_trial',
                'host_hit_other_trial_port',
                'unknown_named_client',
                'overlapping_pid',
                'trial_masked',
                'trial_external',
                'ambiguous_mdns',
                'hidden_non_trial_wire_dns',
                'udp_replacing_loopback_tcp',
                'missing_pf_ts',
            ))
            expected_unexpected = bad_out2 + bad_dns + bad_extra
            expected_canary = (
                outside_denials == 1
                and outside2_mode == 'controller'
                and trial_listener_denials == 1
                and canary_connects == 1
                and canary_dns in ('reused_pid_both', 'both')
            )
            self.assertEqual(len(unexpected), expected_unexpected)
            self.assertEqual(canary, expected_canary)
        self.assertEqual(cases, 5832)


class LifecycleAndBounds(unittest.TestCase):
    def setUp(self):
        _forbid_host_effects(self)

    def _make_isolation(self, work):
        with patch.dict(os.environ, {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'github-hosted'}, clear=True), \
             patch.object(macos.sys, 'platform', 'darwin'), \
             patch.object(macos.platform, 'machine', return_value='arm64'):
            iso = macos.Isolation()
        iso.uid = 550
        iso.gid = 550
        iso.user = 'pd_trial_test_550'
        iso.work = work
        (work / 'control').mkdir(exist_ok=True)
        return iso

    def test_privileged_bounded_rejects_stderr_overflow_unfinished_thread_and_nonzero_exit(self):
        kills = []

        def fake_priv(args, **kw):
            kills.append(tuple(args))
            return subprocess.CompletedProcess(args, 0, '', '')

        class FakeReaderProc:
            def __init__(self, out_bytes, err_bytes, rc=0, *, block_err=False, timeout_wait=False):
                self.pid = 5150
                self.stdout = BytesIO(out_bytes)
                self._err_event = threading.Event()
                self._block_err = block_err
                self._timeout_wait = timeout_wait
                self._rc = rc
                if block_err:
                    ev = self._err_event

                    class StuckStream:
                        def read(self, _n=-1):
                            ev.wait(timeout=1)
                            return b''

                    self.stderr = StuckStream()
                else:
                    self.stderr = BytesIO(err_bytes)

            def wait(self, timeout=None):
                if self._timeout_wait:
                    raise subprocess.TimeoutExpired(['reader'], timeout)
                return self._rc

        # 1) Stderr exceeding cap fails closed and kills reader instead of truncating silently.
        proc1 = FakeReaderProc(b'ok\n', b'x' * 512)
        with patch('macos._privileged', side_effect=fake_priv), \
             patch('macos.subprocess.Popen', return_value=proc1):
            with self.assertRaisesRegex(macos.TraceError, 'stderr exceeded') as ctx:
                REAL_PRIVILEGED_BOUNDED(['log', 'show'], 1024, err_limit=128, return_stderr=True)
            self.assertEqual(ctx.exception.reason, 'trace-decode-failed')
        self.assertIn(('kill', '-KILL', '5150'), kills)

        # 2) Unfinished reader thread after join timeout fails closed instead of returning partial output.
        kills.clear()
        proc2 = FakeReaderProc(b'ok\n', b'', block_err=True)
        real_join = threading.Thread.join
        try:
            with patch('macos._privileged', side_effect=fake_priv), \
                 patch('macos.subprocess.Popen', return_value=proc2), \
                 patch.object(threading.Thread, 'join', lambda self, timeout=None: real_join(self, timeout=0.01)):
                with self.assertRaisesRegex(macos.TraceError, 'did not finish') as ctx:
                    REAL_PRIVILEGED_BOUNDED(['log', 'show'], 1024, return_stderr=True)
                self.assertEqual(ctx.exception.reason, 'trace-decode-failed')
            self.assertIn(('kill', '-KILL', '5150'), kills)
        finally:
            proc2._err_event.set()

        # 3) Nonzero returncode raises TraceError with trace-decode-failed.
        proc3 = FakeReaderProc(b'', b'bad pcap')
        proc3._rc = 2
        with patch('macos._privileged', side_effect=fake_priv), \
             patch('macos.subprocess.Popen', return_value=proc3):
            with self.assertRaisesRegex(macos.TraceError, 'failed with exit 2') as ctx:
                REAL_PRIVILEGED_BOUNDED(['tcpdump', '-r', 'x'], 1024)
            self.assertEqual(ctx.exception.reason, 'trace-decode-failed')

    def test_judge_capture_rejects_dropped_or_incomplete_packets_without_privileged_kill(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'iso1'
            work.mkdir()
            iso = self._make_isolation(work)
            iso._outside_port = 50123
            pcap = work / 'control/pflog.pcap'
            pcap.write_bytes(b'pcap-header')
            with patch('macos._privileged_bounded', return_value=SAMPLE_PFLOG[0] + '\n'), \
                 patch('macos.judge', return_value=([], True)):
                with self.assertRaisesRegex(macos.TraceError, 'dropped 1 packets') as ctx:
                    iso._judge_capture(
                        pcap, 0, '1 packets captured\n1 packets received by filter\n1 packets dropped by kernel\n',
                        '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        outside_port_2=50124, trial_probe_port=50125,
                    )
                self.assertEqual(ctx.exception.reason, 'pflog-dropped')
                with self.assertRaisesRegex(macos.TraceError, 'Decoded 1 pflog packets of 2 captured') as ctx:
                    iso._judge_capture(
                        pcap, 0, '2 packets captured\n2 packets received by filter\n0 packets dropped by kernel\n',
                        '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        outside_port_2=50124, trial_probe_port=50125,
                    )
                self.assertEqual(ctx.exception.reason, 'pflog-mismatch')

    def test_contained_fails_if_tcpdump_exited_before_drain(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'iso1'
            work.mkdir()
            iso = self._make_isolation(work)
            fake_proc = Mock()
            fake_proc.poll.return_value = 0
            iso._tcpdump = fake_proc
            with patch.object(iso, '_list_processes', side_effect=AssertionError('Forbidden ps inventory')), \
                 patch.object(iso, '_teardown_workers_and_capture') as teardown:
                with self.assertRaisesRegex(macos.TraceError, 'exited before worker drain') as ctx:
                    iso.contained()
                self.assertEqual(ctx.exception.reason, 'tcpdump-failed')
                teardown.assert_not_called()

    def test_pf_validation_and_capture_startup_emit_allowlisted_reasons(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            for sub in ('control', 'trial/home', 'trial/tmp'):
                (work / sub).mkdir(parents=True, exist_ok=True)
            iso = self._make_isolation(work)
            iso._pf_conf_backup = BASE_PF_CONF
            iso._pre_pf_rules = 'anchor "com.apple/*"\n'

            def fail_pf_validate(args, **kw):
                if args[:3] == ['pfctl', '-n', '-f']:
                    raise subprocess.CalledProcessError(1, args, stderr='syntax error')
                return subprocess.CompletedProcess(args, 0, '', '')

            with patch('macos._host_non_loopback_ips', return_value=['192.168.64.5']), \
                 patch('macos._privileged', side_effect=fail_pf_validate):
                with self.assertRaises(macos.Unsupported) as ctx:
                    iso.run(work, 'guards', 50123, 'a' * 40, extra_port=50124)
                self.assertEqual(ctx.exception.reason, 'pf-rules-invalid')

            early_proc = Mock()
            early_proc.poll.return_value = 1
            with patch('macos.subprocess.Popen', return_value=early_proc):
                with self.assertRaises(macos.Unsupported) as ctx:
                    iso._start_capture(work / 'control/pflog.pcap', work / 'control/tcpdump.err')
                self.assertEqual(ctx.exception.reason, 'tcpdump-failed')

            slow_proc = Mock()
            slow_proc.poll.return_value = None
            with patch('macos.subprocess.Popen', return_value=slow_proc), \
                 patch('macos.time.monotonic', side_effect=count(0.0, 10.0)):
                with self.assertRaises(macos.TraceError) as ctx:
                    iso._start_capture(work / 'control/pflog.pcap', work / 'control/tcpdump.err')
                self.assertEqual(ctx.exception.reason, 'tcpdump-failed')

    def test_cleanup_teardown_order_and_failure_keeps_pf_and_capture_active(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'iso1'
            work.mkdir()
            iso = self._make_isolation(work)
            iso._session_started = True
            iso._pf_rules_loaded = True
            iso._pre_pf_rules = 'anchor "com.apple/*"\n'
            fake_tcpdump = Mock()
            fake_tcpdump.poll.return_value = None
            fake_tcpdump.returncode = 0
            fake_tcpdump.pid = 424242
            iso._tcpdump = fake_tcpdump

            events = []
            inventory_calls = [
                [(9001, 550, 100.0)],
                [],
                [],
            ]

            def fake_priv(args, **kw):
                events.append(tuple(args))
                if args == ['pfctl', '-sr']:
                    return subprocess.CompletedProcess(args, 0, 'anchor "com.apple/*"\n', '')
                if args == ['launchctl', 'print', 'user/550']:
                    return subprocess.CompletedProcess(args, 3, '', 'Could not find service')
                if args[:2] == ['rm', '-rf']:
                    shutil.rmtree(args[2], ignore_errors=True)
                return subprocess.CompletedProcess(args, 0, '', '')

            with patch('macos._privileged', side_effect=fake_priv), \
                 patch.object(iso, '_list_processes', side_effect=inventory_calls):
                iso._cleanup()

            boot_idx = events.index(('launchctl', 'bootout', 'user/550'))
            kill_idx = events.index(('kill', '-KILL', '9001'))
            term_idx = events.index(('kill', '-TERM', '424242'))
            pf_idx = events.index(('pfctl', '-f', '/etc/pf.conf'))
            self.assertLess(boot_idx, kill_idx)
            self.assertLess(kill_idx, term_idx)
            self.assertLess(term_idx, pf_idx)

            work2 = Path(tmp) / 'iso2'
            work2.mkdir()
            iso2 = self._make_isolation(work2)
            iso2._session_started = True
            iso2._pf_rules_loaded = True
            iso2._tcpdump = Mock()
            events2 = []
            with patch('macos._privileged', side_effect=lambda args, **kw: (events2.append(tuple(args)), subprocess.CompletedProcess(args, 3 if args[:2] == ['launchctl', 'print'] else 0, '', ''))[1]), \
                 patch.object(iso2, '_list_processes', side_effect=macos.TraceError('ps failed', reason='ps-inventory-failed')):
                with self.assertRaises(macos.TraceError) as ctx:
                    iso2._cleanup()
                self.assertEqual(ctx.exception.reason, 'ps-inventory-failed')
            self.assertFalse(any(call[0] == 'pfctl' for call in events2))
            self.assertFalse(any(call[:2] == ('kill', '-TERM') for call in events2))

    def test_restore_pf_rejects_pflog_inspection_errors(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            iso = self._make_isolation(work)
            iso._pflog_created = True

            def bad_destroy_check(args, **kw):
                if args == ['ifconfig', 'pflog0']:
                    return subprocess.CompletedProcess(args, 1, '', 'sudo: permission denied')
                return subprocess.CompletedProcess(args, 0, '', '')

            with patch('macos._privileged', side_effect=bad_destroy_check):
                with self.assertRaises(macos.TraceError) as ctx:
                    iso._restore_pf()
                self.assertEqual(ctx.exception.reason, 'pf-restore-failed')
            self.assertTrue(iso._pflog_created)

            iso2 = self._make_isolation(work)
            iso2._pflog_up_by_us = True
            with patch('macos._privileged', side_effect=bad_destroy_check):
                with self.assertRaises(macos.TraceError) as ctx:
                    iso2._restore_pf()
                self.assertEqual(ctx.exception.reason, 'pf-restore-failed')
            self.assertTrue(iso2._pflog_up_by_us)

    def test_judge_capture_rejects_lost_or_incomplete_capture_and_missing_dns(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'iso1'
            work.mkdir()
            iso = self._make_isolation(work)
            iso._outside_port = 50123
            iso._process_windows[(4103, 1797444000.0, 550)] = [1797444000.0, 1797444002.0]
            pcap = work / 'control/pflog.pcap'
            pcap.write_bytes(b'pcap-header')
            valid_pf = '\n'.join(SAMPLE_PFLOG[:5]) + '\n'
            valid_summary = '5 packets captured\n5 packets received by filter\n0 packets dropped by kernel\n'

            with self.assertRaisesRegex(macos.TraceError, 'exited with status 1') as ctx:
                iso._judge_capture(
                    pcap, 1, valid_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                    outside_port_2=50124, trial_probe_port=50125,
                )
            self.assertEqual(ctx.exception.reason, 'tcpdump-failed')
            with self.assertRaisesRegex(macos.TraceError, 'Missing tcpdump summary counters'):
                iso._judge_capture(
                    pcap, 0, 'capture truncated', '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                    outside_port_2=50124, trial_probe_port=50125,
                )
            with self.assertRaisesRegex(macos.TraceError, 'capture count 4 != filter count 5'):
                iso._judge_capture(
                    pcap, 0, '4 packets captured\n5 packets received by filter\n0 packets dropped by kernel\n',
                    '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                    outside_port_2=50124, trial_probe_port=50125,
                )
            with patch.object(macos, 'MAX_TRACE_OUTPUT', 4):
                with self.assertRaisesRegex(macos.TraceError, 'exceeded capture limit'):
                    iso._judge_capture(
                        pcap, 0, valid_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        outside_port_2=50124, trial_probe_port=50125,
                    )
            with patch('macos._privileged_bounded', side_effect=[valid_pf, (SAMPLE_MDNS[0] + '\n', '')]), \
                 patch.object(os, 'getuid', return_value=501):
                with self.assertRaises(macos.MissingCanary) as ctx:
                    iso._judge_capture(
                        pcap, 0, valid_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        outside_port_2=50124, trial_probe_port=50125,
                    )
                self.assertEqual(ctx.exception.reason, 'missing-canary')
            with patch('macos._privileged_bounded', side_effect=[valid_pf, ('', '')]):
                with self.assertRaisesRegex(macos.TraceError, 'Missing mDNSResponder log header') as ctx:
                    iso._judge_capture(
                        pcap, 0, valid_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        outside_port_2=50124, trial_probe_port=50125,
                    )
                self.assertEqual(ctx.exception.reason, 'mdns-log-incomplete')
            valid_mdns = '\n'.join([SAMPLE_MDNS[0], SAMPLE_MDNS[1]]) + '\n'
            with patch('macos._privileged_bounded', side_effect=[valid_pf, (valid_mdns, 'log: 2 entries dropped\n')]):
                with self.assertRaisesRegex(macos.TraceError, 'incomplete capture') as ctx:
                    iso._judge_capture(
                        pcap, 0, valid_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        outside_port_2=50124, trial_probe_port=50125,
                    )
                self.assertEqual(ctx.exception.reason, 'mdns-log-incomplete')
            with patch('macos._privileged_bounded', side_effect=[valid_pf, (valid_mdns + '2026-12-16 18:00:00.250000+0000 mDNSResponder: dropped 3 log entries\n', '')]):
                with self.assertRaisesRegex(macos.TraceError, 'dropped, truncated or unrecognized') as ctx:
                    iso._judge_capture(
                        pcap, 0, valid_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        outside_port_2=50124, trial_probe_port=50125,
                    )
                self.assertEqual(ctx.exception.reason, 'mdns-log-incomplete')
            extra_wire_pf = valid_pf + '1797444000.350000 rule 8/0(match) [uid 65, pid 210]: block out on en0: 192.168.64.5.51237 > 8.8.8.8.53: 12346+ A? leaked.invalid. (34)\n'
            extra_summary = '6 packets captured\n6 packets received by filter\n0 packets dropped by kernel\n'
            with patch('macos._privileged_bounded', side_effect=[extra_wire_pf, (valid_mdns, '')]), \
                 patch.object(os, 'getuid', return_value=501):
                with self.assertRaisesRegex(macos.UnexpectedAttempt, '1 unexpected network attempts'):
                    iso._judge_capture(
                        pcap, 0, extra_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        outside_port_2=50124, trial_probe_port=50125,
                    )
            pcap.unlink()
            with self.assertRaisesRegex(macos.TraceError, 'Missing pflog0 capture file'):
                iso._judge_capture(
                    pcap, 0, valid_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                    outside_port_2=50124, trial_probe_port=50125,
                )

    def test_single_phase_probe_runs_real_preflight_script_and_rejects_adverse_conditions(self):
        node_bin = shutil.which('node')
        self.assertIsNotNone(node_bin, 'Node is required to exercise macos.PREFLIGHT_SCRIPT')
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            preload = work / 'preload.cjs'
            preload.write_text(PREFLIGHT_PRELOAD_JS, encoding='utf8')
            for sub in ('control', 'node/bin', 'trial/home', 'trial/tmp'):
                (work / sub).mkdir(parents=True, exist_ok=True)
            shared_dir = work / 'users-shared'
            shared_dir.mkdir()
            fake_home = work / 'host-home'
            fake_home.mkdir()

            iso = self._make_isolation(work)
            iso._mdns_uid = 65
            iso._pf_conf_backup = BASE_PF_CONF
            iso._pre_pf_rules = 'anchor "com.apple/*"\n'
            iso._baseline_session = {(101, 1797443000.0, '/System/Library/xpc')}

            # CLI refusal runs under setUp's fail-closed patches before any setup.
            with self.assertRaisesRegex(macos.Unsupported, 'standalone guards') as ctx:
                iso.run(work, 'cli', 50123, 'a' * 40, extra_port=50124)
            self.assertEqual(ctx.exception.reason, 'unsupported-mode')

            def run_real_preflight_case(scenario, *, bad_lo0_substitute=False):
                iso._trial_probe_port = None
                iso._process_windows.clear()
                popen_cmds = []
                connect_targets = []
                clipboard = {'text': ''}
                defaults_store = {}
                pf_state = {'enabled': False, 'pflog_exists': False}

                def fake_start_capture(pcap_path, _err_path):
                    pcap_path.write_bytes(b'pcap-hdr-24-bytes-min!!')
                    td = Mock()
                    td.poll.return_value = None
                    td.returncode = 0
                    iso._tcpdump = td

                def fake_stop_tcpdump():
                    iso._tcpdump = None
                    count_pkts = 6 if bad_lo0_substitute else 5
                    return (0, f'{count_pkts} packets captured\n{count_pkts} packets received by filter\n0 packets dropped by kernel\n')

                def spawn_real_node(cmd, **kw):
                    popen_cmds.append(list(cmd))
                    self.assertIn(macos.PREFLIGHT_SCRIPT, cmd)
                    self.assertFalse(any('check.mjs' in str(arg) for arg in cmd))
                    env_idx = cmd.index('-i') + 1
                    sb_idx = cmd.index('/usr/bin/sandbox-exec')
                    child_env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin')}
                    for entry in cmd[env_idx:sb_idx]:
                        k, v = entry.split('=', 1)
                        child_env[k] = v
                    child_env['TEST_PREFLIGHT_SCENARIO'] = json.dumps(scenario)
                    proc = REAL_POPEN(
                        [node_bin, '--require', str(preload), '-e', macos.PREFLIGHT_SCRIPT],
                        cwd=kw.get('cwd'),
                        env=child_env,
                        stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        text=True,
                    )
                    iso._process_windows[(proc.pid, 1797444000.0, 550)] = [1797444000.0, 1797444002.0]
                    return proc

                def fake_priv(args, **kw):
                    if args == ['pfctl', '-e']:
                        pf_state['enabled'] = True
                    elif args == ['pfctl', '-d']:
                        pf_state['enabled'] = False
                    elif args == ['pfctl', '-s', 'info']:
                        return subprocess.CompletedProcess(args, 0, f'Status: {"Enabled" if pf_state["enabled"] else "Disabled"}\n', '')
                    elif args == ['pfctl', '-sr']:
                        return subprocess.CompletedProcess(args, 0, iso._pre_pf_rules or '', '')
                    elif args == ['ifconfig', 'pflog0', 'create']:
                        pf_state['pflog_exists'] = True
                    elif args == ['ifconfig', 'pflog0', 'destroy']:
                        pf_state['pflog_exists'] = False
                    elif args == ['ifconfig', 'pflog0']:
                        rc = 0 if pf_state['pflog_exists'] else 1
                        err = '' if rc == 0 else 'ifconfig: interface pflog0 does not exist\n'
                        return subprocess.CompletedProcess(args, rc, 'pflog0: flags=0<> mtu 33152\n' if rc == 0 else '', err)
                    elif args == ['launchctl', 'print', 'user/550']:
                        return subprocess.CompletedProcess(args, 3, '', 'Could not find service')
                    return subprocess.CompletedProcess(args, 0, '', '')

                def fake_subproc_run(args, **kw):
                    if args == ['/usr/bin/pbcopy']:
                        clipboard['text'] = kw.get('input', '')
                        return subprocess.CompletedProcess(args, 0, '', '')
                    if args == ['/usr/bin/pbpaste']:
                        return subprocess.CompletedProcess(args, 0, clipboard['text'], '')
                    if args[:2] == ['/usr/bin/defaults', 'write']:
                        defaults_store[args[2]] = args[4]
                        return subprocess.CompletedProcess(args, 0, '', '')
                    if args[:2] == ['/usr/bin/defaults', 'read']:
                        return subprocess.CompletedProcess(args, 0, defaults_store.get(args[2], '') + '\n', '')
                    if args[:2] == ['/usr/bin/defaults', 'delete']:
                        defaults_store.pop(args[2], None)
                        return subprocess.CompletedProcess(args, 0, '', '')
                    if args[:2] == ['/bin/launchctl', 'print']:
                        return subprocess.CompletedProcess(args, 0, 'user/501 = { active }\n', '')
                    raise AssertionError(f'Unexpected controller subprocess.run: {args}')

                def fake_create_conn(addr, timeout=2):
                    connect_targets.append(addr)
                    raise OSError(errno.ECONNREFUSED, 'refused')

                def fake_decode(args, limit, **kw):
                    inner_port = iso._trial_probe_port
                    trial_pid = next(pid for (pid, _, uid) in iso._process_windows if uid == 550)
                    if args[0] == 'tcpdump':
                        lines = [
                            SAMPLE_PFLOG[0],
                            SAMPLE_PFLOG[1],
                            f'1797444000.180000 rule 4/0(match) [uid 550, pid {trial_pid}]: block in on lo0: 127.0.0.1.51240 > 127.0.0.1.{inner_port}: Flags [S], seq 1, win 65535, length 0',
                            SAMPLE_PFLOG[3],
                            SAMPLE_PFLOG[4],
                        ]
                        if bad_lo0_substitute:
                            lines.append(
                                f'1797444000.190000 rule 4/0(match) [uid 550, pid {trial_pid}]: block in on lo0: 192.168.64.5.51241 > 192.168.64.5.{inner_port}: Flags [S], seq 1, win 65535, length 0'
                            )
                        return '\n'.join(lines) + '\n'
                    mdns_out = '\n'.join([
                        SAMPLE_MDNS[0],
                        f'2026-12-16 18:00:00.100000+0000 mDNSResponder: [com.apple.mDNSResponder:Default] [R1] getaddrinfo start -- hostname: preflight.invalid, client pid: {trial_pid} (node)',
                    ]) + '\n'
                    return (mdns_out, '')

                with patch('macos._privileged', side_effect=fake_priv), \
                     patch.object(macos, 'USERS_SHARED_DIR', shared_dir), \
                     patch('macos.Path.home', return_value=fake_home), \
                     patch('macos._host_non_loopback_ips', return_value=['192.168.64.5']), \
                     patch('macos._controller_bind_targets', return_value=(['0.0.0.0', '192.168.64.5', '::'], ['0.0.0.0', '192.168.64.5'])), \
                     patch.object(os, 'getuid', return_value=501), \
                     patch.object(os, 'getgid', return_value=20), \
                     patch.object(iso, '_start_capture', side_effect=fake_start_capture) as mock_start, \
                     patch.object(iso, '_stop_tcpdump', side_effect=fake_stop_tcpdump) as mock_stop, \
                     patch.object(iso, '_list_processes', return_value=[]), \
                     patch.object(iso, '_non_baseline_trial_pids', return_value=[]), \
                     patch('macos.subprocess.run', side_effect=fake_subproc_run), \
                     patch('macos.subprocess.Popen', side_effect=spawn_real_node), \
                     patch('macos.socket.create_connection', side_effect=fake_create_conn), \
                     patch('macos._privileged_bounded', side_effect=fake_decode):
                    res = iso.run(work, 'guards', 50123, 'a' * 40, extra_port=50124)
                    self.assertEqual(res.stdout, b'CHECK preflight\n')
                    self.assertEqual(connect_targets, [('127.0.0.1', iso._trial_probe_port)])
                    self.assertEqual(defaults_store, {})
                    self.assertEqual(list(fake_home.iterdir()), [])
                    self.assertEqual(list(shared_dir.iterdir()), [])
                    mock_start.assert_called_once()
                    mock_stop.assert_not_called()
                    iso.contained()
                    mock_stop.assert_called_once()
                    return popen_cmds

            # Passing path executes real PREFLIGHT_SCRIPT end-to-end.
            cmds = run_real_preflight_case({})
            self.assertEqual(len(cmds), 1)

            # A loopback block to a non-loopback host IP must fail closed, never pass.
            with self.assertRaises(macos.UnexpectedAttempt) as ctx:
                run_real_preflight_case({}, bad_lo0_substitute=True)
            self.assertEqual(ctx.exception.reason, 'unexpected-attempt')

            # Controlled adverse inputs exercised by real PREFLIGHT_SCRIPT and published through check.cli + hosted.publish.
            adverse_cases = [
                ({'allowHostSock': True}, 'host-service-exposed'),
                ({'allowTcpBind': '0.0.0.0'}, 'non-loopback-bind-allowed'),
                ({'allowUdpBind': '0.0.0.0'}, 'non-loopback-bind-allowed'),
                ({'defaultsSignal': True}, 'host-defaults-indeterminate'),
                ({'defaultsGenericErr': True}, 'host-defaults-indeterminate'),
                ({'hostLaunchdSignal': True}, 'host-launchd-indeterminate'),
                ({'selfLaunchdFail': True}, 'host-launchd-indeterminate'),
                ({'micStatus': '0'}, 'microphone-indeterminate'),
            ]
            for scenario, expected_reason in adverse_cases:
                with self.subTest(expected_reason=expected_reason, scenario=scenario):
                    with self.assertRaises(macos.Unsupported) as ctx:
                        run_real_preflight_case(scenario)
                    self.assertEqual(ctx.exception.reason, expected_reason)
                    # Verify the same reasoned error flows through check.cli -> hosted.publish cleanly.
                    chk_out, pub_out, pub_summary = StringIO(), StringIO(), StringIO()
                    with patch.object(check, 'main', side_effect=ctx.exception), redirect_stdout(chk_out):
                        rc = check.cli([])
                    self.assertEqual(rc, 1)
                    self.assertIn(f'CHECK blocked {expected_reason}', chk_out.getvalue())
                    result = subprocess.CompletedProcess(['check'], rc, chk_out.getvalue(), '')
                    with redirect_stdout(pub_out), self.assertRaises(subprocess.CalledProcessError):
                        hosted.publish(result, pub_summary, BytesIO(), 'a' * 40)
                    self.assertIn(f'CHECK blocked {expected_reason}', pub_out.getvalue())
                    self.assertIn(f'    CHECK blocked {expected_reason}', pub_summary.getvalue())

            # Clipboard exposure: feed controller's live nonce back via pbpaste in PREFLIGHT_SCRIPT.
            seen_nonce = {}
            with patch('macos._privileged', side_effect=lambda args, **kw: subprocess.CompletedProcess(args, 0, 'Status: Enabled\n' if args == ['pfctl', '-s', 'info'] else '', '')), \
                 patch.object(macos, 'USERS_SHARED_DIR', shared_dir), \
                 patch('macos.Path.home', return_value=fake_home), \
                 patch('macos._host_non_loopback_ips', return_value=['192.168.64.5']), \
                 patch('macos._controller_bind_targets', return_value=(['0.0.0.0', '192.168.64.5'], ['0.0.0.0', '192.168.64.5'])), \
                 patch.object(iso, '_start_capture'), \
                 patch.object(iso, '_sample_processes', return_value=[]):
                defaults_tmp = {}

                def clip_run(args, **kw):
                    if args == ['/usr/bin/pbcopy']:
                        if kw.get('input'):
                            seen_nonce['val'] = kw['input']
                        return subprocess.CompletedProcess(args, 0, '', '')
                    if args[:2] == ['/usr/bin/defaults', 'write']:
                        defaults_tmp[args[2]] = args[4]
                        return subprocess.CompletedProcess(args, 0, '', '')
                    if args[:2] == ['/usr/bin/defaults', 'read']:
                        return subprocess.CompletedProcess(args, 0, defaults_tmp.get(args[2], '') + '\n', '')
                    if args[:2] == ['/usr/bin/defaults', 'delete']:
                        defaults_tmp.pop(args[2], None)
                        return subprocess.CompletedProcess(args, 0, '', '')
                    if args[:2] == ['/bin/launchctl', 'print']:
                        return subprocess.CompletedProcess(args, 0, 'user/501 = { active }\n', '')
                    raise AssertionError(f'Unexpected run: {args}')

                def clip_popen(cmd, **kw):
                    env_idx = cmd.index('-i') + 1
                    sb_idx = cmd.index('/usr/bin/sandbox-exec')
                    child_env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin')}
                    for entry in cmd[env_idx:sb_idx]:
                        k, v = entry.split('=', 1)
                        child_env[k] = v
                    child_env['TEST_PREFLIGHT_SCENARIO'] = json.dumps({'pasteLeak': seen_nonce['val']})
                    return REAL_POPEN(
                        [node_bin, '--require', str(preload), '-e', macos.PREFLIGHT_SCRIPT],
                        cwd=kw.get('cwd'), env=child_env,
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                    )

                with patch('macos.subprocess.run', side_effect=clip_run), \
                     patch('macos.subprocess.Popen', side_effect=clip_popen):
                    with self.assertRaises(macos.Unsupported) as ctx:
                        iso.run(work, 'guards', 50123, 'a' * 40, extra_port=50124)
                    self.assertEqual(ctx.exception.reason, 'clipboard-exposed')

    def test_context_exit_runs_session_shutdown_and_surfaces_cleanup_failure_without_losing_primary(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'iso1'
            work.mkdir()
            (work / 'control').mkdir()
            iso = self._make_isolation(work)
            iso._session_started = True
            iso._user_created = True
            iso._group_created = True
            iso._pf_rules_loaded = True
            iso._pre_pf_rules = 'anchor "com.apple/*"\n'
            lock_path = work / 'lock'
            iso._lock_file = lock_path.open('w')
            iso._stack = contextlib.ExitStack()
            iso._stack.callback(iso._cleanup)
            fake_td = Mock()
            fake_td.poll.return_value = None
            fake_td.returncode = 0
            fake_td.pid = 77777
            iso._tcpdump = fake_td

            priv_calls = []

            def fake_priv(args, **kw):
                priv_calls.append(tuple(args))
                if args == ['pfctl', '-sr']:
                    return subprocess.CompletedProcess(args, 0, 'anchor "com.apple/*"\n', '')
                if args == ['launchctl', 'print', 'user/550']:
                    return subprocess.CompletedProcess(args, 3, '', 'Could not find service')
                if args[:2] == ['rm', '-rf']:
                    shutil.rmtree(args[2], ignore_errors=True)
                return subprocess.CompletedProcess(args, 0, '', '')

            with patch('macos._privileged', side_effect=fake_priv), \
                 patch.object(macos.Isolation, '__enter__', return_value=iso), \
                 patch.object(iso, '_list_processes', side_effect=[[(9002, 550, 100.0)], [], []]), \
                 patch('macos.fcntl.flock') as mock_flock:
                with self.assertRaisesRegex(macos.Unsupported, 'preflight rejected'):
                    with iso:
                        raise macos.Unsupported('preflight rejected', reason='microphone-indeterminate')

            self.assertIn(('launchctl', 'bootout', 'user/550'), priv_calls)
            self.assertIn(('kill', '-KILL', '9002'), priv_calls)
            self.assertIn(('kill', '-TERM', '77777'), priv_calls)
            self.assertIn(('pfctl', '-f', '/etc/pf.conf'), priv_calls)
            self.assertIn(('dscl', '.', '-delete', '/Users/pd_trial_test_550'), priv_calls)
            self.assertIn(('dscl', '.', '-delete', '/Groups/pd_trial_test_550'), priv_calls)
            mock_flock.assert_called_once()
            self.assertTrue(iso._lock_file is None)

            # Cleanup failure during an active error must surface BOTH errors without hiding either.
            work2 = Path(tmp) / 'iso2'
            work2.mkdir()
            iso2 = self._make_isolation(work2)
            iso2._session_started = True
            iso2._pf_rules_loaded = True
            iso2._pre_pf_rules = 'anchor "com.apple/*"\n'
            iso2._stack = contextlib.ExitStack()
            iso2._stack.callback(iso2._cleanup)

            def fail_restore(args, **kw):
                if args == ['launchctl', 'print', 'user/550']:
                    return subprocess.CompletedProcess(args, 3, '', 'Could not find service')
                if args == ['pfctl', '-sr']:
                    return subprocess.CompletedProcess(args, 0, 'block all\n', '')
                return subprocess.CompletedProcess(args, 0, '', '')

            with patch('macos._privileged', side_effect=fail_restore), \
                 patch.object(macos.Isolation, '__enter__', return_value=iso2), \
                 patch.object(iso2, '_list_processes', side_effect=[[], [], []]):
                with self.assertRaises(macos.CompoundFailure) as ctx:
                    with iso2:
                        raise macos.Unsupported('mic bad', reason='microphone-indeterminate')
            self.assertEqual(ctx.exception.reasons, ('microphone-indeterminate', 'pf-restore-failed'))
            self.assertEqual(check._error_reasons(ctx.exception), ['microphone-indeterminate', 'pf-restore-failed'])

    def test_every_shutdown_failure_order_keeps_isolation_active(self):
        cases = 0
        for mode_cleanup in (False, True):
            for pf_restore_ok, print_status, bootout_ok, ps_ok, kill_resists, late_worker in product(
                (False, True), ('absent', 'error', 'active'), (False, True), (False, True), (False, True), (False, True)
            ):
                cases += 1
                with self.subTest(
                    mode_cleanup=mode_cleanup, pf_restore_ok=pf_restore_ok, print_status=print_status,
                    bootout_ok=bootout_ok, ps_ok=ps_ok, kill_resists=kill_resists, late_worker=late_worker,
                ), tempfile.TemporaryDirectory() as tmp:
                    work = Path(tmp)
                    iso = self._make_isolation(work)
                    iso._session_started = True
                    iso._user_created = True
                    iso._group_created = True
                    iso._pf_rules_loaded = True
                    iso._pre_pf_rules = 'anchor "com.apple/*"\n'
                    iso._pre_pf_nat = ''
                    iso._pre_pf_anchors = 'com.apple\n'
                    lock_path = work / 'lock'
                    iso._lock_file = lock_path.open('w')
                    fake_td = Mock()
                    fake_td.poll.return_value = None
                    fake_td.returncode = 0
                    fake_td.pid = 88888
                    iso._tcpdump = fake_td

                    priv_calls = []
                    ps_reads = {'n': 0}

                    def fake_priv(args, **kw):
                        priv_calls.append(tuple(args))
                        if args == ['launchctl', 'bootout', 'user/550']:
                            rc = 0 if bootout_ok else 1
                            err = '' if bootout_ok else 'Operation not permitted'
                            return subprocess.CompletedProcess(args, rc, '', err)
                        if args == ['launchctl', 'print', 'user/550']:
                            if print_status == 'absent':
                                return subprocess.CompletedProcess(args, 3, '', 'Could not find service')
                            if print_status == 'active':
                                return subprocess.CompletedProcess(args, 0, 'session active', '')
                            return subprocess.CompletedProcess(args, 1, '', 'unexpected inspection error')
                        if args == ['pfctl', '-sr']:
                            out = 'anchor "com.apple/*"\n' if pf_restore_ok else 'block return out quick on !lo0 all\n'
                            return subprocess.CompletedProcess(args, 0, out, '')
                        if args == ['pfctl', '-sn']:
                            return subprocess.CompletedProcess(args, 0, '', '')
                        if args == ['pfctl', '-s', 'Anchors']:
                            return subprocess.CompletedProcess(args, 0, 'com.apple\n', '')
                        if args[:2] == ['rm', '-rf']:
                            shutil.rmtree(args[2], ignore_errors=True)
                        return subprocess.CompletedProcess(args, 0, '', '')

                    def fake_ps():
                        ps_reads['n'] += 1
                        if not ps_ok:
                            raise macos.TraceError('ps failed', reason='ps-inventory-failed')
                        if kill_resists:
                            return [(9005, 550, 100.0)]
                        # Call 1: initial scan in _kill_all_trial_processes; Call 2: loop verify empty; Call 3: final check before stop_tcpdump.
                        if late_worker and ps_reads['n'] >= 3:
                            return [(9006, 550, 101.0)]
                        return []

                    session_and_workers_ok = bootout_ok and print_status == 'absent' and ps_ok and not kill_resists and not late_worker
                    all_ok = session_and_workers_ok and pf_restore_ok
                    with patch('macos._privileged', side_effect=fake_priv), \
                         patch.object(iso, '_list_processes', side_effect=fake_ps), \
                         patch('macos.time.monotonic', side_effect=count(0.0, 5.0)), \
                         patch('macos.time.sleep'), \
                         patch('macos.fcntl.flock'):
                        try:
                            if not mode_cleanup:
                                if all_ok:
                                    iso._teardown_workers_and_capture()
                                else:
                                    with self.assertRaises((macos.WorkerRemained, macos.TraceError)):
                                        iso._teardown_workers_and_capture()
                            else:
                                if all_ok:
                                    iso._cleanup()
                                else:
                                    with self.assertRaises((macos.WorkerRemained, macos.TraceError)):
                                        iso._cleanup()
                        finally:
                            if iso._lock_file is not None:
                                iso._lock_file.close()
                                iso._lock_file = None

                    if all_ok:
                        self.assertIn(('kill', '-TERM', '88888'), priv_calls)
                        self.assertIn(('pfctl', '-f', '/etc/pf.conf'), priv_calls)
                    elif not session_and_workers_ok:
                        self.assertFalse(any(c[0] == 'pfctl' for c in priv_calls))
                        self.assertFalse(any(c[:2] == ('kill', '-TERM') for c in priv_calls))
                        self.assertFalse(any(c[0] == 'dscl' for c in priv_calls))
                    else:
                        self.assertIn(('pfctl', '-f', '/etc/pf.conf'), priv_calls)
                        self.assertFalse(any(c[0] == 'dscl' for c in priv_calls))
        self.assertEqual(cases, 192)

    def test_refuses_active_custom_pf_state_and_bounds_teardown_log_window(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            for sub in ('control', 'trial/home', 'trial/tmp'):
                (work / sub).mkdir(parents=True, exist_ok=True)
            iso = self._make_isolation(work)
            iso._pre_pf_rules = 'anchor "com.apple/*"\n'
            iso._pre_pf_nat = 'nat on en0 from 10.0.0.0/8 -> (en0)\n'
            iso._pre_pf_anchors = 'com.apple\n'
            with patch.object(iso, 'prepare_tree', side_effect=AssertionError('Forbidden prepare_tree call')):
                with self.assertRaisesRegex(macos.Unsupported, 'PF NAT/rdr') as ctx:
                    iso.run(work, 'guards', 50123, 'a' * 40, extra_port=50124)
                self.assertEqual(ctx.exception.reason, 'custom-pf-state')

                iso._pre_pf_nat = ''
                iso._pre_pf_anchors = 'com.apple\ncustom_anchor\n'
                with self.assertRaisesRegex(macos.Unsupported, 'custom PF anchors') as ctx:
                    iso.run(work, 'guards', 50123, 'a' * 40, extra_port=50124)
                self.assertEqual(ctx.exception.reason, 'custom-pf-state')

                iso._pre_pf_anchors = 'com.apple\n'
                iso._pre_pf_rules = 'block drop quick on en0 from any to any\n'
                with self.assertRaisesRegex(macos.Unsupported, 'custom PF filter rules') as ctx:
                    iso.run(work, 'guards', 50123, 'a' * 40, extra_port=50124)
                self.assertEqual(ctx.exception.reason, 'custom-pf-state')

            events = []
            td = Mock()
            td.poll.return_value = None
            iso._tcpdump = td
            iso._start_time = '2026-12-16 18:00:00'

            def fake_teardown():
                events.append('teardown_done')
                return (0, '0 packets captured\n0 packets received by filter\n0 packets dropped by kernel\n')

            def fake_judge(pcap, rc, err, start, end, **kw):
                events.append(('judge_end', end))

            real_dt = datetime

            class FakeDatetime:
                @classmethod
                def now(cls):
                    events.append('capture_end_time')
                    return real_dt(2026, 12, 16, 18, 0, 5)

            with patch.object(iso, '_sample_processes'), \
                 patch.object(iso, '_non_baseline_trial_pids', return_value=[]), \
                 patch.object(iso, '_teardown_workers_and_capture', side_effect=fake_teardown), \
                 patch.object(iso, '_judge_capture', side_effect=fake_judge), \
                 patch('macos.datetime', FakeDatetime):
                iso.contained()
            self.assertEqual(events[:2], ['teardown_done', 'capture_end_time'])
            self.assertEqual(events[2][0], 'judge_end')

    def test_preflight_cleans_probes_and_surfaces_cleanup_failures(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            control = work / 'control'
            control.mkdir()
            (work / 'trial').mkdir()
            shared_dir = work / 'users-shared'
            fake_home = work / 'host-home'
            fake_home.mkdir()
            iso = self._make_isolation(work)
            iso._host_ips = ['192.168.64.5']

            # 1) Missing /Users/Shared fails cleanly before creating probes or invoking subprocesses.
            with patch.object(macos, 'USERS_SHARED_DIR', shared_dir), \
                 patch('macos.Path.home', return_value=fake_home):
                with self.assertRaisesRegex(macos.Unsupported, '/Users/Shared directory missing') as ctx:
                    iso._run_preflight(work, 50123, 50124, {}, control)
                self.assertEqual(ctx.exception.reason, 'missing-users-shared')
            self.assertEqual(list(fake_home.iterdir()), [])
            self.assertEqual(list(control.iterdir()), [])

            # 2) Controller launchctl positive control failure removes probes cleanly.
            shared_dir.mkdir()
            defaults_store = {}

            def fail_host_lctl(args, **kw):
                if args == ['/usr/bin/pbcopy']:
                    return subprocess.CompletedProcess(args, 0, '', '')
                if args[:2] == ['/usr/bin/defaults', 'write']:
                    defaults_store[args[2]] = args[4]
                    return subprocess.CompletedProcess(args, 0, '', '')
                if args[:2] == ['/usr/bin/defaults', 'read']:
                    return subprocess.CompletedProcess(args, 0, defaults_store.get(args[2], '') + '\n', '')
                if args[:2] == ['/usr/bin/defaults', 'delete']:
                    defaults_store.pop(args[2], None)
                    return subprocess.CompletedProcess(args, 0, '', '')
                if args[:2] == ['/bin/launchctl', 'print']:
                    return subprocess.CompletedProcess(args, 1, '', 'launchd unavailable')
                raise AssertionError(f'Unexpected run: {args}')

            with patch.object(macos, 'USERS_SHARED_DIR', shared_dir), \
                 patch('macos.Path.home', return_value=fake_home), \
                 patch('macos._controller_bind_targets', return_value=(['0.0.0.0', '192.168.64.5'], ['0.0.0.0', '192.168.64.5'])), \
                 patch('macos.subprocess.run', side_effect=fail_host_lctl):
                with self.assertRaises(macos.Unsupported) as ctx:
                    iso._run_preflight(work, 50123, 50124, {}, control)
                self.assertEqual(ctx.exception.reason, 'host-launchd-failed')
            self.assertEqual(defaults_store, {})
            self.assertEqual(list(fake_home.iterdir()), [])
            self.assertEqual(list(shared_dir.iterdir()), [])
            self.assertEqual(list(control.iterdir()), [])

            # 3) Failed defaults delete & pbcopy clear during an active preflight failure must surface BOTH errors.
            def fail_lctl_and_cleanup(args, **kw):
                if args == ['/usr/bin/pbcopy']:
                    return subprocess.CompletedProcess(args, 0 if kw.get('input') else 1, '', '' if kw.get('input') else 'pbcopy clear failed')
                if args[:2] == ['/usr/bin/defaults', 'write']:
                    defaults_store[args[2]] = args[4]
                    return subprocess.CompletedProcess(args, 0, '', '')
                if args[:2] == ['/usr/bin/defaults', 'read']:
                    return subprocess.CompletedProcess(args, 0, defaults_store.get(args[2], '') + '\n', '')
                if args[:2] == ['/usr/bin/defaults', 'delete']:
                    return subprocess.CompletedProcess(args, 1, '', 'cannot delete')
                if args[:2] == ['/bin/launchctl', 'print']:
                    return subprocess.CompletedProcess(args, 1, '', 'launchd unavailable')
                raise AssertionError(f'Unexpected run: {args}')

            with patch.object(macos, 'USERS_SHARED_DIR', shared_dir), \
                 patch('macos.Path.home', return_value=fake_home), \
                 patch('macos._controller_bind_targets', return_value=(['0.0.0.0', '192.168.64.5'], ['0.0.0.0', '192.168.64.5'])), \
                 patch('macos.subprocess.run', side_effect=fail_lctl_and_cleanup):
                with self.assertRaises(macos.CompoundFailure) as ctx:
                    iso._run_preflight(work, 50123, 50124, {}, control)
                self.assertEqual(ctx.exception.reasons, ('host-launchd-failed', 'cleanup-failed'))
                self.assertEqual(len(ctx.exception.cleanup_errors), 2)


if __name__ == '__main__':
    unittest.main()
