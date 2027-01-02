// Intent: PACK-391 part 9 (bundled-desktop-cli) — headless --cli invocation parsing, APPIMAGE target resolution,
// reversible per-user PATH shim ownership invariants, cross-platform Windows/macOS quoting, hook JS runtime under
// Electron, scratch Windows PATH file adapter, and intact electronFuses.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { parseCliInvocation, resolveDesktopTarget } from "../desktop/src/cli-mode.ts";
import {
  addDirToPathValue,
  buildShimContent,
  cliShimStatus,
  defaultShimLocation,
  defaultWinPathAdapter,
  installCliShim,
  isDirInPath,
  POSIX_SHIM_MARKER,
  posixPathHint,
  readWithNode,
  removeCliShim,
  removeDirFromPathValue,
  sha256Hex,
  WIN_SHIM_MARKER,
  type CliShimRecord,
  type WinUserPathAdapter,
} from "../desktop/src/cli-shim.ts";
import { candidateNode, nodeArgs } from "../src/windows-job.ts";
import { resolveStandaloneScriptArgv, standaloneJsRuntime } from "../src/hook-runner.ts";
import { canLinkFiles } from "./link-swap.ts";
import { scratchFolder } from "./scratch-folder.ts";

function fakeWinPath(initial: string, options: { failWrite?: boolean } = {}): WinUserPathAdapter & { value: string; writes: number } {
  const state = {
    value: initial,
    writes: 0,
    async read() {
      return state.value;
    },
    async write(next: string) {
      if (options.failWrite) throw new Error("registry access denied");
      state.writes += 1;
      state.value = next;
    },
  };
  return state;
}

test("standaloneJsRuntime uses node under Electron and execPath under Node", () => {
  const electronVersions = { ...process.versions, electron: "45.6.1" };
  const nodeVersions = { ...process.versions };
  delete nodeVersions.electron;
  assert.equal(standaloneJsRuntime(electronVersions, "/opt/Packdeck/packdeck"), "node");
  assert.equal(standaloneJsRuntime(nodeVersions, "/usr/bin/node"), "/usr/bin/node");
});

test("resolveStandaloneScriptArgv routes .js, .mjs, and .cjs scripts to node under Electron on both POSIX and Windows", (t) => {
  const origVersions = process.versions;
  const nonExecScript = path.join(scratchFolder(t, "packdeck-hook-argv-"), "check.js");
  fs.writeFileSync(nonExecScript, "console.log('{}');\n", { mode: 0o644 });
  try {
    Object.defineProperty(process, "versions", { value: { ...origVersions, electron: "45.6.1" }, configurable: true });
    for (const ext of [".js", ".mjs", ".cjs"]) {
      const posixPath = nonExecScript.replace(/\.js$/, ext);
      if (posixPath !== nonExecScript) fs.writeFileSync(posixPath, "console.log('{}');\n", { mode: 0o644 });
      assert.deepEqual(resolveStandaloneScriptArgv(posixPath, "linux"), ["node", posixPath]);
      assert.deepEqual(resolveStandaloneScriptArgv(`C:\\Users\\demo\\.copilot\\hooks\\check${ext}`, "win32"), [
        "node",
        `C:\\Users\\demo\\.copilot\\hooks\\check${ext}`,
      ]);
    }
    const nodeVersions = { ...origVersions };
    delete nodeVersions.electron;
    Object.defineProperty(process, "versions", { value: nodeVersions, configurable: true });
    assert.deepEqual(resolveStandaloneScriptArgv(nonExecScript, "linux"), [process.execPath, nonExecScript]);
    assert.deepEqual(resolveStandaloneScriptArgv("C:\\Users\\demo\\.copilot\\hooks\\check.js", "win32"), [
      process.execPath,
      "C:\\Users\\demo\\.copilot\\hooks\\check.js",
    ]);
  } finally {
    Object.defineProperty(process, "versions", { value: origVersions, configurable: true });
  }
});

test("desktop/package.json keeps all six security fuses intact with runAsNode disabled", () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../desktop/package.json"), "utf8")) as {
    build: { electronFuses: Record<string, boolean> };
  };
  assert.equal(pkg.build.electronFuses.runAsNode, false);
  assert.equal(pkg.build.electronFuses.enableNodeOptionsEnvironmentVariable, false);
  assert.equal(pkg.build.electronFuses.enableNodeCliInspectArguments, false);
  assert.equal(pkg.build.electronFuses.enableEmbeddedAsarIntegrityValidation, true);
  assert.equal(pkg.build.electronFuses.onlyLoadAppFromAsar, true);
  assert.equal(pkg.build.electronFuses.enableCookieEncryption, true);
  assert.equal(pkg.build.electronFuses.resetAdHocDarwinSignature, true);
});

