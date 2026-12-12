"""Copy only named, approved inputs; never execute an arbitrary supplied path."""
import hashlib
import json
import shutil
import sys


def stage(manifest, work, revision):
    record = json.loads(manifest.read_text())
    kind = record['kind']
    if record['revision'] != revision or kind not in {'linux': ['AppImage', 'deb'], 'darwin': ['dmg'], 'win32': ['exe']}[sys.platform]:
        raise ValueError('Wrong candidate target or revision')
    output = work / 'candidate'
    output.mkdir()
    for key in ['package'] + (['unpacked'] if kind == 'AppImage' else []):
        source = manifest.parent / record[key]['path']
        dest = output / ('Packdeck.' + kind if key == 'package' else 'unpacked')
        if not source.is_file() or source.is_symlink():
            raise ValueError('Expected a regular candidate')
        shutil.copyfile(source, dest)
        with dest.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != record[key]['sha256']:
                raise ValueError('Candidate SHA-256 mismatch')
        if kind == 'AppImage' and key == 'package':
            dest.chmod(0o700)
    (output / 'manifest.json').write_text(json.dumps(record))
    return kind
