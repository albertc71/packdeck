# Commands

`--json` prints the same result as JSON. When a command fails with an error under `--json`, standard output stays empty and standard error prints one JSON error object (`{"ok": false, "error": {"code", "exitCode", "message"}}`, plus `"notices"` when diagnostic notices such as unreadable folders accompanied the failure). Check commands that exit `1` or `2` to report findings (`doctor --check`, `trigger test --expect`, `dedupe --check`, `plugins check`, and `hooks test --verify`) print their normal JSON report on standard output instead of an error object.

Discovery and schema:

```text
packdeck --help | -h | help [<command> [<subcommand>]]
packdeck <command> [<subcommand>] --help | -h
packdeck --version | -V | -v | version
packdeck schema [<command> [<subcommand>]]
```

Exit codes (shared by plain and `--json` runs):

| Code | Name | Meaning |
| --- | --- | --- |
| `0` | `OK` | Command succeeded (`--help`, `--version`, and `schema` included) |
| `1` | `RUNTIME_ERROR` | Runtime, I/O, `dedupe --check`, `plugins check`, or `hooks test --verify` failure |
| `2` | `CHECK_FAILED` | `doctor --check` findings or `trigger test --expect` mismatch |
| `3` | `NOT_FOUND` | Missing pack, profile, skill, hook, agent, command, draft, binding, or file |
| `4` | `REFUSED` | Refused by policy, lock, approval, safety check, or interactive-terminal rule |
| `5` | `CONFLICT` | Stale preview/digest, concurrent change, or already-exists conflict |
| `64` | `INVALID_USAGE` | Unknown command or flag, missing/invalid value, or conflicting options (`EX_USAGE`) |

Packs and profiles:

```text
packdeck add <github-link-or-folder> [--skills <folder>]
packdeck add builtin:packdeck-tools
packdeck setting pack-updates on|off
packdeck update <pack-id> [--apply <review-sha256>]
packdeck update --check
packdeck remove <pack>
packdeck list
packdeck profile create <name>
packdeck profile add <name> --pack <pack> [--skill <skill>]
packdeck profile add <name> --hook <hook-id> | --agent <agent-id-or-name> | --mcp <mcp-id-or-name> | --command <command-id-or-name> [--pack <pack>]
packdeck profile remove <name> --pack <pack> [--skill <skill>]
packdeck profile remove <name> --hook <hook-id> | --agent <agent-id-or-name> | --mcp <mcp-id-or-name> | --command <command-id-or-name> [--pack <pack>]
packdeck profile export [--profile <name>]... [--out <file>]
packdeck profile import <file|-> [--preview|--apply] [--mode merge|replace] [--digest <sha256>] [--use <choice>=<pack>]...
packdeck bind [list]
packdeck bind [add] <profile> [dir]
packdeck bind resolve [dir]
packdeck bind remove [dir]
packdeck use [profile] [--dir <path>] [--stack] [--dry-run]
packdeck read --pack <pack> --skill <skill> [--file <path>]
```

Switching:

