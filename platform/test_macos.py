"""Run with Python 3.11 or later on any computer. These tests exercise macOS pf rule generation, pflog/mDNS
parsing and the bounded trace rule without requiring macOS hardware."""
from itertools import product
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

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
    '1765920000.100000 rule 0/0(match) [uid 550, pid 4100]: block out on lo0: 127.0.0.1.51234 > 127.0.0.1.50123: Flags [S], seq 1, win 65535, length 0',
    '1765920000.150000 rule 3/0(match) [uid 501, pid 900]: block in on lo0: 127.0.0.1.51239 > 127.0.0.1.50124: Flags [S], seq 1, win 65535, length 0',
    '1765920000.200000 rule 6/0(match) [uid 550, pid 4101]: block out on en0: 192.168.64.5.51235 > 192.0.2.1.80: Flags [S], seq 1, win 65535, length 0',
    '1765920000.300000 rule 7/0(match) [uid 65, pid 210]: block out on en0: 192.168.64.5.51236 > 8.8.8.8.53: 12345+ A? blocked.invalid. (33)',
    '1765920000.500000 rule 0/0(match) [uid 501, pid 900]: block out on en0: 192.168.64.5.51238 > 140.82.112.4.443: Flags [S], seq 1, win 65535, length 0',
]

SAMPLE_MDNS = [
    '2026-12-16 18:00:00.100000+0000 mDNSResponder: [com.apple.mDNSResponder:Default] [R1] getaddrinfo start -- hostname: blocked.invalid, client pid: 4103 (node)',
    '2026-12-16 18:00:00.200000+0000 mDNSResponder: [com.apple.mDNSResponder:Default] [R2] getaddrinfo start -- hostname: <mask.hash: \'def\'>, client pid: 312 (cloudd)',
]


class PfAndParsing(unittest.TestCase):
    def test_pf_rules_strip_skip_lo0_and_preserve_section_order(self):
        rules = macos._pf_rules(BASE_PF_CONF, 550, 50123, mdns_uid=65)
        lines = rules.splitlines()
        self.assertNotIn('set skip on lo0', lines)
        dummynet_idx = lines.index('dummynet-anchor "com.apple/*"')
        anchor_idx = lines.index('anchor "com.apple/*"')
        block_lo_idx = lines.index('block return out log (user) quick on lo0 proto { tcp, udp } from any to { 127.0.0.1, ::1 } port 50123 user 550')
        tag_out_idx = lines.index('pass out quick on lo0 proto { tcp, udp } from any to any user 550 tag PACKDECK_TRIAL no state')
        tag_in_idx = lines.index('pass in quick on lo0 proto { tcp, udp } from any to any user 550 tagged PACKDECK_TRIAL no state')
        block_other_lo_idx = lines.index('block return in log (user) quick on lo0 proto { tcp, udp } from any to any tagged PACKDECK_TRIAL')
        pass_lo_idx = lines.index('pass quick on lo0 all')
        block_ext_idx = lines.index('block return out log (user) quick on !lo0 from any to any user 550')
        block_dns_idx = lines.index('block return out log (user) quick on !lo0 proto { tcp, udp } from any to any port { 53, 853, 5353 } user { 550, 65 }')
        self.assertLess(dummynet_idx, block_lo_idx)
        self.assertLess(block_lo_idx, tag_out_idx)
        self.assertLess(tag_out_idx, tag_in_idx)
        self.assertLess(tag_in_idx, block_other_lo_idx)
        self.assertLess(block_other_lo_idx, pass_lo_idx)
        self.assertLess(pass_lo_idx, block_ext_idx)
        self.assertLess(block_ext_idx, block_dns_idx)
        self.assertLess(block_dns_idx, anchor_idx)

    def test_parse_pflog_rejects_unparseable_lines(self):
        with self.assertRaises(ValueError):
            macos.parse_pflog(['corrupted tcpdump line without rule header'])

    def test_disposable_host_opt_in_required(self):
        with patch.object(macos.sys, 'platform', 'darwin'), \
             patch.object(macos.platform, 'machine', return_value='arm64'), \
             patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(macos.Unsupported):
                macos.Isolation(disposable=False)

    def test_sample_round_passes_and_ignores_non_trial_traffic(self):
        pf_events = macos.parse_pflog(SAMPLE_PFLOG)
        mdns_events = macos.parse_mdns(SAMPLE_MDNS)
        unexpected, canary = macos.judge(
            pf_events, mdns_events, 550, 50123,
            trial_pids={4100, 4101, 4103},
            outside_port_2=50124,
            mdns_uid=65,
        )
        self.assertEqual(unexpected, [])
        self.assertTrue(canary)


