// Intent: PACK-391 part 9 (bundled-desktop-cli) — headless --cli invocation parsing, APPIMAGE target resolution,
// reversible per-user PATH shim ownership invariants, cross-platform Windows/macOS quoting, hook JS runtime under
// Electron, scratch Windows PATH file adapter, and intact electronFuses.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
  removeCliShim,
  removeDirFromPathValue,
  sha256Hex,
  WIN_SHIM_MARKER,
  winPathFromExport,
  type CliShimRecord,
  type WinUserPathAdapter,
} from "../desktop/src/cli-shim.ts";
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
    parseCliInvocation(["/app/Packdeck", "--no-sandbox", "--ozone-platform=headless", "--disable-gpu", "--cli", "list"], true),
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
  assert.ok(linux.includes("exec '/opt/Packdeck/packdeck' '--ozone-platform=headless' '--disable-gpu' --cli \"$@\"\n"));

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
  assert.match(drifted.message ?? "", /no longer on your Windows user PATH/);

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

// Intent: a code review of the reg.exe reader: where an administrator blocks registry editing tools, reg.exe refuses to
// run, and the packdeck command could no longer be installed or removed there.
test("the Windows PATH is read and written with its kind kept where registry editing tools are blocked", async () => {
  const before = '%USERPROFILE%\\bin;C:\\Städte\\名前;C:\\one "two"';
  for (const kind of ["String", "ExpandString"]) {
    const written: Array<[string, string | undefined]> = [];
    const adapter = defaultWinPathAdapter({ SystemRoot: "C:\\Windows", PSModulePath: "C:\\7" }, async (file, args, { env }) => {
      if (file.endsWith("reg.exe")) throw new Error("ERROR: Registry editing has been disabled by your administrator.");
      assert.deepEqual([file, env?.PSModulePath], ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", undefined]);
      const type = /Set-ItemProperty .* -Type (\w+) /.exec(args.at(-1)!)?.[1];
      if (type) written.push([type, env?.PACKDECK_NEXT_USER_PATH]);
      return { stdout: type ? "" : `${kind} ${Buffer.from(before, "utf16le").toString("base64")}` };
    });
    assert.equal(await adapter.read(), before);
    await adapter.write(`${before};C:\\new`);
    assert.deepEqual(written, [[kind, `${before};C:\\new`]]);
  }
  const refused = defaultWinPathAdapter({}, async () => { throw new Error("refused"); });
  await assert.rejects(refused.write("C:\\new"), /could not read your user PATH/);
});

// Intent: installing or removing the packdeck command rewrites the user's Windows PATH, so what is read first must be
// exactly what the registry holds, whatever other variables sit beside it, or be refused.
test("the Windows PATH read from a registry export is exactly the one written there, and a cut export is never taken for a shorter one", () => {
  // A fixed seed, so every run tries the same exports.
  let seed = 592;
  const below = (count: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >>> 8) % count;
  };
  const pieces = ["C:\\", ";", "%USERPROFILE%", "\\", '"', "名前", "ü", "😀", " ", "\r\n", "[HKEY_CURRENT_USER\\Environment]", "=", "hex(2):00", "bin"];
  const text = () => Array.from({ length: below(9) }, () => pieces[below(pieces.length)]).join("");
  const quoted = (value: string) => `"${value.replace(/[\\"]/g, "\\$&")}"`;
  // As reg.exe writes it: UTF-16 bytes ending in a zero, cut into lines of up to 80 characters.
  const hex = (kind: string, bytes: Buffer) => `hex${kind}:${[...bytes].map((byte, index) => byte.toString(16).padStart(2, "0") + (index + 1 === bytes.length ? "" : index % 25 === 24 ? ",\\\r\n  " : ",")).join("")}`;
  const expanding = (value: string) => hex("(2)", Buffer.from(`${value}\0`, "utf16le"));
  const others = [() => quoted(text()), () => expanding(text()), () => "dword:0000002a", () => hex("", Buffer.from(text())), () => hex("(7)", Buffer.from(`${text()}\0\0`, "utf16le"))];
  let cuts = 0;
  for (let round = 0; round < 2_000; round++) {
    const kind = ["none", "text", "expanding"][round % 3];
    const value = text();
    const lines = Array.from({ length: below(4) }, (_, index) => `${quoted(`VAR${index}${text()}`)}=${others[below(others.length)]()}`);
    if (kind !== "none") lines.splice(below(lines.length + 1), 0, `"${["Path", "PATH", "path"][below(3)]}"=${kind === "text" ? quoted(value) : expanding(value)}`);
    const inside = below(4) === 0 ? '[HKEY_CURRENT_USER\\Environment\\Other]\r\n"Path"="C:\\\\other"\r\n\r\n' : "";
    const whole = `\uFEFFWindows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Environment]\r\n${lines.map((line) => `${line}\r\n`).join("")}\r\n`;
    const expected = kind === "none" ? undefined : { value, expand: kind === "expanding" };
    assert.deepEqual(winPathFromExport(whole + inside), expected, whole);
    for (let tried = 0; tried < 5; tried++, cuts++) assert.throws(() => winPathFromExport(whole.slice(0, below(whole.length))), /could not read your user PATH/, whole);
  }
  assert.equal(cuts, 10_000);
  assert.throws(() => winPathFromExport('Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Environment]\r\n"Path"=dword:00000001\r\n\r\n'), /could not read/);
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
