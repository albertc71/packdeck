"""Run in a disposable, offline Linux environment, never directly on a personal computer: docs/platform-checks.md, Tests
of the launcher and adapters, has the command. These tests read recorded and constructed Windows guest data and start
no VM, but they run Git and other programs as the current user."""
from contextlib import redirect_stdout
from io import BytesIO, StringIO
from itertools import combinations_with_replacement
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import hashlib
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import candidate
import check
import output
import windows
from windows import Busy, Unsupported, UnexpectedAttempt

# One guards round in a Windows 11 guest, as the controller exported it: the task's node process, the check and the
# guard test's children, their canary connect and lookup, a loopback connect, and a Windows service's offline lookup.
RECORDED = [
    '{"time":134419202087544270,"provider":"22fb2cd6-0e7b-422b-a0c7-2fad1fd0e716","pid":1772,"data":{"Flags":"0","ProcessID":"7904","PackageFullName":null,"ProcessTokenIsElevated":"0","ProcessSequenceNumber":"176","SecurityMitigations":"0","ParentProcessSequenceNumber":"32","ProcessTokenElevationType":"1","PackageRelativeAppId":null,"CreateTime":"2026-12-16T18:43:28.7544004Z","TimeDateStamp":"1796784801","SessionID":"1","MandatoryLabel":"S-1-16-8192","ImageChecksum":"91083755","ImageName":"\\\\Device\\\\HarddiskVolume3\\\\Program Files\\\\nodejs\\\\node.exe","ParentProcessID":"1772"},"id":1}',
    '{"time":134419202087569816,"provider":"de7b24ea-73c8-4a09-985d-5bdadcfa9017","pid":1772,"data":{"TaskName":"\\\\PackdeckTrial","Path":"C:\\\\Program Files\\\\nodejs\\\\node.exe","ProcessID":"7904","Priority":"32"},"id":129}',
    '{"time":134419202109008833,"provider":"22fb2cd6-0e7b-422b-a0c7-2fad1fd0e716","pid":7904,"data":{"Flags":"0","ProcessID":"5992","PackageFullName":null,"ProcessTokenIsElevated":"0","ProcessSequenceNumber":"181","SecurityMitigations":"0","ParentProcessSequenceNumber":"176","ProcessTokenElevationType":"1","PackageRelativeAppId":null,"CreateTime":"2026-12-16T18:43:30.9008220Z","TimeDateStamp":"1796784801","SessionID":"1","MandatoryLabel":"S-1-16-8192","ImageChecksum":"91083755","ImageName":"\\\\Device\\\\HarddiskVolume3\\\\Program Files\\\\nodejs\\\\node.exe","ParentProcessID":"7904"},"id":1}',
    '{"time":134419202112087329,"provider":"e53c6823-7bb8-44bb-90dc-3f86090d48a6","pid":5992,"data":{"Process":"0xffffc48f412c0080","Buffer":"0xffffc48f3fcc3200","EnterExit":"0","BufferLength":"0","Address":"0200C5657F0000010000000000000000","Location":"5031","AddressLen":"16","Status":"0","Endpoint":"0xffffc48f412c6650"},"id":1021}',
    '{"time":134419202114944489,"provider":"22fb2cd6-0e7b-422b-a0c7-2fad1fd0e716","pid":5992,"data":{"Flags":"0","ProcessID":"8304","PackageFullName":null,"ProcessTokenIsElevated":"0","ProcessSequenceNumber":"184","SecurityMitigations":"0","ParentProcessSequenceNumber":"181","ProcessTokenElevationType":"1","PackageRelativeAppId":null,"CreateTime":"2026-12-16T18:43:31.4944013Z","TimeDateStamp":"1796784801","SessionID":"1","MandatoryLabel":"S-1-16-8192","ImageChecksum":"91083755","ImageName":"\\\\Device\\\\HarddiskVolume3\\\\Program Files\\\\nodejs\\\\node.exe","ParentProcessID":"5992"},"id":1}',
    '{"time":134419202116721245,"provider":"22fb2cd6-0e7b-422b-a0c7-2fad1fd0e716","pid":8304,"data":{"Flags":"0","ProcessID":"8376","PackageFullName":null,"ProcessTokenIsElevated":"0","ProcessSequenceNumber":"186","SecurityMitigations":"0","ParentProcessSequenceNumber":"184","ProcessTokenElevationType":"1","PackageRelativeAppId":null,"CreateTime":"2026-12-16T18:43:31.6720688Z","TimeDateStamp":"1796784801","SessionID":"1","MandatoryLabel":"S-1-16-8192","ImageChecksum":"91083755","ImageName":"\\\\Device\\\\HarddiskVolume3\\\\Program Files\\\\nodejs\\\\node.exe","ParentProcessID":"8304"},"id":1}',
    '{"time":134419202120055823,"provider":"22fb2cd6-0e7b-422b-a0c7-2fad1fd0e716","pid":8376,"data":{"Flags":"0","ProcessID":"8544","PackageFullName":null,"ProcessTokenIsElevated":"0","ProcessSequenceNumber":"189","SecurityMitigations":"0","ParentProcessSequenceNumber":"186","ProcessTokenElevationType":"1","PackageRelativeAppId":null,"CreateTime":"2026-12-16T18:43:32.0055373Z","TimeDateStamp":"1796784801","SessionID":"1","MandatoryLabel":"S-1-16-8192","ImageChecksum":"91083755","ImageName":"\\\\Device\\\\HarddiskVolume3\\\\Program Files\\\\nodejs\\\\node.exe","ParentProcessID":"8376"},"id":1}',
    '{"time":134419202120237354,"provider":"e53c6823-7bb8-44bb-90dc-3f86090d48a6","pid":8544,"data":{"ProcessId":"0x2160","SocketType":"1","Process":"0xffffc48f416c0080","AddressFamily":"2","EnterExit":"0","Location":"1006","Status":"0","Endpoint":"0xffffc48f412c6650","Protocol":"6"},"id":1000}',
    '{"time":134419202120237650,"provider":"e53c6823-7bb8-44bb-90dc-3f86090d48a6","pid":8544,"data":{"ProcessId":"0x2160","SocketType":"0","Process":"0xffffc48f416c0080","AddressFamily":"0","EnterExit":"1","Location":"1013","Status":"0","Endpoint":"0xffffc48f412c6650","Protocol":"0"},"id":1000}',
    '{"time":134419202120245940,"provider":"e53c6823-7bb8-44bb-90dc-3f86090d48a6","pid":8544,"data":{"ProcessId":"0x2160","SocketType":"1","Process":"0xffffc48f416c0080","AddressFamily":"23","EnterExit":"0","Location":"1006","Status":"0","Endpoint":"0xffffc48f419dce00","Protocol":"6"},"id":1000}',
    '{"time":134419202120246245,"provider":"e53c6823-7bb8-44bb-90dc-3f86090d48a6","pid":8544,"data":{"ProcessId":"0x2160","SocketType":"0","Process":"0xffffc48f416c0080","AddressFamily":"0","EnterExit":"1","Location":"1013","Status":"0","Endpoint":"0xffffc48f419dce00","Protocol":"0"},"id":1000}',
    '{"time":134419202120865651,"provider":"e53c6823-7bb8-44bb-90dc-3f86090d48a6","pid":8544,"data":{"ProcessId":"0x2160","SocketType":"1","Process":"0xffffc48f416c0080","AddressFamily":"2","EnterExit":"0","Location":"1006","Status":"0","Endpoint":"0xffffc48f419dce00","Protocol":"6"},"id":1000}',
    '{"time":134419202120866247,"provider":"e53c6823-7bb8-44bb-90dc-3f86090d48a6","pid":8544,"data":{"ProcessId":"0x2160","SocketType":"0","Process":"0xffffc48f416c0080","AddressFamily":"0","EnterExit":"1","Location":"1013","Status":"0","Endpoint":"0xffffc48f419dce00","Protocol":"0"},"id":1000}',
    '{"time":134419202120867038,"provider":"e53c6823-7bb8-44bb-90dc-3f86090d48a6","pid":8544,"data":{"Process":"0xffffc48f416c0080","Buffer":"0xffffc48f3fcc3200","EnterExit":"0","BufferLength":"0","Address":"02000050C00002010000000000000000","Location":"5031","AddressLen":"16","Status":"0","Endpoint":"0xffffc48f419dce00"},"id":1021}',
    '{"time":134419202120910094,"provider":"22fb2cd6-0e7b-422b-a0c7-2fad1fd0e716","pid":8544,"data":{"HandleCount":"76","CPUCycleCount":"144058788","ProcessSequenceNumber":"189","ReadTransferKiloBytes":"0","WriteTransferKiloBytes":"0","ImageName":"node.exe","TokenElevationType":"4","CommitPeak":"19652608","CreateTime":"2026-12-16T18:43:32.0055373Z","CommitCharge":"8318976","ProcessID":"8544","ExitTime":"2026-12-16T18:43:32.0908543Z","ReadOperationCount":"0","ExitCode":"0","WriteOperationCount":"0","HardFaultCount":"5"},"id":2}',
    '{"time":134419202120958121,"provider":"22fb2cd6-0e7b-422b-a0c7-2fad1fd0e716","pid":8376,"data":{"Flags":"0","ProcessID":"8604","PackageFullName":null,"ProcessTokenIsElevated":"0","ProcessSequenceNumber":"190","SecurityMitigations":"0","ParentProcessSequenceNumber":"186","ProcessTokenElevationType":"1","PackageRelativeAppId":null,"CreateTime":"2026-12-16T18:43:32.0957702Z","TimeDateStamp":"1796784801","SessionID":"1","MandatoryLabel":"S-1-16-8192","ImageChecksum":"91083755","ImageName":"\\\\Device\\\\HarddiskVolume3\\\\Program Files\\\\nodejs\\\\node.exe","ParentProcessID":"8376"},"id":1}',
    '{"time":134419202121468701,"provider":"1c95126e-7eea-49a9-a3fe-a378b03ddb4d","pid":8604,"data":{"ServerList":null,"NetworkQueryIndex":"0","QueryOptions":"720575941453045760","QueryName":"blocked.invalid","IsNetworkQuery":"0","IsAsyncQuery":"0","QueryType":"1","InterfaceIndex":"0"},"id":3006}',
    '{"time":134419202121473587,"provider":"1c95126e-7eea-49a9-a3fe-a378b03ddb4d","pid":8604,"data":{"ServerList":null,"NetworkQueryIndex":"0","QueryOptions":"720575941453176832","QueryName":"blocked.invalid","IsNetworkQuery":"0","IsAsyncQuery":"0","QueryType":"28","InterfaceIndex":"0"},"id":3006}',
    '{"time":134419202121514766,"provider":"22fb2cd6-0e7b-422b-a0c7-2fad1fd0e716","pid":8604,"data":{"HandleCount":"102","CPUCycleCount":"146263222","ProcessSequenceNumber":"190","ReadTransferKiloBytes":"0","WriteTransferKiloBytes":"0","ImageName":"node.exe","TokenElevationType":"4","CommitPeak":"53411840","CreateTime":"2026-12-16T18:43:32.0957702Z","CommitCharge":"42237952","ProcessID":"8604","ExitTime":"2026-12-16T18:43:32.1512876Z","ReadOperationCount":"0","ExitCode":"0","WriteOperationCount":"0","HardFaultCount":"0"},"id":2}',
    '{"time":134419202121750702,"provider":"22fb2cd6-0e7b-422b-a0c7-2fad1fd0e716","pid":8376,"data":{"HandleCount":"103","CPUCycleCount":"488505838","ProcessSequenceNumber":"186","ReadTransferKiloBytes":"23","WriteTransferKiloBytes":"15","ImageName":"node.exe","TokenElevationType":"4","CommitPeak":"28917760","CreateTime":"2026-12-16T18:43:31.6720688Z","CommitCharge":"9551872","ProcessID":"8376","ExitTime":"2026-12-16T18:43:32.1748849Z","ReadOperationCount":"64","ExitCode":"0","WriteOperationCount":"90","HardFaultCount":"36"},"id":2}',
    '{"time":134419202121843391,"provider":"22fb2cd6-0e7b-422b-a0c7-2fad1fd0e716","pid":8304,"data":{"HandleCount":"84","CPUCycleCount":"248628436","ProcessSequenceNumber":"184","ReadTransferKiloBytes":"15","WriteTransferKiloBytes":"3","ImageName":"node.exe","TokenElevationType":"4","CommitPeak":"22974464","CreateTime":"2026-12-16T18:43:31.4944013Z","CommitCharge":"8712192","ProcessID":"8304","ExitTime":"2026-12-16T18:43:32.1841953Z","ReadOperationCount":"74","ExitCode":"0","WriteOperationCount":"61","HardFaultCount":"64"},"id":2}',
    '{"time":134419202122637388,"provider":"22fb2cd6-0e7b-422b-a0c7-2fad1fd0e716","pid":5992,"data":{"HandleCount":"95","CPUCycleCount":"997830487","ProcessSequenceNumber":"181","ReadTransferKiloBytes":"234","WriteTransferKiloBytes":"0","ImageName":"node.exe","TokenElevationType":"4","CommitPeak":"51838976","CreateTime":"2026-12-16T18:43:30.9008220Z","CommitCharge":"9052160","ProcessID":"5992","ExitTime":"2026-12-16T18:43:32.2635660Z","ReadOperationCount":"492","ExitCode":"0","WriteOperationCount":"10","HardFaultCount":"426"},"id":2}',
    '{"time":134419202122741228,"provider":"22fb2cd6-0e7b-422b-a0c7-2fad1fd0e716","pid":7904,"data":{"HandleCount":"87","CPUCycleCount":"523984195","ProcessSequenceNumber":"176","ReadTransferKiloBytes":"1","WriteTransferKiloBytes":"0","ImageName":"node.exe","TokenElevationType":"4","CommitPeak":"20905984","CreateTime":"2026-12-16T18:43:28.7544004Z","CommitCharge":"8450048","ProcessID":"7904","ExitTime":"2026-12-16T18:43:32.2739258Z","ReadOperationCount":"1","ExitCode":"0","WriteOperationCount":"0","HardFaultCount":"978"},"id":2}',
    '{"time":134419202123524942,"provider":"1c95126e-7eea-49a9-a3fe-a378b03ddb4d","pid":2936,"data":{"ServerList":null,"NetworkQueryIndex":"0","QueryOptions":"720575941453047936","QueryName":"wpad","IsNetworkQuery":"0","IsAsyncQuery":"0","QueryType":"28","InterfaceIndex":"0"},"id":3006}',
]
# From a cli round in the same guest: a UDP IPv6 socket and its connect, which sends nothing.
UDP_SOCKET = '{"time":134419206477292167,"provider":"e53c6823-7bb8-44bb-90dc-3f86090d48a6","pid":6780,"data":{"ProcessId":"0x1a7c","SocketType":"2","Process":"0xffffd085908560c0","AddressFamily":"23","EnterExit":"0","Location":"1006","Status":"0","Endpoint":"0xffffd08590b49dd0","Protocol":"17"},"id":1000}'
UDP_CONNECT = '{"time":134419206477294074,"provider":"e53c6823-7bb8-44bb-90dc-3f86090d48a6","pid":6780,"data":{"Process":"0xffffd085908560c0","Buffer":"0x0","EnterExit":"0","BufferLength":"0","Address":"170001BB000000002603102002010010000000000000010F00000000","Location":"5502","AddressLen":"28","Status":"0","Endpoint":"0xffffd08590b49dd0"},"id":1018}'
OWN_NAMES = ['localhost', '..localmachine', 'WIN11-TEST']


