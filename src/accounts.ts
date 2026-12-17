import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { descriptorReader } from "./descriptor-reader.ts";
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
export const CHECK_TIMEOUT_MS = 60_000;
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
const userSidArgs = ["/user", "/fo", "csv", "/nh"];
const privacyRunOptions = { encoding: "utf8" as const, windowsHide: true, timeout: CHECK_TIMEOUT_MS };

function rememberUserSid(output: string | null): string {
  const sid = output?.match(/"(S-1-[0-9-]+)"/)?.[1];
  if (!sid) throw new PackdeckError("cannot read this Windows account's security ID to protect the accounts folder");
  return userSid = sid;
}

function windowsUserSid(): string {
  if (userSid) return userSid;
  const run = spawnSync(system32("whoami"), userSidArgs, privacyRunOptions);
  return rememberUserSid(run.status === 0 ? run.stdout : null);
}

async function privacyCommand(file: string, args: string[], signal?: AbortSignal): Promise<string | null> {
  throwIfCancelled(signal);
  const output = await new Promise<string | null>((resolve) => {
    execFile(file, args, { ...privacyRunOptions, signal }, (error, stdout) => resolve(error ? null : stdout));
  });
  throwIfCancelled(signal);
  return output;
}

async function windowsUserSidYielding(signal?: AbortSignal): Promise<string> {
  return userSid ?? rememberUserSid(await privacyCommand(system32("whoami"), userSidArgs, signal));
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

// The owner and access list of each Windows file or folder are read through PowerShell, since icacls cannot show an
// owner. One check's files and folders go in one request, one per line, each with its kind.
function windowsListing(targets: string[]): string {
  return targets.map((target) => `${fs.lstatSync(target).isDirectory() ? "Directory" : "File"}|${target}`).join("\n");
}

const powershell = () => system32("WindowsPowerShell\\v1.0\\powershell");

// A synchronous check cannot wait on the shared reader below, so it starts PowerShell for itself. The paths go
// through the environment, never the command line, so no path can be read as PowerShell.
function windowsDescriptorCommand(targets: string[]) {
  const script = "$ErrorActionPreference = 'Stop'; foreach ($line in $env:PACKDECK_SECURITY_PATHS -split [char]10) { $kind, $target = $line -split '\\|', 2; (New-Object \"System.Security.AccessControl.$($kind)Security\" -ArgumentList $target, 'Owner, Access').GetSecurityDescriptorSddlForm('Owner, Access') }";
  return {
    file: powershell(),
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
    options: { encoding: "utf8" as const, windowsHide: true, env: { SystemRoot: process.env.SystemRoot, PACKDECK_SECURITY_PATHS: windowsListing(targets) } },
  };
}

// A PowerShell start can take two seconds, and Ask checks its private files several times for every press, so the
// asynchronous checks of a process share one PowerShell, which reads each request's owners and access lists as the
// files stand when it reads them. A request reaches it as a line on its input, its number and then its text in base64,
// never as code, and the answer repeats the number; an unknown kind or any error fails the whole request.
export const READER_IDLE_MS = 10_000;
const readerScript = "$ErrorActionPreference = 'Stop'; while ($null -ne ($line = [Console]::In.ReadLine())) { $number, $request = $line -split ' ', 2; $reply = try { foreach ($item in [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($request)) -split [char]10) { $kind, $target = $item -split '\\|', 2; if ($kind -cne 'File' -and $kind -cne 'Directory') { throw 'unknown kind' }; (New-Object \"System.Security.AccessControl.$($kind)Security\" -ArgumentList $target, 'Owner, Access').GetSecurityDescriptorSddlForm('Owner, Access') }; \"END $number\" } catch { \"FAILED $number\" }; [Console]::Out.Write((@($reply) -join [char]10) + [char]10); [Console]::Out.Flush() }";
const windowsReader = descriptorReader(() => ({
  file: powershell(),
  args: ["-NoProfile", "-NonInteractive", "-Command", readerScript],
  env: { SystemRoot: process.env.SystemRoot },
}), { timeoutMs: CHECK_TIMEOUT_MS, idleMs: READER_IDLE_MS });

function windowsDescriptorLines(targets: string[], output: string, hooks?: PrivacyHooks): string[] {
  const lines = output.split(/\r?\n/).filter((line) => line.startsWith("O:"));
  if (lines.length !== targets.length) return [];
  return hooks?.descriptor ? lines.map((sddl, index) => hooks.descriptor!(targets[index], sddl)) : lines;
}

function windowsDescriptors(targets: string[], hooks?: PrivacyHooks): string[] {
  const { file, args, options } = windowsDescriptorCommand(targets);
  const run = spawnSync(file, args, { ...options, timeout: CHECK_TIMEOUT_MS });
  return run.status === 0 ? windowsDescriptorLines(targets, run.stdout ?? "", hooks) : [];
}

// Owner-only, read as each file or folder stands now, every time. Windows: owned by this account, since an
// owner may change who can open it, and an access list made only of plain allow entries for this account,
// which on a folder must not inherit. The whole descriptor must have that shape: an entry of another kind,
// such as a conditional one with its own parentheses, is refused rather than read around. macOS and Linux:
// owned by this user with no group or other bits, and on macOS no access entry that allows anything. Nothing is changed here, so a folder someone else opened is refused as it is.
function assertPrivate(items: [target: string, what: string][], hooks?: PrivacyHooks): void {
  for (const [target] of items) hooks?.checking?.(target);
  if (process.platform === "win32") return judgeWindows(items, windowsDescriptors(items.map(([target]) => target), hooks), windowsUserSid());
  for (const [target, what] of items) {
    assertPrivateMode(target, what);
    if (process.platform === "darwin") {
      const run = spawnSync("/bin/ls", ["-lde", target], privacyRunOptions);
      judgeMac(what, run.status === 0 ? run.stdout : null);
    }
  }
}

function assertPrivateMode(target: string, what: string): void {
  const stat = fs.lstatSync(target);
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new PackdeckError(`${what} belongs to another user`);
  if ((stat.mode & 0o077) !== 0) throw new PackdeckError(`${what} can be opened by other users; remove their access or set PACKDECK_ACCOUNTS_HOME to a new folder`);
}

function judgeMac(what: string, output: string | null): void {
  if (output === null) throw new PackdeckError(`cannot read who may open ${what}`);
  if (macAclAllows(output)) throw new PackdeckError(`${what} can be opened by other users through an access entry; remove it or set PACKDECK_ACCOUNTS_HOME to a new folder`);
}

function judgeWindows(items: [target: string, what: string][], descriptors: string[], sid: string): void {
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

// A Windows folder made here has its parent's access until icacls has run on it, so a check that read it in between
// would refuse a folder about to be private. While this process makes a folder private, its asynchronous checks of
// that folder wait until it is done, then read the folder as it stands; a cancelled check stops waiting at once and
// leaves setup running. A synchronous check cannot wait, and neither can another process: both read the folder as
// it stands.
const beingPrepared = new Map<string, Promise<void>>();
const preparedKey = (target: string) => path.resolve(target).toLowerCase();

function preparing(folder: string): () => void {
  const key = preparedKey(folder);
  const { promise, resolve } = Promise.withResolvers<void>();
  beingPrepared.set(key, promise);
  return () => {
    if (beingPrepared.get(key) === promise) beingPrepared.delete(key);
    resolve();
  };
}

async function untilPrepared(targets: string[], signal?: AbortSignal): Promise<void> {
  for (;;) {
    throwIfCancelled(signal);
    const pending = targets.flatMap((target) => beingPrepared.get(preparedKey(target)) ?? []);
    if (pending.length === 0) return;
    const cancelled = Promise.withResolvers<void>();
    const stop = () => cancelled.resolve();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      await Promise.race([Promise.all(pending), cancelled.promise]);
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  }
}

async function assertPrivateYielding(items: [target: string, what: string][], hooks?: PrivacyHooks, signal?: AbortSignal): Promise<string[]> {
  throwIfCancelled(signal);
  let descriptors: string[] = [];
  if (process.platform === "win32") await untilPrepared(items.map(([target]) => target), signal);
  for (const [target] of items) hooks?.checking?.(target);
  if (process.platform === "win32") {
    const sid = await windowsUserSidYielding(signal);
    const targets = items.map(([target]) => target);
    const output = await windowsReader.read(windowsListing(targets), signal);
    throwIfCancelled(signal);
    descriptors = output === null ? [] : windowsDescriptorLines(targets, output, hooks);
    judgeWindows(items, descriptors, sid);
  } else {
    for (const [target, what] of items) {
      assertPrivateMode(target, what);
      if (process.platform === "darwin") judgeMac(what, await privacyCommand("/bin/ls", ["-lde", target], signal));
    }
  }
  throwIfCancelled(signal);
  return descriptors;
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason instanceof PackdeckError ? signal.reason : new PackdeckError("Send cancelled; nothing was kept");
}

function sameObject(before: fs.BigIntStats, after: fs.BigIntStats | undefined): boolean {
  return !!after && before.ino !== 0n && before.ino === after.ino && before.dev === after.dev;
}

function unchanged(before: fs.BigIntStats, after: fs.BigIntStats | undefined): boolean {
  if (!after || !sameObject(before, after) || before.mode !== after.mode || before.uid !== after.uid) return false;
  return before.nlink === after.nlink && before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs && before.size === after.size;
}

// A new file or folder belongs to the default owner the process token names, which for an elevated
// administrator is the Administrators group, so Packdeck names this account owner of what it makes.
function takeOwnership(target: string, what: string): void {
  if (process.platform !== "win32") return;
  const run = spawnSync(system32("icacls"), [target, "/setowner", `*${windowsUserSid()}`, "/q"], privacyRunOptions);
  if (run.status !== 0) throw new PackdeckError(`cannot make this account the owner of ${what}`);
}

async function takeOwnershipYielding(target: string, what: string, signal?: AbortSignal, verify?: () => void): Promise<void> {
  if (process.platform !== "win32") return;
  const sid = await windowsUserSidYielding(signal);
  verify?.();
  if (await privacyCommand(system32("icacls"), [target, "/setowner", `*${sid}`, "/q"], signal) === null) {
    throw new PackdeckError(`cannot make this account the owner of ${what}`);
  }
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Windows refuses to rename a file or folder while another process has it, or a file inside it, open; a
// reader holds one only for a moment, so the rename is tried again for up to two seconds.
function retryableRename(error: unknown): boolean {
  return process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "");
}

export function renameRetrying(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (!retryableRename(error) || attempt >= 100) throw error;
      pause(20);
    }
  }
}

