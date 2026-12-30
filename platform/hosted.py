"""Keep public logs to fixed status records. Only the summary and an optional report file may also carry an encrypted test report for the owner."""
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
from output import checked, parse_root_shard

# The stages whose failed tests the check names privately.
SUITES = ('guards', 'worker', 'portable-release', 'root', 'icons', 'ui', 'e2e')
CMS_PEM = re.compile(r'\A-----BEGIN CMS-----\n[A-Za-z0-9+/=\n]+-----END CMS-----\n\Z')


def target():
    machine = platform.machine().lower()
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
    encrypted = result.stdout.decode('ascii')
    if not CMS_PEM.fullmatch(encrypted):
        raise ValueError('Invalid encrypted report')
    return encrypted


def clear_report_file(path):
    try:
        Path(path).unlink(missing_ok=True)
    except OSError:
        pass


def write_report_file(path, encrypted):
    if not CMS_PEM.fullmatch(encrypted):
        raise ValueError('Invalid encrypted report')
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    # Write to a temp file and replace atomically so no partial report or followed symlink is exposed.
    fd, temporary = tempfile.mkstemp(prefix='.report-', dir=target.parent)
    try:
        with os.fdopen(fd, 'w', encoding='ascii') as handle:
            fd = -1
            handle.write(encrypted)
        os.replace(temporary, target)
    except BaseException:
        if fd >= 0:
            os.close(fd)
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def publish(result, out, failures, tree, report_path=None):
    if report_path:
        clear_report_file(report_path)
    for line in result.stdout.splitlines():
        if line.startswith('CHECK '):
            record = checked(line)
            print(record, flush=True)
            print('    ' + record, file=out)
    if result.returncode and any('CHECK failed ' + suite in result.stdout.splitlines() for suite in SUITES):
        print('\nTest failure assigned to the repository owner.', file=out)
        try:
            failures.seek(0)
            report = assignment(failures, tree)
            if report is None:
                print('No failed test identity available.', file=out)
            else:
                encrypted = seal(report)
                if not CMS_PEM.fullmatch(encrypted):
                    raise ValueError('Invalid encrypted report')
                print('\n<details><summary>Encrypted test report</summary>\n\n```', file=out)
                print(encrypted, end='', file=out)
                print('```\n\n</details>', file=out)
                if report_path:
                    try:
                        write_report_file(report_path, encrypted)
                    except (OSError, ValueError):
                        print('Encrypted report file unavailable.', file=out)
        except (KeyError, OSError, ValueError, subprocess.CalledProcessError):
            print('Encrypted report unavailable.', file=out)
    result.check_returncode()


def main(out):
    report_path = os.environ.get('ENCRYPTED_REPORT_FILE') or None
    if report_path:
        clear_report_file(report_path)
    mode = os.environ['MODE']
    shard = os.environ.get('ROOT_SHARD') or None
    if shard is not None:
        if mode != 'full':
            raise ValueError('Root sharding is only for full rounds')
        parse_root_shard(shard)
    head = os.environ['HEAD_REVISION']
    tree = os.environ['GITHUB_SHA']
    image = os.environ['ImageVersion']
    if not all(re.fullmatch('[a-f0-9]{40}', x) for x in (head, tree)) or not re.fullmatch('[0-9.]+', image):
        raise ValueError('Missing revision or image')
    shard_label = f' | root shard {shard}' if shard else ''
    print(f'{target()} image {image} | head {head} | tested {tree}{shard_label}', file=out)
    print('Hands-on and download trust: not tested.', file=out)
    if subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip() != tree:
        raise ValueError('Checkout mismatch')
    with tempfile.TemporaryDirectory() as tmp:
        cache = Path(tmp) / 'seed'
        inputs = Path(tmp) / 'inputs'
        (inputs / 'desktop').mkdir(parents=True)
        for folder in ([''] if mode == 'cli' else ['', 'desktop/']):
            file = folder + 'package-lock.json'
            blob = subprocess.check_output(['git', 'cat-file', 'blob', tree + ':' + file])
            (inputs / file).write_bytes(blob)
        broad = mode in ('broad', 'unpacked')
        if broad or mode == 'full':
            (inputs / 'runner').mkdir()
            (inputs / 'runner/Cargo.lock').write_bytes(subprocess.check_output(['git', 'cat-file', 'blob', tree + ':runner/Cargo.lock']))
        prepare(inputs, cache, broad, mode == 'cli', source_worker=mode == 'full')
        with tempfile.TemporaryFile() as failures:
            fd = failures.fileno()
            cmd = [sys.executable, '-I', '-B', Path(__file__).with_name('check.py'), cache, mode,
                   '--root-failures-fd', str(fd)]
            if shard is not None:
                cmd.extend(['--root-shard', shard])
            result = subprocess.run(cmd, pass_fds=(fd,), capture_output=True, text=True)
            publish(result, out, failures, tree, report_path=report_path)


if __name__ == '__main__':
    with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf8') as summary:
        try:
            main(summary)
        except Exception as error:
            print('Failed or blocked:', type(error).__name__)
            print('Failed or blocked:', type(error).__name__, file=summary)
            sys.exit(1)