def record(line, **data):
    parsed = json.loads(line)
    parsed['data'].update(data)
    return parsed


class RecordedTrace(unittest.TestCase):
    def test_export_reads_as_process_socket_and_lookup_events(self):
        trace = windows.events(RECORDED)
        root = trace[0]
        self.assertEqual((root['kind'], root['pid'], root['seq'], root['ppid'], root['pseq'], root['image']),
                         ('start', 7904, 176, 1772, 32, '\\Device\\HarddiskVolume3\\Program Files\\nodejs\\node.exe'))
        self.assertEqual((trace[1]['kind'], trace[1]['task'], trace[1]['process']), ('task', '\\PackdeckTrial', 7904))
        connects = [(event['pid'], event['target']) for event in trace if event['kind'] == 'connect']
        self.assertEqual(connects, [(5992, (2, '127.0.0.1', 50533)), (8544, (2, '192.0.2.1', 80))])
        # Only a call's entry counts; its exit repeats the endpoint with nothing in it.
        sockets = [(event['pid'], event['endpoint'], event['udp']) for event in trace if event['kind'] == 'socket']
        self.assertEqual(sockets, [(8544, '0xffffc48f412c6650', False), (8544, '0xffffc48f419dce00', False),
                                   (8544, '0xffffc48f419dce00', False)])
        lookups = [(event['pid'], event['name']) for event in trace if event['kind'] == 'lookup']
        self.assertEqual(lookups, [(8604, 'blocked.invalid'), (8604, 'blocked.invalid'), (2936, 'wpad')])
        stops = [(event['pid'], event['seq']) for event in trace if event['kind'] == 'stop']
        self.assertEqual(stops, [(8544, 189), (8604, 190), (8376, 186), (8304, 184), (5992, 181), (7904, 176)])

    def test_recorded_round_holds_only_the_canary(self):
        # The Windows service's wpad lookup is not the trial's: Windows looks names up even with no network.
        self.assertEqual(windows.judge(windows.events(RECORDED), 'PackdeckTrial', OWN_NAMES), ([], True, set()))

    def test_udp_connect_reads_as_its_ipv6_address(self):
        trace = windows.events([UDP_SOCKET, UDP_CONNECT])
        self.assertEqual([(event['kind'], event.get('udp'), event.get('target')) for event in trace],
                         [('socket', True, None), ('connect', None, (23, '2603:1020:201:10::10f', 443))])

    def test_task_must_start_exactly_once(self):
        task = RECORDED[1]
        twice = RECORDED[:2] + [json.dumps(record(task))] + RECORDED[2:]
        other = [RECORDED[0], json.dumps(record(task, TaskName='\\OtherTask'))] + RECORDED[2:]
        for trace in (twice, other, RECORDED[:1] + RECORDED[2:]):
            with self.assertRaises(UnexpectedAttempt):
                windows.judge(windows.events(trace), 'PackdeckTrial', OWN_NAMES)


