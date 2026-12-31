// Intent: a redirected linked Packdeck home must release only the library write lock Packdeck acquired, across both
// synchronous and yielding callers, aligned with VISION.md ("Packdeck changes only what it can match to its own record").
// Rule: When a synchronous or yielding locked operation finishes or fails, Packdeck releases only the library write lock
// it acquired and leaves every other library's lock and every replacement lock untouched, even if the configured home
// link, an ancestor link, the library folder, or the lock folder changes while the operation runs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openEngine } from "../src/engine.ts";
import { defaultHomes, homesFromEnv } from "../src/paths.ts";
import { atomicWriteSettings, LOCK_WAIT_MS, LOCK_WARNING, withLibraryLock, withWriteLock, withWriteLockYielding } from "../src/transaction.ts";
import { stripAgentEnv } from "./agent-env.ts";
import { deadHolder } from "./dead-holder.ts";
import { scratchFolder } from "./scratch-folder.ts";

const matt = fileURLToPath(new URL("fixtures/matt/", import.meta.url));
const transactionUrl = new URL("../src/transaction.ts", import.meta.url).href;

type LockSnapshot = {
  dirDev: bigint;
  dirIno: bigint;
  ownerDev: bigint;
  ownerIno: bigint;
  ownerRaw: string;
};

function snapshotLock(home: string): LockSnapshot {
  const lock = path.join(home, ".write-lock");
  const owner = path.join(lock, "owner.json");
  const dirStat = fs.lstatSync(lock, { bigint: true });
  const ownerStat = fs.lstatSync(owner, { bigint: true });
  return {
    dirDev: dirStat.dev,
    dirIno: dirStat.ino,
    ownerDev: ownerStat.dev,
    ownerIno: ownerStat.ino,
    ownerRaw: fs.readFileSync(owner, "utf8"),
  };
}

function assertLockIntact(home: string, before: LockSnapshot, label: string, expectedRetired: string[] = []): void {
  const after = snapshotLock(home);
  assert.deepEqual(after, before, `${label}: foreign or replacement lock must remain untouched`);
  const retired = fs.readdirSync(home).filter((entry) => entry.startsWith(".retired-lock-")).sort();
  assert.deepEqual(retired, [...expectedRetired].sort(), `${label}: unexpected retired locks beside the untouched lock`);
}

function createForeignLock(home: string, marker: string): LockSnapshot {
  const lock = path.join(home, ".write-lock");
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: process.ppid, token: marker }));
  return snapshotLock(home);
}

function retargetLink(link: string, target: string): void {
  fs.rmSync(link, { force: true });
  fs.symlinkSync(target, link, "junction");
}

function assertUnlockedAndWritable(home: string, label: string): void {
  assert.equal(fs.lstatSync(path.join(home, ".write-lock"), { throwIfNoEntry: false }), undefined, `${label}: lock must be released`);
  const retired = fs.readdirSync(home).filter((entry) => entry.startsWith(".retired-lock-"));
  assert.deepEqual(retired, [], `${label}: no retired lock may remain`);
  assert.equal(withWriteLock(home, () => "next"), "next", `${label}: follow-up write must acquire and release cleanly`);
}

async function spawnLockHolder(t: TestContext, root: string, libHome: string) {
  const holderHome = path.join(root, "holder-user-home");
  fs.mkdirSync(holderHome, { recursive: true });
  const env = { ...stripAgentEnv(), HOME: holderHome, USERPROFILE: holderHome, PACKDECK_HOME: libHome, PACKDECK_REGISTER_CLI: "0" };
  const script = [
    `import fs from "node:fs";`,
    `import { withWriteLock } from ${JSON.stringify(transactionUrl)};`,
    `withWriteLock(process.env.PACKDECK_HOME, () => {`,
    `  process.stdout.write("ready\\n");`,
    `  fs.readSync(0, Buffer.alloc(1), 0, 1, null);`,
    `});`,
  ].join("\n");
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  await new Promise<void>((resolve, reject) => {
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (stdout.includes("ready\n")) resolve();
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => reject(new Error(`lock holder exited early (${code}/${signal}): ${stderr}`)));
  });
  const release = async () => {
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    child.stdin.end("x");
    const status = await exited;
    assert.equal(status.code, 0, `lock holder should exit cleanly, stderr: ${stderr}`);
    assert.equal(status.signal, null);
  };
  return { child, release, snapshot: snapshotLock(libHome) };
}

