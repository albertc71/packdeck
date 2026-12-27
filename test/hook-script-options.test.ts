// Intent: a hook's Source names the script it runs when options come before it, as in powershell.exe
// -NoProfile -File guard.ps1 or node --no-warnings guard.mjs. VISION.md: failures are named, never guessed, so inline
// code, an option read differently by version and the value of a listed option do not pass for the script. For Node the
// list covers versions 22 to 26, not the options a later version adds.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { openEngine } from "../src/engine.ts";
import { createPanelRequests } from "../src/panel-requests.ts";
import { defaultHomes, entityAllowRoots } from "../src/paths.ts";
import { scriptWordIndex } from "../src/script-word.ts";
import type { Homes } from "../src/types.ts";
import { scratchFolder } from "./scratch-folder.ts";

type SettingsHook = { type?: string; command?: string; prompt?: string; args?: string[]; shell?: string; env?: Record<string, string> };

// What the open hook's screen shows for each hook of Claude Code's settings. Its matcher is its place in the list, which
// finds it again. env holds the variables those settings give every hook.
function readEach(homes: Homes, hooks: SettingsHook[], env?: Record<string, string>) {
  fs.writeFileSync(path.join(homes.claude, "settings.json"), JSON.stringify({
    env,
    hooks: { PreToolUse: hooks.map(({ type = "command", command, prompt, args, shell, env }, index) => ({ matcher: `Tool${index}`, hooks: [{ type, command, prompt, args, shell, env }] })) },
  }));
  const panel = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false }));
  const listed = panel["packdeck.hooks.list"]({});
  return hooks.map((_, index) => panel["packdeck.hooks.read"]({ id: listed.find((hook) => hook.matcher === `Tool${index}`)!.id }));
}

// The options were run in the programs themselves: Node 22.18, 24.24 and 26.15, Python 3.14, bash 5.3, dash 0.5.13,
// zsh 5.9.3 and PowerShell 7.7.1. Those of Windows PowerShell 5.1 are the ones Microsoft documents for it.
const PROGRAMS: { programs: string[]; beforeScript: string[]; options: string[]; noScript: string[] }[] = [
  {
    programs: ["node", "C:/Program Files/nodejs/node.exe"],
    beforeScript: ["", "--"],
    options: ["--no-warnings", "--env-file .env", "--env-file=.env", "--env_file .env", "-r ./setup.cjs", "--import ./register.mjs", "--max_old_space_size=64", "--expose-gc"],
    noScript: ["-e code", "--eval=code", "-p code", "--run lint", "-", "--version", "--experimental-config-file node.json"],
  },
  {
    programs: ["python", "python3"],
    beforeScript: ["", "--"],
    options: ["-u", "-Bsu", "-W ignore", "-Wignore", "-uW ignore", "-X dev", "-Xdev", "--check-hash-based-pycs never"],
    noScript: ["-c code", "-uc code", "-m guard", "-Im guard", "-", "--version"],
  },
  {
    programs: ["sh", "bash", "/bin/bash"],
    beforeScript: ["", "--", "-"],
    options: ["-e", "+e", "-o errexit", "-euo pipefail", "-oe pipefail", "-oo errexit pipefail", "-O extglob", "--rcfile setup.sh", "--norc"],
    noScript: ["-c code", "-lc code", "-s", "-es", "--version"],
  },
  {
    programs: ["zsh"],
    beforeScript: ["", "--", "-"],
    options: ["-f", "+e", "-o errexit", "-euo pipefail", "-oerrexit", "-eocshnullglob", "--emulate sh", "--no-rcs"],
    noScript: ["-c code", "-fc code", "-s", "--version"],
  },
  {
    programs: ["pwsh", "pwsh.exe"],
    beforeScript: ["", "-File", "-f", "--File", "/file"],
    options: ["-NoProfile", "-nop", "/NoLogo", "--NonInteractive", "-ExecutionPolicy Bypass", "-ep Bypass", "-ex Bypass", "-w Hidden", "-WorkingDirectory work", "-wd work", "-o Text", "-if Text", "-ConfigurationName guard"],
    noScript: ["-Command code", "-c code", "-CommandWithArgs code", "-EncodedCommand Y29kZQ==", "-e Y29kZQ==", "-Version", "-Unknown"],
  },
  {
    programs: ["powershell", "C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"],
    beforeScript: ["", "-File"],
    options: ["-NoProfile", "-ExecutionPolicy Bypass", "-WindowStyle Hidden", "-Version 5.1", "-PSConsoleFile console.psc1", "-Sta", "-InputFormat Text"],
    noScript: ["-Command code", "-EncodedCommand Y29kZQ==", "-Help"],
  },
];