# The bounded check of the round's network rule: a round's trace passes only when the trial's processes made exactly
# one canary connect and canary lookups from one process, no trial process made any other connect, send or lookup
# outside the guest except a UDP connect to Chromium's IPv6 probe address, and every trial process ended - in any
# order of process starts and ends, with process numbers reused. The source is docs/platform-checks.md: guards'
# canary, no request outside the boundary, Chromium's UDP probe as the one exception, and no leaked worker.
START, TASK, TCP_SOCKET, CONNECT, STOP, LOOKUP = (RECORDED[index] for index in (0, 1, 7, 13, 14, 16))
CLOCK = json.loads(START)['time']
NODE = '\\Device\\HarddiskVolume3\\Program Files\\nodejs\\node.exe'
SERVICE = '\\Device\\HarddiskVolume3\\Windows\\System32\\svchost.exe'
BROKERED = '\\Device\\HarddiskVolume3\\Trial\\repo\\desktop\\node_modules\\electron\\dist\\electron.exe'


class Actor:
    def __init__(self, name, pid, seq, parent, image, trial):
        self.name, self.pid, self.seq, self.parent, self.image, self.trial = name, pid, seq, parent, image, trial


SCHEDULER = (1772, 32)
EARLIER = Actor('earlier process with the root number', 7904, 150, SCHEDULER, SERVICE, False)
ROOT = Actor('root', 7904, 176, SCHEDULER, NODE, True)
CHILD = Actor('child', 5992, 181, (7904, 176), NODE, True)
GRANDCHILD = Actor('grandchild', 8304, 184, (5992, 181), NODE, True)
REUSER = Actor('service reusing the child number', 5992, 200, SCHEDULER, SERVICE, False)
BROKER = Actor('trial program a service started', 8544, 201, SCHEDULER, BROKERED, True)
SERVICE_RUNNING = Actor('service running before the trace', 2936, 3, None, SERVICE, False)
ACTORS = [EARLIER, ROOT, CHILD, GRANDCHILD, REUSER, BROKER]


def sockaddr(family, port, host_hex):
    return f'{family:02X}00{port:04X}' + host_hex