type CallerKind = "withWriteLock" | "withLibraryLock" | "withWriteLockYielding";
type CaseSpec = {
  layout: "direct-link" | "ancestor-link" | "plain-home";
  mutation:
    | "redirect-to-empty-b"
    | "redirect-to-locked-b"
    | "redirect-to-missing"
    | "remove-link"
    | "replace-lock-in-a"
    | "replace-home-with-link-to-locked-b"
    | "replace-home-with-plain-locked-b"
    | "replace-lock-in-place";
};

const CASE_SPECS: CaseSpec[] = [
  { layout: "direct-link", mutation: "redirect-to-empty-b" },
  { layout: "direct-link", mutation: "redirect-to-locked-b" },
  { layout: "direct-link", mutation: "redirect-to-missing" },
  { layout: "direct-link", mutation: "remove-link" },
  { layout: "direct-link", mutation: "replace-lock-in-a" },
  { layout: "ancestor-link", mutation: "redirect-to-empty-b" },
  { layout: "ancestor-link", mutation: "redirect-to-locked-b" },
  { layout: "ancestor-link", mutation: "redirect-to-missing" },
  { layout: "ancestor-link", mutation: "remove-link" },
  { layout: "ancestor-link", mutation: "replace-lock-in-a" },
  { layout: "plain-home", mutation: "replace-home-with-link-to-locked-b" },
  { layout: "plain-home", mutation: "replace-home-with-plain-locked-b" },
  { layout: "plain-home", mutation: "replace-lock-in-place" },
];

const CALLERS: CallerKind[] = ["withWriteLock", "withLibraryLock", "withWriteLockYielding"];

