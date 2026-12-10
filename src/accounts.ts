import { execFile, spawnSync } from "node:child_process";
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

export const LOCK_WAIT_MS = 60_000;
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

// Whether `ls -lde` on macOS shows anything but deny entries: an allow entry grants access the mode bits do
// not show, so even a mode-700 folder with one is open to whoever it names, and an entry listed as inherited
// grants the same. A deny entry grants nobody access, so it does not open the folder to anyone else and is
// allowed. A listing that marks an access list (+) whose entries cannot all be read counts as open, so a
// format this does not know is refused.
export function macAclAllows(listing: string): boolean {
  const [first = "", ...rest] = listing.split("\n");
  const entries = rest.filter((line) => line.trim() !== "");
  if (/^\S{10}\+/.test(first) && entries.length === 0) return true;
  return entries.some((line) => {
    const entry = /^\s*\d+:\s+\S+\s+(?:inherited\s+)?(allow|deny)\s/.exec(line);
    return !entry || entry[1] === "allow";
  });
}

export interface PrivacyHooks {
  // Runs as each file or folder is checked, before it is read, so a test can see it as it stood then.
  checking?: (target: string) => void;
  // Windows: the owner and access list read for a file or folder, in SDDL, before they are judged; a test can
  // give back a descriptor another account would have.
  descriptor?: (target: string, sddl: string) => string;
}

// The owner and access list of each Windows file or folder, read in one PowerShell start, since each start
// takes about half a second. icacls cannot show an owner. The paths go through the environment, never the
// command line, so no path can be read as PowerShell.
function windowsDescriptorCommand(targets: string[]) {
  const listed = targets.map((target) => `${fs.lstatSync(target).isDirectory() ? "Directory" : "File"}|${target}`).join("\n");
  const script = "$ErrorActionPreference = 'Stop'; foreach ($line in $env:PACKDECK_SECURITY_PATHS -split [char]10) { $kind, $target = $line -split '\\|', 2; (New-Object \"System.Security.AccessControl.$($kind)Security\" -ArgumentList $target, 'Owner, Access').GetSecurityDescriptorSddlForm('Owner, Access') }";
  return {
    file: system32("WindowsPowerShell\\v1.0\\powershell"),
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
    options: { encoding: "utf8" as const, windowsHide: true, env: { SystemRoot: process.env.SystemRoot, PACKDECK_SECURITY_PATHS: listed } },
  };
}

function windowsDescriptorLines(targets: string[], output: string, hooks?: PrivacyHooks): string[] {
  const lines = output.split(/\r?\n/).filter((line) => line.startsWith("O:"));
  if (lines.length !== targets.length) return [];
  return hooks?.descriptor ? lines.map((sddl, index) => hooks.descriptor!(targets[index], sddl)) : lines;
}

function windowsDescriptors(targets: string[], hooks?: PrivacyHooks): string[] {
  const { file, args, options } = windowsDescriptorCommand(targets);
  const run = spawnSync(file, args, options);
  return run.status === 0 ? windowsDescriptorLines(targets, run.stdout ?? "", hooks) : [];
}

// Owner-only, read as each file or folder stands now, every time. Windows: owned by this account, since an
// owner may change who can open it, and an access list made only of plain allow entries for this account,
// which on a folder must not inherit. The whole descriptor must have that shape: an entry of another kind,
// such as a conditional one with its own parentheses, is refused rather than read around. macOS and Linux:
// owned by this user with no group or other bits, and on macOS no access entry that allows anything. Nothing is changed here, so a folder someone else opened is refused as it is.
function assertPrivate(items: [target: string, what: string][], hooks?: PrivacyHooks): void {
  for (const [target] of items) hooks?.checking?.(target);
  if (process.platform === "win32") return judgeWindows(items, windowsDescriptors(items.map(([target]) => target), hooks));
  for (const [target, what] of items) {
    const stat = fs.lstatSync(target);
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new PackdeckError(`${what} belongs to another user`);
    if ((stat.mode & 0o077) !== 0) throw new PackdeckError(`${what} can be opened by other users; remove their access or set PACKDECK_ACCOUNTS_HOME to a new folder`);
    if (process.platform === "darwin") {
      const run = spawnSync("/bin/ls", ["-lde", target], { encoding: "utf8" });
      if (run.status !== 0) throw new PackdeckError(`cannot read who may open ${what}`);
      if (macAclAllows(run.stdout)) throw new PackdeckError(`${what} can be opened by other users through an access entry; remove it or set PACKDECK_ACCOUNTS_HOME to a new folder`);
    }
  }
}

