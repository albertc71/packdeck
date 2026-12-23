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
    Rule: the sandbox shows the lowest memory limit set on the check or on any group around it, and shows none when none
    is set.
    """

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name)

    def set_limits(self, folder, limits):
        folder.mkdir(parents=True, exist_ok=True)
        for name, value in limits.items():
            (folder / name).write_text(f'{value}\n')

    def shown(self, args):
        mounts = [args[at:at + 3] for at in range(len(args) - 2) if args[at + 2].startswith('/sys')]
        self.assertTrue(all(how == '--ro-bind' for how, _, _ in mounts), mounts)
        return {place: Path(file).read_text().strip() for _, file, place in mounts}

    def test_every_limit_on_the_check_and_two_groups_around_it(self):
        # A group whose parent does not hand it the memory controller has neither file.
        states = [{}] + [{'memory.max': most, 'memory.high': high} for most, high in product(('max', GIB, 2 * GIB), repeat=2)]
        path = ['user.slice', 'user-1000.slice', 'run-check.scope']
        for case, chain in enumerate(product(states, repeat=3)):
            root = self.scratch / str(case)
            for depth, limits in enumerate(chain, 1):
                self.set_limits(root.joinpath(*path[:depth]), limits)
            expected = {}
            if any(value != 'max' for limits in chain for value in limits.values()):
                for name in ('memory.max', 'memory.high'):
                    numbers = [limits[name] for limits in chain if limits.get(name, 'max') != 'max']
                    expected['/sys/fs/cgroup/' + name] = str(min(numbers)) if numbers else 'max'
            with self.subTest(chain), patch.object(linux, 'CGROUPS', root):
                self.assertEqual(self.shown(linux.memory_limits('/' + '/'.join(path))), expected)
        self.assertEqual(case, 999)

    def test_the_sandbox_the_check_starts_shows_the_limit_of_its_own_group(self):
        own = Path('/proc/self/cgroup').read_text().split('0::/', 1)[1].strip()
        self.set_limits(self.scratch / 'groups' / own, {'memory.max': 2 * GIB, 'memory.high': 'max'})
        with patch.object(linux, 'CGROUPS', self.scratch / 'groups'):
            args = linux.command(self.scratch, Path('/opt/node/bin/node'), None, 'guards')
        self.assertEqual(self.shown(args), {'/sys/fs/cgroup/memory.max': '2147483648', '/sys/fs/cgroup/memory.high': 'max'})


if __name__ == '__main__':
    unittest.main()