// Bounded check over all 3 callers x 13 home-layout/mutation combinations x 2 outcomes x 2 trouble-handler modes = 156 cases.
test("bounded check: locked callers release only their acquired lock across linked-home redirections and replacements", async (t) => {
  let cases = 0;
  for (const caller of CALLERS) {
    for (const { layout, mutation } of CASE_SPECS) {
      for (const fails of [false, true]) {
        for (const withHandler of [false, true]) {
          cases += 1;
          const label = `${caller} | ${layout} | ${mutation} | ${fails ? "fails" : "succeeds"} | ${withHandler ? "handler" : "no-handler"}`;
          const root = scratchFolder(t, "packdeck-lock-bounded-");
          const libA = layout === "ancestor-link" ? path.join(root, "parent-a", "packdeck") : path.join(root, "lib-a");
          const libB = layout === "ancestor-link" ? path.join(root, "parent-b", "packdeck") : path.join(root, "lib-b");
          fs.mkdirSync(libA, { recursive: true });
          fs.mkdirSync(libB, { recursive: true });

          const link = layout === "ancestor-link" ? path.join(root, "root-link") : path.join(root, "home-link");
          let configuredHome: string;
          if (layout === "direct-link") {
            fs.symlinkSync(libA, link, "junction");
            configuredHome = link;
          } else if (layout === "ancestor-link") {
            fs.symlinkSync(path.join(root, "parent-a"), link, "junction");
            configuredHome = path.join(link, "packdeck");
          } else {
            configuredHome = libA;
          }

          let protectedHome: string | undefined;
          let protectedBefore: LockSnapshot | undefined;
          if (mutation === "redirect-to-locked-b" || mutation === "replace-home-with-link-to-locked-b") {
            protectedHome = libB;
            protectedBefore = createForeignLock(libB, `foreign-b-${cases}`);
          }

          const movedHome = path.join(root, "moved-a");
          const movedLock = path.join(root, "moved-lock");
          let originalLockSnapshot: LockSnapshot | undefined;

          const mutate = () => {
            originalLockSnapshot = snapshotLock(libA);
            if (mutation === "redirect-to-empty-b" || mutation === "redirect-to-locked-b") {
              retargetLink(link, layout === "ancestor-link" ? path.join(root, "parent-b") : libB);
            } else if (mutation === "redirect-to-missing") {
              retargetLink(link, path.join(root, "missing-target"));
            } else if (mutation === "remove-link") {
              fs.rmSync(link, { force: true });
            } else if (mutation === "replace-lock-in-a" || mutation === "replace-lock-in-place") {
              fs.renameSync(path.join(libA, ".write-lock"), movedLock);
              protectedHome = libA;
              protectedBefore = createForeignLock(libA, `replacement-lock-${cases}`);
            } else if (mutation === "replace-home-with-link-to-locked-b") {
              fs.renameSync(libA, movedHome);
              fs.symlinkSync(libB, libA, "junction");
            } else if (mutation === "replace-home-with-plain-locked-b") {
              fs.renameSync(libA, movedHome);
              fs.mkdirSync(libA, { recursive: true });
              protectedHome = libA;
              protectedBefore = createForeignLock(libA, `replacement-home-${cases}`);
            }
          };

          let troubleCount = 0;
          const onTrouble = withHandler
            ? (value: string) => {
                troubleCount += 1;
                return `${value}:troubled`;
              }
            : undefined;

          const runOp = () => {
            mutate();
            if (fails) throw new Error("operation failed");
            return "ok";
          };

          let returned: string | undefined;
          let caught: unknown;
          try {
            if (caller === "withWriteLock") {
              returned = withWriteLock(configuredHome, runOp, onTrouble);
            } else if (caller === "withLibraryLock") {
              returned = withLibraryLock(configuredHome, () => runOp(), onTrouble);
            } else {
              returned = await withWriteLockYielding(configuredHome, async () => {
                await Promise.resolve();
                return runOp();
              }, onTrouble);
            }
          } catch (error) {
            caught = error;
          }

          const stillPinned = !mutation.startsWith("replace-");
          if (stillPinned) {
            assert.equal(troubleCount, 0, `${label}: pinned release must not report trouble`);
            if (fails) {
              assert.match(String(caught), /operation failed/, label);
            } else {
              assert.equal(caught, undefined, `${label}: unexpected error ${caught}`);
              assert.equal(returned, "ok", label);
            }
            assertUnlockedAndWritable(libA, label);
          } else {
            if (fails) {
              assert.equal(troubleCount, 0, `${label}: failed operation keeps its own error without trouble callback`);
              assert.match(String(caught), /operation failed/, label);
            } else if (withHandler) {
              assert.equal(caught, undefined, `${label}: trouble handler must keep result`);
              assert.equal(returned, "ok:troubled", label);
              assert.equal(troubleCount, 1, label);
            } else {
              assert.match(String(caught), /could not verify its write lock before releasing it/, label);
            }
            // Original lock stayed where it was moved, and active lock tracking released it so a later write can recover it.
            if (mutation === "replace-lock-in-a" || mutation === "replace-lock-in-place") {
              assert.equal(fs.readFileSync(path.join(movedLock, "owner.json"), "utf8"), originalLockSnapshot!.ownerRaw, label);
            } else {
              assert.deepEqual(snapshotLock(movedHome), originalLockSnapshot, `${label}: moved original home keeps original lock`);
              assert.equal(withWriteLock(movedHome, () => "recovered"), "recovered", `${label}: abandoned self-lock in moved home must be recoverable`);
            }
          }

          if (protectedHome && protectedBefore) {
            assertLockIntact(protectedHome, protectedBefore, label);
          }
        }
      }
    }
  }
  assert.equal(cases, CALLERS.length * CASE_SPECS.length * 2 * 2);
});

