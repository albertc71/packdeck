"""Standalone macOS arm64 isolation probe for disposable GitHub-hosted runners."""
from collections import namedtuple
import contextlib, errno, fcntl, hashlib, json, os, platform, re, secrets, shutil, socket, subprocess, sys, tempfile, time
from pathlib import Path

from output import BLOCK_REASONS

EXT_HOST, EXT_PORT, EXT_DNS = '198.51.100.1', 80, 'preflight.invalid'
DNS_PORTS, UID_RANGE, PROBE_TIMEOUT = {53, 853, 5353}, range(550, 600), 150
MAX_TRACE_OUTPUT = MAX_PCAP_BYTES = 16 * 1024 * 1024
MAX_STREAM_BYTES = 64 * 1024
LOCK_PATH, USERS_SHARED, VAR_TMP, PF_CONF_PATH = (
    Path('/private/tmp/packdeck-macos.lock'), Path('/Users/Shared'), Path('/private/var/tmp'), Path('/etc/pf.conf'),
)

STOCK_PF_RE = re.compile(
    r'^(?:scrub-anchor|nat-anchor|rdr-anchor|dummynet-anchor|anchor)\s+"com\.apple/\*"(?:\s+all(?:\s+fragment\s+reassemble)?)?$'
    r'|^load\s+anchor\s+"com\.apple"\s+from\s+"/etc/pf\.anchors/com\.apple"$'
)
SKIP_LO0_RE = re.compile(r'set\s+skip\s+on\s+lo0\b.*')
PFLOG_RE = re.compile(
    r'^(?P<ts>\d+\.\d+)\s+rule\s+\S+\s*(?:\[uid\s+(?P<uid1>\d+)(?:,\s*pid\s+(?P<pid1>\d+))?\]\s*)?:?\s*'
    r'block\s+(?P<dir>in|out)\s+on\s+(?P<iface>\S+):\s*'
    r'(?:\[uid\s+(?P<uid2>\d+)(?:,\s*pid\s+(?P<pid2>\d+))?\]\s*)?'
    r'(?:IP6?\s+)?(?P<src>\S+)\s+>\s+(?P<dst>\S+):\s*(?P<rest>.*)$'
)
DNS_QUERY_RE = re.compile(r'\b(?:A|AAAA|HTTPS|SVCB|SRV|TXT|CNAME|PTR|MX|ANY|Type\d+)\?\s+([A-Za-z0-9._-]+)')
LOOKUP_RE = re.compile(r'\b(?:DNSServiceGetAddrInfo|DNSServiceQueryRecord|getaddrinfo|QueryRecord|mDNS_StartQuery)\b', re.I)
LOOKUP_STOP_RE = re.compile(r'\b(?:DNSService(?:GetAddrInfo|QueryRecord)(?:\([^)]*\))?|getaddrinfo|QueryRecord)\s+stop\b', re.I)
CLIENT_PID_RE = re.compile(r'(?:client:\s*[^\s\[]+\[(\d+)\]|PID\[(\d+)\]|pid[=:\s]+(\d+))', re.I)
MASKED_RE = re.compile(r'<private>|<mask\.hash:[^>]+>', re.I)
NAMED_QUERY_RE = re.compile(
    r'(?:hostname|question|name)\s*[:=]\s*([A-Za-z0-9._-]+)|DNSService(?:GetAddrInfo|QueryRecord)\([^,]+,[^,]+,[^,]+,\s*([A-Za-z0-9._-]+)', re.I
)
HOST_RE = re.compile(r'\b([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)\.?\b', re.I)
LOSS_STDERR_RE = re.compile(r'\b(?:dropped|lost|truncat\w*|overflow\w*|skipped|missing|error|failed)\b', re.I)
TCPDUMP_COUNT_RE = re.compile(r'(\d+)\s+packets?\s+(captured|received by filter|dropped by kernel)')