function judgeWindows(items: [target: string, what: string][], descriptors: string[]): void {
  const sid = windowsUserSid();
  items.forEach(([target, what], index) => {
    if (descriptors[index] === undefined) throw new PackdeckError(`cannot read who owns or may open ${what}`);
    const sddl = descriptors[index];
    if (sddl.match(/^O:(S-1-[0-9-]+|[A-Z]{2})/)?.[1] !== sid) throw new PackdeckError(`${what} belongs to another account; set PACKDECK_ACCOUNTS_HOME to a new folder`);
    const dacl = new RegExp(`^O:${sid}D:([A-Z]*)(?:\\(A;[A-Z]*;\\w+;;;${sid}\\))+$`).exec(sddl);
    if (!dacl || (fs.lstatSync(target).isDirectory() && !dacl[1].includes("P"))) {
      throw new PackdeckError(`${what} can be opened by other accounts; remove their access or set PACKDECK_ACCOUNTS_HOME to a new folder`);
    }
  });
}

// The same check for a caller that must keep answering while it runs, such as one a Cancel may reach: Windows
// reads the access lists in a program awaited here, which the signal stops.
async function assertPrivateYielding(items: [target: string, what: string][], hooks?: PrivacyHooks, signal?: AbortSignal): Promise<void> {
  throwIfCancelled(signal);
  if (process.platform !== "win32") return assertPrivate(items, hooks);
  for (const [target] of items) hooks?.checking?.(target);
  const targets = items.map(([target]) => target);
  const { file, args, options } = windowsDescriptorCommand(targets);
  const output = await new Promise<string | null>((resolve) => {
    execFile(file, args, { ...options, signal, timeout: CHECK_TIMEOUT_MS }, (error, stdout) => resolve(error ? null : stdout));
  });
  throwIfCancelled(signal);
  judgeWindows(items, output === null ? [] : windowsDescriptorLines(targets, output, hooks));
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason instanceof PackdeckError ? signal.reason : new PackdeckError("Send cancelled; nothing was kept");
}

// What a file or folder was when it was checked. A folder's change time moves when entries are added or removed,
// together with its modification time; moving alone, it means who may open the folder changed.
function unchanged(before: fs.BigIntStats, after: fs.BigIntStats): boolean {
  if (before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode || before.uid !== after.uid) return false;
  if (before.isDirectory()) return before.ctimeNs === after.ctimeNs || before.mtimeNs !== after.mtimeNs;
  return before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs && before.size === after.size;
}