test("synchronous and yielding engine callers release only library A while a live process holds library B", async (t) => {
  const root = scratchFolder(t, "packdeck-lock-engine-");
  const parentA = path.join(root, "parent-a");
  const parentB = path.join(root, "parent-b");
  const libA = path.join(parentA, "packdeck");
  const libB = path.join(parentB, "packdeck");
  fs.mkdirSync(libA, { recursive: true });
  fs.mkdirSync(libB, { recursive: true });

  // 1. Direct linked home with synchronous openEngine write (withWriteLock).
  const directLink = path.join(root, "packdeck-link");
  fs.symlinkSync(libA, directLink, "junction");
  const directHomes = homesFromEnv({ PACKDECK_HOME: directLink }, path.join(root, "user-a"));
  const syncEngine = openEngine({ home: directLink, homes: directHomes, allowRoots: [root], registerWithCli: false });

  const holder = await spawnLockHolder(t, root, libB);
  const renameSync = fs.renameSync;
  let redirectedSync = false;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    renameSync(from, to);
    if (!redirectedSync && path.basename(String(to)) === "profiles.json") {
      redirectedSync = true;
      retargetLink(directLink, libB);
    }
  });
  syncEngine.createProfile("InA");
  t.mock.restoreAll();
  assert.equal(redirectedSync, true, "synchronous write redirected the linked home mid-lock");
  assert.deepEqual(syncEngine.recoveryNotices(), [], "pinned release raises no lock warning");
  assertUnlockedAndWritable(libA, "synchronous engine write");
  assertLockIntact(libB, holder.snapshot, "synchronous engine write must not touch live holder in libB");

  // 2. Ancestor-linked home with yielding openEngine callers (organizerCheck and organizerApply via withWriteLockYielding).
  const ancestorLink = path.join(root, "home-root");
  fs.symlinkSync(parentA, ancestorLink, "junction");
  const linkedHome = path.join(ancestorLink, "packdeck");
  const yieldingHomes = defaultHomes(path.join(root, "user-y"));
  yieldingHomes.packdeck = linkedHome;
  const yieldingEngine = openEngine({ home: linkedHome, homes: yieldingHomes, allowRoots: [root], registerWithCli: false });
  yieldingEngine.add(matt);

  for (const mode of ["organizerCheck", "organizerApply"] as const) {
    retargetLink(ancestorLink, parentA);
    const request = await yieldingEngine.organizerRequest();
    const [shown, key] = Object.entries(request.ids).find(([, value]) => value === "matt:skills/tdd")!;
    const lstatSync = fs.lstatSync;
    let redirectedYielding = false;
    // Redirect the ancestor link while atomicWriteYielding is active inside withWriteLockYielding.
    t.mock.method(fs, "lstatSync", ((target: fs.PathLike, options?: unknown) => {
      const value = (lstatSync as (...args: unknown[]) => unknown)(target, options);
      const base = path.basename(String(target));
      if (!redirectedYielding && base.endsWith(".tmp") && (base.startsWith(".tags.json.") || base.includes(".json."))) {
        redirectedYielding = true;
        retargetLink(ancestorLink, parentB);
      }
      return value;
    }) as typeof fs.lstatSync);
    if (mode === "organizerCheck") {
      await assert.rejects(
        yieldingEngine.organizerCheck({ tags: [{ id: shown, add: ["testing"] }], duplicates: [], drift: [] }, request.sha256, 0, request.snapshot),
        /changed before|the library changed since the request was shown/,
      );
    } else {
      await assert.rejects(
        yieldingEngine.organizerApply([{ key, add: ["testing"] }], request.sha256, 0, request.snapshot),
        /changed before publication|the library changed since the request was shown/,
      );
    }
    t.mock.restoreAll();
    assert.equal(redirectedYielding, true, `${mode}: ancestor link redirected while holding yielding lock`);
    assert.deepEqual(yieldingEngine.recoveryNotices(), [], `${mode}: pinned release raises no lock warning`);
    assertUnlockedAndWritable(libA, mode);
    assertLockIntact(libB, holder.snapshot, `${mode}: live holder lock in libB must stay untouched`);
  }

  await holder.release();
  assertUnlockedAndWritable(libB, "after live holder releases libB");
});

