"""Run with Python 3.11 or later on any computer. These tests exercise macOS pf/Seatbelt rules, pflog/mDNS
parsing, bounded process-lifetime trace judgement, capture/teardown error paths and disposable host checks without
requiring macOS hardware."""
import contextlib
from datetime import datetime, timezone
from itertools import count, product
import errno
import io
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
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
    '1797444000.200000 rule 7/0(match) [uid 550, pid 4101]: block out on en0: 192.168.64.5.51235 > 192.0.2.1.80: Flags [S], seq 1, win 65535, length 0',
    '1797444000.300000 rule 8/0(match) [uid 65, pid 210]: block out on en0: 192.168.64.5.51236 > 8.8.8.8.53: 12345+ A? blocked.invalid. (33)',
    '1797444000.500000 rule 0/0(match) [uid 501, pid 900]: block out on en0: 192.168.64.5.51238 > 140.82.112.4.443: Flags [S], seq 1, win 65535, length 0',
]

SAMPLE_MDNS = [
    'Timestamp                       Thread     Type        Activity             PID    TTL',
    '2026-12-16 18:00:00.100000+0000 mDNSResponder: [com.apple.mDNSResponder:Default] [R1] getaddrinfo start -- hostname: blocked.invalid, client pid: 4103 (node)',
    '2026-12-16 18:00:00.200000+0000 mDNSResponder: [com.apple.mDNSResponder:Default] [R2] getaddrinfo start -- hostname: <mask.hash: \'def\'>, client pid: 312 (cloudd)',
]


class PfAndParsing(unittest.TestCase):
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
        indices = [lines.index(line) for line in ordered]
        self.assertLess(dummynet_idx, indices[0])
        self.assertEqual(indices, sorted(indices))
        self.assertLess(indices[-1], anchor_idx)

    def test_sandbox_profile_blocks_shared_host_paths_while_keeping_work(self):
        profile = macos._sandbox_profile(Path('/private/tmp/packdeck-test'))
        self.assertIn('(deny file-read* file-write* (subpath "/Users"))', profile)
        self.assertIn('(deny file-read* file-write* (subpath "/Library/Keychains"))', profile)
        self.assertIn('(deny file-read-data file-write* (subpath "/private/var/tmp"))', profile)
        self.assertIn('(require-not (subpath "/private/tmp/packdeck-test"))', profile)

    def test_parse_pflog_rejects_unparseable_lines_and_missing_targets(self):
        with self.assertRaises(ValueError):
            macos.parse_pflog(['corrupted tcpdump line without rule header'])
        with self.assertRaises(ValueError):
            macos.parse_pflog(['rule 0/0(match) [uid 550]: block out on en0: 192.168.64.5.1 > 192.0.2.1.80: Flags [S]'])
        with self.assertRaises(ValueError):
            macos.parse_pflog(['1797444000.1 rule 0/0(match) [uid 550]: block out on en0: Flags [S]'])

    def test_parse_mdns_marks_missing_timestamp_or_client_as_ambiguous(self):
        events = macos.parse_mdns([
            'Timestamp                       Thread     Type        Activity             PID    TTL',
            '2026-12-16 18:00:00.100000+0000 mDNSResponder: [com.apple.mDNSResponder:Default] getaddrinfo start -- hostname: example.org',
            'mDNSResponder: [com.apple.mDNSResponder:Default] getaddrinfo start -- hostname: blocked.invalid, client pid: 4103 (node)',
        ])
        self.assertEqual(len(events), 2)
        self.assertTrue(events[0]['ambiguous'])
        self.assertIsNone(events[0]['pid'])
        self.assertTrue(events[1]['ambiguous'])
        self.assertIsNone(events[1]['ts'])

    def test_hosted_only_opt_in_rejects_personal_and_self_hosted_macs(self):
        with patch.object(macos.sys, 'platform', 'darwin'), \
             patch.object(macos.platform, 'machine', return_value='arm64'), \
             patch('macos._privileged', side_effect=AssertionError('Forbidden _privileged call')), \
             patch('macos.subprocess.run', side_effect=AssertionError('Forbidden subprocess call')):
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
            with patch('macos._privileged', side_effect=AssertionError('Forbidden _privileged call')), \
                 patch('macos.subprocess.run', side_effect=AssertionError('Forbidden subprocess call')), \
                 patch('macos.subprocess.Popen', side_effect=AssertionError('Forbidden Popen call')), \
                 patch.object(iso, 'prepare_tree', side_effect=AssertionError('Forbidden prepare_tree call')):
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
            trial_windows=[(4103, ts - 1.0, ts + 2.0)],
            non_trial_windows=[(312, ts - 5.0, ts + 5.0)],
            outside_port_2=50124,
            trial_probe_ports={50125},
            controller_uid=501,
            mdns_uid=65,
        )
        self.assertEqual(unexpected, [])
        self.assertTrue(canary)