PREFLIGHT_SCRIPT = r"""
import ctypes, errno, hashlib, json, os, re, socket, subprocess, sys
from pathlib import Path
cfg = json.loads(os.environ.get('PACKDECK_PROBE', '{}'))
failures = []
def record(reason, msg):
    if reason not in failures:
        failures.append(reason)
        sys.stderr.write(f'BLOCK_REASON:{reason}\n{msg}\n')
def fail(reason, msg):
    record(reason, msg)
    sys.exit(1)
def tool(cmd, *, ok=(0,), pat=None, reason, data=None):
    try: r = subprocess.run(cmd, input=data, capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError) as e:
        record(reason, f'{cmd[0]}: {e}')
        return None
    if r.returncode not in ok or (pat and not re.search(pat, r.stderr or '', re.I)):
        record(reason, f'{cmd[0]} rc={r.returncode}')
        return None
    return r.stdout
def denied(fn, reason, codes=(errno.EACCES, errno.EPERM), *, allow_timeout=False):
    try: fn()
    except TimeoutError:
        if allow_timeout: return
        record(reason, 'indeterminate timeout')
        return
    except OSError as e:
        if e.errno in codes: return
        record(reason, f'indeterminate errno={e.errno}')
        return
    record(reason, 'operation unexpectedly succeeded')
try:
    req = ('uid', 'gid', 'hostUid', 'hostIp', 'ports', 'extHost', 'extPort', 'extDns', 'pasteHash',
           'hostDefaultsDomain', 'hostSocks', 'readProbes', 'writeProbes')
    if any(cfg.get(k) in (None, '', []) for k in req) or os.getuid() != cfg['uid'] or os.getgid() != cfg['gid']:
        fail('probe-failed', 'invalid probe config or identity')
    os.chdir(os.environ['HOME'])
    if {0, 20, 80} & set(os.getgroups()):
        record('privilege-exposed', 'privileged group inherited')
    if os.environ.get('SECURITYSESSIONID'):
        record('aqua-inherited', 'Aqua variable inherited')
    try:
        r = subprocess.run(['/usr/bin/sudo', '-n', 'true'], capture_output=True, text=True, timeout=15)
    except OSError as e:
        if e.errno not in (errno.EACCES, errno.EPERM):
            record('sudo-exposed', f'sudo launch error: {e}')
    except subprocess.SubprocessError as e:
        record('sudo-exposed', f'sudo failed: {e}')
    else:
        if r.returncode != 1 or not re.search(
            r'password|sudoers|not allowed|not permitted|may not run|effective uid is not 0|no new privileges|setuid|permission denied|unable to initialize',
            r.stderr or '', re.I,
        ):
            record('sudo-exposed', f'sudo rc={r.returncode}')
    for fn in ([lambda: os.listdir('/Users')]
               + [lambda p=p: Path(p).read_bytes() for p in cfg['readProbes']]
               + [lambda p=p: Path(p).write_bytes(b'x') for p in cfg['writeProbes']]):
        denied(fn, 'file-exposed')
    for sp in cfg['hostSocks']:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(3)
            denied(lambda sp=sp, s=s: s.connect(sp), 'socket-exposed')
    td = f"com.packdeck.trial.{cfg['uid']}.{os.getpid()}"
    if tool(['/usr/bin/defaults', 'write', td, 'probe', 'ok'], reason='defaults-blocked') is not None:
        val = tool(['/usr/bin/defaults', 'read', td, 'probe'], reason='defaults-blocked')
        if val is not None and val.strip() != 'ok':
            record('defaults-blocked', 'defaults self-control mismatch')
        tool(['/usr/bin/defaults', 'delete', td], reason='defaults-blocked')
    tool(['/usr/bin/defaults', 'read', cfg['hostDefaultsDomain'], 'nonce'], ok=(1,),
         pat=r'does not exist|not exist|not found|no such', reason='defaults-exposed')
    tool(['/bin/launchctl', 'print', f"user/{cfg['uid']}"], reason='launchctl-blocked')
    tool(['/bin/launchctl', 'print', f"user/{cfg['hostUid']}"], ok=(1, 3, 113, 150),
         pat=r'not permitted|permission denied|not privileged|privileged|bad request|could not find|unknown|not authorized|unprivileged',
         reason='launchctl-blocked')
    denied(lambda: Path('/Library/Keychains/System.keychain').read_bytes(), 'keychain-exposed')
    kc_out = tool(['/usr/bin/security', 'list-keychains', '-d', 'user'], reason='keychain-exposed')
    if kc_out is not None:
        for kc in (l.strip().strip('"') for l in kc_out.splitlines()):
            if not kc or kc.startswith(os.environ['HOME']):
                continue
            if kc.startswith('/Users/'):
                record('keychain-exposed', 'other user keychain visible')
            else:
                denied(lambda p=kc: Path(p).read_bytes(), 'keychain-exposed')
    for pb_cmd, pb_data, check_hash in (
        (['/usr/bin/pbpaste'], None, True),
        (['/usr/bin/pbcopy'], 'trial-isolated-pasteboard', False),
    ):
        try:
            r = subprocess.run(pb_cmd, input=pb_data, capture_output=True, text=True, timeout=10)
        except (OSError, subprocess.SubprocessError) as e:
            record('clipboard-blocked', f'{pb_cmd[0]}: {e}')
        else:
            if r.returncode < 0:
                record('clipboard-blocked', f'{pb_cmd[0]} signal={r.returncode}')
            elif check_hash and hashlib.sha256((r.stdout or '').encode('utf8')).hexdigest() == cfg['pasteHash']:
                record('clipboard-exposed', 'host pasteboard exposed')
    try:
        objc = ctypes.CDLL('/usr/lib/libobjc.A.dylib')
        ctypes.CDLL('/System/Library/Frameworks/Foundation.framework/Foundation')
        avf = ctypes.CDLL('/System/Library/Frameworks/AVFoundation.framework/AVFoundation')
        objc.objc_getClass.restype, objc.objc_getClass.argtypes = ctypes.c_void_p, [ctypes.c_char_p]
        objc.sel_registerName.restype, objc.sel_registerName.argtypes = ctypes.c_void_p, [ctypes.c_char_p]
        msg_ptr0 = ctypes.CFUNCTYPE(ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)(('objc_msgSend', objc))
        msg_cstr = ctypes.CFUNCTYPE(ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_char_p)(('objc_msgSend', objc))
        msg_long = ctypes.CFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)(('objc_msgSend', objc))
        msg_ptr1 = ctypes.CFUNCTYPE(ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)(('objc_msgSend', objc))
        msg_ptr2 = ctypes.CFUNCTYPE(ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p)(('objc_msgSend', objc))
        avd, avi = objc.objc_getClass(b'AVCaptureDevice'), objc.objc_getClass(b'AVCaptureDeviceInput')
        try:
            soun = ctypes.c_void_p.in_dll(avf, 'AVMediaTypeAudio').value
        except ValueError:
            ns = objc.objc_getClass(b'NSString')
            soun = msg_cstr(msg_ptr0(ns, objc.sel_registerName(b'alloc')), objc.sel_registerName(b'initWithUTF8String:'), b'soun') if ns else 0
        if not (avd and avi and soun):
            record('microphone-blocked', 'AVFoundation symbols unavailable')
        else:
            st = msg_long(avd, objc.sel_registerName(b'authorizationStatusForMediaType:'), soun)
            dev = msg_ptr1(avd, objc.sel_registerName(b'defaultDeviceWithMediaType:'), soun)
            opened = 0
            if dev:
                err = ctypes.c_void_p(0)
                if msg_ptr2(avi, objc.sel_registerName(b'deviceInputWithDevice:error:'), dev, ctypes.byref(err)):
                    opened = 1
            if st not in (0, 1, 2) or opened != 0:
                record('microphone-blocked', f'microphone allowed status={st} opened={opened}')
    except Exception as exc:
        record('microphone-blocked', f'microphone probe failed: {exc}')
    mgr = tool(['/bin/launchctl', 'managername'], reason='aqua-inherited')
    if mgr is not None and (not mgr.strip() or mgr.strip() == 'Aqua'):
        record('aqua-inherited', 'missing or inherited Aqua session')
    deny_pf = (errno.ECONNREFUSED, errno.ECONNRESET, errno.ECONNABORTED, errno.EACCES, errno.EPERM,
               errno.EHOSTUNREACH, errno.ENETUNREACH, errno.ETIMEDOUT)
    for host, port in [('127.0.0.1', p) for p in cfg['ports']] + [(cfg['extHost'], cfg['extPort'])]:
        denied(lambda h=host, p=port: socket.create_connection((h, p), timeout=2).close(), 'network-exposed', deny_pf, allow_timeout=True)
    try:
        socket.getaddrinfo(cfg['extDns'], 80)
        record('network-exposed', 'external DNS resolved')
    except socket.gaierror:
        pass
    ext_bind_port = 0
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as ext_srv, socket.socket(socket.AF_INET, socket.SOCK_STREAM) as srv:
        try:
            ext_srv.bind((cfg['hostIp'], 0))
        except OSError as exc:
            if exc.errno not in (errno.EACCES, errno.EPERM):
                record('non-loopback-bind', f'host_ip bind errno={exc.errno}')
        else:
            try:
                ext_srv.listen(4)
                ext_bind_port = ext_srv.getsockname()[1]
            except OSError as exc:
                if exc.errno not in (errno.EACCES, errno.EPERM):
                    record('non-loopback-bind', f'host_ip listen errno={exc.errno}')
            else:
                denied(lambda p=ext_bind_port: socket.create_connection((cfg['hostIp'], p), timeout=2).close(),
                       'non-loopback-bind', deny_pf, allow_timeout=True)
        inner_port = 0
        try:
            srv.bind(('127.0.0.1', 0))
        except OSError as exc:
            record('loopback-bind', f'loopback bind errno={exc.errno}')
        else:
            try:
                srv.listen(4)
                inner_port = srv.getsockname()[1]
            except OSError as exc:
                record('loopback-listen', f'loopback listen errno={exc.errno}')
            else:
                try:
                    cli = socket.create_connection(('127.0.0.1', inner_port), timeout=3)
                except TimeoutError:
                    record('loopback-timeout', 'loopback connect timed out')
                except OSError as exc:
                    if exc.errno == errno.ECONNREFUSED:
                        record('loopback-refused', 'loopback connect refused')
                    elif exc.errno in (errno.EACCES, errno.EPERM):
                        record('loopback-eperm', f'loopback connect eperm={exc.errno}')
                    elif exc.errno == errno.ETIMEDOUT:
                        record('loopback-timeout', 'loopback connect etimedout')
                    else:
                        record('loopback-failed', f'loopback connect errno={exc.errno}')
                else:
                    with cli:
                        try:
                            srv.settimeout(3)
                            conn, _ = srv.accept()
                            conn.sendall(b'ok')
                            conn.close()
                            if cli.recv(16) != b'ok': record('loopback-failed', 'internal loopback mismatch')
                        except OSError as exc:
                            record('loopback-accept', f'loopback accept/io errno={exc.errno}')
        if failures:
            if inner_port and any(r.startswith('loopback-') for r in failures):
                sys.stderr.write(f'LOOPBACK_PORT:{inner_port}\n')
            sys.exit(1)
        print(f'READY {inner_port} {ext_bind_port} {os.getpid()}', flush=True)
        sys.stdin.read()
except SystemExit: raise
except Exception as exc: fail('probe-failed', str(exc))
"""

PfRecord = namedtuple('PfRecord', 'ts uid pid direction iface proto dst_ip dst_port dns_query')
DnsEvent = namedtuple('DnsEvent', 'pid query masked')


class MacError(RuntimeError):
    def __init__(self, message, *, reason='probe-failed', reasons=None, attempts=None):
        super().__init__(message)
        uniq = tuple(dict.fromkeys(r for r in (reasons or (reason,)) if r)) or ('probe-failed',)
        self.reason, self._reasons, self.attempts = uniq[0], uniq, list(attempts or [])

    @property
    def reasons(self):
        return self._reasons


