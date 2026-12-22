"""Unit and bounded formal checks for the direct unisolated macOS arm64 host adapter."""
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from itertools import product
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check
import mac
import output

EXPECTED_FREE_BYTES = 15 * (1024 ** 3)
EXPECTED_AGENT_BINS = ('agy', 'claude', 'codex', 'grok')
EXPECTED_SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'


def make_fake_node(folder, version='v24.24.0', *, with_npm=True, agent_bins=()):
    """Create a stand-in node bin directory for adapter tests without touching the system."""
    bin_dir = Path(folder) / 'bin'
    bin_dir.mkdir(parents=True, exist_ok=True)
    node = bin_dir / 'node'
    node.write_text(f'#!/bin/sh\nif [ "$1" = "-v" ]; then printf "%s\\n" "{version}"; exit 0; fi\nexit 0\n')
    node.chmod(0o700)
    if with_npm:
        npm = bin_dir / 'npm'
        npm.write_text('#!/bin/sh\nexit 0\n')
        npm.chmod(0o700)
    for name in agent_bins:
        agent = bin_dir / name
        agent.write_text('#!/bin/sh\nexit 0\n')
        agent.chmod(0o700)
    return node


class PrerequisiteRule(unittest.TestCase):
    """Intent: docs/platform-checks.md direct unisolated macOS host opt-in prerequisites.
    Rule: a direct macOS platform check starts project code only on macOS arm64 with an explicit
    --unisolated-mac-host opt-in, a non-root user, an official Node 24 binary beside npm in a directory
    with no real agent binaries, Git at /usr/bin/git, and at least 15 GiB of free disk.
    """

    def test_every_combination_of_host_prerequisites(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            usage = shutil.disk_usage(root)
            cases = 0
            for darwin_arm64, non_root, good_node, no_agents, enough_disk in product((False, True), repeat=5):
                case_dir = root / f'case-{cases}'
                node = make_fake_node(
                    case_dir,
                    version='v24.24.0' if good_node else 'v25.9.0',
                    with_npm=good_node,
                    agent_bins=() if no_agents else ('codex',),
                )
                plat = 'darwin' if darwin_arm64 else 'linux'
                mach = 'arm64' if darwin_arm64 else 'x86_64'
                uid = 501 if non_root else 0
                free = EXPECTED_FREE_BYTES if enough_disk else EXPECTED_FREE_BYTES - 1
                allowed = darwin_arm64 and non_root and good_node and no_agents and enough_disk
                with patch.object(mac.sys, 'platform', plat), \
                     patch.object(mac.platform, 'machine', return_value=mach), \
                     patch.object(mac.os, 'geteuid', return_value=uid), \
                     patch.object(mac.shutil, 'disk_usage', return_value=usage._replace(free=free)), \
                     patch.object(mac, 'macos_version', return_value='26.6.2'):
                    if allowed:
                        with mac.Host(node) as host:
                            self.assertEqual((host.platform, host.arch, host.os), ('darwin', 'arm64', 'macos-26.6.2'))
                    else:
                        expected = mac.LowDisk if (darwin_arm64 and non_root and good_node and no_agents and not enough_disk) else mac.Unsupported
                        with self.assertRaises(expected, msg=(darwin_arm64, non_root, good_node, no_agents, enough_disk)):
                            with mac.Host(node):
                                pass
                cases += 1
            self.assertEqual(cases, 32)

    def test_refuses_every_real_agent_binary_beside_node_and_missing_npm(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in EXPECTED_AGENT_BINS:
                node = make_fake_node(root / f'with-{name}', agent_bins=(name,))
                with self.subTest(agent=name), self.assertRaises(mac.Unsupported):
                    mac.verify_node(node)
            no_npm = make_fake_node(root / 'no-npm', with_npm=False)
            with self.assertRaises(mac.Unsupported):
                mac.verify_node(no_npm)
            for bad_version in ('v22.18.0', 'v25.9.0', 'v24.0', ''):
                node = make_fake_node(root / f'ver-{bad_version or "empty"}', version=bad_version)
                with self.subTest(version=bad_version), self.assertRaises(mac.Unsupported):
                    mac.verify_node(node)


class BoundaryAndCleanupRule(unittest.TestCase):
    """Intent: docs/platform-checks.md direct unisolated macOS host opt-in prerequisites.
    Rule: no trial process outlives a round, whatever its outcome (normal exit, exit 0 without
    CHECK complete, nonzero failure, or interrupt); every direct macOS round runs with a scrubbed
    environment pointing HOME and TMPDIR inside its scratch folder and PATH restricted to the
    Node 24 bin directory and system directories, reports CHECK complete only after confirming zero
    trial processes remain, stops lingering trial processes while the scratch folder still exists,
    and removes the scratch folder and read-only candidate files whatever happens.
    """

    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.folder = Path(scratch.name).resolve()
        (self.folder / 'cache').mkdir()
        (self.folder / 'cache' / 'ready').touch()
        self.source = self.folder / 'source'
        self.source.mkdir()
        for args in (['init', '-q'], ['add', 'file'], ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
                                                         'commit', '-qm', 'file']):
            if args[0] == 'add':
                (self.source / 'file').write_text('file')
            subprocess.run(['git', *args], cwd=self.source, check=True)
        self.revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=self.source, text=True).strip()
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(self.source)

    def test_scrubbed_environment_drops_host_secrets_and_homebrew(self):
        work = self.folder / 'work'
        node_dir = self.folder / 'node24/bin'
        env = mac.build_env(work, node_dir, 'tester', '2')
        self.assertEqual(env['HOME'], str(work / 'home'))
        self.assertEqual(env['TMPDIR'], str(work / 'tmp'))
        self.assertEqual(env['PATH'], f'{node_dir}:{EXPECTED_SYSTEM_PATH}')
        self.assertEqual(env['PACKDECK_UNISOLATED_MAC_HOST'], '1')
        self.assertEqual(env['PACKDECK_TEST_CONCURRENCY'], '2')
        self.assertNotIn('/opt/homebrew/bin', env['PATH'])
        self.assertEqual(set(env), {'HOME', 'TMPDIR', 'PATH', 'USER', 'LOGNAME', 'LANG',
                                    'PACKDECK_UNISOLATED_MAC_HOST', 'PACKDECK_TEST_CONCURRENCY'})
        env_bad_conc = mac.build_env(work, node_dir, 'tester', '0')
        self.assertNotIn('PACKDECK_TEST_CONCURRENCY', env_bad_conc)

    def test_remaining_pids_detects_command_line_and_lsof_handles_excluding_self(self):
        work = self.folder / 'trial-root'
        prefix = str(work.resolve())
        ps = f'  101 /usr/bin/other\n  202 {prefix}/installed/Packdeck.app/Contents/MacOS/Packdeck\n  303 {prefix}/repo/script\n'
        lsof = f'p303\nn{prefix}/repo\np404\nn{prefix}/home/file\np505\nn/tmp/elsewhere\n'
        self.assertEqual(mac.remaining_pids(work, ps, lsof, self_pid=303), {202, 404})
        self.assertEqual(mac.remaining_pids(work, '  101 /usr/bin/other\n', 'p505\nn/tmp/elsewhere\n', self_pid=101), set())

    def test_every_outcome_candidate_and_drain_combination(self):
        dmg = self.folder / 'Packdeck.dmg'
        dmg.write_bytes(b'fake-dmg-bytes')
        import hashlib
        dmg_sha = hashlib.sha256(dmg.read_bytes()).hexdigest()
        manifest = self.folder / 'candidate.json'
        manifest.write_text(json.dumps({
            'revision': self.revision,
            'kind': 'dmg',
            'package': {'path': 'Packdeck.dmg', 'sha256': dmg_sha},
        }))

        usage = shutil.disk_usage(self.folder)
        cases = 0
        for outcome, with_candidate, leaked in product(('normal', 'incomplete', 'fail', 'interrupt'), (False, True), (False, True)):
            case_dir = self.folder / f'run-{cases}'
            case_dir.mkdir()
            record_file = case_dir / 'seen.json'
            node = make_fake_node(case_dir)
            node.write_text(
                f'#!{sys.executable}\n'
                'import json, os, signal, sys\n'
                'from pathlib import Path\n'
                'if sys.argv[1:] == ["-v"]:\n'
                '    print("v24.24.0")\n'
                '    raise SystemExit(0)\n'
                'work = Path.cwd().parent\n'
                'cand = work / "candidate" / "Packdeck.dmg"\n'
                'cand_ro = (not os.access(cand, os.W_OK)) if cand.exists() else None\n'
                f'Path({str(record_file)!r}).write_text(json.dumps({{"env": dict(os.environ), "work": str(work), "cand_ro": cand_ro}}))\n'
                f'outcome = {outcome!r}\n'
                'if outcome == "interrupt":\n'
                '    os.kill(os.getppid(), signal.SIGINT)\n'
                '    signal.pause()\n'
                'print("CHECK unisolated-host darwin arm64 v24.24.0")\n'
                'if outcome == "incomplete":\n'
                '    raise SystemExit(0)\n'
                'if outcome == "fail":\n'
                '    print("CHECK failed guards")\n'
                '    raise SystemExit(1)\n'
                'print("CHECK workers-drained")\n'
                'print("CHECK complete")\n'
            )
            node.chmod(0o700)
            argv = ['check.py', str(self.folder / 'cache'), 'installed' if with_candidate else 'guards',
                    '--unisolated-mac-host', '--node', str(node),
                    *(('--manifest', str(manifest)) if with_candidate else ())]
            out, err = StringIO(), StringIO()
            alive = {99999} if leaked else set()
            killed = []
            real_kill = os.kill

            def fake_left(work):
                self.assertTrue(Path(work).exists(), 'process reap ran after scratch folder was deleted')
                return set(alive)

            def fake_kill(pid, sig):
                if pid == 99999:
                    killed.append((pid, sig))
                    alive.discard(pid)
                    return
                real_kill(pid, sig)

            with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'secret', 'PACKDECK_HOME': '/should/drop'}, clear=False), \
                 patch.object(check.sys, 'platform', 'darwin'), \
                 patch.object(check.platform, 'machine', return_value='arm64'), \
                 patch.object(mac.sys, 'platform', 'darwin'), \
                 patch.object(mac.platform, 'machine', return_value='arm64'), \
                 patch.object(mac.shutil, 'disk_usage', return_value=usage._replace(free=EXPECTED_FREE_BYTES)), \
                 patch.object(mac, 'macos_version', return_value='26.6.2'), \
                 patch.object(mac, 'DRAIN_SECONDS', 0), \
                 patch.object(mac, 'left_processes', side_effect=fake_left), \
                 patch.object(mac.os, 'kill', side_effect=fake_kill), \
                 patch.object(check.sys, 'argv', argv), \
                 redirect_stdout(out), redirect_stderr(err):
                if outcome == 'interrupt':
                    with self.assertRaises(KeyboardInterrupt):
                        check.main()
                elif outcome in ('fail', 'incomplete'):
                    with self.assertRaises(RuntimeError):
                        check.main()
                elif leaked:
                    with self.assertRaises(mac.WorkerRemained):
                        check.main()
                else:
                    check.main()
            seen = json.loads(record_file.read_text())
            work_path = Path(seen['work'])
            self.assertFalse(work_path.exists(), f'scratch dir leaked on {(outcome, with_candidate, leaked)}')
            self.assertNotIn('ANTHROPIC_API_KEY', seen['env'])
            self.assertNotIn('PACKDECK_HOME', seen['env'])
            self.assertEqual(seen['env']['HOME'], str(work_path / 'home'))
            self.assertEqual(seen['env']['TMPDIR'], str(work_path / 'tmp'))
            self.assertEqual(seen['env']['PATH'], f'{node.parent}:{EXPECTED_SYSTEM_PATH}')
            self.assertEqual(seen['env']['PACKDECK_UNISOLATED_MAC_HOST'], '1')
            if with_candidate:
                self.assertTrue(seen['cand_ro'], 'candidate file must be read-only during installed run')
            if leaked:
                self.assertEqual(killed, [(99999, signal.SIGKILL)], f'lingering PID not killed on {(outcome, with_candidate)}')
            else:
                self.assertEqual(killed, [])
            lines = out.getvalue().splitlines()
            if outcome == 'normal' and not leaked:
                self.assertIn('CHECK OS macos-26.6.2 arm64', lines)
                self.assertEqual(lines[-3:], ['CHECK unisolated-host darwin arm64 v24.24.0',
                                              'CHECK workers-drained', 'CHECK complete'])
            else:
                self.assertNotIn('CHECK complete', lines)
                self.assertNotIn('CHECK workers-drained', lines)
            cases += 1
        self.assertEqual(cases, 16)

    def test_reap_processes_raises_when_pid_survives_sigkill(self):
        killed = []
        with patch.object(mac, 'left_processes', return_value={88888}), \
             patch.object(mac.os, 'kill', side_effect=lambda pid, sig: killed.append((pid, sig))):
            with self.assertRaises(mac.WorkerRemained):
                mac.reap_processes(self.folder, timeout=0)
        self.assertEqual(killed, [(88888, signal.SIGKILL)])


