// Intent: in its Microsoft Store package on Windows, Packdeck keeps saved accounts in a real folder shared with the
// installer's app and starts agents outside the package, since Windows redirects what the package itself writes.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openAccounts, type Account, type AccountHooks } from "../src/accounts.ts";
import { makeRealFolder, spawnOutsidePackage, spawnSyncOutsidePackage, windowStarter } from "../src/store-package.ts";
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
  test(`${name} asks for Packdeck's data folder before anything is written there`, async (t) => {
    for (const dataThere of [false, true]) {
      const { data, accounts, library } = accountFolders(t);
      const calls: Array<{ folder: string; data: boolean; accounts: boolean }> = [];
      // Stands in for the launcher, and ends the operation where the launcher would make the folder: going on would judge
      // who may open a new folder, which depends on the Windows account running the test and is not this test's fact.
      const asked = new Error("the launcher was asked");
      const hooks: AccountHooks = {
        makeParent: (folder) => {
          calls.push({ folder, data: fs.existsSync(data), accounts: fs.existsSync(accounts) });
          throw asked;
        },
      };
      if (dataThere) fs.mkdirSync(data);
      await assert.rejects(async () => operation(openAccounts(accounts, library, hooks)), (error) => error === asked, `data folder there: ${dataThere}`);
      assert.deepEqual(calls, [{ folder: data, data: dataThere, accounts: false }], `data folder there: ${dataThere}`);
      assert.deepEqual([fs.existsSync(data), fs.existsSync(accounts)], [dataThere, false], `data folder there: ${dataThere}`);
    }
  });
}

// What Electron sets in its own processes. With them Packdeck runs the Node.js its app carries, here from a folder that
// holds none, so nothing can be launched.
function insideTheApp(t: TestContext): string {
  const own = process as { resourcesPath?: string };
  const resources = scratchFolder(t, "packdeck-store-app-");
  Object.defineProperty(process.versions, "electron", { value: "45.6.1", configurable: true });
  own.resourcesPath = resources;
  t.after(() => {
    delete (process.versions as { electron?: string }).electron;
    delete own.resourcesPath;
  });
  return path.join(resources, "node", "node.exe");
}

// Where the launcher cannot run, the Store package must not fall back to a folder of its own making.
test("the Store package saves no account when its data folder cannot be made outside the package", async (t) => {
  // What Electron sets in a process that has package identity.
  const own = process as { windowsStore?: boolean };
  own.windowsStore = true;
  t.after(() => { delete own.windowsStore; });
  insideTheApp(t);
  const { data, accounts, library } = accountFolders(t);
  const store = openAccounts(accounts, library);
  assert.throws(() => store.save(account()), PackdeckError);
  await assert.rejects(async () => store.saveYielding(account()), PackdeckError);
  assert.equal(fs.existsSync(data), false);
});

test("a folder path that would break out of its quotes in cmd is refused before cmd reads it", () => {
  for (const folder of ["", 'C:\\Users\\dev" & calc & "', "C:\\Users\\dev\nPackdeck", "C:\\Users\\dev\rPackdeck", "C:\\Users\\dev\0Packdeck"]) {
    assert.throws(() => makeRealFolder(folder), /that is not a name Windows allows/, JSON.stringify(folder));
  }
});