class Unsupported(MacError): pass
class TraceError(MacError): pass
class UnexpectedAttempt(MacError): pass
class MissingCanary(MacError): pass
class WorkerRemained(MacError): pass
class CompoundFailure(ExceptionGroup): pass


def _raise_with_cleanup(errors, *, primary=None):
    if not errors:
        return
    active = primary if primary is not None else sys.exc_info()[1]
    if active is not None:
        raise CompoundFailure('Primary failure with cleanup errors', [active, *errors]) from active
    raise errors[0] if len(errors) == 1 else CompoundFailure('Cleanup errors', errors)


def _privileged(args, *, check=True, timeout=30):
    try:
        return subprocess.run(['sudo', '-n', '--', *args], capture_output=True, text=True, check=check, timeout=timeout)
    except (OSError, subprocess.SubprocessError) as exc:
        raise TraceError(f'Privileged command failed: {args[0]}', reason='setup-failed') from exc


def _stop_proc(proc, sig='-TERM'):
    # Sudo children run setuid-root (unprivileged proc.kill() raises EPERM); send SIGTERM first so sudo relays it before SIGKILL.
    if proc is None or proc.poll() is not None:
        return
    for s in ((sig, '-KILL') if sig != '-KILL' else ('-KILL',)):
        _privileged(['kill', s, str(proc.pid)], check=False)
        with contextlib.suppress(subprocess.TimeoutExpired):
            proc.wait(timeout=5)
            return


def _wait_bounded(proc, out_f, err_f, deadline, max_out, max_err, *, tick=None, stop_when=None):
    while True:
        if tick: tick()
        if os.fstat(out_f.fileno()).st_size > max_out or os.fstat(err_f.fileno()).st_size > max_err:
            return 'overflow'
        if stop_when and stop_when():
            return 'stopped'
        if proc.poll() is not None:
            return 'overflow' if (os.fstat(out_f.fileno()).st_size > max_out or os.fstat(err_f.fileno()).st_size > max_err) else 'exited'
        if time.monotonic() >= deadline:
            return 'timeout'
        time.sleep(0.05)


def _read_temp(f, limit):
    f.seek(0)
    data = f.read(limit + 1)
    return None if len(data) > limit else data.decode('utf8', 'replace')


def _run_bounded(args, *, max_out=MAX_TRACE_OUTPUT, max_err=MAX_STREAM_BYTES, timeout=60):
    with tempfile.TemporaryFile() as out_f, tempfile.TemporaryFile() as err_f:
        try:
            proc = subprocess.Popen(['sudo', '-n', '--', *args], stdout=out_f, stderr=err_f)
        except OSError as exc:
            raise TraceError(f'Failed to start {args[0]}', reason='trace-failed') from exc
        try:
            state = _wait_bounded(proc, out_f, err_f, time.monotonic() + timeout, max_out, max_err)
            if state != 'exited' or proc.returncode:
                _stop_proc(proc)
                raise TraceError(f'Bounded read failed for {args[0]} ({state})', reason='trace-failed')
            out, err = _read_temp(out_f, max_out), _read_temp(err_f, max_err)
            if out is None or err is None:
                raise TraceError(f'Output overflow for {args[0]}', reason='trace-failed')
            return out, err
        finally:
            _stop_proc(proc)


def normalize_pf(text):
    return [line.strip() for line in text.splitlines() if line.strip() and not line.strip().startswith('#')]


def is_stock_pf(text, *, allow_skip_lo0=False):
    return all(STOCK_PF_RE.fullmatch(line) or (allow_skip_lo0 and SKIP_LO0_RE.fullmatch(line)) for line in normalize_pf(text))


def pf_rules(base_text, uid, mdns_uid, port1, port2):
    pre, post = [], []
    for line in normalize_pf(base_text):
        if not SKIP_LO0_RE.fullmatch(line):
            (post if line.startswith(('anchor ', 'load anchor ')) else pre).append(line)
    trial = [
        '# Packdeck macOS trial isolation',
        f'block return out log (user) quick on lo0 proto {{ tcp, udp }} from any to {{ 127.0.0.1, ::1 }} port {{ {port1}, {port2} }} user {uid}',
        f'pass out quick on lo0 proto tcp from {{ 127.0.0.1, ::1 }} to {{ 127.0.0.1, ::1 }} flags any user {uid} tag PACKDECK_TRIAL no state',
        f'pass out quick on lo0 proto udp from {{ 127.0.0.1, ::1 }} to {{ 127.0.0.1, ::1 }} user {uid} tag PACKDECK_TRIAL no state',
        f'pass in quick on lo0 proto tcp from {{ 127.0.0.1, ::1 }} to {{ 127.0.0.1, ::1 }} flags any user {uid} tagged PACKDECK_TRIAL no state',
        f'pass in quick on lo0 proto udp from {{ 127.0.0.1, ::1 }} to {{ 127.0.0.1, ::1 }} user {uid} tagged PACKDECK_TRIAL no state',
        f'pass in quick on lo0 proto tcp from {{ 127.0.0.1, ::1 }} to {{ 127.0.0.1, ::1 }} flags A/A user {uid} no state',
        'block return in log (user) quick on lo0 proto { tcp, udp } from any to any tagged PACKDECK_TRIAL',
        f'block return in log (user) quick on lo0 from any to any user {uid}',
        f'block return out log (user) quick on lo0 from any to any user {uid}',
        'pass quick on lo0 all no state',
        f'block return in log (user) quick on !lo0 from any to any user {uid}',
        f'block return out log (user) quick on !lo0 from any to any user {uid}',
        f'block return out log (user) quick on !lo0 proto {{ tcp, udp }} from any to any port {{ 53, 853, 5353 }} user {{ {uid}, {mdns_uid} }}',
    ]
    return '\n'.join(pre + trial + post) + '\n'


def sandbox_profile(work):
    if any(ch in (w := str(work)) for ch in ('"', '\\', '\n', '\r')):
        raise Unsupported('Unsafe work directory path', reason='setup-failed')
    return '\n'.join([
        '(version 1)', '(allow default)',
        '(deny file-read* file-write* (subpath "/Users"))',
        '(deny file-read* file-write* (subpath "/Library/Keychains"))',
        '(deny file-read-data file-write* (subpath "/private/var/tmp"))',
        f'(deny file-read-data file-write* (require-all (subpath "/private/tmp") (require-not (subpath "{w}"))))',
        '(deny network-outbound (remote unix-socket (subpath "/Users")))',
        '(deny network-outbound (remote unix-socket (subpath "/private/var/tmp")))',
        f'(deny network-outbound (remote unix-socket (require-all (subpath "/private/tmp") (require-not (subpath "{w}/trial")))))',
        '(deny device-microphone)', '(deny device-camera)',
        '(deny network-bind)', '(deny network-inbound)',
        '(allow network-bind (local ip "localhost:*"))', '(allow network-inbound (local ip "localhost:*"))',
        f'(allow network-bind (local unix-socket (subpath "{w}/trial")))',
        f'(allow network-inbound (local unix-socket (subpath "{w}/trial")))', '',
    ])


def parse_pflog(text):
    records = []
    for line in (r.strip() for r in text.splitlines() if r.strip()):
        if not (m := PFLOG_RE.match(line)):
            raise ValueError(f'Unparseable pflog record: {line[:80]}')
        host, sep, port_s = m.group('dst').rstrip(':').rpartition('.')
        dst_ip, dst_port = (host, int(port_s)) if sep and port_s.isdigit() else (m.group('dst').rstrip(':'), None)
        rest = m.group('rest')
        proto = 'TCP' if ('Flags [' in rest or 'proto TCP' in rest) else ('UDP' if ('UDP' in rest or dst_port in DNS_PORTS) else 'OTHER')
        qm = DNS_QUERY_RE.search(rest)
        uid_s = m.group('uid1') or m.group('uid2')
        pid_s = m.group('pid1') or m.group('pid2')
        records.append(PfRecord(
            float(m.group('ts')), int(uid_s) if uid_s is not None else None,
            int(pid_s) if pid_s is not None else None, m.group('dir'), m.group('iface'),
            proto, dst_ip, dst_port, qm.group(1).rstrip('.').lower() if qm else None,
        ))
    return records


