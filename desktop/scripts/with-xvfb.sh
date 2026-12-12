#!/bin/sh
set -eu

# Without DRM devices, probing NVIDIA's EGL vendor can abort Xvfb during GLX startup.
screen="-screen 0 1600x1000x24"
if [ ! -d /dev/dri ]; then
  mesa=/usr/share/glvnd/egl_vendor.d/50_mesa.json
  if [ -r "$mesa" ]; then
    export __EGL_VENDOR_LIBRARY_FILENAMES="$mesa"
  else
    screen="$screen -extension GLX"
  fi
fi

# Use the display xvfb-run allocated, including for the reader's clipboard check.
unset WAYLAND_DISPLAY
export XDG_SESSION_TYPE=x11
exec xvfb-run -a -s "$screen" sh -c '
  export PACKDECK_TEST_DISPLAY="$DISPLAY"
  exec "$@"
' sh "$@"
