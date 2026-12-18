"""The only subprocess records allowed into local and public summaries."""
import json
import re

STAGES = ('containment login-path preflight guards npm git rustc cargo worker root-install desktop-install root icons ui e2e build build-runner '
          'source-journey package-journey package-integrity dist cleanup mount copy eject install compare-deb').split()
EVENTS = set(STAGES + 'unpacked-only linked enabled reopened restored preserved quit decoys-intact workers-drained complete'.split())
REASONS = {'separate-fuses', 'source-only', 'volume-case', 'volume-birthtime', 'mac-acl', 'disconnected',
           'windows-job', 'posix-group', 'windows', 'windows-or-mac', 'posix', 'linux-only', 'links'}
BLOCK_REASONS = {
    'non-hosted-mac', 'bad-arch', 'unsupported-mode', 'no-sudo', 'bad-macos-version', 'no-free-uid',
    'admin-group', 'identity-setup-failed', 'node-stage-failed', 'launchctl-session', 'baseline-process',
    'pf-snapshot-failed', 'custom-pf-state', 'pf-enable-failed', 'pf-rules-invalid', 'tcpdump-failed',
    'missing-users-shared', 'host-service-failed', 'host-defaults-failed', 'host-launchd-failed',
    'pbcopy-failed', 'sudo-allowed', 'users-dir-exposed', 'shared-file-exposed', 'shared-write-exposed',
    'host-service-exposed', 'host-defaults-exposed', 'host-defaults-indeterminate',
    'host-launchd-exposed', 'host-launchd-indeterminate', 'keychain-exposed',
    'pbpaste-indeterminate', 'clipboard-exposed', 'microphone-indeterminate', 'aqua-session',
    'outside-port-reachable', 'external-connect-allowed', 'external-dns-resolved',
    'non-loopback-bind-allowed', 'non-loopback-bind-indeterminate', 'loopback-bind-failed',
    'host-to-trial-reachable', 'preflight-timeout', 'preflight-failed',
    'pflog-dropped', 'pflog-mismatch', 'trace-decode-failed', 'mdns-log-incomplete',
    'masked-lookup', 'unexpected-attempt', 'missing-canary', 'ps-inventory-failed',
    'worker-remained', 'pf-restore-failed', 'cleanup-failed', 'target-drift',
}


def checked(line):
    if not line.startswith('CHECK ') or not line.isascii() or len(line) > 512:
        raise ValueError('Invalid summary record')
    event = line[6:]
    word, _, stage = event.partition(' ')
    if event in EVENTS or (word in ('failed', 'timeout') and stage in STAGES):
        return line
    if event.startswith('blocked ') and event[8:] in BLOCK_REASONS:
        return line
    if re.fullmatch(r'(content|cargo-lock|worker-binary|worker-client|deb-built-only|candidate (AppImage|deb|exe|dmg)|unpacked) [0-9a-f]{64}', event):
        return line
    if re.fullmatch(r'(npm|git|rustc|cargo|contained (linux|win32) x64 v) ?\d{1,3}\.\d{1,3}\.\d{1,3}|Electron \d{1,3}\.\d{1,3}\.\d{1,3} display=(Xvfb|Windows)|fuses 6', event):
        return line
    if re.fullmatch(r'OS (((ubuntu|debian|fedora|arch|omarchy)-(rolling|[0-9.]{1,16})|windows-[0-9.]{1,16}) x64|macos-[0-9.]{1,16} arm64)', event):
        return line
    totals = re.fullmatch(r'(guards|worker|root|icons|ui|e2e) passed=([1-9]\d{0,6}) skipped=(\d{1,7}) (\{.*\})', event)
    if totals:
        reasons = json.loads(totals[4])
        if (type(reasons) is dict and reasons.keys() <= REASONS
                and all(type(n) is int and n > 0 for n in reasons.values())
                and sum(reasons.values()) == int(totals[3])
                and json.dumps(reasons, separators=(',', ':')) == totals[4]):
            return line
    raise ValueError('Unknown summary record')
