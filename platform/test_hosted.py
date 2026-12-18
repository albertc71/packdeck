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
import check
import hosted
from hosted import publish
import macos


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
    def test_accepts_matching_darwin_arm64_targets_and_rejects_drift_with_blocked_reason(self):
        with patch.object(hosted.sys, 'platform', 'darwin'), \
             patch.object(hosted.platform, 'machine', return_value='arm64'):
            with patch.object(hosted.platform, 'mac_ver', return_value=('26.1', ('', '', ''), 'arm64')), \
                 patch.dict(os.environ, {'TARGET': 'macos-26'}):
                self.assertEqual(hosted.target(), 'macos-26 26.1 arm64')
            with patch.object(hosted.platform, 'mac_ver', return_value=('27.0.1', ('', '', ''), 'arm64')), \
                 patch.dict(os.environ, {'TARGET': 'xcode-27'}):
                self.assertEqual(hosted.target(), 'xcode-27 27.0.1 arm64')
            with patch.object(hosted.platform, 'mac_ver', return_value=('26.1', ('', '', ''), 'arm64')), \
                 patch.dict(os.environ, {
                     'TARGET': 'xcode-27', 'MODE': 'guards',
                     'HEAD_REVISION': 'a' * 40, 'GITHUB_SHA': 'a' * 40, 'ImageVersion': '20261216.1',
                 }):
                with self.assertRaises(hosted.BlockedError) as ctx:
                    hosted.target()
                self.assertEqual(ctx.exception.reason, 'target-drift')
                summary, log = StringIO(), StringIO()
                with redirect_stdout(log):
                    rc = hosted.cli(summary)
                self.assertEqual(rc, 1)
                self.assertIn('CHECK blocked target-drift', log.getvalue())
                self.assertIn('    CHECK blocked target-drift', summary.getvalue())
        with patch.object(hosted.sys, 'platform', 'darwin'), \
             patch.object(hosted.platform, 'machine', return_value='x86_64'), \
             patch.dict(os.environ, {'TARGET': 'macos-26'}):
            with self.assertRaises(hosted.BlockedError) as ctx:
                hosted.target()
            self.assertEqual(ctx.exception.reason, 'bad-arch')