```text
packdeck on <name>
packdeck off <name>
packdeck pack on <pack>
packdeck pack off <pack>
packdeck skill on <skill> [--pack <pack>] [--harness <id|all>] [--path <relpath>]
packdeck skill off <skill> [--pack <pack>] [--harness <id|all>] [--path <relpath>] [--anyway]
packdeck hooks [list] [--harness <id>] [--source installed|library|policy] [--event <event>]
packdeck hooks on|off <hook-id> [...] [--harness <id>]
packdeck hooks read <hook-id>
packdeck hooks test <hook-id> [--run --preview-hash <sha256>] [--dialect claude|grok|antigravity|codex|cursor|copilot] [--event <event>] [--stdin <json>|--stdin-file <file>] [--env-opt-in <VAR>] [--env <K=V>] [--cwd <dir>] [--timeout <sec>] [--allow-http]
packdeck agents [list] [--harness <id>] [--source installed|library] [--kind agent|persona]
packdeck agents on|off <agent-id> [...] [--harness <id>]
packdeck agents read <agent-id>
packdeck mcp [list] [--harness <id>] [--source installed|library] [--transport stdio|http|sse|unknown]
packdeck mcp read <mcp-id>
packdeck mcp on|off <installed-mcp-id> [--harness <id>]   # installed switches only; use `packdeck parts allow|deny <id>` for library servers
packdeck mcp translate <spec.json> [--apply [--hash <preview-sha256>]]
packdeck commands [list] [--harness <id>] [--source installed|library]
packdeck commands read <command-id>
packdeck commands on|off <command-id>
packdeck native-plugins
packdeck instructions
packdeck launch-cmd --list-harnesses
packdeck launch-cmd [--skill <name-or-key> [--pack <pack>] [--path <relpath>] | --agent <id-or-name> | --profile <name> | <name-or-id>] [--harness <id|agy>] [--cwd <dir>] [--prompt <text>] [--command <cmd>] [--terminal <id>] [--launch --preview-hash <sha256>]
packdeck setting single-skill-switch on
packdeck setting single-skill-switch off
packdeck setting withdraw-before-removal on|off
packdeck setting package-runners on|off
packdeck setting grok-dedupe smart-omission|disable-compat
packdeck dedupe [--check|--fix] [--verify-grok]
packdeck loadout [--workspace <dir>] [--agent <id>]
packdeck blind-spots [--workspace <dir>] [--context-window <tokens>] [--json]
packdeck doctor [--check] [--threshold <0 to 1>] [--format sarif]
packdeck trigger test "<request>" [--expect <skill>] [--agent <agent>]
packdeck plugins [list] [--kind <kind>]
packdeck plugins on|off <id>
packdeck plugins inspect|deny <code:id>
packdeck plugins check|apply <file>
packdeck plugins stage <file>
packdeck plugins history
packdeck plugins undo
packdeck parts [<profile>]
packdeck parts allow <part-id>
packdeck parts deny <part-id>
packdeck restore [--dry-run | --hash <sha256>]
```

