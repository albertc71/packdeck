# Agents and folders

The `packdeck` command and the desktop app share the same engine.

| Agent or folder | Scans installed skills | Switches profiles |
| --- | --- | --- |
| Claude Code | Yes | Yes |
| Infinitary crew | Shows only: `~/.agents/skills`, `~/.claude/skills`, and enabled user-scope Claude Code plugins | No |
| Codex | Yes | Yes |
| Antigravity | Yes | Existing skills and installed-plugin settings only |
| Grok Build terminal | Yes | Yes |
| Pi | Yes | Skills only |
| GitHub Copilot CLI | Yes | Skills only |
| Kimi Code CLI | Yes | Skills only |
| OpenCode | Yes | Skills only |
| Gemini CLI | No; its MCP servers only | No |
| Shared `~/.agents/skills` | Yes | No |
| Grok Build desktop, formerly Cursor | Yes | Through Claude Code |
| Custom skill folders added in Settings | Yes | No |

Profiles stack. Each has its own on/off switch, and a profile can mix single skills from different authors or hold a whole pack.

`packdeck harnesses` lists the built-in harnesses and any Agents you registered in Plugins. A harness here means a coding agent that Packdeck knows how to read. For each one the command reports:

- whether its own folder exists as a folder (Packdeck does not look for the program)
- which skill folders it reads
- whether Packdeck switches the skills in each folder through settings or by moving them

A folder that several harnesses read, such as `~/.agents/skills`, is marked shared. It holds one copy that each of them loads. The command also reports the Infinitary crew badge status, with skill and contributing plugin counts when the reader is on.

## Grok Build's two apps

Grok Build comes in two parts, and Packdeck lists them apart because they keep separate settings and read different folders. **Grok Build terminal** is the `grok` program, and **Grok Build desktop** is the app that was called Cursor. The desktop app keeps its `~/.cursor` folder, so its id stays `cursor`, as in `--harness cursor`, and searches find both apps by their old names too.

The desktop app loads skills from several folders:

- It reads `~/.cursor/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.grok/skills`, `~/.agents/skills` and its own `~/.cursor/skills-cursor`, and the same folders inside a project, apart from the last.
- When two of those folders hold a skill with the same name, it loads both copies. `packdeck dedupe --check` and Loadout report each extra copy as a duplicate.
- It skips a skill inside a hidden folder, and the few skills in `~/.codex/skills` that share a name with one Codex brings.
- Its own setting **Include Third-Party Plugins, Skills, and Other Configs** covers the `.claude`, `.codex` and `.grok` folders. That setting is on by default. Packdeck cannot see it and takes it as on, so if you turned it off, Packdeck still lists those skills for the app.

A profile reaches the desktop app through Claude Code. The app loads the profile plugins Claude Code has turned on, from the copy Claude Code saved when it installed each one. While such a copy holds a skill, Packdeck shows the app as on for it and names the profile, even if the skill's pack or folder has already been removed. Claude Code itself reads Packdeck's folder, so it does not renew the copy when you switch a skill off, edit a profile or turn an edited profile back on, and neither does `/reload-plugins`. Until you run `claude plugin uninstall pd-<profile>@packdeck --scope user --keep-data` and then `claude plugin install pd-<profile>@packdeck --scope user`, the app keeps the skill. Packdeck names these commands after a switch, profile edit, pack removal or turning a profile back on when a copy falls behind, and in the skill's panel. The app starts a tool server that runs a program once for each profile that has it, and uses a web address once.

When your other agents all have one of your skills off and the app still reads its folder, the Library says so. Its button moves the folder aside, and nothing moves until you press it.

## What a profile leaves out