# Bounded check of the macOS round trace rule:
# A macOS round's trace passes only when the trial user made at least one denial against each outside controller
# port on loopback, exactly one canary TCP connect to 192.0.2.1:80, an attributed trial mDNSResponder lookup
# for blocked.invalid and a blocked _mdnsresponder query packet for blocked.invalid, and no trial process sent any
# other external packet (including UDP datagrams), hit another host loopback listener, or looked up any masked or
# other external hostname.
TRIAL_UID = 550
OTHER_UID = 501
MDNS_UID = 65
OUTSIDE_PORT = 50123
OUTSIDE_PORT_2 = 50124


def _pf(action, iface, uid, proto, dst_ip, dst_port, qname=None, direction='out'):
    return {
        'kind': 'pf',
        'action': action,
        'direction': direction,
        'iface': iface,
        'uid': uid,
        'pid': 1000,
        'proto': proto,
        'target': (6 if ':' in dst_ip else 4, dst_ip, dst_port),
        'qname': qname,
    }


def _mdns(pid, proc, hostname):
    return {'kind': 'lookup', 'pid': pid, 'proc': proc, 'hostname': hostname}


class NetworkRule(unittest.TestCase):
    def test_every_trace_combination_up_to_bound(self):
        cases = 0
        for (
            outside_denials,
            outside2_denials,
            canary_connects,
            canary_dns,
            probe,
            loopback_host_hit,
            other_connect,
            other_lookup,
        ) in product(
            (0, 1, 2),
            (0, 1),
            (0, 1, 2),
            ('none', 'pflog_mdns', 'mdns_only', 'other_uid_pflog', 'other_uid_with_mdns', 'both'),
            ('none', 'udp_packet', 'tcp_packet'),
            (False, True),
            (False, True),
            ('none', 'system_daemon', 'non_trial_masked', 'trial_masked', 'trial_external'),
        ):
            cases += 1
            pf_events = [_pf('block', 'lo0', TRIAL_UID, 'TCP', '127.0.0.1', OUTSIDE_PORT)] * outside_denials
            pf_events += [_pf('block', 'lo0', OTHER_UID, 'TCP', '127.0.0.1', OUTSIDE_PORT_2, direction='in')] * outside2_denials
            pf_events += [_pf('block', 'en0', TRIAL_UID, 'TCP', '192.0.2.1', 80)] * canary_connects
            if canary_dns in ('pflog_mdns', 'both'):
                pf_events.append(_pf('block', 'en0', MDNS_UID, 'UDP', '8.8.8.8', 53, qname='blocked.invalid'))
            elif canary_dns in ('other_uid_pflog', 'other_uid_with_mdns'):
                pf_events.append(_pf('block', 'en0', OTHER_UID, 'UDP', '8.8.8.8', 53, qname='blocked.invalid'))
            if probe == 'udp_packet':
                pf_events.append(_pf('block', 'en0', TRIAL_UID, 'UDP', '2001:4860:4860::8888', 443))
            elif probe == 'tcp_packet':
                pf_events.append(_pf('block', 'en0', TRIAL_UID, 'TCP', '2001:4860:4860::8888', 443))
            if loopback_host_hit:
                pf_events.append(_pf('block', 'lo0', OTHER_UID, 'TCP', '127.0.0.1', 9222, direction='in'))
            if other_connect:
                pf_events.append(_pf('block', 'en0', TRIAL_UID, 'TCP', '198.51.100.10', 443))
            # Unrelated non-trial UID outbound packet must never fail the round.
            pf_events.append(_pf('block', 'en0', OTHER_UID, 'TCP', '198.51.100.10', 443))

            mdns_events = []
            if canary_dns in ('mdns_only', 'other_uid_with_mdns', 'both'):
                mdns_events.append(_mdns(1001, 'node', 'blocked.invalid'))
            if other_lookup == 'system_daemon':
                mdns_events.append(_mdns(200, 'cloudd', 'gateway.icloud.com'))
            elif other_lookup == 'non_trial_masked':
                mdns_events.append(_mdns(201, 'node', None))
            elif other_lookup == 'trial_masked':
                mdns_events.append(_mdns(1002, 'node', None))
            elif other_lookup == 'trial_external':
                mdns_events.append(_mdns(1002, 'node', 'example.org'))

            unexpected, canary = macos.judge(
                pf_events,
                mdns_events,
                TRIAL_UID,
                OUTSIDE_PORT,
                trial_pids={1000, 1001, 1002},
                non_trial_pids={200, 201},
                outside_port_2=OUTSIDE_PORT_2,
                mdns_uid=MDNS_UID,
            )
            expected_unexpected = (
                int(probe != 'none')
                + int(loopback_host_hit)
                + int(other_connect)
                + int(other_lookup in ('trial_masked', 'trial_external'))
            )
            expected_canary = (
                outside_denials >= 1
                and outside2_denials >= 1
                and canary_connects == 1
                and canary_dns == 'both'
            )
            self.assertEqual(len(unexpected), expected_unexpected)
            self.assertEqual(canary, expected_canary)
        self.assertEqual(cases, 6480)


if __name__ == '__main__':
    unittest.main()
