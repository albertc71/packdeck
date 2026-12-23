"""Checks of the Linux sandbox's memory limit. They need no Bubblewrap, no Node and no limit on the computer."""
from itertools import product
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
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


if __name__ == '__main__':
    unittest.main()