When Packdeck applies a profile, it looks through your agents' own folders and any skill folders you added. If a harness already loads an identical skill, hook or agent from a folder it reads, Packdeck leaves that item out of the harness's generated profile plugin. While an agent's folder, or its folder of skills or subagents, cannot be opened, or an agent's folder Packdeck wrote in is empty, Packdeck goes by the skills and subagents it found there at the last switch before that. A hook in that folder and in a profile can run twice until you switch again with the folder open and its files back. On macOS and Linux, a settings hook that names its program, script or argument as `~/…` or `"$HOME/…"` counts as giving the full path only when its shell reads that home folder. Packdeck keeps the pack's copy if the hook names a shell other than Bash, leaves a quote open, or sets `HOME` to another folder. For hooks in Claude Code's settings, Packdeck checks `HOME` in both `settings.json` and `settings.local.json` too. A quoted `~` or single-quoted `$HOME` stays literal. A backslash is read as a shell reads it too, so `grep "\\.ts"` counts as the same hook as `grep '\.ts'`, and not as `grep '\\.ts'`. Quotes round a pattern count too: `check.sh '*.ts'` gets the pattern itself, while `check.sh *.ts` gets the names of the files that match, so the two are different hooks. On Windows this counts only for Claude Code's own settings, and only when Packdeck can tell that the hook will start: it finds Git Bash through your `PATH` or `CLAUDE_CODE_GIT_BASH_PATH`, or the hook sets `"shell": "powershell"` and gives its script as `"$HOME/…"`, and nothing names another home folder. Otherwise both copies stay, since a hook that runs twice is better than one that never runs. If you remove Git for Windows, run `packdeck dedupe --fix` so Claude Code gets the pack's copy back.

A script whose first line finds its program through `env`, such as `#!/usr/bin/env node`, starts only where the agent can find that program. If your settings and a pack both start the same script directly, on the same event and matcher, Packdeck on macOS and Linux keeps the pack's copy on standby in Claude Code, Codex and the Grok Build terminal. The pack's copy first asks whether the agent finds the program. If it does, your copy runs and the pack's copy stops there; if not, your copy cannot start, and the pack's copy runs with the program Packdeck found. This needs a hook of yours that gives the script's full path, or `~/…` or `"$HOME/…"`, with its arguments in the command, starts a file that can be run, and sets nothing else that could keep it from running, such as a condition or a shell. Otherwise both copies stay, and `packdeck dedupe --check` counts them as a duplicate. Codex can ask you to trust the pack's hook again, since its command changes.

Switching one of your own skills or hooks updates every profile that is on in the same step. If you switch off your own copy of a skill that such a profile holds, Claude Code and Codex get the profile's copy instead. If you switch off your own copy of a hook you approved in such a profile, each of Claude Code, Codex and the Grok Build terminal that ran your copy gets the profile's instead; the Grok Build terminal also runs the hooks in Claude Code's settings. To be without the skill there, switch the library skill off or take it out of the profile too; to be without the hook, take it out of the profile. Packdeck also warns about broken links, unreadable paths and executable extension folders. Run `packdeck dedupe --check` to see what overlaps between harnesses, and add `--verify-grok` to also run the read-only `grok inspect --json`. `packdeck dedupe --fix` regenerates Packdeck's profile plugins and Grok plugin toggles without changing folders you own.

If Packdeck cannot open an agent's folder or a folder of subagents, `packdeck dedupe` and `packdeck dedupe --check` name it and check everything else. An agent whose own folder is closed is left out of the check altogether, because Packdeck cannot read its settings. A skipped folder alone does not cause a nonzero exit. For scripts that need a complete check, use `--json` and look for `clean: true`: any warning makes it false. `packdeck setting grok-dedupe` saves the setting and applies it outside the folders it names, which include an emptied one Packdeck wrote in. Once you can open them, or their files are back, run `packdeck dedupe --fix` to apply it there too.

## What counts as a duplicate

An active duplicate is an item that an agent loads more than once. Like `--fix`, `packdeck dedupe` and `packdeck dedupe --check` look for duplicates only among agents Packdeck detects on this computer. A profile's plugin counts only for agents that load it. For example, a skill in both a profile and `~/.agents/skills` does not count as a Codex duplicate when Packdeck finds no Codex folder. If Packdeck cannot read the `plugin.json` that tells an agent what a profile's plugin holds, or its JSON is broken, the check names that file and goes on. It then counts none of that plugin's subagents for Claude Code, since the file may have left them out, and nothing of that plugin for Antigravity, which loads no plugin whose `plugin.json` it cannot use.