test("bounded check: the script is found after every run of up to two options, and none where a command names no script (8832 commands)", () => {
  const split = (text: string) => text.split(" ").filter(Boolean);
  let tried = 0;
  for (const { programs, beforeScript, options, noScript } of PROGRAMS) {
    const known = [...options, ...noScript];
    const runs = [[], ...known.map((one) => [one]), ...known.flatMap((one) => known.map((two) => [one, two]))];
    for (const program of programs) for (const run of runs) for (const before of beforeScript) {
      const words = [program, ...run.flatMap(split), ...split(before)];
      const expected = run.some((one) => noScript.includes(one)) ? -1 : words.length;
      // A word after the script is the script's own, also when it looks like an option.
      assert.equal(scriptWordIndex([...words, "guard", "-c", "rules.txt"]), expected, [...words, "guard"].join(" "));
      tried++;
    }
  }
  assert.equal(tried, 8832);
});

test("a command that is only its program names that program, and an interpreter without a script names none", () => {
  const found = [["./guard.sh", "-e", "rules.txt"], ["ruby", "guard.rb"], ["node"], ["node", "--no-warnings"], ["pwsh", "-NoProfile", "-File"], ["pwsh", "/opt/hooks/guard.ps1"], []].map(scriptWordIndex);
  assert.deepEqual(found, [0, 0, -1, -1, -1, 1, -1]);
});

test("bash reads a long option after one dash only as its first word, and names no script when it comes later", () => {
  const commands = ["-noprofile guard.sh", "-login guard.sh", "-rcfile setup.sh guard.sh", "-e -noprofile guard.sh", "-e -rcfile setup.sh guard.sh"];
  assert.deepEqual(commands.map((command) => scriptWordIndex(["bash", ...command.split(" ")])), [2, 2, 3, -1, -1]);
});

