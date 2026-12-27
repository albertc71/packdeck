// Intent: a pack's hook with an unquoted ~/ in an argument gets the person's home folder in every agent, as its author
// wrote it, or cannot be switched on and says why, and a quoted "~/..." reaches the program as text. Before, both were
// written as '~/...', so a hook looked in, or wrote to, a folder named ~. The same holds for a backslash in double quotes:
// grep "\\.ts" was written as grep '\\.ts', so grep looked for a backslash and never matched. On Windows, Codex started
// check.sh "" next with next as its first argument.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { saveApprovals, type Approval } from "../src/approvals.ts";
import { writtenHookIdentity } from "../src/dedupe.ts";
import { openEngine } from "../src/engine.ts";
import { readHookHome } from "../src/hook-home.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { packParts, targetEntry, type ExecPart, type Target } from "../src/plugin-parts.ts";
import type { PackRecord } from "../src/types.ts";
import { scopeExecutableSearch, scopeHomeFolder, writeExecutableStandIn } from "./executable-stand-in.ts";
import { scratchFolder } from "./scratch-folder.ts";

const ROOT = "${CLAUDE_PLUGIN_ROOT}";
const posixOnly = { skip: process.platform === "win32" && "needs a POSIX shell" };

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
}

function writePack(pack: string, commands: string[]): void {
  write(path.join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: path.basename(pack), version: "1.0.0" }));
  write(path.join(pack, "hooks", "hooks.json"), JSON.stringify({ hooks: { SessionStart: commands.map((command) => ({ hooks: [{ type: "command", command }] })) } }));
}

function hooksIn(pack: string): ExecPart[] {
  return packParts(pack, { id: "notes", skills: [] as PackRecord["skills"] } as PackRecord).flatMap((group) => group.hooks);
}

// Every text of up to this many of these characters.
function upTo(length: number, characters: string): string[] {
  return length === 0 ? [""] : ["", ...upTo(length - 1, characters).flatMap((text) => [...characters].map((char) => char + text))];
}

// Empty when the hook is left out for that agent.
function entryFor(part: ExecPart, target: Target, platform?: NodeJS.Platform): Record<string, unknown> {
  const written = targetEntry(part, target, false, platform);
  return "reason" in written ? {} : written.entry;
}

