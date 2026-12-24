// Intent: in its Microsoft Store package on Windows, Packdeck keeps saved accounts in a real folder shared with the
// installer's app and starts agents outside the package, since Windows redirects what the package itself writes.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openAccounts, type Account, type AccountHooks } from "../src/accounts.ts";
import { makeRealFolder, spawnOutsidePackage, spawnSyncOutsidePackage } from "../src/store-package.ts";
import { PackdeckError } from "../src/store.ts";
import { buildTerminalLaunchPreview, executeTerminalLaunch } from "../src/terminal-launch.ts";
import { candidateNode } from "../src/windows-job.ts";
import { codexAccess } from "./provider-stand-in.ts";
import { scratchFolder } from "./scratch-folder.ts";
import { windows, windowsLaunchScript } from "./terminal-stand-ins.ts";

const withFfi = candidateNode(process.versions, process.execPath, undefined);
const launcherSkip = (!windows && "only Windows has the launcher") || (!withFfi && "this Node.js has no node:ffi");

const account = (): Account => ({
  route: "codex",
  access: codexAccess(),
  refresh: "rt_codex_1",
  expires: Date.now() + 3_600_000,
  accountId: "4f0c2d1e-9a8b-4c7d-8e6f-5a4b3c2d1e0f",
  label: "person@example.com",
  connectedAt: Date.now(),
});

// The accounts folder as it sits on Windows: inside Packdeck's data folder, which may not exist yet.
function accountFolders(t: TestContext) {
  const root = scratchFolder(t, "packdeck-store-test-");
  const data = path.join(root, "Packdeck");
  return { data, accounts: path.join(data, "accounts"), library: path.join(root, "library") };
}

// Bounded check: every operation of the account store that can make the accounts folder, with and without Packdeck's
// data folder there before it.
const operations: Array<[string, (store: ReturnType<typeof openAccounts>) => unknown]> = [
  ["save", (store) => store.save(account())],
  ["saveYielding", (store) => store.saveYielding(account())],
  ["a private file's write", (store) => store.privateFiles("drafts").write("draft.json", "{}")],
  ["a private folder's lock", (store) => store.privateFiles("conversations").locked(undefined, async () => {})],
  ["an account's lock", (store) => store.withLock("codex", undefined, async () => {})],
];
for (const [name, operation] of operations) {
  test(`${name} has Packdeck's data folder made before anything is written there`, async (t) => {
    for (const dataThere of [false, true]) {
      const { data, accounts, library } = accountFolders(t);
      const calls: Array<{ folder: string; data: boolean; accounts: boolean }> = [];
      // Stands in for the launcher, which makes the folder outside the package.
      const hooks: AccountHooks = {
        makeParent: (folder) => {
          calls.push({ folder, data: fs.existsSync(data), accounts: fs.existsSync(accounts) });
          fs.mkdirSync(folder, { recursive: true });
        },
      };
      if (dataThere) fs.mkdirSync(data);
      await operation(openAccounts(accounts, library, hooks));
      assert.deepEqual(calls[0], { folder: data, data: dataThere, accounts: false }, `data folder there: ${dataThere}`);
      assert.ok(fs.existsSync(accounts), `data folder there: ${dataThere}`);
    }
  });
}

// What Electron sets in a process that has package identity.
function asStorePackage(t: TestContext): void {
  const own = process as { windowsStore?: boolean };
  own.windowsStore = true;
  t.after(() => { delete own.windowsStore; });
}

// Where the launcher cannot run, as off Windows, the Store package must not fall back to a folder of its own making.
test("the Store package saves no account when its data folder cannot be made outside the package", { skip: windows && "the launcher makes the folder on Windows" }, async (t) => {
  asStorePackage(t);
  const { data, accounts, library } = accountFolders(t);
  const store = openAccounts(accounts, library);
  assert.throws(() => store.save(account()), PackdeckError);
  await assert.rejects(async () => store.saveYielding(account()), PackdeckError);
  assert.equal(fs.existsSync(data), false);
});

