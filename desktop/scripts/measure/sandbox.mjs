import fs from "node:fs";
import os from "node:os";

export const inside = "/tmp/measure";

// The arguments that make bwrap run a command with no network, no inherited variables and a read-only system. The
// person's home, temporary and session folders are replaced by empty ones, so making a library and opening the app cannot
// read or change their Packdeck library or agents. Versions are copied and built before this, outside it. Only what is needed to run is put back, read-only: kept, and node itself. The scratch
// folder is writable at inside, whose short path also fits a display's socket.
export function sandbox(scratch, kept) {
  // HOME can name another folder than the account's own.
  const hidden = [os.homedir(), os.userInfo().homedir, "/tmp", "/run/user"].filter((folder) => fs.existsSync(folder)).map((folder) => fs.realpathSync(folder));
  const needed = [...kept, process.execPath].map((file) => fs.realpathSync(file));
  return [
    "--unshare-net", "--unshare-pid", "--die-with-parent",
    "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
    ...[...new Set(hidden)].sort().flatMap((folder) => ["--tmpfs", folder]),
    ...needed.flatMap((file) => ["--ro-bind", file, file]),
    "--bind", scratch, inside,
    "--clearenv", "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin", "--setenv", "HOME", inside, "--setenv", "TMPDIR", inside,
    ...(process.env.PACKDECK_TIMEOUT_BACKPORT ? ["--setenv", "PACKDECK_TIMEOUT_BACKPORT", process.env.PACKDECK_TIMEOUT_BACKPORT] : []),
    "--chdir", inside,
  ];
}
