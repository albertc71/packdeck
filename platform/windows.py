"""Run one offline round in a disposable Windows guest through QEMU's control and guest agent sockets.

The guest is the boundary. A round holds the VM folder's lock, reverts the guest to its clean snapshot, boots it,
removes every network backend before anything runs, and runs the check as the guest's interactive standard user.
SYSTEM traces every process start, socket call and name lookup in the guest, and this controller judges the trace
itself; nothing the check prints can clear it. The guest is stopped and reverted again whatever happened.
Linux hosts only: the launcher, the sockets and the lock are this computer's.
"""
import base64
import contextlib
import fcntl
import io
import ipaddress
import json
import os
from pathlib import Path, PurePosixPath
import random
import re
import shutil
import socket
import subprocess
import tarfile
import time

from prepare import VC_RUNTIME

SNAPSHOT = 'clean'
TRIAL = 'C:\\Trial'
CONTROL = 'C:\\TrialControl'
TASK = 'PackdeckTrial'
TRACE = 'PackdeckTrial'
POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
NODE = 'C:\\Program Files\\nodejs\\node.exe'
CHUNK = 4 << 20
OUTPUT_LIMIT = 64 << 20
ROUND_SECONDS = 5400

# The guards suite's canary (desktop/platform/guards.test.mjs): one ignored connect and one ignored lookup. Seeing
# exactly these proves the trace sees attempts a child swallowed; a round without them proves nothing.
CANARY_ADDRESS = ('192.0.2.1', 80)
CANARY_NAME = 'blocked.invalid'
# Chromium asks for a local IPv6 source address by connecting a UDP socket to this address. No packet is sent.
PROBE_ADDRESS = ('2001:4860:4860::8888', 443)

KERNEL_PROCESS = '22fb2cd6-0e7b-422b-a0c7-2fad1fd0e716'
WINSOCK_AFD = 'e53c6823-7bb8-44bb-90dc-3f86090d48a6'
DNS_CLIENT = '1c95126e-7eea-49a9-a3fe-a378b03ddb4d'
TASK_SCHEDULER = 'de7b24ea-73c8-4a09-985d-5bdadcfa9017'

# Device types a round accepts. Anything else, such as a shared folder, a host USB device, a vsock or sound device
# or a second serial port, could carry data between the guest and this computer.
DEVICES = {'virtio-net-pci', 'e1000e', 'virtio-serial-pci', 'virtserialport', 'tpm-crb', 'virtio-scsi-pci',
           'scsi-hd', 'qemu-xhci', 'usb-tablet', 'ide-cd', 'VGA'}
NICS = {'virtio-net-pci', 'e1000e'}
AGENT_PORT = 'org.qemu.guest_agent.0'
RESERVED = re.compile(r'(CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(\..*)?', re.IGNORECASE)


class Busy(RuntimeError):
    """Another round holds the VM, or the VM is running."""


class Unsupported(RuntimeError):
    """The VM or guest is not the boundary this adapter verifies."""


class UnexpectedAttempt(RuntimeError):
    """The trace holds a network attempt the round did not expect, or lacks the canary."""


class WorkerRemained(RuntimeError):
    """A trial process was still running after the check ended."""


class Channel:
    """A line channel on a local socket."""

    file = None

    def close(self):
        # The socket's descriptor stays open until the file made from it is closed as well.
        try:
            if self.file:
                # When the other end has gone, closing the file tries once more to send what the last call could not.
                with contextlib.suppress(OSError):
                    self.file.close()
        finally:
            self.socket.close()


class Control(Channel):
    """QEMU's machine protocol on the VM's control socket."""

    def __init__(self, path):
        self.socket = socket.socket(socket.AF_UNIX)
        try:
            self.socket.settimeout(30)
            self.socket.connect(str(path))
            self.file = self.socket.makefile('rwb')
            self._reply()
            self.call('qmp_capabilities')
        except BaseException:
            self.close()
            raise

    def _reply(self):
        while True:
            line = self.file.readline()
            if not line:
                raise EOFError('QEMU closed its control socket')
            reply = json.loads(line)
            if 'event' not in reply:
                return reply

    def call(self, command, arguments=None, missing_ok=False):
        self.file.write(json.dumps({'execute': command, 'arguments': arguments or {}}).encode() + b'\n')
        self.file.flush()
        reply = self._reply()
        if 'error' in reply:
            if missing_ok and reply['error'].get('class') in ('DeviceNotFound', 'CommandNotFound'):
                return None
            raise Unsupported(f'QEMU refused {command}: {reply["error"].get("class")}')
        return reply['return']


