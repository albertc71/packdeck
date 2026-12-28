"""Use only an allowlist of programs. A private HOME alone still exposes system agent installs."""
from pathlib import Path
import math
import os
import re
import subprocess

from output import parse_root_shard


TOOLS = '''sh bash env cat echo printf test true false ls chmod mkdir rmdir rm cp mv ln touch readlink realpath dirname basename
sed grep tr head tail awk cut sort tee wc uniq find xargs expr date du df sleep kill id ps stat uname arch mktemp which whoami
od mkfifo setpriv xauth Xvfb xkbcomp git python3 script base64 unshare tar gzip xz bzip2 ar dpkg-deb dpkg ldd getconf
file dd sync cmp diff readelf strip md5sum sha256sum nproc nice ionice setsid mountpoint fusermount fusermount3'''.split()


def gnu_timeout():
    backport = os.environ.get('PACKDECK_TIMEOUT_BACKPORT') == '1'
    for name in ('/usr/bin/timeout', '/usr/bin/gnutimeout'):
        if not Path(name).is_file():
            continue
        result = subprocess.run([name, '--version'], env={'LC_ALL': 'C'}, capture_output=True, text=True)
        match = re.match(r'(?:gnu)?timeout \(GNU coreutils\) (\d+)\.(\d+)', result.stdout)
        if not result.returncode and match and (tuple(map(int, match.groups())) >= (9, 5) or backport):
            return str(Path(name).resolve()), backport
    raise RuntimeError('Need GNU timeout 9.5+ or an explicitly verified backport')


MEMBERSHIP = Path('/proc/self/cgroup')
CGROUPS = Path('/sys/fs/cgroup')


def limit(file):
    text = file.read_text().strip()
    return math.inf if text == 'max' else int(text)


def memory_limits():
    # Node sizes its heap to the lower of these two files, and to the whole computer's memory when either is missing or
    # zero; the kernel then kills a run held to less. Node reads only its own group, but the kernel also enforces the
    # limits of the groups around it, so show the lowest limit above zero under both names. Mounting the group's folder
    # instead would also show the tests its processes and usage.
    group = re.search('^0::(.+)$', MEMBERSHIP.read_text(), re.M) if MEMBERSHIP.is_file() else None
    if not group:
        return []
    folder = CGROUPS / group[1].lstrip('/')
    groups = [path for path in (folder, *folder.parents) if path.is_relative_to(CGROUPS)]
    files = [path / name for path in groups for name in ('memory.max', 'memory.high') if (path / name).is_file()]
    lowest = min((file for file in files if 0 < limit(file) < math.inf), key=limit, default=None)
    if not lowest:
        return []
    return ['--ro-bind', str(lowest), '/sys/fs/cgroup/memory.max', '--ro-bind', str(lowest), '/sys/fs/cgroup/memory.high']


