"""Run with Python, Git and OpenSSL in a disposable, offline Linux environment."""
from contextlib import redirect_stderr, redirect_stdout
from io import BytesIO, StringIO
from itertools import product
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check as platform_check
import hosted
from hosted import publish


class RootReport(unittest.TestCase):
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
        self.assertEqual(before, '    CHECK failed root\n\nRoot failure assigned to the repository owner.\n\n'
                                 '<details><summary>Encrypted root test report</summary>\n\n')
        self.assertRegex(pem, r'\A\n-----BEGIN CMS-----\n[A-Za-z0-9+/=\n]+-----END CMS-----\n\Z')
        self.assertEqual(after, '\n\n</details>\n')
        opened = self.run_command('openssl', 'cms', '-decrypt', '-binary', '-inform', 'PEM', '-inkey', 'private.pem', data=pem.encode())
        self.assertEqual(json.loads(opened), dict(owner='maintainer', tested='a' * 40, run='87', attempt='2', incomplete=False,
                                                  tests=[dict(name=name, file='example.test.ts', line=3) for name in names]))
        for field in ['GITHUB_REPOSITORY_OWNER_ID', 'GITHUB_REPOSITORY_ID']:
            with patch.dict(os.environ, {field: '99'}):
                self.assertEqual(self.summary(records), '    CHECK failed root\n\nRoot failure assigned to the repository owner.\n'
                                                       'Encrypted report unavailable.\n')

    def test_no_guess_or_plaintext_fallback(self):
        self.assertEqual(self.summary(None, 0, 'root'), '    CHECK root\n')
        self.assertEqual(self.summary(None, 1, 'failed icons'), '    CHECK failed icons\n')
        for records in [b'', b'not ok 3 - lookalike\n', b'{"name":[]}', b'\xff']:
            self.assertEqual(self.summary(records), '    CHECK failed root\n\nRoot failure assigned to the repository owner.\n'
                                                    'No failed test identity available.\n')
        self.assertEqual(self.summary(b'{"name":"sensitive"}'), '    CHECK failed root\n\nRoot failure assigned to the repository owner.\n'
                                                                'Encrypted report unavailable.\n')

    def test_a_stage_that_ran_out_of_time_is_named_publicly(self):
        # One-worker root in a Windows guest once ended as an unnamed "failed root" after a fixed command limit cut it off.
        self.assertEqual(self.summary(None, 1, 'timeout root\nCHECK failed root'),
                         '    CHECK timeout root\n    CHECK failed root\n\nRoot failure assigned to the repository owner.\n'
                         'No failed test identity available.\n')
        self.assertEqual(self.summary(None, 1, 'timeout e2e\nCHECK failed e2e'), '    CHECK timeout e2e\n    CHECK failed e2e\n')
        for record in ['CHECK timeout', 'CHECK timeout unknown-stage', 'CHECK timeout root 5400']:
            result = subprocess.CompletedProcess(['check'], 1, record + '\n', '')
            with redirect_stdout(StringIO()), self.assertRaisesRegex(ValueError, 'Unknown summary record'):
                publish(result, StringIO(), BytesIO(), 'a' * 40)


class TargetSelection(unittest.TestCase):
    def test_accepts_matching_darwin_arm64_targets_and_rejects_drift(self):
        with patch.object(hosted.sys, 'platform', 'darwin'), \
             patch.object(hosted.platform, 'machine', return_value='arm64'):
            with patch.object(hosted.platform, 'mac_ver', return_value=('26.1', ('', '', ''), 'arm64')), \
                 patch.dict(os.environ, {'TARGET': 'macos-26'}):
                self.assertEqual(hosted.target(), 'macos-26 26.1 arm64')
            with patch.object(hosted.platform, 'mac_ver', return_value=('27.0.1', ('', '', ''), 'arm64')), \
                 patch.dict(os.environ, {'TARGET': 'xcode-27'}):
                self.assertEqual(hosted.target(), 'xcode-27 27.0.1 arm64')
            with patch.object(hosted.platform, 'mac_ver', return_value=('26.1', ('', '', ''), 'arm64')), \
                 patch.dict(os.environ, {'TARGET': 'xcode-27'}):
                with self.assertRaises(ValueError):
                    hosted.target()


class TreeStaging(unittest.TestCase):
    def test_preflight_status_line_is_accepted(self):
        self.assertEqual(hosted.checked('CHECK preflight'), 'CHECK preflight')

    def test_hosted_darwin_does_not_pass_disposable_override_and_refuses_self_hosted(self):
        with patch.object(hosted.sys, 'platform', 'darwin'), \
             patch.object(hosted.platform, 'machine', return_value='arm64'), \
             patch.object(hosted.platform, 'mac_ver', return_value=('26.1', ('', '', ''), 'arm64')), \
             patch.object(hosted, 'prepare'), \
             patch('subprocess.check_output', side_effect=lambda args, **kw: ('a' * 40) if kw.get('text') else b'{}'), \
             patch.dict(os.environ, {
                 'MODE': 'guards',
                 'HEAD_REVISION': 'a' * 40,
                 'GITHUB_SHA': 'a' * 40,
                 'ImageVersion': '20261216.1',
                 'TARGET': 'macos-26',
                 'GITHUB_ACTIONS': 'true',
                 'RUNNER_ENVIRONMENT': 'self-hosted',
             }):
            commands = []

            def fake_run(cmd, **kw):
                commands.append(list(cmd))
                return subprocess.CompletedProcess(cmd, 1, '', '')

            import macos
            with patch('subprocess.run', side_effect=fake_run):
                with self.assertRaises(subprocess.CalledProcessError):
                    hosted.main(StringIO())
            self.assertEqual(len(commands), 1)
            self.assertNotIn('--disposable-macos-host', commands[0])
            with patch.object(macos.sys, 'platform', 'darwin'), \
                 patch.object(macos.platform, 'machine', return_value='arm64'):
                with self.assertRaises(macos.Unsupported):
                    macos.Isolation(disposable='--disposable-macos-host' in commands[0])

    def test_rejects_case_and_unicode_normalization_aliases(self):
        for pair in (('ReadMe.md', 'readme.md'), ('caf\u00e9.txt', 'cafe\u0301.txt'), ('Docs/a.txt', 'docs/b.txt')):
            with self.subTest(pair=pair), tempfile.TemporaryDirectory() as tmp:
                repo = Path(tmp) / 'repo'
                repo.mkdir()
                subprocess.run(['git', 'init', '-q'], cwd=repo, check=True)
                env = dict(os.environ, GIT_AUTHOR_NAME='test', GIT_AUTHOR_EMAIL='t@e', GIT_COMMITTER_NAME='test', GIT_COMMITTER_EMAIL='t@e')
                for idx, rel in enumerate(pair):
                    blob = subprocess.check_output(['git', 'hash-object', '-w', '--stdin'], cwd=repo, input=f'body-{idx}'.encode()).decode().strip()
                    subprocess.run(['git', 'update-index', '--add', '--cacheinfo', '100644', blob, rel], cwd=repo, check=True)
                tree = subprocess.check_output(['git', 'write-tree'], cwd=repo, text=True).strip()
                commit = subprocess.check_output(['git', 'commit-tree', tree, '-m', 'alias'], cwd=repo, env=env, text=True).strip()
                out = Path(tmp) / 'staged'
                prev = os.getcwd()
                os.chdir(repo)
                try:
                    with self.assertRaises(ValueError):
                        platform_check.stage_repo(commit, out)
                finally:
                    os.chdir(prev)


if __name__ == '__main__':
    unittest.main()