class Agent(Channel):
    """The QEMU guest agent, which runs commands in the guest as SYSTEM."""

    def __init__(self, path, deadline):
        while True:
            try:
                self._connect(path)
                return
            except (OSError, EOFError, ValueError):
                if time.monotonic() > deadline:
                    raise Unsupported('The guest agent did not answer')
                time.sleep(3)

    def _connect(self, path):
        self.socket = socket.socket(socket.AF_UNIX)
        self.file = None
        self.socket.settimeout(10)
        try:
            self.socket.connect(str(path))
            self.file = self.socket.makefile('rwb')
            # A delimiter byte resets the agent's parser; the token skips any reply left from an earlier client.
            token = random.randrange(1, 1 << 31)
            self.file.write(b'\xff')
            self._send({'execute': 'guest-sync-delimited', 'arguments': {'id': token}}, token)
        except BaseException:
            self.close()
            raise
        self.socket.settimeout(120)

    def _send(self, command, token=None):
        self.file.write(json.dumps(command).encode() + b'\n')
        self.file.flush()
        while True:
            line = self.file.readline()
            if not line:
                raise EOFError('The guest agent closed its channel')
            line = line.lstrip(b'\xff').strip()
            if not line:
                continue
            reply = json.loads(line)
            if token is not None:
                if reply.get('return') == token:
                    return reply
                continue
            if 'error' in reply:
                raise Unsupported(f'The guest agent refused {command["execute"]}')
            return reply['return']

    def call(self, command, **arguments):
        return self._send({'execute': command, 'arguments': {key.replace('_', '-'): value for key, value in arguments.items()}})

    def run(self, path, args, timeout, stdin=None):
        request = {'path': path, 'arg': list(args), 'capture_output': True}
        if stdin is not None:
            request['input_data'] = base64.b64encode(stdin).decode()
        pid = self.call('guest-exec', **request)['pid']
        deadline = time.monotonic() + timeout
        while True:
            status = self.call('guest-exec-status', pid=pid)
            if status['exited']:
                out = base64.b64decode(status.get('out-data', ''))
                err = base64.b64decode(status.get('err-data', ''))
                return status.get('exitcode'), out, err
            if time.monotonic() > deadline:
                raise TimeoutError('A guest command did not finish')
            time.sleep(0.5)

    def powershell(self, script, timeout=600, **values):
        """Run a script as SYSTEM. Values arrive as JSON on standard input, never inside the script's text."""
        prelude = ("$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'\n"
                   "$in = [Console]::In.ReadToEnd() | ConvertFrom-Json\n")
        encoded = base64.b64encode((prelude + script).encode('utf-16-le')).decode()
        code, out, err = self.run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
                                               '-EncodedCommand', encoded], timeout, json.dumps(values).encode())
        if code != 0:
            raise Unsupported('A guest step failed: ' + err.decode('utf-8', 'replace')[-2000:])
        return out.decode('utf-8', 'replace')

    def write(self, path, stream):
        handle = self.call('guest-file-open', path=path, mode='wb')
        try:
            while chunk := stream.read(CHUNK):
                if self.call('guest-file-write', handle=handle, buf_b64=base64.b64encode(chunk).decode())['count'] != len(chunk):
                    raise Unsupported('Short write to the guest')
        finally:
            self.call('guest-file-close', handle=handle)

    def read(self, path, limit=OUTPUT_LIMIT):
        handle = self.call('guest-file-open', path=path, mode='rb')
        data = bytearray()
        try:
            while True:
                part = self.call('guest-file-read', handle=handle, count=CHUNK)
                data += base64.b64decode(part['buf-b64'])
                if len(data) > limit:
                    raise Unsupported('Guest output over its limit')
                if part['eof']:
                    return bytes(data)
        finally:
            self.call('guest-file-close', handle=handle)


def windows_names(root):
    """Refuse staged names Windows would change or refuse, so the guest runs exactly the committed tree."""
    seen = {}
    for path in sorted(root.rglob('*')):
        relative = PurePosixPath(path.relative_to(root).as_posix())
        for part in relative.parts:
            if (re.search(r'[<>:"\\|?*\x00-\x1f]', part) or part.endswith(('.', ' ')) or RESERVED.fullmatch(part)):
                raise Unsupported('A staged name is not a valid Windows name')
        folded = str(relative).casefold()
        if seen.setdefault(folded, relative) != relative:
            raise Unsupported('Two staged names differ only in letter case')


