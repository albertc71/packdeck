# Homes

Packdeck follows `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and `GROK_HOME` when set, and otherwise uses the agents' default folders. For those three agents, Packdeck finds skills in the selected home's `skills` folder unless you set a skills override. It also follows `GEMINI_CLI_HOME`, the folder that holds Gemini CLI's `.gemini` folder.

These variables point Packdeck at other folders:

| Kind | Variables |
| --- | --- |
| Homes | `PACKDECK_HOME`, `PACKDECK_CLAUDE_HOME`, `PACKDECK_CODEX_HOME`, `PACKDECK_GEMINI_HOME`, `PACKDECK_GEMINI_CLI_HOME`, `PACKDECK_GROK_HOME`, `PACKDECK_PI_HOME` |
| Skills folders | `PACKDECK_CLAUDE_SKILLS`, `PACKDECK_AGENTS_SKILLS`, `PACKDECK_GROK_SKILLS`, `PACKDECK_CODEX_SKILLS`, `PACKDECK_GEMINI_SKILLS`, `PACKDECK_CURSOR_SKILLS`, `PACKDECK_CURSOR_SYSTEM_SKILLS`, `PACKDECK_PI_SKILLS`, `PACKDECK_COPILOT_SKILLS`, `PACKDECK_KIMI_SKILLS`, `PACKDECK_KIMI_CODE_SKILLS`, `PACKDECK_OPENCODE_SKILLS` |
| Accounts | `PACKDECK_ACCOUNTS_HOME` |

Some of these have rules of their own:

- Packdeck changes the home passed to Claude Code commands only when you set `PACKDECK_CLAUDE_HOME`.
- The only Codex commands Packdeck runs are plugin install and removal. They always run with `CODEX_HOME` set to the Codex home whose settings Packdeck wrote, as that home resolves, whether or not `PACKDECK_CODEX_HOME` is set.
- `PACKDECK_GEMINI_HOME` redirects Packdeck's Antigravity settings edits. Packdeck does not run `agy` for plugin changes, so existing copies may remain active.
- `PACKDECK_GEMINI_CLI_HOME` names Gemini CLI's `.gemini` folder itself, whose `settings.json` receives translated MCP servers. Without it, Packdeck uses `.gemini` in `GEMINI_CLI_HOME` or your home folder.
- `PACKDECK_GROK_HOME` (or `GROK_HOME`) selects the Grok home. Packdeck scans its `skills` folder, puts the profile plugins in its `plugins` folder and edits its `config.toml`.
- `PACKDECK_PI_HOME` (or `PI_CODING_AGENT_DIR`) selects Pi's agent folder.

Extra folders you add in Settings are stored in `customSkillRoots` and scanned alongside the built-in harness folders. Set `PACKDECK_REGISTER_CLI=0` to apply settings without invoking the agents.

The `packdeck` command keeps Node's compiled code in `compile-cache` under the Packdeck home so it starts sooner. You can delete that folder, and the next command makes it again.

## Command time limits

Packdeck stops a command after five minutes and reports it as a failure. This covers each `git` command it runs to add a GitHub pack, and each `claude` or `codex` plugin command it runs when it applies or restores settings.

Set `PACKDECK_COMMAND_TIMEOUT_MS` to a whole number of milliseconds above zero to change the limit. Any other value stops Packdeck with an error before it does anything. `packdeck stage import` keeps its own two-minute limit for its git commands.

[Agent commands and Codex plugins](agent-commands.md) explains when Packdeck runs these commands, how it holds and stops them, and when a Codex plugin counts as Packdeck's.