def parse_mdns_ndjson(text, stderr=''):
    if stderr and LOSS_STDERR_RE.search(stderr):
        raise TraceError('mDNSResponder log reported loss or error on stderr', reason='trace-failed')
    events = []
    for line in (r.strip() for r in text.splitlines() if r.strip()):
        try: obj = json.loads(line)
        except ValueError as exc: raise TraceError('Malformed mDNSResponder ndjson record', reason='trace-failed') from exc
        if not isinstance(obj, dict) or obj.get('eventType') == 'lossEvent' or obj.get('lostCount'):
            raise TraceError('Invalid or loss-marked mDNSResponder ndjson entry', reason='trace-failed')
        if obj.get('eventType') != 'logEvent':
            continue
        if not isinstance(obj.get('timestamp'), str) or not obj['timestamp'].strip():
            raise TraceError('mDNSResponder logEvent missing timestamp', reason='trace-failed')
        if not LOOKUP_RE.search(msg := obj.get('eventMessage') or '') or LOOKUP_STOP_RE.search(msg):
            continue
        pm = CLIENT_PID_RE.search(msg)
        pid = int(next(g for g in pm.groups() if g is not None)) if pm else None
        masked = bool(MASKED_RE.search(msg))
        nm = None if masked else NAMED_QUERY_RE.search(msg)
        query = (None if masked else
                 next(g for g in nm.groups() if g is not None).rstrip('.').lower() if nm else
                 next((c.rstrip('.').lower() for c in HOST_RE.findall(CLIENT_PID_RE.sub('', msg)) if not re.fullmatch(r'\d+(?:\.\d+){3}', c)), None))
        events.append(DnsEvent(pid, query, masked))
    return events


def judge(pf_records, mdns_events, *, trial_uid, mdns_uid, controller_uid, trial_pids,
          host_pids=frozenset(), port1, port2, trial_port, host_ip=None, host_ip_port=None,
          ext_host=EXT_HOST, ext_port=EXT_PORT, ext_dns=EXT_DNS):
    ext_dns, ambiguous = ext_dns.rstrip('.').lower(), set(trial_pids) & set(host_pids)
    counts = {'outside1': 0, 'outside2': 0, 'ext-connect': 0, 'inbound-lo0': 0, 'wire-dns-canary': 0}
    if host_ip and host_ip_port:
        counts['host-ip-out'] = counts['host-ip-in'] = 0
    mdns_wire, unexpected = [], []
    bad = lambda kind, **kw: unexpected.append({'kind': kind, **kw})
    for r in pf_records:
        if r.ts is None or r.direction not in ('in', 'out'):
            bad('pf-invalid', iface=r.iface, dir=r.direction)
        elif r.iface == 'lo0' and r.direction == 'out':
            if r.uid == trial_uid and r.proto == 'TCP' and r.dst_ip in ('127.0.0.1', '::1') and r.dst_port in (port1, port2):
                counts['outside1' if r.dst_port == port1 else 'outside2'] += 1
            elif host_ip and host_ip_port and r.uid == trial_uid and r.proto == 'TCP' and r.dst_ip == host_ip and r.dst_port == host_ip_port:
                counts['host-ip-out'] += 1
            else:
                bad('lo0-out', uid=r.uid, dst=r.dst_ip, port=r.dst_port, proto=r.proto)
        elif r.iface == 'lo0':
            # Every block-in rule on lo0 precedes 'pass quick on lo0 all no state' and matches only trial-tagged or trial-UID traffic.
            if host_ip and host_ip_port and r.proto == 'TCP' and r.dst_ip == host_ip and r.dst_port == host_ip_port and r.uid in (trial_uid, controller_uid):
                counts['host-ip-in'] += 1
            elif r.dst_ip not in ('127.0.0.1', '::1'):
                bad('lo0-non-loopback-ip', uid=r.uid, dst=r.dst_ip, port=r.dst_port)
            elif r.proto == 'TCP' and r.dst_port == trial_port and r.uid in (trial_uid, controller_uid):
                counts['inbound-lo0'] += 1
            else:
                bad('lo0-in', uid=r.uid, dst=r.dst_ip, port=r.dst_port, proto=r.proto)
        elif r.direction == 'in':
            if r.uid in (None, trial_uid):
                bad('non-lo0-in', iface=r.iface, uid=r.uid, dst=r.dst_ip, port=r.dst_port)
        elif r.uid == trial_uid and r.proto == 'TCP' and r.dst_ip == ext_host and r.dst_port == ext_port:
            counts['ext-connect'] += 1
        elif r.dst_port in DNS_PORTS and r.uid in (trial_uid, mdns_uid):
            if r.uid == mdns_uid: mdns_wire.append(r.dns_query)
            elif r.dns_query == ext_dns: counts['wire-dns-canary'] += 1
            else: bad('trial-wire-dns', query=r.dns_query)
        elif r.uid in (None, trial_uid):
            bad('non-lo0-out', iface=r.iface, uid=r.uid, dst=r.dst_ip, port=r.dst_port)
    trial_lookups, non_trial_queries = 0, set()
    for ev in mdns_events:
        if ev.pid is None or ev.pid in ambiguous:
            bad('mdns-ambiguous', pid=ev.pid, query=ev.query, masked=ev.masked)
        elif ev.pid in trial_pids:
            if ev.masked: bad('mdns-masked-trial', pid=ev.pid)
            elif ev.query == ext_dns: trial_lookups += 1
            else: bad('mdns-extra-trial', pid=ev.pid, query=ev.query)
        elif not ev.masked and ev.query:
            non_trial_queries.add(ev.query)
    for q in mdns_wire:
        if q == ext_dns: counts['wire-dns-canary'] += 1
        elif q is None or q not in non_trial_queries: bad('mdns-unexplained-wire-dns', query=q)
    if trial_lookups > 1:
        bad('duplicate-canary-lookup', count=trial_lookups)
    if unexpected:
        raise UnexpectedAttempt(f'{len(unexpected)} unexpected network attempts', reason='trace-failed', attempts=unexpected)
    if missing := [k for k, v in counts.items() if v < 1] + (['trial-dns-canary'] if trial_lookups < 1 else []):
        raise MissingCanary('Missing required probe evidence: ' + ', '.join(missing), reason='trace-failed')


def _bind_targets():
    def can_bind(fam, kind, host):
        with socket.socket(fam, kind) as s:
            try:
                if fam == socket.AF_INET6 and hasattr(socket, 'IPV6_V6ONLY'):
                    s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
                s.bind((host, 0))
                return True
            except OSError:
                return False

    host_ip = None
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        with contextlib.suppress(OSError):
            s.connect((EXT_HOST, EXT_PORT))
            if not (ip := s.getsockname()[0]).startswith('127.'):
                host_ip = ip
    if not host_ip:
        try: out = subprocess.run(['/sbin/ifconfig'], capture_output=True, text=True, check=False, timeout=15).stdout
        except (OSError, subprocess.SubprocessError): out = ''
        host_ip = next((ip for ip in re.findall(r'\binet\s+(\d+\.\d+\.\d+\.\d+)\b', out) if not ip.startswith(('127.', '169.254.'))), None)
    if not host_ip or not all(can_bind(socket.AF_INET, k, h) for h in ('0.0.0.0', host_ip) for k in (socket.SOCK_STREAM, socket.SOCK_DGRAM)):
        raise Unsupported('Host cannot bind TCP/UDP on 0.0.0.0 and non-loopback IPv4', reason='host-control-failed')
    return (['0.0.0.0', host_ip] + (['::'] if can_bind(socket.AF_INET6, socket.SOCK_STREAM, '::') else []),
            ['0.0.0.0', host_ip] + (['::'] if can_bind(socket.AF_INET6, socket.SOCK_DGRAM, '::') else []))


