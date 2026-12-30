"""Checks of the Linux sandbox's memory limit and of its root rounds. They need no Bubblewrap, no Node and no limit on the
computer."""
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from itertools import product
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check
import linux

GIB = 1024 ** 3


class MemoryLimit(unittest.TestCase):
    """Intent: the full check finishes inside a memory limit set on it, because the tests in its sandbox size their
    memory to that limit.
    Rule: the sandbox shows the lowest memory limit above zero set on the check or on any group around it, and shows none
    when none is set.
    """

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name)
        self.membership = self.scratch / 'membership'
        self.enterContext(patch.object(linux, 'MEMBERSHIP', self.membership))

    def set_limits(self, folder, limits):
        folder.mkdir(parents=True, exist_ok=True)
        for name, value in limits.items():
            (folder / name).write_text(f'{value}\n')

    def shown(self, args):
        mounts = [args[at:at + 3] for at in range(len(args) - 2) if args[at + 2].startswith('/sys')]
        self.assertTrue(all(how == '--ro-bind' for how, _, _ in mounts), mounts)
        return {place: Path(file).read_text().strip() for _, file, place in mounts}

    def test_every_limit_on_the_check_and_two_groups_around_it(self):
        # A group whose parent does not hand it the memory controller has neither file. Node 24 reads a zero as no limit.
        states = [{}] + [{'memory.max': most, 'memory.high': high}
                         for most, high in product(('max', GIB, 2 * GIB), ('max', 0, GIB, 2 * GIB))]
        path = ['user.slice', 'user-1000.slice', 'run-check.scope']
        self.membership.write_text('0::/' + '/'.join(path) + '\n')
        for case, chain in enumerate(product(states, repeat=3)):
            root = self.scratch / str(case)
            for depth, limits in enumerate(chain, 1):
                self.set_limits(root.joinpath(*path[:depth]), limits)
            numbers = [value for limits in chain for value in limits.values() if value not in ('max', 0)]
            names = ('/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory.high') if numbers else ()
            expected = {name: str(min(numbers)) for name in names}
            with self.subTest(chain), patch.object(linux, 'CGROUPS', root):
                self.assertEqual(self.shown(linux.memory_limits()), expected)
        self.assertEqual(case, 2196)

    def test_the_command_that_starts_the_check(self):
        # docs/platform-checks.md: with no limit the launcher can find, the round starts as it does without one.
        self.set_limits(self.scratch / 'groups/user.slice/run-check.scope', {'memory.max': 2 * GIB, 'memory.high': 'max'})
        version_1 = '4:memory:/user.slice/run-check.scope\n1:name=systemd:/user.slice/run-check.scope\n'
        both = {'/sys/fs/cgroup/memory.max': '2147483648', '/sys/fs/cgroup/memory.high': '2147483648'}
        for membership, expected in ((None, {}), (version_1, {}), ('0::/user.slice/run-check.scope\n', both)):
            if membership:
                self.membership.write_text(membership)
            with self.subTest(membership), patch.object(linux, 'CGROUPS', self.scratch / 'groups'):
                args = linux.command(self.scratch, Path('/opt/node/bin/node'), None, 'guards')
                self.assertEqual(self.shown(args), expected)