// The arguments each line gives a program, as this shell reads them.
function argumentsIn(shell: string, lines: string[], file: string): string[][] {
  fs.writeFileSync(file, `${lines.map((line) => `set -- ${line}\nprintf '%s\\0' "$#" "$@"`).join("\n")}\n`);
  const words = execFileSync(shell, [file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0");
  const read: string[][] = [];
  for (let at = 0; at < words.length - 1; at += Number(words[at]) + 1) read.push(words.slice(at + 1, at + 1 + Number(words[at])));
  return read;
}

// The words sh reads from each text, or null for one it refuses or reads as more than one command. Each text is read in a
// shell of its own, since a quote left open ends the shell that reads it. A shell given many thousands of texts at once
// takes three times as long to start those.
function wordsFromSh(texts: string[], home: string, cwd?: string): (string[] | null)[] {
  if (texts.length > 1000) return [...wordsFromSh(texts.slice(0, 1000), home, cwd), ...wordsFromSh(texts.slice(1000), home, cwd)];
  const asked = spawnSync("/bin/sh", ["-c", String.raw`for text do (eval "set -- $text" && printf '%s\0' "$#" "$@") 2>/dev/null; printf '\1'; done`, "sh", ...texts], { cwd, env: { HOME: home, PATH: "" }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert.equal(asked.status, 0, asked.stderr);
  const given = asked.stdout.split("\u0001").slice(0, -1).map((answer) => answer === "" ? null : answer.split("\0").slice(1, -1));
  assert.equal(given.length, texts.length);
  return given;
}

const LEGACY = "$PSNativeCommandArgumentPassing = 'Legacy'; ";

// The words a Windows program is started with by a command written for Codex, where double quotes stand only in '""'.
// PowerShell reads '' inside a single-quoted word as one quote, and nothing else there as syntax. 7.3 and later pass each
// word on as it is, unless told Legacy: then, and before 7.3, they join the words into one line that the program splits.
// Windows PowerShell 5.1 does not double the backslashes before a quote it adds.
function startedWith(command: string, version: "5.1" | "7.2" | "7.3"): string[] {
  const legacy = command.startsWith(LEGACY);
  const words = [...command.slice((legacy ? LEGACY : "").length + "& ".length).matchAll(/'((?:[^']|'')*)'(?: |$)/g)].map((word) => word[1].replaceAll("''", "'"));
  if (version === "7.3" && !legacy) return words;
  const line = words.map((word) => (/\s/.test(word) ? `"${word}${version === "5.1" ? "" : /\\*$/.exec(word)![0]}"` : word)).join(" ");
  const got: string[] = [];
  let word: string | null = null, quoted = false;
  // A program reads two backslashes before a double quote as one, and one more makes the quote text.
  for (const [, slashes, mark] of line.matchAll(/(\\*)([^\\]|$)/g)) {
    if (mark === '"') {
      word = (word ?? "") + "\\".repeat(slashes.length >> 1) + (slashes.length % 2 ? mark : "");
      if (slashes.length % 2 === 0) quoted = !quoted;
    } else if (quoted || /[^ \t]/.test(mark)) word = (word ?? "") + slashes + mark;
    else {
      if (slashes) word = (word ?? "") + slashes;
      if (word !== null) got.push(word);
      word = null;
    }
  }
  return word === null ? got : [...got, word];
}

// Formal verification (bounded check). The rule: a hook Packdeck agrees to switch on gives its program, in every form
// written for an agent, the arguments a shell gives for the pack's own command in the same home. sh runs an agent's hook
// on macOS and Linux, and bash in its own mode, which also expands name=~/a, stands for Git Bash on Windows. A hook is
// left out for Codex on Windows only when an argument holds a double quote, or holds a space and ends in a backslash.
test("bounded check: a hook that can be switched on gives its program the arguments sh and bash give for the pack's own command (every text up to 5 characters of ~ / a = : ' \" and space, and up to 6 of \\ \" ' a, space and line end)", posixOnly, (t) => {
  const root = scratchFolder(t, "packdeck-home-folder-"), home = "/people/First $& O'Last";
  const echo = writeExecutableStandIn(path.join(root, "bin"), "echo");
  t.after(scopeExecutableSearch(path.dirname(echo)));
  t.after(scopeHomeFolder(home));
  const all = [...new Set([...upTo(5, "~/a=:'\" "), ...upTo(6, "\\\"'a \n")])];
  // 1 + 8 + ... + 8 ** 5 texts and 1 + 6 + ... + 6 ** 6, less the 1 + 4 + ... + 4 ** 5 made of ' " a and space alone.
  assert.equal(all.length, 37_449 + 55_987 - 1_365);
  // What each agent is given, by the text after echo. A text with no entry was refused with a reason.
  const given = new Map<string, Record<"claude" | "codex" | "windows" | "antigravity", string | undefined>>();
  const words = (command: unknown) => command === undefined ? undefined : `${command} `.startsWith(`${echo} `) ? `${command}`.slice(echo.length) : assert.fail(`${command}`);
  const pack = path.join(root, "pack");
  for (let from = 0; from < all.length; from += 1000) {
    const some = all.slice(from, from + 1000);
    writePack(pack, some.map((text) => `echo ${text}`));
    const parts = hooksIn(pack);
    assert.equal(parts.length, some.length);
    for (const part of parts) {
      const text = part.command.slice("echo ".length);
      if (part.refused !== null) assert.match(part.refused, /^its command uses shell syntax Packdeck does not follow, such as /, text);
      else given.set(text, { claude: words(entryFor(part, "claude").command), codex: words(entryFor(part, "codex").command), windows: entryFor(part, "codex", "win32").commandWindows as string | undefined, antigravity: words(entryFor(part, "antigravity").command) });
    }
  }
  const kept = [...given.keys()], wanted = argumentsIn("/bin/sh", kept, path.join(root, "own.sh"));
  const shells = ["/bin/sh", "/bin/bash"].filter((file) => fs.existsSync(file));
  for (const agent of ["own", "claude", "codex", "antigravity"] as const) {
    const lines = kept.map((text) => agent === "own" ? text : given.get(text)![agent]);
    for (const shell of shells) {
      const got = argumentsIn(shell, lines.map((line) => line ?? ""), path.join(root, "given.sh"));
      for (const [index, text] of kept.entries()) if (lines[index] !== undefined) assert.deepEqual(got[index], wanted[index], `echo ${text}: ${agent} in ${shell}`);
    }
  }
  for (const [index, text] of kept.entries()) {
    const windows = given.get(text)!.windows;
    assert.equal(windows === undefined, wanted[index].some((word) => word.includes('"') || (/\s/.test(word) && word.endsWith("\\"))), `echo ${text}: left out for Codex on Windows`);
    if (windows !== undefined) for (const version of ["5.1", "7.2", "7.3"] as const) assert.deepEqual(startedWith(windows, version), [echo, ...wanted[index]], `echo ${text}: Codex on Windows in PowerShell ${version}`);
  }
});

// Intent: a pack's grep "\\.ts" and the same line in the settings are one hook, while grep '\\.ts' there is another, since
// sh gives grep two backslashes from it. Rule: a settings line that sh reads as one command is the same hook as a plugin's
// line only when sh gives both programs the same words, whether they start a script or an installed program, and always
// when it starts a script. sh itself is asked for the words of the settings line, not the reader under test. A line that
// ends in a lone backslash is left out, since shells read it in different ways.
test("bounded check: a settings hook with backslashes and quotes is a plugin's hook exactly when sh gives its program the same words (every text up to 5 characters of \\ \" ' a, up to 4 with space and line end too, and up to 3 of those after ~/)", posixOnly, (t) => {
  const root = scratchFolder(t, "packdeck-backslashes-"), home = path.join(root, "First $& O'Last"), homes = defaultHomes(home);
  const script = path.join(root, "check.sh");
  write(script, "#!/bin/sh\n");
  const all = [...new Set([...upTo(5, "\\\"'a"), ...upTo(4, "\\\"'a \n")]), ...upTo(3, "\\\"'a \n").map((text) => `~/${text}`)];
  // 1 + 4 + ... + 4 ** 5 texts and 1 + 6 + ... + 6 ** 4, less the 1 + 4 + ... + 4 ** 4 in both, and 1 + 6 + 6 ** 2 + 6 ** 3 after ~/.
  assert.equal(all.length, 1_365 + 1_555 - 341 + 259);
  const texts = [...all, String.raw`"\$a"`, String.raw`"\$HOME/a"`, 'a"\\`\\\\"'].filter((text) => !/(?<!\\)(?:\\\\)*\\$/.test(text));
  const given = wordsFromSh(texts, home);
  const reader = readHookHome(homes).everywhere;
  const compared = (hook: { target: string; argv?: string[] }) => writtenHookIdentity({ event: "PreToolUse", matcher: "Bash", hookType: "command", argv: null, ...hook }, root, { home: reader }).sha256;
  for (const program of [script, "/bin/echo"]) {
    // The lines a plugin holds for every list of words sh gives here, as packdeck dedupe reads them and as the Hooks list does.
    const inPlugin = new Map<string, string[]>();
    for (const words of new Map(given.flatMap((words) => words ? [[JSON.stringify(words), words]] : [])).values()) {
      const written = targetEntry({ kind: "hook", event: "PreToolUse", launch: [program, ...words], entry: { type: "command" } } as unknown as ExecPart, "claude");
      for (const hook of [{ target: `${"entry" in written && written.entry.command}` }, { target: "", argv: [program, ...words] }]) inPlugin.set(compared(hook), words);
    }
    for (const [index, text] of texts.entries()) {
      const words = given[index], same = inPlugin.get(compared({ target: `${program} ${text}` }));
      if (!words) continue;
      // Packdeck leaves a line that starts an installed program unread when it holds a line end.
      if (same || program === script || !text.includes("\n")) assert.deepEqual(same, words, `${path.basename(program)} ${JSON.stringify(text)}`);
    }
  }
});

// Intent: a settings hook with '*.ts' and one with *.ts are two hooks, since sh gives the second the names of the files that
// match, while quotes that change nothing still leave one hook. Rule: two lines are the same hook only when sh gives their
// programs the same words in a folder with no files and in one whose names match, and a line sh reads as plain words in both
// is always the same hook as one that quotes every word. This holds however the line names its script.
test("bounded check: hooks that differ in the quotes round a pattern are one hook only when sh gives their programs the same words (every text up to 4 characters of * ? [ ] ! ' \" a and space that closes its quotes)", posixOnly, (t) => {
  const root = scratchFolder(t, "packdeck-patterns-"), homes = defaultHomes(path.join(root, "home"));
  const script = path.join(root, "check.sh"), empty = path.join(root, "empty"), full = path.join(root, "full");
  write(script, "#!/usr/bin/env sh\n");
  fs.mkdirSync(empty);
  fs.mkdirSync(full);
  const every = upTo(4, "*?[]!'\"a "), all = every.filter((text) => /^(?:"[^"]*"|'[^']*'|[^"'])*$/.test(text));
  assert.equal(every.length, 7_381);
  // Every name of up to 2 characters, and a longer one for each text whose ? asks for more.
  const names = new Set([...upTo(2, "*?[]!'\"a -b"), "root", ...all.filter((text) => text.includes("?")).map((text) => text.replace(/['"]/g, "").replace(/[*?]/g, "a"))]);
  for (const name of names) if (name) fs.writeFileSync(path.join(full, name), "");
  // Longer texts that every sh reads as plain words.
  const plain = [
    "'[!a]'", '"["!a]', "[a/b]", "'[a/b]'", '"["a]b', "'[a]b'", '[a"]"', '~"root"/a', '~ro"ot"/a', '~root"/a"', "~ro'ot/a'", "'~root/a'", "a~root", "'~root:a'", "~root:'a'", "out=~/a", "'out=~/a'", "'out=a:~root'", "a:~root", "--out=a:~root", "out=a':'~root",
    "{}", "'{}'", "{a}", "'{a}'", "{}a,b}", "'{}a,b}'", "{a..}", "'{a..}'", "'{a,b}'", '{a","b}', '"{"a,b}', '{a,b"}"', '{1".."3}', "'{1..3}'",
    "'a;b'", "'a&&b'", "'a|b'", "'a>b'", "'a<b'", "'(a)'", "a '#b'", "a#b", "'$HOME'", "'${HOME}a'", "'$NONE'", "'$(a)'", "'`a`'", "a'$HOME'", '"$"HOME', '"a$"', "'a$'", "a$", '"$/"', "$/", '"$ a"', "'$ a'",
  ];
  // Longer texts in which it reads more. What a ~name or braces give depends on the computer and on which shell is sh, so
  // these are only checked never to be taken for another hook. "$NONE" and $NONE count as one hook, though a shell can make
  // more than one word of the second, so only the first is here.
  const read = [
    '["!"a]', "[!a]", '[a"-"b]', "[a-b]", '["]"a]', "[]a]", '[a"]"b]', "~root", "~root/a", "~root:a", "{a,b}", '{"a",b}', "{a}b,c}", "{1..3}", "{,}",
    "out=a:~root", "a;b", "a&&b", "a|b", "a>b", "a<b", "(a)", "a #b", "$HOME", "${HOME}a", 'a"$HOME"', "$'HOME'", '"$NONE"', '"$(a)"', '"`a`"',
  ];
  const texts = [...all, ...plain, ...read], inEmpty = wordsFromSh(texts, homes.userHome, empty), inFull = wordsFromSh(texts, homes.userHome, full);
  const reader = readHookHome(homes).everywhere;
  const quoted = (words: string[]) => words.map((word) => `'${word.replaceAll("'", `'"'"'`)}'`).join(" ");
  // The last is a plugin's own script, started with the program its first line names, as the Hooks list compares it.
  for (const [program, options] of [[script, {}], ['"$CHECKS/check.sh"', {}], [`/bin/sh "${script}"`, { within: root, anyLauncher: true }]] as const) {
    const compared = (text: string) => writtenHookIdentity({ event: "PreToolUse", matcher: "Bash", hookType: "command", argv: null, target: `${program} ${text}` }, root, { home: reader, ...options });
    const first = new Map<string, number>();
    for (const [index, text] of texts.entries()) {
      const words = inEmpty[index], { sha256, asWritten = sha256 } = compared(text);
      if (!words) continue;
      // Two hooks are one when either of these matches.
      for (const same of [sha256, asWritten]) {
        const alike = first.get(same) ?? index;
        first.set(same, alike);
        assert.deepEqual([inEmpty[alike], inFull[alike]], [words, inFull[index]], `${program} ${text} and ${texts[alike]}`);
      }
      if (index < all.length + plain.length && JSON.stringify(words) === JSON.stringify(inFull[index])) assert.equal(compared(quoted(words)).sha256, sha256, `${program} ${text}`);
    }
  }
});

// Claude Code on Windows starts a settings hook in Git Bash when it finds it, and in PowerShell when the hook asks for it.
test("a settings hook that Git Bash starts is told apart by the quotes round a pattern, and one in PowerShell is not", (t) => {
  const root = scratchFolder(t, "packdeck-git-bash-"), home = path.join(root, "home"), script = path.join(home, "check.sh");
  write(script, "#!/bin/sh\n");
  const homes = { ...defaultHomes(home), windowsEnv: { PATH: path.join(root, "Git", "cmd"), USERPROFILE: home } };
  const same = (shell: string | undefined, one: string, other: string) => new Set([one, other].map((words) =>
    writtenHookIdentity({ event: "PreToolUse", matcher: "Bash", hookType: "command", argv: null, target: `sh "${script}" ${words}` }, root, { home: readHookHome(homes, () => true).claude(shell) }).sha256)).size === 1;
  for (const [one, other, inBash] of [
    ["'*.ts'", "*.ts", false], ["'*.ts'", '"*.ts"', true], ["'~lee/a'", "~lee/a", false], ["'{}'", "{}", true],
    // bash puts a folder in place of a ~ after name= and after a : later in that word, and nowhere else inside a word.
    ["'out=~/a'", "out=~/a", false], ["'out+=~/a'", "out+=~/a", false], ["'out[]=~/a'", "out[]=~/a", false], ["'out=a:~lee'", "out=a:~lee", false],
    ["'--out=~/a'", "--out=~/a", true], ["'a:~/a'", "a:~/a", true], ["'out=a=~/a'", "out=a=~/a", true], ["'out=:~/a'", "out=':'~/a", true], ["'out=~lee/a'", "out=~'lee'/a", true], ["out=~lee:'a'", "out=~lee:a", true],
  ] as const) {
    assert.equal(same(undefined, one, other), inBash, `${one} and ${other} in Git Bash`);
  }
  assert.equal(same("powershell", "'*.ts'", "*.ts"), true);
});

test("a hook says which ~ Packdeck does not follow, and why", (t) => {
  const root = scratchFolder(t, "packdeck-home-folder-"), pack = path.join(root, "pack");
  t.after(scopeExecutableSearch(path.dirname(writeExecutableStandIn(path.join(root, "bin"), "echo"))));
  const syntax = "its command uses shell syntax Packdeck does not follow, such as several commands, variables, redirections, ~name or name=~/folder";
  const unknown = "its command names your home folder with ~, and Packdeck cannot tell which folder that is on this computer";
  const refused = (home: string, commands: string[]) => {
    writePack(pack, commands);
    const restore = scopeHomeFolder(home);
    try {
      return Object.fromEntries(hooksIn(pack).map((part) => [part.command, part.refused]));
    } finally {
      restore();
    }
  };
  const windows = process.platform === "win32";
  assert.deepEqual(refused(windows ? "C:\\people\\lee" : "/people/lee", ["echo ~", "echo ~/notes", "echo ~lee/notes", "echo ~+/notes", "echo out=~/notes", "echo PATH=/bin:~/bin", "echo --out=~/notes", "echo a~/notes", "echo '~lee/notes'"]), {
    "echo ~": null, "echo ~/notes": null, "echo ~lee/notes": syntax, "echo ~+/notes": syntax, "echo out=~/notes": syntax, "echo PATH=/bin:~/bin": syntax, "echo --out=~/notes": null, "echo a~/notes": null, "echo '~lee/notes'": null,
  });
  // Each would be another folder in another working folder, or on another drive.
  for (const home of windows ? ["people\\lee", "C:people\\lee", "\\people\\lee", "/c/people/lee"] : ["people/lee"]) {
    assert.deepEqual(refused(home, ["echo ~/notes", "echo '~/notes'", "echo ~lee/notes"]), { "echo ~/notes": unknown, "echo '~/notes'": null, "echo ~lee/notes": syntax }, home);
  }
});

// Windows PowerShell 5.1 starts echo 'a b\' 'c' with the command line echo "a b\" c, which the program reads as the one
// argument a b" c. PowerShell 7 doubles that backslash, so no spelling works in both.
test("on Windows a hook is left out for Codex, with the reason, when an argument with a space ends in a backslash", (t) => {
  const root = scratchFolder(t, "packdeck-home-folder-"), pack = path.join(root, "pack"), bin = path.join(root, "bin");
  t.after(scopeExecutableSearch(path.dirname(writeExecutableStandIn(bin, "echo"))));
  const leftOut = { [String.raw`echo "a b\\"`]: true, [String.raw`echo 'a b\' c`]: true, [String.raw`echo "a\\"`]: false, [String.raw`echo "a b\\c"`]: false, 'echo "a b"': false };
  writePack(pack, Object.keys(leftOut));
  const reasons = (platform: NodeJS.Platform) => Object.fromEntries(hooksIn(pack).map((part) => {
    const written = targetEntry(part, "codex", false, platform);
    return [part.command, "reason" in written ? written.reason : null];
  }));
  const reason = "its command has an argument with a space that ends in a backslash, which PowerShell passes on differently between versions";
  assert.deepEqual(reasons("win32"), Object.fromEntries(Object.entries(leftOut).map(([command, out]) => [command, out ? reason : null])));
  for (const platform of ["darwin", "linux"] as const) assert.deepEqual(Object.values(reasons(platform)), [null, null, null, null, null], platform);
});

test("Codex on Windows alone is told to use PowerShell's earlier way to pass arguments, and only for a hook with an empty one", (t) => {
  const root = scratchFolder(t, "packdeck-home-folder-"), pack = path.join(root, "pack"), bin = path.join(root, "bin");
  t.after(scopeExecutableSearch(path.dirname(writeExecutableStandIn(bin, "echo"))));
  writePack(pack, ['echo "" next', "echo 'a b' next"]);
  const [empty, plain] = hooksIn(pack), written = (part: ExecPart, platform: NodeJS.Platform) => `${entryFor(part, "codex", platform).commandWindows}`.replace(/& '[^']*'/, "& echo");
  assert.deepEqual([written(empty, "win32"), written(plain, "win32")], [`${LEGACY}& echo '""' 'next'`, "& echo 'a b' 'next'"]);
  // Codex asks to trust a plugin again when a file of it changes, and no other computer runs this command.
  for (const platform of ["darwin", "linux"] as const) assert.deepEqual([written(empty, platform), written(plain, platform)], ["& echo '' 'next'", "& echo 'a b' 'next'"], platform);
});

test("every PowerShell on this computer gives a pack's script the empty arguments of its hook, as Codex starts it", { skip: process.platform !== "win32" && "only Windows runs a hook's PowerShell command" }, (t) => {
  const root = scratchFolder(t, "packdeck-home-folder-"), pack = path.join(root, "pack"), plugin = path.join(root, "First Last");
  const computerPath = process.env.PATH ?? "", script = "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n";
  t.after(scopeExecutableSearch(path.dirname(process.execPath)));
  const wanted = { '"" next': ["", "next"], "'a b' ''": ["a b", ""], [String.raw`"" 'c\d\' "" "it's"`]: ["", "c\\d\\", "", "it's"], next: ["next"] };
  writePack(pack, Object.keys(wanted).map((words) => `node "${ROOT}/args.mjs" ${words}`));
  write(path.join(pack, "args.mjs"), script);
  const hooks = hooksIn(pack), env = { ...process.env, PATH: computerPath, PLUGIN_ROOT: plugin };
  write(path.join(plugin, "parts", hooks[0].alias, "args.mjs"), script);
  const shells = ["powershell.exe", "pwsh.exe"].filter((shell) => shell === "powershell.exe" || spawnSync(shell, ["-NoProfile", "-Command", "exit 0"], { env }).status === 0);
  for (const shell of shells) {
    const got = hooks.map((part) => execFileSync(shell, ["-NoProfile", "-Command", `${entryFor(part, "codex").commandWindows}`], { env, encoding: "utf8" }));
    assert.deepEqual(got.map((text) => JSON.parse(text)), Object.values(wanted), shell);
  }
});

// Each yes as the version saved it that still wrote the argument another way, for a script whose first line names /bin/sh,
// so no hash depends on the computer. A yes covers exactly what runs (docs/plugin-parts.md).
const EARLIER: Record<string, Pick<Approval, "id" | "key" | "hash">> = {
  "~/notes": { id: "hook-0c51aeeae496", key: "SessionStart/6891db9df580687b/0", hash: "50ec959ea1cd94e808201af8e9ed5186f3b08572893589254abe2e7e9eedcff0" },
  '"~/notes"': { id: "hook-cab89e57459c", key: "SessionStart/502f53a1c69a4672/0", hash: "42bc3d45d13435a28b1ada840e053d9c6d4eaf3474ae77c33ea7df6311cb9676" },
  "--out=~/notes": { id: "hook-f30a9b7e3039", key: "SessionStart/206ac2dc7dd16719/0", hash: "829337ef1957b4d5282001398fe6ea74092e56e775fb1fb6d421dea3bb331b37" },
  '"\\\\.ts"': { id: "hook-5f95d0de9d3a", key: "SessionStart/da371767fe4fd94f/0", hash: "029b113796bb5b423b435f81d0259ab4154f28cca0ad4a11854dec6c7cf53125" },
  '"\\.js"': { id: "hook-28970ce9c0ad", key: "SessionStart/403ceb427bee4794/0", hash: "4e57279fb1943ab8dab853ec5fc90087d86f4c260cf338a12079252d9ed1d132" },
  "'\\\\.ts'": { id: "hook-804561510707", key: "SessionStart/20af930c0f516f33/0", hash: "4392d8a9efb1c2edd72a903b1ed74a0cb46722c27ea3d3aae722ba2d92ac12ef" },
};

test("an unquoted ~/ and a doubled backslash in double quotes need a new yes and then reach the pack's script as sh gives them from every agent and in Test Hook, while every other argument keeps its yes", posixOnly, (t) => {
  const root = scratchFolder(t, "packdeck-home-folder-"), home = path.join(root, "First Last"), homes = defaultHomes(home);
  t.after(scopeHomeFolder(home));
  for (const agent of [homes.claude, homes.codex, homes.gemini, homes.grok]) fs.mkdirSync(agent, { recursive: true });
  const engine = openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false });
  const pack = path.join(root, "notes-pack"), command = (words: string) => `"${ROOT}/save.sh" ${words}`;
  writePack(pack, Object.keys(EARLIER).map(command));
  write(path.join(pack, "save.sh"), "#!/bin/sh\nprintf '%s\\0' \"$@\"\n");
  engine.add(pack, []);
  saveApprovals(homes.packdeck, Object.entries(EARLIER).map(([words, yes]) => ({ ...yes, packId: "notes-pack", kind: "hook", config: "hooks/hooks.json", command: command(words), at: "2026-01-01T00:00:00.000Z" })));
  const statuses = () => Object.fromEntries(engine.hooks({ sourceKind: "library" }).map((hook) => [Object.keys(EARLIER).find((words) => EARLIER[words].id === hook.id), hook.approvalStatus]));
  const changed = ["~/notes", '"\\\\.ts"'];
  assert.deepEqual(statuses(), Object.fromEntries(Object.keys(EARLIER).map((words) => [words, changed.includes(words) ? "changed" : "allowed"])));
  engine.createProfile("Work");
  engine.addToProfile("Work", "notes-pack");
  engine.on("Work");
  const plugin = path.join(homes.packdeck, "generated", "marketplace", "plugins", "pd-work"), grok = path.join(homes.grok, "plugins", "pd-work");
  // What the script gets when a shell runs each hook the agent is given.
  const runs = (folder: string, file: string) => JSON.parse(fs.readFileSync(path.join(folder, "hooks", file), "utf8")).hooks.SessionStart.flatMap((group: { hooks: { command: string }[] }) => group.hooks)
    .map((hook: { command: string }) => execFileSync("/bin/sh", ["-c", hook.command], { cwd: root, env: { ...process.env, CLAUDE_PLUGIN_ROOT: folder, PLUGIN_ROOT: folder }, encoding: "utf8" }).slice(0, -1)).sort();
  const agents = () => ({ claude: runs(plugin, "hooks.json"), codex: runs(plugin, "codex-hooks.json"), grok: runs(grok, "hooks.json") });
  // What sh gives for each command, in the order of EARLIER.
  const wanted = [`${home}/notes`, "~/notes", "--out=~/notes", "\\.ts", "\\.js", "\\\\.ts"];
  const all = [...wanted].sort(), kept = wanted.filter((_, index) => !changed.includes(Object.keys(EARLIER)[index])).sort();
  assert.deepEqual(agents(), { claude: kept, codex: kept, grok: kept });
  for (const hook of engine.hooks({ sourceKind: "library" })) if (hook.approvalStatus === "changed") engine.allowPart(hook.id, hook.approvalHash!);
  assert.deepEqual(agents(), { claude: all, codex: all, grok: all });
  assert.deepEqual(Object.values(EARLIER).map(({ id }) => engine.previewHookTest(id).argv.slice(1)), wanted.map((word) => [word]));
});
