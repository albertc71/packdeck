# Packdeck

Packdeck switches skill and plugin profiles on this computer for Claude Code, Codex, Antigravity and Grok Build. Profiles stack: each has its own on/off switch, and a profile can mix single skills from different authors or hold a whole pack.

This is the engine and the `packdeck` command. The Orca panel and the desktop window are separate pieces.

Packdeck keeps a library under `~/.packdeck`. It packages each profile with local copies of its skill files so agents can install it. It does not edit skill files you already have. It backs up each settings file before the first change, changes only its own entries, and re-reads each file just before writing. Packdeck keeps Windows line endings when it edits Claude Code and Codex settings. `packdeck restore` puts those entries back.

## Commands

```text
packdeck add <github-link-or-folder> [--skills <folder>]
packdeck list
packdeck scan
packdeck profile create <name>
packdeck profile add <name> --pack <pack> [--skill <skill>]
packdeck on <name>
packdeck off <name>
packdeck skill on <skill> [--pack <pack>]
packdeck skill off <skill> [--pack <pack>]
packdeck read --pack <pack> --skill <skill> [--file <path>]
packdeck status
packdeck setting single-skill-switch on
packdeck setting single-skill-switch off
packdeck fingerprint
packdeck restore
```

`--json` prints the same result as JSON. After turning a profile on or off, adding a skill to a profile that is on, switching a skill, or setting `single-skill-switch`, Packdeck says when each agent needs a reload or a new session.

`--skills` limits an add to named folders inside the pack. Repeat it for more than one folder. A link to a folder reads that folder, and a link to a skill file reads the folder that holds it. A link to a commit or a branch reads that version. Adding the same pack from a different branch is refused. Adding the same pack again with `--skills` reads those folders from the copy already on this computer, and refuses if a profile still holds a skill those folders drop. A profile cannot hold two skills with the same name. If two profiles that are on hold the same name, `status` names both profiles.

## Homes

Packdeck follows `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and `GROK_HOME` when set, and otherwise uses the agents' default folders. For those three agents, Packdeck finds skills in the selected home's `skills` folder unless you set a skills override. These variables point Packdeck at other folders:

- `PACKDECK_HOME`
- `PACKDECK_CLAUDE_HOME`
- `PACKDECK_CODEX_HOME`
- `PACKDECK_GEMINI_HOME`
- `PACKDECK_GROK_HOME`
- `PACKDECK_CLAUDE_SKILLS`
- `PACKDECK_AGENTS_SKILLS`
- `PACKDECK_GROK_SKILLS`
- `PACKDECK_CODEX_SKILLS`
- `PACKDECK_GEMINI_SKILLS`

Packdeck changes the home passed to Claude Code, Codex, or Grok Build commands only when you set the matching `PACKDECK_*_HOME` override. `PACKDECK_GEMINI_HOME` redirects Packdeck’s Antigravity settings edits, not the `agy` executable’s home. Use `PACKDECK_REGISTER_CLI=0` to apply settings without invoking the agents.

Packdeck switches an installed plugin in Claude Code, Codex, and Antigravity when a profile holds that pack as a whole pack, even beside other members. The installed plugin is on only when a profile that holds only that pack is on. `single-skill-switch` is off by default, so a profile that holds single skills from the pack does not switch the installed plugin. `packdeck setting single-skill-switch on` turns it on: an installed plugin stays off once any profile holds a skill from that pack, unless a profile that holds only that pack is on. `status` shows the setting. Turning it off restores the previous installed-plugin setting in Claude Code, Codex, and Antigravity when no whole-pack profile still manages it; a JSON setting changed since Packdeck wrote it is left alone. Turning a profile on or off, adding a skill to a profile that is on, switching a skill, and setting `single-skill-switch` also ask Claude Code, Antigravity, and Grok Build to enable or disable plugins. For Codex, Packdeck installs enabled profile plugins from its local marketplace and switches them in Codex settings. `packdeck restore` also uninstalls the Codex profile plugins this Packdeck library installed. Grok Build reuses profile plugins it already installed from this Packdeck library instead of reinstalling them on every switch. Restoring Codex installs requires agent commands.