test("bounded check: parseCliInvocation enters headless CLI mode only for a leading --cli", () => {
  const cases: Array<{ userArgs: string[]; expected: { mode: "gui" } | { mode: "cli"; args: string[] } }> = [
    { userArgs: [], expected: { mode: "gui" } },
    { userArgs: ["--cli"], expected: { mode: "cli", args: [] } },
    { userArgs: ["--cli", "--"], expected: { mode: "cli", args: [] } },
    { userArgs: ["--cli", "list", "--json"], expected: { mode: "cli", args: ["list", "--json"] } },
    { userArgs: ["--cli", "--", "--flag", "value"], expected: { mode: "cli", args: ["--flag", "value"] } },
    { userArgs: ["--cli", "stage", "build", "--text", "--cli"], expected: { mode: "cli", args: ["stage", "build", "--text", "--cli"] } },
    { userArgs: ["--cli", "stage", "build", "--text", "--disable-gpu"], expected: { mode: "cli", args: ["stage", "build", "--text", "--disable-gpu"] } },
    { userArgs: ["open-file", "--cli"], expected: { mode: "gui" } },
    { userArgs: ["--remote-debugging-port=0", "--cli", "list"], expected: { mode: "gui" } },
  ];
  for (const isPackaged of [false, true]) {
    const prefix = isPackaged ? ["/app/Packdeck"] : ["/app/electron", "/app/desktop"];
    for (const item of cases) {
      assert.deepEqual(parseCliInvocation([...prefix, ...item.userArgs], isPackaged), item.expected);
    }
  }
  assert.deepEqual(
    parseCliInvocation(["/app/Packdeck", "--no-sandbox", "--ozone-platform=headless", "--disable-gpu", "--log-level=3", "--cli", "list"], true),
    { mode: "cli", args: ["list"] },
  );
  assert.deepEqual(
    parseCliInvocation(["/app/Packdeck", "--ozone-platform=headless", "--disable-gpu", "--cli", "confirm", "draft-1"], true),
    { mode: "cli", args: ["confirm", "draft-1"] },
  );
  assert.deepEqual(
    parseCliInvocation(["/app/Packdeck", "--no-sandbox", "--cli", "stage", "build", "--text", "--no-sandbox"], true),
    { mode: "cli", args: ["stage", "build", "--text", "--no-sandbox"] },
  );
  assert.deepEqual(
    parseCliInvocation(["/app/electron", "--ozone-platform=headless", "--disable-gpu", "/app/desktop", "--cli", "confirm", "draft-1"], false),
    { mode: "cli", args: ["confirm", "draft-1"] },
  );
  assert.deepEqual(
    parseCliInvocation(["/app/electron", "/app/desktop", "--ozone-platform=headless", "--disable-gpu", "--cli", "confirm", "draft-1"], false),
    { mode: "cli", args: ["confirm", "draft-1"] },
  );
  assert.deepEqual(
    parseCliInvocation(["/app/Packdeck", "--ozone-platform=headless", "--disable-gpu", "--remote-debugging-port=0", "--cli", "list"], true),
    { mode: "gui" },
  );
  assert.deepEqual(
    parseCliInvocation(["/app/Packdeck", "--no-sandbox", "--remote-debugging-port=0", "--cli", "list"], true),
    { mode: "gui" },
  );
});

test("resolveDesktopTarget prefers an existing APPIMAGE on packaged Linux and keeps appPath in dev mode", () => {
  const appImage = "/home/user/Applications/Packdeck-0.2.0.AppImage";
  assert.deepEqual(
    resolveDesktopTarget({
      isPackaged: true,
      execPath: "/tmp/.mount_PackdeXYZ/packdeck",
      appPath: "/tmp/.mount_PackdeXYZ/resources/app.asar",
      env: { APPIMAGE: appImage },
      platform: "linux",
      exists: (p) => p === appImage,
    }),
    { executable: appImage, args: [] },
  );
  assert.deepEqual(
    resolveDesktopTarget({
      isPackaged: true,
      execPath: "/tmp/.mount_PackdeXYZ/packdeck",
      appPath: "/tmp/.mount_PackdeXYZ/resources/app.asar",
      env: { APPIMAGE: "/missing/Packdeck.AppImage" },
      platform: "linux",
      exists: () => false,
    }),
    { executable: "/tmp/.mount_PackdeXYZ/packdeck", args: [] },
  );
  assert.deepEqual(
    resolveDesktopTarget({
      isPackaged: true,
      execPath: "/tmp/.mount_PackdeXYZ/packdeck",
      appPath: "/tmp/.mount_PackdeXYZ/resources/app.asar",
      env: { APPIMAGE: "/bad\npath.AppImage" },
      platform: "linux",
      exists: () => true,
    }),
    { executable: "/tmp/.mount_PackdeXYZ/packdeck", args: [] },
  );
  assert.deepEqual(
    resolveDesktopTarget({
      isPackaged: false,
      execPath: "/usr/bin/electron",
      appPath: "/repo/desktop",
      env: { APPIMAGE: appImage },
      platform: "linux",
      exists: () => true,
    }),
    { executable: "/usr/bin/electron", args: ["/repo/desktop"] },
  );
});