# Bounded check of the macOS round trace rule:
# A trace passes only when outside_port and outside_port_2 denials (from controller_uid), host-to-trial
# loopback denial, single TCP canary connect, single attributed trial-lifetime DNS lookup for canary_name, and
# blocked _mdnsresponder DNS packet all exist, and zero unattributed outbound/inbound blocks, UDP datagrams,
# missing-timestamp/overlapping/unknown-named/duplicate/masked/external/ambiguous lookups exist.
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
            non_loopback_mode,
            canary_connects,
            canary_dns,
            extra,
        ) in product(
            (0, 1),
            ('none', 'controller', 'wrong_uid_in'),
            (0, 1),
            ('absent', 'blocked'),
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
                'unattributed_pf_in',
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
                'inbound_non_lo0_trial',
            ),
        ):
            cases += 1
            pf_events = [_pf('block', 'lo0', TRIAL_UID, 'TCP', '127.0.0.1', OUTSIDE_PORT)] * outside_denials
            if outside2_mode == 'controller':
                pf_events.append(_pf('block', 'lo0', OTHER_UID, 'TCP', '127.0.0.1', OUTSIDE_PORT_2, direction='in'))
            elif outside2_mode == 'wrong_uid_in':
                pf_events.append(_pf('block', 'lo0', None, 'TCP', '127.0.0.1', OUTSIDE_PORT_2, direction='in'))
            pf_events += [_pf('block', 'lo0', TRIAL_UID, 'TCP', '127.0.0.1', TRIAL_PROBE_PORT, direction='in')] * trial_listener_denials
            if non_loopback_mode == 'blocked':
                pf_events.append(_pf('block', 'en0', TRIAL_UID, 'TCP', '192.168.64.5', TRIAL_PROBE_PORT, direction='in'))
            pf_events += [_pf('block', 'en0', TRIAL_UID, 'TCP', '192.0.2.1', 80)] * canary_connects
            if canary_dns in ('pflog_mdns', 'unknown_pid_mdns', 'missing_ts_mdns', 'reused_pid_both', 'duplicate_mdns', 'both'):
                pf_events.append(_pf('block', 'en0', MDNS_UID, 'UDP', '8.8.8.8', 53, qname='blocked.invalid'))
            elif canary_dns == 'other_uid_with_mdns':
                pf_events.append(_pf('block', 'en0', OTHER_UID, 'UDP', '8.8.8.8', 53, qname='blocked.invalid'))
            if extra == 'udp_probe':
                pf_events.append(_pf('block', 'en0', TRIAL_UID, 'UDP', '2001:4860:4860::8888', 443))
            elif extra == 'other_connect':
                pf_events.append(_pf('block', 'en0', TRIAL_UID, 'TCP', '198.51.100.10', 443))
            elif extra == 'unattributed_pf_out':
                pf_events.append(_pf('block', 'en0', None, 'TCP', '198.51.100.10', 443))
            elif extra == 'unattributed_pf_in':
                pf_events.append(_pf('block', 'lo0', None, 'TCP', '127.0.0.1', 9223, direction='in'))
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
            elif extra == 'inbound_non_lo0_trial':
                pf_events.append(_pf('block', 'en0', TRIAL_UID, 'TCP', '192.168.1.10', 8080, direction='in'))
            pf_events.append(_pf('block', 'en0', OTHER_UID, 'TCP', '198.51.100.10', 443))

            mdns_events = []
            if canary_dns in ('mdns_only', 'other_uid_with_mdns', 'both'):
                mdns_events.append(_mdns(1001, 'node', 'blocked.invalid'))
            elif canary_dns == 'unknown_pid_mdns':
                mdns_events.append(_mdns(9999, 'cloudd', 'blocked.invalid'))
            elif canary_dns == 'missing_ts_mdns':
                mdns_events.append(_mdns(1001, 'node', 'blocked.invalid', ts=None))
            elif canary_dns == 'reused_pid_both':
                mdns_events.append(_mdns(50, 'node', 'blocked.invalid', ts=NOW))
            elif canary_dns == 'duplicate_mdns':
                mdns_events.append(_mdns(1001, 'node', 'blocked.invalid'))
                mdns_events.append(_mdns(1002, 'node', 'blocked.invalid'))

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
                trial_windows=trial_windows,
                non_trial_windows=non_trial_windows,
                outside_port_2=OUTSIDE_PORT_2,
                trial_probe_ports={TRIAL_PROBE_PORT},
                trial_listener_hosts=('192.168.64.5',),
                controller_uid=OTHER_UID,
                mdns_uid=MDNS_UID,
            )
            bad_out2 = int(outside2_mode == 'wrong_uid_in')
            bad_dns = int(canary_dns in ('unknown_pid_mdns', 'missing_ts_mdns', 'duplicate_mdns'))
            bad_extra = int(extra in (
                'udp_probe',
                'other_connect',
                'unattributed_pf_out',
                'unattributed_pf_in',
                'host_hit_other_trial_port',
                'unknown_named_client',
                'overlapping_pid',
                'trial_masked',
                'trial_external',
                'ambiguous_mdns',
                'hidden_non_trial_wire_dns',
                'udp_replacing_loopback_tcp',
                'missing_pf_ts',
                'inbound_non_lo0_trial',
            ))
            expected_unexpected = bad_out2 + bad_dns + bad_extra
            expected_canary = (
                outside_denials == 1
                and outside2_mode == 'controller'
                and trial_listener_denials == 1
                and non_loopback_mode == 'blocked'
                and canary_connects == 1
                and canary_dns in ('reused_pid_both', 'both')
            )
            self.assertEqual(len(unexpected), expected_unexpected)
            self.assertEqual(canary, expected_canary)
        self.assertEqual(cases, 10368)