class RootRounds(unittest.TestCase):
    """Intent: a root test that depends on the sandbox's settings, groups or tools meets them before a push, without the
    full round's desktop install.
    Rule: a root round hands the sandbox exactly the named tests, and only root tests committed at HEAD. Anything else is
    refused, saying why, before a sandbox starts.
    Rule: its sandbox shows every tool a desktop round's does except strace, which only desktop stages use.
    Only the sandbox's command is a stand-in.
    """

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name).resolve()
        source, self.cache = self.scratch / 'source', self.scratch / 'cache'
        (source / 'test/fixtures').mkdir(parents=True)
        self.cache.mkdir()
        (self.cache / 'ready').touch()
        for name in ('one.test.ts', 'two words.test.ts', 'helper.ts', 'fixtures/inner.test.ts'):
            (source / 'test' / name).touch()
        for args in (['init', '-q'], ['add', '.'],
                     ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'files']):
            subprocess.run(['git', *args], cwd=source, check=True)
        (source / 'test/uncommitted.test.ts').touch()
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(source)

    def round(self, *args, script='echo "CHECK complete"'):
        """Run check.py with a stand-in sandbox. Returns what the sandbox was given, its error output and how it ended."""
        given, err, ended = self.scratch / 'given', StringIO(), None
        given.unlink(missing_ok=True)
        stand_in = ['/bin/sh', '-c', f'printf "%s\\n" "$@" > "{given}"; {script}', 'sandbox']
        with patch.object(check.sys, 'platform', 'linux'), patch.object(check.platform, 'machine', return_value='x86_64'), \
             patch.object(check.shutil, 'which', return_value='/usr/bin/node'), \
             patch.object(check.sys, 'argv', ['check.py', str(self.cache), *args]), \
             patch.object(linux, 'command', return_value=stand_in), redirect_stdout(StringIO()), redirect_stderr(err):
            try:
                check.main()
            except (Exception, SystemExit) as raised:
                ended = raised
        return given.read_text().splitlines() if given.exists() else None, err.getvalue(), ended

    def test_sigterm_removes_only_the_rounds_work_directory(self):
        driver = r'''
import runpy
import shutil
import signal
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

launcher, cache, phase = sys.argv[1:]
sys.path.insert(0, str(Path(launcher).parent))
import linux

mkdtemp, copytree, rmtree = tempfile.mkdtemp, shutil.copytree, shutil.rmtree

def allocate(*args, **kwargs):
    path = mkdtemp(*args, **kwargs)
    print('allocated', flush=True)
    if phase == 'allocation':
        signal.raise_signal(signal.SIGTERM)
    return path

def stage(*args, **kwargs):
    if phase == 'staging':
        signal.raise_signal(signal.SIGTERM)
    return copytree(*args, **kwargs)

def remove(*args, **kwargs):
    if phase in ('staging', 'cleanup', 'failed-cleanup'):
        signal.raise_signal(signal.SIGTERM)
    return rmtree(*args, **kwargs)

script = {'sandbox': 'kill -TERM "$PPID"; exit 1', 'failed-cleanup': 'exit 1'}.get(phase, 'echo "CHECK complete"')
sys.argv = [launcher, cache, 'guards']
with patch.object(tempfile, 'mkdtemp', allocate), patch.object(shutil, 'copytree', stage), \
     patch.object(shutil, 'rmtree', remove), patch.object(shutil, 'which', return_value='/usr/bin/node'), \
     patch.object(linux, 'command', return_value=['/bin/sh', '-c', script]):
    runpy.run_path(launcher, run_name='__main__')
'''
        for phase in ('allocation', 'staging', 'sandbox', 'cleanup', 'failed-cleanup', 'normal'):
            with self.subTest(phase=phase):
                tmp = self.scratch / phase
                sibling = tmp / 'packdeck-other'
                sibling.mkdir(parents=True)
                keep = sibling / 'keep'
                keep.write_text('not part of this round')
                result = subprocess.run([sys.executable, '-I', '-B', '-c', driver, check.__file__, str(self.cache), phase],
                                        env={'HOME': str(self.scratch), 'PATH': '/usr/bin:/bin', 'TMPDIR': str(tmp)},
                                        capture_output=True, text=True, timeout=20)
                self.assertIn('allocated', result.stdout)
                self.assertEqual(list(tmp.iterdir()), [sibling], result)
                self.assertEqual(keep.read_text(), 'not part of this round')
                self.assertEqual(result.returncode, 0 if phase == 'normal' else -signal.SIGTERM, result)
                if phase == 'normal':
                    self.assertIn('CHECK complete', result.stdout)
                elif phase != 'cleanup':
                    self.assertNotIn('CHECK complete', result.stdout)

    def test_the_sandbox_gets_exactly_the_named_tests(self):
        for names in (['test/one.test.ts'], ['test/two words.test.ts', 'test/one.test.ts']):
            with self.subTest(names):
                given, _, ended = self.round('root', *names)
                self.assertIsNone(ended)
                self.assertEqual((given[0], given[4:]), ('root', names))

    def test_a_failed_root_round_does_not_pass(self):
        _, _, ended = self.round('root', 'test/one.test.ts', script='echo "CHECK failed root"; exit 1')
        self.assertIsInstance(ended, RuntimeError)

    def test_anything_but_committed_root_tests_is_refused_before_a_sandbox_starts(self):
        not_committed = 'is not a root test file committed at HEAD'
        refused = [(['root'], 'root needs the test files to run'), (['guards', 'test/one.test.ts'], 'no other mode takes any'),
                   (['root', 'test/one.test.ts', '--windows-guest', 'vm'], 'root is not supported by the Windows guest')]
        refused += [(['root', 'test/one.test.ts', name], f'{name} {not_committed}')
                    for name in ('test/missing.test.ts', 'test/uncommitted.test.ts', 'test/helper.ts', 'test/fixtures/inner.test.ts',
                                 'one.test.ts', './test/one.test.ts', 'test/*.test.ts', 'test', '')]
        for args, why in refused:
            with self.subTest(args):
                given, err, ended = self.round(*args)
                self.assertIsNone(given)
                self.assertEqual(getattr(ended, 'code', ended), 2)
                self.assertIn(why, err)

    def test_the_sandbox_shows_every_desktop_tool_but_strace(self):
        def programs(mode):
            args = linux.command(self.scratch, Path('/opt/node/bin/node'), None, mode)
            return {place for how, _, place in zip(args, args[1:], args[2:]) if how == '--ro-bind' and place.startswith('/usr/bin/')}

        # GNU timeout can be missing where these tests run.
        with patch.object(linux, 'gnu_timeout', return_value=('/usr/bin/gnutimeout', False)):
            self.assertEqual(programs('smoke') - programs('root'), {'/usr/bin/strace'})
            self.assertIn('/usr/bin/timeout', programs('root'))
            self.assertLessEqual(programs('root'), programs('smoke'))