test("buildShimContent quotes safely across Linux, macOS, and Windows, disables delayed expansion, and clears ELECTRON_RUN_AS_NODE", () => {
  const posix = buildShimContent({ executable: "/Applications/Jane's App/Packdeck", args: [] }, "darwin");
  assert.ok(posix.startsWith("#!/bin/sh\n"));
  assert.ok(posix.includes(POSIX_SHIM_MARKER));
  assert.ok(posix.includes("unset ELECTRON_RUN_AS_NODE\n"));
  assert.ok(posix.includes("exec '/Applications/Jane'\\''s App/Packdeck' --cli \"$@\"\n"));
  assert.ok(!posix.includes("--ozone-platform=headless"));

  const linux = buildShimContent({ executable: "/opt/Packdeck/packdeck", args: [] }, "linux");
  assert.ok(linux.includes("exec '/opt/Packdeck/packdeck' '--ozone-platform=headless' '--disable-gpu' '--log-level=3' --cli \"$@\"\n"));

  const win = buildShimContent(
    { executable: "C:\\Users\\Jane %DOE%!\\AppData\\Local\\Programs\\Packdeck\\Packdeck.exe", args: [] },
    "win32",
  );
  assert.ok(win.startsWith("@echo off\r\n"));
  assert.ok(win.includes(WIN_SHIM_MARKER));
  assert.ok(win.includes("setlocal DisableDelayedExpansion\r\n"));
  assert.ok(win.includes('set "ELECTRON_RUN_AS_NODE="\r\n'));
  assert.ok(win.includes('"C:\\Users\\Jane %%DOE%%!\\AppData\\Local\\Programs\\Packdeck\\Packdeck.exe" --cli %*\r\n'));
  assert.ok(win.includes("exit /b %ERRORLEVEL%\r\n"));

  assert.throws(() => buildShimContent({ executable: "/bad\npath", args: [] }, "linux"), /invalid executable path/);
  assert.throws(() => buildShimContent({ executable: "/bad\0path", args: [] }, "darwin"), /invalid executable path/);
  assert.throws(() => buildShimContent({ executable: 'C:\\bad"quote\\Packdeck.exe', args: [] }, "win32"), /cannot contain quotes/);
});

test("Windows user PATH helpers preserve empty segments and trailing separators exactly", () => {
  const dir = "C:\\Users\\Jane\\AppData\\Local\\Packdeck\\bin";
  assert.equal(isDirInPath(dir, `"${dir}\\";C:\\Windows\\System32`, "win32"), true);
  assert.equal(isDirInPath(dir, "C:\\Windows\\System32;C:\\Tools", "win32"), false);

  for (const initial of ["", "C:\\Windows\\System32;C:\\Program Files\\Git\\cmd", "C:\\a;", "C:\\a;;C:\\b;", "C:\\a;;C:\\b"]) {
    const added = addDirToPathValue(initial, dir, "win32");
    assert.equal(added.added, true, initial);
    assert.equal(isDirInPath(dir, added.next, "win32"), true, initial);
    assert.deepEqual(addDirToPathValue(added.next, dir.toLowerCase() + "\\", "win32"), { next: added.next, added: false }, initial);
    assert.deepEqual(removeDirFromPathValue(added.next, dir, "win32"), { next: initial, removed: true }, initial);
  }
  assert.deepEqual(removeDirFromPathValue("C:\\a;;C:\\b;", dir, "win32"), { next: "C:\\a;;C:\\b;", removed: false });

  assert.equal(isDirInPath("/home/jane/.local/bin", "/home/jane/.local/bin:/usr/bin", "linux"), true);
  assert.equal(isDirInPath("/home/jane/.local/bin", "/usr/bin", "linux"), false);
  assert.equal(posixPathHint("/home/jane/.local/bin", "/home/jane"), 'export PATH="$HOME/.local/bin:$PATH"');
  assert.equal(posixPathHint("/tmp/other's/bin", "/home/jane"), "export PATH='/tmp/other'\\''s/bin':\"$PATH\"");
});