IPV4_PAD = '0' * 16
# What the rule says of each attempt when a trial process makes it.
ACTIONS = {
    'canary connect': ('canary connect', [('socket', '1', '2'), ('connect', sockaddr(2, 80, 'C0000201' + IPV4_PAD))]),
    'canary lookup': ('canary lookup', [('lookup', 'blocked.invalid')]),
    'probe connect over UDP': ('allowed', [('socket', '2', '23'), ('udp connect', sockaddr(23, 443, '00000000' + '20014860486000000000000000008888' + '00000000'))]),
    'probe connect over TCP': ('unexpected', [('socket', '1', '23'), ('connect', sockaddr(23, 443, '00000000' + '20014860486000000000000000008888' + '00000000'))]),
    'loopback connect': ('allowed', [('socket', '1', '2'), ('connect', sockaddr(2, 50533, '7F000001' + IPV4_PAD))]),
    'mapped loopback send': ('allowed', [('socket', '2', '23'), ('send', sockaddr(23, 53, '00000000' + '00000000000000000000FFFF7F000001' + '00000000'))]),
    'local socket connect': ('allowed', [('socket', '1', '1'), ('connect', '0100' + 'C:\\Trial\\tmp\\s'.encode().hex().upper())]),
    'own name lookup': ('allowed', [('lookup', 'WIN11-TEST')]),
    'other connect': ('unexpected', [('socket', '1', '2'), ('connect', sockaddr(2, 443, 'C6336407' + IPV4_PAD))]),
    'other send': ('unexpected', [('socket', '2', '2'), ('send', sockaddr(2, 53, 'C6336407' + IPV4_PAD))]),
    'other lookup': ('unexpected', [('lookup', 'oneclient.sfx.ms')]),
}


class Trace:
    """Export lines for a sequence of steps, each a start, stop, task launch or attempt by an actor."""

    def __init__(self):
        self.lines = []
        self.attempts = []

    def add(self, template, pid, number=None, **data):
        parsed = json.loads(template)
        parsed['time'] = CLOCK + len(self.lines) * 1000
        parsed['pid'] = pid
        parsed['id'] = number or parsed['id']
        parsed['data'].update(data)
        self.lines.append(json.dumps(parsed))
        return parsed['time']

    def start(self, actor):
        parent_pid, parent_seq = actor.parent
        self.add(START, parent_pid, ProcessID=str(actor.pid), ProcessSequenceNumber=str(actor.seq),
                 ParentProcessID=str(parent_pid), ParentProcessSequenceNumber=str(parent_seq), ImageName=actor.image)

    def stop(self, actor):
        self.add(STOP, actor.pid, ProcessID=str(actor.pid), ProcessSequenceNumber=str(actor.seq))

    def task(self):
        self.add(TASK, SCHEDULER[0], ProcessID=str(ROOT.pid))

    def attempt(self, actor, action):
        # Each process reuses one socket address, as Windows reuses a closed socket's, so a later socket's kind
        # must replace an earlier one's.
        endpoint = f'0xffffc48f{actor.pid:08x}'
        for step in ACTIONS[action][1]:
            if step[0] == 'socket':
                self.add(TCP_SOCKET, actor.pid, SocketType=step[1], AddressFamily=step[2], Endpoint=endpoint)
            elif step[0] == 'lookup':
                time = self.add(LOOKUP, actor.pid, QueryName=step[1])
            elif step[0] == 'send':
                # sendto has the UDP connect's fields under its own event number.
                time = self.add(UDP_CONNECT, actor.pid, 1007, Address=step[1], Endpoint=endpoint)
            else:
                time = self.add(UDP_CONNECT if step[0] == 'udp connect' else CONNECT, actor.pid, Address=step[1],
                                Endpoint=endpoint)
        self.attempts.append((actor, action, time))


def expected(trace, started, stopped):
    """The rule, worked out from who made each attempt and what the rule says of it."""
    unexpected, connects, lookups = set(), 0, set()
    for actor, action, time in trace.attempts:
        if not actor.trial:
            continue
        verdict = ACTIONS[action][0]
        if verdict == 'unexpected':
            unexpected.add(time)
        elif verdict == 'canary connect':
            connects += 1
        elif verdict == 'canary lookup':
            lookups.add(actor.name)
    remaining = {actor.seq for actor in started if actor.trial and actor not in stopped}
    return unexpected, connects == 1 and len(lookups) == 1, remaining


def judged(trace):
    unexpected, canary, remaining = windows.judge(windows.events(trace.lines), 'PackdeckTrial', OWN_NAMES)
    return {event['time'][0] for event in unexpected}, canary, remaining


# Process lives: a process starts before it stops, a parent before its child, the earlier process leaves the root's
# number before the root takes it, and the child leaves its number before the service takes it. Task Scheduler
# names the root at any moment after it starts. The root, the grandchild and the service may still be running when
# the trace ends. The brokered trial program joins by its folder whenever it starts, so the pairs check below
# covers it in one order.
LIVES = [EARLIER, ROOT, CHILD, GRANDCHILD, REUSER]
BEFORE = [(('start', EARLIER), ('stop', EARLIER)), (('stop', EARLIER), ('start', ROOT)), (('start', ROOT), ('task',)),
          (('start', ROOT), ('stop', ROOT)), (('start', ROOT), ('start', CHILD)), (('start', CHILD), ('stop', CHILD)),
          (('start', CHILD), ('start', GRANDCHILD)), (('start', GRANDCHILD), ('stop', GRANDCHILD)),
          (('stop', CHILD), ('start', REUSER)), (('start', REUSER), ('stop', REUSER))]
OPTIONAL_STOPS = [ROOT, GRANDCHILD, REUSER]


def orders(steps):
    """Every order of the steps that keeps BEFORE."""
    if not steps:
        yield []
        return
    for step in steps:
        if any(after == step and before in steps for before, after in BEFORE):
            continue
        rest = [other for other in steps if other != step]
        for order in orders(rest):
            yield [step] + order


