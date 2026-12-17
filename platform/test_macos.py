"""Run with Python 3.11 or later on any computer. These tests exercise macOS pf/Seatbelt rules, pflog/mDNS
parsing, bounded process-lifetime trace judgement, capture/teardown error paths and disposable host checks without
requiring macOS hardware."""
from datetime import datetime, timezone
from itertools import product
import os
from pathlib import Path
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
            'block return in log (user) quick on lo0 proto { tcp, udp } from any to any user 550',
            'block return out log (user) quick on lo0 from any to any user 550',
            'pass quick on lo0 all',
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
        self.assertIn('(require-not (subpath "/private/tmp/packdeck-test"))', profile)

    def test_parse_pflog_rejects_unparseable_lines_and_missing_targets(self):
        with self.assertRaises(ValueError):
            macos.parse_pflog(['corrupted tcpdump line without rule header'])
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

    def test_disposable_host_opt_in_rejects_personal_and_self_hosted_macs(self):
        with patch.object(macos.sys, 'platform', 'darwin'), \
             patch.object(macos.platform, 'machine', return_value='arm64'):
            with patch.dict(os.environ, {}, clear=True):
                with self.assertRaises(macos.Unsupported):
                    macos.Isolation(disposable=False)
            with patch.dict(os.environ, {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'self-hosted'}, clear=True):
                with self.assertRaises(macos.Unsupported):
                    macos.Isolation(disposable=False)
            with patch.dict(os.environ, {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'github-hosted'}, clear=True):
                iso = macos.Isolation(disposable=False)
                self.assertIsNotNone(iso)

    def test_gui_modes_fail_closed_before_pf_when_no_private_aqua(self):
        with patch.object(macos.sys, 'platform', 'darwin'), \
             patch.object(macos.platform, 'machine', return_value='arm64'), \
             patch.dict(os.environ, {'GITHUB_ACTIONS': 'true', 'RUNNER_ENVIRONMENT': 'github-hosted'}, clear=True):
            iso = macos.Isolation()
            iso.uid = 550
            with patch('macos._privileged', return_value=subprocess.CompletedProcess([], 113, '', 'no gui')) as priv:
                for mode in ('smoke', 'full', 'broad', 'unpacked', 'installed'):
                    with self.assertRaises(macos.Unsupported):
                        iso.run(Path('/private/tmp/w'), mode, 50123, 'a' * 40, extra_port=50124)
                self.assertTrue(all(call.args[0][:2] == ['launchctl', 'print'] for call in priv.call_args_list))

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
                'unattributed_pf_in',
                'host_hit_other_trial_port',
                'non_trial_known',
                'unknown_named_client',
                'overlapping_pid',
                'trial_masked',
                'trial_external',
                'ambiguous_mdns',
            ),
        ):
            cases += 1
            pf_events = [_pf('block', 'lo0', TRIAL_UID, 'TCP', '127.0.0.1', OUTSIDE_PORT)] * outside_denials
            if outside2_mode == 'controller':
                pf_events.append(_pf('block', 'lo0', OTHER_UID, 'TCP', '127.0.0.1', OUTSIDE_PORT_2, direction='in'))
            elif outside2_mode == 'wrong_uid_in':
                pf_events.append(_pf('block', 'lo0', None, 'TCP', '127.0.0.1', OUTSIDE_PORT_2, direction='in'))
            pf_events += [_pf('block', 'lo0', TRIAL_UID, 'TCP', '127.0.0.1', TRIAL_PROBE_PORT, direction='in')] * trial_listener_denials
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

            unexpected, canary = macos.judge(
                pf_events,
                mdns_events,
                TRIAL_UID,
                OUTSIDE_PORT,
                trial_windows=trial_windows,
                non_trial_windows=non_trial_windows,
                outside_port_2=OUTSIDE_PORT_2,
                trial_probe_ports={TRIAL_PROBE_PORT},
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
        self.assertEqual(cases, 3888)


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

    def test_verify_candidate_rejects_modified_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            iso = self._make_isolation(work)
            cand = work / 'candidate'
            cand.mkdir()
            (cand / 'Packdeck.dmg').write_bytes(b'original')
            with self.assertRaises(macos.Unsupported):
                iso._verify_candidate(work, {Path('candidate/Packdeck.dmg'): '0' * 64})

    def test_judge_capture_rejects_dropped_or_incomplete_packets_without_privileged_kill(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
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
            work = Path(tmp)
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
            work = Path(tmp)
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
            ]

            def fake_priv(args, **kw):
                events.append(tuple(args))
                if args == ['pfctl', '-sr']:
                    return subprocess.CompletedProcess(args, 0, 'anchor "com.apple/*"\n', '')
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
            iso2 = self._make_isolation(work)
            iso2._session_started = True
            iso2._pf_rules_loaded = True
            iso2._tcpdump = Mock()
            events2 = []
            with patch('macos._privileged', side_effect=lambda args, **kw: (events2.append(tuple(args)), subprocess.CompletedProcess(args, 0, '', ''))[1]), \
                 patch.object(iso2, '_list_processes', side_effect=subprocess.CalledProcessError(1, ['ps'])):
                with self.assertRaises(subprocess.CalledProcessError):
                    iso2._cleanup()
            self.assertFalse(any(call[0] == 'pfctl' for call in events2))
            self.assertFalse(any(call[:2] == ('kill', '-TERM') for call in events2))


if __name__ == '__main__':
    unittest.main()
