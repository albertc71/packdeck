// Builds the Microsoft Store package from the app the installer ships, after build, build:runner and build:node.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (process.platform !== "win32") throw new Error("The Microsoft Store package is built on Windows.");

const env = { ...process.env };
env.ELECTRON_BUILDER_WINDOWS_KITS_PATH ||= path.join(env["ProgramFiles(x86)"], "Windows Kits", "10", "bin", "10.0.26100.0", "x64");
if (!fs.existsSync(path.join(env.ELECTRON_BUILDER_WINDOWS_KITS_PATH, "makeappx.exe"))) {
  throw new Error(`No Windows SDK packaging tools in ${env.ELECTRON_BUILDER_WINDOWS_KITS_PATH}; install Windows SDK 10.0.26100, or set ELECTRON_BUILDER_WINDOWS_KITS_PATH to their folder.`);
}

fs.mkdirSync(path.join(desktop, "dist-store"), { recursive: true });
// The .NET Framework's C# compiler, which every Windows 11 carries.
execFileSync(path.join(env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
  ["/nologo", "/platform:x64", "/optimize+", "/win32icon:assets\\icon.ico", "/out:dist-store\\packdeck-cli.exe", "store\\packdeck-command.cs"],
  { cwd: desktop, stdio: "inherit" });
execFileSync(process.execPath, [createRequire(import.meta.url).resolve("electron-builder/cli.js"), "--config", "store/electron-builder.cjs", "--win", "--x64", "--publish", "never"],
  { cwd: desktop, env, stdio: "inherit" });
