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
from output import checked, parse_root_shard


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

    def summary(self, records, status=1, stage='failed root', report_path=None):
        failures = BytesIO(records or b'')
        out, log, err = StringIO(), StringIO(), StringIO()
        result = subprocess.CompletedProcess(['check'], status, f'CHECK {stage}\n', 'private diagnostic')
        with redirect_stdout(log), redirect_stderr(err):
            if status:
                with self.assertRaises(subprocess.CalledProcessError):
                    publish(result, out, failures, 'a' * 40, report_path=report_path)
            else:
                publish(result, out, failures, 'a' * 40, report_path=report_path)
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
        report_file = self.directory / 'reports' / 'encrypted-test-report.pem'
        summary = self.summary(records, report_path=report_file)
        before, pem, after = summary.split('```')
        self.assertEqual(before, '    CHECK failed root\n\nTest failure assigned to the repository owner.\n\n'
                                 '<details><summary>Encrypted test report</summary>\n\n')
        self.assertRegex(pem, r'\A\n-----BEGIN CMS-----\n[A-Za-z0-9+/=\n]+-----END CMS-----\n\Z')
        self.assertEqual(after, '\n\n</details>\n')
        self.assertTrue(report_file.is_file())
        self.assertEqual(report_file.stat().st_mode & 0o777, 0o600)
        pem_bytes = pem.lstrip('\n').encode('ascii')
        file_bytes = report_file.read_bytes()
        self.assertEqual(file_bytes, pem_bytes)
        self.assertNotIn(b'private-', file_bytes)
        opened = self.run_command('openssl', 'cms', '-decrypt', '-binary', '-inform', 'PEM', '-inkey', 'private.pem', data=pem_bytes)
        opened_file = self.run_command('openssl', 'cms', '-decrypt', '-binary', '-inform', 'PEM', '-inkey', 'private.pem', data=file_bytes)
        expected = dict(owner='maintainer', tested='a' * 40, run='87', attempt='2', incomplete=False,
                        tests=[dict(name=name, file='example.test.ts', line=3) for name in names])
        self.assertEqual(json.loads(opened), expected)
        self.assertEqual(json.loads(opened_file), expected)
        for suite in ('guards', 'worker', 'portable-release', 'root', 'icons', 'ui', 'e2e'):
            with self.subTest(suite=suite):
                secret = f'suite-secret-{suite}'
                report_file.write_bytes(b'stale-report')
                suite_records = json.dumps(dict(name=secret, file='/trial/repo/test/x.test.ts', line=1)).encode() + b'\n'
                suite_summary = self.summary(suite_records, stage='failed ' + suite, report_path=report_file)
                _, suite_pem, _ = suite_summary.split('```')
                suite_pem_bytes = suite_pem.lstrip('\n').encode('ascii')
                suite_file_bytes = report_file.read_bytes()
                self.assertEqual(report_file.stat().st_mode & 0o777, 0o600)
                self.assertEqual(suite_file_bytes, suite_pem_bytes)
                self.assertNotIn(secret, suite_summary)
                self.assertNotIn(secret.encode('ascii'), suite_file_bytes)
                suite_opened = self.run_command('openssl', 'cms', '-decrypt', '-binary', '-inform', 'PEM',
                                                '-inkey', 'private.pem', data=suite_file_bytes)
                self.assertEqual(json.loads(suite_opened)['tests'], [dict(name=secret, file='x.test.ts', line=1)])
        for field in ['GITHUB_REPOSITORY_OWNER_ID', 'GITHUB_REPOSITORY_ID']:
            report_file.write_bytes(b'stale-report')
            with patch.dict(os.environ, {field: '99'}):
                self.assertEqual(self.summary(records, report_path=report_file),
                                 '    CHECK failed root\n\nTest failure assigned to the repository owner.\n'
                                 'Encrypted report unavailable.\n')
            self.assertFalse(report_file.exists())

    def test_no_guess_or_plaintext_fallback(self):
        report_file = self.directory / 'encrypted-test-report.pem'
        report_file.write_text('stale-report', encoding='ascii')
        self.assertEqual(self.summary(None, 0, 'root', report_path=report_file), '    CHECK root\n')
        self.assertFalse(report_file.exists())
        report_file.write_text('stale-report', encoding='ascii')
        self.assertEqual(self.summary(None, 1, 'failed build', report_path=report_file), '    CHECK failed build\n')
        self.assertFalse(report_file.exists())
        for records in [b'', b'not ok 3 - lookalike\n', b'{"name":[]}', b'\xff']:
            report_file.write_text('stale-report', encoding='ascii')
            self.assertEqual(self.summary(records, report_path=report_file),
                             '    CHECK failed root\n\nTest failure assigned to the repository owner.\n'
                             'No failed test identity available.\n')
            self.assertFalse(report_file.exists())
        for suite in ('guards', 'worker', 'portable-release', 'root', 'icons', 'ui', 'e2e'):
            report_file.write_text('stale-report', encoding='ascii')
            summary = self.summary(b'{"name":"sensitive"}', stage='failed ' + suite, report_path=report_file)
            self.assertEqual(summary, f'    CHECK failed {suite}\n\nTest failure assigned to the repository owner.\nEncrypted report unavailable.\n')
            self.assertNotIn('sensitive', summary)
            self.assertFalse(report_file.exists())

    def test_report_file_safety_and_write_errors(self):
        (self.directory / 'platform').mkdir()
        cert = 'platform/root-17-42.pem'
        self.run_command('openssl', 'req', '-new', '-x509', '-newkey', 'rsa:2048', '-noenc', '-subj', '/CN=test',
                         '-keyout', 'private.pem', '-out', cert)
        self.run_command('git', 'add', cert)
        self.env['BASE_REVISION'] = self.run_command('git', 'write-tree').decode().strip()

        report_file = self.directory / 'report.pem'
        report_file.write_text('stale-report', encoding='ascii')
        with patch.object(hosted, 'seal', return_value='sensitive-plain'):
            summary = self.summary(b'{"name":"sensitive-plain"}', report_path=report_file)
        self.assertEqual(summary, '    CHECK failed root\n\nTest failure assigned to the repository owner.\n'
                                  'Encrypted report unavailable.\n')
        self.assertNotIn('sensitive-plain', summary)
        self.assertFalse(report_file.exists())

        # Symlink target must never be overwritten on write or unlinked on clear.
        victim = self.directory / 'victim.txt'
        victim.write_text('untouched', encoding='ascii')
        link = self.directory / 'link.pem'
        link.symlink_to(victim)
        summary = self.summary(b'{"name":"sensitive-symlink"}', report_path=link)
        _, pem, _ = summary.split('```')
        pem_bytes = pem.lstrip('\n').encode('ascii')
        self.assertEqual(victim.read_bytes(), b'untouched')
        self.assertFalse(link.is_symlink())
        self.assertEqual(link.read_bytes(), pem_bytes)

        link.unlink()
        link.symlink_to(victim)
        hosted.write_report_file(link, pem.lstrip('\n'))
        self.assertEqual(victim.read_bytes(), b'untouched')
        self.assertFalse(link.is_symlink())
        self.assertEqual(link.stat().st_mode & 0o777, 0o600)
        self.assertEqual(link.read_bytes(), pem_bytes)

        link.unlink()
        link.symlink_to(victim)
        self.summary(None, 0, 'root', report_path=link)
        self.assertFalse(link.exists())
        self.assertEqual(victim.read_bytes(), b'untouched')

        # An unwritable target path (directory) keeps the summary block intact and leaks no path or exception text.
        blocked = self.directory / 'as-dir'
        blocked.mkdir()
        summary = self.summary(b'{"name":"sensitive-dir"}', report_path=blocked)
        before, pem, after = summary.split('```')
        self.assertIn('<details><summary>Encrypted test report</summary>', before)
        self.assertRegex(pem, r'\A\n-----BEGIN CMS-----\n[A-Za-z0-9+/=\n]+-----END CMS-----\n\Z')
        self.assertEqual(after, '\n\n</details>\nEncrypted report file unavailable.\n')
        self.assertNotIn('as-dir', summary)
        self.assertNotIn('sensitive-dir', summary)
        self.assertEqual(list(blocked.iterdir()), [])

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
        # docs/platform-checks.md, Failed journeys.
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

    def test_root_shard_parser_and_summary_record_bounds(self):
        for index in range(12):
            for total in range(12):
                value = f'{index}/{total}'
                valid = 1 <= index <= total
                with self.subTest(value=value):
                    if valid:
                        self.assertEqual(parse_root_shard(value), (index, total))
                        self.assertEqual(checked(f'CHECK root-shard {value}'), f'CHECK root-shard {value}')
                    else:
                        with self.assertRaises(ValueError):
                            parse_root_shard(value)
                        with self.assertRaisesRegex(ValueError, 'Unknown summary record'):
                            checked(f'CHECK root-shard {value}')
        for value in ('1/1', '4/4', '999/999', '1/999'):
            self.assertEqual(checked(f'CHECK root-shard {value}'), f'CHECK root-shard {value}')
        for value in ('', ' ', '1/0', '01/4', '1/04', '1/1000', '1000/1000', ' 1/4', '1/4 ', '1/4 extra',
                      '1//4', '1/4\n', '\u0661/4', '1/\u0664', '1\u0660/40', '1/4\u0660', '1.0/4', '-1/4', None, 42):
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    parse_root_shard(value)
                if isinstance(value, str):
                    with self.assertRaises(ValueError):
                        checked(f'CHECK root-shard {value}')
        with self.assertRaises(ValueError):
            checked('CHECK root-shard')

    def test_hosted_validates_forwards_and_encrypts_sharded_root_failures(self):
        (self.directory / 'platform').mkdir()
        cert = 'platform/root-17-42.pem'
        self.run_command('openssl', 'req', '-new', '-x509', '-newkey', 'rsa:2048', '-noenc', '-subj', '/CN=test',
                         '-keyout', 'private.pem', '-out', cert)
        self.run_command('git', 'add', cert)
        tree = self.run_command('git', 'write-tree').decode().strip()
        commit = self.run_command('git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
                                  'commit-tree', tree, '-m', 'base').decode().strip()
        self.env['BASE_REVISION'] = commit

        real_run = subprocess.run

        report_file = self.directory / 'hosted-report' / 'encrypted-test-report.pem'

        def run_hosted(mode, root_shard, rc=0, stdout='CHECK root-shard 2/4\nCHECK root\nCHECK complete\n', records=b''):
            calls = []
            def fake_run(cmd, *args, pass_fds=(), **kwargs):
                if len(cmd) > 3 and str(cmd[3]).endswith('check.py'):
                    calls.append(cmd)
                    if rc and records and pass_fds:
                        os.write(pass_fds[0], records)
                    return subprocess.CompletedProcess(cmd, rc, stdout, '')
                return real_run(cmd, *args, pass_fds=pass_fds, **kwargs)
            out, log = StringIO(), StringIO()
            env = {'MODE': mode, 'HEAD_REVISION': commit, 'GITHUB_SHA': commit, 'ImageVersion': '20261214.36.1',
                   'ENCRYPTED_REPORT_FILE': str(report_file)}
            if root_shard is not None:
                env['ROOT_SHARD'] = root_shard
            with patch.dict(os.environ, env), \
                 patch.object(hosted, 'target', return_value='ubuntu-26.04 26.04 x86_64'), \
                 patch.object(hosted, 'prepare') as fake_prepare, \
                 patch.object(hosted.subprocess, 'run', side_effect=fake_run), \
                 redirect_stdout(log):
                if rc:
                    with self.assertRaises(subprocess.CalledProcessError):
                        hosted.main(out)
                else:
                    hosted.main(out)
            return calls, fake_prepare, out.getvalue(), log.getvalue()

        report_file.parent.mkdir(parents=True, exist_ok=True)
        report_file.write_text('stale-report', encoding='ascii')
        with patch.object(hosted.subprocess, 'check_output', side_effect=[commit + '\n', b'{}', b'{}', b'']):
            calls, fake_prepare, summary, log = run_hosted('full', '2/4')
        self.assertEqual(fake_prepare.call_count, 1)
        self.assertEqual(calls[0][-2:], ['--root-shard', '2/4'])
        self.assertIn('| root shard 2/4\n', summary)
        self.assertIn('CHECK root-shard 2/4\n', log)
        self.assertFalse(report_file.exists())

        with patch.object(hosted.subprocess, 'check_output', side_effect=[commit + '\n', b'{}', b'{}', b'']):
            calls, _, summary, _ = run_hosted('full', '', stdout='CHECK root\nCHECK complete\n')
        self.assertNotIn('--root-shard', calls[0])
        self.assertNotIn('root shard', summary)
        self.assertFalse(report_file.exists())

        # Failed sharded and unsharded root runs seal both assertion failures and unexpected skips with no plaintext leak.
        secret_records = (json.dumps({'name': 'secret-assert', 'file': '/trial/repo/test/a.test.ts', 'line': 7}) + '\n'
                          + json.dumps({'name': 'secret-skip', 'unexpectedSkip': True}) + '\n').encode()
        for shard_value, stdout_text in (
            ('3/4', 'CHECK root-shard 3/4\nCHECK failed root\n'),
            ('', 'CHECK failed root\n'),
        ):
            with self.subTest(shard=shard_value):
                with patch.object(hosted.subprocess, 'check_output', side_effect=[commit + '\n', b'{}', b'{}', b'']):
                    _, _, summary, log = run_hosted('full', shard_value, rc=1, stdout=stdout_text, records=secret_records)
                self.assertNotIn('secret-assert', summary + log)
                self.assertNotIn('secret-skip', summary + log)
                if shard_value:
                    self.assertIn(f'CHECK root-shard {shard_value}\n', log)
                _, pem, _ = summary.split('```')
                self.assertTrue(report_file.is_file())
                self.assertEqual(report_file.stat().st_mode & 0o777, 0o600)
                file_bytes = report_file.read_bytes()
                self.assertEqual(file_bytes, pem.lstrip('\n').encode('ascii'))
                self.assertNotIn(b'secret-assert', file_bytes)
                self.assertNotIn(b'secret-skip', file_bytes)
                # Decrypt with real openssl outside the mock patch.
                opened = subprocess.run(['openssl', 'cms', '-decrypt', '-binary', '-inform', 'PEM', '-inkey', 'private.pem'],
                                        cwd=self.directory, input=file_bytes, capture_output=True, check=True).stdout
                self.assertEqual(json.loads(opened)['tests'], [
                    {'name': 'secret-assert', 'file': 'a.test.ts', 'line': 7},
                    {'name': 'secret-skip', 'unexpectedSkip': True},
                ])

        for mode, bad_shard, expected in (
            ('cli', '1/4', 'only for full rounds'),
            ('unpacked', '1/4', 'only for full rounds'),
            ('full', '0/4', 'whole numbers from 1 to 999'),
            ('full', '5/4', 'must not exceed total'),
            ('full', ' ', 'whole numbers from 1 to 999'),
            ('full', '01/4', 'whole numbers from 1 to 999'),
        ):
            report_file.write_text('stale-report', encoding='ascii')
            with self.subTest(mode=mode, shard=bad_shard), \
                 patch.dict(os.environ, {'MODE': mode, 'ROOT_SHARD': bad_shard, 'HEAD_REVISION': commit,
                                         'GITHUB_SHA': commit, 'ImageVersion': '20261214.36.1',
                                         'ENCRYPTED_REPORT_FILE': str(report_file)}), \
                 patch.object(hosted, 'prepare', side_effect=AssertionError('should not prepare')):
                with self.assertRaisesRegex(ValueError, expected):
                    hosted.main(StringIO())
            self.assertFalse(report_file.exists())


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

    def select_matrix_rows(self, workflow, supports_shard, diff_rc):
        script = textwrap.dedent(workflow.split("python3 -I - <<'PY'\n", 1)[1].split('\n          PY', 1)[0])
        with tempfile.TemporaryDirectory() as tmp:
            summary, output = Path(tmp) / 'summary.md', Path(tmp) / 'output.txt'
            fake_bin = Path(tmp) / 'bin'
            fake_bin.mkdir()
            fake_git = fake_bin / 'git'
            show_body = ('print("--root-shard"); sys.exit(0)' if supports_shard else 'sys.exit(0)')
            fake_git.write_text(
                f'#!{sys.executable}\n'
                'import sys\n'
                f'if sys.argv[1] == "diff": sys.exit({diff_rc})\n'
                'if sys.argv[1] == "show" and sys.argv[2].endswith(":platform/check.py"):\n'
                f'    {show_body}\n'
                'sys.exit(2)\n',
                encoding='utf8',
            )
            fake_git.chmod(0o755)
            env = {
                'PATH': f'{fake_bin}:{os.environ.get("PATH", "/usr/bin:/bin")}',
                'GITHUB_EVENT_NAME': 'pull_request',
                'GITHUB_STEP_SUMMARY': str(summary),
                'GITHUB_OUTPUT': str(output),
                'BASE': 'a' * 40,
                'GITHUB_SHA': 'b' * 40,
            }
            subprocess.run([sys.executable, '-I', '-c', script], env=env, check=True, capture_output=True, text=True)
            matrix_line = next(l for l in output.read_text(encoding='utf8').splitlines() if l.startswith('matrix='))
            return summary.read_text(encoding='utf8'), json.loads(matrix_line.split('=', 1)[1])['include']

    def test_workflow_keeps_macos_runners_blocked(self):
        workflow = (Path(__file__).resolve().parent.parent / '.github/workflows/platform.yml').read_text(encoding='utf8')
        self.assertFalse(re.search(r'runs-on:\s*(?:macos-26|xcode-27)\b', workflow))
        self.assertIn('**Blocked, not passed:** Windows Server 2025 x64 (windows-2025), macOS 26 arm64 (macos-26) and macOS 27 arm64 (xcode-27).', workflow)
        for supports_shard in (False, True):
            for diff_rc in (0, 1):
                with self.subTest(supports_shard=supports_shard, diff_rc=diff_rc):
                    summary_text, rows = self.select_matrix_rows(workflow, supports_shard, diff_rc)
                    self.assertIn('**Blocked, not passed:**', summary_text)
                    self.assertIn('macos-26', summary_text)
                    self.assertIn('xcode-27', summary_text)
                    expected_rows = ([dict(node='24', mode='full', shard=f'{i}/4') for i in range(1, 5)]
                                     if supports_shard else [dict(node='24', mode='full')])
                    if diff_rc == 1:
                        expected_rows += [dict(node='24', mode='unpacked'), dict(node='22.18.0', mode='cli'), dict(node='26', mode='cli')]
                    self.assertEqual(rows, expected_rows)
                    self.assertFalse(any('macos' in str(r) or 'xcode' in str(r) for r in rows))

    def test_workflow_uploads_encrypted_report_artifact_on_failure(self):
        workflow = (Path(__file__).resolve().parent.parent / '.github/workflows/platform.yml').read_text(encoding='utf8')
        select_job, rest = workflow.split('\n  python-tests:\n', 1)
        python_job, platform_job = rest.split('\n  platform:\n', 1)
        self.assertNotIn('upload-artifact', select_job)
        self.assertNotIn('upload-artifact', python_job)

        stage_step = platform_job.split('      - name: Stage locked archives, then run offline\n', 1)[1].split('      - name: Name encrypted test report\n', 1)[0]
        name_step = platform_job.split('      - name: Name encrypted test report\n', 1)[1].split('      - name: Upload encrypted test report\n', 1)[0]
        upload_step = platform_job.split('      - name: Upload encrypted test report\n', 1)[1]
        gate = "failure() && steps.platform-check.outcome == 'failure' && steps.platform-check.outputs.report-file != ''"
        self.assertIn('id: platform-check\n', stage_step)
        self.assertNotIn('ENCRYPTED_REPORT_FILE:', stage_step)
        self.assertIn(f'if: {gate}\n', name_step)
        self.assertIn('id: encrypted-report\n', name_step)
        self.assertIn(f"if: {gate} && steps.encrypted-report.outcome == 'success'\n", upload_step)
        self.assertRegex(upload_step, r'(?m)^\s+uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9(?:\s+#.*)?$')
        self.assertIn('name: ${{ steps.encrypted-report.outputs.name }}\n', upload_step)
        self.assertIn('path: ${{ steps.platform-check.outputs.report-file }}\n', upload_step)
        self.assertIn('if-no-files-found: ignore\n', upload_step)
        self.assertIn('retention-days: 7\n', upload_step)

        # Exercise the staging step's actual report-dir and handoff logic across exit and file-type cases.
        stage_script = textwrap.dedent(stage_step.split('run: |\n', 1)[1])
        handoff_script = 'set -eu\ncontroller="$FAKE_CONTROLLER"\n' + stage_script[stage_script.index('report_dir=$(mktemp'):]
        for label, body, want_rc, want_file in (
            ('pass-with-file', 'open(os.environ["ENCRYPTED_REPORT_FILE"], "w").write("x"); sys.exit(0)', 0, False),
            ('fail-no-file', 'sys.exit(1)', 1, False),
            ('fail-symlink', 't=os.path.join(os.environ["RUNNER_TEMP"], "t"); open(t, "w").write("x"); os.symlink(t, os.environ["ENCRYPTED_REPORT_FILE"]); sys.exit(1)', 1, False),
            ('fail-directory', 'os.mkdir(os.environ["ENCRYPTED_REPORT_FILE"]); sys.exit(1)', 1, False),
            ('fail-regular-file', 'open(os.environ["ENCRYPTED_REPORT_FILE"], "w").write("cms"); sys.exit(7)', 7, True),
        ):
            with self.subTest(handoff=label), tempfile.TemporaryDirectory() as tmp:
                runner_temp = Path(tmp) / 'runner-temp'
                runner_temp.mkdir()
                step_output = Path(tmp) / 'github-output.txt'
                step_output.write_text('', encoding='utf8')
                fake_bin = Path(tmp) / 'bin'
                fake_bin.mkdir()
                fake_py = fake_bin / 'python3'
                fake_py.write_text(f'#!{sys.executable}\nimport os, sys\n{body}\n', encoding='utf8')
                fake_py.chmod(0o755)
                env = {
                    'PATH': f'{fake_bin}:/usr/bin:/bin',
                    'RUNNER_TEMP': str(runner_temp),
                    'FAKE_CONTROLLER': str(tmp),
                    'GITHUB_OUTPUT': str(step_output),
                }
                proc = subprocess.run(['/bin/bash', '-c', handoff_script], env=env, capture_output=True, text=True)
                self.assertEqual(proc.returncode, want_rc)
                lines = step_output.read_text(encoding='utf8').splitlines()
                if want_file:
                    self.assertEqual(len(lines), 1)
                    self.assertTrue(lines[0].startswith('report-file='))
                    handed = Path(lines[0].split('=', 1)[1])
                    self.assertEqual(handed.name, 'encrypted-test-report.pem')
                    self.assertEqual(handed.parent.parent, runner_temp)
                    self.assertEqual(handed.parent.stat().st_mode & 0o777, 0o700)
                    self.assertTrue(handed.is_file() and not handed.is_symlink())
                else:
                    self.assertEqual(lines, [])

        env_block = name_step.split('        env:\n', 1)[1].split('        run: |\n', 1)[0]
        bindings = dict(re.findall(r'^\s+([A-Z_]+): \$\{\{ matrix\.([a-z]+) \}\}$', env_block, re.M))
        self.assertEqual(bindings, {'NODE': 'node', 'MODE': 'mode', 'ROOT_SHARD': 'shard'})

        expected_names = {
            ('full', '24', '1/4'): 'encrypted-test-report-full-node-24-shard-1-4',
            ('full', '24', '2/4'): 'encrypted-test-report-full-node-24-shard-2-4',
            ('full', '24', '3/4'): 'encrypted-test-report-full-node-24-shard-3-4',
            ('full', '24', '4/4'): 'encrypted-test-report-full-node-24-shard-4-4',
            ('full', '24', ''): 'encrypted-test-report-full-node-24',
            ('unpacked', '24', ''): 'encrypted-test-report-unpacked-node-24',
            ('cli', '22.18.0', ''): 'encrypted-test-report-cli-node-22.18.0',
            ('cli', '26', ''): 'encrypted-test-report-cli-node-26',
        }
        name_script = textwrap.dedent(name_step.split('run: |\n', 1)[1])
        seen_keys = set()
        for supports_shard in (False, True):
            for diff_rc in (0, 1):
                with self.subTest(supports_shard=supports_shard, diff_rc=diff_rc), tempfile.TemporaryDirectory() as tmp:
                    _, rows = self.select_matrix_rows(workflow, supports_shard, diff_rc)
                    names = []
                    for row in rows:
                        step_output = Path(tmp) / 'name-output.txt'
                        step_output.write_text('', encoding='utf8')
                        step_env = {'PATH': '/usr/bin:/bin', 'GITHUB_OUTPUT': str(step_output)}
                        for env_key, matrix_key in bindings.items():
                            step_env[env_key] = row.get(matrix_key, '')
                        subprocess.run(['/bin/bash', '-c', name_script], env=step_env, check=True, capture_output=True, text=True)
                        name_line = step_output.read_text(encoding='utf8').strip()
                        self.assertTrue(name_line.startswith('name='))
                        artifact_name = name_line.split('=', 1)[1]
                        key = (row['mode'], row['node'], row.get('shard', ''))
                        self.assertEqual(artifact_name, expected_names[key])
                        self.assertIsNone(re.search(r'["*:<>|?\r\n/\\]', artifact_name))
                        self.assertLessEqual(len(artifact_name), 255)
                        seen_keys.add(key)
                        names.append(artifact_name)
                    self.assertEqual(len(names), len(set(names)))
        self.assertEqual(seen_keys, set(expected_names))


if __name__ == '__main__':
    unittest.main()
