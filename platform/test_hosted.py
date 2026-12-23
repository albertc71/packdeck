"""Run with Python, Git and OpenSSL in a disposable, offline Linux environment."""
from contextlib import redirect_stderr, redirect_stdout
from io import BytesIO, StringIO
from itertools import product
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import textwrap
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check
import hosted
from hosted import publish


class PrivateReport(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.directory = directory = Path(scratch.name)
        self.env = self.enterContext(patch.dict(os.environ, {
            'GIT_DIR': str(directory / '.git'), 'GIT_WORK_TREE': str(directory),
            'GITHUB_REPOSITORY_ID': '17', 'GITHUB_REPOSITORY_OWNER_ID': '42',
            'GITHUB_REPOSITORY_OWNER': 'maintainer', 'GITHUB_RUN_ID': '87', 'GITHUB_RUN_ATTEMPT': '2',
        }))
        self.run_command('git', 'init', '-q')
        self.env['BASE_REVISION'] = self.run_command('git', 'write-tree').decode().strip()

    def run_command(self, *args, data=None):
        return subprocess.run(args, cwd=self.directory, input=data, capture_output=True, check=True).stdout

    def summary(self, records, status=1, stage='failed root'):
        failures = BytesIO(records or b'')
        out, log, err = StringIO(), StringIO(), StringIO()
        result = subprocess.CompletedProcess(['check'], status, f'CHECK {stage}\n', 'private diagnostic')
        with redirect_stdout(log), redirect_stderr(err):
            if status:
                with self.assertRaises(subprocess.CalledProcessError):
                    publish(result, out, failures, 'a' * 40)
            else:
                publish(result, out, failures, 'a' * 40)
        self.assertEqual(log.getvalue(), f'CHECK {stage}\n')
        self.assertEqual(err.getvalue(), '')
        return out.getvalue()

    def test_recipient_and_public_boundary(self):
        (self.directory / 'platform').mkdir()
        cert = 'platform/root-17-42.pem'
        self.run_command('openssl', 'req', '-new', '-x509', '-newkey', 'rsa:2048', '-noenc', '-subj', '/CN=test',
                         '-keyout', 'private.pem', '-out', cert)
        self.run_command('git', 'add', cert)
        self.env['BASE_REVISION'] = self.run_command('git', 'write-tree').decode().strip()
        (self.directory / cert).write_text('untrusted replacement')

        alphabet = 'a\x00\r\n"\\#:`Ω'
        names = ['private-' + ''.join(chars) for n in range(4) for chars in product(alphabet, repeat=n)]
        records = b''.join(json.dumps(dict(name=name, file='/trial/repo/test/example.test.ts', line=3,
                                          error='not retained', owner='not the owner')).encode() + b'\n' for name in names)
        summary = self.summary(records)
        before, pem, after = summary.split('```')
        self.assertEqual(before, '    CHECK failed root\n\nTest failure assigned to the repository owner.\n\n'
                                 '<details><summary>Encrypted test report</summary>\n\n')
        self.assertRegex(pem, r'\A\n-----BEGIN CMS-----\n[A-Za-z0-9+/=\n]+-----END CMS-----\n\Z')
        self.assertEqual(after, '\n\n</details>\n')
        opened = self.run_command('openssl', 'cms', '-decrypt', '-binary', '-inform', 'PEM', '-inkey', 'private.pem', data=pem.encode())
        self.assertEqual(json.loads(opened), dict(owner='maintainer', tested='a' * 40, run='87', attempt='2', incomplete=False,
                                                  tests=[dict(name=name, file='example.test.ts', line=3) for name in names]))
        for field in ['GITHUB_REPOSITORY_OWNER_ID', 'GITHUB_REPOSITORY_ID']:
            with patch.dict(os.environ, {field: '99'}):
                self.assertEqual(self.summary(records), '    CHECK failed root\n\nTest failure assigned to the repository owner.\n'
                                                       'Encrypted report unavailable.\n')

    def test_no_guess_or_plaintext_fallback(self):
        self.assertEqual(self.summary(None, 0, 'root'), '    CHECK root\n')
        self.assertEqual(self.summary(None, 1, 'failed build'), '    CHECK failed build\n')
        for records in [b'', b'not ok 3 - lookalike\n', b'{"name":[]}', b'\xff']:
            self.assertEqual(self.summary(records), '    CHECK failed root\n\nTest failure assigned to the repository owner.\n'
                                                    'No failed test identity available.\n')
        for suite in ('guards', 'worker', 'portable-release', 'root', 'icons', 'ui', 'e2e'):
            self.assertEqual(self.summary(b'{"name":"sensitive"}', stage='failed ' + suite),
                             f'    CHECK failed {suite}\n\nTest failure assigned to the repository owner.\nEncrypted report unavailable.\n')

    def test_a_stage_that_ran_out_of_time_is_named_publicly(self):
        # One-worker root in a Windows guest once ended as an unnamed "failed root" after a fixed command limit cut it off.
        self.assertEqual(self.summary(None, 1, 'timeout root\nCHECK failed root'),
                         '    CHECK timeout root\n    CHECK failed root\n\nTest failure assigned to the repository owner.\n'
                         'No failed test identity available.\n')
        self.assertEqual(self.summary(None, 1, 'timeout e2e\nCHECK failed e2e'), '    CHECK timeout e2e\n    CHECK failed e2e\n\n'
                         'Test failure assigned to the repository owner.\nNo failed test identity available.\n')
        for record in ['CHECK timeout', 'CHECK timeout unknown-stage', 'CHECK timeout root 5400']:
            result = subprocess.CompletedProcess(['check'], 1, record + '\n', '')
            with redirect_stdout(StringIO()), self.assertRaisesRegex(ValueError, 'Unknown summary record'):
                publish(result, StringIO(), BytesIO(), 'a' * 40)

    def test_a_journey_that_failed_names_its_step_publicly_and_nothing_else(self):
        # docs/platform-checks.md, Failed journeys. A source journey twice failed on main with only its stage's name.
        for stage in ('source-journey', 'package-journey', 'upgrade-seed', 'upgrade-verify'):
            for step in ('link', 'first-start', 'second-close', 'results'):
                self.assertEqual(self.summary(None, 1, f'failed {stage}\nCHECK stopped {stage} {step}'),
                                 f'    CHECK failed {stage}\n    CHECK stopped {stage} {step}\n')
        for event in ['stopped', 'stopped link', 'stopped source-journey', 'stopped source-journey ', 'stopped source-journey private',
                      'stopped source-journey /home/private', 'stopped source-journey link private', 'stopped source-journey  link',
                      'stopped source-journey link ', 'stopped source-journey Link', 'stopped source-journey first-close second-close',
                      'stopped root link', 'stopped e2e first-close', 'stopped private link', 'failed source-journey link']:
            result = subprocess.CompletedProcess(['check'], 1, f'CHECK {event}\n', '')
            log = StringIO()
            with self.subTest(event), redirect_stdout(log), self.assertRaisesRegex(ValueError, 'Unknown summary record'):
                publish(result, StringIO(), BytesIO(), 'a' * 40)
            self.assertEqual(log.getvalue(), '')

    def test_a_failed_round_keeps_its_output_locally_and_its_test_names_for_a_hosted_controller(self):
        # docs/platform-checks.md, Private test failures. Only the boundary's command is a stand-in.
        (self.directory / 'staged').write_text('staged')
        self.run_command('git', 'add', 'staged')
        self.run_command('git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'file')
        cache = self.directory / 'cache'
        cache.mkdir()
        (cache / 'ready').touch()
        script = '''printf 'ROOT {"name":"sensitive"}\\nOUT --- e2e stdout\\nOUT not ok 1 - sensitive\\nOUT \\n' >&2
                    echo 'CHECK failed e2e'; exit 1'''
        self.enterContext(patch.object(check.tempfile, 'tempdir', str(self.directory)))
        self.enterContext(patch.object(check.shutil, 'which', return_value='/usr/bin/node'))
        self.enterContext(patch('linux.command', return_value=['/bin/sh', '-c', script]))
        for hosted_round in (True, False):
            with self.subTest(hosted=hosted_round), tempfile.TemporaryFile() as failures:
                argv = ['check.py', str(cache), 'unpacked']
                if hosted_round:
                    argv += ['--root-failures-fd', str(os.dup(failures.fileno()))]
                out, err = StringIO(), StringIO()
                with patch.object(check.sys, 'argv', argv), redirect_stdout(out), redirect_stderr(err), \
                     self.assertRaisesRegex(RuntimeError, 'failed check'):
                    check.main()
                self.assertIn('CHECK failed e2e\n', out.getvalue())
                self.assertNotIn('sensitive', out.getvalue() + err.getvalue())
                failures.seek(0)
                self.assertEqual(failures.read(), b'{"name":"sensitive"}\n' if hosted_round else b'')
                files = list(self.directory.glob('packdeck-failed-*'))
                self.assertEqual(len(files), 0 if hosted_round else 1)
        self.assertEqual(files[0].read_bytes(), b'--- e2e stdout\nnot ok 1 - sensitive\n\n')
        self.assertEqual(files[0].stat().st_mode & 0o777, 0o600)
        self.assertEqual(err.getvalue(), f'Private output of the failed stage: {files[0]}\n')


class MacBlocked(unittest.TestCase):
    def test_darwin_is_refused_before_setup_in_check_and_hosted(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp) / 'cache'
            cache.mkdir()
            (cache / 'ready').write_text('ready\n', encoding='ascii')
            for machine in ('arm64', 'x86_64'):
                for mode in ('smoke', 'full', 'broad', 'unpacked', 'installed', 'portable', 'guards', 'cli'):
                    argv = ['check.py', str(cache), mode]
                    if mode == 'installed':
                        argv.extend(['--manifest', str(Path(tmp) / 'manifest.json')])
                    err = StringIO()
                    with patch.object(check.sys, 'platform', 'darwin'), \
                         patch.object(check.platform, 'machine', return_value=machine), \
                         patch.object(check.sys, 'argv', argv), \
                         patch('check.subprocess.check_output', side_effect=AssertionError('Forbidden subprocess')), \
                         patch('check.subprocess.run', side_effect=AssertionError('Forbidden subprocess')), \
                         redirect_stderr(err):
                        with self.assertRaises(SystemExit) as ctx:
                            check.main()
                    self.assertEqual(ctx.exception.code, 2)
                    self.assertIn('Blocked: no supported private desktop and loopback adapter on this platform', err.getvalue())

        for machine, label in (('arm64', 'macos-26'), ('arm64', 'xcode-27'), ('x86_64', 'macos-26')):
            with patch.object(hosted.sys, 'platform', 'darwin'), \
                 patch.object(hosted.platform, 'machine', return_value=machine), \
                 patch.dict(os.environ, {'TARGET': label}):
                with self.assertRaisesRegex(ValueError, 'No supported isolation adapter'):
                    hosted.target()

    def test_workflow_keeps_macos_runners_blocked(self):
        workflow = (Path(__file__).resolve().parent.parent / '.github/workflows/platform.yml').read_text(encoding='utf8')
        self.assertFalse(re.search(r'runs-on:\s*(?:macos-26|xcode-27)\b', workflow))
        self.assertIn('**Blocked, not passed:** Windows Server 2025 x64 (windows-2025), macOS 26 arm64 (macos-26) and macOS 27 arm64 (xcode-27).', workflow)
        script = textwrap.dedent(workflow.split("python3 -I - <<'PY'\n", 1)[1].split('\n          PY', 1)[0])
        for diff_rc, expected_len in ((0, 1), (1, 4)):
            with tempfile.TemporaryDirectory() as tmp:
                summary, output = Path(tmp) / 'summary.md', Path(tmp) / 'output.txt'
                fake_bin = Path(tmp) / 'bin'
                fake_bin.mkdir()
                fake_git = fake_bin / 'git'
                fake_git.write_text(f'#!/bin/sh\nexit {diff_rc}\n', encoding='utf8')
                fake_git.chmod(0o755)
                env = {
                    'PATH': f'{fake_bin}:{os.environ.get("PATH", "/usr/bin:/bin")}',
                    'GITHUB_EVENT_NAME': 'pull_request',
                    'GITHUB_STEP_SUMMARY': str(summary),
                    'GITHUB_OUTPUT': str(output),
                    'BASE': 'a' * 40,
                }
                subprocess.run([sys.executable, '-I', '-c', script], env=env, check=True, capture_output=True, text=True)
                summary_text = summary.read_text(encoding='utf8')
                self.assertIn('**Blocked, not passed:**', summary_text)
                self.assertIn('macos-26', summary_text)
                self.assertIn('xcode-27', summary_text)
                matrix_line = next(l for l in output.read_text(encoding='utf8').splitlines() if l.startswith('matrix='))
                rows = json.loads(matrix_line.split('=', 1)[1])['include']
                self.assertEqual(len(rows), expected_len)
                self.assertFalse(any('macos' in str(r) or 'xcode' in str(r) for r in rows))


if __name__ == '__main__':
    unittest.main()