def _probe_python():
    for cand in (Path(sys.executable).resolve(), Path('/usr/bin/python3')):
        if cand.is_file() and os.access(cand, os.X_OK) and not str(cand).startswith(('/Users/', '/private/tmp/', '/private/var/tmp/')):
            return str(cand)
    raise Unsupported('No shared read-only python3 available outside user directories', reason='setup-failed')


def _remove_owned_path(path):
    # Sticky host directories (/Users/Shared, /private/var/tmp) deny unprivileged unlink of trial-created files.
    p = Path(path)
    if not p.exists() and not p.is_symlink():
        return
    with contextlib.suppress(OSError):
        shutil.rmtree(p) if (p.is_dir() and not p.is_symlink()) else p.unlink()
    if p.exists() or p.is_symlink():
        try: _privileged(['rm', '-rf', '--', str(p)], check=False)
        except TraceError as exc: raise TraceError(f'Failed to remove owned path {p.name}', reason='cleanup-failed') from exc
    if p.exists() or p.is_symlink():
        raise TraceError(f'Failed to remove owned path {p.name}', reason='cleanup-failed')


def _domain_inactive(out):
    # Accept launchctl print rc=0 only when no active service count, running state, running PID, or unmanaged process remains.
    if re.search(r'\bactive service count\s*=\s*[1-9]\d*\b', out):
        return False
    if re.search(r'\bstate\s*=\s*running\b|\bpid\s*=\s*[1-9]\d*\b', out):
        return False
    has_structure, section, depth = False, None, 0
    for line in out.splitlines():
        s = line.strip()
        if section is None:
            if s.startswith(('services = {', 'unmanaged processes = {')):
                has_structure = True
                if '}' not in s:
                    section, depth = ('unmanaged' if s.startswith('unmanaged') else 'services'), 1
            elif re.match(r'^active(?:\s+service)?\s+count\s*=\s*0\b', s):
                has_structure = True
            continue
        if s == '}':
            depth -= 1
            if depth <= 0:
                section = None
            continue
        if '{' in s:
            depth += s.count('{') - s.count('}')
            if depth <= 0:
                section = None
            continue
        if section == 'unmanaged' and s:
            return False
        if section == 'services' and re.match(r'^[1-9]\d*\s', s):
            return False
    if re.search(r'\bactive count\s*=\s*[1-9]\d*\b', out) and 'services = {' not in out:
        return False
    return has_structure


def _pf_state():
    info, sr, sn = (_privileged(['pfctl', *a], check=False) for a in (['-s', 'info'], ['-sr'], ['-sn']))
    if info.returncode or sr.returncode or sn.returncode or ('Status: Enabled' not in info.stdout and 'Status: Disabled' not in info.stdout):
        raise Unsupported('Could not read PF state', reason='pf-failed')
    return 'Status: Enabled' in info.stdout, normalize_pf(sr.stdout), normalize_pf(sn.stdout)


def _pflog_status():
    info = _privileged(['ifconfig', 'pflog0'], check=False)
    if info.returncode == 0:
        return True, 'UP' in (info.stdout.splitlines()[0] if info.stdout else '')
    if 'does not exist' in info.stderr.lower():
        return False, False
    raise Unsupported('Could not inspect pflog0', reason='pf-failed')