For Codex, Packdeck compares only pack hooks whose event names match its Codex list exactly. Even if your Codex settings contain the same `Notification` hook, switching profiles says `Codex has no Notification event` rather than reporting a duplicate. In the Claude Code, Codex, and Grok Build terminal plugins, an approved hook on any documented event (or Grok Build's documented `SubagentEnd` alias) is not displaced by a pack hook on a wrong-case spelling that agent ignores, such as `Pretooluse`, `Posttooluse`, `STOP`, `Permissionrequest`, `Stopcancelled`, or `Subagentend`, whichever the pack declares first, while unknown events stay untouched. Packdeck still refuses to approve a pack hook on lowercase or snake_case event names such as `pre_tool_use` or `post_tool_use`.

For Codex, Packdeck reads the copy of the plugin that Codex installed. If Codex could not install a profile again and its old copy still holds a skill or hook you also have yourself, `--check` lists it, and `--fix` tries the install again.

A hook that starts an installed program is the same hook whether your settings give the program's name, its full path or, on macOS and Linux, a path through a linked folder. Two hooks of your own that start files with different names are two hooks, even when the files are identical, as the ones pyenv writes for its programs are. A copy of your own script therefore counts as the same script only while it keeps its name, while your copy of a pack's script counts as that script under any name. A matcher of `*` counts as no matcher. `--fix` leaves these as they are:

- the same item in two places of your own, such as a hook in both Claude Code's settings and the Grok Build terminal's config
- the same item in two profiles that are on
- a hook that a pack's skill declares, which Claude Code runs beside your own copy while the skill is in use. If the pack has since changed or dropped that hook, `--fix` takes the old one out of the plugin and `--check` says so
- a pack's hook that names the program before its script, such as `node "${CLAUDE_PLUGIN_ROOT}/check.mjs"`, beside a hook of yours that starts the same script directly
- an old plugin copy in Antigravity

For Antigravity, profile hook deduplication compares by Antigravity's own tool names (such as `run_command` for `Bash`) and leaves hooks Packdeck does not write for Antigravity out of Antigravity omissions. If Packdeck recognizes that Antigravity rejects its personal `hooks.json` as a whole — for example because a `Stop`, `SessionStart`, `PreInvocation` or `PostInvocation` entry wraps its command in a `hooks` list, a supported handler uses `type: "http"` or has a missing or invalid `command`, an event list sits at the top level, a group sets a non-boolean `enabled`, or the file has comments, trailing commas or invalid JSON — Packdeck counts none of its hooks in Antigravity duplicate detection and keeps matching approved pack hooks in the profile's Antigravity `hooks.json`. A hook on an event Antigravity ignores, such as `UserPromptSubmit` in its `hooks.json`, is not counted as loaded twice there, even when you add it to the plugin copy by hand. Neither is a hook whose event name Antigravity does not accept as written: its own `hooks.json` takes `PreToolUse` in any letter case but not `pre_tool_use` or `pre-tool-use`, and an Agent Plugins `hooks.json` takes only `PreToolUse` itself. Since such a hook in Antigravity's settings never runs, a profile's plugin keeps a pack's copy of it for Antigravity.

Codex reads its `hooks.json` as a whole, takes an event name only as Codex itself writes it, and runs a hook only inside a group with its own `hooks` list. If Codex cannot parse the file — for example because of comments or a trailing comma, an unknown top-level key such as `$schema`, a known event or group `hooks` set to `null`, a handler with an unsupported `type` such as `http` or missing `type`, or a duplicate field — Codex loads no hook from it, so Packdeck counts none of its hooks as loaded in Codex and keeps matching approved pack hooks in the profile's Codex plugin. In a file Codex accepts, Codex still ignores a hook on an event it does not have, such as `Notification` or `PostToolUseFailure`, under another spelling, such as `pre_tool_use`, or written straight under the event without a group around it, so two such hooks are not counted as loaded twice. Loadout also leaves hooks from a refused Codex `hooks.json` and Codex settings hooks on unsupported or misspelled event names out of its loaded and duplicate counts. A profile's plugin keeps a pack's `PreToolUse` hook for Codex beside the same hook under `pre_tool_use`, written without a group, or inside a `hooks.json` Codex refuses, since otherwise neither would run.

## The Grok Build terminal

The Grok Build terminal is switched natively. When a profile is on, Packdeck copies its plugin to `$GROK_HOME/plugins/<name>/` and lists the name under `[plugins].enabled` in `config.toml`. When the profile is off, the folder goes and the name moves to `[plugins].disabled`. A `pd-*` plugin that is enabled in Claude Code but not active for Grok is also listed in Grok's `[plugins].disabled`, so Grok never falls through to Claude Code's `enabledPlugins`. A skill switched off for Grok is added to `[skills].disabled`. Packdeck never runs `grok plugin install`, `enable` or `disable`.

For native flat entries in `~/.cursor/hooks.json` (entries without a `hooks` list), Grok Build 2.0.15 runs none by default. It runs a native flat entry only when `[features] cursor_hook_entries = true` resolves across Grok's config layers (`managed_config.toml`, `config.toml`, and `requirements.toml`, with system requirements highest), `[compat.cursor]` hooks and managed hook policy allow it, no Grok config or policy layer has malformed TOML, `~/.cursor` and `~/.cursor/hooks.json` are plain paths, the file passes Cursor's whole-file check (positive integer `version`, only Cursor's 20 known hook events, valid entry fields, and literal/alternation `matcher` strings), and the entry is a non-empty command under `preToolUse`. Packdeck's Hooks list, Loadout, duplicate check, and profile plugin deduplication follow the same rule: flat Cursor entries that Grok Build terminal does not run are listed only for the Grok Build desktop app and neither trigger Grok duplicates nor omit matching approved pack hooks from Grok's profile plugins. Nested matcher-group entries in `~/.cursor/hooks.json` on Grok-recognized events remain active in Grok Build terminal regardless of `cursor_hook_entries` unless a Grok config or policy layer has malformed TOML. Environment-only overrides such as `GROK_CURSOR_HOOK_ENTRIES` are outside Packdeck's file-based scan.

In this section Grok means the Grok Build terminal. There are two ways to stop it loading things twice:

- `packdeck setting grok-dedupe smart-omission` is the default. It keeps Grok's Claude Code and `~/.cursor` compatibility on and leaves duplicates out of Grok's profile plugins.
- `packdeck setting grok-dedupe disable-compat` also sets `skills`, `agents` and `hooks` to `false` under `[compat.claude]` and `[compat.cursor]` in `config.toml`. Rules and MCP are not touched, and `packdeck restore` puts the settings back byte for byte.

With Grok's files, Packdeck follows these rules:

- It takes part in Grok only when Grok's home folder exists. If that folder loses its files during a switch, the switch stops and does not set the folder up again. If it was already empty when the switch began and Packdeck had written there, the switch leaves it out and goes on for the other agents.
- It does not touch a plugin folder that it did not publish or that is a link, or a `plugins` folder that links outside Packdeck's folders. It names the folder and does not enable it.
- It replaces or removes a folder it published only while that folder still matches Packdeck's record. A folder you edited by hand is left.
- If it cannot open a folder it published, or something in that folder, each skill or profile switch, All off and Restore name what it could not open. They leave that plugin and its setting in Grok as they are and do everything else. When that keeps Packdeck from checking the place for hooks and tool servers, they say so once. Once it opens, switch again or run Restore again.
- If it cannot open the `plugins` folder itself, it cannot tell which plugins are there. All off, Restore and a skill or profile switch that leaves no profile on then name that folder, leave Grok's plugins and their settings as they are, and say once that it may still hold hooks or tool servers. A skill or profile switch that leaves a profile on stops and changes nothing. So does a profile switch made from a preview or a change set, even one that leaves no profile on.
- In `config.toml` it changes only the items named, in place. Layout, comments, line endings and single-quoted entries stay as they were. If the file writes `[plugins]` or `[skills]` as a dotted key or an inline table, Packdeck does not edit it and the switch stops. Restore puts a list back byte for byte if it is still as Packdeck left it. If the list was edited later, Restore undoes only Packdeck's own items.
- It rereads `config.toml` just before it writes, but an edit that lands in that last moment can still be lost.
- It replaces a folder only once the new copy is complete. The old one is kept aside until the switch's settings are written, and put back if that fails. If the folder holding them closes first, it names the copy it left there, and the next switch or Restore removes that copy once it can be opened.
- It publishes only inside `$GROK_HOME`. A `plugins` link that leads anywhere else is refused, even if it leads into another folder Packdeck writes to. If a hook or tool server is still in a Grok copy after you take back its yes, Packdeck names it, as it does for the other agents.
