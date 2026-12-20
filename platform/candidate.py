"""Copy only named, approved inputs; never execute an arbitrary supplied path."""
import hashlib
import json
from pathlib import Path
import re
import shutil
import sys

ALLOWED = {'linux': ['AppImage', 'deb'], 'darwin': ['dmg'], 'win32': ['exe']}
SHA256 = re.compile(r'[0-9a-f]{64}')


def copy_file_verified(source, digest, dest):
    if not isinstance(digest, str) or not SHA256.fullmatch(digest):
        raise ValueError('Invalid candidate SHA-256')
    if not source.is_file() or source.is_symlink():
        raise ValueError('Expected a regular candidate')
    shutil.copyfile(source, dest)
    with dest.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != digest:
            raise ValueError('Candidate SHA-256 mismatch')


def copy_verified(manifest, entry, dest):
    if not isinstance(entry, dict) or not isinstance(entry.get('path'), str) or not entry['path']:
        raise ValueError('Invalid candidate entry')
    relative = Path(entry['path'])
    if relative.is_absolute() or '..' in relative.parts:
        raise ValueError('Candidate path must stay inside the manifest folder')
    copy_file_verified(manifest.parent / relative, entry.get('sha256'), dest)


def stage_upgrade(source, digest, work):
    """Stage a baseline Windows NSIS installer beside the trial for broad --upgrade-from."""
    output = work / 'candidate'
    output.mkdir(exist_ok=True)
    copy_file_verified(source, digest, output / 'previous.exe')
    (output / 'upgrade-from.json').write_text(json.dumps({'sha256': digest}))


def stage(manifest, work, revision, target):
    record = json.loads(manifest.read_text())
    kind = record['kind']
    if target not in ALLOWED or record['revision'] != revision or kind not in ALLOWED[target]:
        raise ValueError('Wrong candidate target or revision')
    if 'upgradeFrom' in record and kind != 'exe':
        raise ValueError('upgradeFrom is supported only for Windows exe candidates')
    output = work / 'candidate'
    output.mkdir()
    for key in ['package'] + (['unpacked'] if kind == 'AppImage' else []):
        dest = output / ('Packdeck.' + kind if key == 'package' else 'unpacked')
        copy_verified(manifest, record[key], dest)
        if kind == 'AppImage' and key == 'package':
            dest.chmod(0o700)
    if 'upgradeFrom' in record:
        copy_verified(manifest, record['upgradeFrom'], output / 'previous.exe')
    (output / 'manifest.json').write_text(json.dumps(record))
    return kind