Only the Linux x64 desktop app can approve code for [local code plugins](plugins.md#local-code-plugins): views, skill switches, AI routes and link source parsers written in WebAssembly. The command line can inspect, pause, resume or revoke them, and can use an approved route or parser.

Installed skills and status:

```text
packdeck scan
packdeck installed [--harness <id>] [--status on|off|external-off]
packdeck status
packdeck fingerprint
```

Drafts, for importing, mixing and building with AI:

```text
packdeck drafts [list] [--status open|staging|waiting|ready|blocked|saved|cancelled|expired|failed] [--kind build|import|mix]
packdeck drafts read <draft-id> [--file <path>]
packdeck stage import <public-link-or-owner/repo> [--entry <name>]
packdeck stage import <public-link> --source code:<name> [--destination <value>]
packdeck stage folder <folder>
packdeck stage mix --name <name> --profile <profile> [--profile <profile> ...]
packdeck stage build --text <request> [--for <agent,agent>] [--kind skill|plugin]
packdeck inspect <draft-id>
packdeck check <draft-id> [--review security|compatibility --reply <json-file>] [--format sarif]
packdeck prompts [<prompt-id>]
packdeck request <draft-id> [--text <request> | --fix | --review security|compatibility] [--route code:<name>]
packdeck send <draft-id> --agent codex|grok|claude|antigravity --request <sha256> [--text <request> | --fix | --review security|compatibility] [--model <model>]
packdeck send <draft-id> --route code:<name> --request <sha256> --destination <value> [--text <request> | --fix | --review security|compatibility]
packdeck validate <draft-id> --draft <json-file>
packdeck validate <draft-id> --folder <folder>
packdeck confirm <draft-id>
packdeck cancel <draft-id>
```

Tags and Library Organizer:

```text
packdeck tags [list] [--key <key>] [--tag <tag>]
packdeck tags set <key> [<tag> ...] [--clear]
packdeck tags add <key> <tag> [...]
packdeck tags remove <key> <tag> [...]
packdeck tags clear <key>
packdeck tags batch --key <key> [...] (--add <tag> | --remove <tag> | --set <tag>) [...]
packdeck organize [audit] [--page <n>]
packdeck organize request [--page <n>]
packdeck organize check --request <sha256> --snapshot <sha256> --reply <json-file> [--page <n>]
packdeck organize send --agent codex|grok|claude --request <sha256> --snapshot <sha256> [--model <model>] [--page <n>]
packdeck organize apply --request <sha256> --snapshot <sha256> (--picks <json-file> | --from-reply) [--page <n>]
```

AI accounts:

```text
packdeck routes
packdeck account connect codex|grok
packdeck account list
packdeck account disconnect codex|grok
```

`packdeck skill on|off` accepts several names of installed skills before the flags, so you can switch them together. Switch a library skill by itself and without `--harness all`. The command also takes `--harness all` and `--path <relpath>`. `packdeck skill off` also takes `--anyway`, for a skill whose folder only links to another skill. When a name matches no skill it can switch, or `--harness` names an agent it cannot switch skills for, it stops, says which one, names any agent folder it could not open, since the skill may be inside, and changes nothing: the other names are not switched either.

When you give several names, or one name with `--harness all`, the command also stops, gives the reason and changes nothing if one of them would not be switched as you asked:

- An agent's own system skill, such as one that comes with Codex, is switched off only by itself or with `--harness`.
- A skill that is locked for the agent you name, or for every agent that reads it, stays as it is. The other names switch once you leave it out.
- A skill Packdeck moved out of a folder it cannot open now, such as an agent's own folder or one inside its agents folder, stays off until that folder opens. The other names switch once you leave it out.
- A skill that is also in your library is switched by itself and without `--harness all`, which switches both copies. To switch only the installed copy, add `--pack` with the pack the message names.

When `packdeck skill on|off` has no named agent (for one skill, several skills, or with `--harness all`) and only some agents can switch a skill, the command switches it for those, names each agent that was not switched and gives the reason. Switching one such skill on or off by itself in the desktop app shows the same notice.

If you give any command a flag it does not know, an extra word it would not use, or a flag without its value, it stops, names it and changes nothing. So `packdeck skill off tidy --agent codex`, `packdeck on work drafts` and `packdeck restore now` are refused. Only `packdeck use`, `packdeck restore` and `packdeck hooks test` take `--dry-run`. A flag that takes one value can be given once, and one that does nothing without another, such as `--preview-hash` without `--launch`, is refused too.

You can put `--json` anywhere on the line except right after a flag that takes a value. There it counts as that flag's value: `--text`, `--prompt` and `--stdin` keep it as your text, and every other flag refuses it.

`packdeck mcp on|off` takes `--harness` as a check, since each installed server is in one agent's settings file. If you name an agent whose settings do not hold the server, it stops, names the agent whose settings do, and changes nothing. The Grok Build terminal can also load the servers in Claude Code's `~/.claude.json` and the Grok Build desktop app's `~/.cursor/mcp.json`, so switching one there can switch it for the terminal too.

## Finding skills an agent does not see

`packdeck blind-spots` lists:

- skill folders a detected agent does not read
- skills past the default description cap
- skill lists estimated to run out of room
- plugins that ship skills beside an MCP config
- enabled MCP servers within one agent that probably compete

Add `--workspace` to include the project overrides the loadout supports, or `--json` for the full findings. The audit works before a Packdeck library exists. It never starts agents or servers, contacts an endpoint or changes a file. It names any agent's own folder and any folder of skills, subagents, hooks or commands it cannot open, the plugins folder of Grok Build, Antigravity or Codex or the folder of a profile's plugin if it cannot look in it for that plugin's hooks, any agent's own folder that is empty although Packdeck wrote in it, and any installed `SKILL.md` it cannot read in the warnings, and still reports everything else.

The estimate uses the [Claude Code defaults](https://code.claude.com/docs/en/settings-reference#skilllistingmaxdescchars) (1,536 characters for `description` plus `when_to_use`, 1% listing budget) and the [Codex skill catalog defaults](https://github.com/openai/codex/blob/main/codex-rs/ext/skills/src/render.rs) (2% listing budget, names and `SKILL.md` locations only by default, or descriptions capped at 1,024 characters when `[features] omit_skill_descriptions = false` is set in Codex's `config.toml`). A profile's skills and commands count under the names Codex gives them, such as `pd-release:changelog`. Codex also lists a second skill it makes itself from most commands, such as `pd-release:source-command-ship`, and the estimate counts the ones in Codex's copy of the profile. If Packdeck cannot read which commands a profile gave Codex, a warning names the file. `packdeck loadout` follows the same Codex setting when it estimates prompt tokens. Pass `--context-window` to use your model's size. Otherwise Packdeck assumes 200,000 tokens for Claude Code and uses Codex's 8,000-character fallback. Other custom settings, root path aliasing, formatting and the state of a running session can change the actual listing. Codex's 32 KiB limit on `AGENTS.md` instructions is separate. Packdeck infers MCP overlap from launch metadata it recognizes. Skills served only through a live MCP connection are reported as unknown, not counted as absent.

For Claude Code, Codex and the Grok Build terminal, Loadout checks each enabled profile's applied plugin copy before counting its hooks. A hook left out of that copy stays in the list as **Left out**, not loaded or duplicate. A matching hook still in the copy counts as a repeat until Apply removes it. Antigravity's generated profile hook forms are not delivered by Packdeck; see [Plugin parts](plugin-parts.md#in-short).

## Checking your setup with doctor

`packdeck doctor` audits the agents on this computer in one pass. It only reads, and does not even create the Packdeck folder. It reports:

- **Plaintext credentials** anywhere in an MCP server's settings. That includes `env`, `headers`, OAuth settings, a password or key in an address, and a key in the arguments, such as after `--api-key` or in `--env=NAME=value`. Each is named by its field only, and no part of a value is ever printed. A reference such as `${NAME}`, `$NAME` or `{env:NAME}` is not flagged, and neither is a key file's path.
- **Broken links** at any depth in skill, agent, command, prompt and hook folders, or a whole folder that is a broken link. A link is broken if its target is gone or it loops.
- **Drift**, meaning an MCP server defined differently in several agents (command, arguments, address, variable or header names), or a skill whose copies in different folders have different `SKILL.md` text.
- **Overlapping skill descriptions**, where a pair shares most of its rarer words and an agent might pick the wrong skill. This is a note, not a warning. `--threshold` (default 0.6) sets how close a pair must be.
- **Front matter other agents may refuse** in `SKILL.md`, subagent and command files, because it is not valid YAML 1.2. Examples are an unquoted `: ` in a description, `argument-hint: [file] [mode]`, a key given twice, or `yes` for `true`. Some agents accept these and others skip the file. This is a note.
- **Another agent's tool names**, where a skill, subagent or command names tools of Claude Code, Codex or Antigravity and is read by another of those three that is on this computer and has no tool of that name. This is a note. Other agents' tools are not judged, and text inside code blocks is not read.

If doctor cannot read or parse a settings file, skill, subagent file, command file or folder, or a file is too large to read, it lists it as not checked. That counts as a warning. `--json` prints the report as JSON. With `--check`, the command exits with 2 when it finds an error or warning, for use in CI. Notes never fail it.

## Testing which skill an agent picks

`packdeck trigger test "<request>"` shows which skill each agent would probably pick for a request, and changes nothing. It compares the words of the request with the skill text each agent shows its model: names, descriptions and documented trigger phrases such as Claude Code's `when_to_use`, and for Codex, names and relative skill folder locations only unless `[features] omit_skill_descriptions = false` is set in Codex's `config.toml`. Codex shows a profile's skill as `pd-<profile>:<skill>`, such as `pd-release:changelog`, so the profile's name counts too. Rarer words count for more. No model is asked, so an agent's model may still choose differently.

Skills that are switched off or replaced by another folder's copy are never picked. A skill set to run only when you type its name is picked only when the request calls it the way that agent documents: `/release-notes` in Claude Code, Antigravity, both Grok Build apps and Copilot, `$release-notes` in Codex, or `$pd-work:release-notes` for a skill from the profile Work, and `/skill:release-notes` in Pi and Kimi Code. Equal matches are reported as a tie.

To check a description from a script or CI after you edit it, add `--expect <skill>`. The command then exits with 2 unless at least one agent loads that skill and every agent that loads it picks it alone. For a profile's skill in Codex, `<skill>` can be its own name or the full one, such as `pd-work:release-notes`. `--agent` limits the test to one agent, such as `claude`. If any skill folder of a tested agent cannot be read, the check fails and says so. It also fails if Codex is tested and Packdeck cannot read its `config.toml`.

The test does not include skills in a project folder, skills from plugins you installed in the agent itself, or agents added to Packdeck from a manifest. Packdeck does not read the switches in Kimi Code's `config.toml` or OpenCode's skill permissions, so it can still name a skill that is turned off there.

## Test an agent from the terminal

`packdeck launch-cmd` builds a command that opens an agent with a test prompt for a skill or subagent. It works with the eight agent CLIs that Infinitary runs (`grok`, `claude`, `codex`, `agy`, `pi`, `copilot`, `kimi` and `opencode`), and it does not touch credentials or embed a PTY. On macOS and Linux, CLI detection checks `~/.local/bin` and Homebrew folders after `PATH`.

1. Run `packdeck launch-cmd --list-harnesses` to see which CLIs and native terminals are detected.
2. Preview a command with `packdeck launch-cmd --skill <name>` or `--agent <id-or-name>`.
3. Add `--launch --preview-hash <sha256>` to open it in your own terminal app, detached, in the workspace directory you chose.

The terminal app is Windows Terminal or PowerShell on Windows, iTerm2 or Terminal.app on macOS, and the default terminal on Linux. On Linux you can set `PACKDECK_TERMINAL` to use another one.

## Open an agent with one profile

A profile's menu has **Open in terminal**, for Claude Code and Codex. `packdeck launch-cmd --profile <name> --harness claude` (or `codex`) does the same from a terminal. The agent in that one window loads the profile's plugins, skills and commands, whether the profile is on or off. Other windows keep what is switched on now, and your agents' settings files stay as they are.

- **Claude Code** gets the set on its command line, with `--settings`. On Windows, Packdeck puts it in a file under `~/.packdeck/windows` and passes that file.
- **Codex** opens with `--profile pd-<name>`, which reads `~/.codex/pd-<name>.config.toml`. Codex loads only plugins it has installed, so turn the profile on once first; you can turn it off again. Codex reads a trusted folder's own plugin settings over that file, so where the workspace folder has some, the command also sets those plugins with `-c`. Packdeck never overwrites a file there that it did not write. Codex saves choices you make in that window, such as the model, into the same file, and Packdeck keeps those lines. If a line Packdeck wrote there is changed, it leaves the file as it is and says so.

Hooks and tool servers need the same yes as when you switch a profile on. Some things load from outside the profile all the same, such as the workspace folder's own skills and settings, instruction files such as `CLAUDE.md` or `AGENTS.md`, hooks, MCP servers and subagents you set up yourself, rules files, and what the agent ships with, such as its built-in skills. Claude Code also keeps its built-in plugins and saved memory. Packdeck lists what it finds before and after it opens the window. While an agent's own folder cannot be opened, or is empty though Packdeck wrote in it, no window opens for that agent. Grok Build is left out until Packdeck has tested it, and Antigravity cannot take a profile for one window.
