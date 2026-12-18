"""Keep public logs to fixed status records. Only the summary may also carry an encrypted root report for the owner."""
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).parent))
from prepare import prepare
from output import checked


class BlockedError(ValueError):
    def __init__(self, message, *, reason):
        super().__init__(message)
        self.reason = reason

    @property
    def reasons(self):
        return (self.reason,)


def _emit_blocked(reason, out):
    record = checked(f'CHECK blocked {reason}')
    print(record, flush=True)
    print('    ' + record, file=out)


def target():
    machine = platform.machine().lower()
    if sys.platform == 'darwin':
        if machine != 'arm64':
            raise BlockedError('Expected macOS arm64', reason='bad-arch')
        version = platform.mac_ver()[0]
        expected_major = {'macos-26': '26', 'xcode-27': '27'}.get(os.environ['TARGET'])
        if not expected_major or not re.fullmatch(r'\d+(?:\.\d+)+', version) or version.split('.')[0] != expected_major:
            raise BlockedError('Target drift', reason='target-drift')
        return f'{os.environ["TARGET"]} {version} {machine}'
    if sys.platform != 'linux' or machine != 'x86_64':
        raise ValueError('No supported isolation adapter')
    info = platform.freedesktop_os_release()
    if info['ID'] != 'ubuntu':
        raise ValueError('Not Ubuntu')
    version = info['VERSION_ID']
    label = 'ubuntu-' + version
    if label != os.environ['TARGET'] or not re.fullmatch(r'[\d.]+', version):
        raise ValueError('Target drift')
    return f'{label} {version} {machine}'


def assignment(failures, tree):
    tests = []
    size = 0
    incomplete = False
    for line in failures:
        try:
            event = json.loads(line)
            if not isinstance(event, dict) or not isinstance(event.get('name'), str) or not event['name']:
                raise ValueError('Missing name')
        except (ValueError, RecursionError):
            incomplete = True
            continue
        test = {'name': event['name']}
        if isinstance(event.get('file'), str):
            test['file'] = Path(event['file']).name
        if type(event.get('line')) is int and event['line'] > 0:
            test['line'] = event['line']
        if event.get('unexpectedSkip') is True:
            test['unexpectedSkip'] = True
        # Leave room for PEM encoding within the 1 MiB step summary. Do not disclose individual name lengths.
        size += len(json.dumps(test)) + 2
        if size > 512 * 1024:
            incomplete = True
            break
        tests.append(test)
    if not tests:
        return None
    report = json.dumps(dict(owner=os.environ['GITHUB_REPOSITORY_OWNER'], tested=tree,
                             run=os.environ['GITHUB_RUN_ID'], attempt=os.environ['GITHUB_RUN_ATTEMPT'],
                             tests=tests, incomplete=incomplete)).encode('ascii')
    return report.ljust((len(report) + 4095) // 4096 * 4096)


def seal(report):
    # A fork or transferred repository must not send its reports to the previous owner. Never take a recipient from the PR.
    repo = os.environ['GITHUB_REPOSITORY_ID']
    owner = os.environ['GITHUB_REPOSITORY_OWNER_ID']
    base = os.environ['BASE_REVISION']
    if not (repo.isdecimal() and owner.isdecimal() and re.fullmatch('[0-9a-f]{40}', base)):
        raise ValueError('Missing recipient identity')
    with tempfile.NamedTemporaryFile() as certificate:
        subprocess.run(['git', 'cat-file', 'blob', f'{base}:platform/root-{repo}-{owner}.pem'],
                       stdout=certificate, stderr=subprocess.PIPE, check=True)
        result = subprocess.run(['openssl', 'cms', '-encrypt', '-binary', '-aes-256-gcm', '-outform', 'PEM',
                                 '-recip', certificate.name, '-keyopt', 'rsa_padding_mode:oaep', '-keyopt', 'rsa_oaep_md:sha256'],
                                input=report, capture_output=True, check=True)
    return result.stdout.decode('ascii')


def publish(result, out, failures, tree):
    for line in result.stdout.splitlines():
        if line.startswith('CHECK '):
            record = checked(line)
            print(record, flush=True)
            print('    ' + record, file=out)
    if result.returncode and 'CHECK failed root' in result.stdout.splitlines():
        print('\nRoot failure assigned to the repository owner.', file=out)
        try:
            failures.seek(0)
            report = assignment(failures, tree)
            if report is None:
                print('No failed test identity available.', file=out)
            else:
                encrypted = seal(report)
                print('\n<details><summary>Encrypted root test report</summary>\n\n```', file=out)
                print(encrypted, end='', file=out)
                print('```\n\n</details>', file=out)
        except (KeyError, OSError, ValueError, subprocess.CalledProcessError):
            print('Encrypted report unavailable.', file=out)
    result.check_returncode()


def main(out):
    mode = os.environ['MODE']
    head = os.environ['HEAD_REVISION']
    tree = os.environ['GITHUB_SHA']
    image = os.environ['ImageVersion']
    if not all(re.fullmatch('[a-f0-9]{40}', x) for x in (head, tree)) or not re.fullmatch('[0-9.]+', image):
        raise ValueError('Missing revision or image')
    print(f'{target()} image {image} | head {head} | tested {tree}', file=out)
    if sys.platform == 'darwin':
        print('Mode: standalone macOS isolation probe (Packdeck CLI and GUI modes remain blocked, not passed).', file=out)
    print('Hands-on and download trust: not tested.', file=out)
    if subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip() != tree:
        raise ValueError('Checkout mismatch')
    with tempfile.TemporaryDirectory() as tmp:
        cache = Path(tmp) / 'seed'
        if sys.platform == 'darwin':
            if mode != 'guards':
                _emit_blocked('unsupported-mode', out)
                raise BlockedError(
                    'Blocked: macOS runs only standalone isolation guards before permitting Packdeck workloads',
                    reason='unsupported-mode',
                )
            cache.mkdir()
            (cache / 'ready').write_text('probe\n', encoding='ascii')
        else:
            inputs = Path(tmp) / 'inputs'
            (inputs / 'desktop').mkdir(parents=True)
            cli_only = mode == 'cli'
            for folder in ([''] if cli_only else ['', 'desktop/']):
                file = folder + 'package-lock.json'
                blob = subprocess.check_output(['git', 'cat-file', 'blob', tree + ':' + file])
                (inputs / file).write_bytes(blob)
            broad = mode in ('broad', 'unpacked')
            source_worker = mode == 'full' and sys.platform == 'linux'
            if (broad or source_worker) and sys.platform == 'linux':
                (inputs / 'runner').mkdir()
                (inputs / 'runner/Cargo.lock').write_bytes(subprocess.check_output(['git', 'cat-file', 'blob', tree + ':runner/Cargo.lock']))
            prepare(inputs, cache, broad, cli_only, source_worker=source_worker)
        with tempfile.TemporaryFile() as failures:
            fd = failures.fileno()
            cmd = [sys.executable, '-I', '-B', Path(__file__).with_name('check.py'), cache, mode,
                   '--root-failures-fd', str(fd)]
            result = subprocess.run(cmd, pass_fds=(fd,), capture_output=True, text=True)
            publish(result, out, failures, tree)


def cli(summary):
    try:
        main(summary)
        return 0
    except Exception as error:
        if isinstance(error, BlockedError) and error.reason != 'unsupported-mode':
            _emit_blocked(error.reason, summary)
        print('Failed or blocked:', type(error).__name__)
        print('Failed or blocked:', type(error).__name__, file=summary)
        return 1


if __name__ == '__main__':
    with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf8') as summary:
        sys.exit(cli(summary))