// Formal verification (method bounded): exhaustive matrix over platform x target file state x record state x initial PATH state.
// Rule: installing or removing the packdeck shim never overwrites or deletes a file, symlink, or folder that does not match
// Packdeck's recorded SHA-256, and removing an intact Packdeck-owned shim restores the exact user PATH string that existed
// before install (preserving empty segments, trailing separators, and entries Packdeck did not add).
test("bounded check: shim install and remove preserve unowned files and restore Windows PATH exactly", async (t) => {
  const platforms: NodeJS.Platform[] = ["linux", "darwin", "win32"];
  const fileStates = ["missing", "owned-intact", "owned-modified", "foreign-file", "foreign-symlink", "foreign-dir"] as const;
  const recordStates = ["none", "matching", "different-hash", "different-path"] as const;
  const winPathStates = ["empty", "has-other", "empty-and-trailing", "already-has-dir"] as const;

  const probeRoot = scratchFolder(t, "packdeck-shim-link-probe-");
  const fileLinks = canLinkFiles(t, probeRoot);
  if (!fileLinks) {
    // Standard Windows accounts cannot create file symlinks; an NTFS junction still hits lstatSync().isSymbolicLink().
    t.diagnostic("using an NTFS junction to verify foreign-symlink shim refusal on this account");
  }

  let checked = 0;
  for (const platform of platforms) {
    const pathModes = platform === "win32" ? winPathStates : (["unused"] as const);
    for (const fileState of fileStates) {
      for (const recordState of recordStates) {
        for (const pathMode of pathModes) {
          // owned-intact and owned-modified only exist relative to a matching record on the same path.
          if ((fileState === "owned-intact" || fileState === "owned-modified") && recordState !== "matching") continue;

          checked += 1;
          const root = scratchFolder(t, "packdeck-shim-fv-");
          const home = path.join(root, "home");
          const localAppData = path.join(root, "localappdata");
          const recordPath = path.join(root, "user-data", "cli-shim.json");
          const outside = path.join(root, "outside-target");
          const outsideDir = path.join(root, "outside-dir");
          const outsideDirFile = path.join(outsideDir, "do-not-touch.txt");
          fs.mkdirSync(home, { recursive: true });
          fs.writeFileSync(outside, "do-not-touch");

          const env: NodeJS.ProcessEnv = platform === "win32" ? { LOCALAPPDATA: localAppData } : { HOME: home };
          const target = platform === "win32"
            ? { executable: "C:\\Apps\\Packdeck\\Packdeck.exe", args: [] }
            : { executable: "/opt/Packdeck/packdeck", args: [] };
          const { shimDir, shimPath } = defaultShimLocation(platform, env, home);
          const expectedContent = buildShimContent(target, platform);
          const expectedSha = sha256Hex(expectedContent);

          const initialWinPath = pathMode === "empty"
            ? ""
            : pathMode === "has-other"
              ? "C:\\Windows\\System32;C:\\Tools"
              : pathMode === "empty-and-trailing"
                ? "C:\\a;;C:\\b;"
                : `C:\\Windows\\System32;${shimDir}`;
          const winAdapter = platform === "win32" ? fakeWinPath(initialWinPath) : undefined;
          const addedToPath = platform === "win32" && pathMode !== "already-has-dir";

          if (recordState !== "none") {
            const record: CliShimRecord = {
              version: 1,
              platform,
              shimPath: recordState === "different-path" ? path.join(root, "other", "packdeck") : shimPath,
              shimDir: path.dirname(recordState === "different-path" ? path.join(root, "other", "packdeck") : shimPath),
              shimSha256: recordState === "different-hash" ? "0".repeat(64) : expectedSha,
              targetExecutable: target.executable,
              targetArgs: target.args,
              addedToUserPath: addedToPath,
              ...(addedToPath ? { addedPathEntry: shimDir } : {}),
              installedAt: "2026-12-20T00:00:00.000Z",
            };
            fs.mkdirSync(path.dirname(recordPath), { recursive: true });
            fs.writeFileSync(recordPath, JSON.stringify(record));
          }

          let originalBytes: Buffer | null = null;
          fs.mkdirSync(shimDir, { recursive: true });
          if (fileState === "owned-intact") {
            originalBytes = Buffer.from(expectedContent, "utf8");
            fs.writeFileSync(shimPath, originalBytes);
          } else if (fileState === "owned-modified") {
            originalBytes = Buffer.from(expectedContent + "# user edit\n", "utf8");
            fs.writeFileSync(shimPath, originalBytes);
          } else if (fileState === "foreign-file") {
            originalBytes = Buffer.from("#!/bin/sh\necho foreign\n", "utf8");
            fs.writeFileSync(shimPath, originalBytes);
          } else if (fileState === "foreign-symlink") {
            if (fileLinks) {
              fs.symlinkSync(outside, shimPath);
            } else {
              fs.mkdirSync(outsideDir, { recursive: true });
              fs.writeFileSync(outsideDirFile, "do-not-touch");
              fs.symlinkSync(outsideDir, shimPath, "junction");
            }
          } else if (fileState === "foreign-dir") {
            fs.mkdirSync(shimPath);
            fs.writeFileSync(path.join(shimPath, "keep.txt"), "keep");
          }

          const options = {
            platform,
            home,
            env,
            pathEnv: platform === "win32" ? initialWinPath : "",
            recordPath,
            target,
            winPathAdapter: winAdapter,
            now: () => "2026-12-20T01:00:00.000Z",
          };
          const canMutate = fileState === "missing" || fileState === "owned-intact";

          const installCase = `${platform}/${fileState}/${recordState}/${pathMode}/install`;
          const matchesRefusal = (error: unknown): boolean => (
            error instanceof Error
            && error.message.includes(shimPath)
            && (fileState !== "foreign-symlink" || error.message.includes("symbolic link"))
          );
          if (!canMutate) {
            await assert.rejects(() => installCliShim(options), matchesRefusal, installCase);
            if (fileState === "owned-modified" || fileState === "foreign-file") {
              assert.deepEqual(fs.readFileSync(shimPath), originalBytes, installCase);
            } else if (fileState === "foreign-symlink") {
              assert.equal(fs.lstatSync(shimPath).isSymbolicLink(), true, installCase);
              assert.equal(fs.readFileSync(fileLinks ? outside : outsideDirFile, "utf8"), "do-not-touch", installCase);
            } else if (fileState === "foreign-dir") {
              assert.equal(fs.readFileSync(path.join(shimPath, "keep.txt"), "utf8"), "keep", installCase);
            }
            if (winAdapter) assert.equal(winAdapter.value, initialWinPath, installCase);
          } else {
            const installed = await installCliShim(options);
            assert.equal(installed.state, "installed", installCase);
            assert.equal(fs.readFileSync(shimPath, "utf8"), expectedContent, installCase);
            // Node on Windows reports no POSIX execute bits, so the check runs only on POSIX hosts.
            if (platform !== "win32" && process.platform !== "win32") {
              assert.equal(fs.statSync(shimPath).mode & 0o111, 0o111, installCase);
            }
            const removed = await removeCliShim(options);
            assert.equal(removed.state, "not-installed", installCase);
            assert.equal(fs.existsSync(shimPath), false, installCase);
            assert.equal(fs.existsSync(recordPath), false, installCase);
            if (winAdapter) {
              assert.equal(winAdapter.value, initialWinPath, installCase);
            }
          }

          if (!canMutate) {
            const removeCase = `${platform}/${fileState}/${recordState}/${pathMode}/remove`;
            await assert.rejects(() => removeCliShim(options), matchesRefusal, removeCase);
            if (fileState === "owned-modified" || fileState === "foreign-file") {
              assert.deepEqual(fs.readFileSync(shimPath), originalBytes, removeCase);
            } else if (fileState === "foreign-symlink") {
              assert.equal(fs.lstatSync(shimPath).isSymbolicLink(), true, removeCase);
              assert.equal(fs.readFileSync(fileLinks ? outside : outsideDirFile, "utf8"), "do-not-touch", removeCase);
            } else if (fileState === "foreign-dir") {
              assert.equal(fs.readFileSync(path.join(shimPath, "keep.txt"), "utf8"), "keep", removeCase);
            }
            if (winAdapter) assert.equal(winAdapter.value, initialWinPath, removeCase);
          }
        }
      }
    }
  }
  // 6 file states x 4 record states minus the 6 owned states without a matching record = 18 per platform, times (1 + 1 + 4) PATH states = 108.
  assert.equal(checked, 108);
});