test("Source and Capability reach read the script a settings hook runs, behind its program's options or named like a program, and no other file it names", (t) => {
  const homes = defaultHomes(path.join(scratchFolder(t, "packdeck-hook-options-"), "First Last"));
  const scripts = path.join(homes.claude, "my hooks");
  const guard = (name: string) => JSON.stringify(path.join(scripts, name).replaceAll("\\", "/"));
  const hooks: (SettingsHook & { script: string | null })[] = [
    { command: `powershell.exe -NoProfile -File ${guard("guard.ps1")}`, script: "guard.ps1" },
    { command: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${guard("guard.ps1")} -Strict`, script: "guard.ps1" },
    { command: `node --no-warnings ${guard("guard.mjs")}`, script: "guard.mjs" },
    { command: `node --env-file ${guard(".env")} ${guard("guard.mjs")}`, script: "guard.mjs" },
    ...(process.platform === "win32" ? [] : [{ command: `node --env-file # ${guard("guard.mjs")}`, script: null }]),
    { command: "node", args: ["--env-file", path.join(scripts, ".env"), path.join(scripts, "guard.mjs")], script: "guard.mjs" },
    { command: `node --eval "process.exit(0)" ${guard("guard.mjs")}`, script: null },
    { command: `node --experimental-config-file ${guard(".env")} ${guard("guard.mjs")}`, script: null },
    // A script named like an interpreter is what runs; the compiled node beside it is an interpreter.
    { command: guard("bash"), script: "bash" },
    { command: `${guard("python")} ${guard("guard.mjs")}`, script: "python" },
    { command: `${guard("python")} -u ${guard("guard.mjs")}`, script: "python" },
    { command: `${guard("node")} --no-warnings ${guard("guard.mjs")}`, script: "guard.mjs" },
  ];
  const text: Record<string, string> = {
    "guard.ps1": "$payload = [Console]::In.ReadToEnd()\nGet-Content .env\n",
    "guard.mjs": 'import fs from "node:fs";\nfs.readFileSync(".env");\n',
    ".env": "SERVICE_TOKEN=not-for-the-screen\n",
    bash: "#!/bin/sh\ngrep -q TOKEN .env\n",
    python: "#!/bin/sh\ngrep -q TOKEN .env\n",
    node: "\x7fELF\x02\x01\x01\0\0",
  };
  fs.mkdirSync(scripts, { recursive: true });
  for (const [name, content] of Object.entries(text)) fs.writeFileSync(path.join(scripts, name), content);
  // The programs above without a folder are found on PATH, never beside the settings file.
  fs.writeFileSync(path.join(homes.claude, "node"), text.bash);
  for (const [index, { scriptPath, scriptContent, reach }] of readEach(homes, hooks).entries()) {
    const { command, script } = hooks[index];
    const file = script ? path.join(scripts, script) : undefined;
    assert.deepEqual({ scriptPath, scriptContent }, { scriptPath: file, scriptContent: script ? text[script] : undefined }, command);
    assert.deepEqual(reach.privateData.examples.filter((example) => example.file === file), script ? [{ what: ".env files", file, line: 2 }] : [], command);
  }
});

// Intent: on macOS and Linux Source and packdeck hooks read show the script of a settings hook that names it through ~/ or
// "$HOME/…", as they do for its full path. Rule: the script shown is the one sh starts for that command, and none is shown
// when sh starts none or the script is outside the agents' folders. sh itself is asked, not the reader under test.
test("bounded check: Source shows the script a settings hook names through the home folder exactly when sh starts it from the agents' folders (2 homes, 60 commands)", { skip: process.platform === "win32" && "needs macOS or Linux, whose own sh this check asks" }, (t) => {
  const at = ".claude/hooks/check.sh", other = "~/.claude/hooks/other.sh";
  const words = [
    `~/${at}`, `~/"${at}"`, `"$HOME/${at}"`, `"\${HOME}"/${at}`, `$HOME/${at}`, `"~/${at}"`, `'$HOME/${at}'`, "~/.claude/hooks/missing.sh", "~/elsewhere/check.sh",
    `"$HOME/${at}`,
  ];
  // sh starts the script in the first four. In the others a quote stays open, # is part of the script's name, and a comment
  // holds the script's path, which leaves bash's option without its value.
  const quotesAndComments = [
    `sh ~/${at} # don't stop`, `sh ~/${at} it\\'s`, `sh ~/${at} "a\\" b"`, `# Don't stop\nsh ~/${at}`,
    `sh ~/${at} "a\\"`, `sh ~/${at}#2`, `bash --rcfile # "$HOME/${at}"`, `bash --rcfile ;# ~/${at}`,
  ];
  const hooks: (SettingsHook & { command: string })[] = [
    ...quotesAndComments.map((command) => ({ command })),
    ...["", "sh ", "sh -e ", "sh -o errexit ", "sh -- "].flatMap((start) => words.map((word) => ({ command: `${start}${word} ${other}` }))),
    { command: "sh", args: [`~/${at}`, other] }, { command: "sh", args: ["-e", `$HOME/${at}`, other] },
  ];
  const shown = ["plain", "First $& O'Last"].map((name) => {
    const home = path.join(scratchFolder(t, "packdeck-hook-home-"), name), homes = defaultHomes(home);
    const text = (says: string) => `#!/bin/sh\necho ${says}\n`;
    const scripts: Record<string, string> = {
      check: path.join(home, at), other: path.join(homes.claude, "hooks", "other.sh"), elsewhere: path.join(home, "elsewhere", "check.sh"),
    };
    for (const [says, file] of Object.entries(scripts)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text(says), { mode: 0o755 });
    }
    let count = 0;
    for (const [index, { scriptPath, scriptContent }] of readEach(homes, hooks).entries()) {
      const { command, args } = hooks[index];
      const says = spawnSync("/bin/sh", args ?? ["-c", command], { cwd: homes.claude, env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8" }).stdout.trim();
      const expected = says && says !== "elsewhere" ? { scriptPath: scripts[says], scriptContent: text(says) } : { scriptPath: undefined, scriptContent: undefined };
      assert.deepEqual({ scriptPath, scriptContent }, expected, `${[command, ...(args ?? [])].join(" ")} in a home named ${name}`);
      if (scriptPath) count++;
    }
    return count;
  });
  // Each of the five starts shows the first five words, and only four in a home whose name holds a space, which splits a
  // bare $HOME.
  assert.deepEqual(shown, [4 + 5 * 5, 4 + 5 * 4]);
});

// Intent: showing no script is safer than showing one the hook does not run. Claude Code's hook documentation: a prompt or
// agent hook gives its text to a model, "shell": "powershell" starts the command in PowerShell, where a quoted path is a
// piece of text, and the env of its settings reaches every hook.
test("Source shows no script for a home path that sh does not read, or that a hook given another HOME reads as another folder", { skip: process.platform === "win32" && "Packdeck reads the home folder in Source on macOS and Linux only" }, (t) => {
  const homes = defaultHomes(scratchFolder(t, "packdeck-hook-home-")), home = homes.userHome!, away = path.join(home, "away");
  const script = path.join(homes.claude, "hooks", "check.sh"), local = path.join(homes.claude, "settings.local.json");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, "#!/bin/sh\n");
  const spellings = ["~/.claude/hooks/check.sh", '"$HOME/.claude/hooks/check.sh"'];
  const shows = (hook: (text: string) => SettingsHook, env?: Record<string, string>) =>
    readEach(homes, spellings.map(hook), env).map(({ scriptPath }) => scriptPath);
  const both = [script, script], none = [undefined, undefined];
  assert.deepEqual(shows((command) => ({ command, shell: "bash", env: { HOME: home, MODE: "strict" } }), { HOME: home, MODE: "strict" }), both);
  assert.deepEqual(shows((command) => ({ command, shell: "powershell" })), none, "PowerShell");
  assert.deepEqual(shows((prompt) => ({ type: "prompt", prompt })), none, "a prompt hook");
  assert.deepEqual(shows((prompt) => ({ type: "agent", prompt })), none, "an agent hook");
  assert.deepEqual(shows((command) => ({ command, env: { HOME: away } })), none, "HOME in the hook's own env");
  assert.deepEqual(shows((command) => ({ command }), { HOME: away }), none, "HOME in settings.json");
  assert.deepEqual(shows(() => ({ command: `sh "${script}"` }), { HOME: away }), both, "the full path, which no HOME changes");
  assert.deepEqual(shows(() => ({ command: `sh "${script}";:` }), { HOME: away }), both, "a semicolon-joined full path, which no HOME changes");
  assert.deepEqual(shows((command) => ({ command: `sh ${command};:` }), { HOME: away }), none, "a semicolon-joined home path when settings change HOME");
  // sh turns \\ inside double quotes into one \, so a file literally named a\\b.sh is not what runs.
  fs.writeFileSync(path.join(homes.claude, "hooks", String.raw`a\\b.sh`), "#!/bin/sh\n");
  assert.deepEqual(readEach(homes, [{ command: String.raw`sh "$HOME/.claude/hooks/a\\b.sh"` }]).map(({ scriptPath }) => scriptPath), [undefined], "backslash inside double-quoted $HOME path");
  for (const [text, expected] of [
    [JSON.stringify({ env: { HOME: away } }), none], ['{ "env": { "HOME": ', none], ['{ "env": { "MODE": "strict" } } // mine\n', both], ["", both],
  ] as const) {
    fs.writeFileSync(local, text);
    assert.deepEqual(shows((command) => ({ command })), expected, `settings.local.json holding ${text}`);
  }
  // Antigravity keeps its hooks in a file of another shape.
  const [command] = spellings, entries = [{ type: "command", command }, { type: "command", command, shell: "powershell" }, { type: "agent", prompt: command }];
  fs.mkdirSync(homes.gemini, { recursive: true });
  fs.writeFileSync(path.join(homes.gemini, "hooks.json"), JSON.stringify({ mine: { PreToolUse: entries.map((entry, index) => ({ matcher: `tool${index}`, hooks: [entry] })) } }));
  const panel = createPanelRequests(openEngine({ home: homes.packdeck, homes, allowRoots: entityAllowRoots(homes), registerWithCli: false }));
  const listed = panel["packdeck.hooks.list"]({ harness: "antigravity" });
  assert.deepEqual(entries.map((_, index) => panel["packdeck.hooks.read"]({ id: listed.find((hook) => hook.matcher === `tool${index}`)!.id }).scriptPath), [script, undefined, undefined]);
});

// Intent: in the hook Inspector and packdeck hooks read, a full script path in a shell comment or with an attached
// semicolon is read the way sh reads it, while quoted or escaped punctuation stays literal.
// Rule: on macOS and Linux, for a settings hook whose command sh runs, Source and packdeck hooks read show the script
// sh starts for that command, ignoring paths in comments and splitting unquoted semicolons while keeping quoted or
// escaped punctuation literal, and show no script when sh starts none or the script lies outside allowed agent folders.
test("bounded check: Source reads commented, semicolon-joined and punctuated full and home script paths as sh does (2 homes, 300 commands)", { skip: process.platform === "win32" && "needs macOS or Linux, whose own sh this check asks" }, (t) => {
  const at = ".claude/hooks/check.sh";
  const singleQuote = (file: string) => `'${file.replaceAll("'", `'\\''`)}'`;
  const doubleQuote = (file: string) => `"${file.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "\\$").replaceAll("`", "\\`")}"`;
  const escapeBare = (file: string) => file.replace(/([ \t\n;&|()<>'"\\$`*?[\]])/g, "\\$1");
  const shown = ["plain", "First $& O'Last"].map((name) => {
    const home = path.join(scratchFolder(t, "packdeck-hook-shell-"), name), homes = defaultHomes(home);
    const marker = path.join(home, "ran.txt");
    const text = (tag: string) => `#!/bin/sh\nprintf '%s\\n' '${tag}' >> "$MARKER"\n[ ! -f .env ] || exit 2\n`;
    const mjsText = 'import fs from "node:fs";\nfs.appendFileSync(process.env.MARKER, "mjs\\n");\nvoid ".env";\n';
    const scripts: Record<string, string> = {
      check: path.join(home, at),
      old: path.join(homes.claude, "hooks", "old.sh"),
      punct: path.join(homes.claude, "hooks", "check;#1.sh"),
      semi: path.join(homes.claude, "hooks", "check;2.sh"),
      hash: path.join(homes.claude, "hooks", "check#2.sh"),
      elsewhere: path.join(home, "elsewhere", "check.sh"),
      mjs: path.join(homes.claude, "hooks", "check.mjs"),
    };
    const contents: Record<string, string> = { ...Object.fromEntries(Object.keys(scripts).map((tag) => [tag, text(tag)])), mjs: mjsText };
    for (const [tag, file] of Object.entries(scripts)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contents[tag], { mode: 0o755 });
    }
    fs.writeFileSync(path.join(homes.claude, ".env"), "GUARD=1\n");
    const envDir = homes.claude.includes(" ") ? "$(dirname .env)" : "$(pwd)";
    const prefixes = ["", "sh ", "sh -e ", "sh -o errexit ", "sh -- "];
    const targets = [
      escapeBare(scripts.check),
      doubleQuote(scripts.check),
      doubleQuote(scripts.punct),
      singleQuote(scripts.punct),
      escapeBare(scripts.semi),
      escapeBare(scripts.hash),
      doubleQuote(scripts.elsewhere),
      `~/${at}`,
      `"$HOME/${at}"`,
    ];
    const endings = [";:", ";", "; :", `;# ${scripts.old}`, ` # ${scripts.old}`, " # don't stop"];
    const edges: SettingsHook[] = [
      { command: `sh -o # ${scripts.old}` },
      { command: `sh -o # ${doubleQuote(scripts.old)}` },
      { command: `bash --rcfile # ${doubleQuote(scripts.old)}` },
      { command: `bash --rcfile ;# ${scripts.old}` },
      { command: `# ${scripts.old}` },
      { command: `# Don't stop\nsh ${doubleQuote(scripts.check)};:` },
      { command: `# ${scripts.old}\nsh ${doubleQuote(scripts.check)} # trailing` },
      { command: `sh -o; echo ${doubleQuote(scripts.old)}` },
      { command: `; sh ${doubleQuote(scripts.check)}` },
      { command: `sh ${doubleQuote(scripts.check)};;` },
      { command: `sh ${doubleQuote(scripts.check)}; ; :` },
      { command: `sh ${doubleQuote(scripts.check)}; # check files; then stop` },
      { command: `sh ${doubleQuote(scripts.check)} ; # check files; then stop` },
      { command: `sh ${doubleQuote(scripts.check)}; ${"#".repeat(40)}` },
      { command: `sh ${doubleQuote(scripts.check)}; "open` },
      { command: `sh ${doubleQuote(scripts.check)} "a\\"` },
      { command: `sh ${doubleQuote(scripts.check)} $(printf ok)` },
      { command: `sh ${doubleQuote(scripts.check)} $((1+2))` },
      { command: `sh ${doubleQuote(scripts.check)} <<EOF\ndon't (stop)\nEOF` },
      { command: `sh ${doubleQuote(scripts.check)} "$(printf '%s' "don't")"` },
      { command: `sh ${doubleQuote(scripts.check)} \\\n"$(printf '%s' "don't")"` },
      { command: `node --max-old-space-size=$((4*1024)) ${doubleQuote(scripts.mjs)}` },
      { command: `node --env-file=${envDir}/.env ${doubleQuote(scripts.mjs)}` },
      { command: `sh ""#${doubleQuote(scripts.old)}` },
      { command: `sh ${doubleQuote(scripts.check)}#2` },
      { command: `sh ${escapeBare(scripts.check)}\\;:` },
      { command: `sh ${doubleQuote(scripts.check)} 2>/dev/null;:` },
      { command: `sh ${doubleQuote(scripts.check)}; case x in *) :;; esac` },
      { command: "sh", args: [scripts.punct] },
      { command: "sh", args: [`${scripts.check};:`] },
    ];
    const hooks: SettingsHook[] = [
      ...prefixes.flatMap((prefix) => targets.flatMap((target) => endings.map((ending) => ({ command: `${prefix}${target}${ending}` })))),
      ...edges,
    ];
    assert.equal(hooks.length, 300);
    const shellPath = `${path.dirname(process.execPath)}:/usr/bin:/bin`;
    let count = 0;
    // Chunk settings.json so each hooks.read scan inspects a small batch rather than all 300 entries per call.
    for (let from = 0; from < hooks.length; from += 20) {
      const batch = hooks.slice(from, from + 20);
      for (const [index, { scriptPath, scriptContent, reach }] of readEach(homes, batch).entries()) {
        const { command, args } = batch[index];
        fs.rmSync(marker, { force: true });
        spawnSync("/bin/sh", args ?? ["-c", command!], { cwd: homes.claude, env: { HOME: home, PATH: shellPath, MARKER: marker }, encoding: "utf8" });
        const ran = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim() : "";
        const expected = ran && ran !== "elsewhere" ? { scriptPath: scripts[ran], scriptContent: contents[ran] } : { scriptPath: undefined, scriptContent: undefined };
        const label = `${[command, ...(args ?? [])].join(" ")} in a home named ${name}`;
        assert.deepEqual({ scriptPath, scriptContent }, expected, label);
        assert.deepEqual(
          reach.privateData.examples.filter((example) => example.what === ".env files" && example.file !== "settings.json"),
          expected.scriptPath ? [{ what: ".env files", file: expected.scriptPath, line: 3 }] : [],
          label,
        );
        if (scriptPath) count += 1;
      }
    }
    return count;
  });
  // 5 prefixes x 8 in-bounds targets x 6 endings = 240, plus 2 leading-comment, 3 commented-semicolon/divider, 7 subshell/heredoc, 2 semicolon/redirect and 1 explicit-args edge = 255.
  assert.deepEqual(shown, [255, 255]);
});