test("the Store package opens a PowerShell window through the window starter, and Windows Terminal as before", { skip: !withFfi && "this Node.js has no node:ffi" }, async (t) => {
  const workspace = scratchFolder(t, "packdeck-store-launch-");
  const claude = "C:\\Users\\dev\\.local\\bin\\claude.exe";
  const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const windowsTerminal = "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe";
  const launch = async (programs: string[], exitCode: number) => {
    const options = {
      platform: "win32" as const,
      env: { Path: "C:\\Users\\dev\\.local\\bin", LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local", SystemRoot: "C:\\Windows" },
      isExecutable: (p: string) => programs.includes(p),
      realpathSync: (p: string) => p,
      targetInfo: { kind: "skill" as const, id: "installed:claude:ub-mode", name: "ub-mode", harnesses: ["claude"] },
      harness: "claude",
      cwd: workspace,
    };
    const preview = buildTerminalLaunchPreview(options);
    const spawned: Array<{ executable: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const done = executeTerminalLaunch({
      ...options,
      confirmed: true,
      previewHash: preview.previewHash,
      storePackage: true,
      spawnFn: (executable, args, spawnOptions) => {
        spawned.push({ executable, args, env: spawnOptions.env ?? {} });
        const child = new EventEmitter();
        queueMicrotask(() => {
          child.emit("spawn");
          child.emit("exit", exitCode);
        });
        return child;
      },
    });
    return { preview, spawned, done };
  };

  const window = await launch([claude, powershell], 0);
  await window.done;
  assert.equal(window.spawned.length, 1);
  assert.equal(window.spawned[0].executable, process.execPath);
  const words = window.spawned[0].env.PACKDECK_WINDOW_LINE!.split(" ");
  assert.deepEqual(words.slice(0, -1), [powershell, "-NoExit", "-EncodedCommand"]);
  assert.deepEqual(windowsLaunchScript(words.at(-1)!), { cwd: workspace, command: window.preview.command });

  const refused = await launch([claude, powershell], 1);
  await assert.rejects(refused.done, (error) => error instanceof PackdeckError && /Windows did not open the window/.test(error.message));

  const terminal = await launch([claude, powershell, windowsTerminal], 0);
  await terminal.done;
  assert.equal(terminal.spawned[0].executable, windowsTerminal);
  assert.equal(terminal.spawned[0].env.PACKDECK_WINDOW_LINE, undefined);
});

// Deterministic xorshift32 with a fixed seed, so every failure reproduces.
function makeRng(seed: number) {
  let state = seed >>> 0;
  return (below: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % below;
  };
}

// Pieces of folder names and arguments that cmd or a command line could read as something else.
const awkward = ["a", "B", "7", " ", "&", "%", "^", "!", "(", ")", "'", "=", ";", ",", "@", "$", "`", "%TEMP%", "!PATH!", "é", "漢", "’"];
const pick = (next: (below: number) => number, pieces: string[], most: number) => Array.from({ length: 1 + next(most) }, () => pieces[next(pieces.length)]).join("");

test("property test (seed 20261224, 25 folders): the launcher makes exactly the folder named", { skip: launcherSkip, timeout: 240_000 }, (t) => {
  const next = makeRng(20261224);
  const root = scratchFolder(t, "packdeck-store-folder-");
  for (let index = 0; index < 25; index += 1) {
    const parent = path.join(root, String(index));
    // Windows drops a name's trailing spaces, so each name ends in a letter.
    const names = [`${pick(next, awkward, 8)}p`, `${pick(next, awkward, 8)}q`];
    const folder = path.join(parent, ...names);
    makeRealFolder(folder);
    assert.deepEqual(fs.readdirSync(parent), [names[0]], folder);
    assert.deepEqual(fs.readdirSync(path.join(parent, names[0])), [names[1]], folder);
    makeRealFolder(folder);
  }
});

const echo = "let input = ''; process.stdin.on('data', (chunk) => input += chunk); process.stdin.on('end', () => { process.stdout.write(JSON.stringify({ words: process.argv.slice(2), input })); process.exitCode = Number(process.argv[1]); });";

test("property test (seed 20261225, 10 commands): a program started outside the package gets its words and input, and returns its output and exit code", { skip: launcherSkip, timeout: 240_000 }, async (t) => {
  const next = makeRng(20261225);
  const cwd = scratchFolder(t, "packdeck-store-run-");
  for (let index = 0; index < 10; index += 1) {
    const words = Array.from({ length: next(5) }, () => (next(6) === 0 ? "" : pick(next, [...awkward, "\"", "\\"], 8)));
    const code = next(200);
    const args = ["-e", echo, String(code), ...words];

    const child = spawnOutsidePackage(process.execPath, args, { cwd, env: { ...process.env }, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk) => { out += chunk; });
    child.stdin!.end(`line ${index} é\n`);
    const status = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    assert.deepEqual([status, JSON.parse(out)], [code, { words, input: `line ${index} é\n` }]);

    const run = spawnSyncOutsidePackage(process.execPath, args, { cwd, env: { ...process.env }, timeout: 30_000 });
    assert.deepEqual([run.error, run.status, JSON.parse(run.stdout)], [undefined, code, { words, input: "" }], run.stderr);
  }
});