// Intent: after the app is force-ended while it installs the packdeck command, the next start lets the person install or
// remove that command from the app, without deleting a file by hand; VISION.md: a file someone edited by hand is left as it is.
// Formal verification (method bounded): every state of the command file, its record and the user PATH that can be reached by
// installing, updating or removing the command with two versions of the app, any number of times, each ended before any of
// its steps or not at all, with a PATH change that works or fails; over platform x initial PATH.
// Rule: in each such state the app offers to install the command or shows it installed, and offers to remove it while its
// file or PATH entry is there; both then work, Remove gives back the exact user PATH, and a file the person put there
// meanwhile is refused and kept.
test("bounded check: an install ended at any step leaves a command the next start can install and remove", async (t) => {
  const root = scratchFolder(t, "packdeck-shim-ended-");
  // Stands for the forced end: from the step it falls on, nothing more is written, an undo included.
  let left = Infinity, ended = false;
  const step = () => {
    ended ||= left === 0;
    if (ended) throw new Error("the app was ended");
    left -= 1;
  };
  // Not t.mock: it keeps a stack trace of every call.
  for (const name of ["mkdirSync", "writeFileSync", "chmodSync", "renameSync", "rmSync", "unlinkSync"] as const) {
    const real = fs[name] as (...args: unknown[]) => unknown;
    t.after(() => { Object.assign(fs, { [name]: real }); });
    // Without the flush: it guards against a power cut, which this test does not try, and slows thousands of runs.
    Object.assign(fs, { [name]: (...args: unknown[]) => { step(); return real(...args.map((arg) => (arg && typeof arg === "object" && "flush" in arg ? { ...arg, flush: false } : arg))); } });
  }
  type State = { shim: string | null; record: string | null; path: string };
  let states = 0, runs = 0;
  for (const [platform, initial] of [
    ["linux", ""], ["darwin", ""], ["win32", ""], ["win32", "C:\\Windows\\System32;C:\\Tools"], ["win32", "C:\\a;;C:\\b;"], ["win32", "has-dir"], ["win32", "entry gone"],
  ] as const) {
    const at = path.join(root, `${platform}-${states}`);
    const env: NodeJS.ProcessEnv = platform === "win32" ? { LOCALAPPDATA: path.join(at, "local") } : { HOME: at };
    const { shimDir, shimPath } = defaultShimLocation(platform, env, at), recordPath = path.join(at, "user-data", "cli-shim.json");
    // What Remove must give back: the PATH without the entry Packdeck added.
    const clean = initial === "has-dir" ? `C:\\Windows;${shimDir}` : initial === "entry gone" ? "C:\\Windows" : initial;
    let userPath = clean, fails = false;
    const app = (version: number) => ({
      platform, home: at, env, pathEnv: "", recordPath, now: () => "2026-12-20T01:00:00.000Z",
      target: { executable: platform === "win32" ? `C:\\Packdeck-${version}\\Packdeck.exe` : `/opt/Packdeck-${version}/packdeck`, args: [] },
      winPathAdapter: { read: async () => userPath, write: async (value: string) => { step(); if (fails) throw new Error("registry access denied"); userPath = value; } },
    });
    const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
    const look = (): State => ({ shim: read(shimPath), record: read(recordPath), path: userPath });
    const put = (state: State) => {
      for (const [file, text] of [[shimPath, state.shim], [recordPath, state.record]] as const) {
        if (text === null) fs.rmSync(file, { force: true });
        else fs.writeFileSync(file, text);
      }
      userPath = state.path;
    };
    for (const folder of [shimDir, path.dirname(recordPath)]) fs.mkdirSync(folder, { recursive: true });
    if (initial === "entry gone") {
      await installCliShim(app(1));
      userPath = clean;
    }
    const reached = [look()], known = new Set([JSON.stringify(reached[0])]);
    for (const state of reached) {
      states += 1;
      const name = `${platform}, ${initial}: ${JSON.stringify(state)}`;
      const found = (put(state), await cliShimStatus(app(2)));
      assert.ok(found.canInstall || found.state === "installed", name);
      assert.ok(found.canRemove || (state.shim === null && state.path === clean), name);

      assert.equal((await installCliShim(app(2))).state, "installed", name);
      assert.match(read(shimPath)!, /Packdeck-2/, name);
      assert.equal(isDirInPath(shimDir, userPath, "win32"), platform === "win32", name);
      for (const from of [look(), state]) {
        put(from);
        assert.equal((await removeCliShim(app(2))).state, "not-installed", name);
        assert.deepEqual(look(), { shim: null, record: null, path: clean }, name);
      }

      const own = { ...state, shim: `${state.shim ?? ""}# mine\n` };
      put(own);
      const refused = await cliShimStatus(app(2));
      assert.deepEqual([refused.canInstall, refused.canRemove], [false, false], name);
      await assert.rejects(installCliShim(app(2)), /Packdeck did not replace/, name);
      await assert.rejects(removeCliShim(app(2)), /Packdeck did not remove/, name);
      assert.deepEqual(look(), own, name);

      for (const action of [() => installCliShim(app(1)), () => installCliShim(app(2)), () => removeCliShim(app(2))]) for (fails of platform === "win32" ? [false, true] : [false]) {
        for (let steps = 0, whole = false; !whole; steps += 1) {
          runs += 1;
          put(state);
          left = steps;
          await action().catch((error: Error) => { if (!ended && !fails) throw error; });
          whole = !ended;
          left = Infinity;
          ended = false;
          const next = look(), key = JSON.stringify(next);
          if (!known.has(key)) known.add(key), reached.push(next);
        }
      }
      fails = false;
    }
  }
  t.diagnostic(`${states} states, ${runs} runs`);
});

