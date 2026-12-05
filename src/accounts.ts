import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PackdeckError } from "./store.ts";

export type RouteId = "codex" | "grok";
export const ACCOUNT_ROUTES: RouteId[] = ["codex", "grok"];

export interface Account {
  route: RouteId;
  access: string;
  refresh: string;
  // Milliseconds since the epoch at which the access token stops working.
  expires: number;
  // Codex only: the ChatGPT account the access token belongs to, sent with every call.
  accountId?: string;
  // The email the sign-in names, when its id token carries one; shown by account list.
  label?: string;
  connectedAt: number;
  refreshedAt?: number;
}

export interface AccountSummary {
  id: RouteId;
  route: RouteId;
  label: string | null;
  connectedAt: number;
  expires: number;
}

const LOCK_WAIT_MS = 60_000;
const LOCK_POLL_MS = 50;

// Packdeck's own sign-ins live here, never in the library: the library is shared with agents and copied into
// profile plugins, and a token must never travel with it. Only Packdeck's own variable moves the folder.
export function accountsHomeFromEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, home = os.homedir()): string {
  const override = env.PACKDECK_ACCOUNTS_HOME;
  if (override !== undefined) {
    if (!override.trim()) throw new PackdeckError("PACKDECK_ACCOUNTS_HOME is set but empty");
    return path.resolve(override);
  }
  if (platform === "win32") return path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Packdeck", "accounts");
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "Packdeck", "accounts");
  return path.join(env.XDG_STATE_HOME || path.join(home, ".local", "state"), "packdeck", "accounts");
}

// Where a path really leads: its deepest existing folder with every link and junction followed, then the
// part not made yet. Two spellings of one folder, or a link into the library, compare as the same place.
function realPath(value: string): string {
  const resolved = path.resolve(value);
  let existing = resolved;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(existing), ...rest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(existing);
      if (parent === existing) return resolved;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

export function overlaps(a: string, b: string): boolean {
  const fold = process.platform === "win32" || process.platform === "darwin";
  const norm = (value: string) => (fold ? value.toLowerCase() : value);
  const inside = (child: string, parent: string) => {
    const relative = path.relative(norm(parent), norm(child));
    return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  };
  const pairs = [[path.resolve(a), path.resolve(b)], [realPath(a), realPath(b)]];
  return pairs.some(([left, right]) => inside(left, right) || inside(right, left));
}

// By full path: a shell such as Git Bash puts its own whoami, which takes no /user, ahead of Windows' on PATH.
function system32(program: string): string {
  return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", `${program}.exe`);
}

let userSid: string | undefined;

function windowsUserSid(): string {
  if (userSid) return userSid;
  const run = spawnSync(system32("whoami"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
  const sid = run.stdout?.match(/"(S-1-[0-9-]+)"/)?.[1];
  if (run.status !== 0 || !sid) throw new PackdeckError("cannot read this Windows account's security ID to protect the accounts folder");
  userSid = sid;
  return sid;
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Windows refuses to rename a file or folder while another process has it, or a file inside it, open; a
// reader holds one only for a moment, so the rename is tried again for up to two seconds.
function renameRetrying(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "") || attempt >= 100) throw error;
      pause(20);
    }
  }
}

function validAccount(value: unknown, route: RouteId): value is Account {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.route === route
    && typeof record.access === "string" && record.access.length > 0
    && typeof record.refresh === "string" && record.refresh.length > 0
    && typeof record.expires === "number" && Number.isFinite(record.expires)
    && typeof record.connectedAt === "number"
    && (record.accountId === undefined || (typeof record.accountId === "string" && record.accountId.length > 0))
    && (route !== "codex" || typeof record.accountId === "string")
    && (record.label === undefined || typeof record.label === "string");
}

export function isRoute(value: string): value is RouteId {
  return (ACCOUNT_ROUTES as string[]).includes(value);
}

