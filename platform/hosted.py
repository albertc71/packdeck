"""Public summary: allow only the fixed vocabulary of the checker, never captured subprocess logs."""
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


def main(out):
    mode = os.environ['MODE']
    head = os.environ['HEAD_REVISION']
    tree = os.environ['GITHUB_SHA']
    image = os.environ['ImageVersion']
    if not all(re.fullmatch('[a-f0-9]{40}', x) for x in (head, tree)) or not re.fullmatch('[0-9.]+', image):
        raise ValueError('Missing revision or image')
    print(f'{target()} image {image} | head {head} | tested {tree}', file=out)
    print('PR root/type baseline: no result supplied by this job. Hands-on and download trust: not tested.', file=out)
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
        result = subprocess.run([sys.executable, '-I', '-B', Path(__file__).with_name('check.py'), cache, mode], capture_output=True, text=True)
        for line in result.stdout.splitlines():
            if line.startswith('CHECK '):
                record = checked(line)
                print(record, flush=True)
                print('    ' + record, file=out)
        result.check_returncode()


if __name__ == '__main__':
    with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf8') as summary:
        try:
            main(summary)
        except Exception as error:
            print('Failed or blocked:', type(error).__name__)
            print('Failed or blocked:', type(error).__name__, file=summary)
            sys.exit(1)