// Intent: the window starter opens the window outside the package, and says so when Windows refuses. Bounded check:
// the real script in a simulated Windows, with each of its calls failing in turn.
test("the window starter opens its command line in a new console outside the package, or reports Windows' error", () => {
  const start = new Function("require", "process", windowStarter) as (...world: unknown[]) => void;
  for (const fails of ["nothing", "InitializeProcThreadAttributeList", "UpdateProcThreadAttribute", "CreateProcessW"]) {
    const env: Record<string, string> = { Path: "C:\\Windows", PACKDECK_WINDOW_LINE: "powershell.exe -NoExit", PACKDECK_WINDOW_ASIDE: JSON.stringify({ NODE_OPTIONS: "--agent" }) };
    let policy: [bigint, number] | undefined;
    const windows: unknown[] = [];
    const functions = {
      InitializeProcThreadAttributeList(list: Buffer | null, _count: number, _flags: number, size: Buffer) {
        if (!list) {
          size.writeBigUInt64LE(48n, 0);
          return 0;
        }
        return fails === "InitializeProcThreadAttributeList" ? 0 : 1;
      },
      UpdateProcThreadAttribute(_list: Buffer, _flags: number, attribute: bigint, value: Buffer) {
        if (fails === "UpdateProcThreadAttribute") return 0;
        policy = [attribute, value.readUInt32LE(0)];
        return 1;
      },
      CreateProcessW(_file: null, line: Buffer, _a: null, _b: null, inherit: number, flags: number, _env: null, _dir: null, startup: Buffer) {
        if (fails === "CreateProcessW") return 0;
        windows.push({ line: line.toString("utf16le"), inherit, flags, size: startup.readUInt32LE(0), attributes: startup.readBigUInt64LE(104), policy, env: { ...env } });
        return 1;
      },
      GetLastError: () => 87,
    };
    let code = 0;
    let said = "";
    const simulated = { env, stderr: { write: (text: string) => { said += text; } }, exit: (value: number) => { code = value; throw new Error("exit"); } };
    try {
      start(() => ({ dlopen: () => ({ functions }), getRawPointer: () => 0x1000n }), simulated);
    } catch (error) {
      assert.equal((error as Error).message, "exit", fails);
    }
    if (fails === "nothing") {
      // CREATE_NEW_CONSOLE and EXTENDED_STARTUPINFO_PRESENT, with the desktop app policy that leaves the package.
      assert.deepEqual([code, said, windows], [0, "", [{ line: "powershell.exe -NoExit\0", inherit: 0, flags: 0x80010, size: 112, attributes: 0x1000n, policy: [0x20012n, 1], env: { Path: "C:\\Windows", NODE_OPTIONS: "--agent" } }]]);
    } else {
      assert.deepEqual([code, said, windows], [1, "Windows error 87\n", []], fails);
    }
  }
});

test("the Store package opens a PowerShell window through the window starter, and Windows Terminal as before", async (t) => {
  const bundledNode = insideTheApp(t);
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
  assert.equal(window.spawned[0].executable, bundledNode);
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
  const missing = spawnSyncOutsidePackage(path.join(cwd, "no such.exe"), [], { cwd, env: { ...process.env }, timeout: 30_000 });
  assert.equal(missing.error?.code, "ENOENT", missing.stderr);
});

// Intent: the Windows release produces a Store package for Windows 11 that asks for runFullTrust alone and takes its
// names from one file. electron-builder refuses the whole build over any dollar-brace name in the manifest it cannot
// fill in, one in a comment included.
test("electron-builder writes the Store package's manifest from the Store config", async (t) => {
  const desktop = createRequire(new URL("../desktop/package.json", import.meta.url));
  const builder = createRequire(desktop.resolve("electron-builder"));
  const AppXTarget = builder("app-builder-lib/out/targets/AppxTarget").default;
  const { SaxesParser } = desktop("saxes");
  const config = desktop("./store/electron-builder.cjs");
  const identity = desktop("./store/identity.json");
  const app = desktop("./package.json");
  const desktopFolder = fileURLToPath(new URL("../desktop/", import.meta.url));
  // Its own manifest writer, given what electron-builder reads from package.json and the Store config.
  const target = Object.assign(Object.create(AppXTarget.prototype), {
    options: config.appx,
    packager: {
      appInfo: {
        name: app.name,
        productName: config.productName,
        productFilename: config.productName,
        description: app.description,
        getVersionInWeirdWindowsForm: () => `${app.version}.0`,
      },
      config,
      platformSpecificBuildOptions: config.win,
      info: { metadata: app, appDir: desktopFolder },
      getResource: async (file: string) => path.join(desktopFolder, file),
    },
  });
  const file = path.join(scratchFolder(t, "packdeck-store-manifest-"), "AppxManifest.xml");

  await target.writeManifest(file, desktop("electron-builder").Arch.x64, config.appx.publisher, []);

  const elements: Array<{ name: string; attributes: Record<string, string>; text: string }> = [];
  const parser = new SaxesParser();
  parser.on("opentag", (tag: { name: string; attributes: Record<string, string> }) => elements.push({ name: tag.name, attributes: { ...tag.attributes }, text: "" }));
  parser.on("text", (text: string) => { const last = elements.at(-1); if (last) last.text += text.trim(); });
  parser.write(fs.readFileSync(file, "utf8")).close();
  const all = (name: string) => elements.filter((element) => element.name === name);
  const { Name, Publisher } = all("Identity")[0]!.attributes;
  assert.deepEqual([Name, Publisher, all("PublisherDisplayName")[0]!.text], [identity.identityName, identity.publisher, identity.publisherDisplayName]);
  assert.equal(all("TargetDeviceFamily")[0]!.attributes.MinVersion, "10.0.22000.0");
  assert.deepEqual(elements.filter((element) => element.name.endsWith("Capability")).map((element) => element.attributes.Name), ["runFullTrust"]);
  // Windows' file virtualization stays on.
  assert.deepEqual(elements.filter((element) => element.name.includes("Virtualization")), []);
});