def stage(work, archive):
    names = ('repo', 'cache') + (('candidate',) if (work / 'candidate').is_dir() else ())
    with tarfile.open(archive, 'w', format=tarfile.PAX_FORMAT) as tar:
        for name in names:
            windows_names(work / name)
            tar.add(work / name, name, filter=lambda info: info if info.isfile() or info.isdir() else None)


@contextlib.contextmanager
def held(launcher):
    """Hold the VM folder's round lock, which every platform round on this VM takes, from revert to revert."""
    with open(launcher.parent / '.platform.lock', 'a+') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Busy('Another round holds the VM')
        yield


def vm(launcher, *args, timeout=600):
    result = subprocess.run([str(launcher), *args], capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise Unsupported(f'The VM launcher refused {args[0]}')
    return result.stdout


def disconnect(control):
    """Remove every network backend and check that each is gone, so no packet can leave the guest."""
    devices = {}
    for parent in ('/machine/peripheral', '/machine/peripheral-anon'):
        for child in control.call('qom-list', {'path': parent}):
            kind = re.fullmatch(r'child<(.+)>', child['type'])
            if kind:
                devices[f'{parent}/{child["name"]}'] = kind[1]
    if not set(devices.values()) <= DEVICES:
        raise Unsupported('The VM has a device this adapter does not accept')
    for path, kind in devices.items():
        if kind == 'virtserialport' and control.call('qom-get', {'path': path, 'property': 'name'}) != AGENT_PORT:
            raise Unsupported('The VM has a serial channel besides the guest agent')
    for chardev in control.call('query-chardev'):
        if not re.match(r'(disconnected:)?unix:', chardev['filename']):
            raise Unsupported('The VM has a character device besides local sockets')
    for block in control.call('query-block'):
        if block.get('removable') and block.get('inserted'):
            raise Unsupported('The VM has a disc inserted')
    if control.call('query-display-options')['type'] != 'none':
        raise Unsupported('The VM has a display a person or program could share')
    for server in ('query-vnc', 'query-spice'):
        if (control.call(server, missing_ok=True) or {}).get('enabled'):
            raise Unsupported('The VM shares its screen')
    nics = [path for path, kind in devices.items() if kind in NICS]
    for backend in sorted(backends(control, nics)):
        control.call('set_link', {'name': backend, 'up': False}, missing_ok=True)
        control.call('netdev_del', {'id': backend})
    # QEMU keeps listing a deleted backend beside its card, so only a refused deletion shows it is gone.
    for backend in sorted(backends(control, nics)):
        if control.call('netdev_del', {'id': backend}, missing_ok=True) is not None:
            raise Unsupported('A network backend survived its removal')


def backends(control, nics):
    """Name every network backend: each card's and each in QEMU's listing, refusing any line this cannot read."""
    found = {control.call('qom-get', {'path': path, 'property': 'netdev'}) for path in nics} - {None, ''}
    listing = control.call('human-monitor-command', {'command-line': 'info network'})
    for line in listing.splitlines():
        if not line.strip():
            continue
        entry = re.fullmatch(r'(?: \\ )?([\w.-]+): index=\d+,type=([\w-]+)(?:,.*)?', line)
        # A hub joins backends to each other, and a filter can copy traffic to a character device.
        if not entry or entry[2] in ('hub', 'hubport'):
            raise Unsupported('The VM has a network part this adapter does not accept')
        if entry[2] != 'nic':
            found.add(entry[1])
    return found


def address(hexed):
    """Decode a sockaddr from the Winsock trace: family, host and port, or the family alone."""
    raw = bytes.fromhex(hexed or '')
    if len(raw) < 2:
        return None
    family = int.from_bytes(raw[:2], 'little')
    if family == 2 and len(raw) >= 8:
        return family, str(ipaddress.IPv4Address(raw[4:8])), int.from_bytes(raw[2:4], 'big')
    if family == 23 and len(raw) >= 24:
        return family, str(ipaddress.IPv6Address(raw[8:24])), int.from_bytes(raw[2:4], 'big')
    return family, None, None


def loopback(target):
    family, host, _ = target
    if family == 1:
        return True
    if host is None:
        return False
    ip = ipaddress.ip_address(host)
    return ip.is_loopback or (ip.version == 6 and ip.ipv4_mapped is not None and ip.ipv4_mapped.is_loopback)


def events(lines):
    """Read the guest's trace export into the kinds of event the judge reads, in time order."""
    out = []
    for order, line in enumerate(lines):
        if not line.strip():
            continue
        record = json.loads(line)
        provider, number, data = record['provider'].strip('{}').lower(), record['id'], record['data']
        common = {'time': (int(record['time']), order), 'pid': int(record['pid'])}
        if provider == KERNEL_PROCESS and number == 1:
            out.append({**common, 'kind': 'start', 'pid': int(data['ProcessID']), 'seq': int(data['ProcessSequenceNumber']),
                        'ppid': int(data['ParentProcessID']), 'pseq': int(data['ParentProcessSequenceNumber']),
                        'image': data.get('ImageName') or ''})
        elif provider == KERNEL_PROCESS and number == 2:
            out.append({**common, 'kind': 'stop', 'pid': int(data['ProcessID']), 'seq': int(data['ProcessSequenceNumber'])})
        elif provider == WINSOCK_AFD and str(data.get('EnterExit', '0')) == '0':
            if number == 1000:
                out.append({**common, 'kind': 'socket', 'endpoint': data['Endpoint'], 'udp': data.get('SocketType') == '2'})
            elif number in (1018, 1021):
                out.append({**common, 'kind': 'connect', 'endpoint': data['Endpoint'], 'target': address(data.get('Address'))})
            elif number in (1007, 1013):
                out.append({**common, 'kind': 'send', 'endpoint': data['Endpoint'], 'target': address(data.get('Address'))})
        elif provider == DNS_CLIENT and number == 3006:
            out.append({**common, 'kind': 'lookup', 'name': data.get('QueryName') or ''})
        elif provider == TASK_SCHEDULER and number == 129:
            out.append({**common, 'kind': 'task', 'task': data.get('TaskName') or '', 'process': int(data.get('ProcessID') or 0)})
    return sorted(out, key=lambda event: event['time'])


def judge(trace, task, own_names, folder='Trial'):
    """Judge one round's trace.

    The trial is the process the scheduled task started, every process started from an image in the trial folder, and
    every process descending from either, followed by process sequence numbers, which Windows never reuses within a
    boot. Windows' own services look names up even offline, so only the trial's attempts count: a non-loopback connect
    or send, or a lookup of any name but the guest's own. Of those, only the canary and Chromium's UDP source probe
    are expected. Returns (unexpected attempts, canary seen, trial processes still running).
    """
    # Task Scheduler names the process it created after the process starts, so find the root before judging.
    launches = [event for event in trace if event['kind'] == 'task' and event['task'].strip('\\') == task]
    if len(launches) != 1:
        raise UnexpectedAttempt('Expected the trial task to start once')
    starts = [event for event in trace if event['kind'] == 'start' and event['pid'] == launches[0]['process']
              and event['time'] <= launches[0]['time']]
    if not starts:
        raise UnexpectedAttempt('The trial task started no traced process')
    trial = {starts[-1]['seq']}
    live = {}
    stopped = set()
    udp = {}
    unexpected = []
    canary_connects = 0
    canary_lookups = set()
    names = {name.casefold().rstrip('.') for name in own_names}
    for event in trace:
        kind = event['kind']
        if kind == 'start':
            live[event['pid']] = event['seq']
            if event['pseq'] in trial or re.match(r'\\Device\\[^\\]+\\' + re.escape(folder) + r'\\', event['image'], re.IGNORECASE):
                trial.add(event['seq'])
            continue
        if kind == 'stop':
            stopped.add(event['seq'])
            if live.get(event['pid']) == event['seq']:
                del live[event['pid']]
            continue
        if kind == 'task':
            continue
        seq = live.get(event['pid'])
        if seq not in trial:
            continue
        if kind == 'socket':
            udp[(seq, event['endpoint'])] = event['udp']
            continue
        if kind == 'lookup':
            name = event['name'].casefold().rstrip('.')
            if name in names:
                continue
            if name == CANARY_NAME:
                canary_lookups.add(seq)
            else:
                unexpected.append(event)
            continue
        target = event['target']
        if target is not None and loopback(target):
            continue
        if kind == 'connect' and target == (2, *CANARY_ADDRESS):
            canary_connects += 1
        elif kind == 'connect' and target == (23, *PROBE_ADDRESS) and udp.get((seq, event['endpoint'])):
            continue
        else:
            unexpected.append(event)
    canary = canary_connects == 1 and len(canary_lookups) == 1
    return unexpected, canary, trial - stopped


LAUNCHER = r"""
// Runs as the guest's standard user. Starts the check with an environment of its own and nothing the profile set.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const [mode, port, revision, concurrency, seconds] = process.argv.slice(2);
const root = 'C:\\Trial';
const home = root + '\\home';
const system = process.env.SystemRoot;
const env = {
  HOME: home, USERPROFILE: home, HOMEDRIVE: 'C:', HOMEPATH: '\\Trial\\home',
  APPDATA: home + '\\AppData\\Roaming', LOCALAPPDATA: home + '\\AppData\\Local', TEMP: root + '\\tmp', TMP: root + '\\tmp',
  PATH: ['C:\\Program Files\\nodejs', 'C:\\Program Files\\Git\\cmd', system + '\\System32', system,
    system + '\\System32\\Wbem', system + '\\System32\\WindowsPowerShell\\v1.0'].join(';'),
};
for (const key of ['SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATHEXT', 'OS', 'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles',
  'CommonProgramFiles(x86)', 'CommonProgramW6432', 'ProgramData', 'ALLUSERSPROFILE', 'PUBLIC', 'USERNAME', 'USERDOMAIN',
  'COMPUTERNAME']) {
  if (process.env[key] !== undefined) env[key] = process.env[key];
}
if (/^[1-9][0-9]*$/.test(concurrency)) env.PACKDECK_TEST_CONCURRENCY = concurrency;
for (const folder of [env.APPDATA, env.LOCALAPPDATA, env.TEMP]) fs.mkdirSync(folder, { recursive: true });
const out = fs.openSync('C:\\TrialControl\\out\\stdout', 'w');
const err = fs.openSync('C:\\TrialControl\\out\\stderr', 'w');
const child = spawn(process.execPath, ['desktop\\platform\\check.mjs', mode, port, revision, seconds],
  { cwd: root + '\\repo', env, stdio: ['ignore', out, err] });
child.on('exit', code => { process.exitCode = code ?? 1; });
"""

PREPARE = r"""
# The interactive user: the one owner of Explorer, who must be a standard user at Medium integrity.
$deadline = (Get-Date).AddSeconds(300)
do {
  $owners = @(Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" | ForEach-Object {
    $o = Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid; $o.Sid } | Sort-Object -Unique)
  if ($owners.Count -ne 1) { Start-Sleep 2 }
} while ($owners.Count -ne 1 -and (Get-Date) -lt $deadline)
if ($owners.Count -ne 1) { throw 'Expected one interactive user' }
$sid = $owners[0]
$account = (New-Object System.Security.Principal.SecurityIdentifier $sid).Translate([System.Security.Principal.NTAccount]).Value
foreach ($group in 'S-1-5-32-544', 'S-1-5-32-547', 'S-1-5-32-551') {
  $members = @(Get-LocalGroupMember -SID $group -ErrorAction SilentlyContinue | ForEach-Object { $_.SID.Value })
  if ($members -contains $sid) { throw 'The interactive user is privileged' }
}
if ($sid -in 'S-1-5-18', 'S-1-5-19', 'S-1-5-20') { throw 'The interactive user is a service account' }
if (@(Get-NetAdapter -Physical | Where-Object Status -eq 'Up').Count) { throw 'A network adapter is connected' }
# The Linux boundary clears the environment, so Chromium there has no proxy setting. Give the user the same direct
# connection: Windows detects a proxy by default, which makes Chromium look up the name wpad. Flags sit at byte 8.
$connections = "Registry::HKEY_USERS\$sid\Software\Microsoft\Windows\CurrentVersion\Internet Settings\Connections"
# New-Item -Force would empty a key that exists.
if (-not (Test-Path $connections)) { New-Item $connections -Force | Out-Null }
foreach ($name in 'DefaultConnectionSettings', 'SavedLegacySettings') {
  $settings = (Get-ItemProperty $connections).$name
  if ($settings.Count -lt 24) { $settings = [byte[]](@(0x46) + @(0) * 55) }
  $settings[8] = 1; $settings[9] = 0; $settings[10] = 0; $settings[11] = 0
  New-ItemProperty $connections -Name $name -PropertyType Binary -Value ([byte[]]$settings) -Force | Out-Null
}
foreach ($folder in $in.trial, $in.control) { if (Test-Path $folder) { throw 'A trial folder already exists' } }
New-Item -ItemType Directory $in.trial, $in.control, "$($in.control)\out", "$($in.control)\etw" | Out-Null
# A native command's failure stops nothing in Windows PowerShell, so read each exit status.
function Grant { & icacls @args | Out-Null; if ($LASTEXITCODE) { throw 'Setting access on a trial folder failed' } }
Grant $in.trial /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*${sid}:(OI)(CI)M"
Grant $in.control /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*${sid}:(OI)(CI)RX"
Grant "$($in.control)\out" /grant "*${sid}:(OI)(CI)M"
Grant "$($in.control)\etw" /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'
$listening = @(Get-NetTCPConnection -State Listen | ForEach-Object LocalPort | Sort-Object -Unique)
[pscustomobject]@{ account = $account; sid = $sid; computer = $env:COMPUTERNAME; listening = $listening } | ConvertTo-Json -Compress
"""

UNPACK = r"""
New-Item -ItemType Directory "$($in.trial)\home", "$($in.trial)\tmp" | Out-Null
& "$env:SystemRoot\System32\tar.exe" -xf $in.archive -C $in.trial
if ($LASTEXITCODE) { throw 'Unpacking the staged tree failed' }
Remove-Item $in.archive
$candidate = "$($in.trial)\candidate"
if (Test-Path $candidate) {
  # Apply (OI)(CI) only to the folder, then reset descendants so files inherit effective RX instead of inherit-only flags.
  & icacls $candidate /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*$($in.sid):(OI)(CI)RX" | Out-Null
  if ($LASTEXITCODE) { throw 'Setting read-only access on the candidate folder failed' }
  if (Get-ChildItem -LiteralPath $candidate -Force) {
    & icacls "$candidate\*" /reset /T | Out-Null
    if ($LASTEXITCODE) { throw 'Resetting inherited access inside the candidate folder failed' }
  }
}
if ($in.runtime) {
  # Electron's installer loads a module built against the Visual C++ runtime, which Windows does not ship. Install it
  # from the staged cache before the trial starts; reverting the guest removes it again.
  $setup = "$($in.trial)\cache\vcruntime\VC_redist.x64.exe"
  if (-not (Test-Path $setup) -or (Get-FileHash -Algorithm SHA256 $setup).Hash -ne $in.runtime) {
    throw 'The cache has no Visual C++ runtime installer; prepare a new one'
  }
  $install = Start-Process -FilePath $setup -ArgumentList '/install', '/quiet', '/norestart' -Wait -PassThru
  if ($install.ExitCode -or -not (Test-Path "$env:SystemRoot\System32\vcruntime140.dll")) { throw 'Installing the Visual C++ runtime failed' }
}
"""

TRACE_START = r"""
$providers = "$($in.control)\etw\providers.txt"
Set-Content -Encoding ascii -Path $providers -Value $in.providers
& logman create trace $in.name -ets -o "$($in.control)\etw\trace.etl" -pf $providers -bs 1024 -nb 64 512 -max 8192 | Out-Null
if ($LASTEXITCODE) { throw 'The trace did not start' }
"""

RUN_TASK = r"""
$action = New-ScheduledTaskAction -Execute $in.node -Argument $in.arguments -WorkingDirectory "$($in.trial)\repo"
$principal = New-ScheduledTaskPrincipal -UserId $in.account -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds $in.seconds) -MultipleInstances IgnoreNew `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Priority 4
# Task Scheduler keeps run times to the second.
$registered = [datetime]::Parse((Get-Date).ToString('s'))
Register-ScheduledTask -TaskName $in.task -Action $action -Principal $principal -Settings $settings | Out-Null
Start-ScheduledTask -TaskName $in.task
$deadline = (Get-Date).AddSeconds($in.seconds)
# GetTask opens this one task. Get-ScheduledTask by name once failed with "cannot find the file" though no step removes the task.
$service = New-Object -ComObject Schedule.Service
$service.Connect()
$folder = $service.GetFolder('\')
# State 3 is Ready. Just after the start the task can still read Ready with no run yet (267011) or a run under way (267009).
# A failed look says nothing about the check, so look again. After 30 in a row, about a minute, the task is out of sight.
$failed = 0
do {
  Start-Sleep 2
  try {
    $task = $folder.GetTask($in.task)
    $done = $task.State -eq 3 -and $task.LastRunTime -ge $registered -and ($result = $task.LastTaskResult) -notin 267009, 267011
    $failed = 0
  } catch {
    $done = $false
    $failed++
    if ($failed -ge 30) { throw "Looking at the check's task failed $failed times in a row, last with: $_" }
  }
} while (-not $done -and (Get-Date) -lt $deadline)
if (-not $done) { $task.Stop(0); throw 'The check did not finish in time' }
$result
"""

# The guest agent cannot open a file that a running check still holds open for writing. Copy-Item can, and leaves a copy to read.
COPY_OUTPUT = r"""
foreach ($name in 'stdout', 'stderr') { Copy-Item "$($in.control)\out\$name" "$($in.control)\$name" }
"""

TRACE_STOP = r"""
# Anything still running from the trial folders, wherever it was started from, is a worker that outlived the check.
# Like the Linux drain check, give exiting processes ten seconds; the trace keeps recording until then.
$deadline = (Get-Date).AddSeconds(10)
do {
  $left = @(Get-CimInstance Win32_Process | Where-Object {
    ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($in.trial + '\', 'OrdinalIgnoreCase')) -or
    ($_.CommandLine -and $_.CommandLine.IndexOf($in.trial + '\', [StringComparison]::OrdinalIgnoreCase) -ge 0) })
  if ($left.Count) { Start-Sleep -Milliseconds 500 }
} while ($left.Count -and (Get-Date) -lt $deadline)
Start-Sleep 2
# logman reports no lost events, so stop the session through ETW itself and read its counters.
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class TrialTrace {
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
  static extern uint ControlTraceW(ulong handle, string name, IntPtr properties, uint code);
  // EVENT_TRACE_PROPERTIES on x64: 120 bytes, then room for the logger and file names it fills in.
  public static long Stop(string name) {
    int size = 120 + 2 * 2048;
    IntPtr p = Marshal.AllocHGlobal(size);
    try {
      for (int i = 0; i < size; i++) Marshal.WriteByte(p, i, 0);
      Marshal.WriteInt32(p, 0, size);
      Marshal.WriteInt32(p, 44, 0x20000);
      Marshal.WriteInt32(p, 112, 120 + 2048);
      Marshal.WriteInt32(p, 116, 120);
      uint status = ControlTraceW(0, name, p, 1);
      if (status != 0) throw new Win32Exception((int)status);
      // EventsLost, LogBuffersLost and RealTimeBuffersLost.
      return (long)(uint)Marshal.ReadInt32(p, 88) + (uint)Marshal.ReadInt32(p, 96) + (uint)Marshal.ReadInt32(p, 100);
    } finally { Marshal.FreeHGlobal(p); }
  }
}
"@
$lost = [TrialTrace]::Stop($in.name)
$ids = 1, 2, 129, 1000, 1007, 1013, 1018, 1021, 3006
$filter = '*[System[(' + (($ids | ForEach-Object { "EventID=$_" }) -join ' or ') + ')]]'
$writer = [System.IO.StreamWriter]::new("$($in.control)\etw\events.jsonl", $false, [System.Text.UTF8Encoding]::new($false))
try {
  foreach ($e in Get-WinEvent -Path "$($in.control)\etw\trace.etl" -Oldest -FilterXPath $filter -ErrorAction SilentlyContinue) {
    $data = @{}
    foreach ($item in ([xml]$e.ToXml()).Event.EventData.Data) { $data[$item.Name] = $item.'#text' }
    $writer.WriteLine((ConvertTo-Json -Compress -InputObject @{ provider = $e.ProviderId.ToString(); id = $e.Id;
      pid = $e.ProcessId; time = $e.TimeCreated.ToFileTimeUtc(); data = $data }))
  }
} finally { $writer.Close() }
[pscustomobject]@{ left = $left.Count; lost = $lost } | ConvertTo-Json -Compress
"""


class Guest:
    """One round on a stopped VM: lock, revert, boot offline, run, then stop and revert whatever happened."""

    platform = 'win32'
    arch = 'x64'

    def __init__(self, launcher):
        self.launcher = Path(launcher).resolve()
        self.run_dir = self.launcher.parent / 'run'

    def __enter__(self):
        self._stack = contextlib.ExitStack()
        try:
            self._stack.enter_context(held(self.launcher))
            if not re.match(r'\S+: stopped\n', vm(self.launcher, 'status', timeout=60)):
                raise Busy('The VM is running')
            vm(self.launcher, 'revert', SNAPSHOT)
            self._stack.callback(self._restore)
            vm(self.launcher, 'start', '--headless', timeout=120)
            control = Control(self.run_dir / 'qmp.sock')
            self._stack.callback(control.close)
            disconnect(control)
            self.agent = Agent(self.run_dir / 'qga.sock', time.monotonic() + 600)
            self._stack.callback(self.agent.close)
            info = self.agent.call('guest-get-osinfo')
            version = f'{info.get("kernel-version", "")}.{info.get("kernel-release", "")}'
            if info.get('id') != 'mswindows' or info.get('machine') != 'x86_64' or not re.fullmatch(r'\d+\.\d+\.\d+', version):
                raise Unsupported('Expected a Windows x64 guest')
            self.os = 'windows-' + version
            self.guest = json.loads(self.agent.powershell(PREPARE, trial=TRIAL, control=CONTROL))
        except BaseException:
            self._stack.close()
            raise
        return self

    def _restore(self):
        try:
            vm(self.launcher, 'stop', '--force', timeout=120)
        finally:
            vm(self.launcher, 'revert', SNAPSHOT)

    def __exit__(self, *exc):
        self._stack.close()

    def listening(self, port):
        return port in self.guest['listening']

    def run(self, work, mode, port, revision):
        archive = work / 'stage.tar'
        stage(work, archive)
        with archive.open('rb') as stream:
            self.agent.write(CONTROL + '\\stage.tar', stream)
        archive.unlink()
        self.agent.powershell(UNPACK, timeout=1800, trial=TRIAL, archive=CONTROL + '\\stage.tar', sid=self.guest['sid'],
                              runtime=VC_RUNTIME.split('/')[-2] if mode in ('smoke', 'full', 'installed', 'portable', 'broad') else '')
        self.agent.write(CONTROL + '\\launch.mjs', io.BytesIO(LAUNCHER.lstrip().encode()))
        # Process starts and ends, every socket call a program makes, every name lookup, and Task Scheduler's
        # record of the process it started for the trial.
        providers = [f'{{{KERNEL_PROCESS}}} 0x10 0x4', f'{{{WINSOCK_AFD}}} 0x4 0x4',
                     f'{{{DNS_CLIENT}}} 0xffffffffffffffff 0x4', f'{{{TASK_SCHEDULER}}} 0x8000000000000000 0x4']
        self.agent.powershell(TRACE_START, control=CONTROL, name=TRACE, providers=providers)
        concurrency = os.environ.get('PACKDECK_TEST_CONCURRENCY', '')
        arguments = (f'{CONTROL}\\launch.mjs {mode} {int(port)} {revision} '
                     f'{concurrency if re.fullmatch(r"[1-9][0-9]*", concurrency) else "-"} {ROUND_SECONDS}')
        if not re.fullmatch(r'[a-z]+', mode) or not re.fullmatch(r'[0-9a-f]{40}', revision):
            raise ValueError('Unexpected round arguments')
        try:
            code = int(self.agent.powershell(RUN_TASK, timeout=ROUND_SECONDS + 300, node=NODE, arguments=arguments,
                                             trial=TRIAL, account=self.guest['account'], task=TASK, seconds=ROUND_SECONDS).strip())
        except Exception as error:
            # Reverting the guest deletes what the check wrote, so the error takes it along, with no exit code.
            try:
                error.written = subprocess.CompletedProcess([], None, *self._written())
            except Exception as unread:
                error.add_note(f'What the check had written could not be read: {unread!r}')
            raise
        stdout = self.agent.read(CONTROL + '\\out\\stdout')
        stderr = self.agent.read(CONTROL + '\\out\\stderr')
        return subprocess.CompletedProcess([], code, stdout, stderr)

    def _written(self):
        """What a check that may still be running has written to stdout and stderr."""
        # The wait may have failed because the agent's channel did, so use a new one.
        self.agent.close()
        self.agent = Agent(self.run_dir / 'qga.sock', time.monotonic() + 60)
        self._stack.callback(self.agent.close)
        self.agent.powershell(COPY_OUTPUT, timeout=120, control=CONTROL)
        return [self.agent.read(f'{CONTROL}\\{name}') for name in ('stdout', 'stderr')]

    def contained(self, attempts=None):
        """Judge the round's trace; raise unless it holds exactly the canary and every trial process ended."""
        result = json.loads(self.agent.powershell(TRACE_STOP, timeout=1800, trial=TRIAL, control=CONTROL, name=TRACE))
        lines = self.agent.read(CONTROL + '\\etw\\events.jsonl', limit=1 << 30).decode('utf-8').splitlines()
        unexpected, canary, remaining = judge(events(lines), TASK, ['localhost', '..localmachine', self.guest['computer']])
        if attempts is not None:
            for event in unexpected:
                attempts.write(json.dumps(event).encode() + b'\n')
        if result['lost']:
            raise UnexpectedAttempt('The trace lost events')
        if unexpected or not canary:
            raise UnexpectedAttempt(f'{len(unexpected)} unexpected network attempts, canary seen: {canary}')
        if remaining or result['left']:
            raise WorkerRemained('A trial process outlived the check')