class RootShardRounds(unittest.TestCase):
    """Intent: full Linux rounds can split the root suite with --root-shard while failing closed on invalid shards,
    other modes/targets, or missing/mismatched CHECK root-shard evidence.
    """

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name).resolve()
        source, self.cache = self.scratch / 'source', self.scratch / 'cache'
        source.mkdir()
        self.cache.mkdir()
        (self.cache / 'ready').touch()
        (source / 'file.txt').write_text('x')
        for args in (['init', '-q'], ['add', '.'],
                     ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'file']):
            subprocess.run(['git', *args], cwd=source, check=True)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(source)

    def test_linux_command_forwards_root_shard(self):
        (self.scratch / 'cache' / 'rust' / 'lib' / 'rustlib').mkdir(parents=True, exist_ok=True)
        (self.scratch / 'cache' / 'strace').touch()
        with patch.object(linux, 'gnu_timeout', return_value=('/usr/bin/gnutimeout', False)):
            args = linux.command(self.scratch, Path('/opt/node/bin/node'), None, 'full', root_shard='2/4')
            pairs = [(args[i + 1], args[i + 2]) for i in range(len(args) - 2) if args[i] == '--setenv']
            self.assertIn(('PACKDECK_ROOT_SHARD', '2/4'), pairs)

            plain = linux.command(self.scratch, Path('/opt/node/bin/node'), None, 'full')
            self.assertNotIn('PACKDECK_ROOT_SHARD', plain)

    def test_check_py_passes_root_shard_and_requires_matching_record(self):
        for shard, script, expected_error in (
            ('1/4', 'echo "CHECK root-shard 1/4"; echo "CHECK complete"', None),
            ('4/4', 'echo "CHECK root-shard 4/4"; echo "CHECK complete"', None),
            ('1/4', 'echo "CHECK complete"', 'Missing root shard evidence'),
            ('1/4', 'echo "CHECK root-shard 2/4"; echo "CHECK complete"', 'Missing root shard evidence'),
        ):
            with self.subTest(shard=shard, script=script):
                seen = []
                def fake_command(work, node, kind, mode, root_shard=None):
                    seen.append((mode, root_shard))
                    return ['/bin/sh', '-c', script, 'sandbox']
                out, err = StringIO(), StringIO()
                with patch.object(check.sys, 'platform', 'linux'), \
                     patch.object(check.platform, 'machine', return_value='x86_64'), \
                     patch.object(check.shutil, 'which', return_value='/usr/bin/node'), \
                     patch.object(check.sys, 'argv', ['check.py', str(self.cache), 'full', '--root-shard', shard]), \
                     patch.object(linux, 'command', side_effect=fake_command), \
                     redirect_stdout(out), redirect_stderr(err):
                    if expected_error:
                        with self.assertRaisesRegex(RuntimeError, expected_error):
                            check.main()
                    else:
                        check.main()
                self.assertEqual(seen, [('full', shard)])

    def test_check_py_refuses_invalid_or_misplaced_root_shard(self):
        refused = [
            (['guards', '--root-shard', '1/4'], 'only for isolated Linux full rounds'),
            (['cli', '--root-shard', '1/4'], 'only for isolated Linux full rounds'),
            (['smoke', '--root-shard', '1/4'], 'only for isolated Linux full rounds'),
            (['broad', '--root-shard', '1/4'], 'only for isolated Linux full rounds'),
            (['unpacked', '--root-shard', '1/4'], 'only for isolated Linux full rounds'),
            (['full', '--root-shard', '1/4', '--windows-guest', 'vm'], 'only for isolated Linux full rounds'),
            (['full', '--root-shard', '0/4'], 'whole numbers from 1 to 999'),
            (['full', '--root-shard', '5/4'], 'must not exceed total'),
            (['full', '--root-shard', '01/4'], 'whole numbers from 1 to 999'),
            (['full', '--root-shard', '1/1000'], 'whole numbers from 1 to 999'),
            (['full', '--root-shard', ''], 'whole numbers from 1 to 999'),
        ]
        for args, why in refused:
            with self.subTest(args=args), \
                 patch.object(check.sys, 'platform', 'linux'), \
                 patch.object(check.platform, 'machine', return_value='x86_64'), \
                 patch.object(check.sys, 'argv', ['check.py', str(self.cache), *args]), \
                 patch.object(linux, 'command', side_effect=AssertionError('should not start sandbox')), \
                 redirect_stdout(StringIO()), redirect_stderr(StringIO()) as err:
                with self.assertRaises(SystemExit) as ctx:
                    check.main()
                self.assertEqual(ctx.exception.code, 2)
                self.assertIn(why, err.getvalue())


if __name__ == '__main__':
    unittest.main()