async function renameYielding(from: string, to: string, signal?: AbortSignal, verify?: () => Promise<() => void>): Promise<void> {
  let retryUntil: number | undefined;
  for (;;) {
    throwIfCancelled(signal);
    const current = verify && await verify();
    throwIfCancelled(signal);
    current?.();
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (!retryableRename(error)) throw error;
      // The first privacy inspection is not part of the sharing-violation retry window.
      const now = performance.now();
      retryUntil ??= now + 2000;
      if (now >= retryUntil) throw error;
      try { await delay(20, undefined, { signal }); }
      catch (error) { throwIfCancelled(signal); throw error; }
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
// removed, so a test can make that removal fail. preparingHome and preparingPrivateLock let a second store
// start before Windows first-use setup finishes.
export interface AccountHooks extends PrivacyHooks {
  recovery?: (step: "judged" | "claimed") => void | Promise<void>;
  cleanup?: (leftover: string) => void;
  preparingHome?: (candidate: string) => void | Promise<void>;
  preparingPrivateLock?: (candidate: string) => void | Promise<void>;
}

// A folder of this account's own files inside the accounts folder, under the same checks as the sign-ins.
export interface PrivateFiles {
  // The named files that exist, or every .json file, all checked before any is read.
  read(names?: string[], signal?: AbortSignal): Promise<Array<{ name: string; text: string }>>;
  count(matches: (file: string) => boolean, limit: number, signal?: AbortSignal): Promise<number>;
  readPrefixes(matches: (file: string) => boolean, limit: number, bytes: number): Promise<string[]>;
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

  function createHome(): boolean {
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
    return made;
  }

  const privateDirectoryArgs = (folder: string, sid: string) => [folder, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`];

  function makeHome(): void {
    if (createHome()) makePrivate(home, `the accounts folder ${home}`);
  }

  function makePrivate(folder: string, what: string): void {
    if (process.platform !== "win32") return;
    const run = spawnSync(system32("icacls"), privateDirectoryArgs(folder, windowsUserSid()), privacyRunOptions);
    if (run.status !== 0) throw new PackdeckError(`cannot make ${what} private`);
    takeOwnership(folder, what);
  }

  async function makePrivateYielding(folder: string, what: string, signal?: AbortSignal): Promise<void> {
    if (process.platform !== "win32") return;
    const made = fs.lstatSync(folder, { bigint: true });
    const verify = () => {
      if (!made.isDirectory() || !sameObject(made, fs.lstatSync(folder, { bigint: true, throwIfNoEntry: false }))) throw new PackdeckError(`${what} changed while it was being prepared`);
    };
    const prepared = preparing(folder);
    try {
      const sid = await windowsUserSidYielding(signal);
      verify();
      if (await privacyCommand(system32("icacls"), privateDirectoryArgs(folder, sid), signal) === null) throw new PackdeckError(`cannot make ${what} private`);
      await takeOwnershipYielding(folder, what, signal, verify);
      verify();
    } catch (error) {
      // An interrupted setup contains no account data. Remove only the empty directory this call made.
      try { verify(); fs.rmdirSync(folder); } catch { throw error; }
      throw error;
    } finally {
      prepared();
    }
  }

  function verifyHome(seen: fs.BigIntStats): void {
    assertPlainFolder();
    const current = plainStat(home);
    if (!current?.isDirectory() || !sameObject(seen, current) || seen.mode !== current.mode || seen.uid !== current.uid) throw changed(`the accounts folder ${home}`);
  }

  async function checkHome(seen: fs.BigIntStats, signal?: AbortSignal): Promise<void> {
    verifyHome(seen);
    await assertPrivateYielding([[home, `the accounts folder ${home}`]], hooks, signal);
    verifyHome(seen);
  }

  // A Windows directory inherits access at mkdir. Publish a new accounts folder only after securing it at a sibling name.
  async function publishHomeYielding(signal?: AbortSignal): Promise<fs.BigIntStats | undefined> {
    const what = `the accounts folder ${home}`;
    assertOutsideLibrary();
    const candidate = fs.mkdtempSync(path.join(path.dirname(home), ".accounts-"));
    const made = fs.lstatSync(candidate, { bigint: true });
    const verify = () => {
      assertOutsideLibrary();
      const current = plainStat(candidate);
      if (!current?.isDirectory() || !sameObject(made, current)) throw changed(what);
      return current;
    };
    const occupied = Symbol();
    let ready: fs.BigIntStats | undefined;
    try {
      await hooks?.preparingHome?.(candidate);
      verify();
      await makePrivateYielding(candidate, what, signal);
      await renameYielding(candidate, home, signal, async () => {
        if (plainStat(home)) throw occupied;
        const checked = verify();
        await assertPrivateYielding([[candidate, what]], hooks, signal);
        return () => {
          if (!unchanged(checked, verify())) throw changed(what);
          if (plainStat(home)) throw occupied;
          ready = checked;
        };
      });
      return ready;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (error !== occupied && !(ready && (code === "EEXIST" || code === "ENOTEMPTY" || code === "EPERM" || code === "EACCES") && plainStat(home))) throw error;
      return undefined;
    } finally {
      try { verify(); fs.rmdirSync(candidate); } catch { /* Leave an unverified or busy candidate alone. */ }
    }
  }

  async function secureHomeYielding(signal?: AbortSignal): Promise<fs.BigIntStats> {
    throwIfCancelled(signal);
    let published: fs.BigIntStats | undefined;
    if (process.platform === "win32") {
      assertOutsideLibrary();
      if (!plainStat(home)) {
        fs.mkdirSync(path.dirname(home), { recursive: true });
        assertOutsideLibrary();
        if (!plainStat(home)) published = await publishHomeYielding(signal);
      }
      assertPlainFolder();
    } else if (createHome()) {
      await makePrivateYielding(home, `the accounts folder ${home}`, signal);
    }
    const seen = published ?? fs.lstatSync(home, { bigint: true });
    await checkHome(seen, signal);
    return seen;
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
    return parseAccount(text, route);
  }

  function parseAccount(text: string, route: RouteId): Account {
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
      takeOwnership(...temporary.item);
      const checked = temporary.check();
      assertPrivate([temporary.item], hooks);
      temporary.check(checked);
      temporary.write(JSON.stringify(account));
      temporary.check();
      renameRetrying(temporary.item[0], target);
      temporary.check(undefined, target);
    } finally {
      temporary.close();
    }
  }

  const plainStat = (target: string) => fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  const changed = (what: string) => new PackdeckError(`${what} changed after it was checked; try again`);

  function openTemporary(target: string, what: string) {
    const folder = path.dirname(target);
    const parent = fs.lstatSync(folder, { bigint: true });
    const name = path.join(folder, `.${path.basename(target, ".json")}.${randomUUID()}.tmp`);
    const fd = fs.openSync(name, "wx", 0o600);
    const opened = fs.fstatSync(fd, { bigint: true });
    const item: [string, string] = [name, `the new ${what}`];
    const stillNamed = () => sameObject(parent, plainStat(folder)) && sameObject(opened, plainStat(name));
    return {
      item,
      check(expected?: fs.BigIntStats, at = name): fs.BigIntStats {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n || !sameObject(parent, plainStat(folder)) || !unchanged(stat, plainStat(at)) || (expected && !unchanged(expected, stat))) throw changed(item[1]);
        return stat;
      },
      write(text: string): void {
        fs.writeFileSync(fd, text);
        fs.fsyncSync(fd);
      },
      close(): void {
        fs.closeSync(fd);
        if (stillNamed()) fs.unlinkSync(name);
      },
    };
  }

  type ObservedLock = { directory: fs.BigIntStats; owner: fs.BigIntStats };
  type LockParent = { path: string; verify: () => void; check: (signal?: AbortSignal) => Promise<void> };
  type Leftover = { target: string; seen: fs.BigIntStats; files?: Map<string, fs.BigIntStats> };
  const ownerFile = "owner.json";

  function sameLock(target: string, lock: ObservedLock): boolean {
    return sameObject(lock.directory, plainStat(target)) && unchanged(lock.owner, plainStat(path.join(target, ownerFile)));
  }

  async function retireLock(parent: LockParent, target: string, lock: ObservedLock, files: Map<string, fs.BigIntStats>): Promise<Leftover> {
    const retired = path.join(parent.path, `.retired-lock-${randomUUID()}`);
    await renameYielding(target, retired, undefined, async () => {
      await parent.check();
      return () => {
        parent.verify();
        if (!sameLock(target, lock) || plainStat(retired)) throw changed("the account lock");
      };
    });
    return { target: retired, seen: lock.directory, files };
  }

  // Cleanup is not part of a successful operation. Never descend into an unexpected entry or clean up under
  // a parent we can no longer verify; a leftover with no active lock name is safer than deleting a replacement.
  async function removeLeftovers(parent: LockParent, entries: Leftover[]): Promise<void> {
    for (const { target, seen, files } of entries) {
      try {
        parent.verify();
        if (!sameObject(seen, plainStat(target))) continue;
        hooks?.cleanup?.(target);
        await parent.check();
        parent.verify();
        if (!sameObject(seen, plainStat(target))) continue;
        if (!files) {
          fs.unlinkSync(target);
          continue;
        }
        for (const [name, file] of files) {
          const child = path.join(target, name);
          if (sameObject(seen, plainStat(target)) && sameObject(file, plainStat(child))) fs.unlinkSync(child);
        }
        if (sameObject(seen, plainStat(target))) fs.rmdirSync(target);
      } catch { /* Leave the unverified or busy entry alone. */ }
    }
  }

  async function lockParent(privateFiles: boolean, signal?: AbortSignal): Promise<LockParent> {
    const seenHome = await secureHomeYielding(signal);
    if (!privateFiles) return { path: home, verify: () => verifyHome(seenHome), check: (signal) => checkHome(seenHome, signal) };
    // Claiming and retiring transcript locks must not look like changes to a checked transcript ancestor.
    const folder = path.join(home, "private-locks");
    const what = `the private locks folder ${folder}`;
    verifyHome(seenHome);
    let published: fs.BigIntStats | undefined;
    if (!plainStat(folder)) {
      if (process.platform === "win32") {
        published = await publishPrivateLockParent(seenHome, folder, what, signal);
      } else {
        try { fs.mkdirSync(folder, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
    }
    const seen = published ?? plainStat(folder);
    const verify = () => {
      verifyHome(seenHome);
      const current = plainStat(folder);
      if (!seen?.isDirectory() || !current?.isDirectory() || !sameObject(seen, current) || seen.mode !== current.mode || seen.uid !== current.uid) throw changed(what);
    };
    const check = async (signal?: AbortSignal) => {
      verify();
      await assertPrivateYielding([[home, `the accounts folder ${home}`], [folder, what]], hooks, signal);
      verify();
    };
    await check(signal);
    return { path: folder, verify, check };
  }

  // A Windows directory inherits access at mkdir. Publish only after securing it at a name nobody uses for locking.
  async function publishPrivateLockParent(seenHome: fs.BigIntStats, folder: string, what: string, signal?: AbortSignal): Promise<fs.BigIntStats | undefined> {
    const candidate = fs.mkdtempSync(path.join(home, ".private-locks-"));
    const made = fs.lstatSync(candidate, { bigint: true });
    const verify = () => {
      verifyHome(seenHome);
      const current = plainStat(candidate);
      if (!current?.isDirectory() || !sameObject(made, current)) throw changed(what);
      return current;
    };
    const occupied = Symbol();
    let ready: fs.BigIntStats | undefined;
    try {
      await hooks?.preparingPrivateLock?.(candidate);
      verify();
      await makePrivateYielding(candidate, what, signal);
      await renameYielding(candidate, folder, signal, async () => {
        if (plainStat(folder)) throw occupied;
        const checked = verify();
        await assertPrivateYielding([[home, `the accounts folder ${home}`], [candidate, what]], hooks, signal);
        return () => {
          if (!unchanged(checked, verify())) throw changed(what);
          if (plainStat(folder)) throw occupied;
          ready = checked;
        };
      });
      return ready;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (error !== occupied && !(ready && (code === "EEXIST" || code === "ENOTEMPTY") && plainStat(folder))) throw error;
      return undefined;
    } finally {
      try { verify(); fs.rmdirSync(candidate); } catch { /* Leave an unverified or busy candidate alone. */ }
    }
  }

  // Publish a claim with its owner record in one rename; a competing process never sees an ownerless lock.
  async function withLock<T>(route: string, signal: AbortSignal | undefined, operation: () => Promise<T>, privateFiles = false): Promise<T> {
    const parent = await lockParent(privateFiles, signal);
    parent.verify();
    const lock = path.join(parent.path, `${route}.lock`);
    const candidate = fs.mkdtempSync(path.join(parent.path, `.${route}-claim-`));
    const directory = fs.lstatSync(candidate, { bigint: true });
    const files = new Map<string, fs.BigIntStats>();
    const cleanup: Leftover[] = [{ target: candidate, seen: directory, files }];
    const marker = path.join(parent.path, `.${route}-recovery-${randomUUID()}`);
    const deadline = Date.now() + LOCK_WAIT_MS;
    let held: ObservedLock | undefined;
    let failed = false;
    try {
      const owner = path.join(candidate, ownerFile);
      fs.writeFileSync(owner, JSON.stringify({ pid: process.pid, token: randomUUID() }), { flag: "wx", mode: 0o600 });
      const claim = { directory, owner: fs.lstatSync(owner, { bigint: true }) };
      files.set(ownerFile, claim.owner);
      fs.writeFileSync(marker, JSON.stringify({ pid: process.pid }), { flag: "wx", mode: 0o600 });
      const markerStat = fs.lstatSync(marker, { bigint: true });
      cleanup.push({ target: marker, seen: markerStat });
      for (;;) {
        throwIfCancelled(signal);
        parent.verify();
        if (!sameLock(candidate, claim)) throw changed("the account lock claim");
        try {
          fs.renameSync(candidate, lock);
          held = claim;
          break;
        } catch (error) {
          // POSIX and Windows report an occupied lock differently; the next round reads it again.
          if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        }
        if (await recoverDeadHolder(parent, lock, marker, markerStat, signal)) continue;
        if (Date.now() > deadline) throw new PackdeckError(isRoute(route) ? `another Packdeck process is refreshing or changing the ${route} sign-in; try again` : `another Packdeck process is changing the ${route}; try again`);
        try { await delay(LOCK_POLL_MS, undefined, { signal }); }
        catch (error) { throwIfCancelled(signal); throw error; }
      }
      return await operation();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      try {
        if (held) cleanup.push(await retireLock(parent, lock, held, files));
      } catch (error) {
        if (!failed) throw error;
      } finally {
        await removeLeftovers(parent, cleanup);
      }
    }
  }

  async function recoverDeadHolder(parent: LockParent, lock: string, marker: string, markerStat: fs.BigIntStats, signal?: AbortSignal): Promise<boolean> {
    parent.verify();
    const directory = plainStat(lock);
    if (!directory?.isDirectory()) return false;
    const owner = readRecord(path.join(lock, ownerFile));
    if (!owner || typeof owner.token !== "string" || !/^[a-z0-9-]{1,128}$/.test(owner.token) || !processGone(owner.pid)) return false;
    const observed = { directory, owner: owner.stat };
    await hooks?.recovery?.("judged");
    await parent.check(signal);
    parent.verify();
    if (!sameLock(lock, observed) || !sameObject(markerStat, plainStat(marker))) return false;
    const files = new Map([[ownerFile, owner.stat]]);
    // One recovery claim per dead owner. A claim whose maker is also dead cannot block the next number.
    for (let number = 0; ; number++) {
      const name = `recovery-${owner.token}-${number}`;
      const claim = path.join(lock, name);
      try {
        fs.linkSync(marker, claim);
        files.set(name, markerStat);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
        const prior = readRecord(claim);
        if (!prior || !processGone(prior.pid)) return false;
        files.set(name, prior.stat);
      }
    }
    await hooks?.recovery?.("claimed");
    parent.verify();
    if (!sameLock(lock, observed)) return false;
    // Finish retiring an owned recovery claim even if the Send was cancelled.
    await removeLeftovers(parent, [await retireLock(parent, lock, observed, files)]);
    throwIfCancelled(signal);
    return true;
  }

  function privateFolder(folder: string, what: string, whatFile: (file: string) => string): Omit<PrivateFiles, "locked"> {
    const parents: [string, string][] = [[home, `the accounts folder ${home}`]];
    if (folder !== home) parents.push([folder, what]);
    function assertPlain(): void {
      if (!fs.lstatSync(folder).isDirectory()) throw new PackdeckError(`${what} is a link; remove it`);
    }

    async function inspect(items: [string, string][], signal?: AbortSignal) {
      assertPlainFolder();
      const seen = new Map(items.map(([target]) => [target, fs.lstatSync(target, { bigint: true })]));
      for (const [target, label] of items) {
        const stat = seen.get(target)!;
        if (stat.ino === 0n || !(target === home || target === folder ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n)) throw changed(label);
      }
      const sameHome = (now: fs.BigIntStats | undefined) => {
        const prior = seen.get(home)!;
        if (!now?.isDirectory() || !sameObject(prior, now) || prior.mode !== now.mode || prior.uid !== now.uid) throw changed(parents[0][1]);
        return now;
      };
      // Linux checks access by owner and mode. A sibling lock claim changes the directory's
      // timestamps and link count, not its privacy. Keep full stamps for files and transcript scans.
      const accountHome = process.platform === "linux" && folder === home;
      const verify = () => {
        assertPlainFolder();
        for (const [target, label] of items) {
          const now = plainStat(target);
          if (accountHome && target === home) {
            if ((sameHome(now).mode & 0o077n) !== 0n) throw changed(label);
          } else if (!unchanged(seen.get(target)!, now)) throw changed(label);
        }
      };
      let descriptors: string[];
      for (let retry = 0; ; retry++) {
        descriptors = await assertPrivateYielding(items, hooks, signal);
        assertPlainFolder();
        const now = plainStat(home);
        if (accountHome || unchanged(seen.get(home)!, now)) break;
        // A competing lock claim changes the accounts directory. Re-read privacy instead of inferring it from file times.
        if (retry === 2) throw changed(parents[0][1]);
        seen.set(home, sameHome(now));
      }
      verify();
      const refreshScanHome = (scanSignal?: AbortSignal) => {
        const now = plainStat(home);
        if (process.platform !== "win32" || folder === home || unchanged(seen.get(home)!, now)) return;
        const before = sameHome(now);
        // Losing first-use candidates are siblings of the scan target. Refresh only the ancestor's stamp, and only with the same descriptor.
        return assertPrivateYielding([parents[0]], hooks, scanSignal).then(([descriptor]) => {
          if (descriptor !== descriptors[0] || !unchanged(before, plainStat(home))) throw changed(parents[0][1]);
          seen.set(home, before);
        });
      };
      return { seen, verify, refreshScanHome };
    }

    async function present(names: string[], signal?: AbortSignal) {
      try {
        assertPlainFolder();
        assertPlain();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        // Even with no transcript folder, an existing accounts folder must pass its privacy check.
        if (plainStat(home)) return { found: [] as string[], ...await inspect([parents[0]], signal) };
        return { found: [] as string[], seen: new Map<string, fs.BigIntStats>(), verify: () => {}, refreshScanHome: () => undefined };
      }
      const found = names.filter((file) => {
        try {
          if (!fs.lstatSync(path.join(folder, file)).isFile()) throw new PackdeckError(`${whatFile(file)} is not a plain file; remove it`);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      });
      const items: [string, string][] = [...parents, ...found.map((file): [string, string] => [path.join(folder, file), whatFile(file)])];
      return { found, ...await inspect(items, signal) };
    }

    function withCheckedFile<T>(file: string, seen: fs.BigIntStats, use: (fd: number) => T): T {
      const target = path.join(folder, file);
      const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        if (!unchanged(seen, fs.fstatSync(fd, { bigint: true }))) throw changed(whatFile(file));
        return use(fd);
      } finally { fs.closeSync(fd); }
    }

    async function namesUpTo(matches: (file: string) => boolean, limit: number, signal?: AbortSignal): Promise<string[]> {
      const prior = await present([], signal);
      if (!prior.seen.has(folder)) return [];
      const names: string[] = [];
      const entries = await fs.promises.opendir(folder);
      try {
        const afterOpen = prior.refreshScanHome(signal);
        if (afterOpen) await afterOpen;
        prior.verify();
        while (names.length < limit) {
          throwIfCancelled(signal);
          const entry = await entries.read();
          if (!entry) break;
          if (matches(entry.name)) names.push(entry.name);
        }
        const afterRead = prior.refreshScanHome(signal);
        if (afterRead) await afterRead;
        prior.verify();
        throwIfCancelled(signal);
        return names;
      } finally { await entries.close(); }
    }

    return {
      async count(matches, limit, signal) {
        return (await namesUpTo(matches, limit, signal)).length;
      },
      async readPrefixes(matches, limit, bytes) {
        const names = await namesUpTo(matches, limit);
        if (names.length === 0) return [];
        const { found, seen, verify } = await present(names);
        const buffer = Buffer.alloc(bytes);
        const prefixes = found.map((file) => withCheckedFile(file, seen.get(path.join(folder, file))!, (fd) => {
          let read = 0;
          while (read < bytes) {
            const n = fs.readSync(fd, buffer, read, bytes - read, read);
            if (!n) break;
            read += n;
          }
          return buffer.toString("utf8", 0, read);
        }));
        verify();
        return prefixes;
      },
      async read(names, signal) {
        const selected = names ?? await namesUpTo((file) => file.endsWith(".json"), Infinity, signal);
        const { found, seen, verify } = await present(selected, signal);
        const texts = found.map((file) => withCheckedFile(file, seen.get(path.join(folder, file))!, (fd) => ({ name: file, text: fs.readFileSync(fd, "utf8") })));
        throwIfCancelled(signal);
        verify();
        return texts;
      },
      async write(file, text, signal) {
        throwIfCancelled(signal);
        if (!plainStat(folder)) {
          await secureHomeYielding(signal);
          if (folder !== home) {
            let made = true;
            try {
              fs.mkdirSync(folder, { mode: 0o700 });
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
              made = false;
            }
            assertPlain();
            if (made) await makePrivateYielding(folder, what, signal);
          }
        }
        const before = await present([file], signal);
        const target = path.join(folder, file);
        const prior = before.seen.get(target);
        const assertBefore = () => {
          for (const [parent, label] of parents) {
            const seen = before.seen.get(parent);
            if (!seen || !sameObject(seen, plainStat(parent))) throw changed(label);
          }
          const now = plainStat(target);
          if (prior ? !unchanged(prior, now) : now !== undefined) throw changed(whatFile(file));
        };
        before.verify();
        const temporary = openTemporary(target, `file ${target}`);
        try {
          await takeOwnershipYielding(...temporary.item, signal, () => { assertBefore(); temporary.check(); });
          const check = async (expected: fs.BigIntStats) => {
            assertBefore();
            temporary.check(expected);
            const { verify } = await inspect([...parents, ...(prior ? [[target, whatFile(file)] as [string, string]] : []), temporary.item], signal);
            return () => { verify(); assertBefore(); temporary.check(expected); };
          };
          // Fresh ACL reads, not directory timestamps, bind both the first write and every commit attempt.
          const ready = await check(temporary.check());
          throwIfCancelled(signal);
          ready();
          temporary.write(text);
          const written = temporary.check();
          await renameYielding(temporary.item[0], target, signal, () => check(written));
          temporary.check(undefined, target);
        } finally {
          temporary.close();
        }
      },
      async remove(file) {
        const { found, seen, verify } = await present([file]);
        if (found.length) {
          const target = path.join(folder, file);
          withCheckedFile(file, seen.get(target)!, () => {
            verify();
            fs.unlinkSync(target);
          });
        }
      },
    };
  }

  const accountFiles = privateFolder(home, `the accounts folder ${home}`, (name) => `the ${path.basename(name, ".json")} account file`);

  return {
    home,
    privateFiles(name: string): PrivateFiles {
      const folder = path.join(home, name);
      return { ...privateFolder(folder, `the ${name} folder ${folder}`, (file) => `the file ${path.join(folder, file)}`), locked: (signal, operation) => withLock(name, signal, operation, true) };
    },
    check,
    read,
    hasAccountFile: (route: RouteId) => plainStat(file(route)) !== undefined,
    async readYielding(route: RouteId, signal?: AbortSignal): Promise<Account | null> {
      const [found] = await accountFiles.read([path.basename(file(route))], signal);
      return found ? parseAccount(found.text, route) : null;
    },
    save,
    saveYielding(account: Account): Promise<void> {
      return accountFiles.write(path.basename(file(account.route)), JSON.stringify(account));
    },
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

function readRecord(file: string): { stat: fs.BigIntStats; pid?: unknown; token?: unknown } | null {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.size > 4096n) return null;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      if (!unchanged(stat, fs.fstatSync(fd, { bigint: true }))) return null;
      const bytes = Buffer.alloc(Number(stat.size) + 1);
      const count = fs.readSync(fd, bytes);
      if (count !== Number(stat.size) || !unchanged(stat, fs.fstatSync(fd, { bigint: true }))) return null;
      const value = JSON.parse(bytes.toString("utf8", 0, count));
      return value && typeof value === "object" ? { stat, pid: value.pid, token: value.token } : null;
    } finally { fs.closeSync(fd); }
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
