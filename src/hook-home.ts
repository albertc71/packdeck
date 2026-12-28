import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isRecord, parseJsonOrJsonc, safeReadText } from "./hook-settings.ts";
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

// An unknown expansion is not a literal word: even a script with identical bytes may get different arguments.
export type HomeReading = HomeReader | "unknown" | null;
// This comparison flag survives a record spread but stays out of saved snapshots and CLI JSON.
export const unknownHome = Symbol("unknownHome");
type HomeCommand = { command?: string; words?: readonly string[]; sourceFile: string; shell?: unknown; env?: unknown; [unknownHome]?: true; explicitArgv?: boolean; prompt?: boolean };
export type HookHome = (hook: HomeCommand) => { everywhere: HomeReading; claude: HomeReading };

const quoted = (text: string) => `'${text.replaceAll("'", `'"'"'`)}'`;

const variable = /\$HOME(?![A-Za-z0-9_])|\$\{HOME\}/g;
const wordPart = /"([^"]*)"|'([^']*)'|[^"']+/g;

// Changing HOME cannot change a literal argument, even when the word resembles a home path.
function usesHome(word: string): boolean {
  if (word.startsWith("~/") || word === "~") return true;
  for (const [part, , single] of word.matchAll(wordPart)) {
    if (single === undefined && part.search(variable) !== -1) return true;
  }
  return false;
}

// "~/a" and '$HOME/a' name no home folder. A home holding a space or a glob character makes an unquoted $HOME more than
// one word, or another path, so it is left as written.
function inPosixShell(home: string): HomeReader {
  const named = (text: string, folder: string) => text.replace(variable, () => folder);
  const bare = (text: string) => (/[ \t\n*?[]/.test(home) ? text : named(text, quoted(home)));
  return { posix: true, written: (words, at) =>
    words[at].replace(wordPart, (part, dq: string | undefined, sq: string | undefined, start: number) =>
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

// The readers here remove quotes and no backslash, so a hook is compared with its backslashes respelled as sh reads them,
// each in single quotes: the character after one that sh removes, or the backslash itself where double quotes keep it. In
// PowerShell, or a shell that is not known, only the '\'' a generated plugin holds for an apostrophe is respelled, since
// any other backslash can separate folders there. A quote that is never closed runs to the end, and is left as written.
export function plainlyQuoted(command: string, posix: boolean): string {
  return command.replace(/\\([^])|"((?:[^"\\]|\\[^])*)(?:(")|\\?$)|'[^']*(?:'(?:\\''[^']*')*)?/g, (part, escaped: string | undefined, inside: string, closed: string | undefined) => {
    if (part.startsWith("'")) return part.replaceAll("'\\''", `'"'"'`);
    if (!posix) return part;
    if (escaped !== undefined) return escaped === "\n" ? "" : escaped === "'" ? `"'"` : `'${escaped}'`;
    return closed ? `"${inside.replace(/\\(["\\$`\n])?/g, (_, char = "\\") => (char === "\n" ? "" : `"'${char}'"`))}"` : part;
  });
}

const commentOrWord = /#[^\n]*|(?:\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[^ \t\n;&|()<>'"\\])+/g;

// What sh reads of a command: all but its comments, or null when a quote is left open, since sh then refuses the command.
// quotedShellWords knows neither: it takes a comment for words and drops an open quote.
export function withoutComments(command: string): string | null {
  return /['"]/.test(command.replace(commentOrWord, "")) ? null : command.replace(commentOrWord, (part) => (part.startsWith("#") ? "" : part));
}

export function keepsHome({ shell, env }: { shell?: unknown; env?: unknown }, home: string | undefined): boolean {
  return (shell === undefined || shell === "bash") && (env === undefined || (isRecord(env) && (env.HOME === undefined || env.HOME === home)));
}

// A Claude Code hook can inherit HOME from either user settings file. Check both once per scan, only for a
// shell command that could use it. A missing file sets nothing; an unreadable one cannot establish a match.
export function readShHome(homes: Homes): (hook: HomeCommand) => HomeReading {
  const sh = process.platform !== "win32" && !homes.windowsEnv && homes.userHome ? inPosixShell(homes.userHome) : null;
  const files = ["settings.json", "settings.local.json"].map((name) => path.join(homes.claude, name));
  const settingsKeepHome = (file: string) => {
    const text = safeReadText(file);
    if (text === null) {
      try {
        return fs.lstatSync(file, { throwIfNoEntry: false }) === undefined;
      } catch {
        return false;
      }
    }
    const settings = parseJsonOrJsonc(text.trim() || "{}")?.value;
    return isRecord(settings) && keepsHome({ env: settings.env }, homes.userHome);
  };
  let claudeKeepsHome: boolean | undefined;
  return ({ command = "", words, sourceFile, shell, env, [unknownHome]: uncertain, explicitArgv, prompt }) => {
    if (!sh || explicitArgv || prompt) return null;
    if (words) {
      if (!words.some((word) => usesHome(plainlyQuoted(word, true)))) return null;
    } else {
      const possibleHome = /[~$]/.test(command);
      if (!possibleHome && !command.includes("#")) return null;
      const raw = withoutComments(command);
      const text = raw === null ? null : plainlyQuoted(raw, true);
      // Blank lines and comments around one command are harmless. A newline between words starts another command.
      if (text === null || text.replace(commentOrWord, "w").trim().includes("\n")) return possibleHome ? "unknown" : null;
      if (!text.match(commentOrWord)?.some(usesHome)) {
        // A trailing comment must disappear from the full path just as it does from the ~/ spelling.
        return raw !== command && !uncertain && (shell === undefined || shell === "bash") ? sh : null;
      }
    }
    if (uncertain || !keepsHome({ shell, env }, homes.userHome)) return "unknown";
    // Grok inspect can name the Claude directory rather than the file it read.
    if ((sourceFile === homes.claude || files.includes(sourceFile)) && !(claudeKeepsHome ??= files.every(settingsKeepHome))) return "unknown";
    return sh;
  };
}

// How the shell that runs an agent's own hook reads its home folder. On Windows the agents use different shells, so
// Packdeck reads it only for Claude Code, and only when it can tell the hook will start: a pack's copy left out for a
// hook that starts nothing would run nowhere, which is worse than running twice. isFile is asked about each file that tells
// whether Git Bash is there.
export function readHookHome(homes: Homes, isFile = isPlainFile): HookHome {
  if (process.platform !== "win32" && !homes.windowsEnv) {
    const read = readShHome(homes);
    return (hook) => {
      const everywhere = read(hook);
      return { everywhere, claude: everywhere };
    };
  }
  const env = claudeEnv(homes);
  const home = env && windowsHome(env);
  if (!home) return () => ({ everywhere: null, claude: null });
  const powershell = inPowerShell(home), { posix, written } = inPosixShell(home.replaceAll("\\", "/"));
  // Git Bash turns /c/Users/lee into a path Windows programs open, and Packdeck does not count on it for a path that also
  // holds a backslash.
  const gitBash = startsInGitBash(env, isFile) ? { posix, bash: true, written: (words: readonly string[], at: number) => (words[at].includes("\\") ? null : written(words, at)) } : null;
  return ({ shell }) => ({ everywhere: null, claude: shell === "powershell" ? powershell : shell === undefined || shell === "bash" ? gitBash : null });
}
