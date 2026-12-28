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
            env = {'MODE': mode, 'HEAD_REVISION': commit, 'GITHUB_SHA': commit, 'ImageVersion': '20261214.36.1'}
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

        with patch.object(hosted.subprocess, 'check_output', side_effect=[commit + '\n', b'{}', b'{}', b'']):
            calls, fake_prepare, summary, log = run_hosted('full', '2/4')
        self.assertEqual(fake_prepare.call_count, 1)
        self.assertEqual(calls[0][-2:], ['--root-shard', '2/4'])
        self.assertIn('| root shard 2/4\n', summary)
        self.assertIn('CHECK root-shard 2/4\n', log)

        with patch.object(hosted.subprocess, 'check_output', side_effect=[commit + '\n', b'{}', b'{}', b'']):
            calls, _, summary, _ = run_hosted('full', '', stdout='CHECK root\nCHECK complete\n')
        self.assertNotIn('--root-shard', calls[0])
        self.assertNotIn('root shard', summary)

        # Failed sharded root run seals both assertion failures and unexpected skips with no plaintext leak.
        secret_records = (json.dumps({'name': 'secret-assert', 'file': '/trial/repo/test/a.test.ts', 'line': 7}) + '\n'
                          + json.dumps({'name': 'secret-skip', 'unexpectedSkip': True}) + '\n').encode()
        with patch.object(hosted.subprocess, 'check_output', side_effect=[commit + '\n', b'{}', b'{}', b'']):
            _, _, summary, log = run_hosted('full', '3/4', rc=1,
                                            stdout='CHECK root-shard 3/4\nCHECK failed root\n',
                                            records=secret_records)
        self.assertNotIn('secret-assert', summary + log)
        self.assertNotIn('secret-skip', summary + log)
        self.assertIn('CHECK root-shard 3/4\n', log)
        _, pem, _ = summary.split('```')
        # Decrypt with real openssl outside the mock patch.
        opened = subprocess.run(['openssl', 'cms', '-decrypt', '-binary', '-inform', 'PEM', '-inkey', 'private.pem'],
                                cwd=self.directory, input=pem.encode(), capture_output=True, check=True).stdout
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
            with self.subTest(mode=mode, shard=bad_shard), \
                 patch.dict(os.environ, {'MODE': mode, 'ROOT_SHARD': bad_shard, 'HEAD_REVISION': commit,
                                         'GITHUB_SHA': commit, 'ImageVersion': '20261214.36.1'}), \
                 patch.object(hosted, 'prepare', side_effect=AssertionError('should not prepare')):
                with self.assertRaisesRegex(ValueError, expected):
                    hosted.main(StringIO())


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
        markers = {
            'platform/hosted.py': 'ROOT_SHARD',
            'platform/check.py': '--root-shard',
            'platform/linux.py': 'PACKDECK_ROOT_SHARD',
            'platform/output.py': 'root-shard',
        }
        paths = tuple(markers)
        for present_mask in range(1 << len(paths)):
            present = {paths[bit]: markers[paths[bit]] for bit in range(len(paths)) if present_mask & (1 << bit)}
            expected_sharded = len(present) == len(paths)
            for diff_rc in (0, 1):
                with self.subTest(present=sorted(present), diff_rc=diff_rc), tempfile.TemporaryDirectory() as tmp:
                    summary, output = Path(tmp) / 'summary.md', Path(tmp) / 'output.txt'
                    fake_bin = Path(tmp) / 'bin'
                    fake_bin.mkdir()
                    fake_git = fake_bin / 'git'
                    present_json = json.dumps(present)
                    fake_git.write_text(
                        f'#!{sys.executable}\n'
                        'import json, sys\n'
                        'if sys.argv[1] == "diff": sys.exit(' + str(diff_rc) + ')\n'
                        'if sys.argv[1] == "show":\n'
                        '    target = sys.argv[2].split(":", 1)[1]\n'
                        f'    present = json.loads({present_json!r})\n'
                        '    if target in present:\n'
                        '        print(present[target])\n'
                        '        sys.exit(0)\n'
                        '    sys.exit(128)\n'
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
                    summary_text = summary.read_text(encoding='utf8')
                    self.assertIn('**Blocked, not passed:**', summary_text)
                    self.assertIn('macos-26', summary_text)
                    self.assertIn('xcode-27', summary_text)
                    matrix_line = next(l for l in output.read_text(encoding='utf8').splitlines() if l.startswith('matrix='))
                    rows = json.loads(matrix_line.split('=', 1)[1])['include']
                    expected_rows = ([dict(node='24', mode='full', shard=f'{i}/4') for i in range(1, 5)]
                                     if expected_sharded else [dict(node='24', mode='full')])
                    if diff_rc == 1:
                        expected_rows += [dict(node='24', mode='unpacked'), dict(node='22.18.0', mode='cli'), dict(node='26', mode='cli')]
                    self.assertEqual(rows, expected_rows)
                    self.assertFalse(any('macos' in str(r) or 'xcode' in str(r) for r in rows))


if __name__ == '__main__':
    unittest.main()
