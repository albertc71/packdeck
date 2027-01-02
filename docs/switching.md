# How a skill is switched

Packdeck keeps a library under `~/.packdeck`. It packages each profile with local copies of its skill files so agents can install it. It does not edit skill files you already have.

| Where the skill is | How a toggle works |
| --- | --- |
| Claude Code | Updates `skillOverrides` in its settings |
| Infinitary crew | No toggle: the badge shows which copy the crew reads. Infinitary controls its reader under Settings → Intelligence → Global instructions and skills. |
| Codex | Updates `[[skills.config]]` in its settings |
| Antigravity's own folder | Updates `skills.json` |
| Grok Build terminal | Adds the skill's name to `[skills].disabled` in `config.toml` |
| Pi | Adds `-<skill folder>` to `skills` in `~/.pi/agent/settings.json` |
| Harnesses or folders without a safe config switch: Grok Build desktop app, GitHub Copilot CLI, Kimi Code CLI, OpenCode, custom folders, and the shared `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.cursor/skills` and `~/.grok/skills` folders when switched for a harness that cannot do it by settings | Moves eligible skill folders into `~/.packdeck/disabled` and records the move. For a direct link, records and removes only the link. |

Moving a folder switches a skill off for an agent only when no other folder that agent reads holds a skill with the same name. While one does, Packdeck shows the skill as **still on** for that agent and names the folder. Switching the skill back on returns the moved copy.

A library skill reaches your agents inside the plugins of the profiles that hold it. Switching it off also takes it out of every profile that is on, for each agent you switch it off for, because Claude Code's own setting does not reach a skill that a plugin brings, and the entry Packdeck writes for Codex names the library's copy, not the plugin's. The profile still lists the skill, and switching it on puts it back. An agent can keep the skill in [four cases](library.md#an-agent-that-keeps-a-skill), and Packdeck then names that agent and the reason.

A skill is switched only for agents whose folder Packdeck found, as `packdeck harnesses` reports. A file sitting where an agent's folder belongs does not count. If you switch a skill for an agent with no folder, for example with `packdeck skill off <skill> --harness grok` when there is no `~/.grok`, Packdeck refuses and changes nothing. It does not create that agent's settings or move a folder for it, and it names reload steps only for the agents it found. A folder that no found agent reads shows no switch, though you can still switch a folder back on if Packdeck moved it earlier.

Two switches do not need a found agent:

- A skill in a custom folder you added is still switched by moving its folder, since you named that folder yourself.
- A library skill can be switched for every agent even when none is found. Packdeck keeps the switch for every agent but writes it only into the settings of the agents it found, so an agent you install later follows it from the next profile switch. Switching a library skill for one named agent is refused if that agent has no folder or is switched off in Plugins.

Before Packdeck moves a skill or removes its link, it checks that the skill and its parent folders still match the ones it found during the switch. If a folder was replaced, the switch stops. Refresh the list and check the folder before you try again. Packdeck also refuses to move a system skill, a skill inside a linked folder, a folder that contains another skill, or the target of an active skill link. A skill it refuses to move for one of the last three reasons still shows as on for each agent that loads it. **Save current setup** includes it, or names it as left out when it already includes a skill with the same name. Its switch is locked only when no agent can switch it in its own settings, and its panel then says why. Once every skill inside a folder has been switched off, the outer skill can be switched off too, and switching each on again in either order puts both folders back where they were.

A skill is inside a linked folder when a folder on the way to it is a link, such as a link in `~/.cursor/skills` to a shared folder of skills, or a `~/.cursor/skills` that is itself a link. **Turn off all skills**, **Turn off** for several skills and `packdeck pack off` leave such a skill on for the agents that needed the move, name it and the linked folder, and switch the others off. A skill that is itself a link in a plain skills folder can still be switched.

A skill whose folder only links to another skill is locked too, and stays on when you switch several skills off together. You can still switch it off by itself. Packdeck first warns you that links in that folder, and links that lead through it, may not work until you switch the skill on again. In the app, press its switch and choose **Switch off anyway**. With the command, add `--anyway` to `packdeck skill off`, for one skill or several.

When `~/.packdeck` is on another disk than the skill, Packdeck copies the folder there and then removes the original, so it first checks that it can read everything in the folder. If it cannot, the skill stays on for the agents that needed the move. The same happens when something is already at the skill's place in `~/.packdeck/disabled`. The switch still goes through for everything else and names the skill, those agents and what was in the way. If you switch a single skill and nothing could be switched, Packdeck stops with that message instead. A copy that cannot be finished, for example on a full disk, is removed again and the switch is undone.

Turning off all skills, or a skill by a name that both an agent's folder and your library hold, is one switch. So is a skill or a pack that only your library holds, where there is no folder to move. If Packdeck cannot save the switch, for example because an agent's settings file is damaged, it moves the folders back and undoes the settings. The error names any skill that stays switched.

