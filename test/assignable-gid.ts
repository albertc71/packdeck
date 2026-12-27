import fs from "node:fs";
import path from "node:path";

// Inside an unprivileged Linux user namespace with single-GID mapping (such as bwrap --unshare-all), supplementary
// groups from the outer namespace appear in process.getgroups() as overflowgid (65534), which chown(2) rejects with
// EINVAL. Probe a scratch file so tests only select a supplementary group this process can actually assign.
export function assignableSecondaryGid(dir: string): number | undefined {
  if (process.platform === "win32") return undefined;
  const primary = process.getgid?.();
  const candidates = [...new Set((process.getgroups?.() ?? []).filter((gid) => gid !== primary))];
  if (candidates.length === 0) return undefined;
  const probe = path.join(dir, ".gid-probe");
  try {
    fs.writeFileSync(probe, "x");
    for (const gid of candidates) {
      try {
        fs.chownSync(probe, -1, gid);
        if (fs.lstatSync(probe).gid === gid) return gid;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!["EINVAL", "EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes(code ?? "")) throw error;
      }
    }
    return undefined;
  } finally {
    fs.rmSync(probe, { force: true });
  }
}
