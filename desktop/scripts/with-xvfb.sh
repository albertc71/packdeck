#!/bin/sh
# Runs a command on an X display of its own: Xvfb picks a free display number and reports it once it accepts
# connections, and admits only clients holding this run's cookie. The command never starts unless that display is up.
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

# The server reads every cookie in its file whatever display the entry names, so the cookie is in place before the
# display number is known; the client's entry for that number is added once Xvfb reports it. xauth reads the entries
# on standard input, which keeps the cookie out of every process's arguments.
cookie=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
: >"$dir/server"
: >"$dir/client"
printf 'add :0 . %s\n' "$cookie" | xauth -q -f "$dir/server" source -
mkfifo "$dir/ready"
# Xvfb runs under timeout, the only process that signals or reaps it, so this script never signals a process ID that
# could by then belong to another process. The kernel sends SIGTERM when this shell exits, however it exits; timeout
# passes it on and sends SIGKILL 5 s later if Xvfb is still running. Its duration of 0 sets no limit of its own.
# That signal is armed before the readiness FIFO is opened, which blocks until the reader below opens it, and the
# shell that opens it first checks this launcher is still its parent, so a launcher that ends first strands no writer.
# shellcheck disable=SC2016,SC2086
setpriv --pdeathsig TERM sh -c '[ "$PPID" = "$1" ] || exit 1; ready=$2; shift 2; exec timeout -k 5 0 "$@" 3>"$ready"' \
  sh "$$" "$dir/ready" Xvfb -displayfd 3 -auth "$dir/server" -nolisten tcp -screen 0 1600x1000x24 $glx \
  2>"$dir/xvfb.log" &
# Xvfb writes its display number once it accepts connections; one that has not within 30 s is stopped unused.
display=$(timeout 30 head -n 1 "$dir/ready") || :
case "$display" in
  "" | *[!0-9]*)
    echo "Xvfb did not start a display; the last lines it wrote:" >&2
    tail -n 20 "$dir/xvfb.log" >&2
    exit 1
    ;;
esac
printf 'add :%s . %s\n' "$display" "$cookie" | xauth -q -f "$dir/client" source -

unset WAYLAND_DISPLAY
status=0
DISPLAY=":$display" XAUTHORITY="$dir/client" XDG_SESSION_TYPE=x11 PACKDECK_TEST_DISPLAY=":$display" "$@" || status=$?
exit "$status"