class TreeStaging(unittest.TestCase):
    def test_preflight_status_line_is_accepted(self):
        self.assertEqual(hosted.checked('CHECK preflight'), 'CHECK preflight')
        self.assertEqual(hosted.checked('CHECK blocked microphone-indeterminate'), 'CHECK blocked microphone-indeterminate')
        self.assertEqual(hosted.checked('CHECK blocked non-loopback-bind-allowed'), 'CHECK blocked non-loopback-bind-allowed')
        with self.assertRaises(ValueError):
            hosted.checked('CHECK blocked private_raw_leak')

    def test_darwin_refuses_all_six_blocked_modes_across_hosted_and_check_before_setup(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp) / 'cache'
            cache.mkdir()
            (cache / 'ready').write_text('probe\n', encoding='ascii')
            manifest = Path(tmp) / 'candidate.json'
            manifest.write_text('{}', encoding='ascii')

            with patch.object(hosted.sys, 'platform', 'darwin'), \
                 patch.object(hosted.platform, 'machine', return_value='arm64'), \
                 patch.object(hosted.platform, 'mac_ver', return_value=('26.1', ('', '', ''), 'arm64')), \
                 patch.object(check.sys, 'platform', 'darwin'), \
                 patch.object(check.platform, 'machine', return_value='arm64'), \
                 patch.object(hosted, 'prepare', side_effect=AssertionError('Forbidden prepare call')), \
                 patch('subprocess.run', side_effect=AssertionError('Forbidden subprocess.run call')), \
                 patch('subprocess.Popen', side_effect=AssertionError('Forbidden subprocess.Popen call')), \
                 patch('macos._privileged', side_effect=AssertionError('Forbidden _privileged call')), \
                 patch('macos.Isolation', side_effect=AssertionError('Forbidden Isolation init')), \
                 patch('subprocess.check_output', return_value='a' * 40):
                for mode in ('cli', 'smoke', 'full', 'broad', 'unpacked', 'installed'):
                    summary, log = StringIO(), StringIO()
                    with patch.dict(os.environ, {
                        'MODE': mode,
                        'HEAD_REVISION': 'a' * 40,
                        'GITHUB_SHA': 'a' * 40,
                        'ImageVersion': '20261216.1',
                        'TARGET': 'macos-26',
                    }, clear=True), redirect_stdout(log):
                        with self.assertRaises(hosted.BlockedError) as ctx:
                            hosted.main(summary)
                    self.assertEqual(ctx.exception.reason, 'unsupported-mode')
                    self.assertIn('CHECK blocked unsupported-mode', log.getvalue())
                    self.assertIn('    CHECK blocked unsupported-mode', summary.getvalue())

                    argv = [str(cache), mode] + (['--manifest', str(manifest)] if mode == 'installed' else [])
                    chk_log = StringIO()
                    with redirect_stdout(chk_log):
                        rc = check.cli(argv)
                    self.assertEqual(rc, 1)
                    self.assertIn('CHECK blocked unsupported-mode', chk_log.getvalue())

            with patch.object(check.sys, 'platform', 'darwin'), \
                 patch.object(check.platform, 'machine', return_value='x86_64'), \
                 patch('subprocess.run', side_effect=AssertionError('Forbidden subprocess.run call')), \
                 patch('macos._privileged', side_effect=AssertionError('Forbidden _privileged call')), \
                 patch('macos.Isolation', side_effect=AssertionError('Forbidden Isolation init')):
                chk_log = StringIO()
                with redirect_stdout(chk_log):
                    rc = check.cli([str(cache), 'guards'])
                self.assertEqual(rc, 1)
                self.assertIn('CHECK blocked bad-arch', chk_log.getvalue())

    def test_hosted_darwin_guards_passes_no_override_and_refuses_self_hosted_runner(self):
        commands = []

        def invoke_check_in_process(cmd, **kw):
            commands.append(list(cmd))
            child_out = StringIO()
            with patch('subprocess.run', side_effect=AssertionError('Forbidden nested subprocess.run')), \
                 redirect_stdout(child_out):
                rc = check.cli([str(arg) for arg in cmd[4:]])
            return subprocess.CompletedProcess(cmd, rc, child_out.getvalue(), '')

        with patch.object(hosted.sys, 'platform', 'darwin'), \
             patch.object(hosted.platform, 'machine', return_value='arm64'), \
             patch.object(hosted.platform, 'mac_ver', return_value=('26.1', ('', '', ''), 'arm64')), \
             patch.object(check.sys, 'platform', 'darwin'), \
             patch.object(check.platform, 'machine', return_value='arm64'), \
             patch.object(macos.sys, 'platform', 'darwin'), \
             patch.object(macos.platform, 'machine', return_value='arm64'), \
             patch.object(hosted, 'prepare', side_effect=AssertionError('Forbidden prepare call')), \
             patch('macos._privileged', side_effect=AssertionError('Forbidden _privileged call')), \
             patch('macos.subprocess.run', side_effect=AssertionError('Forbidden macos subprocess.run call')), \
             patch('subprocess.check_output', return_value='a' * 40), \
             patch.dict(os.environ, {
                 'MODE': 'guards',
                 'HEAD_REVISION': 'a' * 40,
                 'GITHUB_SHA': 'a' * 40,
                 'ImageVersion': '20261216.1',
                 'TARGET': 'macos-26',
                 'GITHUB_ACTIONS': 'true',
                 'RUNNER_ENVIRONMENT': 'self-hosted',
             }, clear=True), \
             patch('hosted.subprocess.run', side_effect=invoke_check_in_process):
            summary, log = StringIO(), StringIO()
            with redirect_stdout(log):
                with self.assertRaises(subprocess.CalledProcessError):
                    hosted.main(summary)
            self.assertEqual(len(commands), 1)
            self.assertNotIn('--disposable-macos-host', commands[0])
            self.assertIn('CHECK blocked non-hosted-mac', log.getvalue())
            self.assertIn('    CHECK blocked non-hosted-mac', summary.getvalue())
            with self.assertRaises(macos.Unsupported) as ctx:
                macos.Isolation()
            self.assertEqual(ctx.exception.reason, 'non-hosted-mac')

    def test_select_workflow_logs_blocked_modes_to_stdout_and_summary(self):
        workflow = (Path(__file__).resolve().parent.parent / '.github/workflows/platform.yml').read_text(encoding='utf8')
        marker = "python3 -I - <<'PY'\n"
        start = workflow.index(marker) + len(marker)
        end = workflow.index('\n          PY\n', start)
        script = '\n'.join(line[10:] if line.startswith(' ' * 10) else line for line in workflow[start:end].splitlines())
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / 'repo'
            repo.mkdir()
            subprocess.run(['git', 'init', '-q'], cwd=repo, check=True)
            subprocess.run(['git', 'config', 'user.email', 'test@example.invalid'], cwd=repo, check=True)
            subprocess.run(['git', 'config', 'user.name', 'Test'], cwd=repo, check=True)
            (repo / 'README.md').write_text('hello\n', encoding='utf8')
            subprocess.run(['git', 'add', 'README.md'], cwd=repo, check=True)
            subprocess.run(['git', 'commit', '-q', '-m', 'init'], cwd=repo, check=True)
            sha = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=repo, text=True).strip()
            summary_path = Path(tmp) / 'summary.md'
            output_path = Path(tmp) / 'output.txt'
            env = {
                **os.environ,
                'GITHUB_EVENT_NAME': 'pull_request',
                'BASE': sha,
                'GITHUB_STEP_SUMMARY': str(summary_path),
                'GITHUB_OUTPUT': str(output_path),
            }
            proc = subprocess.run([sys.executable, '-I', '-c', script], cwd=repo, env=env, capture_output=True, text=True, check=True)
            for stream in (proc.stdout, summary_path.read_text(encoding='utf8')):
                self.assertIn('**Blocked, not passed:** Windows Server 2025 x64', stream)
                self.assertIn('**Blocked, not passed:** macOS Packdeck CLI and GUI modes', stream)


if __name__ == '__main__':
    unittest.main()