test("Windows install rolls back the written shim if updating user PATH fails", async (t) => {
  const root = scratchFolder(t, "packdeck-shim-rollback-");
  const localAppData = path.join(root, "localappdata");
  const recordPath = path.join(root, "user-data", "cli-shim.json");
  const env = { LOCALAPPDATA: localAppData };
  const target = { executable: "C:\\Apps\\Packdeck\\Packdeck.exe", args: [] };
  const { shimPath } = defaultShimLocation("win32", env, root);

  await assert.rejects(
    () => installCliShim({
      platform: "win32",
      home: root,
      env,
      recordPath,
      target,
      winPathAdapter: fakeWinPath("C:\\Windows\\System32", { failWrite: true }),
    }),
    /Could not add/,
  );
  assert.equal(fs.existsSync(shimPath), false);
  assert.equal(fs.existsSync(recordPath), false);
});

test("Windows remove leaves a pre-existing PATH entry untouched even if addedPathEntry is populated", async (t) => {
  const root = scratchFolder(t, "packdeck-shim-preexisting-path-");
  const localAppData = path.join(root, "localappdata");
  const recordPath = path.join(root, "user-data", "cli-shim.json");
  const env = { LOCALAPPDATA: localAppData };
  const target = { executable: "C:\\Apps\\Packdeck\\Packdeck.exe", args: [] };
  const { shimDir, shimPath } = defaultShimLocation("win32", env, root);
  const content = buildShimContent(target, "win32");
  fs.mkdirSync(shimDir, { recursive: true });
  fs.writeFileSync(shimPath, content);
  fs.mkdirSync(path.dirname(recordPath), { recursive: true });
  fs.writeFileSync(recordPath, JSON.stringify({
    version: 1,
    platform: "win32",
    shimPath,
    shimDir,
    shimSha256: sha256Hex(content),
    targetExecutable: target.executable,
    targetArgs: target.args,
    addedToUserPath: false,
    addedPathEntry: shimDir,
    installedAt: "2026-12-20T00:00:00.000Z",
  }));
  const initialPath = `C:\\Windows\\System32;${shimDir}`;
  const winAdapter = fakeWinPath(initialPath);
  const removed = await removeCliShim({ platform: "win32", home: root, env, recordPath, target, winPathAdapter: winAdapter });
  assert.equal(removed.state, "not-installed");
  assert.equal(winAdapter.value, initialPath);
  assert.equal(winAdapter.writes, 0);
});