test("same-process concurrent yielding writes across a redirected link keep each library's lock isolated", async (t) => {
  const root = scratchFolder(t, "packdeck-lock-concurrent-yielding-");
  const libA = path.join(root, "lib-a");
  const libB = path.join(root, "lib-b");
  fs.mkdirSync(libA, { recursive: true });
  fs.mkdirSync(libB, { recursive: true });
  const link = path.join(root, "home-link");
  fs.symlinkSync(libA, link, "junction");

  let releaseA!: () => void;
  let releaseB!: () => void;
  let enteredA!: () => void;
  let enteredB!: () => void;
  const aInside = new Promise<void>((resolve) => { enteredA = resolve; });
  const bInside = new Promise<void>((resolve) => { enteredB = resolve; });
  const aWait = new Promise<void>((resolve) => { releaseA = resolve; });
  const bWait = new Promise<void>((resolve) => { releaseB = resolve; });

  const writerA = withWriteLockYielding(link, async () => {
    enteredA();
    await aWait;
    return "from-a";
  });
  await aInside;
  retargetLink(link, libB);

  const writerB = withWriteLockYielding(link, async () => {
    enteredB();
    await bWait;
    return "from-b";
  });
  await bInside;
  const lockBBefore = snapshotLock(libB);

  releaseA();
  assert.equal(await writerA, "from-a");
  assertUnlockedAndWritable(libA, "libA after writerA finishes");
  assertLockIntact(libB, lockBBefore, "libB while writerB still holds it");

  // Re-entering libB must still fail immediately as self-busy while writerB holds its token.
  const startedAt = Date.now();
  assert.throws(() => withWriteLock(libB, () => "nope"), /Packdeck is writing this library; try again/);
  assert.ok(Date.now() - startedAt < LOCK_WAIT_MS / 2, "re-entering libB must fail immediately as self-busy");

  releaseB();
  assert.equal(await writerB, "from-b");
  assertUnlockedAndWritable(libB, "libB after writerB finishes");
});

test("release refuses to remove a retired path swapped between rename and removal", async (t) => {
  for (const mode of ["sync", "yielding"] as const) {
    const root = scratchFolder(t, `packdeck-lock-swap-retired-${mode}-`);
    const lib = path.join(root, "lib");
    const saved = path.join(root, "saved-retired");
    fs.mkdirSync(lib, { recursive: true });
    let decoyPath = "";
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      rename(from, to);
      if (path.basename(String(to)).startsWith(".retired-lock-")) {
        decoyPath = String(to);
        rename(decoyPath, saved);
        fs.mkdirSync(decoyPath);
        fs.writeFileSync(path.join(decoyPath, "keep.txt"), "do not remove\n");
      }
    });
    let warned = false;
    const warn = (value: string) => {
      warned = true;
      return `${value}:${LOCK_WARNING}`;
    };
    const result = mode === "sync"
      ? withWriteLock(lib, () => "done", warn)
      : await withWriteLockYielding(lib, async () => "done", warn);
    t.mock.restoreAll();
    assert.equal(warned, true, `${mode}: swapped retired path must trigger release trouble`);
    assert.equal(result, `done:${LOCK_WARNING}`);
    assert.equal(fs.readFileSync(path.join(decoyPath, "keep.txt"), "utf8"), "do not remove\n", `${mode}: replacement directory must not be deleted`);
  }
});

