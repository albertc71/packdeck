"""Use only an allowlist of programs. A private HOME alone still exposes system agent installs."""
from pathlib import Path
import os


TOOLS = '''sh bash env cat echo printf test true false ls chmod mkdir rmdir rm cp mv ln touch readlink realpath dirname basename
sed grep tr head tail awk cut sort tee wc uniq find xargs expr date du df sleep kill id ps stat uname arch mktemp which whoami
od mkfifo timeout setpriv xauth Xvfb xkbcomp git python3 script base64 unshare tar gzip xz bzip2 ar dpkg-deb dpkg ldd getconf
file dd sync cmp diff readelf strip md5sum sha256sum nproc nice ionice setsid mountpoint fusermount fusermount3'''.split()


def command(work, node, kind):
    if not os.getuid():
        raise PermissionError('Use an unprivileged account')
    args = ['/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
            '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/run', '--dir', '/var/lib/xkb', '--dir', '/tmp/.X11-unix',
            '--bind', str(work), '/trial', '--chdir', '/trial/repo', '--hostname', 'trial',
            '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64']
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
    for tool in TOOLS:
        source = Path('/usr/bin') / tool
        if source.is_file():
            args.extend(['--ro-bind', str(source.resolve()), str(source)])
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
    for name in ('passwd', 'hosts'):
        args.extend(['--ro-bind', str(work / name), '/etc/' + name])
    for key, value in {'HOME': '/trial/home', 'PATH': '/opt/node/bin:/usr/bin', 'LANG': 'C.UTF-8',
                       'SHELL': '/bin/sh', 'TMPDIR': '/tmp', 'USER': 'trial', 'XDG_CACHE_HOME': '/trial/cache',
                       'OUTSIDE_NET': os.readlink('/proc/self/ns/net'), 'OUTSIDE_PID': os.readlink('/proc/self/ns/pid')}.items():
        args.extend(['--setenv', key, value])
    return args + ['/opt/node/bin/node', 'desktop/platform/check.mjs']