test("Windows status detects a removed PATH entry and install re-adds it", async (t) => {
  const root = scratchFolder(t, "packdeck-shim-win-readd-");
  const localAppData = path.join(root, "localappdata");
  const recordPath = path.join(root, "user-data", "cli-shim.json");
  const env = { LOCALAPPDATA: localAppData };
  const target = { executable: "C:\\Apps\\Packdeck\\Packdeck.exe", args: [] };
  const { shimDir } = defaultShimLocation("win32", env, root);
  const winAdapter = fakeWinPath("C:\\Windows\\System32");

  const installed = await installCliShim({ platform: "win32", home: root, env, recordPath, target, winPathAdapter: winAdapter });
  assert.equal(installed.state, "installed");
  assert.equal(installed.inPath, true);
  assert.equal(winAdapter.value, `C:\\Windows\\System32;${shimDir}`);

  // Simulate another tool or the person removing Packdeck's entry from HKCU\Environment\Path.
  winAdapter.value = "C:\\Windows\\System32";
  const drifted = await cliShimStatus({ platform: "win32", home: root, env, recordPath, target, winPathAdapter: winAdapter });
  assert.equal(drifted.state, "installed-stale");
  assert.equal(drifted.inPath, false);
  assert.equal(drifted.canInstall, true);
  assert.match(drifted.message ?? "", /not on your Windows user PATH/);

  const repaired = await installCliShim({ platform: "win32", home: root, env, recordPath, target, winPathAdapter: winAdapter });
  assert.equal(repaired.state, "installed");
  assert.equal(repaired.inPath, true);
  assert.equal(winAdapter.value, `C:\\Windows\\System32;${shimDir}`);
});

test("defaultWinPathAdapter uses PACKDECK_WIN_PATH_FILE when set", async (t) => {
  const root = scratchFolder(t, "packdeck-win-path-file-");
  const store = path.join(root, "user-path.txt");
  const adapter = defaultWinPathAdapter({ PACKDECK_WIN_PATH_FILE: store });
  assert.equal(await adapter.read(), "");
  await adapter.write("C:\\a;;C:\\b;");
  assert.equal(await adapter.read(), "C:\\a;;C:\\b;");
});

// Intent: the packdeck command can be installed and removed on a PC that limits PowerShell, and the user's variables never
// reach the disk, where a copy would stay if the app were ended.
test("the Windows PATH is read by PowerShell, or by the app's own Node.js where PowerShell is limited, and written with its kind kept", async () => {
  const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", node = "C:\\App\\node.exe";
  const before = '%USERPROFILE%\\bin;C:\\Städte\\名前;C:\\one "two"';
  for (const limited of [false, true]) for (const kind of ["String", "ExpandString"]) {
    const ran: string[] = [];
    const written: Array<[string, string | undefined]> = [];
    const adapter = defaultWinPathAdapter({ SystemRoot: "C:\\Windows", PSModulePath: "C:\\7", NODE_OPTIONS: "--x", API_KEY: "secret" }, async (file, args, { env }) => {
      ran.push(file);
      const type = /Set-ItemProperty .* -Type (\w+) /.exec(args.at(-1)!)?.[1];
      assert.deepEqual(env, { SystemRoot: "C:\\Windows", ...(type ? { PACKDECK_NEXT_USER_PATH: `${before};C:\\new` } : {}) });
      if (type) written.push([type, env?.PACKDECK_NEXT_USER_PATH]);
      else if (limited && file === powershell) throw new Error("Method invocation is supported only on core types in this language mode.");
      return { stdout: type ? "" : `${kind} ${Buffer.from(before, "utf16le").toString("base64")}` };
    }, node);
    assert.equal(await adapter.read(), before);
    assert.deepEqual(ran, limited ? [powershell, node] : [powershell]);
    await adapter.write(`${before};C:\\new`);
    assert.deepEqual(written, [[kind, `${before};C:\\new`]]);
  }
  for (const without of [node, null]) {
    const refused = defaultWinPathAdapter({}, async () => { throw new Error("refused"); }, without);
    await assert.rejects(refused.write("C:\\new"), /could not read your user PATH/);
  }
});

