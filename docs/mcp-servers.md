# Translate one MCP server for several agents

In the desktop app, open an active installed tool server and choose **Copy to another agent** to copy it to one other installed supported agent without writing a JSON spec by hand. The dialog names values it leaves out (such as plain environment or header values), settings it does not copy (such as starting folder, timeouts, off/on state, and custom headers), and any address path part, query parameter, or argument that looks like a key before you confirm. It keeps same-name environment variable references (`${NAME}`, `${env:NAME}`, `{env:NAME}`, and `$NAME` from Gemini CLI only; other agents treat `$NAME` as a plain value and leave it out), skips agents that cannot hold them (Antigravity), and refuses legacy event-stream servers, credential URLs, credential flags, duplicate keys, switched-off servers, script launchers, and unpermitted package runners. Confirming writes only if the source entry and destination file still match the preview, and records the write in `~/.packdeck/translated-mcp.json` so Restore takes it back with Packdeck's other changes in the scope you choose: **All agents**, or only the agent you copied it to. If another agent reads the same settings file, only **All agents** takes it back.

From the command line, save one JSON spec, for example `linear.json`:

```json
{"name":"linear","transport":"http","url":"https://mcp.linear.app/mcp"}
```

1. Run `packdeck mcp translate linear.json`. Read each destination and the entry it would get, the tools Packdeck would leave alone, and the preview's SHA-256. Add `--json` for machine-readable output.
2. Run `packdeck mcp translate linear.json --apply` in a terminal. Add `--hash <preview-sha256>` to insist on the earlier preview. Read what will be written and type `yes`. Packdeck refuses to apply from a pipe or if the reviewed bytes changed.
3. Start new agent sessions to load the entries. Use `packdeck mcp list` to inspect them, or `packdeck restore` to remove Packdeck's entries. Restore puts back the original settings bytes if nothing else changed, keeps your other edits, and names any translated entry it cannot match to its journal.

Packdeck can write to these agents when it detects them:

- Claude Code (`.claude.json`)
- Codex and the Grok Build terminal (`config.toml`)
- Antigravity (`mcp_config.json`)
- OpenCode (`opencode.jsonc` or `opencode.json`)
- Gemini CLI (`.gemini/settings.json`, separate from Antigravity)

Packdeck does not write settings for a tool you do not have, or replace an entry with the same name. It never launches a server or signs in to an agent.

For a local server, use `transport: "stdio"` with `command` (an installed native executable), optional `args` and optional `envVars` (an array of variable names). Packdeck refuses shell wrappers and script files, so import script-based MCP servers as a pack instead. Native package runners still need the package-runner setting and a pinned invocation. Settings keep a runner's own name, such as `bunx`, and Packdeck writes it only when that name leads to the runner's own program.

For Streamable HTTP, use `transport: "http"`, `url` and, if you need it, `bearerTokenEnvVar` (the name of a variable for a static bearer token). Use HTTPS except for unauthenticated loopback.

Do not put keys in a URL, command, argument or JSON field. Packdeck never reads the values of the variables you name. If an agent has no supported way to refer to them, the preview skips that agent. It does not copy the values or drop the authentication.

To inspect an [Agent Plugins](https://agent-plugins.org/specification) folder, use `packdeck add <folder>` and `packdeck parts`, or import it into the desktop library. Packdeck recognises the 1.0 and 1.1 layout, with `plugin.json`, `mcp.json` and `skills/` at the root. It lists the servers in `mcp.json` separately for approval, and asks for a new yes when that file changes, even if the parsed entry is the same. Entries that need unsupported root substitutions, working directories or unsafe launches stay refused. Packdeck does not install native plugins or implement the standard's hook or plugin data runtime.
