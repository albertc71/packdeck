# Restoring your settings

`packdeck restore` without a scope (**All agents**) puts your agents' settings back. It starts by withdrawing every [local code plugin](plugins.md#local-code-plugins) permission. If that fails, it still tries to repair your settings and reports the failure.

Before anything changes, you can see what it would do. **Restore agent settings** in the desktop app, and `packdeck restore --dry-run`, list your profiles it turns off, the folders and files it puts back, the settings entries it removes or puts back, the hooks and tool servers it removes, your refusals of them that it forgets, the generated plugins of deleted or renamed profiles it takes away, and what it leaves as it is, with the reason. Use the **Restore scope** selector in the dialog, or pass `--agent <id>` (to revert only one agent's settings, copies and stashes) or `--switched-off` (to return quarantined and stashed skills, hooks, commands, subagents and MCP servers without turning off profiles, clearing approvals or forgetting refusals). Both narrower scopes keep your profiles, approvals, refusals and local code permissions. A folder shared by several agents returns only with **Return switched-off items** or **All agents**. Restore names the selected agents’ copies that still hold a hook or tool server after it runs; **Return switched-off items** does not inspect plugin copies. Listing changes nothing. The window's action button, and `packdeck restore --hash <sha256>` (with the same `--agent` or `--switched-off` flag) using the value `--dry-run` showed, restore only while that list and scope still hold. Otherwise Restore puts nothing back and says the list has changed, naming anything it had already done: taking back your permission for local code views (for a full Restore only), or finishing an interrupted plugin write. `--json` gives the list, scope, agents with changes, untouched summary, and hash as data.

The list is made by running Restore's own steps without their writes, so it can name only what Packdeck can read at that moment. An edit that lands while Restore is already writing is not caught by the list; Restore still rereads each settings file just before it writes it.

In your settings files, it:

- puts Packdeck's entries back, and reports any Codex skill entries it could not verify and left in place for a later retry
- removes a settings file Packdeck created if nothing but Packdeck's entries is in it
- puts back the exact bytes of a settings file that held nothing, only whitespace or `{}`, if nothing else is in it now
- keeps the original spacing and line endings of empty `enabledPlugins` and `skillOverrides` objects beside other Claude Code settings, if only Packdeck has edited them
- puts back [settings switches made through a plugin](plugins.md#settings-switches) where the entry still holds what Packdeck wrote, and names the rest

It brings back what Packdeck moved or stashed:

- folders and links quarantined in `~/.packdeck/disabled` (skills, hooks, agents and commands)
- inline hooks stashed in `~/.packdeck/disabled-hooks.json`
- installed MCP server entries stashed or disabled in `~/.packdeck/disabled-mcp.json`

`~/.packdeck/disabled/entities.json` records where each hook, agent and command file it moved belongs. If that file is damaged, Restore still does everything else in the scope you chose. It names the file and what is wrong with it, and leaves the record and the moved files as they are. Fix the file or put back a working copy, then run Restore again. If only some of its entries are damaged, the files of the others go back and Restore names the entries to fix.

When Restore puts back an MCP server entry, it keeps your unrelated edits elsewhere in the config file. If the entry itself was changed, removed or replaced by hand, or its flag was changed, Restore reports the conflict and leaves both the entry and its stash in place.

Only **All agents** also:

- turns saved profiles off
- takes back every yes for hooks and tool servers, and removes them from the generated plugins it can verify (see [Plugin parts](plugin-parts.md#in-short))
- removes the generated plugin of each profile you deleted or renamed, if it still matches what Packdeck wrote, and names it if it does not

For **All agents** or the agent you choose, Restore:
- releases individual switches that changed agent settings, but keeps your local enablement choices for saved Create copies
- uninstalls the Codex profile plugins this Packdeck library installed (see [Installed plugins](switching.md#installed-plugins))
- takes its own lines out of each Codex profile file it wrote to [open an agent with one profile](commands.md#open-an-agent-with-one-profile), and removes the file if nothing else is in it
- uninstalls the Claude Code profile plugins it has on record for the Claude home it uses now, with Claude Code's own command, and keeps what they saved. It leaves the others and names each one Claude Code still lists, with the command that removes it (see [When Restore uninstalls a Claude Code plugin](agent-commands.md#when-restore-uninstalls-a-claude-code-plugin))
- takes Packdeck's own marketplace out of the list Claude Code keeps in `plugins/known_marketplaces.json`. It leaves an entry named `packdeck` that points to another folder. It also leaves Packdeck's own entry if `settings.json` named the same folder before Packdeck changed it, because Claude Code would add it again. It names each entry it leaves, with the command that removes it: `claude plugin marketplace remove packdeck`. That command also uninstalls that marketplace's plugins and deletes what they saved. If only `settings.json` names the folder, it tells you which line to take out. If it cannot read one of the files, it names the file for you to repair.
- removes each MCP server entry that `packdeck mcp translate` wrote, as recorded in `~/.packdeck/translated-mcp.json`. If nothing else changed, it puts back the settings file's earlier bytes or removes the file it created. If you changed something else, it removes only its own entry. If you changed the entry by hand, it keeps it and names it.
- takes away each Grok plugin folder Packdeck published, if it still matches what Packdeck left there, and puts `config.toml` back

If an earlier Packdeck version recorded Grok plugin paths in `config.toml`, Restore refuses and changes no settings, because those entries cannot be undone safely.