// Intent: installing or removing the packdeck command rewrites the user's Windows PATH, so what is read first must be
// exactly what the registry holds, or be refused. The values sit in a key of this test's own.
const ownNode = candidateNode(process.versions, process.execPath, undefined);
test("the app's Node.js reads a Path from the Windows registry exactly as it is there", { skip: (process.platform !== "win32" && "only Windows has a registry") || (!ownNode && "this Node.js has no node:ffi") }, (t) => {
  const key = `Software\\packdeck-test-${randomUUID()}`;
  const reg = (...args: string[]) => assert.equal(spawnSync("reg.exe", args, { windowsHide: true }).status, 0, args.join(" "));
  const read = () => spawnSync(ownNode!, nodeArgs(readWithNode(key)), { encoding: "utf8", windowsHide: true });
  t.after(() => reg("delete", `HKCU\\${key}`, "/f"));
  assert.equal(read().stdout, "none");
  for (const [type, kind] of [["REG_SZ", "String"], ["REG_EXPAND_SZ", "ExpandString"]]) {
    for (const value of ["C:\\bin", "%USERPROFILE%\\bin;C:\\Städte\\名前 😀;;", 'C:\\one "two";\\\\server\\x\\', "x".repeat(30_000)]) {
      reg("add", `HKCU\\${key}`, "/v", "PATH", "/t", type, "/d", value, "/f");
      const { stdout } = read();
      assert.deepEqual([stdout.split(" ")[0], Buffer.from(stdout.split(" ")[1], "base64").toString("utf16le")], [kind, value]);
    }
  }
  reg("add", `HKCU\\${key}`, "/v", "Path", "/t", "REG_DWORD", "/d", "1", "/f");
  assert.notEqual(read().status, 0);
});

// Intent: the Windows app carries Node.js's own signed node.exe, unchanged, or is not built.
test("a Node.js archive that is not the pinned one never reaches the Windows app", (t) => {
  const root = scratchFolder(t, "packdeck-node-archive-");
  const archive = path.join(root, "node.zip");
  fs.writeFileSync(archive, "another archive");
  const out = path.join(root, "dist-node");
  const run = spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "desktop", "scripts", "build-node.mjs")], { env: { ...process.env, PACKDECK_NODE_ARCHIVE: archive, PACKDECK_NODE_OUT: out }, encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /does not match its pinned SHA-256/);
  assert.deepEqual(fs.readdirSync(root), ["node.zip"]);
});

test("cliShimStatus flags installed-stale when the executable path changes and updates cleanly", async (t) => {
  // Windows executable-move check runs on every OS because Windows PATH uses ';' rather than ':'.
  {
    const root = scratchFolder(t, "packdeck-shim-stale-win-");
    const localAppData = path.join(root, "localappdata");
    const recordPath = path.join(root, "user-data", "cli-shim.json");
    const env = { LOCALAPPDATA: localAppData };
    const first = { executable: "C:\\Apps\\Packdeck-1\\Packdeck.exe", args: [] };
    const second = { executable: "C:\\Apps\\Packdeck-2\\Packdeck.exe", args: [] };
    const winAdapter = fakeWinPath("C:\\Windows\\System32");

    const installed = await installCliShim({ platform: "win32", home: root, env, recordPath, target: first, winPathAdapter: winAdapter });
    assert.equal(installed.state, "installed");
    assert.equal(installed.inPath, true);
    assert.equal(installed.pathHint, undefined);

    const stale = await cliShimStatus({ platform: "win32", home: root, env, recordPath, target: second, winPathAdapter: winAdapter });
    assert.equal(stale.state, "installed-stale");
    assert.equal(stale.inPath, true);
    assert.equal(stale.pathHint, undefined);
    assert.equal(stale.canInstall, true);
    assert.equal(stale.canRemove, true);
    assert.match(stale.message ?? "", /executable moved or changed/);

    const updated = await installCliShim({ platform: "win32", home: root, env, recordPath, target: second, winPathAdapter: winAdapter });
    assert.equal(updated.state, "installed");
    assert.ok(fs.readFileSync(updated.shimPath, "utf8").includes("C:\\Apps\\Packdeck-2\\Packdeck.exe"));
  }

  // POSIX PATH entries are ':'-delimited, so a Windows scratch home containing a drive colon cannot sit in a Linux PATH.
  if (process.platform === "win32") {
    t.diagnostic("POSIX colon-delimited PATH stale check runs only on POSIX hosts where scratch home has no drive colon");
    return;
  }

  const root = scratchFolder(t, "packdeck-shim-stale-");
  const home = path.join(root, "home");
  const recordPath = path.join(root, "user-data", "cli-shim.json");
  const env = { HOME: home };
  const first = { executable: "/opt/Packdeck-1/packdeck", args: [] };
  const second = { executable: "/opt/Packdeck-2/packdeck", args: [] };

  const installed = await installCliShim({ platform: "linux", home, env, pathEnv: "/usr/bin", recordPath, target: first });
  assert.equal(installed.state, "installed");
  assert.equal(installed.inPath, false);
  assert.equal(installed.pathHint, 'export PATH="$HOME/.local/bin:$PATH"');

  const stale = await cliShimStatus({ platform: "linux", home, env, pathEnv: `${path.join(home, ".local", "bin")}:/usr/bin`, recordPath, target: second });
  assert.equal(stale.state, "installed-stale");
  assert.equal(stale.inPath, true);
  assert.equal(stale.pathHint, undefined);
  assert.equal(stale.canInstall, true);
  assert.equal(stale.canRemove, true);
  assert.match(stale.message ?? "", /executable moved or changed/);

  const updated = await installCliShim({ platform: "linux", home, env, pathEnv: "/usr/bin", recordPath, target: second });
  assert.equal(updated.state, "installed");
  assert.ok(fs.readFileSync(updated.shimPath, "utf8").includes("/opt/Packdeck-2/packdeck"));
});
