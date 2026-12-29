import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

// A watcher inherits the calling process's PATH when it takes charge of a command after Packdeck exits.
export const watcherTools = ["cat", "ls", "mv", "ps", "rm", "rmdir", "sleep", "tr"];

// An absent PATH lets a shell search its defaults. Appending system folders lets it skip a missing or
// non-executable stand-in and start an installed agent. Only link the utilities a POSIX fixture needs.
export function standInPath(bin: string, ...utilities: string[]): string {
  if (!path.isAbsolute(bin) || bin.includes(path.delimiter)) throw new Error(`Not a single absolute search folder: ${bin}`);
  if (process.platform !== "win32") {
    for (const name of utilities) {
      const file = execFileSync("/bin/sh", ["-c", 'command -v "$1"', "sh", name], { encoding: "utf8" }).trimEnd();
      if (!path.isAbsolute(file)) throw new Error(`No executable path for ${name}`);
      fs.symlinkSync(file, path.join(bin, name));
    }
  }
  return bin;
}

// Uses /bin/sh + a separate .cjs script so spaces in process.execPath and OS shebang length limits never break
// execution, while keeping PATH empty of system utilities.
export function writePosixStandIns(root: string, names: readonly string[]): {
  bin: string;
  outDir: string;
  readCalls: (name: string) => { args: string[]; env: Record<string, string> }[];
} {
  const bin = path.join(root, "bin");
  const outDir = path.join(root, "calls");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const recorder = path.join(root, "record-env.cjs");
  fs.writeFileSync(
    recorder,
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "const [name, outDir, ...args] = process.argv.slice(2);",
      "const file = path.join(outDir, `${name}.jsonl`);",
      'fs.appendFileSync(file, JSON.stringify({ args, env: process.env }) + "\\n");',
    ].join("\n") + "\n",
  );
  for (const name of names) {
    fs.writeFileSync(
      path.join(bin, name),
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(recorder)} ${JSON.stringify(name)} ${JSON.stringify(outDir)} "$@"\n`,
      { mode: 0o755 },
    );
  }
  const readCalls = (name: string) => {
    const file = path.join(outDir, `${name}.jsonl`);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { args: string[]; env: Record<string, string> });
  };
  return { bin, outDir, readCalls };
}

// Guard the process path too where the test must catch a command using process.env instead of its supplied env.
export function useStandInPath(t: TestContext, bin: string, ...utilities: string[]): void {
  const previous = process.env.PATH;
  process.env.PATH = standInPath(bin, ...utilities);
  t.after(() => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  });
}

// Packdeck switches a pack's hook on only when the program it runs, or its script's first line names, is installed.
// Windows has no sh or echo, so there a copy of a Windows program stands in under each name, first on PATH for the
// rest of the test process, and which program is found does not depend on what this computer has installed. Nothing
// starts them. Returns the stand-ins' folder, or undefined where the system's own programs are used.
export function installStandIns(...names: string[]): string | undefined {
  if (process.platform !== "win32") return undefined;
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-programs-"));
  process.on("exit", () => fs.rmSync(folder, { recursive: true, force: true }));
  for (const name of names) {
    fs.copyFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), path.join(folder, `${name}.exe`));
  }
  process.env.PATH = `${folder}${path.delimiter}${process.env.PATH}`;
  return folder;
}

// Agent, Packdeck folder/skill, and OS config/data/home overrides that redirect Packdeck, an agent CLI, or Electron
// outside the caller's scratch HOME. Matched case-insensitively because Windows variable names ignore case.
const AGENT_OVERRIDE_ENV = /^(?:CLAUDE_CONFIG_DIR|CLAUDE_SECURESTORAGE_CONFIG_DIR|CODEX_HOME|GROK_HOME|PI_CODING_AGENT_DIR|GEMINI_CLI_HOME|XDG_(?:CONFIG|STATE|DATA|CACHE)_HOME|LOCALAPPDATA|APPDATA|USERPROFILE|HOMEDRIVE|HOMEPATH|PACKDECK_(?:HOME|.*_(?:HOME|SKILLS)|GROK_SYSTEM_DIR|CLI_SYSTEM_DIRS|WIN_PATH_FILE))$/i;

const AGENT_HOOK_BUDGET_ENV = /^(?:CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS|GROK_SESSION_END_HOOKS_TIMEOUT_MS)$/i;

// Tests that exercise native timeout overrides supply their own values after stripping inherited agent settings.
export function stripAgentEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(base).filter(([name]) => !AGENT_OVERRIDE_ENV.test(name) && !AGENT_HOOK_BUDGET_ENV.test(name)));
}

// Settings-only switches still apply a whole profile, including marketplace registration by default.
export function fileOnlyEnv(home: string): NodeJS.ProcessEnv {
  return {
    HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
    PATH: standInPath(path.join(home, "bin")), PACKDECK_REGISTER_CLI: "0",
  };
}