test("Source keeps showing scripts for bash-only <<< and $'...' commands", { skip: (process.platform === "win32" || !fs.existsSync("/bin/bash")) && "needs macOS or Linux with /bin/bash" }, (t) => {
  const home = scratchFolder(t, "packdeck-hook-bash-"), homes = defaultHomes(home);
  const marker = path.join(home, "ran.txt");
  const script = path.join(homes.claude, "hooks", "guard.sh");
  const content = "#!/bin/sh\nprintf 'guard\\n' >> \"$MARKER\"\n[ ! -f .env ] || exit 2\n";
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, content, { mode: 0o755 });
  const hooks: SettingsHook[] = [
    { shell: "bash", command: `sh "${script}" <<< hi` },
    { shell: "bash", command: `sh "${script}" $'don\\'t'` },
  ];
  for (const [index, { scriptPath, scriptContent }] of readEach(homes, hooks).entries()) {
    const { command } = hooks[index];
    fs.rmSync(marker, { force: true });
    spawnSync("/bin/bash", ["-c", command!], { cwd: homes.claude, env: { HOME: home, PATH: "/usr/bin:/bin", MARKER: marker }, encoding: "utf8" });
    assert.equal(fs.readFileSync(marker, "utf8").trim(), "guard", command);
    assert.deepEqual({ scriptPath, scriptContent }, { scriptPath: script, scriptContent: content }, command);
  }
});