export function openAccounts(home: string, library: string) {
  if (overlaps(home, library)) throw new PackdeckError("the Packdeck accounts folder must be outside the Packdeck library; set PACKDECK_ACCOUNTS_HOME elsewhere");
  const file = (route: RouteId) => path.join(home, `${route}.json`);

  // Owner-only: mode 700 on macOS and Linux, and on Windows an access list that keeps only this account,
  // with inheritance off, so files created inside get the same single entry. It runs before every write,
  // since the folder may have been made, loosened or replaced by a link by something else.
  function secureFolder(): void {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(home).isDirectory()) throw new PackdeckError(`the accounts folder ${home} is a link; set PACKDECK_ACCOUNTS_HOME to a plain folder`);
    if (overlaps(home, library)) throw new PackdeckError("the Packdeck accounts folder must be outside the Packdeck library; set PACKDECK_ACCOUNTS_HOME elsewhere");
    if (process.platform === "win32") {
      const sid = windowsUserSid();
      const run = spawnSync(system32("icacls"), [home, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`], { encoding: "utf8", windowsHide: true });
      if (run.status !== 0) throw new PackdeckError(`cannot make the accounts folder private: ${(run.stdout || run.stderr || "").trim()}`);
      return;
    }
    fs.chmodSync(home, 0o700);
    const stat = fs.statSync(home);
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new PackdeckError(`the accounts folder ${home} belongs to another user`);
    if ((stat.mode & 0o077) !== 0) throw new PackdeckError(`the accounts folder ${home} is readable by others`);
  }

  function read(route: RouteId): Account | null {
    let text: string;
    try {
      const stat = fs.lstatSync(file(route));
      if (!stat.isFile()) throw new PackdeckError(`the ${route} account file is not a plain file; disconnect and connect again`);
      text = fs.readFileSync(file(route), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new PackdeckError(`the ${route} account file is unreadable; disconnect and connect again`);
    }
    if (!validAccount(parsed, route)) throw new PackdeckError(`the ${route} account file is unreadable; disconnect and connect again`);
    return parsed;
  }

  // A reader never sees half a file: the whole account goes to a new file, which then replaces the old one.
  function save(account: Account): void {
    secureFolder();
    const target = file(account.route);
    const temporary = path.join(home, `.${account.route}.${randomUUID()}.tmp`);
    try {
      const fd = fs.openSync(temporary, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(account));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      renameRetrying(temporary, target);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  // One holder per account across processes. A claim is a folder that already holds its owner record, renamed
  // into place in one step, so a lock never exists without its owner. A holder that died leaves its folder;
  // a waiter that sees its process gone first creates recovery inside it, which only one waiter can, then
  // reads the owner again, so it never retires a lock a live process has just claimed.
  async function withLock<T>(route: RouteId, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    secureFolder();
    const lock = path.join(home, `${route}.lock`);
    const candidate = fs.mkdtempSync(path.join(home, `.${route}-claim-`));
    const deadline = Date.now() + LOCK_WAIT_MS;
    try {
      fs.writeFileSync(path.join(candidate, "owner.json"), JSON.stringify({ pid: process.pid }));
      for (;;) {
        if (signal?.aborted) throw signal.reason instanceof PackdeckError ? signal.reason : new PackdeckError("cancelled");
        try {
          fs.renameSync(candidate, lock);
          break;
        } catch (error) {
          // Taken: POSIX answers EEXIST or ENOTEMPTY, Windows EPERM or EACCES, also when the lock it met is
          // being retired at that moment; either way the next round looks again.
          if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        }
        if (recoverDeadHolder(lock)) continue;
        if (Date.now() > deadline) throw new PackdeckError(`another Packdeck process is refreshing or changing the ${route} sign-in; try again`);
        await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
      }
    } finally {
      fs.rmSync(candidate, { recursive: true, force: true });
    }
    try {
      return await operation();
    } finally {
      const retired = path.join(home, `.retired-${route}-lock-${randomUUID()}`);
      renameRetrying(lock, retired);
      fs.rmSync(retired, { recursive: true, force: true });
    }
  }

  function recoverDeadHolder(lock: string): boolean {
    const claim = path.join(lock, "recovery");
    let fd: number;
    try {
      fd = fs.openSync(claim, "wx");
    } catch {
      return false;
    }
    let moved = false;
    try {
      if (!holderGone(lock)) return false;
      fs.closeSync(fd);
      fd = -1;
      const retired = path.join(home, `.retired-lock-${randomUUID()}`);
      renameRetrying(lock, retired);
      moved = true;
      fs.rmSync(retired, { recursive: true, force: true });
      return true;
    } finally {
      if (fd >= 0) fs.closeSync(fd);
      if (!moved) fs.rmSync(claim, { force: true });
    }
  }

  return {
    home,
    read,
    save,
    withLock,
    list(): AccountSummary[] {
      return ACCOUNT_ROUTES.flatMap((route) => {
        const account = read(route);
        return account ? [{ id: route, route, label: account.label ?? null, connectedAt: account.connectedAt, expires: account.expires }] : [];
      });
    },
    // Under the account's lock, so a refresh running now finishes first and cannot write the account back.
    async remove(id: string): Promise<{ disconnected: RouteId }> {
      if (!isRoute(id)) throw new PackdeckError(`no account ${id}; accounts: ${ACCOUNT_ROUTES.join(", ")}`);
      return withLock(id, undefined, async () => {
        if (!fs.existsSync(file(id))) throw new PackdeckError(`no ${id} account is connected`);
        fs.rmSync(file(id));
        return { disconnected: id };
      });
    },
  };
}

function holderGone(lock: string): boolean {
  let owner: { pid?: unknown };
  try {
    owner = JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8"));
  } catch {
    return false;
  }
  if (!Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0 || owner.pid === process.pid) return false;
  try {
    process.kill(owner.pid as number, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export type AccountStore = ReturnType<typeof openAccounts>;
