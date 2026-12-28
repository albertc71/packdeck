"""The only subprocess records allowed into local and public summaries."""
import json
import re

STAGES = ('containment login-path guards npm git rustc cargo worker root-install desktop-install root icons ui e2e build build-runner '
          'source-journey package-journey package-integrity dist cleanup mount copy eject install install-previous upgrade '
          'upgrade-seed upgrade-verify uninstall compare-deb extract-zip portable-release').split()
EVENTS = set(STAGES + 'unpacked-only linked enabled reopened restored preserved quit upgraded uninstalled no-install-registration decoys-intact workers-drained complete'.split())
JOURNEYS = {'source-journey', 'package-journey', 'upgrade-seed', 'upgrade-verify'}
# The same list as desktop/platform/steps.mjs, whose test runs every step through this file.
STEPS = set('''boundary files link
first-start first-panel first-profile first-palette first-switch first-confirm first-turned-on first-saved
first-close first-exit first-cleanup
later-edit
second-start second-panel second-profile second-kept second-restore second-turned-off second-saved
second-close second-exit second-cleanup
results'''.split())
REASONS = {'separate-fuses', 'source-only', 'volume-case', 'volume-birthtime', 'mac-acl', 'disconnected',
           'windows-job', 'posix-group', 'windows', 'windows-or-mac', 'posix', 'linux-only', 'links'}


def parse_root_shard(value):
    match = re.fullmatch(r'([1-9][0-9]{0,2})/([1-9][0-9]{0,2})', value) if isinstance(value, str) else None
    if not match:
        raise ValueError('Root shard must be index/total with whole numbers from 1 to 999')
    index, total = int(match[1]), int(match[2])
    if index > total:
        raise ValueError('Root shard index must not exceed total')
    return index, total


def checked(line):
    if not line.startswith('CHECK ') or not line.isascii() or len(line) > 512:
        raise ValueError('Invalid summary record')
    event = line[6:]
    word, _, stage = event.partition(' ')
    if event in EVENTS or (word in ('failed', 'timeout') and stage in STAGES):
        return line
    if word == 'root-shard':
        try:
            index, total = parse_root_shard(stage)
        except ValueError:
            raise ValueError('Unknown summary record') from None
        if stage == f'{index}/{total}':
            return line
    journey, _, step = stage.partition(' ')
    if word == 'stopped' and journey in JOURNEYS and step in STEPS:
        return line
    if re.fullmatch(r'(content|cargo-lock|worker-binary|worker-client|deb-built-only|candidate (AppImage|deb|exe|dmg|zip)|unpacked|upgrade-from) [0-9a-f]{64}', event):
        return line
    version = r'\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?'
    if re.fullmatch(rf'artifact (Packdeck Setup {version}\.exe|Packdeck-{version}-win\.zip) [0-9a-f]{{64}}', event):
        return line
    if re.fullmatch(r'(npm|git|rustc|cargo|contained (linux|win32) x64 v|unisolated-host darwin arm64 v) ?\d{1,3}\.\d{1,3}\.\d{1,3}|Electron \d{1,3}\.\d{1,3}\.\d{1,3} display=(Xvfb|Windows|Aqua)|fuses 6', event):
        return line
    if re.fullmatch(r'OS (((ubuntu|debian|fedora|arch|omarchy)-(rolling|[0-9.]{1,16})|windows-[0-9.]{1,16}) x64|macos-[0-9.]{1,16} arm64)', event):
        return line
    totals = re.fullmatch(r'(guards|worker|portable-release|root|icons|ui|e2e) passed=([1-9]\d{0,6}) skipped=(\d{1,7}) (\{.*\})', event)
    if totals:
        reasons = json.loads(totals[4])
        if (type(reasons) is dict and reasons.keys() <= REASONS
                and all(type(n) is int and n > 0 for n in reasons.values())
                and sum(reasons.values()) == int(totals[3])
                and json.dumps(reasons, separators=(',', ':')) == totals[4]):
            return line
    raise ValueError('Unknown summary record')