// A new file or folder belongs to the default owner the process token names, which for an elevated
// administrator is the Administrators group, so Packdeck names this account owner of what it makes.
function takeOwnership(target: string, what: string): void {
  if (process.platform !== "win32") return;
  const run = spawnSync(system32("icacls"), [target, "/setowner", `*${windowsUserSid()}`, "/q"], { encoding: "utf8", windowsHide: true });
  if (run.status !== 0) throw new PackdeckError(`cannot make this account the owner of ${what}`);
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Windows refuses to rename a file or folder while another process has it, or a file inside it, open; a
// reader holds one only for a moment, so the rename is tried again for up to two seconds.
export function renameRetrying(from: string, to: string): void {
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

// recovery lets a test stop one process between the steps of recovering a dead holder's lock and run
// others there, to replay an order of steps exactly; cleanup runs just before each of a lock's leftovers is
// removed, so a test can make that removal fail; the privacy hooks see each check.
export interface AccountHooks extends PrivacyHooks {
  recovery?: (step: "judged" | "claimed") => void | Promise<void>;
  cleanup?: (leftover: string) => void;
}

// A folder of this account's own files inside the accounts folder, under the same checks as the sign-ins.
export interface PrivateFiles {
  // The named files that exist, or every .json file, all checked before any is read.
  read(names?: string[], signal?: AbortSignal): Promise<Array<{ name: string; text: string }>>;
  write(name: string, text: string, signal?: AbortSignal): Promise<void>;
  remove(name: string): Promise<void>;
  // Runs one change to these files at a time, across every Packdeck process of this account.
  locked<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T>;
}

export function openAccounts(home: string, library: string, hooks?: AccountHooks) {
  const file = (route: RouteId) => path.join(home, `${route}.json`);

  // The boundary is checked where the folder stands before every read and write, and before any folder is
  // made: a cached store would otherwise follow a folder above it that was replaced by a link into the library.
  function assertOutsideLibrary(): void {
    if (overlaps(home, library)) throw new PackdeckError("the Packdeck accounts folder must be outside the Packdeck library; set PACKDECK_ACCOUNTS_HOME elsewhere");
  }
  assertOutsideLibrary();

  function assertPlainFolder(): void {
    assertOutsideLibrary();
    if (!fs.lstatSync(home).isDirectory()) throw new PackdeckError(`the accounts folder ${home} is a link; set PACKDECK_ACCOUNTS_HOME to a plain folder`);
  }

  // Owner-only: mode 700 on macOS and Linux, and on Windows an access list that keeps only this account,
  // with inheritance off, so files created inside get the same single entry. Only a folder made here is
  // given that access; an existing one is checked as it stands and refused if open, never changed.
  function secureFolder(): void {
    makeHome();
    assertPrivate([[home, `the accounts folder ${home}`]], hooks);
  }

  function makeHome(): void {
    assertOutsideLibrary();
    fs.mkdirSync(path.dirname(home), { recursive: true });
    let made = true;
    try {
      fs.mkdirSync(home, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      made = false;
    }
    assertPlainFolder();
    if (made) makePrivate(home, `the accounts folder ${home}`);
  }

  function makePrivate(folder: string, what: string): void {
    if (process.platform !== "win32") return;
    const sid = windowsUserSid();
    const run = spawnSync(system32("icacls"), [folder, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`], { encoding: "utf8", windowsHide: true });
    if (run.status !== 0) throw new PackdeckError(`cannot make ${what} private`);
    takeOwnership(folder, what);
  }

  // The folder and each of these account files that exist, checked as they stand; answers which exist. Run
  // before a sign-in starts too, so a store that would be refused is found before the person signs in.
  function check(routes: RouteId[] = ACCOUNT_ROUTES): RouteId[] {
    try {
      assertPlainFolder();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const present = routes.filter((route) => {
      try {
        if (!fs.lstatSync(file(route)).isFile()) throw new PackdeckError(`the ${route} account file is not a plain file; disconnect and connect again`);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    });
    assertPrivate([[home, `the accounts folder ${home}`], ...present.map((route): [string, string] => [file(route), `the ${route} account file`])], hooks);
    return present;
  }

  function read(route: RouteId): Account | null {
    if (check([route]).length === 0) return null;
    let text: string;
    try {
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
  // An account file others may own or open is refused, not replaced, as the folder is. The new file is
  // checked while still empty, since a reused folder need not pass its single access entry down to it.
  function save(account: Account): void {
    secureFolder();
    const target = file(account.route);
    if (fs.existsSync(target)) {
      assertPrivate([[target, `the ${account.route} account file`]], hooks);
    }
    const temporary = openTemporary(target, `${account.route} account file`);
    try {
      assertPrivate([temporary.item], hooks);
      temporary.publish(JSON.stringify(account));
    } finally {
      temporary.close();
    }
  }

  // A new empty file beside the target, held open: it is checked before any byte is written to it, and publish
  // refuses to write or rename anything but that same file.
  function openTemporary(target: string, what: string) {
    const temporary = path.join(path.dirname(target), `.${path.basename(target, ".json")}.${randomUUID()}.tmp`);
    const fd = fs.openSync(temporary, "wx", 0o600);
    const close = () => {
      fs.closeSync(fd);
      fs.rmSync(temporary, { force: true });
    };
    try {
      takeOwnership(temporary, `the new ${what}`);
    } catch (error) {
      close();
      throw error;
    }
    const checked = fs.fstatSync(fd, { bigint: true });
    const changed = () => new PackdeckError(`the new ${what} changed after it was checked; nothing was kept`);
    const same = (at: string) => {
      const now = fs.lstatSync(at, { bigint: true });
      return now.dev === checked.dev && now.ino === checked.ino;
    };
    return {
      item: [temporary, `the new ${what}`] as [string, string],
      publish(text: string): void {
        if (!same(temporary) || !unchanged(checked, fs.fstatSync(fd, { bigint: true }))) throw changed();
        fs.writeFileSync(fd, text);
        fs.fsyncSync(fd);
        if (!same(temporary)) throw changed();
        renameRetrying(temporary, target);
        if (!same(target)) throw changed();
      },
      close,
    };
  }

  // One holder per account across processes. A claim is a folder that already holds its owner record, with a
  // token new to this claim, renamed into place in one step, so a lock never exists without its owner.
  // A holder that died leaves its folder; recovering it is bound to that folder's token:
  //   1. read the owner and see its process gone;
  //   2. link a marker named for the token and a number into the lock, which only one process can do for a
  //      name; a marker whose maker died too is passed over for the next number, so a crash cannot stick;
  //   3. read the owner again: the same token means the dead holder's folder is still the one in place, and
  //      no one else can retire it, so it is renamed away. Another token means the folder changed meanwhile;
  //      the marker stays in that folder under the old token, where it blocks no one, and goes when it does.
  async function withLock<T>(route: string, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    makeHome();
    await assertPrivateYielding([[home, `the accounts folder ${home}`]], hooks, signal);
    const lock = path.join(home, `${route}.lock`);
    const candidate = fs.mkdtempSync(path.join(home, `.${route}-claim-`));
    const marker = path.join(home, `.${route}-recovery-${randomUUID()}`);
    const deadline = Date.now() + LOCK_WAIT_MS;
    let held = false;
    let failed = false;
    try {
      fs.writeFileSync(path.join(candidate, "owner.json"), JSON.stringify({ pid: process.pid, token: randomUUID() }));
      fs.writeFileSync(marker, JSON.stringify({ pid: process.pid }));
      for (;;) {
        if (signal?.aborted) throw signal.reason instanceof PackdeckError ? signal.reason : new PackdeckError("cancelled");
        try {
          fs.renameSync(candidate, lock);
          held = true;
          break;
        } catch (error) {
          // Taken: POSIX answers EEXIST or ENOTEMPTY, Windows EPERM or EACCES, also when the lock it met is
          // being retired at that moment; either way the next round looks again.
          if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        }
        if (await recoverDeadHolder(lock, marker)) continue;
        if (Date.now() > deadline) throw new PackdeckError(isRoute(route) ? `another Packdeck process is refreshing or changing the ${route} sign-in; try again` : `another Packdeck process is changing the ${route}; try again`);
        await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
      }
      return await operation();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      // Releasing the lock must happen; its failure is reported unless the call already failed, whose own
      // error then stands. Removing the leftovers is housekeeping that cannot fail the call.
      try {
        if (held) {
          const retired = path.join(home, `.retired-${route}-lock-${randomUUID()}`);
          renameRetrying(lock, retired);
          removeLeftover(retired);
        }
      } catch (error) {
        if (!failed) throw error;
      } finally {
        removeLeftover(candidate);
        removeLeftover(marker);
      }
    }
  }

  // A leftover is a hidden name no lock reads, so one that cannot be removed now, such as a folder a virus
  // scanner holds open, stays: failing for it would report a finished connect, refresh or disconnect as
  // failed, or hide the error the call itself ended with.
  function removeLeftover(target: string): void {
    try {
      hooks?.cleanup?.(target);
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      return;
    }
  }

  async function recoverDeadHolder(lock: string, marker: string): Promise<boolean> {
    const owner = readRecord(path.join(lock, "owner.json"));
    if (!owner || typeof owner.token !== "string" || !processGone(owner.pid)) return false;
    await hooks?.recovery?.("judged");
    for (let number = 0; ; number++) {
      const claim = path.join(lock, `recovery-${owner.token}-${number}`);
      try {
        fs.linkSync(marker, claim);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
        if (!processGone(readRecord(claim)?.pid)) return false;
      }
    }
    await hooks?.recovery?.("claimed");
    if (readRecord(path.join(lock, "owner.json"))?.token !== owner.token) return false;
    const retired = path.join(home, `.retired-lock-${randomUUID()}`);
    renameRetrying(lock, retired);
    removeLeftover(retired);
    return true;
  }

  // The installed Antigravity program's folder (--gemini-dir), inside the private accounts folder: it holds
  // Packdeck's custom agent and the program's own copy of each Send's conversation, never a credential.
  const antigravityPath = path.join(home, "antigravity");
  const antigravityWhat = `the Antigravity folder ${antigravityPath}`;
  function assertPlainAntigravity(): void {
    if (!fs.lstatSync(antigravityPath).isDirectory()) throw new PackdeckError(`${antigravityWhat} is a link; remove it`);
  }

  function antigravityFolder(): string {
    // The accounts folder is checked before anything is made in it, so a refusal leaves it as it was.
    secureFolder();
    let made = true;
    try {
      fs.mkdirSync(antigravityPath, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      made = false;
    }
    assertPlainAntigravity();
    if (made) makePrivate(antigravityPath, antigravityWhat);
    assertPrivate([[antigravityPath, antigravityWhat]], hooks);
    return antigravityPath;
  }

  // The accounts folder and the Antigravity folder as they stand, made by neither, for the routes listing:
  // a folder that is missing is fine, one that another account may open is refused.
  function checkAntigravity(): void {
    try {
      assertPlainFolder();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    let exists = true;
    try {
      assertPlainAntigravity();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      exists = false;
    }
    assertPrivate([[home, `the accounts folder ${home}`], ...(exists ? [[antigravityPath, antigravityWhat] as [string, string]] : [])], hooks);
  }

  function privateFiles(name: string): PrivateFiles {
    const folder = path.join(home, name);
    const what = `the ${name} folder ${folder}`;
    const whatFile = (file: string) => `the file ${path.join(folder, file)}`;
    function assertPlain(): void {
      if (!fs.lstatSync(folder).isDirectory()) throw new PackdeckError(`${what} is a link; remove it`);
    }

    const changed = (item: string) => new PackdeckError(`${item} changed after it was checked; try again`);

    // Checks the accounts folder, this folder and each of the files that exists, and answers those files, with
    // what each was when checked. verify refuses when one of them, or a folder above a file, is no longer that.
    async function present(names?: string[], signal?: AbortSignal) {
      try {
        assertPlainFolder();
        assertPlain();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        // With no folder there is nothing of its own to check; an accounts folder that exists is still checked.
        if (fs.existsSync(home)) await assertPrivateYielding([[home, `the accounts folder ${home}`]], hooks, signal);
        return { found: [] as string[], seen: new Map<string, fs.BigIntStats>(), verify: () => {} };
      }
      const found = (names ?? fs.readdirSync(folder).filter((file) => file.endsWith(".json"))).filter((file) => {
        try {
          if (!fs.lstatSync(path.join(folder, file)).isFile()) throw new PackdeckError(`${whatFile(file)} is not a plain file; remove it`);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      });
      const items: [string, string][] = [[home, `the accounts folder ${home}`], [folder, what], ...found.map((file): [string, string] => [path.join(folder, file), whatFile(file)])];
      const seen = new Map(items.map(([target]) => [target, fs.lstatSync(target, { bigint: true })]));
      await assertPrivateYielding(items, hooks, signal);
      const verify = () => {
        assertPlainFolder();
        for (const [target, name] of items) {
          if (!unchanged(seen.get(target)!, fs.lstatSync(target, { bigint: true }))) throw changed(name);
        }
      };
      verify();
      return { found, seen, verify };
    }

    return {
      async read(names, signal) {
        const { found, seen, verify } = await present(names, signal);
        const texts = found.map((file) => {
          const fd = fs.openSync(path.join(folder, file), "r");
          try {
            // The text comes from the very file that was checked, whatever its name leads to by now.
            if (!unchanged(seen.get(path.join(folder, file))!, fs.fstatSync(fd, { bigint: true }))) throw changed(whatFile(file));
            return { name: file, text: fs.readFileSync(fd, "utf8") };
          } finally {
            fs.closeSync(fd);
          }
        });
        verify();
        return texts;
      },
      async write(file, text, signal) {
        // A folder already there is checked, with the accounts folder, by the one check below.
        if (!fs.existsSync(folder)) {
          secureFolder();
          let made = true;
          try {
            fs.mkdirSync(folder, { mode: 0o700 });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            made = false;
          }
          assertPlain();
          if (made) makePrivate(folder, what);
        }
        const before = await present([file], signal);
        const temporary = openTemporary(path.join(folder, file), `file ${path.join(folder, file)}`);
        try {
          // The temporary file is a new entry, so the folders are read again before it is checked.
          const parents = new Map([home, folder].map((target) => [target, fs.lstatSync(target, { bigint: true })]));
          await assertPrivateYielding([temporary.item], hooks, signal);
          for (const [target, stat] of parents) {
            if (!unchanged(before.seen.get(target) ?? stat, stat) || !unchanged(stat, fs.lstatSync(target, { bigint: true }))) throw changed(target);
          }
          temporary.publish(text);
        } finally {
          temporary.close();
        }
      },
      async remove(file) {
        const { found, verify } = await present([file]);
        if (found.length) {
          verify();
          fs.rmSync(path.join(folder, file));
        }
      },
      locked: (signal, operation) => withLock(name, signal, operation),
    };
  }

  return {
    home,
    privateFiles,
    check,
    read,
    save,
    withLock,
    antigravityFolder,
    checkAntigravity,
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

function readRecord(file: string): { pid?: unknown; token?: unknown } | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

// Only a process the system says does not exist is gone; an unreadable record or this process is not.
function processGone(pid: unknown): boolean {
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid as number, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export type AccountStore = ReturnType<typeof openAccounts>;