def command(work, node, kind, mode, root_shard=None):
    if not os.getuid():
        raise PermissionError('Use an unprivileged account')
    shard = None
    if root_shard is not None:
        if mode != 'full':
            raise ValueError('Root sharding is only for full rounds')
        index, total = parse_root_shard(root_shard)
        shard = f'{index}/{total}'
    args = ['/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
            '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/run', '--dir', '/var/lib/xkb', '--dir', '/tmp/.X11-unix',
            '--bind', str(work), '/trial', '--chdir', '/trial/repo', '--hostname', 'trial',
            '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64']
    # The tools mounted from the staged cache below are the same files under the writable /trial. Keep that path
    # read-only too, or an install script could change a tool before the boundary uses it.
    for tool in ('rust', 'strace', 'fuse'):
        if (work / 'cache' / tool).exists():
            args.extend(['--ro-bind', str(work / 'cache' / tool), '/trial/cache/' + tool])
    for folder in ('/usr/lib', '/usr/lib64', '/usr/share/fonts', '/usr/share/fontconfig', '/usr/share/X11', '/usr/share/xkeyboard-config-2',
                   '/usr/share/glvnd', '/usr/share/icu', '/usr/share/locale', '/usr/share/git-core', '/usr/share/mime',
                   '/usr/share/glib-2.0', '/usr/share/zoneinfo', '/etc/fonts', '/etc/ld.so.cache', '/etc/mime.types'):
        if Path(folder).is_symlink() and folder == '/usr/lib64':
            args.extend(['--symlink', 'lib', folder])
        elif Path(folder).exists():
            args.extend(['--ro-bind', folder, folder])
    for directory in Path('/usr/lib').iterdir():
        if any(x in directory.name.lower() for x in ('claude', 'codex', 'grok', 'antigravity', 'node_modules')) and directory.is_dir():
            args.extend(['--tmpfs', str(directory)])
    # The private Xvfb launcher mounts its own /tmp; the desktop stall check reads socket peers with ss.
    desktop_tools = [] if mode in ('cli', 'guards') else ['mount', 'ss']
    for tool in TOOLS + desktop_tools:
        source = Path('/usr/bin') / tool
        if source.is_file():
            args.extend(['--ro-bind', str(source.resolve()), str(source)])
    # Only the desktop stages run under strace, so a root round needs none on the host.
    if mode not in ('cli', 'guards', 'root'):
        trace = Path('/usr/bin/strace')
        if not trace.is_file():
            trace = work / 'cache/strace'
        args.extend(['--ro-bind', str(trace), '/usr/bin/strace'])
    if mode not in ('cli', 'guards'):
        timeout, backport = gnu_timeout()
        args.extend(['--ro-bind', timeout, '/usr/bin/timeout'])
        if backport:
            args.extend(['--setenv', 'PACKDECK_TIMEOUT_BACKPORT', '1'])
    concurrency = os.environ.get('PACKDECK_TEST_CONCURRENCY', '')
    if re.fullmatch(r'[1-9][0-9]*', concurrency):
        args.extend(['--setenv', 'PACKDECK_TEST_CONCURRENCY', concurrency])
    if shard is not None:
        args.extend(['--setenv', 'PACKDECK_ROOT_SHARD', shard])
    if (work / 'candidate').is_dir():
        args.extend(['--ro-bind', str(work / 'candidate'), '/trial/candidate'])
    if mode in ('full', 'broad', 'unpacked'):
        # A toolchain staged by prepare.py --rust wins over the host's. Locate it by path: it must never run here,
        # outside the boundary.
        rust = work / 'cache/rust'
        if not rust.is_dir():
            rust = Path(subprocess.check_output(['rustc', '--print', 'sysroot'], cwd=work, text=True).strip())
        # A distro sysroot can be /usr. Never remount the unmasked system library tree.
        lib = rust / 'lib'
        args.extend(['--ro-bind', str(lib / 'rustlib'), '/opt/rust/lib/rustlib'])
        for library in lib.iterdir():
            if library.is_file() and re.fullmatch(r'lib(rustc_driver-|LLVM[-.])[A-Za-z0-9._+-]+', library.name):
                args.extend(['--ro-bind', str(library.resolve()), '/opt/rust/lib/' + library.name])
        args.extend(['--setenv', 'CARGO_HOME', '/trial/cache/cargo',
                     '--setenv', 'CARGO_BUILD_JOBS', '2', '--setenv', 'CARGO_NET_OFFLINE', 'true'])
        for tool in ('cargo', 'rustc'):
            args.extend(['--ro-bind', str(rust / 'bin' / tool), '/opt/rust/bin/' + tool])
        for tool in ('cc', 'ld', 'as'):
            args.extend(['--ro-bind', str((Path('/usr/bin') / tool).resolve()), '/usr/bin/' + tool])
        # Debian and Ubuntu keep GCC's collect2 and LTO linker plugin here; /usr/lib/gcc holds only a link to the
        # plugin. Without them every link fails: "-fuse-linker-plugin, but liblto_plugin.so not found".
        if Path('/usr/libexec/gcc').is_dir():
            args.extend(['--ro-bind', '/usr/libexec/gcc', '/usr/libexec/gcc'])
    if kind == 'deb':
        args.extend(['--ro-bind', '/opt/Packdeck', '/opt/Packdeck'])
    if kind == 'AppImage':
        args.extend(['--symlink', '/proc/self/mounts', '/etc/mtab'])
        args.extend(['--dev-bind', '/dev/fuse', '/dev/fuse'])
        if (work / 'cache/fuse/usr/lib/libfuse.so.2').exists():
            args.extend(['--setenv', 'LD_LIBRARY_PATH', '/trial/cache/fuse/usr/lib',
                         '--ro-bind', str(work / 'cache/fuse/usr/bin/fusermount'), '/usr/bin/fusermount'])
    npm = node.parent.parent / 'lib/node_modules/npm'
    args.extend(['--ro-bind', str(node), '/opt/node/bin/node', '--ro-bind', str(npm), '/opt/node/lib/node_modules/npm',
                 '--symlink', '../lib/node_modules/npm/bin/npm-cli.js', '/opt/node/bin/npm'])
    (work / 'passwd').write_text(f'trial:x:{os.getuid()}:{os.getgid()}:trial:/trial/home:/bin/sh\n')
    (work / 'hosts').write_text('127.0.0.1 localhost trial\n::1 localhost\n')
    # No local resolver fallback: a missed hosts entry must register a route miss in this disconnected namespace.
    (work / 'resolv.conf').write_text('nameserver 192.0.2.53\noptions attempts:1 timeout:1\n')
    for name in ('passwd', 'hosts', 'resolv.conf'):
        args.extend(['--ro-bind', str(work / name), '/etc/' + name])
    args.extend(memory_limits())
    for key, value in {'HOME': '/trial/home', 'PATH': '/opt/node/bin:/opt/rust/bin:/usr/bin', 'LANG': 'C.UTF-8',
                       'SHELL': '/bin/sh', 'TMPDIR': '/tmp', 'USER': 'trial', 'XDG_CACHE_HOME': '/trial/cache',
                       'OUTSIDE_NET': os.readlink('/proc/self/ns/net'), 'OUTSIDE_PID': os.readlink('/proc/self/ns/pid')}.items():
        args.extend(['--setenv', key, value])
    return args + ['/opt/node/bin/node', 'desktop/platform/check.mjs']