class NetworkRule(unittest.TestCase):
    def check(self, trace, started, stopped, case):
        self.assertEqual(judged(trace), expected(trace, started, stopped), case)

    def test_every_order_of_process_lives(self):
        """Every order of starts and stops, every subset of optional stops; each process makes an unexpected connect
        just after it starts, the root makes the canary, and each attempt counts only for a trial process."""
        cases = 0
        for mask in range(1 << len(OPTIONAL_STOPS)):
            kept = [actor for index, actor in enumerate(OPTIONAL_STOPS) if mask >> index & 1]
            steps = [('task',)] + [('start', actor) for actor in LIVES]
            steps += [('stop', actor) for actor in LIVES if actor not in OPTIONAL_STOPS or actor in kept]
            stopped = [actor for actor in LIVES if ('stop', actor) in steps]
            for order in orders(steps):
                trace = Trace()
                trace.attempt(SERVICE_RUNNING, 'other connect')
                for step in order:
                    if step[0] == 'task':
                        trace.task()
                    elif step[0] == 'start':
                        trace.start(step[1])
                        trace.attempt(step[1], 'other connect')
                        if step[1] is ROOT:
                            trace.attempt(ROOT, 'canary connect')
                            trace.attempt(ROOT, 'canary lookup')
                    else:
                        trace.stop(step[1])
                self.check(trace, LIVES, stopped, [step[0] + ' ' + step[1].name if len(step) > 1 else 'task' for step in order])
                cases += 1
        # Every order of the five lives above, for each of the eight sets of optional stops.
        self.assertEqual(cases, 1215)

    def test_every_pair_of_attempts(self):
        """In one order of process lives, every attempt or pair of attempts, by any process at any moment it runs,
        with and without the canary."""
        windows_ = [  # Who is running at each moment an attempt can be made.
            [EARLIER, SERVICE_RUNNING], [ROOT, SERVICE_RUNNING], [ROOT, CHILD, GRANDCHILD, SERVICE_RUNNING],
            [ROOT, GRANDCHILD, REUSER, BROKER, SERVICE_RUNNING]]
        slots = [(moment, actor, action) for moment, running in enumerate(windows_) for actor in running for action in ACTIONS]
        cases = 0
        for canary in (False, True):
            for count in range(3):
                for extra in combinations_with_replacement(slots, count):
                    trace = Trace()
                    moments = [
                        [('start', EARLIER)],
                        [('stop', EARLIER), ('start', ROOT), ('task',)] + ([('canary', ROOT, 'canary connect')] if canary else []),
                        [('start', CHILD), ('start', GRANDCHILD)] + ([('canary', GRANDCHILD, 'canary lookup')] if canary else []),
                        [('stop', CHILD), ('start', REUSER), ('start', BROKER)],
                    ]
                    for moment, steps in enumerate(moments):
                        for step in steps:
                            if step[0] == 'start':
                                trace.start(step[1])
                            elif step[0] == 'stop':
                                trace.stop(step[1])
                            elif step[0] == 'task':
                                trace.task()
                            else:
                                trace.attempt(step[1], step[2])
                        for at, actor, action in extra:
                            if at == moment:
                                trace.attempt(actor, action)
                    for actor in (GRANDCHILD, REUSER, BROKER, ROOT):
                        trace.stop(actor)
                    self.check(trace, ACTORS, ACTORS, [(at, actor.name, action) for at, actor, action in extra])
                    cases += 1
        # 143 attempts by a running process: no extra attempt, one, or any two, each with and without the canary.
        self.assertEqual(cases, 2 * (1 + 143 + 143 * 144 // 2))


class Names(unittest.TestCase):
    """The guest must run exactly the committed tree, so a name Windows would refuse or merge stops the round."""

    def staged(self, *names):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name)
        for name in names:
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_text('')
        return root

    def test_windows_names(self):
        windows.windows_names(self.staged('desktop/src/main.ts', 'docs/README.md', 'test/fixtures/données.txt',
                                          'test/fixtures/console.log', 'test/fixtures/auxiliary.js'))
        for name in ('test/aux.js', 'test/CON', 'test/com1.txt', 'test/a:b', 'test/name.', 'test/name ', 'test/a|b'):
            with self.subTest(name=name), self.assertRaises(Unsupported):
                windows.windows_names(self.staged(name))

    def test_names_differing_only_in_letter_case(self):
        # A Mac's disk merges each pair as it is written, so these are the listings a Linux disk gave for them.
        root = self.staged()
        for names in (['docs', 'docs/README.md', 'docs/readme.md'], ['Docs', 'docs', 'Docs/a.md', 'docs/b.md']):
            with self.subTest(names=names), patch.object(Path, 'rglob', return_value=[root / name for name in names]), \
                 self.assertRaises(Unsupported):
                windows.windows_names(root)


# The control exchange of one headless round on a private copy of the Windows 11 VM, with its folder renamed /vm. The
# display servers' replies come from a later boot of the same copy. After the deletion QEMU still listed net0 beside
# the card and still named it as the card's backend, and only a second deletion was refused.
NIC_LISTING = ('virtio-net-pci.0: index=0,type=nic,model=virtio-net-pci,macaddr=52:54:00:12:34:56\r\n'
               ' \\ net0: index=0,type=passt,stream,connected to pid 599433\r\n')
QEMU_REPLIES = [
    ('qom-list', {'path': '/machine/peripheral'}, [
        {'name': 'type', 'type': 'string'}, {'name': 'scsi0', 'type': 'child<virtio-scsi-pci>'},
        {'name': 'xhci', 'type': 'child<qemu-xhci>'}, {'name': 'spare-cd', 'type': 'child<ide-cd>'}]),
    ('qom-list', {'path': '/machine/peripheral-anon'}, [
        {'name': 'type', 'type': 'string'}, {'name': 'device[0]', 'type': 'child<tpm-crb>'},
        {'name': 'device[1]', 'type': 'child<scsi-hd>'}, {'name': 'device[2]', 'type': 'child<virtio-net-pci>'},
        {'name': 'device[3]', 'type': 'child<virtio-serial-pci>'}, {'name': 'device[4]', 'type': 'child<virtserialport>'},
        {'name': 'device[5]', 'type': 'child<usb-tablet>'}, {'name': 'device[6]', 'type': 'child<VGA>'}]),
    ('qom-get', {'path': '/machine/peripheral-anon/device[4]', 'property': 'name'}, 'org.qemu.guest_agent.0'),
    ('query-chardev', {}, [
        {'frontend-open': False, 'filename': 'unix:/vm/run/swtpm.sock', 'label': 'chrtpm'},
        {'frontend-open': True, 'filename': 'unix:/vm/run/qmp.sock,server=on', 'label': 'compat_monitor0'},
        {'frontend-open': False, 'filename': 'disconnected:unix:/vm/run/qga.sock,server=on', 'label': 'qga0'}]),
    ('query-block', {}, [
        {'device': 'pflash0', 'qdev': '/machine/system.flash0', 'locked': False, 'removable': False, 'type': 'unknown',
         'inserted': {'drv': 'raw', 'ro': True, 'file': '/usr/share/edk2/x64/OVMF_CODE.secboot.4m.fd'}},
        {'device': 'pflash1', 'qdev': '/machine/system.flash1', 'locked': False, 'removable': False, 'type': 'unknown',
         'inserted': {'drv': 'raw', 'ro': False, 'file': '/vm/OVMF_VARS.fd'}},
        {'device': 'hd0', 'qdev': '/machine/peripheral-anon/device[1]', 'locked': False, 'removable': False,
         'type': 'unknown', 'io-status': 'ok', 'inserted': {'drv': 'qcow2', 'ro': False, 'file': '/vm/disk.qcow2'}},
        {'device': 'spare', 'qdev': 'spare-cd', 'locked': False, 'removable': True, 'tray_open': False, 'type': 'unknown',
         'io-status': 'ok'}]),
    ('query-display-options', {}, {'type': 'none'}),
    ('query-vnc', {}, {'enabled': False}),
    ('query-spice', {}, {'migrated': False, 'enabled': False, 'mouse-mode': 'client'}),
    ('qom-get', {'path': '/machine/peripheral-anon/device[2]', 'property': 'netdev'}, 'net0'),
    ('human-monitor-command', {'command-line': 'info network'}, NIC_LISTING),
]


class Qemu:
    """QEMU's end of the control socket, answering as the recorded VM did. A backend exists until it is deleted."""

    def __init__(self, changes=(), backends=('net0',), survives=False):
        self.answers = {(command, json.dumps(arguments, sort_keys=True)): reply for command, arguments, reply in QEMU_REPLIES}
        for command, arguments, change in changes:
            key = command, json.dumps(arguments, sort_keys=True)
            self.answers[key] = change(json.loads(json.dumps(self.answers.get(key))))
        self.backends = set(backends)
        self.survives = survives
        self.calls = []
        self.pending = []

    def write(self, data):
        request = json.loads(data)
        command, arguments = request['execute'], request['arguments']
        self.calls.append((command, arguments))
        if command in ('netdev_del', 'set_link'):
            name = arguments.get('id') or arguments.get('name')
            if name not in self.backends:
                reply = {'error': {'class': 'DeviceNotFound', 'desc': f"Device '{name}' not found"}}
            else:
                reply = {'return': {}}
                if command == 'netdev_del' and not self.survives:
                    self.backends.discard(name)
        else:
            reply = {'return': self.answers[command, json.dumps(arguments, sort_keys=True)]}
        self.pending.append(json.dumps(reply).encode() + b'\n')

    def flush(self):
        pass

    def readline(self):
        return self.pending.pop(0)

    def close(self):
        pass


def connected(qemu):
    control = object.__new__(windows.Control)
    control.file = control.socket = qemu
    return control


def added(item):
    return lambda value: value + [item]


class NetworkRemoval(unittest.TestCase):
    """The guest gets no network and shares nothing with this computer before the check runs, and the VM shows no
    window on the desktop (docs/platform-checks.md, Windows x64)."""

    def test_recorded_vm_loses_its_backend(self):
        qemu = Qemu()
        windows.disconnect(connected(qemu))
        self.assertEqual(qemu.backends, set())
        self.assertEqual([arguments['id'] for command, arguments in qemu.calls if command == 'netdev_del'], ['net0', 'net0'])

    def test_every_listed_backend_type_is_removed(self):
        listing = ('human-monitor-command', {'command-line': 'info network'},
                   lambda value: value + 'user1: index=0,type=user,net=10.0.2.0,restrict=off\r\n'
                                         'xdp0: index=0,type=af-xdp,af-xdp to eth0\r\n')
        qemu = Qemu([listing], backends=('net0', 'user1', 'xdp0'))
        windows.disconnect(connected(qemu))
        self.assertEqual(qemu.backends, set())

    def test_refuses_what_could_reach_this_computer(self):
        anon = ('qom-list', {'path': '/machine/peripheral-anon'})
        listing = ('human-monitor-command', {'command-line': 'info network'})
        cases = {
            'shared folder': [(*anon, added({'name': 'device[9]', 'type': 'child<virtio-9p-pci>'}))],
            'sound device': [(*anon, added({'name': 'device[9]', 'type': 'child<virtio-sound-pci>'}))],
            'host USB device': [(*anon, added({'name': 'device[9]', 'type': 'child<usb-host>'}))],
            'second serial channel': [(*anon, added({'name': 'device[9]', 'type': 'child<virtserialport>'})),
                                      ('qom-get', {'path': '/machine/peripheral-anon/device[9]', 'property': 'name'},
                                       lambda value: 'com.redhat.spice.0')],
            'terminal character device': [('query-chardev', {}, added({'frontend-open': True, 'filename': 'pty:/dev/pts/3', 'label': 'serial0'}))],
            'inserted disc': [('query-block', {}, lambda value: value[:3] + [{**value[3], 'inserted': {'drv': 'raw', 'ro': True, 'file': '/vm/tools.iso'}}])],
            'window on the desktop': [('query-display-options', {}, lambda value: {**value, 'type': 'gtk'})],
            'VNC server': [('query-vnc', {}, lambda value: {'enabled': True, 'host': '127.0.0.1', 'service': '5900', 'family': 'ipv4', 'auth': 'none', 'clients': []})],
            'SPICE server': [('query-spice', {}, lambda value: {**value, 'enabled': True, 'host': '127.0.0.1', 'port': 5930})],
            'network hub': [(*listing, lambda value: value + 'hub 0\r\n \\ hub0port0: index=0,type=hubport,hub0port0\r\n')],
            'network filter': [(*listing, lambda value: value.replace('macaddr=52:54:00:12:34:56\r\n', 'macaddr=52:54:00:12:34:56\r\nfilters:\r\n'
                                                                       '  - f0: type=filter-mirror,netdev=net0,queue=all,status=on,position=tail,insert=behind,outdev=mirror0\r\n'))],
        }
        for name, changes in cases.items():
            with self.subTest(name), self.assertRaises(Unsupported):
                windows.disconnect(connected(Qemu(changes)))

    def test_refuses_a_backend_that_survives_deletion(self):
        with self.assertRaises(Unsupported):
            windows.disconnect(connected(Qemu(survives=True)))


class Lock(unittest.TestCase):
    """Another project's adapter takes the same lock on the same VM folder, so a round never starts or reverts the
    VM while another round holds it."""

    def test_round_refuses_while_another_holds_the_lock(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        launcher = Path(scratch.name) / 'win11-vm'
        holder = subprocess.Popen([sys.executable, '-c', 'import fcntl, sys\n'
                                   'lock = open(sys.argv[1], "a+")\n'
                                   'fcntl.flock(lock, fcntl.LOCK_EX)\n'
                                   'print("held", flush=True)\n'
                                   'sys.stdin.read()\n', str(launcher.parent / '.platform.lock')],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.addCleanup(holder.wait)
        self.addCleanup(holder.stdout.close)
        self.addCleanup(holder.stdin.close)
        self.assertEqual(holder.stdout.readline(), 'held\n')
        with self.assertRaises(Busy):
            with windows.held(launcher):
                pass
        holder.stdin.close()
        holder.wait()
        with windows.held(launcher):
            with self.assertRaises(Busy):
                with windows.held(launcher):
                    pass


class GuestAgent(windows.Channel):
    """The guest's end of the agent channel: the recorded trace, other answers in a Windows 11 guest's shape, and a
    record of what a round sent.

    With lost, the wait for the check ends with that kind of error while the check still runs, holding its output files
    open for writing. The agent shares a file it opens for reading only (qmp_guest_file_open in QEMU's
    qga/commands-win32.c), so Windows refuses it those files. The channel is a real socket pair, so one whose guest end
    closed fails and closes as the runner's own does. With gone, the agent does not answer a new channel either.
    """

    REPLIES = {
        windows.PREPARE: json.dumps({'account': 'WIN11-TEST\\tester', 'sid': 'S-1-5-21-1004336348-1177238915-682003330-1001',
                                     'computer': 'WIN11-TEST', 'listening': [135, 139, 445, 5040, 49664]}),
        windows.UNPACK: '',
        windows.TRACE_START: '',
        windows.RUN_TASK: '0\r\n',
        windows.TRACE_STOP: json.dumps({'left': 0, 'lost': 0}),
    }
    FILES = {
        'C:\\TrialControl\\out\\stdout': b'CHECK contained win32 x64 v24.24.0\nCHECK guards\n'
                                         b'CHECK guards passed=18 skipped=0 {}\nCHECK complete\n',
        'C:\\TrialControl\\out\\stderr': b'',
        'C:\\TrialControl\\etw\\events.jsonl': '\n'.join(RECORDED).encode(),
    }

    def __init__(self, lost=None, stdout=None, gone=False):
        self.files = {**self.FILES, **({} if stdout is None else {'C:\\TrialControl\\out\\stdout': stdout})}
        self.written = {}
        self.arguments = None
        self.lost = lost
        self.gone = gone
        self.running = False

    def connect(self, path, deadline):
        if self.running and self.gone:
            raise Unsupported('The guest agent did not answer')
        self.socket, self.guest_end = socket.socketpair()
        self.file = self.socket.makefile('rwb')
        return self

    def call(self, command):
        return {'guest-get-osinfo': {'id': 'mswindows', 'machine': 'x86_64', 'kernel-version': '10.0', 'kernel-release': '26300',
                                     'pretty-name': 'Windows 11 Pro', 'version-id': '11', 'variant-id': 'client'}}[command]

    def powershell(self, script, timeout=None, **values):
        self._answer()
        if script == windows.RUN_TASK:
            self.arguments = values['arguments']
            if self.lost:
                self.running = True
                if self.lost in (EOFError, BrokenPipeError):
                    self.guest_end.close()
                if self.lost is BrokenPipeError:
                    self._answer()
                raise self.lost('The wait for the check failed')
        if script == windows.COPY_OUTPUT:
            for name in ('stdout', 'stderr'):
                self.files[f'C:\\TrialControl\\{name}'] = self.files[f'C:\\TrialControl\\out\\{name}']
            return ''
        return self.REPLIES[script]

    def _answer(self):
        self.file.write(b'{}\n')
        self.file.flush()

    def write(self, path, stream):
        self.written[path] = stream.read()

    def read(self, path, limit=None):
        self._answer()
        if self.running and '\\out\\' in path:
            raise Unsupported('The guest agent refused guest-file-open')
        return self.files[path]

    def close(self):
        super().close()
        self.guest_end.close()


class GuestRounds(unittest.TestCase):
    """Intent: docs/platform-checks.md lists the modes that run in the Windows guest. The launcher and the adapter run
    together here because neither one's own tests notice a value the launcher reads and the adapter lacks.
    Rule: in every one of those modes, check.py finds each value it reads from the Windows adapter, hands the guest the
    committed tree and any candidate, starts that mode, and reports the round complete.
    Rule: a round whose wait for the check failed still prints every record the check had written, ends with the kind of
    failure that ended the wait, and never reports the round complete (docs/platform-checks.md, Windows x64).
    Only the VM is a stand-in: its launcher script, its control socket and its agent. test_mac.py runs check.py with the
    Mac adapter.
    """

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = root = Path(scratch.name).resolve()
        source, self.cache, vm = root / 'source', root / 'cache', root / 'vm'
        for folder in (source, self.cache, vm):
            folder.mkdir()
        (self.cache / 'ready').touch()
        (source / 'committed.txt').write_text('committed')
        for args in (['init', '-q'], ['add', 'committed.txt'],
                     ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'file']):
            subprocess.run(['git', *args], cwd=source, check=True)
        self.revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=source, text=True).strip()
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(source)
        self.launcher = vm / 'win11-vm'
        self.launcher.write_text('#!/bin/sh\nif [ "$1" = status ]; then echo "win11-test: stopped"; fi\n')
        self.launcher.chmod(0o700)

    def round(self, agent, mode, *extra):
        """Run check.py on this guest. Returns the lines it printed and the error it ended with, if any."""
        control, out, error = connected(Qemu()), StringIO(), None
        with patch.object(check.sys, 'platform', 'linux'), \
             patch.object(check.platform, 'machine', return_value='x86_64'), \
             patch.object(check.sys, 'argv', ['check.py', str(self.cache), mode, '--windows-guest', str(self.launcher), *extra]), \
             patch.object(windows, 'Control', return_value=control), \
             patch.object(windows, 'Agent', side_effect=agent.connect), \
             redirect_stdout(out):
            try:
                check.main()
            except Exception as raised:
                error = raised
        return out.getvalue().splitlines(), error

    def test_every_guest_mode_runs_from_launch_to_verdict(self):
        root, revision = self.root, self.revision
        installer = root / 'Packdeck-Setup.exe'
        installer.write_bytes(b'nsis-bytes')
        digest = hashlib.sha256(b'nsis-bytes').hexdigest()
        manifest = root / 'candidate.json'
        manifest.write_text(json.dumps({'revision': revision, 'kind': 'exe',
                                        'package': {'path': installer.name, 'sha256': digest}}))

        tree = {'repo', 'repo/committed.txt', 'cache', 'cache/ready'}
        rounds = [(mode, [], tree) for mode in ('guards', 'cli', 'smoke', 'full', 'portable', 'broad')] + [
            ('broad', ['--upgrade-from', str(installer), '--upgrade-from-sha256', digest],
             tree | {'candidate', 'candidate/previous.exe', 'candidate/upgrade-from.json'}),
            ('installed', ['--manifest', str(manifest)], tree | {'candidate', 'candidate/Packdeck.exe', 'candidate/manifest.json'}),
        ]
        for mode, extra, staged in rounds:
            agent = GuestAgent()
            with self.subTest(mode=mode, extra=extra[:1]):
                lines, error = self.round(agent, mode, *extra)
                self.assertIsNone(error)
                self.assertEqual(lines[:2], ['CHECK OS windows-10.0.26300 x64', f'tree {revision} win32 {mode}'])
                self.assertEqual(lines[-2:], ['CHECK workers-drained', 'CHECK complete'])
                self.assertRegex(agent.arguments, rf'\\launch\.mjs {mode} \d+ {revision} ')
                with tarfile.open(fileobj=BytesIO(agent.written['C:\\TrialControl\\stage.tar'])) as archive:
                    self.assertEqual(set(archive.getnames()), staged)

    def test_a_failed_wait_keeps_every_record_and_never_passes(self):
        # Every kind of failure the wait has, at every line the check can have reached, its last one included.
        whole = GuestAgent.FILES['C:\\TrialControl\\out\\stdout'].splitlines(keepends=True)
        failures = {
            'a guest step failed': Unsupported,
            'the guest command never ended': TimeoutError,
            'the channel closed during a reply': EOFError,
            'the channel closed between two commands': BrokenPipeError,
        }
        for name, lost in failures.items():
            for count in range(len(whole) + 1):
                for gone in (False, True):
                    with self.subTest(name, lines=count, gone=gone):
                        lines, error = self.round(GuestAgent(lost, b''.join(whole[:count]), gone), 'guards')
                        self.assertIs(type(error), lost)
                        records = [] if gone else [line.decode().strip() for line in whole[:count]]
                        self.assertEqual(lines[3:], [line for line in records if line != 'CHECK complete'])


class WindowsCandidate(unittest.TestCase):
    """Windows installed-mode staging checks revision, target, SHA-256 digests, optional upgradeFrom, and valid names."""

    def test_stage_win32_exe_with_optional_upgrade_from(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name)
        manifest_dir = root / 'manifest'
        manifest_dir.mkdir()
        pkg_bytes = b'candidate-nsis-bytes'
        prev_bytes = b'v0.2.0-nsis-bytes'
        (manifest_dir / 'Packdeck-Setup.exe').write_bytes(pkg_bytes)
        (manifest_dir / 'Packdeck-Setup-0.2.0.exe').write_bytes(prev_bytes)
        pkg_hash = hashlib.sha256(pkg_bytes).hexdigest()
        prev_hash = hashlib.sha256(prev_bytes).hexdigest()
        revision = 'a' * 40
        manifest = manifest_dir / 'manifest.json'
        manifest.write_text(json.dumps({
            'revision': revision,
            'kind': 'exe',
            'package': {'path': 'Packdeck-Setup.exe', 'sha256': pkg_hash},
            'upgradeFrom': {'path': 'Packdeck-Setup-0.2.0.exe', 'sha256': prev_hash},
        }))
        work = root / 'work'
        for folder in ('repo', 'cache'):
            (work / folder).mkdir(parents=True)
            (work / folder / 'ok.txt').write_text('ok')
        self.assertEqual(candidate.stage(manifest, work, revision, 'win32'), 'exe')
        self.assertEqual((work / 'candidate' / 'Packdeck.exe').read_bytes(), pkg_bytes)
        self.assertEqual((work / 'candidate' / 'previous.exe').read_bytes(), prev_bytes)
        archive = root / 'stage.tar'
        windows.stage(work, archive)
        with tarfile.open(archive, 'r') as tar:
            names = set(tar.getnames())
        self.assertTrue({'candidate/manifest.json', 'candidate/Packdeck.exe', 'candidate/previous.exe'} <= names)

    def test_stage_upgrade_verifies_digest_and_writes_marker(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name)
        prev_bytes = b'v0.2.0-nsis-bytes'
        prev = root / 'Packdeck-Setup-0.2.0.exe'
        prev.write_bytes(prev_bytes)
        prev_hash = hashlib.sha256(prev_bytes).hexdigest()
        work = root / 'work'
        work.mkdir()
        candidate.stage_upgrade(prev, prev_hash, work)
        self.assertEqual((work / 'candidate' / 'previous.exe').read_bytes(), prev_bytes)
        self.assertEqual(json.loads((work / 'candidate' / 'upgrade-from.json').read_text()), {'sha256': prev_hash})
        bad_work = root / 'bad-work'
        bad_work.mkdir()
        with self.assertRaises(ValueError):
            candidate.stage_upgrade(prev, '0' * 64, bad_work)
        link = root / 'link.exe'
        link.symlink_to(prev)
        sym_work = root / 'sym-work'
        sym_work.mkdir()
        with self.assertRaises(ValueError):
            candidate.stage_upgrade(link, prev_hash, sym_work)

    def test_stage_refuses_bad_target_hash_path_or_upgrade_from(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name)
        manifest_dir = root / 'manifest'
        manifest_dir.mkdir()
        pkg_bytes = b'candidate-nsis-bytes'
        (manifest_dir / 'Packdeck-Setup.exe').write_bytes(pkg_bytes)
        (root / 'outside.exe').write_bytes(pkg_bytes)
        pkg_hash = hashlib.sha256(pkg_bytes).hexdigest()
        revision = 'b' * 40
        manifest = manifest_dir / 'manifest.json'
        cases = [
            ('wrong platform', 'linux', {'revision': revision, 'kind': 'exe',
                                         'package': {'path': 'Packdeck-Setup.exe', 'sha256': pkg_hash}}),
            ('wrong revision', 'win32', {'revision': 'c' * 40, 'kind': 'exe',
                                         'package': {'path': 'Packdeck-Setup.exe', 'sha256': pkg_hash}}),
            ('wrong hash', 'win32', {'revision': revision, 'kind': 'exe',
                                     'package': {'path': 'Packdeck-Setup.exe', 'sha256': '0' * 64}}),
            ('traversal path', 'win32', {'revision': revision, 'kind': 'exe',
                                         'package': {'path': '../outside.exe', 'sha256': pkg_hash}}),
            ('upgradeFrom on AppImage', 'linux', {'revision': revision, 'kind': 'AppImage',
                                                  'package': {'path': 'Packdeck-Setup.exe', 'sha256': pkg_hash},
                                                  'unpacked': {'path': 'Packdeck-Setup.exe', 'sha256': pkg_hash},
                                                  'upgradeFrom': {'path': 'Packdeck-Setup.exe', 'sha256': pkg_hash}}),
            ('upgradeFrom bad hash', 'win32', {'revision': revision, 'kind': 'exe',
                                               'package': {'path': 'Packdeck-Setup.exe', 'sha256': pkg_hash},
                                               'upgradeFrom': {'path': 'Packdeck-Setup.exe', 'sha256': 'f' * 64}}),
        ]
        for index, (label, target, record_data) in enumerate(cases):
            with self.subTest(label):
                case_work = root / f'work-{index}'
                case_work.mkdir()
                manifest.write_text(json.dumps(record_data))
                with self.assertRaises(ValueError):
                    candidate.stage(manifest, case_work, revision, target)

    def test_output_accepts_windows_install_records_only_in_shape(self):
        for line in ('CHECK install-previous', 'CHECK upgrade', 'CHECK upgrade-seed', 'CHECK upgrade-verify',
                     'CHECK upgraded', 'CHECK uninstall', 'CHECK uninstalled', 'CHECK failed upgrade',
                     'CHECK timeout uninstall', f'CHECK upgrade-from {"a" * 64}'):
            self.assertEqual(output.checked(line), line)
        for bad in ('CHECK upgrade-from short', 'CHECK failed upgraded', 'CHECK uninstalled extra'):
            with self.assertRaises(ValueError):
                output.checked(bad)

    def test_output_accepts_portable_records_only_in_shape(self):
        digest = 'a' * 64
        for line in ('CHECK extract-zip', 'CHECK portable-release', 'CHECK no-install-registration',
                     'CHECK failed portable-release', 'CHECK timeout portable-release',
                     f'CHECK candidate zip {digest}',
                     f'CHECK artifact Packdeck Setup 0.2.0.exe {digest}',
                     f'CHECK artifact Packdeck-0.2.0-win.zip {digest}',
                     'CHECK portable-release passed=10 skipped=0 {}'):
            self.assertEqual(output.checked(line), line)
        for bad in ('CHECK portable-release passed=0 skipped=0 {}',
                    'CHECK portable-release passed=1 skipped=0 {"unknown":1}',
                    f'CHECK artifact Packdeck-0.2.0-portable.exe {digest}',
                    'CHECK no-install-registration extra'):
            with self.assertRaises(ValueError):
                output.checked(bad)

    # Intent: the Windows app carries Node.js's own node.exe, unchanged, so a build cache holds the pinned archive or fails.
    def test_prepare_stages_only_the_pinned_node_archive(self):
        import prepare
        published = b'the archive nodejs.org published'
        with tempfile.TemporaryDirectory() as folder:
            root, cache = Path(folder, 'root'), Path(folder, 'cache')
            (root / 'desktop').mkdir(parents=True)
            pinned = {'version': '26.15.1', 'archiveSha256': hashlib.sha256(published).hexdigest()}
            (root / 'desktop/node-windows.json').write_text(json.dumps(pinned))

            def serve(content):
                def fetch(url, target):
                    self.assertEqual(url, 'https://nodejs.org/dist/v26.15.1/node-v26.15.1-win-x64.zip')
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(content)
                return patch.object(prepare, 'fetch', side_effect=fetch)

            with serve(published):
                prepare.node_windows(root, cache)
            self.assertEqual((cache / 'node-windows/node.zip').read_bytes(), published)
            with serve(b'another archive'), self.assertRaisesRegex(ValueError, 'Node.js archive mismatch'):
                prepare.node_windows(root, cache)


if __name__ == '__main__':
    unittest.main()