class ControllerAndOutput(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.folder = Path(scratch.name).resolve()
        (self.folder / 'cache').mkdir()
        (self.folder / 'cache' / 'ready').touch()

    def test_cli_refuses_bare_darwin_other_hosts_and_invalid_flags(self):
        bad_cases = [
            ('darwin', 'arm64', ['check.py', str(self.folder / 'cache'), 'guards'], 'Blocked: no supported private desktop and loopback adapter'),
            ('linux', 'x86_64', ['check.py', str(self.folder / 'cache'), 'guards', '--unisolated-mac-host'], 'macOS arm64'),
            ('darwin', 'x86_64', ['check.py', str(self.folder / 'cache'), 'guards', '--unisolated-mac-host'], 'macOS arm64'),
            ('darwin', 'arm64', ['check.py', str(self.folder / 'cache'), 'unpacked', '--unisolated-mac-host'], 'guards, cli, smoke, full, installed and broad'),
            ('darwin', 'arm64', ['check.py', str(self.folder / 'cache'), 'guards', '--unisolated-mac-host', '--attempts-fd', '5'], 'traces no network attempts'),
            ('linux', 'x86_64', ['check.py', str(self.folder / 'cache'), 'guards', '--node', '/tmp/node'], '--node is only for --unisolated-mac-host'),
        ]
        for plat, mach, argv, expected_msg in bad_cases:
            err = StringIO()
            with self.subTest(argv=argv), \
                 patch.object(check.sys, 'platform', plat), \
                 patch.object(check.platform, 'machine', return_value=mach), \
                 patch.object(check.sys, 'argv', argv), \
                 redirect_stderr(err):
                with self.assertRaises(SystemExit) as exited:
                    check.main()
                self.assertNotEqual(exited.exception.code, 0)
                self.assertIn(expected_msg, err.getvalue())

    def test_summary_accepts_only_honest_unisolated_darwin_arm64_records(self):
        for line in ('CHECK OS macos-26.6.2 arm64', 'CHECK unisolated-host darwin arm64 v24.24.0',
                     'CHECK Electron 45.6.1 display=Aqua'):
            self.assertEqual(output.checked(line), line)
        for line in ('CHECK OS macos-26.6.2 x64', 'CHECK contained darwin arm64 v24.24.0',
                     'CHECK contained darwin x64 v24.24.0', 'CHECK unisolated-host darwin x64 v24.24.0',
                     'CHECK unisolated-host linux x64 v24.24.0', 'CHECK unisolated-host win32 x64 v24.24.0'):
            with self.assertRaises(ValueError, msg=line):
                output.checked(line)

    def test_detach_mount_invokes_hdiutil_only_for_mounted_path(self):
        mount = self.folder / 'mount'
        mount.mkdir()
        with patch.object(mac.os.path, 'ismount', return_value=False), \
             patch.object(mac.subprocess, 'run') as mocked_run:
            mac.detach_mount(self.folder)
            mocked_run.assert_not_called()
        with patch.object(mac.os.path, 'ismount', return_value=True), \
             patch.object(mac.subprocess, 'run') as mocked_run:
            mac.detach_mount(self.folder)
            mocked_run.assert_called_once()
            self.assertEqual(mocked_run.call_args.args[0], ['/usr/bin/hdiutil', 'detach', '-force', str(mount)])

    def test_prepare_stages_darwin_arm64_builder_archives(self):
        import base64
        import hashlib
        import io
        import tarfile
        import prepare

        root = self.folder / 'proj'
        (root / 'desktop').mkdir(parents=True)
        electron_tar = io.BytesIO()
        with tarfile.open(fileobj=electron_tar, mode='w:gz') as tar:
            payload = json.dumps({'electron-v45.6.1-darwin-arm64.zip': hashlib.sha256(b'electron-zip').hexdigest()}).encode()
            info = tarfile.TarInfo('package/checksums.json')
            info.size = len(payload)
            tar.addfile(info, io.BytesIO(payload))
        electron_bytes = electron_tar.getvalue()
        electron_sha512 = 'sha512-' + base64.b64encode(hashlib.sha512(electron_bytes).digest()).decode()
        (root / 'package-lock.json').write_text(json.dumps({'packages': {'': {}}}))
        (root / 'desktop/package-lock.json').write_text(json.dumps({
            'packages': {
                '': {},
                'node_modules/electron': {
                    'version': '45.6.1',
                    'resolved': 'https://registry.npmjs.org/electron/-/electron-45.6.1.tgz',
                    'integrity': electron_sha512,
                },
            },
        }))
        fetched = []

        def fake_fetch(url, file):
            file.parent.mkdir(parents=True, exist_ok=True)
            fetched.append((url, str(file.relative_to(cache))))
            if url.endswith('electron-45.6.1.tgz'):
                file.write_bytes(electron_bytes)
            elif url.endswith('electron-v45.6.1-darwin-arm64.zip'):
                file.write_bytes(b'electron-zip')
            else:
                file.write_bytes(b'builder-archive')

        cache = self.folder / 'staged-darwin'
        with patch.object(prepare, 'fetch', side_effect=fake_fetch):
            prepare.prepare(root, cache, broad=True, target='darwin-arm64')
        builder_paths = [rel for _, rel in fetched if rel.startswith('builder/')]
        self.assertEqual(builder_paths, [
            'builder/7zip@1.0.0/7zip-darwin-arm64.tar.gz',
            'builder/dmg-builder@1.2.5/dmgbuild-bundle-arm64-75c8a6c.tar.gz',
        ])
        self.assertTrue((cache / 'ready').is_file())


if __name__ == '__main__':
    unittest.main()