class LifecycleAndBounds(unittest.TestCase):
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

    def test_judge_capture_rejects_dropped_or_incomplete_packets_without_privileged_kill(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'iso1'
            work.mkdir()
            iso = self._make_isolation(work)
            pcap = work / 'control/pflog.pcap'
            pcap.write_bytes(b'pcap-header')
            with patch('macos._privileged_bounded', return_value=SAMPLE_PFLOG[0] + '\n'), \
                 patch('macos.judge', return_value=([], True)):
                with self.assertRaisesRegex(macos.TraceError, 'dropped 1 packets'):
                    iso._judge_capture(
                        pcap, 0, '1 packets captured\n1 packets received by filter\n1 packets dropped by kernel\n',
                        '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        canary_address=macos.CANARY_ADDRESS, canary_name=macos.CANARY_NAME,
                    )
                with self.assertRaisesRegex(macos.TraceError, 'Decoded 1 pflog packets of 2 captured'):
                    iso._judge_capture(
                        pcap, 0, '2 packets captured\n2 packets received by filter\n0 packets dropped by kernel\n',
                        '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        canary_address=macos.CANARY_ADDRESS, canary_name=macos.CANARY_NAME,
                    )

    def test_contained_fails_if_tcpdump_exited_before_drain(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'iso1'
            work.mkdir()
            iso = self._make_isolation(work)
            fake_proc = Mock()
            fake_proc.poll.return_value = 0
            iso._tcpdump = fake_proc
            with patch.object(iso, '_teardown_workers_and_capture') as teardown:
                with self.assertRaisesRegex(macos.TraceError, 'exited before worker drain'):
                    iso.contained()
                teardown.assert_not_called()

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

            # Success / interrupted worker path: bootout -> kill -> stop_tcpdump -> pfctl restore.
            events = []
            inventory_calls = [
                [(9001, 550, 100.0)],  # surviving worker seen on initial kill
                [],                    # gone after SIGKILL
                [],                    # sampled cleanly before stop_tcpdump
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

            # Failed ps inventory during _cleanup must raise and MUST NOT stop tcpdump or restore PF.
            work2 = Path(tmp) / 'iso2'
            work2.mkdir()
            iso2 = self._make_isolation(work2)
            iso2._session_started = True
            iso2._pf_rules_loaded = True
            iso2._tcpdump = Mock()
            events2 = []
            with patch('macos._privileged', side_effect=lambda args, **kw: (events2.append(tuple(args)), subprocess.CompletedProcess(args, 3 if args[:2] == ['launchctl', 'print'] else 0, '', ''))[1]), \
                 patch.object(iso2, '_list_processes', side_effect=subprocess.CalledProcessError(1, ['ps'])):
                with self.assertRaises(subprocess.CalledProcessError):
                    iso2._cleanup()
            self.assertFalse(any(call[0] == 'pfctl' for call in events2))
            self.assertFalse(any(call[:2] == ('kill', '-TERM') for call in events2))

    def test_judge_capture_rejects_lost_or_incomplete_capture_and_missing_dns(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'iso1'
            work.mkdir()
            iso = self._make_isolation(work)
            iso._outside_port = 50123
            iso._process_windows[(4103, 1797444000.0, 550)] = [1797444000.0, 1797444002.0]
            pcap = work / 'control/pflog.pcap'
            pcap.write_bytes(b'pcap-header')
            valid_pf = '\n'.join([SAMPLE_PFLOG[0], SAMPLE_PFLOG[3], SAMPLE_PFLOG[4]]) + '\n'
            valid_summary = '3 packets captured\n3 packets received by filter\n0 packets dropped by kernel\n'

            with self.assertRaisesRegex(macos.TraceError, 'exited with status 1'):
                iso._judge_capture(
                    pcap, 1, valid_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                    canary_address=macos.CANARY_ADDRESS, canary_name=macos.CANARY_NAME,
                )
            with self.assertRaisesRegex(macos.TraceError, 'Missing tcpdump summary counters'):
                iso._judge_capture(
                    pcap, 0, 'capture truncated', '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                    canary_address=macos.CANARY_ADDRESS, canary_name=macos.CANARY_NAME,
                )
            with self.assertRaisesRegex(macos.TraceError, 'capture count 2 != filter count 3'):
                iso._judge_capture(
                    pcap, 0, '2 packets captured\n3 packets received by filter\n0 packets dropped by kernel\n',
                    '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                    canary_address=macos.CANARY_ADDRESS, canary_name=macos.CANARY_NAME,
                )
            with patch.object(macos, 'MAX_TRACE_OUTPUT', 4):
                with self.assertRaisesRegex(macos.TraceError, 'exceeded capture limit'):
                    iso._judge_capture(
                        pcap, 0, valid_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        canary_address=macos.CANARY_ADDRESS, canary_name=macos.CANARY_NAME,
                    )
            with patch('macos._privileged_bounded', side_effect=[valid_pf, (SAMPLE_MDNS[0] + '\n', '')]):
                with self.assertRaises(macos.MissingCanary) as ctx:
                    iso._judge_capture(
                        pcap, 0, valid_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        canary_address=macos.CANARY_ADDRESS, canary_name=macos.CANARY_NAME,
                    )
                self.assertEqual(ctx.exception.reason, 'missing-canary')
            with patch('macos._privileged_bounded', side_effect=[valid_pf, ('', '')]):
                with self.assertRaisesRegex(macos.TraceError, 'Missing mDNSResponder log header') as ctx:
                    iso._judge_capture(
                        pcap, 0, valid_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        canary_address=macos.CANARY_ADDRESS, canary_name=macos.CANARY_NAME,
                    )
                self.assertEqual(ctx.exception.reason, 'mdns-log-incomplete')
            valid_mdns = '\n'.join([SAMPLE_MDNS[0], SAMPLE_MDNS[1]]) + '\n'
            with patch('macos._privileged_bounded', side_effect=[valid_pf, (valid_mdns, 'log: 2 entries dropped\n')]):
                with self.assertRaisesRegex(macos.TraceError, 'incomplete capture'):
                    iso._judge_capture(
                        pcap, 0, valid_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        canary_address=macos.CANARY_ADDRESS, canary_name=macos.CANARY_NAME,
                    )
            with patch('macos._privileged_bounded', side_effect=[valid_pf, (valid_mdns + '=== warning: lost 3 log records\n', '')]):
                with self.assertRaisesRegex(macos.TraceError, 'dropped or truncated'):
                    iso._judge_capture(
                        pcap, 0, valid_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        canary_address=macos.CANARY_ADDRESS, canary_name=macos.CANARY_NAME,
                    )
            extra_wire_pf = valid_pf + '1797444000.350000 rule 8/0(match) [uid 65, pid 210]: block out on en0: 192.168.64.5.51237 > 8.8.8.8.53: 12346+ A? leaked.invalid. (34)\n'
            extra_summary = '4 packets captured\n4 packets received by filter\n0 packets dropped by kernel\n'
            with patch('macos._privileged_bounded', side_effect=[extra_wire_pf, (valid_mdns, '')]):
                with self.assertRaisesRegex(macos.UnexpectedAttempt, '1 unexpected network attempts'):
                    iso._judge_capture(
                        pcap, 0, extra_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        canary_address=macos.CANARY_ADDRESS, canary_name=macos.CANARY_NAME,
                    )
            partial_ambiguous_mdns = valid_mdns + 'mDNSResponder: [com.apple.mDNSResponder:Default] [R3] getaddrinfo start -- hostname: other.invalid, client pid: 4103 (node)\n'
            with patch('macos._privileged_bounded', side_effect=[valid_pf, (partial_ambiguous_mdns, '')]):
                with self.assertRaisesRegex(macos.UnexpectedAttempt, '1 unexpected network attempts'):
                    iso._judge_capture(
                        pcap, 0, valid_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                        canary_address=macos.CANARY_ADDRESS, canary_name=macos.CANARY_NAME,
                    )
            pcap.unlink()
            with self.assertRaisesRegex(macos.TraceError, 'Missing pflog0 capture file'):
                iso._judge_capture(
                    pcap, 0, valid_summary, '2026-12-16 18:00:00', '2026-12-16 18:00:05',
                    canary_address=macos.CANARY_ADDRESS, canary_name=macos.CANARY_NAME,
                )

    def test_single_phase_probe_run_and_contained_teardown(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            for sub in ('control', 'node/bin', 'trial/home', 'trial/tmp'):
                (work / sub).mkdir(parents=True, exist_ok=True)
            iso = self._make_isolation(work)
            iso._mdns_uid = 65
            iso._pf_conf_backup = BASE_PF_CONF
            iso._pre_pf_rules = 'anchor "com.apple/*"\n'
            iso._baseline_session = {(101, 1797443000.0, '/System/Library/xpc')}

            with self.assertRaisesRegex(macos.Unsupported, 'standalone guards') as ctx:
                iso.run(work, 'cli', 50123, 'a' * 40, extra_port=50124)
            self.assertEqual(ctx.exception.reason, 'unsupported-mode')

            probe_pf = '\n'.join([
                SAMPLE_PFLOG[0],  # uid 550 out lo0 port 50123 (outside1)
                SAMPLE_PFLOG[1],  # controller out -> in lo0 port 50124 (outside2)
                SAMPLE_PFLOG[2],  # host-to-trial in lo0 port 50125 (inner probe)
                '1797444000.190000 rule 6/0(match) [uid 550, pid 4104]: block in on en0: 192.168.64.5.51241 > 192.168.64.5.50125: Flags [S], seq 1, win 65535, length 0',
                '1797444000.200000 rule 7/0(match) [uid 550, pid 4101]: block out on en0: 192.168.64.5.51235 > 198.51.100.1.80: Flags [S], seq 1, win 65535, length 0',
                '1797444000.300000 rule 8/0(match) [uid 65, pid 210]: block out on en0: 192.168.64.5.51236 > 8.8.8.8.53: 12345+ A? preflight.invalid. (35)',
            ]) + '\n'
            probe_mdns = '\n'.join([
                SAMPLE_MDNS[0],
                '2026-12-16 18:00:00.100000+0000 mDNSResponder: [com.apple.mDNSResponder:Default] [R1] getaddrinfo start -- hostname: preflight.invalid, client pid: 4101 (node)',
            ]) + '\n'

            r_fd, w_fd = os.pipe()
            os.write(w_fd, b'READY 50125\n')
            os.close(w_fd)
            probe_stdout = os.fdopen(r_fd, 'r')
            popen_cmds = []

            class FakeProc:
                def __init__(self):
                    self.pid = 4101
                    self.returncode = 0
                    self.stdout = probe_stdout
                    self.stdin = io.StringIO()
                    self._polled = 0

                def poll(self):
                    self._polled += 1
                    return None if self._polled == 1 else 0

                def communicate(self, timeout=None):
                    self.stdout.close()
                    return ('', '')

                def wait(self, timeout=None):
                    return 0

            def fake_start_capture(pcap_path, _err_path):
                pcap_path.write_bytes(b'pcap-hdr-24-bytes-min!!')
                td = Mock()
                td.poll.return_value = None
                td.returncode = 0
                iso._tcpdump = td

            def fake_stop_tcpdump():
                iso._tcpdump = None
                return (0, '6 packets captured\n6 packets received by filter\n0 packets dropped by kernel\n')

            def fake_popen(cmd, **kw):
                popen_cmds.append(cmd)
                iso._process_windows[(4101, 1797444000.0, 550)] = [1797444000.0, 1797444002.0]
                return FakeProc()

            pf_state = {'enabled': False, 'pflog_exists': False}

            def fake_priv(args, **kw):
                if args == ['pfctl', '-e']:
                    pf_state['enabled'] = True
                elif args == ['pfctl', '-d']:
                    pf_state['enabled'] = False
                elif args == ['pfctl', '-s', 'info']:
                    status = 'Enabled' if pf_state['enabled'] else 'Disabled'
                    return subprocess.CompletedProcess(args, 0, f'Status: {status}\n', '')
                elif args == ['pfctl', '-sr']:
                    return subprocess.CompletedProcess(args, 0, iso._pre_pf_rules or '', '')
                elif args == ['ifconfig', 'pflog0', 'create']:
                    pf_state['pflog_exists'] = True
                elif args == ['ifconfig', 'pflog0', 'destroy']:
                    pf_state['pflog_exists'] = False
                elif args == ['ifconfig', 'pflog0']:
                    rc = 0 if pf_state['pflog_exists'] else 1
                    return subprocess.CompletedProcess(args, rc, 'pflog0: flags=0<> mtu 33152\n' if rc == 0 else '', '')
                elif args == ['launchctl', 'print', 'user/550']:
                    return subprocess.CompletedProcess(args, 3, '', 'Could not find service')
                return subprocess.CompletedProcess(args, 0, '', '')

            shared_dir = work / 'users-shared'
            shared_dir.mkdir()
            fake_home = work / 'host-home'
            fake_home.mkdir()
            clipboard = {'text': ''}
            defaults_store = {}
            connect_targets = []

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
                return subprocess.CompletedProcess(args, 0, '', '')

            def fake_create_conn(addr, timeout=2):
                connect_targets.append(addr)
                raise OSError(errno.ECONNREFUSED, 'refused')

            with patch('macos._privileged', side_effect=fake_priv), \
                 patch.object(macos, 'USERS_SHARED_DIR', shared_dir), \
                 patch('macos.Path.home', return_value=fake_home), \
                 patch('macos._host_non_loopback_ips', return_value=['192.168.64.5']), \
                 patch.object(os, 'getuid', return_value=501), \
                 patch.object(os, 'getgid', return_value=20), \
                 patch.object(iso, '_start_capture', side_effect=fake_start_capture) as mock_start, \
                 patch.object(iso, '_stop_tcpdump', side_effect=fake_stop_tcpdump) as mock_stop, \
                 patch.object(iso, '_list_processes', return_value=[]), \
                 patch.object(iso, '_non_baseline_trial_pids', return_value=[]), \
                 patch('macos.subprocess.run', side_effect=fake_subproc_run), \
                 patch('macos.subprocess.Popen', side_effect=fake_popen), \
                 patch('macos.socket.create_connection', side_effect=fake_create_conn), \
                 patch('macos._privileged_bounded', side_effect=[probe_pf, (probe_mdns, '')]):
                result = iso.run(work, 'guards', 50123, 'a' * 40, extra_port=50124)
                self.assertEqual(result.returncode, 0)
                self.assertEqual(result.stdout, b'CHECK preflight\n')
                self.assertEqual(len(popen_cmds), 1)
                self.assertIn(macos.PREFLIGHT_SCRIPT, popen_cmds[0])
                self.assertFalse(any('check.mjs' in arg for arg in popen_cmds[0]))
                self.assertTrue(any('PACKDECK_HOST_SERVICE_SOCKS=' in arg for arg in popen_cmds[0]))
                self.assertIn(('127.0.0.1', 50125), connect_targets)
                self.assertIn(('192.168.64.5', 50125), connect_targets)
                self.assertEqual(defaults_store, {})
                self.assertEqual(list(fake_home.iterdir()), [])
                self.assertEqual(list(shared_dir.iterdir()), [])
                mock_start.assert_called_once()
                mock_stop.assert_not_called()
                iso.contained()
                mock_stop.assert_called_once()

    def test_context_exit_runs_session_shutdown_after_round_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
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
                return subprocess.CompletedProcess(args, 0, '', '')

            with patch('macos._privileged', side_effect=fake_priv), \
                 patch.object(macos.Isolation, '__enter__', return_value=iso), \
                 patch.object(iso, '_list_processes', side_effect=[[(9002, 550, 100.0)], [], []]), \
                 patch('macos.fcntl.flock') as mock_flock:
                with self.assertRaisesRegex(macos.Unsupported, 'preflight rejected'):
                    with iso:
                        raise macos.Unsupported('preflight rejected')

            self.assertIn(('launchctl', 'bootout', 'user/550'), priv_calls)
            self.assertIn(('kill', '-KILL', '9002'), priv_calls)
            self.assertIn(('kill', '-TERM', '77777'), priv_calls)
            self.assertIn(('pfctl', '-f', '/etc/pf.conf'), priv_calls)
            self.assertIn(('dscl', '.', '-delete', '/Users/pd_trial_test_550'), priv_calls)
            self.assertIn(('dscl', '.', '-delete', '/Groups/pd_trial_test_550'), priv_calls)
            mock_flock.assert_called_once()
            self.assertTrue(iso._lock_file is None)

    def test_every_shutdown_failure_order_keeps_isolation_active(self):
        for strict in (False, True):
            for pf_restore_ok, print_status, bootout_ok, ps_ok, kill_resists in product(
                (False, True), ('absent', 'error', 'active'), (False, True), (False, True), (False, True)
            ):
                with self.subTest(
                    strict=strict, pf_restore_ok=pf_restore_ok, print_status=print_status,
                    bootout_ok=bootout_ok, ps_ok=ps_ok, kill_resists=kill_resists,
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
                        if not ps_ok:
                            raise subprocess.CalledProcessError(1, ['ps'])
                        return [(9005, 550, 100.0)] if kill_resists else []

                    session_and_workers_ok = bootout_ok and print_status == 'absent' and ps_ok and not kill_resists
                    all_ok = session_and_workers_ok and pf_restore_ok
                    with patch('macos._privileged', side_effect=fake_priv), \
                         patch.object(iso, '_list_processes', side_effect=fake_ps), \
                         patch('macos.time.monotonic', side_effect=count(0.0, 5.0)), \
                         patch('macos.time.sleep'), \
                         patch('macos.fcntl.flock'):
                        try:
                            if strict:
                                if all_ok:
                                    iso._teardown_workers_and_capture(strict=True)
                                else:
                                    with self.assertRaises((macos.WorkerRemained, macos.TraceError, subprocess.CalledProcessError)):
                                        iso._teardown_workers_and_capture(strict=True)
                            else:
                                if all_ok:
                                    iso._cleanup()
                                else:
                                    with self.assertRaises((macos.WorkerRemained, macos.TraceError, subprocess.CalledProcessError)):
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
                        # Session & workers stopped cleanly, but PF restore failed -> dscl user/group must NOT delete.
                        self.assertIn(('pfctl', '-f', '/etc/pf.conf'), priv_calls)
                        self.assertFalse(any(c[0] == 'dscl' for c in priv_calls))

    def test_refuses_active_custom_pf_state_and_bounds_teardown_log_window(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            for sub in ('control', 'trial/home', 'trial/tmp'):
                (work / sub).mkdir(parents=True, exist_ok=True)
            iso = self._make_isolation(work)
            iso._pre_pf_rules = 'anchor "com.apple/*"\n'
            iso._pre_pf_nat = 'nat on en0 from 10.0.0.0/8 -> (en0)\n'
            iso._pre_pf_anchors = 'com.apple\n'
            with patch('macos._privileged', side_effect=AssertionError('Forbidden _privileged call')), \
                 patch('macos.subprocess.run', side_effect=AssertionError('Forbidden subprocess call')), \
                 patch('macos.subprocess.Popen', side_effect=AssertionError('Forbidden Popen call')), \
                 patch.object(iso, 'prepare_tree', side_effect=AssertionError('Forbidden prepare_tree call')):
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

            # Verify contained() captures log show --end AFTER _teardown_workers_and_capture() finishes.
            events = []
            td = Mock()
            td.poll.return_value = None
            iso._tcpdump = td
            iso._start_time = '2026-12-16 18:00:00'

            def fake_teardown(*, strict):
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

    def test_preflight_cleans_probes_on_early_and_inconclusive_failures(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            control = work / 'control'
            control.mkdir()
            (work / 'trial').mkdir()
            shared_dir = work / 'users-shared'
            fake_home = work / 'host-home'
            fake_home.mkdir()
            iso = self._make_isolation(work)

            # 1) Missing /Users/Shared fails cleanly before creating probes or invoking subprocesses.
            with patch.object(macos, 'USERS_SHARED_DIR', shared_dir), \
                 patch('macos.Path.home', return_value=fake_home), \
                 patch('macos._privileged', side_effect=AssertionError('Forbidden _privileged call')), \
                 patch('macos.subprocess.run', side_effect=AssertionError('Forbidden subprocess call')), \
                 patch('macos.subprocess.Popen', side_effect=AssertionError('Forbidden Popen call')):
                with self.assertRaisesRegex(macos.Unsupported, '/Users/Shared directory missing') as ctx:
                    iso._run_preflight(work, 50123, 50124, {}, control)
                self.assertEqual(ctx.exception.reason, 'missing-users-shared')
            self.assertEqual(list(fake_home.iterdir()), [])
            self.assertEqual(list(control.iterdir()), [])

            # 2) Controller pbcopy failure removes host, control, and /Users/Shared probe files.
            shared_dir.mkdir()
            with patch.object(macos, 'USERS_SHARED_DIR', shared_dir), \
                 patch('macos.Path.home', return_value=fake_home), \
                 patch('macos._privileged', side_effect=AssertionError('Forbidden _privileged call')), \
                 patch('macos.subprocess.Popen', side_effect=AssertionError('Forbidden Popen call')), \
                 patch('macos.subprocess.run', return_value=subprocess.CompletedProcess(['pbcopy'], 1, '', 'no pasteboard')):
                with self.assertRaisesRegex(macos.Unsupported, 'Controller pbcopy failed') as ctx:
                    iso._run_preflight(work, 50123, 50124, {}, control)
                self.assertEqual(ctx.exception.reason, 'pbcopy-failed')
            self.assertEqual(list(fake_home.iterdir()), [])
            self.assertEqual(list(shared_dir.iterdir()), [])
            self.assertEqual(list(control.iterdir()), [])

            # 3) Indeterminate preflight probe exit (rc=1) cleans probes, sockets, defaults, and clears pasteboard.
            r_fd, w_fd = os.pipe()
            os.close(w_fd)
            bad_proc = Mock()
            bad_proc.stdout = os.fdopen(r_fd, 'r')
            bad_proc.returncode = 1
            bad_proc.poll.return_value = 1
            bad_proc.communicate.return_value = ('', 'BLOCK_REASON:microphone-indeterminate\nstatus=0\n')
            run_calls = []
            defaults_store = {}

            def fake_run(args, **kw):
                run_calls.append((args, kw.get('input')))
                if args[:2] == ['/usr/bin/defaults', 'write']:
                    defaults_store[args[2]] = args[4]
                elif args[:2] == ['/usr/bin/defaults', 'read']:
                    return subprocess.CompletedProcess(args, 0, defaults_store.get(args[2], '') + '\n', '')
                elif args[:2] == ['/usr/bin/defaults', 'delete']:
                    defaults_store.pop(args[2], None)
                return subprocess.CompletedProcess(args, 0, '', '')

            try:
                with patch.object(macos, 'USERS_SHARED_DIR', shared_dir), \
                     patch('macos.Path.home', return_value=fake_home), \
                     patch('macos._privileged', side_effect=AssertionError('Forbidden _privileged call')), \
                     patch.object(iso, '_start_capture'), \
                     patch.object(iso, '_stop_tcpdump', return_value=(0, '')) as mock_stop, \
                     patch.object(iso, '_sample_processes'), \
                     patch('macos.subprocess.run', side_effect=fake_run), \
                     patch('macos.subprocess.Popen', return_value=bad_proc):
                    iso._tcpdump = Mock()
                    with self.assertRaisesRegex(macos.Unsupported, 'Isolation preflight failed') as ctx:
                        iso._run_preflight(work, 50123, 50124, {}, control)
                    self.assertEqual(ctx.exception.reason, 'microphone-indeterminate')
            finally:
                bad_proc.stdout.close()
            self.assertEqual(defaults_store, {})
            self.assertEqual(list(fake_home.iterdir()), [])
            self.assertEqual(list(shared_dir.iterdir()), [])
            self.assertEqual(list(control.iterdir()), [])
            mock_stop.assert_not_called()
            self.assertIsNotNone(iso._tcpdump)
            self.assertTrue(any(args[:2] == ['/usr/bin/defaults', 'delete'] for args, _ in run_calls))
            self.assertEqual(run_calls[-1], (['/usr/bin/pbcopy'], ''))


if __name__ == '__main__':
    unittest.main()
