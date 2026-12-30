import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Homes } from "./types.ts";

// How one shell reads its home folder in a command. written gives one word with the home folder it names written out, or
// null to take the word as written. It gets the words with their quotes still on, because they decide it, and gives them
// back quoted. posix says that the shell reads a backslash as sh does, so each one left in a word is text. bash says that it
// is bash in its own mode, which expands more than sh does.
export interface HomeReader {
  posix: boolean;
  bash?: boolean;
  written: (words: readonly string[], at: number) => string | null;
}

// everywhere holds in every agent that loads the hook, and claude in Claude Code alone, for a hook with that shell setting.
export interface HookHome {
  everywhere: HomeReader | null;
  claude: (shell: unknown) => HomeReader | null;
}

const quoted = (text: string) => `'${text.replaceAll("'", `'"'"'`)}'`;

// "~/a" and '$HOME/a' name no home folder. A home holding a space or a glob character makes an unquoted $HOME more than
// one word, or another path, so it is left as written.
function inPosixShell(home: string): HomeReader {
  const named = (text: string, folder: string) => text.replace(/\$HOME(?![A-Za-z0-9_])|\$\{HOME\}/g, () => folder);
  const bare = (text: string) => (/[ \t\n*?[]/.test(home) ? text : named(text, quoted(home)));
  return { posix: true, written: (words, at) =>
    words[at].replace(/"([^"]*)"|'([^']*)'|[^"']+/g, (part, dq: string | undefined, sq: string | undefined, start: number) =>
      dq !== undefined ? named(part, `"${quoted(home)}"`) : sq !== undefined ? part : start === 0 && (part.startsWith("~/") || words[at] === "~") ? quoted(home) + bare(part.slice(1)) : bare(part)) };
}

// A word every PowerShell hands to a program as it stands. It drops an empty one, splits -a.b in two, and reads @a, {a}
// and a,b as its own syntax.
const PLAIN_ARGUMENT = /^(?:"[^"`$]+"|'[^'"]+'|-[\w=-]*|[\w./\\:=+][\w./\\:=+-]*)$/;

// PowerShell reads $HOME in an argument. Windows PowerShell hands ~ to a program as written, and to any PowerShell a
// command that opens with a quoted path is a piece of text, which starts nothing.
function inPowerShell(home: string): HomeReader {
  return { posix: false, written: (words, at) => {
    if (at !== 1 || /["']/.test(words[0]) || !words.slice(2).every((word) => PLAIN_ARGUMENT.test(word))) return null;
    const rest = /^"\$(?:HOME|\{HOME\})([\\/][^"`$]*)"$/.exec(words[at]) ?? /^\$(?:HOME|\{HOME\})([\\/][\w.\\/-]*)$/.exec(words[at]);
    return rest && quoted(home + rest[1]);
  } };
}

const SHELL_VARIABLES = new Set([
  "PATH", "HOME", "HOMEDRIVE", "HOMEPATH", "USERPROFILE", "CLAUDE_CODE_GIT_BASH_PATH", "CLAUDE_CODE_SHELL_PREFIX", "MSYS_NO_PATHCONV", "MSYS2_ARG_CONV_EXCL",
]);

// Windows ignores the letter case of a variable's name.
export function shellVariables(env: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).flatMap(([name, value]) =>
    typeof value === "string" && SHELL_VARIABLES.has(name.toUpperCase()) ? [[name.toUpperCase(), value]] : []));
}