test("dead-writer recovery stays pinned to library A on redirect and recovers a stale self-lock while another home is held", async (t) => {
  const root = scratchFolder(t, "packdeck-lock-recovery-pin-");
  const libA = path.join(root, "lib-a");
  const libB = path.join(root, "lib-b");
  fs.mkdirSync(libA, { recursive: true });
  fs.mkdirSync(libB, { recursive: true });
  const link = path.join(root, "home-link");
  fs.symlinkSync(libA, link, "junction");

  // Part 1: Redirect during dead-writer recovery must retire only libA's dead lock and leave libB's live lock untouched.
  const dead = deadHolder();
  fs.mkdirSync(path.join(libA, ".write-lock"));
  fs.writeFileSync(path.join(libA, ".write-lock", "owner.json"), JSON.stringify({ pid: dead }));
  const foreignB = createForeignLock(libB, "live-in-b");

  const openSync = fs.openSync;
  let redirected = false;
  t.mock.method(fs, "openSync", ((target: fs.PathLike, ...rest: unknown[]) => {
    const fd = (openSync as (...args: unknown[]) => number)(target, ...rest);
    if (!redirected && path.basename(String(target)) === "recovery") {
      redirected = true;
      retargetLink(link, libB);
    }
    return fd;
  }) as typeof fs.openSync);
  assert.equal(withWriteLock(link, () => "recovered-a"), "recovered-a");
  t.mock.restoreAll();
  assert.equal(redirected, true);
  assertUnlockedAndWritable(libA, "libA after pinned dead-writer recovery");
  assertLockIntact(libB, foreignB, "libB untouched during dead-writer recovery");

  // Part 2: An unreleased self-lock in libA is still recovered while this process actively holds a yielding lock on libB.
  const libC = path.join(root, "lib-c");
  fs.mkdirSync(libC, { recursive: true });
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (path.resolve(String(from)) === path.join(libA, ".write-lock")) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    rename(from, to);
  });
  assert.equal(withWriteLock(libA, () => "left-behind", (value) => value), "left-behind");
  t.mock.restoreAll();
  assert.ok(fs.existsSync(path.join(libA, ".write-lock")), "libA holds a stale self-lock after failed release");

  let releaseC!: () => void;
  let enteredC!: () => void;
  const cInside = new Promise<void>((resolve) => { enteredC = resolve; });
  const cWait = new Promise<void>((resolve) => { releaseC = resolve; });
  const holdingC = withWriteLockYielding(libC, async () => {
    enteredC();
    await cWait;
    return "c-done";
  });
  await cInside;
  assert.equal(withWriteLock(libA, () => "recovered-while-c-held"), "recovered-while-c-held");
  assertUnlockedAndWritable(libA, "libA recovered while libC held");
  releaseC();
  assert.equal(await holdingC, "c-done");
  assertUnlockedAndWritable(libC, "libC after release");
});

