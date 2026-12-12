#!/bin/sh
# Runs a command on an X display of its own: Xvfb picks a free display number and reports it once it accepts
# connections, and admits only clients holding this run's cookie. The command never starts unless that display is up.
set -eu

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
xvfb=""
stop() {
  if [ -n "$xvfb" ]; then kill "$xvfb" 2>/dev/null || :; wait "$xvfb" 2>/dev/null || :; fi
  rm -rf "$dir"
}
trap stop EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# The server reads every cookie in its file whatever display the entry names, so the cookie is in place before the
# display number is known; the client's entry for that number is added once Xvfb reports it.
cookie=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
: >"$dir/server"
: >"$dir/client"
xauth -q -f "$dir/server" add :0 . "$cookie"
mkfifo "$dir/ready"
# shellcheck disable=SC2086
Xvfb -displayfd 3 -auth "$dir/server" -nolisten tcp -screen 0 1600x1000x24 $glx 3>"$dir/ready" 2>"$dir/xvfb.log" &
xvfb=$!
display=""
read -r display <"$dir/ready" || :
case "$display" in
  "" | *[!0-9]*)
    echo "Xvfb did not start a display; the last lines it wrote:" >&2
    tail -n 20 "$dir/xvfb.log" >&2
    exit 1
    ;;
esac
xauth -q -f "$dir/client" add ":$display" . "$cookie"

unset WAYLAND_DISPLAY
status=0
DISPLAY=":$display" XAUTHORITY="$dir/client" XDG_SESSION_TYPE=x11 PACKDECK_TEST_DISPLAY=":$display" "$@" || status=$?
exit "$status"