export function isPlainFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// Claude Code gives a hook the variables its settings set, over the ones it was started with. Null when a settings file
// cannot be read.
function claudeEnv(homes: Homes): Record<string, string> | null {
  if (!homes.windowsEnv) return null;
  const env = { ...homes.windowsEnv };
  for (const name of ["settings.json", "settings.local.json"]) {
    try {
      Object.assign(env, shellVariables(JSON.parse(fs.readFileSync(path.join(homes.claude, name), "utf8")).env ?? {}));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
  }
  return env;
}

// Git Bash takes home from the first of these that is set, and PowerShell from the last two, so home is known only when
// all that are set name one folder, whatever folder and drive a program starts in: \Users\lee is on the current drive.
function windowsHome(env: Record<string, string>): string | null {
  const named = [env.HOME, env.HOMEDRIVE && env.HOMEPATH && env.HOMEDRIVE + env.HOMEPATH, env.USERPROFILE].filter(Boolean);
  if (!named.every((folder) => path.isAbsolute(folder) && (process.platform !== "win32" || path.parse(folder).root.length > 1))) return null;
  const folders = named.map((folder) => path.resolve(folder));
  return new Set(folders.map((folder) => folder.toLowerCase())).size === 1 ? folders[0] : null;
}

// Claude Code uses the bash its variable names, else looks for the one beside the git on PATH; its documentation does not
// say which git it takes when there are two, so each must have one. A prefix hands the command to another program, and the
// MSYS variables can stop Git Bash turning /c/Users into a path Windows programs open.
function startsInGitBash(env: Record<string, string>, isFile: (file: string) => boolean): boolean {
  if (env.CLAUDE_CODE_SHELL_PREFIX || env.MSYS_NO_PATHCONV || env.MSYS2_ARG_CONV_EXCL) return false;
  const isGitBash = (file: string) => /[\\/](?:bash|sh)\.exe$/i.test(file) && isFile(file) && isFile(path.join(file, "..", "..", "cmd", "git.exe"));
  if (env.CLAUDE_CODE_GIT_BASH_PATH) return isGitBash(env.CLAUDE_CODE_GIT_BASH_PATH);
  const gits = (env.PATH ?? "").split(path.delimiter).filter((folder) => folder && isFile(path.join(folder, "git.exe")));
  // Git for Windows keeps git.exe in cmd, and in mingw64/bin for programs started from Git Bash.
  return gits.length > 0 && gits.every((folder) => ["..", "../.."].some((up) => isGitBash(path.join(folder, up, "bin", "bash.exe"))));
}

// The folder a shell puts in place of ~ in a pack's hook, or null when it cannot be told. Forward slashes, because a
// program takes them in every shell that agents use on Windows. It is read from this process, as the programs a hook
// names are, so every reading of one part gives the same words and the same hash.
export function shellHome(): string | null {
  if (process.platform === "win32") return windowsHome(shellVariables(process.env))?.replaceAll("\\", "/") ?? null;
  const home = os.homedir();
  return path.isAbsolute(home) ? home : null;
}

// How sh reads the home folder on macOS and Linux, and null on Windows, where the agents use different shells.
export function readShHome(homes: Homes): HomeReader | null {
  return process.platform === "win32" || homes.windowsEnv || !homes.userHome ? null : inPosixShell(homes.userHome);
}

// How the shell that runs an agent's own hook reads its home folder. On Windows the agents use different shells, so
// Packdeck reads it only for Claude Code, and only when it can tell the hook will start: a pack's copy left out for a
// hook that starts nothing would run nowhere, which is worse than running twice. isFile is asked about each file that tells
// whether Git Bash is there.
export function readHookHome(homes: Homes, isFile = isPlainFile): HookHome {
  if (process.platform !== "win32" && !homes.windowsEnv) {
    const everywhere = readShHome(homes);
    return { everywhere, claude: () => everywhere };
  }
  const env = claudeEnv(homes);
  const home = env && windowsHome(env);
  if (!home) return { everywhere: null, claude: () => null };
  const powershell = inPowerShell(home), { posix, written } = inPosixShell(home.replaceAll("\\", "/"));
  // Git Bash turns /c/Users/lee into a path Windows programs open, and Packdeck does not count on it for a path that also
  // holds a backslash.
  const gitBash = startsInGitBash(env, isFile) ? { posix, bash: true, written: (words: readonly string[], at: number) => (words[at].includes("\\") ? null : written(words, at)) } : null;
  return { everywhere: null, claude: (shell) => (shell === "powershell" ? powershell : shell === undefined || shell === "bash" ? gitBash : null) };
}