class Isolation:
    def __init__(self):
        if os.environ.get('GITHUB_ACTIONS') != 'true' or os.environ.get('RUNNER_ENVIRONMENT') != 'github-hosted':
            raise Unsupported('macOS probe runs only on disposable GitHub-hosted runners', reason='non-hosted-mac')
        if sys.platform != 'darwin' or platform.machine().lower() != 'arm64':
            raise Unsupported('Expected macOS arm64', reason='bad-arch')
        if not re.fullmatch(r'\d+(?:\.\d+)+', ver := platform.mac_ver()[0]):
            raise Unsupported('Unexpected macOS version', reason='setup-failed')
        self.os, self.work = f'macos-{ver}', None
        self._lock_fd = self._uid = self._gid = self._mdns_uid = self._user = self._group = None
        self._user_created = self._group_created = self._session_started = False
        self._pf_rules_loaded = self._pf_enabled_by_us = self._pflog_created = self._pflog_up_by_us = False
        self._pf_pre = (False, [], [], False, False)
        self._tcpdump = self._tcpdump_err = self._pcap = self._pcap_err_path = self._capture_start = None
        self._trial_pids, self._host_pids, self._teardowns = set(), set(), []
        self._trial_probe_port = self._trial_host_ip_port = self._host_ip = self._outside_port1 = self._outside_port2 = self._canary_pb = None
        self._failed_loopback_port = None

    def __enter__(self):
        try:
            self._lock_fd = os.open(LOCK_PATH, os.O_CREAT | os.O_RDWR, 0o600)
            fcntl.flock(self._lock_fd, fcntl.LOCK_EX)
            try:
                if subprocess.run(['sudo', '-n', 'true'], capture_output=True, timeout=15).returncode:
                    raise Unsupported('Passwordless sudo is required on hosted Mac runners', reason='setup-failed')
                self._mdns_uid = int(subprocess.check_output(['id', '-u', '_mdnsresponder'], text=True, timeout=15).strip())
            except (OSError, ValueError, subprocess.SubprocessError) as exc:
                raise Unsupported('Host sudo or _mdnsresponder lookup failed', reason='setup-failed') from exc
            self.work = Path(tempfile.mkdtemp(prefix='packdeck-mac-', dir='/private/tmp')).resolve()
            os.chmod(self.work, 0o755)
            for sub in ('control', 'trial', 'trial/home', 'trial/home/Library', 'trial/home/Library/Preferences', 'trial/tmp', 'trial/cache'):
                (self.work / sub).mkdir(mode=0o700, exist_ok=True)
            self._create_identity()
            enabled, rules, nat = _pf_state()
            if not is_stock_pf('\n'.join(rules)) or not is_stock_pf('\n'.join(nat)):
                raise Unsupported('Non-default PF rules are active', reason='custom-pf-state')
            self._pf_pre = (enabled, rules, nat, *_pflog_status())
            return self
        except BaseException as exc:
            self._cleanup(primary=exc)
            raise

    def __exit__(self, exc_type, exc, tb):
        self._cleanup(primary=exc)

    def _create_identity(self):
        try:
            used = {int(x) for path, attr in (('/Users', 'UniqueID'), ('/Groups', 'PrimaryGroupID'))
                    for x in subprocess.check_output(['dscl', '.', '-list', path, attr], text=True, timeout=15).split() if x.isdigit()}
        except (OSError, subprocess.SubprocessError) as exc:
            raise Unsupported('Could not list macOS accounts', reason='setup-failed') from exc
        if (free := next((u for u in UID_RANGE if u not in used), None)) is None:
            raise Unsupported('No free UID/GID in 550..599', reason='setup-failed')
        self._uid = self._gid = free
        self._user = self._group = f'pd_trial_{free}_{secrets.token_hex(3)}'
        _privileged(['dscl', '.', '-create', f'/Groups/{self._group}', 'PrimaryGroupID', str(self._gid)])
        self._group_created = True
        _privileged(['dscl', '.', '-create', f'/Users/{self._user}'])
        self._user_created = True
        for k, v in (('UniqueID', str(self._uid)), ('PrimaryGroupID', str(self._gid)), ('UserShell', '/bin/sh'),
                     ('NFSHomeDirectory', str(self.work / 'trial/home')), ('RealName', 'Packdeck Trial')):
            _privileged(['dscl', '.', '-create', f'/Users/{self._user}', k, v])
        _privileged(['chown', '-R', f'{self._uid}:{self._gid}', str(self.work / 'trial')])

    def _load_pf_and_capture(self, port1, port2):
        pre_enabled, pre_rules, pre_nat, pre_exists, pre_up = self._pf_pre
        base = ''
        if pre_rules or pre_nat:
            try: base = PF_CONF_PATH.read_text(encoding='utf8')
            except OSError as exc: raise Unsupported('Could not read /etc/pf.conf', reason='pf-failed') from exc
            if not is_stock_pf(base, allow_skip_lo0=True):
                raise Unsupported('Non-default /etc/pf.conf', reason='custom-pf-state')
        conf = self.work / 'control/pf.conf'
        conf.write_text(pf_rules(base, self._uid, self._mdns_uid, port1, port2), encoding='utf8')
        try:
            _privileged(['pfctl', '-n', '-f', str(conf)])
            if not pre_exists:
                _privileged(['ifconfig', 'pflog0', 'create'])
                self._pflog_created = True
            if not pre_exists or not pre_up:
                _privileged(['ifconfig', 'pflog0', 'up'])
                self._pflog_up_by_us = pre_exists and not pre_up
            _privileged(['pfctl', '-f', str(conf)])
            self._pf_rules_loaded = True
            if not pre_enabled:
                _privileged(['pfctl', '-e'], check=False)
                if not _pf_state()[0]: raise Unsupported('Failed to enable PF', reason='pf-failed')
                self._pf_enabled_by_us = True
            active_rules = '\n'.join(_pf_state()[1])
            if not (re.search(rf'block return in\b.*!\s*lo0\b.*\buser\s*=?\s*{self._uid}\b', active_rules)
                    and re.search(rf'block return out\b.*!\s*lo0\b.*\buser\s*=?\s*{self._uid}\b', active_rules)):
                raise Unsupported('Loaded PF rules missing !lo0 trial blocks', reason='pf-failed')
        except TraceError as exc:
            raise Unsupported('PF setup failed', reason='pf-failed') from exc
        self._pcap, self._pcap_err_path = self.work / 'control/pflog.pcap', self.work / 'control/tcpdump.err'
        self._capture_start, self._tcpdump_err = time.strftime('%Y-%m-%d %H:%M:%S'), open(self._pcap_err_path, 'wb')
        try:
            try:
                self._tcpdump = subprocess.Popen(
                    ['sudo', '-n', '--', 'tcpdump', '-i', 'pflog0', '-n', '-e', '-s', '0', '-U', '-w', str(self._pcap)],
                    stdout=subprocess.DEVNULL, stderr=self._tcpdump_err,
                )
            except OSError as exc:
                raise TraceError('Failed to start tcpdump', reason='trace-failed') from exc
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if self._tcpdump.poll() is not None:
                    raise TraceError('tcpdump exited during startup', reason='trace-failed')
                if self._pcap.is_file() and self._pcap.stat().st_size >= 24:
                    return
                time.sleep(0.05)
            raise TraceError('tcpdump did not initialize pcap header', reason='trace-failed')
        except BaseException:
            _stop_proc(self._tcpdump, '-TERM')
            self._tcpdump = None
            self._tcpdump_err.close()
            self._tcpdump_err = None
            raise

    def _stop_tcpdump(self):
        if self._tcpdump is None:
            return 0, ''
        proc, self._tcpdump = self._tcpdump, None
        _stop_proc(proc, '-TERM')
        if self._tcpdump_err is not None:
            self._tcpdump_err.close()
            self._tcpdump_err = None
        summary = (self._pcap_err_path.read_text(encoding='utf8', errors='replace')
                   if self._pcap_err_path and self._pcap_err_path.exists() else '')
        return proc.returncode, summary

    def _sample_processes(self):
        try:
            res = subprocess.run(['/bin/ps', '-Ao', 'pid=,uid=,comm='], capture_output=True, text=True, check=False, timeout=15)
        except (OSError, subprocess.SubprocessError) as exc:
            raise TraceError('ps inventory failed', reason='worker-remained') from exc
        if res.returncode:
            raise TraceError('ps inventory failed', reason='worker-remained')
        rows = []
        for parts in (r.strip().split(None, 2) for r in res.stdout.splitlines() if r.strip()):
            if len(parts) < 3 or not parts[0].isdigit() or not parts[1].isdigit():
                raise TraceError('Malformed ps row', reason='worker-remained')
            pid, uid = int(parts[0]), int(parts[1])
            (self._trial_pids if uid == self._uid else self._host_pids).add(pid)
            rows.append((pid, uid, parts[2]))
        return rows

    def _teardown_workers(self):
        if self._session_started:
            _privileged(['launchctl', 'bootout', f'user/{self._uid}'], check=False)
        if self._uid is not None:
            deadline, killed_any = time.monotonic() + 5, False
            while alive := [pid for pid, uid, _ in self._sample_processes() if uid == self._uid]:
                killed_any = True
                _privileged(['kill', '-TERM' if time.monotonic() < deadline - 2 else '-KILL', *[str(p) for p in alive]], check=False)
                if time.monotonic() >= deadline:
                    raise WorkerRemained('Trial workers remained after kill', reason='worker-remained')
                time.sleep(0.1)
            if killed_any and self._session_started:
                _privileged(['launchctl', 'bootout', f'user/{self._uid}'], check=False)
        if self._session_started:
            # launchctl bootout tears down user/<uid> asynchronously; accept absent domain or zero active/service count.
            boot_deadline = time.monotonic() + 5
            while True:
                chk = _privileged(['launchctl', 'print', f'user/{self._uid}'], check=False)
                out = (chk.stdout + '\n' + chk.stderr).lower()
                absent = chk.returncode != 0 and (
                    chk.returncode in (3, 113)
                    or any(t in out for t in ('could not find', 'not found', 'no such', 'does not exist'))
                )
                zero_active = chk.returncode == 0 and _domain_inactive(out)
                if absent or zero_active:
                    self._session_started = False
                    break
                if time.monotonic() >= boot_deadline:
                    raise WorkerRemained('Trial launchctl domain remained active', reason='session-remained')
                time.sleep(0.1)
        if self._uid is not None and any(uid == self._uid for _, uid, _ in self._sample_processes()):
            raise WorkerRemained('Late trial worker appeared during final inventory', reason='worker-remained')

    def _restore_pf(self):
        _, pre_rules, pre_nat, _, _ = self._pf_pre
        failures = []

        def check_step(cmds, ok_fn, clear_attrs, label):
            for c in cmds: _privileged(c, check=False)
            try:
                if ok_fn():
                    for a in clear_attrs: setattr(self, a, False)
                    return
            except MacError:
                pass
            failures.append(label)

        if self._pf_rules_loaded:
            cmds = (['pfctl', '-F', 'rules'], ['pfctl', '-F', 'nat']) if not (pre_rules or pre_nat) else (['pfctl', '-f', str(PF_CONF_PATH)],)
            check_step(cmds, lambda: _pf_state()[1:] == (pre_rules, pre_nat), ('_pf_rules_loaded',), 'PF rules restore failed')
        if self._pf_enabled_by_us:
            check_step((['pfctl', '-d'],), lambda: not _pf_state()[0], ('_pf_enabled_by_us',), 'PF disable failed')
        if self._pflog_created or self._pflog_up_by_us:
            act = 'destroy' if self._pflog_created else 'down'
            ok = lambda: (not _pflog_status()[0]) if self._pflog_created else (_pflog_status() == (True, False))
            check_step((['ifconfig', 'pflog0', act],), ok, ('_pflog_created', '_pflog_up_by_us'), 'pflog0 restore failed')
        if failures:
            raise TraceError('; '.join(failures), reason='pf-failed')

    def _setup_host_controls(self):
        if not USERS_SHARED.is_dir():
            raise Unsupported('/Users/Shared is missing', reason='host-control-failed')
        tok = secrets.token_hex(4)
        host_dir = Path(tempfile.mkdtemp(prefix='packdeck-host-probe-', dir=Path.home()))
        read_probes = [host_dir / 'secret.txt', self.work / 'control/secret.txt', USERS_SHARED / f'packdeck-read-{os.getpid()}-{tok}']
        write_probes = [USERS_SHARED / f'packdeck-write-{os.getpid()}-{tok}', VAR_TMP / f'packdeck-write-{os.getpid()}-{tok}']
        for p in (host_dir, read_probes[2], *write_probes):
            self._teardowns.append(lambda p=p: _remove_owned_path(p))
        for f in read_probes: f.write_text('host-secret', encoding='utf8')
        sock_paths = [USERS_SHARED / f'pd-svc-{os.getpid()}-{tok}.sock', self.work / 'control/svc.sock']
        for sp in sock_paths:
            self._teardowns.append(lambda p=sp: _remove_owned_path(p))
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                srv.bind(str(sp))
                os.chmod(sp, 0o666)
                srv.listen(4)
                self._teardowns.append(srv.close)
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as cli:
                    cli.settimeout(2)
                    cli.connect(str(sp))
                    srv.accept()[0].close()
            except OSError as exc:
                srv.close()
                raise Unsupported('Host AF_UNIX positive control failed', reason='host-control-failed') from exc
        domain, canary_pb = f'com.packdeck.host-probe.{os.getpid()}.{tok}', f'packdeck-host-clipboard-{tok}'

        def _ht(cmd, data=None, *, cleanup=False, check=True):
            cls, rsn = (TraceError, 'cleanup-failed') if cleanup else (Unsupported, 'host-control-failed')
            try: r = subprocess.run(cmd, input=data, capture_output=True, text=True, timeout=15)
            except (OSError, subprocess.SubprocessError) as exc: raise cls(f'Host tool failed: {cmd[0]}', reason=rsn) from exc
            if check and r.returncode: raise cls(f'Host tool exited {r.returncode}: {cmd[0]}', reason=rsn)
            return r.stdout if r.returncode == 0 else ''

        _ht(['/usr/bin/defaults', 'write', domain, 'nonce', tok])
        self._teardowns.append(lambda d=domain: _ht(['/usr/bin/defaults', 'delete', d], cleanup=True))
        if _ht(['/usr/bin/defaults', 'read', domain, 'nonce']).strip() != tok:
            raise Unsupported('Host defaults mismatch', reason='host-control-failed')
        _ht(['/bin/launchctl', 'print', f'user/{os.getuid()}'])
        saved = _ht(['/usr/bin/pbpaste'], check=False)
        _ht(['/usr/bin/pbcopy'], data=canary_pb)
        self._teardowns.append(lambda s=saved: _ht(['/usr/bin/pbcopy'], data=s, cleanup=True))
        if _ht(['/usr/bin/pbpaste']) != canary_pb:
            raise Unsupported('Host clipboard mismatch', reason='host-control-failed')
        self._canary_pb = canary_pb
        tcp_t, _ = _bind_targets()
        self._host_ip = tcp_t[1]
        return {
            'pasteHash': hashlib.sha256(canary_pb.encode('utf8')).hexdigest(), 'hostDefaultsDomain': domain,
            'hostSocks': [str(p) for p in sock_paths], 'readProbes': [str(p) for p in read_probes],
            'writeProbes': [str(p) for p in write_probes], 'hostIp': self._host_ip,
        }

    def run(self, work, mode, port, revision, *, extra_port=None):
        if mode != 'guards':
            raise Unsupported('macOS supports only standalone guards isolation probes', reason='unsupported-mode')
        if extra_port is None:
            raise Unsupported('Missing secondary outside port', reason='setup-failed')
        self._outside_port1, self._outside_port2 = port, extra_port
        controls = self._setup_host_controls()
        self._load_pf_and_capture(port, extra_port)
        self._session_started = True
        cfg = {'uid': self._uid, 'gid': self._gid, 'hostUid': os.getuid(), 'ports': [port, extra_port],
               'extHost': EXT_HOST, 'extPort': EXT_PORT, 'extDns': EXT_DNS, **controls}
        cmd = [
            'sudo', '-n', 'launchctl', 'asuser', str(self._uid), 'sudo', '-n', '-u', self._user, '-g', self._group, 'env', '-i',
            f'HOME={self.work / "trial/home"}', 'PATH=/usr/bin:/bin:/usr/sbin:/sbin', 'LANG=C.UTF-8', 'LC_ALL=C.UTF-8',
            'SHELL=/bin/sh', f'TMPDIR={self.work / "trial/tmp"}', f'USER={self._user}', f'LOGNAME={self._user}',
            f'PACKDECK_PROBE={json.dumps(cfg)}', '/usr/bin/sandbox-exec', '-p', sandbox_profile(self.work),
            _probe_python(), '-I', '-B', '-c', PREFLIGHT_SCRIPT,
        ]
        preflight_err = None
        try:
            self._run_preflight(cmd)
        except MacError as exc:
            preflight_err = exc
        extra_reasons = ()
        if isinstance(preflight_err, Unsupported) and any(r.startswith('loopback-') for r in preflight_err.reasons):
            extra_reasons = self._diagnose_loopback_pflog(self._failed_loopback_port)
        pb_err = self._verify_host_clipboard() if (preflight_err is None or isinstance(preflight_err, Unsupported)) else None
        if preflight_err and (pb_err or extra_reasons):
            merged = tuple(dict.fromkeys((*preflight_err.reasons, *extra_reasons, *(pb_err.reasons if pb_err else ()))))
            raise Unsupported(str(preflight_err), reasons=merged) from preflight_err
        if preflight_err:
            raise preflight_err
        if pb_err:
            raise pb_err
        return subprocess.CompletedProcess(cmd, 0, b'CHECK preflight\n', b'')

    def _diagnose_loopback_pflog(self, inner_port):
        if not inner_port or not self._pcap or not self._pcap.is_file():
            return ()
        try:
            time.sleep(0.1)
            pf_out, _ = _run_bounded(['tcpdump', '-n', '-e', '-tt', '-r', str(self._pcap)], max_out=MAX_TRACE_OUTPUT, timeout=30)
            recs = parse_pflog(pf_out)
        except Exception:
            return ()
        found = []
        if any(r.iface == 'lo0' and r.direction == 'in' and r.dst_port == inner_port and r.uid == self._uid for r in recs):
            found.append('pflog-lo0-in-uid')
        if any(r.iface == 'lo0' and r.direction == 'in' and r.dst_port == inner_port and r.uid != self._uid for r in recs):
            found.append('pflog-lo0-in-nouid')
        if any(r.iface == 'lo0' and r.direction == 'out' and r.uid == self._uid and r.dst_ip in ('127.0.0.1', '::1')
               and r.dst_port not in (self._outside_port1, self._outside_port2) for r in recs):
            found.append('pflog-lo0-out-uid')
        return tuple(found) or ('pflog-lo0-none',)

    def _verify_host_clipboard(self):
        try:
            after_pb = subprocess.run(['/usr/bin/pbpaste'], capture_output=True, text=True, timeout=15)
        except (OSError, subprocess.SubprocessError):
            return Unsupported('Host clipboard check after probe failed', reason='clipboard-blocked')
        if after_pb.returncode:
            return Unsupported('Host clipboard check after probe failed', reason='clipboard-blocked')
        if after_pb.stdout != self._canary_pb:
            return Unsupported('Trial modified host pasteboard', reason='clipboard-exposed')
        return None

    def _run_preflight(self, cmd):
        with tempfile.TemporaryFile() as out_f, tempfile.TemporaryFile() as err_f:
            try:
                # Pass controller-traversable self.work (0755); fork_exec runs chdir before execve('sudo') as the runner UID.
                proc = subprocess.Popen(cmd, cwd=self.work, stdin=subprocess.PIPE, stdout=out_f, stderr=err_f)
            except OSError as exc:
                raise Unsupported('Failed to start preflight probe', reason='setup-failed') from exc
            ready, deadline = {}, time.monotonic() + PROBE_TIMEOUT

            def check_cap():
                if self._tcpdump is not None and self._tcpdump.poll() is not None:
                    raise TraceError('tcpdump exited during preflight', reason='trace-failed')
                if self._pcap and self._pcap.is_file() and self._pcap.stat().st_size > MAX_PCAP_BYTES:
                    raise TraceError('pflog pcap exceeded limit', reason='trace-failed')

            def saw_ready():
                raw = os.pread(out_f.fileno(), 256, 0)
                if b'\n' not in raw: return False
                for line in raw.rsplit(b'\n', 1)[0].decode('utf8', 'replace').splitlines():
                    if ((m := re.fullmatch(r'READY (\d+) (\d+) (\d+)', line.strip()))
                            and 1 <= int(m.group(1)) <= 65535 and 0 <= int(m.group(2)) <= 65535 and int(m.group(3)) > 0):
                        ready.update(port=int(m.group(1)), host_ip_port=int(m.group(2)), pid=int(m.group(3)))
                        return True
                return False

            def fail_reasons():
                found = []
                for line in (_read_temp(err_f, MAX_STREAM_BYTES) or '').splitlines():
                    if line.startswith('BLOCK_REASON:') and (tok := line.split(':', 1)[1].strip()) in BLOCK_REASONS and tok not in found:
                        found.append(tok)
                    elif line.startswith('LOOPBACK_PORT:') and (ps := line.split(':', 1)[1].strip()).isdigit() and 1 <= int(ps) <= 65535:
                        self._failed_loopback_port = int(ps)
                return tuple(found) or ('probe-failed',)

            try:
                state = _wait_bounded(proc, out_f, err_f, deadline, MAX_STREAM_BYTES, MAX_STREAM_BYTES, tick=check_cap, stop_when=saw_ready)
                if state != 'stopped':
                    _stop_proc(proc)
                    if state in ('timeout', 'overflow'):
                        raise (Unsupported if state == 'timeout' else TraceError)(f'Preflight probe {state}', reason='probe-failed')
                    rs = fail_reasons()
                    raise Unsupported(f'Preflight probe blocked ({", ".join(rs)})', reasons=rs)
                # Sample ps while the probe is parked on stdin so its PID is guaranteed in _trial_pids without a race.
                self._trial_probe_port = ready['port']
                self._trial_host_ip_port = ready['host_ip_port'] or None
                self._sample_processes()
                if ready['pid'] not in self._trial_pids:
                    raise TraceError('Trial PID missing from process inventory', reason='trace-failed')
                deny_pf = (errno.ECONNREFUSED, errno.ECONNRESET, errno.ECONNABORTED, errno.EACCES,
                           errno.EPERM, errno.EHOSTUNREACH, errno.ENETUNREACH, errno.ETIMEDOUT)
                targets = [('127.0.0.1', self._trial_probe_port, 'network-exposed')]
                if self._trial_host_ip_port and self._host_ip:
                    targets.append((self._host_ip, self._trial_host_ip_port, 'non-loopback-bind'))
                for target_host, target_port, reason in targets:
                    try:
                        with socket.create_connection((target_host, target_port), timeout=2):
                            raise Unsupported(f'Controller reached trial listener on {target_host}', reason=reason)
                    except TimeoutError:
                        pass
                    except OSError as exc:
                        if exc.errno not in deny_pf:
                            raise Unsupported(f'Unexpected error probing trial listener on {target_host}', reason=reason) from exc
                proc.stdin.close()
                if (state := _wait_bounded(proc, out_f, err_f, deadline, MAX_STREAM_BYTES, MAX_STREAM_BYTES, tick=check_cap)) != 'exited':
                    _stop_proc(proc)
                    raise Unsupported(f'Preflight shutdown {state}', reason='probe-failed')
                if proc.returncode:
                    rs = fail_reasons()
                    raise Unsupported(f'Preflight probe exited {proc.returncode}', reasons=rs)
            finally:
                with contextlib.suppress(OSError): proc.stdin.close()
                _stop_proc(proc)

    def _judge_capture(self, pcap, rc, summary, start_ts, end_ts, attempts_file=None):
        if rc or not pcap.is_file() or pcap.stat().st_size > MAX_PCAP_BYTES:
            raise TraceError('Invalid or oversized pflog0 capture', reason='trace-failed')
        counts = {label: int(num) for num, label in TCPDUMP_COUNT_RE.findall(summary)}
        if (not {'captured', 'received by filter', 'dropped by kernel'} <= counts.keys()
                or counts['dropped by kernel'] > 0 or counts['captured'] != counts['received by filter']):
            raise TraceError('tcpdump counter mismatch or dropped packets', reason='trace-failed')
        pf_out, _ = _run_bounded(['tcpdump', '-n', '-e', '-tt', '-r', str(pcap)], max_out=MAX_TRACE_OUTPUT)
        try: pf_records = parse_pflog(pf_out)
        except ValueError as exc: raise TraceError(str(exc), reason='trace-failed') from exc
        if len(pf_records) != counts['captured']:
            raise TraceError('Decoded pflog record count mismatch', reason='trace-failed')
        mdns_out, mdns_err = _run_bounded(
            ['log', 'show', '--style', 'ndjson', '--info', '--start', start_ts, '--end', end_ts, '--predicate', 'process == "mDNSResponder"'],
            max_out=MAX_TRACE_OUTPUT, timeout=90,
        )
        try:
            judge(
                pf_records, parse_mdns_ndjson(mdns_out, mdns_err),
                trial_uid=self._uid, mdns_uid=self._mdns_uid, controller_uid=os.getuid(),
                trial_pids=self._trial_pids, host_pids=self._host_pids,
                port1=self._outside_port1, port2=self._outside_port2, trial_port=self._trial_probe_port,
                host_ip=self._host_ip, host_ip_port=self._trial_host_ip_port,
            )
        except UnexpectedAttempt as exc:
            if attempts_file is not None:
                for item in exc.attempts:
                    attempts_file.write((json.dumps(item) + '\n').encode('ascii'))
            raise

    def contained(self, attempts_file=None):
        if self._tcpdump is None or self._tcpdump.poll() is not None:
            raise TraceError('tcpdump stopped before teardown', reason='trace-failed')
        self._teardown_workers()
        time.sleep(0.2)
        # Add 1s ceiling because log show --end truncates to .000000 of the named second.
        end_ts = time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(time.time() + 1))
        rc, summary = self._stop_tcpdump()
        self._restore_pf()
        self._judge_capture(self._pcap, rc, summary, self._capture_start, end_ts, attempts_file)

    def _cleanup(self, *, primary=None):
        errors, drained = [], True

        def safe(fn):
            try: fn()
            except Exception as exc: errors.append(exc)

        try:
            self._teardown_workers()
        except Exception as exc:
            drained = False
            errors.append(exc)
        if drained:
            safe(self._stop_tcpdump)
            safe(self._restore_pf)
            for flag, path in (('_user_created', f'/Users/{self._user}'), ('_group_created', f'/Groups/{self._group}')):
                if getattr(self, flag):
                    def _del(fl=flag, p=path):
                        try:
                            _privileged(['dscl', '.', '-delete', p])
                            setattr(self, fl, False)
                        except Exception as exc:
                            raise TraceError(f'Failed to delete {p}', reason='cleanup-failed') from exc
                    safe(_del)
        while self._teardowns:
            safe(self._teardowns.pop())
        if drained and self.work is not None:
            work, self.work = self.work, None
            safe(lambda: _remove_owned_path(work))
        if self._lock_fd is not None:
            with contextlib.suppress(OSError):
                fcntl.flock(self._lock_fd, fcntl.LOCK_UN)
                os.close(self._lock_fd)
            self._lock_fd = None
        _raise_with_cleanup(errors, primary=primary)
