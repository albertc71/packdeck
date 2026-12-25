#!/bin/sh
# Runs a command on an X display of its own. Xvfb runs in a mount namespace whose /tmp is a private folder, so its socket
# and lock file never touch the computer's shared /tmp/.X11-unix or lock files, and it listens on no abstract socket
# name or TCP port. Clients reach it only by its socket's full path in DISPLAY, and only with this run's cookie. The
# command never starts unless that display is up. It also gets no session bus, so nothing it starts can put a tray icon
# or a notification on the desktop.
set -eu

# Xvfb's supervision below needs GNU timeout 9.5 or later. Earlier releases can leave their command running, or signal
# an unrelated process after a failed fork, when a signal arrives as they start it. Others, such as BusyBox's, treat a
# duration of 0 as a deadline and stop their command through a separate watcher that signals its saved process ID.
# PACKDECK_TIMEOUT_BACKPORT=1 accepts an earlier GNU release whose distribution has applied 9.5's two timeout fixes.
gnu=$(timeout --version 2>/dev/null | sed -n '1s/^timeout (GNU coreutils) \([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2/p')
if [ -z "$gnu" ]; then
  echo "This command needs the timeout from GNU coreutils 9.5 or later." >&2
  exit 1
fi
major=${gnu% *}
minor=${gnu#* }
if { [ "$major" -lt 9 ] || { [ "$major" -eq 9 ] && [ "$minor" -lt 5 ]; }; } && [ "${PACKDECK_TIMEOUT_BACKPORT:-}" != 1 ]; then
  echo "This command needs the timeout from GNU coreutils 9.5 or later; this one is $major.$minor." >&2
  echo "Set PACKDECK_TIMEOUT_BACKPORT=1 if your distribution has applied 9.5's two timeout race fixes to it." >&2
  exit 1
fi

# Without DRM devices, probing NVIDIA's EGL vendor can abort Xvfb during GLX startup.
glx=""
if [ ! -d /dev/dri ]; then
  mesa=/usr/share/glvnd/egl_vendor.d/50_mesa.json
  if [ -r "$mesa" ]; then
    export __EGL_VENDOR_LIBRARY_FILENAMES="$mesa"
  else
    glx="-extension GLX"
  fi
fi

dir=$(mktemp -d "${TMPDIR:-/tmp}/packdeck-xvfb.XXXXXX")
trap 'rm -rf "$dir"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Xvfb in its private /tmp sees no other server, so the number is chosen here: one no X server this script can see,
# through its own /tmp and network namespace, shows any sign of using, with no lock file, no socket file, and no
# listening socket of that name in /proc/net/unix, which also lists abstract names and sockets whose file was removed.
# A stale lock or socket file counts as in use, since its server may be alive in another PID namespace. A client with
# the same view that falls back to the number alone then reaches no server.
n=0
while [ -e "/tmp/.X$n-lock" ] || [ -e "/tmp/.X11-unix/X$n" ] || [ -L "/tmp/.X11-unix/X$n" ] ||
  grep -Eq " @?/tmp/\\.X11-unix/X$n\$" /proc/net/unix 2>/dev/null; do
  n=$((n + 1))
done
mkdir "$dir/tmp"
socket="$dir/tmp/.X11-unix/X$n"
# A Unix socket address holds at most 107 bytes of path.
if [ "${#socket}" -gt 107 ]; then
  echo "The display's socket path, $socket, is too long for a socket; set TMPDIR to a shorter folder." >&2
  exit 1
fi

# Xvfb sees $dir/tmp as /tmp. Binding it there needs a mount namespace, which an unprivileged user gets inside a user
# namespace of its own; this checks both before anything starts, so a refusal is named here.
# shellcheck disable=SC2016
if ! refusal=$(unshare --user --map-root-user --mount sh -c 'mount --bind "$1" /tmp' sh "$dir/tmp" 2>&1); then
  echo "This command runs Xvfb in a user and mount namespace of its own, so it needs unprivileged user namespaces:" >&2
  echo "$refusal" >&2
  exit 1
fi

# The server reads every cookie in its file whatever display the entry names, and libxcb looks up the cookie for a
# display given as a socket path under display 0, so one entry for :0 serves both. xauth reads it on standard input,
# which keeps the cookie out of every process's arguments.
cookie=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
: >"$dir/tmp/auth"
printf 'add :0 . %s\n' "$cookie" | xauth -q -f "$dir/tmp/auth" source -
mkfifo "$dir/ready" "$dir/stop" "$dir/ended"
# Xvfb writes in $dir for as long as it runs, such as Mesa's shader cache when HOME is under /tmp, so $dir is removed only
# once Xvfb has ended. Two FIFOs tell when, so nothing here signals or waits for a process ID. Xvfb is told to stop once
# no process has `stop` open for writing, which only this script does, so also when this script is killed. `ended` ends
# once no process has it open for writing, which every process that starts or runs Xvfb inherits. Opening a FIFO for
# reading and writing at once never blocks. The clean-up opens `ended` for reading before it closes this script's own
# end, since opening it afterwards would block for good when Xvfb is long gone.
exec 8<>"$dir/stop" 9<>"$dir/ended"
clean_up() {
  # A second signal would end this script here and leave $dir behind.
  trap '' HUP INT TERM
  exec 7<"$dir/ended" 8>&- 9>&-
  if ! timeout 30 cat <&7; then
    echo "Xvfb was still running 30 s after it was told to stop, so its folder, $dir, is left." >&2
    exit 1
  fi
  # NFS keeps a removed file that is still open under another name, which would keep $dir from being removed.
  exec 7<&-
  rm -rf "$dir"
}
trap clean_up EXIT
# Xvfb runs under timeout, the only process that signals or reaps it, so this script never signals a process ID that
# could by then belong to another process. unshare and the shell after it each replace themselves with the next
# program, so timeout's child is Xvfb itself. timeout's parent is a keeper shell that ends when `stop` does. The kernel
# sends SIGTERM when the keeper ends, however it ends; timeout passes it on and sends SIGKILL 5 s later if Xvfb is still
# running. Its duration of 0 sets no limit of its own. The keeper ignores a signal sent to this script's whole process
# group, such as a closed terminal's, so the display stays until the command has finished with it.
# The kernel's signal is armed before the readiness FIFO is opened, which blocks until the reader below opens it, and the
# shell that opens it first checks the keeper is still its parent, so a launcher that ends first strands no writer.
# -nolisten local turns off Xvfb's abstract socket name, which X clients try before a display's socket file. Inside a
# sandbox with a /tmp of its own that shares the network namespace, the number chosen above can be a desktop display's
# whose files this script cannot see, such as a compositor's :1 with no abstract name; that name would draw its clients.
# shellcheck disable=SC2016,SC2086
sh -c 'start=$1; shift; setpriv --pdeathsig TERM sh -c "$start" sh "$$" "$@" & trap "" HUP INT TERM; read -r _' \
  sh '[ "$PPID" = "$1" ] || exit 1; ready=$2; shift 2; exec timeout -k 5 0 "$@" 3>"$ready"' \
  "$dir/ready" unshare --user --map-root-user --mount sh -c 'mount --bind "$1" /tmp || exit 1; shift; exec "$@"' \
  sh "$dir/tmp" Xvfb ":$n" -displayfd 3 -auth /tmp/auth -nolisten tcp -nolisten local -screen 0 1600x1000x24 $glx \
  <"$dir/stop" 8>&- 2>"$dir/xvfb.log" &
# Xvfb writes its display number once it accepts connections; one that has not within 30 s is stopped unused.
display=$(timeout 30 head -n 1 "$dir/ready" 8>&- 9>&-) || :
if [ "$display" != "$n" ]; then
  echo "Xvfb did not start a display; the last lines it wrote:" >&2
  tail -n 20 "$dir/xvfb.log" >&2
  exit 1
fi

unset WAYLAND_DISPLAY
status=0
# Unsetting the address would not do: D-Bus clients then connect to $XDG_RUNTIME_DIR/bus. `disabled:` names no
# transport, so connecting fails at once. The command gets neither FIFO, so a process it leaves running keeps no display.
DISPLAY="$socket" XAUTHORITY="$dir/tmp/auth" XDG_SESSION_TYPE=x11 PACKDECK_TEST_DISPLAY="$socket" \
  DBUS_SESSION_BUS_ADDRESS=disabled: "$@" 8>&- 9>&- || status=$?
exit "$status"