Once the settings are saved, the switch stands. Packdeck then runs [the agent commands it needs](agent-commands.md#when-packdeck-runs-an-agent-command). If one fails or cannot be stopped, the message says that the switch went through, names the skills and gives the step that reloads each agent. It also says when a reload alone does not show the switch:

- Claude Code has not installed the profile's plugin yet, or Codex may still load the copy it saved earlier. Fix the cause, or wait until the command has stopped. Then switch any skill or profile again to repeat the install, and reload the agent after that. If Packdeck answers that it [cannot verify Codex's copy](agent-commands.md#plugins-packdeck-cannot-verify), follow the steps it gives.
- The Grok Build desktop app or Infinitary's crew still loads a skill you switched off from Claude Code's saved copy of the profile. The message gives [the commands that renew that copy](agents.md#grok-builds-two-apps). If a command could not be stopped, wait until it has stopped before you run them.

To see Infinitary crew badges, enable them in Plugins and choose a source in Settings → Agents. **Packdeck switch** assumes that Infinitary's switch is on and does not run Infinitary. **Ask Infinitary** reads that one setting with the local `infinitary-axi` command. If the command cannot answer, the badge shows that the switch is unknown. Ask Infinitary cannot answer on Windows, so use **Packdeck switch** there. The crew ignores individual agents' skill settings. After a folder moves, another copy of the skill can take over, and you need to start a new Infinitary task to pick up the change. Project skills and organization policy can override this home view.

When Packdeck edits a settings file, it backs the file up before the first change, changes only its own entries and rereads the file just before writing. It keeps Windows line endings in Claude Code and Codex settings.

If Packdeck stops or an agent's folder loses its files during a switch, a hidden settings copy or change-set backup can go with them. Packdeck records ownership before exposing either copy. The next switch or Restore removes the abandoned copy when it returns and still matches the record, even after Packdeck restarts. If the folder loses its files or both saving that first record and immediate cleanup fail before Packdeck can record its private staging folder or empty file, that empty hidden `.packdeck-settings-*` folder or 0-byte file can remain rather than being removed without an ownership record; it holds no settings bytes and no agent reads it. If someone edits a copy or another file takes its name, Packdeck keeps and names that file. A rollback that still needs an absent backup waits for it rather than treating another file as the backup.

## Installed plugins

You may already have a pack installed as a plugin in Claude Code, Codex or Antigravity. Packdeck switches that installed plugin when a profile holds the pack as a whole, even beside other members. The installed plugin is on only when a profile that holds only that pack is on, however many times the profile lists it whole.

`single-skill-switch` is off by default, so a profile that holds single skills from the pack does not switch the installed plugin. If you turn it on with `packdeck setting single-skill-switch on`, an installed plugin stays off once any profile holds a skill from that pack, unless a profile that holds only that pack is on. `status` shows the setting. If Packdeck cannot open an agent's folder or a folder of subagents, or finds an agent folder it wrote in empty, or a linked Grok folder it wrote in missing, `packdeck setting single-skill-switch` (and the toggle in Settings) saves the setting, updates the other agents, keeps its record of what it wrote in the unavailable folder and names it; once the folder is available again, your next profile switch brings it up to date (including releasing an installed plugin once the setting is off).

Turning the setting off restores the previous installed-plugin setting in Claude Code, Codex and Antigravity when no whole-pack profile still manages it. Removing a profile member also restores it when no profile still switches the pack. A setting that changed since Packdeck wrote it, or whose record from an earlier version does not name the value Packdeck last wrote (such as an older Codex takeover record), is left alone and named in the switch notice for both turning the setting off and removing a profile member.

Packdeck turns plugins on and off in Claude Code through its settings only. It asks Claude Code to install a profile's plugin only when that profile [needs it](agent-commands.md#when-packdeck-runs-an-agent-command), so most switches run no command. It does not run Antigravity commands.

For Codex, Packdeck installs enabled profile plugins from its local marketplace, also only when they need it, and switches them in Codex settings. `packdeck restore` also uninstalls the Codex profile plugins this Packdeck library installed, and the Claude Code ones it recorded. Restoring Codex installs requires agent commands; for Claude Code, Restore without them names the commands to run instead.

For the Grok Build terminal, Packdeck publishes each switched-on profile plugin to `$GROK_HOME/plugins/` and enables it in `config.toml` itself (see [Agents and folders](agents.md#the-grok-build-terminal)). It does not remove any Grok plugins installed by an earlier version.

## Reload steps

Packdeck shows reload or new-session steps, only for the agents affected, when you:

- turn a profile on or off
- add a skill to a profile that is on
- remove a profile member
- switch a skill
- set `single-skill-switch`
- restore settings or undo a change in History

The desktop panel keeps one step per affected agent until you dismiss the notice, and later changes add any newly affected agents. Refresh, Scan and changes that need no reload leave the pending steps in place.
