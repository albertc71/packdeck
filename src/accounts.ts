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

function overlaps(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  const fold = process.platform === "win32" || process.platform === "darwin";
  const norm = (value: string) => (fold ? value.toLowerCase() : value);
  const inside = (child: string, parent: string) => {
    const relative = path.relative(norm(parent), norm(child));
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };
  return inside(left, right) || inside(right, left);
}

// By full path: a shell such as Git Bash puts its own whoami, which takes no /user, ahead of Windows' on PATH.
function system32(program: string): string {
  return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", `${program}.exe`);
}

function windowsUserSid(): string {
  const run = spawnSync(system32("whoami"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
  const sid = run.stdout?.match(/"(S-1-[0-9-]+)"/)?.[1];
  if (run.status !== 0 || !sid) throw new PackdeckError("cannot read this Windows account's security ID to protect the accounts folder");
  return sid;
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
  // since the folder may have been made or loosened by something else.
  function secureFolder(): void {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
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
      fs.renameSync(temporary, target);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  // One holder per account across processes: a folder whose creation is the claim. A holder that died leaves
  // its folder behind; its process number shows it is gone, so the next caller removes it.
  async function withLock<T>(route: RouteId, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    secureFolder();
    const lock = path.join(home, `${route}.lock`);
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      if (signal?.aborted) throw new PackdeckError("cancelled");
      try {
        fs.mkdirSync(lock);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (holderGone(lock)) {
        const retired = path.join(home, `.retired-${route}-lock-${randomUUID()}`);
        try {
          await retire(lock, retired);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        continue;
      }
      if (Date.now() > deadline) throw new PackdeckError(`another Packdeck process is refreshing the ${route} sign-in; try again`);
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
    try {
      fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: process.pid, started: Date.now() }));
      return await operation();
    } finally {
      await retire(lock, path.join(home, `.retired-${route}-lock-${randomUUID()}`));
    }
  }

  // Windows refuses to rename a folder while another process has a file inside it open, which a waiter does
  // for a moment when it reads owner.json; the refusal ends when that read does, so the rename is tried again.
  async function retire(lock: string, retired: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(lock, retired);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "") || attempt >= 100) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    fs.rmSync(retired, { recursive: true, force: true });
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
    remove(id: string): { disconnected: RouteId } {
      if (!isRoute(id)) throw new PackdeckError(`no account ${id}; accounts: ${ACCOUNT_ROUTES.join(", ")}`);
      if (!fs.existsSync(file(id))) throw new PackdeckError(`no ${id} account is connected`);
      fs.rmSync(file(id));
      return { disconnected: id };
    },
  };
}

function holderGone(lock: string): boolean {
  let owner: { pid?: unknown; started?: unknown };
  try {
    owner = JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8"));
  } catch {
    // A holder writes its record right after claiming; a folder without one for a while was left by a crash.
    try { return Date.now() - fs.statSync(lock).mtimeMs > 10_000; } catch { return false; }
  }
  if (!Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0) return true;
  if (owner.pid === process.pid) return false;
  try {
    process.kill(owner.pid as number, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export type AccountStore = ReturnType<typeof openAccounts>;