test("settings staging under a redirected linked home stays in the acquired library and never writes into the new target", async (t) => {
  for (const mode of ["sync", "yielding"] as const) {
    const root = scratchFolder(t, `packdeck-lock-staging-${mode}-`);
    const libA = path.join(root, "lib-a");
    const libB = path.join(root, "lib-b");
    const agent = path.join(root, "agent");
    fs.mkdirSync(libA, { recursive: true });
    fs.mkdirSync(libB, { recursive: true });
    fs.mkdirSync(agent, { recursive: true });
    const link = path.join(root, "home-link");
    fs.symlinkSync(libA, link, "junction");
    const foreignB = createForeignLock(libB, `staging-b-${mode}`);
    const settingsFile = path.join(agent, "settings.json");
    fs.writeFileSync(settingsFile, '{"before":true}\n');

    const stagedDirs: string[] = [];
    const writeFileSync = fs.writeFileSync;
    t.mock.method(fs, "writeFileSync", ((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof target === "string" && path.basename(target).startsWith(".settings-write-")) {
        stagedDirs.push(fs.realpathSync.native(path.dirname(target)));
      }
      return (writeFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.writeFileSync);

    const writeSettings = () => {
      retargetLink(link, libB);
      atomicWriteSettings(settingsFile, '{"after":true}\n');
    };
    if (mode === "sync") withWriteLock(link, writeSettings);
    else await withWriteLockYielding(link, async () => { await Promise.resolve(); writeSettings(); });
    t.mock.restoreAll();

    assert.ok(stagedDirs.length > 0, `${mode}: atomicWriteSettings must write a settings staging record`);
    for (const dir of stagedDirs) {
      assert.ok(dir === libA || dir === path.join(libA, ".write-lock"), `${mode}: staging record wrote to unexpected dir ${dir}`);
    }
    assert.equal(fs.readFileSync(settingsFile, "utf8"), '{"after":true}\n');
    assertUnlockedAndWritable(libA, `${mode} settings write`);
    assertLockIntact(libB, foreignB, `${mode} settings write must not touch libB lock`);
    assert.deepEqual(fs.readdirSync(libB), [".write-lock"], `${mode}: no settings stage record may be written in libB`);
    assert.deepEqual(fs.readdirSync(path.join(libB, ".write-lock")), ["owner.json"], `${mode}: no pending record may enter libB/.write-lock`);
  }

  // Redirecting the link during beforeRecovery must keep prepareWrite's cleanup inside libA and never touch libB.
  const root = scratchFolder(t, "packdeck-lock-prepare-pin-");
  const libA = path.join(root, "lib-a");
  const libB = path.join(root, "lib-b");
  fs.mkdirSync(libA, { recursive: true });
  fs.mkdirSync(libB, { recursive: true });
  const retiredA = path.join(libA, ".retired-lock-00000000-0000-4000-8000-000000000001");
  const retiredB = path.join(libB, ".retired-lock-00000000-0000-4000-8000-000000000002");
  fs.mkdirSync(retiredA);
  fs.mkdirSync(retiredB);
  const foreignB = createForeignLock(libB, "prepare-b");
  const link = path.join(root, "home-link");
  fs.symlinkSync(libA, link, "junction");
  withWriteLock(link, () => "ok", undefined, undefined, () => retargetLink(link, libB));
  assert.equal(fs.existsSync(retiredA), false, "prepareWrite cleans libA's retired lock");
  assert.equal(fs.existsSync(retiredB), true, "prepareWrite must not touch libB's retired lock");
  assertUnlockedAndWritable(libA, "libA after beforeRecovery redirect");
  assertLockIntact(libB, foreignB, "libB untouched after beforeRecovery redirect", [path.basename(retiredB)]);
});

test("changing owner.json permissions or timestamps during a write still releases Packdeck's own lock", async (t) => {
  for (const mode of ["sync", "yielding"] as const) {
    const root = scratchFolder(t, `packdeck-lock-touched-owner-${mode}-`);
    const lib = path.join(root, "lib");
    fs.mkdirSync(lib, { recursive: true });
    let warned = false;
    const touchOwner = () => {
      const ownerPath = path.join(lib, ".write-lock", "owner.json");
      const before = fs.lstatSync(ownerPath);
      if (process.platform !== "win32") {
        const nextMode = (before.mode & 0o777) === 0o600 ? 0o640 : 0o600;
        fs.chmodSync(ownerPath, nextMode);
      }
      const bumped = new Date(before.mtimeMs + 2_000);
      fs.utimesSync(ownerPath, bumped, bumped);
    };
    const warn = (value: string) => {
      warned = true;
      return value;
    };
    const result = mode === "sync"
      ? withWriteLock(lib, () => { touchOwner(); return "done"; }, warn)
      : await withWriteLockYielding(lib, async () => { await Promise.resolve(); touchOwner(); return "done"; }, warn);
    assert.equal(result, "done", `${mode}: operation result preserved`);
    assert.equal(warned, false, `${mode}: touching owner.json metadata must not stop lock release`);
    assertUnlockedAndWritable(lib, `${mode} after owner.json metadata change`);
  }
});
