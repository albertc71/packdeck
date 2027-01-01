# Packdeck

![Packdeck: switch your coding agents' skills on and off in profiles](docs/media/banner.png)

Packdeck manages the skills and plugins of AI coding agents such as Claude Code, Codex and Antigravity on your own computer. You group skills into profiles and switch each group on or off in one go. Packdeck also lists every skill you already have, and one command puts your agents' settings back.

## See it

https://github.com/user-attachments/assets/53f14bc1-fff9-40a3-ae85-5eb54a3e01d2

There are screenshots of the main features under [What it does](#what-it-does).

## Requirements

- Windows, macOS or Linux
- Only to [run from source](#run-from-source): [Node.js](https://nodejs.org/) 22.18 or newer, which runs Packdeck's TypeScript files directly, and the npm that comes with it. On a Windows PC that limits PowerShell, use Node.js 26.1 or newer; [Windows PCs that limit PowerShell](docs/agent-commands.md#windows-pcs-that-limit-powershell) says why
- [Git](https://git-scm.com/)

## Quick start

Download the desktop app from the [latest release](https://github.com/albertc71/packdeck/releases/latest) on GitHub:

- **Windows x64:** `Packdeck-Setup-<version>.exe` installs it, and `Packdeck-<version>-win.zip` runs without installing. See [Windows x64 downloads](#windows-x64-downloads).
- **Mac with Apple silicon:** `Packdeck-<version>-arm64.dmg`. See [Install the app on a Mac](#install-the-app-on-a-mac).
- **Linux x64:** `packdeck-desktop_<version>_amd64.deb` for Debian and Ubuntu, or `Packdeck-<version>.AppImage`. The release notes say what each needs.

To get the `packdeck` command with one of these downloads, without Node.js or a clone of this repository, open **Settings → Advanced → Command line** in the app and press **Install command**. It installs or removes a small `packdeck` launcher for your user account, which runs the desktop app in its headless `--cli` mode. On Windows it also adds the launcher's folder to your user PATH; new terminals are sure to find it once you sign in to Windows again. On macOS and Linux the app shows the line to add if that folder is not on your PATH. Electron's `runAsNode` fuse stays off. [The packdeck command](#the-packdeck-command) lists what to run next; skip its two `npm` lines, which are for a clone.

The Microsoft Store package for Windows 11 brings the `packdeck` command with it, so it has no setup under Command line and leaves your PATH alone. [The Microsoft Store package](docs/windows-store.md) says what else differs.

### Run from source

Use this on a system with no download, such as a Mac with an Intel chip, or to work on Packdeck. Get the source:

```text
git clone https://github.com/albertc71/packdeck.git
cd packdeck
```

#### The packdeck command

```text
npm ci --omit=dev                           # installs the SVG and TOML readers for the command
npm link                                    # puts the packdeck command on your PATH
packdeck scan                               # lists the skills your agents already have
packdeck add <github-link-or-folder>        # adds a pack of skills and prints its id
packdeck profile create <profile>
packdeck profile add <profile> --pack <id>
packdeck on <profile>                       # switches the profile's skills on
packdeck restore --dry-run                  # lists what restore would do, and changes nothing
packdeck restore --agent <id> --dry-run     # lists what restoring one agent would do
packdeck restore --switched-off --dry-run   # lists switched-off items to return
packdeck restore                            # restores agent settings; reports entries it could not verify
```

If you ran `npm link` in an earlier copy, run it again so the command starts faster.

#### The desktop app

```text
cd desktop
npm install
npm start
```

The app and the command share one library, so a profile you make in one shows up in the other. [desktop/README.md](desktop/README.md) explains how to build the installers and the Windows ZIP.

### Windows x64 downloads

Use the NSIS installer, or extract the whole of `Packdeck-<version>-win.zip` to a folder and open `Packdeck.exe` there without installing. Keep the other files beside the executable. You need not install Node.js for either; releases after 0.3.0 carry Node.js's own signed `node.exe`, which runs agent commands. The ZIP uses the same user-profile data, `~/.packdeck` library and agent settings as the installed app, so your data does not travel with it. Unsigned builds can trigger SmartScreen warnings, and Smart App Control can block them.

The release workflow also builds an unsigned [Microsoft Store package](docs/windows-store.md) for Windows 11. It is for the Store to sign, not for installing by hand.

### Install the app on a Mac

A release with a Mac download has `Packdeck-<version>-arm64.dmg`, for Macs with Apple silicon, and its SHA-256 in `SHA256SUMS`. Releases up to 0.2.0 have none.

1. Download both files from the [releases page](https://github.com/albertc71/packdeck/releases).
2. In Terminal, in the folder that holds them, run `shasum -a 256 --check --ignore-missing SHA256SUMS`. Go on only if it prints `OK` for the disk image.
3. Open the disk image and drag **Packdeck** to **Applications**.

The app is not signed with an Apple Developer ID or notarized, so macOS blocks it the first time. To let it open:

1. Open Packdeck from Applications. macOS warns that it was not opened. Click **Done**, not **Move to Bin** (**Move to Trash** on some Macs). Done only closes the warning; the app does not open yet.
2. Choose Apple menu > **System Settings**, click **Privacy & Security** and go to **Security**.
3. Click **Open Anyway**. The button stays for about an hour after you try to open the app.
4. If macOS warns you again, confirm that you want to open the app. Then enter your login password and click **OK**. Packdeck opens, and from then on it opens like any other app.

Apple explains this in [Open a Mac app from an unknown developer](https://support.apple.com/guide/mac-help/open-a-mac-app-from-an-unknown-developer-mh40616/mac). A Mac managed by an organisation may not allow it.

Local code views stay off on macOS. [Local code plugins](docs/plugins.md#local-code-plugins) can be approved only in the Linux x64 desktop app.

## What it does

The screenshots show the desktop app with sample skills, profiles and packs in a scratch home folder.

### The Library

Skills, hooks, subagents, tool servers (MCP) and supported custom commands all live in one list, with one search box and one **View** button. A button at the top for each type you have moves between Skills, Hooks, Subagents, Tool servers, Commands, Plugins and Instructions. Skills and Hooks are always there. Subagents, Tool servers and Commands also stay while a pack file for them could not be read, Tool servers stays while Packdeck cannot read its record of the servers it switched off, and Plugins and Instructions each stay while Packdeck finds none but could not read everything. A dot on a type means something in it waits for your yes, or a pack file for that type could not be read.

Each row shows a name, one line about it, the agents that use it and one switch. Press a row to open everything else in a panel beside the list.

**View** holds the rest:

- **List** or **Tiles**, or **Who has what**, a grid of what each agent has.
- **Only what is on**, **Group by agent or pack**, and **Filter by tag…**, which also filters by agent, source and status.
- **Select several**, **Refresh** and **Turn off all skills**.

To see tags and sources on every row and a count on every type, turn on **Show details** in Settings. If an agent would load the same item twice, or one copy shadows another, Home says so under **Needs you**. Its duplicate details offer **Deduplicate** only if Packdeck can remove or change at least one of the duplicates it lists.

<img src="docs/media/screenshot-skills-hub.png" alt="The Library as one list of skills, each with its agents and a switch" width="760">

If Packdeck cannot read an agent’s settings or Claude Code’s `plugins/installed_plugins.json`, Library names the file and keeps the skills, hooks and other entries it can read. If Packdeck cannot tell whether an agent has a skill turned on, it locks that agent’s skill switch. After fixing the file, choose **Refresh** under **View** to check it again.

Some types have rules of their own:

- **Skills:** A skill's panel offers **Deduplicate** only when it can remove a duplicate load from the warning shown, by regenerating or disabling a Packdeck profile plugin or applying a pending `disable-compat` setting for the Grok Build terminal. Warnings about folders of your own, two separate profiles, a Grok Build terminal plugin folder edited by hand, an active Antigravity copy, or a Codex cached copy while agent commands are off stay without the button when no other shown load can be removed, until you change those copies or settings. If Packdeck cannot read an installed skill's `SKILL.md`, it names the file, locks that skill's switch and lists everything else as usual. `packdeck scan` names the file too. The Library also names each skill folder Packdeck cannot open, because any skill inside it is missing from the list. While a folder inside a skill's own folder, or one linked from there, is closed, Packdeck does not move that skill's folder. The skill stays on for each agent that only a move would switch off, and Packdeck names the closed folder as the reason. If it cannot open an agent's own folder, such as `~/.claude`, the Library names that folder whichever type you look at and still lists the other agents, and the sidebar counts the agent as one it can't open. Switches of skills, hooks, tool servers, subagents, slash commands and profiles, changes to a profile, change sets, Undo, All off and Restore still work for the other agents too. They change nothing in that folder, name it and keep Packdeck's record of what it wrote there, so switch or restore again once you can open it. `packdeck dedupe --fix` does the same. If an agent's own folder closes while a switch is writing, Packdeck undoes the switch for the other agents and names each file it had to leave in that folder; once you can open it, switch again or run Restore. A change set, such as the first switch the app previews for you, is undone for the other agents in the same way, and once the folder opens Packdeck finishes there by itself before your next change. Until then the other agents go on in the same way if that folder is gone or another one stands in its place, and Packdeck names the file to move if the folder will not come back. An agent's own folder that is empty, although Packdeck wrote in it or moved something out of it, is left alone and named in the same way, since a drive that dropped out can leave it so. Home then leaves that agent out of its counts, as it does one it can't open, and the sidebar counts its folder as empty. Once its files are back, the agent counts again; switch or restore again. If you emptied it yourself, put any file in it and Packdeck uses it again. Restore also leaves alone and names one that is missing, such as a folder on a drive that is out or a link to one. Once the folder is back, restore again. If you removed it yourself, make it again with any file in it, then restore again. If an agent's own folder loses its files during a switch, before Packdeck wrote the agent's settings there, the switch stops, names the folder and does not set it up again. The other agents stay as they were, so switch again once the files are back. If a settings file Packdeck was preparing went away with them, the next switch or Restore removes that hidden copy once it is back in the original folder and still matches Packdeck's record (an empty private staging folder or 0-byte file created before the first ownership record can save stays untouched rather than being removed without a record). The Library also names a closed subagent folder, such as `~/.claude/agents` or a folder inside it, whichever type you look at, and still lists everything else. It stops none of these either: they go on outside it and name it. Packdeck refuses what needs the folder itself, such as switching a hook kept in it, or Undo of a change set that moved a skill into it, and names the folder then too. A closed folder of hooks or commands, such as `~/.grok/hooks` or `~/.claude/commands`, is named whichever type you look at in the same way. So is Grok Build's plugins folder, `~/.grok/plugins`, when Packdeck cannot look in it for a profile's plugin. Until you can open it again, Packdeck may refuse to switch skills, hooks and profiles. Antigravity's `~/.gemini/config/plugins` and Codex's `~/.codex/plugins`, with its `cache` and `cache/packdeck`, are named as well when a profile's plugin that the agent loads may lie in them. Every switch, Deduplicate, `packdeck dedupe --fix`, All off and Restore still work beside Antigravity's closed folder, and beside Codex's closed folder on Restore or with agent commands off, naming each closed folder once in plain words and changing nothing in it (with agent commands on, switches still refuse beside Codex's closed folder as described in [Agent commands](docs/agent-commands.md#plugins-packdeck-cannot-verify)). The folder of one profile's plugin that an agent loads, such as `~/.grok/plugins/pd-daily` or `~/.gemini/config/plugins/pd-daily`, is named too when Packdeck cannot check what is in it. While `~/.grok/plugins` or the folder of a profile's plugin in Grok Build's or Antigravity's plugins folder is closed, `packdeck dedupe` and Deduplicate name it and stop before they change anything. The same goes for a folder in Antigravity's copy, such as `.antigravity-plugin`, that Packdeck cannot open or list to tell which manifest Antigravity follows. Beside a closed copy in Packdeck's own folder or in Codex's, one that Antigravity keeps for a renamed or deleted profile, or a closed folder above Codex's or Antigravity's copy, Deduplicate goes on. `packdeck dedupe` warns once about the closed folder. Even with no known plugin to check, it warns if it cannot list Antigravity's plugins folder to look for copies left by former profiles. It also goes on when only a folder of skills or subagents that an agent reads inside a copy is closed, such as `~/.grok/plugins/pd-daily/skills`. Packdeck cannot check what the agent loads from there, so `packdeck dedupe`, Deduplicate and the Library name that folder. A hook switch can stop at a closed folder in Packdeck's own copy, and names it.
- **Hooks:** A hook's panel offers **Deduplicate** only when rebuilding a profile plugin can prevent a repeat run of that hook, by leaving out a copy or putting it on standby. If two copies come from your own settings, the warning stays until you switch one off or edit your settings. [Claude Code mods](#claude-code-mods) are listed here too, without a switch.
- **Subagents:** A subagent's panel offers **Deduplicate** only when it can clear or change the warning shown. That happens when you chose `disable-compat` for the Grok Build terminal and Packdeck has not yet written it to Grok's config, so the Grok Build terminal still reads the subagents of Grok Build desktop (formerly Cursor). No panel offers the button while Packdeck can tell that the whole fix would stop, such as at a link in the folder of plugins it generates, a profile's plugin folder it cannot open, or an agent settings file it cannot read or write. Any other warning is about files of your own, or [an old plugin copy in Antigravity](docs/plugin-parts.md#antigravity-copies), and stays until you switch one off, edit it or remove the copy.
- **Tool servers:** Packdeck scans installed MCP servers without running them and redacts what it displays. It can switch them off and on again, and keeps a private record of which entries are its own. MCP servers from your library need your yes first, either in the server's panel or with `packdeck parts allow`. The approval is tied to a hash of what you reviewed.
- **Commands:** Packdeck manages custom Markdown commands for Claude Code, the Grok Build terminal, the Grok Build desktop app and OpenCode, plus Pi prompt templates. It flags duplicates and names that collide with a skill. Switching an installed command off moves it to quarantine, and switching it on brings it back. A saved profile that holds a command keeps it while the command is switched off, and after Restore. While that profile is on, agents still get the command from it, and the switch names the profile. If Packdeck cannot use the file it moved, for example because the file was edited since or a folder or link has taken its old place, the profile goes without the command, and the switch or Restore says that the command is switched off and why. If an earlier version of Packdeck already dropped the command from the profile, Restore says so, and the next skill or profile switch after it adds the command back. Codex no longer loads its old custom prompt files, so they are not listed here. Packdeck leaves those files alone, and Restore can still recover copies that an earlier version quarantined.
- **Plugins:** This list is read-only. It shows the native plugins in Claude Code, Codex, the Grok Build terminal and Antigravity, showing whether each is on, the parts it contributes, its MCP server names and any overlap with your Packdeck profiles. Server names come from the local declarations the agent uses for that plugin format, not from files meant for a different agent. For an Antigravity plugin that declares the Agent Plugins format, Packdeck shows the portable `mcp.json` as Antigravity’s validator does; it cannot tell whether Antigravity’s session setting selects the native `mcp_config.json` instead. A plugin’s [Claude Code mods](#claude-code-mods) are named as mods, not counted as hooks. The Grok Build terminal leaves user plugins off by default. It matches the `[plugins]` lists in `config.toml` by the plugin’s name (usually from its manifest) or full `user/<hash>/<name>` ID. Before `[claude_compat].imported` is true, a name missing from both lists also takes its setting from `enabledPlugins` in `~/.claude/settings.json`. An explicit Grok name replaces that fallback, but an ID alone does not. A matching disable wins over an enable. Packdeck shows **Unknown** when it cannot tell which copy would load, including when a setting depends on an environment variable it does not read. Antigravity loads a plugin folder only when it accepts the manifest inside. Packdeck shows any other folder as **Off**, along with a plugin whose own manifest starts it disabled until you enable it and every further folder with the same plugin name, and **Details** says why. An Antigravity entry with no matching folder is **Off**, even if enabled, and keeps its missing-folder warning. If Packdeck cannot check that folder, such as when it skips a link outside `plugins/`, the entry is **Unknown** unless the settings turn it off. If Packdeck cannot read an Antigravity manifest, it shows **Unknown**. Antigravity takes an entry in the `plugins` section of its `config.json` only as an object whose `enabled` is `true`, `false`, `null` or left out. One entry with any other value, such as a bare `false`, makes Antigravity ignore every plugin setting. So does repeating `plugins`, a plugin ID, or an entry’s `enabled` key, even with different JSON escapes. This can also happen outside `plugins`: agy 1.6.6 ignores the settings if `userSettings` or its `permissionPreset` key appears twice, but accepts repeated unknown fields. Packdeck shows how each plugin loads without those settings and names the entry or repeated key to correct. If Packdeck cannot open an agent's plugins folder, the list and `packdeck native-plugins` name the folder, explain why and still list the plugins Packdeck can read. Once the folder opens again, choose **Refresh** under **View** or rerun the command. If Packdeck cannot open a plugin's folder or a folder inside it, such as `commands`, `agents`, `skills` or `hooks`, the list names that folder and still shows the rest of the plugin's parts. The list and `packdeck native-plugins` name linked settings files they cannot read and explain why. When an agent's settings file or Claude Code's `plugins/installed_plugins.json` cannot be read, they note that the list may be incomplete instead of saying no plugins were found or that an enabled plugin has no entry, and installed plugins whose agent settings file could not be read are marked unknown instead of on or off. The scan never runs an install CLI.
- **Instructions:** Also read-only. It shows your global instruction files and modular rules with their size in bytes and tokens, and compares them side by side to show where they have drifted apart.

When a generated plugin copy, a file or folder inside it, or a plain folder above it is closed during a copy or ownership check, profile switches, All off and Restore name that place once. Packdeck says it could not check what is there and does not tell you to remove or reinstall it because it is closed.

### Switching a skill for one agent

Open a skill installed for an agent. Under **Agents** in its panel, each agent has its own switch, which switches the skill for that agent alone. The exception is a switch marked with a warning. It moves a shared folder, which also turns the skill off for every other agent that reads that folder.

You only see agents whose folder Packdeck found on this computer. After a switch, **Needs you** on Home tells you which open agents need a reload.

### Home and your profiles

**The first minute.** If your agents already have skills, the first screen shows which agent has which skill. **Save my current setup** shows what the new profile will hold, and **Turn on** saves it and turns it on, so every agent a profile can reach gets the same skills. Agents a profile cannot reach, such as Pi, are named under the grid, which also says that the Grok Build desktop app gets your profiles through Claude Code. Nothing is written before Turn on. **Other ways to start** adds a link or folder, imports profiles or starts an empty profile. With no skills found, the first screen leads with adding a link or folder and creating a profile.

**Home** shows each profile as a card with its own switch. **Needs you** lists what waits for you, each thing once: a skill that two profiles both bring, code waiting for your yes, changes your coding agent staged, duplicates, agents to reload, and the problems below. The sidebar shows the same count beside Home. **Review** beside code waiting for your yes opens one page with that pack's waiting hooks and tool servers: when each runs, its exact command, its files and SHA-256, and what its text says it can reach. **Allow these** gives one yes for exactly the rows you leave ticked on the list shown, and no other pack. If anything on the list has changed by the time you press, nothing is allowed and the list is shown again. A part added or changed while the page is open is not drawn until you press **Show the new list**, and until then nothing on the page can be allowed or refused. A part Packdeck refuses is listed with its reason. **Refuse all**, or **Refuse it** on an unticked row, stops Home asking about that part until its files change; it stays off, and you can still allow it from its panel. A switch shows **Undo** for 6 seconds, and Undo passes the same checks as any switch. A first, changed or risky switch opens a read-only preview that names the hooks and tool servers waiting for you.

A moment after Home opens, **Needs you** adds what `packdeck blind-spots` and `packdeck doctor` find that you can act on: skills an agent cannot see, passwords and keys saved in a tool server's settings, descriptions an agent cuts short, and any file Packdeck could not read. Skills an agent cannot see are listed once you have a profile to share them with. A row about an agent names it, and its button shows the details and the next step. For a file Packdeck could not read, the step is to fix it and press **Check again**. Packdeck names the field that holds a password or key, never its value, and changes no file. Further agents with the same problems share one row, such as **3 smaller things**.

Press a profile to open its own page, with everything in it as one list. Its menu renames, duplicates, exports or deletes it, uses only that profile, or [opens an agent in a terminal with it](#open-an-agent-with-one-profile). **New** on Home creates a profile, adds a link or folder, mixes a profile with AI, saves what is on now, or imports profiles.

**Approvals** (hooks and approvals) and **Restore** (restore agent settings) stay in the sidebar on every screen.

Several profiles can be on at once. A profile can hold whole packs or individual skills, hooks, agents, MCP servers and slash commands. If two profiles that are on hold the same item, Packdeck names it. Switching a profile writes settings, registers plugins and names reload steps only for agents whose folder Packdeck found.

If a profile holds an installed skill that is gone, because its folder was deleted or cannot be opened or its `SKILL.md` is a link to a deleted file, your other skills and profiles still switch. The profile loads without that skill. Each skill or profile switch, All off and Restore then name it and where it was, and the first skill or profile switch after Packdeck finds it again puts it back. A profile that holds skills of an Agent you added cannot be turned on while that Agent's skill folder is missing or is a link. If only one of its skills was replaced by a link, that lasts until Packdeck looks at the folder again; the profile then turns on without that skill and names it.

You can still add skills and packs to a profile that holds a skill that is gone, whether the profile is on or off. Packdeck names the missing skill and keeps it in the profile. Its name stays taken: another skill with that name is refused until you remove the missing one from the profile. That includes one a pack brings when you update it or add it again, whether the profile is on or off. A profile that holds a whole installed skill folder keeps the name of each skill Packdeck has found there while the profile held it, also after that skill is deleted or renamed. To use such a name again, remove it on the profile's page in **Home**, or run `packdeck profile remove <profile> --pack <folder> --skill <name>`, where `<folder>` is the pack the profile holds, such as `installed:claude`. While that installed skill folder (or a folder inside it) cannot be opened, Packdeck names the unopened folder instead of calling its skills gone and does not let the profile give up their names until the folder opens again. A skill you put in the folder yourself is not checked: it can take a name that a pack in the profile already has. To update one of its packs, turn the profile off first, as for every update.

If Packdeck has written in Grok Build's folder and its link leads to a drive that is out, switches (for profiles, packs, skills, hooks, subagents, commands and tool servers), **Turn off all profiles** and **Turn off all skills** still work for the other agents. Packdeck names the folder it left alone and keeps its record, so Restore can take back those changes once the drive is back.

If library packs of a profile that is on lost their folders in `~/.packdeck/library`, add each one again, in any order; the profile can stay on. If the whole `~/.packdeck/library` folder was lost and the profile also holds installed skills, run `packdeck scan` before switching from the command line (the desktop app scans when it opens). Until all of them are back, other switches are refused with the name of a missing pack. A skill switch that only moves the skill's folder, as for OpenCode, still goes through and names the pack. You can still turn that profile off, unless another profile that is on also misses a pack; **Turn off all profiles** then turns them off together.

If a library pack kept its `pack.json` in `~/.packdeck/library/<pack>` while its `files` folder there was lost, adding the pack again from the same source puts its files back, even while a profile holding it is on, and the next switch publishes its skills again. Packs added with `packdeck add` can be restored from the same folder or GitHub repository with `packdeck add` or **Add link or folder**; packs added through **Add link or folder** (reviewed folder or Git imports, archives, direct `SKILL.md` links, well-known indexes, marketplace catalog entries or source parsers) are restored through **Add link or folder** so their selection and review checks stay intact; built-in packs at the current version are restored with `packdeck add builtin:<id>`. Packs built with AI cannot be restored from a folder or link. Packdeck refuses plainly and leaves the library alone if you add from a different or redirected source, if a Git link resolves to a different branch, tag or commit (or to a name shared by a branch and a tag when an older saved record does not say which one it used), if the source no longer holds every recorded skill in its recorded folder (or no verifiable files or plugin parts for a zero-skill pack), if the folders you name with `--skills` leave out a recorded skill (the message then names the folders that put the pack back), if other entries still remain in `files` beside a missing recorded skill, if the pack folder holds unexpected entries beside `pack.json` while `files` is gone, or if the library folder, pack folder, `files` folder or a recorded skill's `SKILL.md` path is a link, not a plain file or folder, or cannot be read.

If a profile that is off holds a skill by name and a scan finds two different copies in that pack, you can still switch other profiles. Packdeck keeps the saved name, leaves both copies out of that profile's plugin and names the folders. To turn that profile on, resolve the difference first, for example by renaming one skill and scanning again.

A profile that holds a whole installed skill folder can come to hold two skills with one name, because a skill added to that folder later is in the profile too. Each agent then loads the one the profile holds first, and your other skills and profiles still switch. Each skill or profile switch, All off and Restore name the profile, both skills and where each is from. To load both, give one of them another name. Until then the profile still turns on with the first, from the desktop app, the tray and `packdeck on` alike, and a message says which one was left out.

**In library** means a skill is available to profiles. The pack’s active count includes it once if at least one profile that’s on supplies it. When Packdeck leaves it out, the Library names the profile and the profile shows why. If only some agents miss it, the row names those agents. Fixing the source alone doesn’t update the profile’s copy: the next skill or profile switch does.

If a profile holds a skill whose `SKILL.md` Packdeck cannot read, the profile loads without that skill. If Packdeck cannot read another file in a skill's folder, or cannot open a folder in it, the skill loads without that file or folder. A subagent or slash command whose file Packdeck cannot read is left out. So is one in a library pack when its file or folder is a link or its file is larger than 5 MB. If Packdeck cannot read a library pack's `plugin.json`, `hooks/hooks.json` or `.mcp.json`, the profile loads without the hooks, tool servers, subagents or commands that need that file. The same happens when the file's JSON is broken, when it is a link or in a linked folder, or when it is larger than 5 MB. Each skill or profile switch, All off and Restore then name what was left out, the file or folder and the reason, and the first skill or profile switch once it can be read puts it back. After restoring **All agents**, hooks and tool servers need a new yes first.

A `SKILL.md` that is a link loads with the text of the file it leads to, also after switching the skill off has moved its folder. If that file is gone, or a folder or a pipe has taken its place, the skill is left out and named. Other links in a skill's folder are not followed, so the files they lead to are not in the profile. Each skill or profile switch, All off and Restore then name the links left out. To include such a file, put a copy of it in the skill's folder in place of the link. Anything in a skill's folder named `.git`, `node_modules`, `.trash` or `.staging` is always left out, and no switch names it.

<img src="docs/media/screenshot-profiles.png" alt="Home with the Daily profile turned on" width="760">

**Save what is on now**, under New on Home, turns what you have on now into a new profile, which starts switched off. Before it creates the profile, it shows the active items it can include and anything that stays local, such as installed MCP servers, installed hooks, per-agent overrides or duplicate names. If a profile that is on holds an installed skill that is gone, the preview names that skill and the new profile goes without it. If the profile holds the whole skill folder of an Agent you added, and that folder is missing or is a link, the preview names the folder. If a library pack that the profile holds lost its folder, the preview names what the new profile goes without, and it keeps everything from the packs that are there. If Packdeck cannot open an agent's folder or a folder of skills, hooks, subagents or commands, or finds an agent folder it wrote in empty, or a linked Grok folder it wrote in missing, the preview names it and still saves the supported active items from the other folders (saving scans only open skill folders that contributed skills, leaving other folders' saved records untouched until a later refresh or scan), or refuses naming the folder when nothing else is active.

**Folder bindings** tie a local directory to a profile, on the profile's own page. You can also set them with `packdeck bind`. They are kept in `~/.packdeck/bindings.json`, so nothing is written into your project repositories. `packdeck use` looks for a binding on the directory you are in, then on each one above it, and switches to the first profile it finds in one step. It turns other profiles off unless you add `--stack`. Exact-byte approvals and `packdeck restore` work as before. Bindings stay on this computer and are never part of a profile export. Renaming or deleting a profile that is off updates or clears its bindings.

**Export** and **Import** move profiles between computers as portable JSON. The commands are `packdeck profile export` and `packdeck profile import`. The same profiles always export to the same file. It holds the pack sources with their pinned commits, the profile members and the tags. It never holds `approvals.json`, `plugin-history.json`, `state.json`, `.code-views`, local paths or accounts. If Packdeck cannot read a pack's `plugin.json`, `hooks/hooks.json` or `.mcp.json`, or the file is broken, linked or too large as described above, the export goes ahead without the hooks and tool servers that need that file. The same goes for a hook or tool server in the front matter of a skill, subagent or command file Packdeck cannot read. A warning names the file, the reason and what is left out. The export records the file too, so Packdeck 0.3.0 and older cannot import it, and the warning says so. Fix the file and export again to make one they can import.

An import never fetches or approves anything by itself. Its preview shows:

- packs you are missing
- differences in skills and parts
- hooks, subagents, MCP servers and slash commands in the profile that this computer's copy of their pack does not hold
- subagents and slash commands in the profile whose own file this computer could not read, whose file in the pack is larger than 5 MB, or whose file or folder in the pack is a link, which Packdeck does not follow (preview and Apply name the file or folder instead of calling them missing; a subagent picked by name can have that name inside its file, so when it is not found, any subagent file of its pack that could not be read is named)
- parts whose pack files could not be read for comparison, that sit in a pack folder one of the computers could not list, or whose declaring file (`plugin.json`, `hooks/hooks.json`, `.mcp.json`, another file a manifest names, or the skill, subagent or command file whose front matter holds them) either computer could not read or use (export, preview and Apply each name such a folder or file instead of calling those parts missing or extra)
- executable parts that need a fresh exact-byte approval on this computer

Two packs in an imported profile may bring a slash command, subagent or MCP server with the same name. A profile uses the one from the pack it reads first, so the preview asks which pack goes first. Pick it in the dialog, or pass `--use <choice>=<pack>` beside `--apply`. You can still pick a pack that this computer lacks, or one whose MCP server has no yes here yet, and the preview marks it. Apply then names the pack that loads the part until the server has a yes, or says the profile cannot be turned on until each pack it names, and each skill it takes from a library pack, is on this computer. An installed skill that is gone does not hold it back.

When you merge an import, parts the preview does not ask about keep loading from the same pack as before. Apply refuses picks that would change one of those, and picks made before the packs on this computer changed.

### Batch switching

Point at a row, or reach it with Tab, to show its tick box, or choose **Select several** in **View** to show them all. Tick several items, then use the bar at the bottom to turn them on or off, tag them or add them to a profile. Turning several on never approves library hooks for you and never toggles hooks enforced by policy. If another agent also reads a skill's folder, a warning beside that agent's switch tells you when you open the skill, before a switch moves that folder. If you filtered the Library by agent, **Turn on** and **Turn off** are for that agent, and Packdeck asks before it switches a hook or subagent that other agents also read. If a skill's `SKILL.md` cannot be read, Packdeck leaves that skill alone and names the file. Your switches are saved in `~/.packdeck/switches.json`. If that file is damaged, the window names it and shows everything else, and Packdeck switches no skill or profile until you fix or remove the file.

The window does the same for `profiles.json`, which holds your profiles, and `state.json`, the record of the agent settings Packdeck changed. While `profiles.json` is damaged, Packdeck shows no profiles and changes no profile, pack or skill switch. While `state.json` is damaged, it switches no profile and no skill that needs an agent's settings changed; a skill that only needs its folder moved, such as one only the Grok Build desktop app reads, still switches. Either way it leaves the file as it is, and you can still take back a yes for a hook or MCP server. Fix the file or put back a working copy, and everything shows again without a restart. Remove it only when you have no copy: without `profiles.json` you make or import your profiles again, and without `state.json` **Restore settings** cannot undo what Packdeck changed in your agents' settings before.

### The panel beside the list

Press an item to open its panel. The list stays in use beside it, and pressing another row shows that one instead. A skill's panel starts with its description, its switch, **Test in terminal** and **Improve**. Below them it keeps the rest folded under short headings: **Agents**, **Profiles**, **What it says**, **Safety check**, **Tags** and **Files and source**, which also shows the pack it came from, with that pack's version, update and **Remove pack**. If a skill's `SKILL.md` is a link, the panel shows the text of the file it leads to, also while the skill is switched off. It does not list other links in the skill's folder. If `SKILL.md` cannot be read, **What it says** is marked **Can't be read**, and **Files and source** names the file, says why and still lists the skill's files, so you can open the others. An agent's own skills folder is not a pack, so it offers neither update nor removal. If a switch or a file is refused, the panel says why, in full.

A subagent's panel shows its prompt, model and tools. A hook or tool server shows the exact command or address it uses, with any hidden character spelled out. In one from a pack, **Allow this file** covers only that exact file, and **Take back my yes** in the same place undoes it.

<img src="docs/media/screenshot-inspector.png" alt="A skill open in its panel, with its switch and agents beside the list" width="760">

A hook's panel also has:

- **When it runs**, with **Check trigger**, a read-only preview of whether the hook would fire. It covers Claude Code's `PreToolUse`, `PostToolUse` and `PostToolUseFailure` events and compares exact literals, lists and wildcards. It does not run the hook, and it leaves unsupported dialects, regex and other conditions unevaluated.
- **Try it**, which shows a preview before it runs anything. You choose the dialect, an event preset and a scratch or custom folder, edit the stdin JSON and see the scrubbed list of environment variables. Run and Stop control the test. Afterwards you get the parsed verdict, whether that agent lets a hook [block the event](#testing-a-hook), stdout and stderr, and a diff of the files changed in the scratch folder.

The panels of skills and subagents have a **Test in terminal** button. A row has a **Test** button that does the same, shown when you point at the row or reach it with Tab. Pick any detected agent CLI (`grok`, `claude`, `codex`, `agy`, `pi`, `copilot`, `kimi` or `opencode`) and a workspace directory, check or edit the command and test prompt it fills in, and launch it in your own terminal app. Packdeck does not embed a PTY or touch credentials. If a CLI is missing, **Copy command** copies the command instead.

### The rest of the app

- **Search or ask:** **Search** in the sidebar, or Ctrl+K, searches skills, hooks, subagents, packs, profiles and actions, including Deduplicate and Plugins/History. Choose a result to open its panel or run the action.
- **Add a link or folder:** Adds a pack from a link or a folder in its own review dialog, separate from Create. It is **Add** in the Library, and is also under New on Home, where you can browse for the folder. Choices are checked as you pick them, and **Save to Library** adds them.
- **Create:** One box for new skills, new plugins, profile mixes, checking a link or folder, tidying skills and asking questions. Packdeck works out the job on your computer, names the AI and anything shared beyond your words on the line below, shows the full request when you press the line, and sends on Enter or copies for paste-by-hand. See [AI routes and Send](#ai-routes-and-send).
- **Plugins and History:** Open it from **Settings → Advanced** or with Ctrl+K. It lists what Packdeck is made of, including its locked core and local views. Switch a view off and press Apply, and Change set history lists the change with an Undo, next to the Direct switch receipts.
- **Settings:** One short first page holds Create (chosen AI and target agents), Display (text size, Show details, Talk panel and Loadout view), Agents, Packs and folders, AI connections, Restore agent settings and Advanced. Advanced holds Packdeck modules (Plugins and History), Command line (except in the Microsoft Store package), Switching, Live reply and Diagnostics. Infinitary badges appear only when the Infinitary crew plugin is enabled.

## Keys

Ctrl+K opens the command palette from any view, and Esc closes it. Ctrl+F searches the type you are on when the Library is open. Ctrl+Plus, Ctrl+Minus and Ctrl+0 zoom the window in, out and back to 100%. On macOS, use Command in place of Ctrl.

## Reference

The rest of this file is a reference to the commands, the built-in checks, the AI routes and the folders Packdeck reads and writes. The longest rules have their own pages:

| Page | What it holds |
| --- | --- |
| [Importing skills](docs/importing-skills.md) | Every source `stage import` takes, and the network, Git and size safeguards |
| [Building with AI](docs/building-with-ai.md) | The reply format, fix replies and saving a build |
| [Review requests](docs/review-requests.md) | What a review request shares, leaves out and hides |
| [Built-in checks in full](docs/built-in-checks.md) | The longer blocker rules, tool servers, how a scan reads files, the prompts |
| [The prompts Packdeck sends](docs/prompts.md) | Every built-in prompt template, its id, version, purpose, values and exact text |
| [AI routes and Send in detail](docs/ai-routes.md) | Send limits, accounts, and the Claude Code route |
| [Agent commands and Codex plugins](docs/agent-commands.md) | When Packdeck runs agent commands, how it holds and stops them, and which Codex plugins are Packdeck's |
| [Plugin parts](docs/plugin-parts.md) | What each agent gets of a plugin's commands, subagents, hooks and tool servers, each part's yes, and how Restore removes them |

### Agents and folders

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

Grok Build comes in two parts, and Packdeck lists them apart because they keep separate settings and read different folders. **Grok Build terminal** is the `grok` program, and **Grok Build desktop** is the app that was called Cursor. The desktop app keeps its `~/.cursor` folder, so its id stays `cursor`, as in `--harness cursor`, and searches find both apps by their old names too.

The desktop app loads skills from several folders:

- It reads `~/.cursor/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.grok/skills`, `~/.agents/skills` and its own `~/.cursor/skills-cursor`, and the same folders inside a project, apart from the last.
- When two of those folders hold a skill with the same name, it loads both copies. `packdeck dedupe --check` and Loadout report each extra copy as a duplicate.
- It skips a skill inside a hidden folder, and the few skills in `~/.codex/skills` that share a name with one Codex brings.
- Its own setting **Include Third-Party Plugins, Skills, and Other Configs** covers the `.claude`, `.codex` and `.grok` folders. That setting is on by default. Packdeck cannot see it and takes it as on, so if you turned it off, Packdeck still lists those skills for the app.

A profile reaches the desktop app through Claude Code. The app loads the profile plugins Claude Code has turned on, from the copy Claude Code saved when it installed each one. While such a copy holds a skill, Packdeck shows the app as on for it and names the profile, even if the skill's pack or folder has already been removed. Claude Code itself reads Packdeck's folder, so it does not renew the copy when you switch a skill off, edit a profile or turn an edited profile back on, and neither does `/reload-plugins`. Until you run `claude plugin uninstall pd-<profile>@packdeck --scope user --keep-data` and then `claude plugin install pd-<profile>@packdeck --scope user`, the app keeps the skill. Packdeck names these commands after a switch, profile edit, pack removal or turning a profile back on when a copy falls behind, and in the skill's panel. The app starts a tool server that runs a program once for each profile that has it, and uses a web address once.

When your other agents all have one of your skills off and the app still reads its folder, the Library says so. Its button moves the folder aside, and nothing moves until you press it.

When Packdeck applies a profile, it looks through your agents' own folders and any skill folders you added. If a harness already loads an identical skill, hook or agent from a folder it reads, Packdeck leaves that item out of the harness's generated profile plugin. While an agent's folder, or its folder of skills or subagents, cannot be opened, or an agent's folder Packdeck wrote in is empty, Packdeck goes by the skills and subagents it found there at the last switch before that. A hook in that folder and in a profile can run twice until you switch again with the folder open and its files back. On macOS and Linux, a settings hook that names its program, script or argument as `~/…` or `"$HOME/…"` counts as giving the full path only when its shell reads that home folder. Packdeck keeps the pack's copy if the hook names a shell other than Bash, leaves a quote open, or sets `HOME` to another folder. For hooks in Claude Code's settings, Packdeck checks `HOME` in both `settings.json` and `settings.local.json` too. A quoted `~` or single-quoted `$HOME` stays literal. A backslash is read as a shell reads it too, so `grep "\\.ts"` counts as the same hook as `grep '\.ts'`, and not as `grep '\\.ts'`. Quotes round a pattern count too: `check.sh '*.ts'` gets the pattern itself, while `check.sh *.ts` gets the names of the files that match, so the two are different hooks. On Windows this counts only for Claude Code's own settings, and only when Packdeck can tell that the hook will start: it finds Git Bash through your `PATH` or `CLAUDE_CODE_GIT_BASH_PATH`, or the hook sets `"shell": "powershell"` and gives its script as `"$HOME/…"`, and nothing names another home folder. Otherwise both copies stay, since a hook that runs twice is better than one that never runs. If you remove Git for Windows, run `packdeck dedupe --fix` so Claude Code gets the pack's copy back.

A script whose first line finds its program through `env`, such as `#!/usr/bin/env node`, starts only where the agent can find that program. If your settings and a pack both start the same script directly, on the same event and matcher, Packdeck on macOS and Linux keeps the pack's copy on standby in Claude Code, Codex and the Grok Build terminal. The pack's copy first asks whether the agent finds the program. If it does, your copy runs and the pack's copy stops there; if not, your copy cannot start, and the pack's copy runs with the program Packdeck found. This needs a hook of yours that gives the script's full path, or `~/…` or `"$HOME/…"`, with its arguments in the command, starts a file that can be run, and sets nothing else that could keep it from running, such as a condition or a shell. Otherwise both copies stay, and `packdeck dedupe --check` counts them as a duplicate. Codex can ask you to trust the pack's hook again, since its command changes.

Switching one of your own skills or hooks updates every profile that is on in the same step. If you switch off your own copy of a skill that such a profile holds, Claude Code and Codex get the profile's copy instead. If you switch off your own copy of a hook you approved in such a profile, each of Claude Code, Codex and the Grok Build terminal that ran your copy gets the profile's instead; the Grok Build terminal also runs the hooks in Claude Code's settings. To be without the skill there, switch the library skill off or take it out of the profile too; to be without the hook, take it out of the profile. Packdeck also warns about broken links, unreadable paths and executable extension folders. Run `packdeck dedupe --check` to see what overlaps between harnesses, and add `--verify-grok` to also run the read-only `grok inspect --json`. `packdeck dedupe --fix` regenerates Packdeck's profile plugins and Grok plugin toggles without changing folders you own.

If Packdeck cannot open an agent's folder or a folder of subagents, `packdeck dedupe` and `packdeck dedupe --check` name it and check everything else. An agent whose own folder is closed is left out of the check altogether, because Packdeck cannot read its settings. A skipped folder alone does not cause a nonzero exit. For scripts that need a complete check, use `--json` and look for `clean: true`: any warning makes it false. `packdeck setting grok-dedupe` saves the setting and applies it outside the folders it names, which include an emptied one Packdeck wrote in. Once you can open them, or their files are back, run `packdeck dedupe --fix` to apply it there too.

An active duplicate is an item that an agent loads more than once. Like `--fix`, `packdeck dedupe` and `packdeck dedupe --check` look for duplicates only among agents Packdeck detects on this computer. A profile's plugin counts only for agents that load it. For example, a skill in both a profile and `~/.agents/skills` does not count as a Codex duplicate when Packdeck finds no Codex folder. If Packdeck cannot read the `plugin.json` that tells an agent what a profile's plugin holds, or its JSON is broken, the check names that file and goes on. It then counts none of that plugin's subagents for Claude Code, since the file may have left them out, and nothing of that plugin for Antigravity, which loads no plugin whose `plugin.json` it cannot use.

For Codex, Packdeck compares only pack hooks whose event names match its Codex list exactly. Even if your Codex settings contain the same `Notification` hook, switching profiles says `Codex has no Notification event` rather than reporting a duplicate. In the Claude Code, Codex, and Grok Build terminal plugins, an approved `PreToolUse` hook is not displaced by a pack hook on `Pretooluse`, whichever the pack declares first. Packdeck still refuses to approve a pack hook on `pre_tool_use`.

For Codex, Packdeck reads the copy of the plugin that Codex installed. If Codex could not install a profile again and its old copy still holds a skill or hook you also have yourself, `--check` lists it, and `--fix` tries the install again.

A hook that starts an installed program is the same hook whether your settings give the program's name, its full path or, on macOS and Linux, a path through a linked folder. Two hooks of your own that start files with different names are two hooks, even when the files are identical, as the ones pyenv writes for its programs are. A copy of your own script therefore counts as the same script only while it keeps its name, while your copy of a pack's script counts as that script under any name. A matcher of `*` counts as no matcher. `--fix` leaves these as they are:

- the same item in two places of your own, such as a hook in both Claude Code's settings and the Grok Build terminal's config
- the same item in two profiles that are on
- a hook that a pack's skill declares, which Claude Code runs beside your own copy while the skill is in use. If the pack has since changed or dropped that hook, `--fix` takes the old one out of the plugin and `--check` says so
- a pack's hook that names the program before its script, such as `node "${CLAUDE_PLUGIN_ROOT}/check.mjs"`, beside a hook of yours that starts the same script directly
- an old plugin copy in Antigravity

For Antigravity, profile hook deduplication compares by Antigravity's own tool names (such as `run_command` for `Bash`) and leaves hooks Packdeck does not write for Antigravity out of Antigravity omissions. A hook on an event Antigravity ignores, such as `UserPromptSubmit` in its `hooks.json`, is not counted as loaded twice there, even when you add it to the plugin copy by hand. Neither is a hook whose event name Antigravity does not accept as written: its own `hooks.json` takes `PreToolUse` in any letter case but not `pre_tool_use` or `pre-tool-use`, and an Agent Plugins `hooks.json` takes only `PreToolUse` itself. Since such a hook in Antigravity's settings never runs, a profile's plugin keeps a pack's copy of it for Antigravity.

Codex reads its `hooks.json` as a whole, takes an event name only as Codex itself writes it, and runs a hook only inside a group with its own `hooks` list. If Codex cannot parse the file — for example because of comments or a trailing comma, an unknown top-level key such as `$schema`, a known event or group `hooks` set to `null`, a handler with an unsupported `type` such as `http` or missing `type`, or a duplicate field — Codex loads no hook from it, so Packdeck counts none of its hooks as loaded in Codex and keeps matching approved pack hooks in the profile's Codex plugin. In a file Codex accepts, Codex still ignores a hook on an event it does not have, such as `Notification` or `PostToolUseFailure`, under another spelling, such as `pre_tool_use`, or written straight under the event without a group around it, so two such hooks are not counted as loaded twice. Loadout also leaves hooks from a refused Codex `hooks.json` and Codex settings hooks on unsupported or misspelled event names out of its loaded and duplicate counts. A profile's plugin keeps a pack's `PreToolUse` hook for Codex beside the same hook under `pre_tool_use`, written without a group, or inside a `hooks.json` Codex refuses, since otherwise neither would run.

The Grok Build terminal is switched natively. When a profile is on, Packdeck copies its plugin to `$GROK_HOME/plugins/<name>/` and lists the name under `[plugins].enabled` in `config.toml`. When the profile is off, the folder goes and the name moves to `[plugins].disabled`. A `pd-*` plugin that is enabled in Claude Code but not active for Grok is also listed in Grok's `[plugins].disabled`, so Grok never falls through to Claude Code's `enabledPlugins`. A skill switched off for Grok is added to `[skills].disabled`. Packdeck never runs `grok plugin install`, `enable` or `disable`.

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

### How a skill is switched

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

A library skill reaches your agents inside the plugins of the profiles that hold it. Switching it off also takes it out of every profile that is on, for each agent you switch it off for, because Claude Code's own setting does not reach a skill that a plugin brings, and the entry Packdeck writes for Codex names the library's copy, not the plugin's. The profile still lists the skill, and switching it on puts it back. An agent can keep the skill in [four cases](#an-agent-that-keeps-a-skill), and Packdeck then names that agent and the reason.

A skill is switched only for agents whose folder Packdeck found, as `packdeck harnesses` reports. A file sitting where an agent's folder belongs does not count. If you switch a skill for an agent with no folder, for example with `packdeck skill off <skill> --harness grok` when there is no `~/.grok`, Packdeck refuses and changes nothing. It does not create that agent's settings or move a folder for it, and it names reload steps only for the agents it found. A folder that no found agent reads shows no switch, though you can still switch a folder back on if Packdeck moved it earlier.

Two switches do not need a found agent:

- A skill in a custom folder you added is still switched by moving its folder, since you named that folder yourself.
- A library skill can be switched for every agent even when none is found. Packdeck keeps the switch for every agent but writes it only into the settings of the agents it found, so an agent you install later follows it from the next profile switch. Switching a library skill for one named agent is refused if that agent has no folder or is switched off in Plugins.

Before Packdeck moves a skill or removes its link, it checks that the skill and its parent folders still match the ones it found during the switch. If a folder was replaced, the switch stops. Refresh the list and check the folder before you try again. Packdeck also refuses to move a system skill, a skill inside a linked folder, a folder that contains another skill, or the target of an active skill link. A skill it refuses to move for one of the last three reasons still shows as on for each agent that loads it. **Save current setup** includes it, or names it as left out when it already includes a skill with the same name. Its switch is locked only when no agent can switch it in its own settings, and its panel then says why. Once every skill inside a folder has been switched off, the outer skill can be switched off too, and switching each on again in either order puts both folders back where they were.

A skill is inside a linked folder when a folder on the way to it is a link, such as a link in `~/.cursor/skills` to a shared folder of skills, or a `~/.cursor/skills` that is itself a link. **Turn off all skills**, **Turn off** for several skills and `packdeck pack off` leave such a skill on for the agents that needed the move, name it and the linked folder, and switch the others off. A skill that is itself a link in a plain skills folder can still be switched.

A skill whose folder only links to another skill is locked too, and stays on when you switch several skills off together. You can still switch it off by itself. Packdeck first warns you that links in that folder, and links that lead through it, may not work until you switch the skill on again. In the app, press its switch and choose **Switch off anyway**. With the command, add `--anyway` to `packdeck skill off`, for one skill or several.

When `~/.packdeck` is on another disk than the skill, Packdeck copies the folder there and then removes the original, so it first checks that it can read everything in the folder. If it cannot, the skill stays on for the agents that needed the move. The same happens when something is already at the skill's place in `~/.packdeck/disabled`. The switch still goes through for everything else and names the skill, those agents and what was in the way. If you switch a single skill and nothing could be switched, Packdeck stops with that message instead. A copy that cannot be finished, for example on a full disk, is removed again and the switch is undone.

To see Infinitary crew badges, enable them in Plugins and choose a source in Settings → Agents. **Packdeck switch** assumes that Infinitary's switch is on and does not run Infinitary. **Ask Infinitary** reads that one setting with the local `infinitary-axi` command. If the command cannot answer, the badge shows that the switch is unknown. Ask Infinitary cannot answer on Windows, so use **Packdeck switch** there. The crew ignores individual agents' skill settings. After a folder moves, another copy of the skill can take over, and you need to start a new Infinitary task to pick up the change. Project skills and organization policy can override this home view.

When Packdeck edits a settings file, it backs the file up before the first change, changes only its own entries and rereads the file just before writing. It keeps Windows line endings in Claude Code and Codex settings.

If Packdeck stops or an agent's folder loses its files during a switch, a hidden settings copy or change-set backup can go with them. Packdeck records ownership before exposing either copy. The next switch or Restore removes the abandoned copy when it returns and still matches the record, even after Packdeck restarts. If the folder loses its files or both saving that first record and immediate cleanup fail before Packdeck can record its private staging folder or empty file, that empty hidden `.packdeck-settings-*` folder or 0-byte file can remain rather than being removed without an ownership record; it holds no settings bytes and no agent reads it. If someone edits a copy or another file takes its name, Packdeck keeps and names that file. A rollback that still needs an absent backup waits for it rather than treating another file as the backup.

### Restoring your settings

`packdeck restore` without a scope (**All agents**) puts your agents' settings back. It starts by withdrawing every [local code plugin](docs/plugins.md#local-code-plugins) permission. If that fails, it still tries to repair your settings and reports the failure.

Before anything changes, you can see what it would do. **Restore agent settings** in the desktop app, and `packdeck restore --dry-run`, list your profiles it turns off, the folders and files it puts back, the settings entries it removes or puts back, the hooks and tool servers it removes, your refusals of them that it forgets, the generated plugins of deleted or renamed profiles it takes away, and what it leaves as it is, with the reason. Use the **Restore scope** selector in the dialog, or pass `--agent <id>` (to revert only one agent's settings, copies and stashes) or `--switched-off` (to return quarantined and stashed skills, hooks, commands, subagents and MCP servers without turning off profiles, clearing approvals or forgetting refusals). Both narrower scopes keep your profiles, approvals, refusals and local code permissions. A folder shared by several agents returns only with **Return switched-off items** or **All agents**. Restore names the selected agents’ copies that still hold a hook or tool server after it runs; **Return switched-off items** does not inspect plugin copies. Listing changes nothing. The window's action button, and `packdeck restore --hash <sha256>` (with the same `--agent` or `--switched-off` flag) using the value `--dry-run` showed, restore only while that list and scope still hold. Otherwise Restore puts nothing back and says the list has changed, naming anything it had already done: taking back your permission for local code views (for a full Restore only), or finishing an interrupted plugin write. `--json` gives the list, scope, agents with changes, untouched summary, and hash as data.

The list is made by running Restore's own steps without their writes, so it can name only what Packdeck can read at that moment. An edit that lands while Restore is already writing is not caught by the list; Restore still rereads each settings file just before it writes it.

In your settings files, it:

- puts Packdeck's entries back, and reports any Codex skill entries it could not verify and left in place for a later retry
- removes a settings file Packdeck created if nothing but Packdeck's entries is in it
- puts back the exact bytes of a settings file that held nothing, only whitespace or `{}`, if nothing else is in it now
- keeps the original spacing and line endings of empty `enabledPlugins` and `skillOverrides` objects beside other Claude Code settings, if only Packdeck has edited them
- puts back [settings switches made through a plugin](docs/plugins.md#settings-switches) where the entry still holds what Packdeck wrote, and names the rest

It brings back what Packdeck moved or stashed:

- folders and links quarantined in `~/.packdeck/disabled` (skills, hooks, agents and commands)
- inline hooks stashed in `~/.packdeck/disabled-hooks.json`
- installed MCP server entries stashed or disabled in `~/.packdeck/disabled-mcp.json`

When Restore puts back an MCP server entry, it keeps your unrelated edits elsewhere in the config file. If the entry itself was changed, removed or replaced by hand, or its flag was changed, Restore reports the conflict and leaves both the entry and its stash in place.

Only **All agents** also:

- turns saved profiles off
- takes back every yes for hooks and tool servers, and removes them from the generated plugins it can verify (see [Plugin parts](#plugin-parts))
- removes the generated plugin of each profile you deleted or renamed, if it still matches what Packdeck wrote, and names it if it does not

For **All agents** or the agent you choose, Restore:
- releases individual switches that changed agent settings, but keeps your local enablement choices for saved Create copies
- uninstalls the Codex profile plugins this Packdeck library installed (see [Installed plugins](#installed-plugins))
- takes its own lines out of each Codex profile file it wrote to [open an agent with one profile](#open-an-agent-with-one-profile), and removes the file if nothing else is in it
- uninstalls the Claude Code profile plugins it has on record for the Claude home it uses now, with Claude Code's own command, and keeps what they saved. It leaves the others and names each one Claude Code still lists, with the command that removes it (see [When Restore uninstalls a Claude Code plugin](docs/agent-commands.md#when-restore-uninstalls-a-claude-code-plugin))
- takes Packdeck's own marketplace out of the list Claude Code keeps in `plugins/known_marketplaces.json`. It leaves an entry named `packdeck` that points to another folder. It also leaves Packdeck's own entry if `settings.json` named the same folder before Packdeck changed it, because Claude Code would add it again. It names each entry it leaves, with the command that removes it: `claude plugin marketplace remove packdeck`. That command also uninstalls that marketplace's plugins and deletes what they saved. If only `settings.json` names the folder, it tells you which line to take out. If it cannot read one of the files, it names the file for you to repair.
- removes each MCP server entry that `packdeck mcp translate` wrote, as recorded in `~/.packdeck/translated-mcp.json`. If nothing else changed, it puts back the settings file's earlier bytes or removes the file it created. If you changed something else, it removes only its own entry. If you changed the entry by hand, it keeps it and names it.
- takes away each Grok plugin folder Packdeck published, if it still matches what Packdeck left there, and puts `config.toml` back

If an earlier Packdeck version recorded Grok plugin paths in `config.toml`, Restore refuses and changes no settings, because those entries cannot be undone safely.

## Windows code signing policy

Windows release signing is planned through SignPath Foundation after the project is accepted. Local and pull request builds remain unsigned. Release signing requires a protected release tag, a GitHub environment approval and a separate SignPath approval. Maintainers review changes and approve signing requests for releases built from this repository. The Windows release workflow signs only explicitly allowlisted Packdeck binaries, not third-party libraries. Signing does not guarantee a SmartScreen or Smart App Control verdict.

Team roles: committers and reviewers, @albertc71; approvers, @albertc71.

Privacy policy: This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it.

Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

## Desktop app

The desktop app in `desktop` runs on Windows, macOS and Linux and follows the system's light or dark theme. [desktop/README.md](desktop/README.md) explains how to run it and build its installers.

The slim sidebar has Search, Home, Library, Create and Settings, with Approvals (hooks and approvals) and Restore (restore agent settings) below them. Point at one for its full name. An agent shows there only when Packdeck can't open its folder or finds it emptied; Settings lists every agent. Plugins and History open from Settings → Advanced or with Ctrl+K. Loadout is hidden until you enable it under Settings → Display → Loadout view.

The Library, its **View** button, the panel beside the list and the command palette work as described under [What it does](#what-it-does). In a narrow window the panel covers the list until you close it.

When the app opens, it shows your library as you last saw it, with **Checking…** at the bottom of the window, while it reads the files again. Until that ends you can look around and search, but every switch is locked, and skills show no description yet. The checked library then replaces the saved one. If the check fails, the saved one is taken away and the error is shown. The first time the app opens, and after an update, it shows a loading screen instead.

The app keeps that copy in `last-library.json` in its own settings folder, which only your account can read. It holds what the app's lists show, such as skill names, folder paths and hook commands. The environment values, headers and secret arguments of MCP servers are hidden in it, as they are in the app, but a hook command is kept as you wrote it, with any secret typed into it. Delete the file while the app is closed to start without it.

[Ask Packdeck](#ask-packdeck) opens with Ctrl+J or the search box. It docks beside every view, or opens as a thread in Create if you set **Talk panel** to **Thread in Create** in Settings.

Press Ctrl+F in the Library to search the type you are on. On macOS, use Command in place of Ctrl. **Clear filters** resets the search and filters. **Refresh**, under **View** or in the command palette, reloads the library and scans your agents' skill folders again. While a change runs, a line at the bottom of the window names it. You can still move around, search and read an item's panel, and only actions that write have to wait. Turning off all skills or all profiles asks you to confirm, including from the command palette.

`Batch switch library skills` in Settings (`batchLibrarySwitch` in `settings.json`) controls whether turning several items on or off also switches skills from library packs.

#### Library skills that share a name

Switching a library skill, alone or in a batch, reaches every copy with that name in its pack. If the pack holds more than one, the panel shows **All 2 copies** (or however many), and the bar for several items names the copies it also switches that you did not select. What an agent sees as the same skill depends on how it switches skills. Claude Code and the Grok Build terminal go by skill name, so a skill switched off for them is off for every skill with that name. Codex goes by each copy's `SKILL.md`, and Antigravity by folder name. The profiles that are on follow the same rules. A copy saved in Create is the exception: in a profile it follows only its own switch. Switching off a skill you installed yourself does not reach a library skill of that name in Claude Code: a profile that is on still gives it there.

A switch can therefore reach other skills too. In Claude Code and the Grok Build terminal it reaches every skill with the same name. In Antigravity it reaches every skill in a folder with the same name, whatever the skill is called. The panel then shows **Also in 1 other pack** (or however many). The switch's label and the panel name each skill it reaches, with its pack and agents, and the bar for several items counts them before you turn anything on or off.

Sometimes another skill's switch is what holds a skill off for an agent. The panel names that other skill and says that switching this one on leaves that agent off. The bar for several items says so before you turn them on, unless the same press also clears that switch.

#### An agent that keeps a skill

A library skill you switched off can stay in an agent in four cases.

The first is the Grok Build terminal, when a folder it reads holds another skill with the same name that Packdeck does not manage. Its list of switched-off skills goes by name and would take that one too, so Packdeck leaves the name off the list and takes only the library skill out of your profiles. Its own settings then decide that name:

- While they leave it on, the skill shows **Grok Build terminal kept on** instead of off, and its main switch shows what you asked for.
- While they switch it off, the skill shows Grok Build terminal off, unless its main switch is off too and Packdeck wrote that entry. Switching it on takes out an entry Packdeck wrote there and leaves one it did not write.

The second is Claude Code or Codex, when the skill's pack is also [installed there as the agent's own plugin](#installed-plugins) and that plugin is on. Packdeck switches an installed plugin only as a whole, so the plugin keeps giving the skill. The skill then shows **Claude kept on** or **Codex kept on**, and the panel names the plugin. To be without the skill there, turn on `single-skill-switch` and hold the pack's other skills one by one in a profile, which switches the installed plugin off.

The third is Codex, when it could not install a profile's updated plugin again and its old copy still holds the skill; Home still counts the skill for Codex until Codex has the new copy, and `packdeck dedupe --fix` tries installing the plugin again.

The fourth is the Grok Build desktop app, when Claude Code's saved copy of an enabled profile still holds the skill. The skill then shows as on there through that profile, and [the panel names the commands that renew the copy](#agents-and-folders).

#### What you can do in the app

You can add and remove packs, refresh and scan the skills your agents already have, switch installed skills per agent, build and switch profiles, tag skills and read their files. You can manage installed and library MCP servers (`packdeck mcp`) and slash commands and prompts (`packdeck commands`), and add single hooks, agents, MCP servers or commands to profiles or remove them (`packdeck profile add/remove --hook|--agent|--mcp|--command`). You can also restore Packdeck's settings changes.

Before you remove a pack, take its members out of your profiles. If Packdeck manages an agent settings switch for a skill from that pack, also restore settings.

### Create

The Create screen holds [Ask](#ask), which is a private conversation, and the [Library Organizer](#improve-fork-and-the-library-organizer), where you review duplicates, drift and suggested tags. [Ask Packdeck](#ask-packdeck) is there too if Settings puts it there. [Improve and Fork](#improve-fork-and-the-library-organizer) in a skill's panel start a copy of a skill without changing the original.

Building a skill or plugin with AI starts a draft thread, and so does mixing a profile (**Mix a profile with AI**, under New on Home). **Add a link or folder** goes through the same review in its own dialog, separate from Create. There you can browse for a local folder, or type a full path or one that starts with `~`.

Each draft thread:

1. shows the whole request before Copy prompt
2. takes the reply you paste
3. shows the checks by file and line, with a works-in row per agent
4. keeps Save off while a blocker stands
5. offers Add to profile after Save

Save keeps only the build on screen. If another reply was checked into the draft after that build was shown, Save refuses and saves nothing.

A thread stays until you delete it, but its draft expires after 24 hours.

Send, beside Copy prompt, takes the request on screen to an agent whose route is ready. The button names the route you used most recently that can take this request, and its menu lists every route with its state.

While a Send runs, you see the route, model, elapsed time, stage and Cancel. The text written so far shows under the request, or in a Live tab if you choose one in Settings. A build reply lists its files and has a Raw reply switch, and any thinking sits in a folded Thinking section. The finished reply is kept on the thread and checked like a pasted one.

If you cancel a Send, or it stops before the route finishes, the text so far stays on the thread as a partial reply. It is never checked and applies nothing. A complete reply that fails the checks is kept as refused, with the reason.

Revise can use Claude Code, Codex or Grok Build. Antigravity takes only build, fix and mix requests. If it asks for a permission during a Send, the question shows under the request with Antigravity's own choices, and the Send waits for you to press one.

Settings lists each agent's route under AI connections:

- Codex and Grok Build have Connect and Disconnect, and show the sign-in link or device code to open in your own browser.
- Claude Code shows whether the installed program is found and signed in. This is checked again each time Settings opens.
- Antigravity shows whether the installed `agy` is found. Packdeck has no sign-in for it.

See [AI routes and Send](#ai-routes-and-send).

### Testing the app

For isolated checks of the command, the desktop app and the native packages, see [Platform checks and result sheet](docs/platform-checks.md).

The repository's `npm test` runs `npm run typecheck` first and stops if the engine or the desktop app has type errors. The type check reads the desktop's packages and some tests build the desktop panel, so run `npm install` in `desktop` as well as in this folder first.

`npm test` runs four test files at once by default. Set `PACKDECK_TEST_CONCURRENCY` to a positive whole number to change that. The limit counts files, so on Linux and macOS independent commands in the timeout tests can still wait out their deadlines together.

On Linux, `npm test` also runs the desktop tests' Xvfb launcher against stand-in displays in throwaway namespaces. That needs `Xvfb`, `xauth`, `setpriv`, `unshare`, `mount`, GNU `timeout` 9.5 or later and permission to create unprivileged user namespaces. Without them, the check is skipped.

To see whether a change makes the desktop app faster or slower, run this on Linux after installing both folders' packages:

```sh
npm --prefix desktop run measure
```

The command builds the commit your branch started from and this checkout with its uncommitted changes, then opens the real app at each in turns. It compares the time to start, both until the library is shown and until it is ready to use, the time to switch one skill, the memory in use and the data the window is sent. There is no time limit to pass. A difference is named only when the rounds agree on it, so use more rounds on a busy computer.

| Option | What it does |
| --- | --- |
| `--before <commit>` and `--after <commit>` | Compare other versions |
| `--rounds` | Takes more readings |
| `--skills` | Sets the size of the library (200 by default) |
| `--json <file>` | Keeps every reading |

Both versions use the same made-up library, which is made and opened with no network and with your home folder hidden. Building comes before that and is not isolated. Each version runs its own build script as you, and a version whose lockfiles differ from this checkout's installs its packages first, so name only versions you trust. The check needs Bubblewrap and the programs the Xvfb launcher uses, and takes one to two minutes.

## Commands

`--json` prints the same result as JSON.

Packs and profiles:

```text
packdeck add <github-link-or-folder> [--skills <folder>]
packdeck add builtin:packdeck-tools
packdeck setting pack-updates on|off
packdeck update <pack-id>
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
packdeck doctor [--check] [--threshold <0 to 1>]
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

Only the Linux x64 desktop app can approve code for [local code plugins](docs/plugins.md#local-code-plugins): views, skill switches, AI routes and link source parsers written in WebAssembly. The command line can inspect, pause, resume or revoke them, and can use an approved route or parser.

Installed skills and status:

```text
packdeck scan
packdeck installed [--harness <id>] [--status on|off|external-off]
packdeck status
packdeck fingerprint
```

Drafts, for importing, mixing and building with AI:

```text
packdeck stage import <public-link-or-owner/repo> [--entry <name>]
packdeck stage import <public-link> --source code:<name> [--destination <value>]
packdeck stage folder <folder>
packdeck stage mix --name <name> --profile <profile> [--profile <profile> ...]
packdeck stage build --text <request> [--for <agent,agent>] [--kind skill|plugin]
packdeck inspect <draft-id>
packdeck check <draft-id> [--review security|compatibility --reply <json-file>]
packdeck prompts [<prompt-id>]
packdeck request <draft-id> [--text <request> | --fix | --review security|compatibility] [--route code:<name>]
packdeck send <draft-id> --agent codex|grok|claude|antigravity --request <sha256> [--text <request> | --fix | --review security|compatibility] [--model <model>]
packdeck send <draft-id> --route code:<name> --request <sha256> --destination <value> [--text <request> | --fix | --review security|compatibility]
packdeck validate <draft-id> --draft <json-file>
packdeck validate <draft-id> --folder <folder>
packdeck confirm <draft-id>
packdeck cancel <draft-id>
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

### Finding skills an agent does not see

`packdeck blind-spots` lists:

- skill folders a detected agent does not read
- skills past the default description cap
- skill lists estimated to run out of room
- plugins that ship skills beside an MCP config
- enabled MCP servers within one agent that probably compete

Add `--workspace` to include the project overrides the loadout supports, or `--json` for the full findings. The audit works before a Packdeck library exists. It never starts agents or servers, contacts an endpoint or changes a file. It names any agent's own folder and any folder of skills, subagents, hooks or commands it cannot open, the plugins folder of Grok Build, Antigravity or Codex or the folder of a profile's plugin if it cannot look in it for that plugin's hooks, any agent's own folder that is empty although Packdeck wrote in it, and any installed `SKILL.md` it cannot read in the warnings, and still reports everything else.

The estimate uses the [Claude Code defaults](https://code.claude.com/docs/en/settings-reference#skilllistingmaxdescchars) (1,536 characters for `description` plus `when_to_use`, 1% listing budget) and the [Codex skill catalog defaults](https://github.com/openai/codex/blob/main/codex-rs/ext/skills/src/render.rs) (2% listing budget, names and `SKILL.md` locations only by default, or descriptions capped at 1,024 characters when `[features] omit_skill_descriptions = false` is set in Codex's `config.toml`). A profile's skills and commands count under the names Codex gives them, such as `pd-release:changelog`. Codex also lists a second skill it makes itself from most commands, such as `pd-release:source-command-ship`, and the estimate counts the ones in Codex's copy of the profile. If Packdeck cannot read which commands a profile gave Codex, a warning names the file. `packdeck loadout` follows the same Codex setting when it estimates prompt tokens. Pass `--context-window` to use your model's size. Otherwise Packdeck assumes 200,000 tokens for Claude Code and uses Codex's 8,000-character fallback. Other custom settings, root path aliasing, formatting and the state of a running session can change the actual listing. Codex's 32 KiB limit on `AGENTS.md` instructions is separate. Packdeck infers MCP overlap from launch metadata it recognizes. Skills served only through a live MCP connection are reported as unknown, not counted as absent.

For Claude Code, Codex and the Grok Build terminal, Loadout checks each enabled profile's applied plugin copy before counting its hooks. A hook left out of that copy stays in the list as **Left out**, not loaded or duplicate. A matching hook still in the copy counts as a repeat until Apply removes it. Antigravity's generated profile hook forms are not delivered by Packdeck; see [Plugin parts](#plugin-parts).

### Hooks and subagents

`packdeck hooks` and `packdeck agents` scan hooks, extensions, subagents and personas in Claude Code, the Grok Build terminal, Codex, Antigravity, Pi, GitHub Copilot CLI, Kimi Code, OpenCode, the Grok Build desktop app, the shared `~/.agents/` folder and library packs. When a library pack's `plugin.json`, `hooks/hooks.json`, `.mcp.json`, or a command or subagent file cannot be read, is a link or is larger than 5 MB, `packdeck hooks`, `packdeck mcp`, `packdeck commands`, `packdeck agents`, the matching types in the app's Library and `packdeck parts` name that file with the reason instead of saying nothing was found, and keep listing every item that does not need it. A library skill can declare hooks in `SKILL.md`. If that file is unreadable, linked or larger than 5 MB, `packdeck hooks`, **Hooks** in the app's Library and `packdeck parts` name it and explain why those hooks may be missing. If `packdeck hooks` cannot open the folder of a profile's plugin, or the plugins folder of Grok Build, Antigravity or Codex that may hold one, it lists every hook as usual and names that folder on standard error, since the list may then not show which agents load a pack's hook from there. When an agent's own folder cannot be opened, or is found empty after Packdeck wrote in it, `packdeck hooks`, `packdeck mcp`, `packdeck agents`, `packdeck commands`, `packdeck parts`, `packdeck installed`, `packdeck harnesses` and `packdeck scan` still list everything outside it, leave `--json` output valid JSON, and name that folder on standard error; `hooks read`, `agents read` and `hooks test --list-cases` also keep working outside it and name omitted folders on standard error (including when a lookup fails). `packdeck hooks`, `packdeck agents`, `packdeck commands`, `packdeck installed` and `packdeck scan` (plus `hooks read`, `agents read` and `hooks test --list-cases`) also name closed hook, subagent, slash-command or skill subfolders that their own scan reads; `packdeck hooks`, `packdeck mcp`, `packdeck parts`, `hooks read` and `hooks test --list-cases` also forward closed subagent subfolders skipped by the active-copy audit.

Neither `packdeck hooks` nor `packdeck dedupe` treats `~/.agents/hooks.json` or files in `~/.agents/hooks/` as personal hook sources. [Claude Code](https://code.claude.com/docs/en/hooks-guide), [Codex](https://learn.chatgpt.com/docs/hooks), the [Grok Build terminal](https://docs.grok.com/build/features/hooks), the [Grok Build desktop app (formerly Cursor)](https://docs.grok.com/build/agents-window/hooks), [GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/hooks-reference), [Kimi Code](https://moonshotai.github.io/kimi-code/en/customization/hooks.html), and [OpenCode](https://opencode.ai/docs/plugins/) do not automatically load personal hook definitions from either location. A hook in an agent's own settings can still call a script in that folder. Packdeck can still restore a hook it previously switched off there. This does not change discovery of shared skills or subagents.

Antigravity's personal hooks file is `~/.gemini/config/hooks.json`. Antigravity does not discover hooks in the sibling `~/.gemini/config/hooks/` directory, so Packdeck does not list or count those files as Antigravity hooks. Antigravity runs the hooks in `~/.agents/hooks.json` only while your home folder is the project it works in, a folder added to the session with `--add-dir`, or the root of the git repository that holds the project, and it never runs those in `~/.agents/hooks/` (checked with `agy` 1.6.4). In such a session, a hook held in both files runs twice, and neither `packdeck hooks` nor `packdeck dedupe` reports it.

Antigravity CLI can reject the whole personal `hooks.json`, including valid hooks elsewhere in it. For example, `Stop`, `SessionStart`, `PreInvocation` and `PostInvocation` take a command directly in each entry, not inside a `hooks` list. Tool events such as `PreToolUse` accept the nested form. When Packdeck recognizes a file rejection, `packdeck hooks` warns on standard error (also with `--json`) and **Library → Hooks** names the file and reason. Readable hooks that would otherwise be on are marked **Not loaded**. Fix the file by hand, then rerun the command or choose **Refresh** under **View**. This check covers known rejection formats; it is not a complete validator or a check that a hook ran.

When you give `packdeck hooks on|off` or `packdeck agents on|off` several ids, it checks them together. If it cannot switch one, it names the id, says why, switches none and exits with status 1. For example, you cannot switch off a hook enforced by policy or a subagent defined inline in Codex's `config.toml`. An id already in the requested state does not stop the others.

A switch uses the harness's own config where there is one: `enabled` in Antigravity's `hooks.json`, `[subagents.toggle]` for the Grok Build terminal's subagents, and `extensions` in Pi's `settings.json`. Standalone files and Antigravity `agents/<name>/` folders move to quarantine in `~/.packdeck/disabled` with nothing lost. A saved profile that holds a subagent keeps it while the subagent is switched off this way, and after Restore. If Packdeck cannot use the file or folder it moved, for example because a folder or link has taken its old place, the profile goes without the subagent, and the switch or Restore says that the subagent is switched off and why. If an earlier version of Packdeck already dropped the subagent from the profile, Restore says so, and the next skill or profile switch after it adds the subagent back. While the profile is on, Claude Code and the Grok Build terminal still get the subagent from it, and the switch names the ones that do. Hook entries written inline in JSON or TOML — including the Grok Build terminal's `~/.grok/hooks/*.json` files and `~/.grok/config.toml` — are stashed in `~/.packdeck/disabled-hooks.json` and can be put back. Packdeck still recognizes canonical entries already in `~/.grok/disabled-hooks` (both `global/<stem>:...` for `~/.grok/hooks/*.json` and `user:...` for `~/.grok/config.toml`), can re-enable a non-colliding entry there, and refuses an edit to those files — or to `~/.claude/settings.json`, `~/.claude/settings.local.json`, or `~/.cursor/hooks.json` while Grok Build reads them — that would shift an existing positional entry in `~/.grok/disabled-hooks` onto or off a hook.

Given several ids, `packdeck hooks on|off` and `packdeck agents on|off` switch nothing while one of them needs a folder Packdeck cannot open, and name that folder. The others switch once you leave it out. If `~/.grok/disabled-hooks` cannot be read, Packdeck also leaves shared hooks in Claude Code's settings and `~/.cursor/hooks.json` alone: moving one could turn another hook back on. Try again once the file is readable.

When another table separates a Grok Build terminal hook from its group in `config.toml`, the hook keeps the group's matcher. Packdeck cannot safely remove it from the file, so edit it there instead. Packdeck also refuses to switch off a hook when doing so would rejoin a separated Grok Build terminal hook to its group header and change saved hook IDs, so edit it there instead. If restoring that matcher changes a Grok Build hook's ID, Packdeck reserves the old ID so it cannot switch another hook, refuses switches that still name it, and recovers saved tags and guardrails only when they match one hook clearly. Packdeck lists Codex `[[hooks.<Event>]]` declarations in `config.toml` alongside `hooks.json`, without switches or automatic deduplication. **Read the file** in the hook's panel shows only the selected Codex declaration.

You cannot disable Grok hooks enforced by policy (`requirements.toml` or `managed_config.toml` under `/etc/grok`, or signed user requirements), and Packdeck does not rewrite `~/.grok/managed_config.toml`, which organization sync or signature checks can revert or reject. Hooks from library packs still need your approval of their SHA-256 hash, in the hook's panel in the desktop app or with `packdeck parts allow`. A hook from a library pack has one yes for every agent, so `packdeck hooks on|off` refuses `--harness` for it and changes nothing (also when given beside other hooks); leave `--harness` out, or use `packdeck parts deny`, to withdraw its yes for every agent.

Several agents can read one hook from the same file. The Grok Build terminal can also load hooks in Claude Code's settings and the Grok Build desktop app's settings, and a link can lead one agent to another's file. Switching such a hook changes it for all of them, so `packdeck hooks on|off` refuses `--harness` for it, names the agents that read it and changes nothing; leave `--harness` out to switch it for every one. In the desktop app, pressing a hook's switch for one agent (or switching a selection for one agent only) shows the file and every agent that reads it before changing anything, and switches it for all of them only after you confirm; the hook's main switch switches it for every reading agent directly. `~/.grok/disabled-hooks` names hooks only by their position, so a later edit shifts which hook stays off, and `global/settings`, `global/settings.local` and `global/hooks` collide with hooks in Claude Code's settings and the Grok Build desktop app's folder; Packdeck therefore does not write to it when switching hooks off.

The same holds for subagents whose file or folder several agents read. The Grok Build terminal also loads subagents from Claude Code's `~/.claude/agents` and (unless turned off in its config) the Grok Build desktop app's `~/.cursor/agents`, Packdeck lists subagents in `~/.agents/agents` for eight agents, and a link can lead one agent to another's subagent. For the Grok Build terminal, `--harness grok` switches a subagent in `~/.grok/agents`, `~/.claude/agents` or `~/.cursor/agents` through `[subagents.toggle]` in `~/.grok/config.toml` without moving its file, so the other agent keeps it. When switching a subagent would move a file or folder that an agent you did not name reads, `packdeck agents on|off` refuses `--harness`, names the file or folder and the agents that read it, exits with status 1 and changes nothing; leave `--harness` out to switch it for every one. The app asks first instead: a switch for one agent names every agent that reads the file or folder, and changes nothing until you confirm.

`packdeck hooks` marks an approved pack hook that runs the same script or installed program, with the same arguments, as an active hook in an agent's own settings, on the same event and matcher. As in `packdeck dedupe`, a program's full path counts as its name and a matcher of `*` as no matcher (see [Agents and folders](#agents-and-folders)). Antigravity calls the tools by names of its own, so there a pack's hook for `Bash` is the same as a settings hook for `run_command`, and not as one for `Bash`, which matches no Antigravity tool. Packdeck writes Antigravity a matcher only on `PreToolUse` and `PostToolUse`, so there a pack's hook for `Bash` on any other Antigravity event is the same as a settings hook with no matcher. A pack's hook on an event Packdeck knows an agent lacks is never marked as active in that agent: Antigravity has only `SessionStart`, `PreInvocation`, `PostInvocation`, `Stop`, `PreToolUse` and `PostToolUse`, and Codex lacks `Notification` and `PostToolUseFailure`, among others. Nor is it marked for a settings hook Antigravity or Codex ignores because of how its event name is written, such as `pre_tool_use`, because Codex's `hooks.json` holds it straight under the event without a group around it, or because Codex cannot read that `hooks.json` as a whole (for example due to an unknown top-level key, `hooks: null`, comments, or an unreadable handler). Two hooks in an agent's own settings are not marked for Antigravity or Codex when that agent ignores their event, as Codex ignores `Notification`, when Codex ignores their flat shape, or when Codex refuses the whole `hooks.json`. `active-duplicate` means that the agent loads both, so the hook runs twice. `inactive-duplicate` means that no plugin loads the pack's copy for that agent, for example because Packdeck left it out of the profile. `standby-duplicate` means that the agent loads the pack's copy, but that copy runs only if the agent cannot find the script's program (see [Agents and folders](#agents-and-folders)). `possible-duplicate` means that Packdeck cannot tell which, because `profiles.json` cannot be read. If you take back approval while that file is unreadable, both hooks keep this warning where a plugin still holds the same hook and its load depends on the profile. Antigravity uses its own switches, so both hooks still show `active-duplicate` when it loads both.

If a closed skills folder in a profile plugin hides a hook from Packdeck, `packdeck hooks` names the folder and marks the affected rows `check-incomplete`. **Library → Hooks** shows **Skill hooks unchecked**. Claude Code may still run the hook twice. Restore access and choose **Refresh** under **View** or run the command again.

If Codex still loads a duplicate hook from an installed plugin whose replacement would not, **Library → Hooks** says **Old Codex copy runs too** (or **Old Codex copies run too**). Open the hook to see which installed plugins Codex still uses. Undo does not run the Codex installer.

Tags on commands in agent settings follow the command as written, including quotes and separate arguments. Even a change in quoting can give the program different arguments. Restoring the original command brings its tags back. Older versions saved only the hook id, so on upgrade the desktop app keeps each old tag with the first matching command it sees. If another command had already taken that id, Packdeck cannot tell which one you originally tagged.

If a pack's hook changed since you allowed it and the plugin Packdeck wrote earlier for Claude Code, Codex or the Grok Build terminal still holds the old hook while its profile is on, `packdeck hooks` marks a matching settings hook `active-duplicate` and **Library → Hooks** shows **Loads twice** or names the old Codex copy until the next switch or `packdeck dedupe --fix`.

If [an old plugin copy in Antigravity](docs/plugin-parts.md#antigravity-copies) still runs your hook, `packdeck dedupe --check` names that copy, `packdeck hooks` marks your settings hook `active-duplicate` and **Library → Hooks** shows **Loads twice**, even after you change or delete the pack, or rename or delete its profile. Antigravity loads the copy only if it accepts the manifest, no earlier loaded plugin has the same name and `config.json` allows it. A manifest with `"disabled": true` needs `{ "enabled": true }` in `config.json`. One invalid entry in `plugins`, a [repeated key](docs/plugin-parts.md#antigravity-copies) or a file that is not valid JSON makes Antigravity ignore all those settings. In a loaded copy, `"enabled": false` on a native `hooks.json` group turns off just that group, not the plugin. The profile switch alone does not tell you whether the hook runs.

If Antigravity still loads a skill or subagent from that copy and from your personal folder, `packdeck dedupe --check` names the old copy even without `hooks.json`. Home shows **Duplicate load** under **Needs you**. **Library → Skills**, **Library → Subagents** and Antigravity's column in **Who has what** show **Loads twice**. Packdeck includes the copy's skills in Antigravity's loaded skills unless `skills.json` excludes them by folder name.

#### Claude Code mods

A [mod](https://code.claude.com/docs/en/plugins/mods/overview) is JavaScript or TypeScript that a plugin loads through `modules` in a hooks file. **A mod runs with your own access and is not sandboxed: it can read and change your files, run programs and use the network.** Packdeck reads where a mod is declared and never runs, blocks or changes it.

These commands name each mod with its plugin and file:

- `packdeck add`, `packdeck update`, and the drafts `packdeck stage` and `packdeck inspect` show, for one pack. `packdeck confirm` also says when Save does not keep a mod. The other lists then name its entry as one whose file Packdeck's copy does not hold.
- `packdeck hooks list`, for library packs and the plugins Claude Code has installed. With `--json` the list on standard output holds hooks only and the mods go to the error output.
- `packdeck parts [<profile>]`, for library packs, as rows of kind `mod`.
- `packdeck native-plugins`, for installed plugins, including one in `~/.claude/skills` that also has its own `SKILL.md`.

The desktop app names them too: in the review before you save a pack, in **Library → Hooks** and **Library → Plugins**, and on a profile's page, which marks each one it leaves out. In the review, open a mod's **Details** for what it can do and where it is declared. Everywhere else, press the mod: its panel also says whether an installed mod's plugin is on, or when Packdeck's copy of the pack does not hold the file. There is no switch for a mod.

Packdeck writes no mods into a profile's plugin, so switching a profile names each mod of its packs as left out. A `modules` entry Packdeck cannot read, such as one that names a missing file or leaves the plugin folder, is named with the reason. A hooks file, plugin manifest or plugin folder it cannot read is named too. `hooks list` also says when it cannot read Claude Code's list of plugins, or does not read a plugin behind a link that leaves the skills folder, instead of saying there are no hooks.

Packdeck reads `hooks/hooks.json` and the hooks files that `.claude-plugin/plugin.json` names. It does not look at mods a marketplace entry declares, mods loaded with `claude --plugin-dir`, or those in `~/.claude/dev-mods`.

#### Testing a hook

`packdeck hooks test <hook-id>` shows what a test would do without running anything. The preview has:

- the resolved command and argv, with plugin root expansions
- the stdin JSON payload, which you can edit, in the dialect of Claude Code, the Grok Build terminal, Antigravity, Codex, the Grok Build desktop app or Copilot
- the scrubbed environment, without sensitive variables from your shell unless you opt one in with `--env-opt-in`
- the disposable scratch directory, `~/.packdeck/tmp/hook-test-<uuid>`

The hook list and test preview JSON mask sensitive values from the hook's own environment settings, such as tokens and passwords. The hook still gets its configured values when you confirm the run. The explicit source view and the hook's own output can still contain private information.

To run the hook, pass `--run --preview-hash <sha256>` with the exact hash from the preview. Packdeck contains it in a process group, or a Job Object on Windows, and stops it at the hook's configured timeout (including Copilot's `timeoutSec`, which takes precedence over `timeout`) or at the time limit that agent documents for that event when the hook sets none. Passing `--timeout <sec>` replaces the hook's own timeout and is held to the same maximum.

| Agent | Event | Default | Maximum |
| --- | --- | --- | --- |
| Codex | `Interrupt`, `SessionEnd` | 1s | 3s |
| Codex | All other events | 600s | 600s (Packdeck cap) |
| Claude Code | `SessionEnd` (settings) | 1.5s unless overridden | 60s unless overridden |
| Claude Code | `SessionEnd` (pack / plugin) | 1.5s unless overridden | 1.5s unless overridden |
| Claude Code | `MessageDisplay` | 10s | 600s (Packdeck cap) |
| Claude Code | `UserPromptSubmit`, `Interrupt`, `PreModelSwitch`, `PostModelSwitch` | 30s | 600s (Packdeck cap) |
| Claude Code | Other events (`command`/`http`, `agent`, `prompt`) | 600s / 60s / 30s | 600s (Packdeck cap) |
| Grok Build terminal | `SessionEnd` | 1.5s unless overridden | 60s |
| Grok Build terminal | `UserPromptSubmit` | 30s | 600s (Packdeck cap) |
| Grok Build terminal | `PostToolUse`, `Stop`, `SubagentStop` (`SubagentEnd`) | 600s | 600s (Packdeck cap) |
| Grok Build terminal | All other events (including `PreToolUse`) | 5s | 600s (Packdeck cap) |
| GitHub Copilot CLI | All events (`timeoutSec`, alias `timeout`) | 30s | 600s (Packdeck cap) |
| Antigravity | All events | 30s | 600s (Packdeck cap) |
| Grok Build desktop | All events (platform default fallback) | 30s | 600s (Packdeck cap) |

**Try it**, `packdeck hooks test`, and saved guardrails use these user-level overrides:

- [Claude Code](https://code.claude.com/docs/en/hooks#sessionend): `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS` sets the `SessionEnd` budget and the timeout for hooks without their own `timeout`. Set it as an environment variable before launching Packdeck, or as a string under `env` in Claude Code’s user `settings.json`. The settings value replaces the environment value; an empty string clears it. The budget also caps per-hook timeouts, including those from plugins, and `--timeout`. Packdeck still limits a test to 600 seconds.
- [Grok Build terminal](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/10-hooks.md): `GROK_SESSION_END_HOOKS_TIMEOUT_MS` in Packdeck’s launch environment changes the `SessionEnd` default. A per-hook `timeout` or `--timeout` still takes precedence, and the 60-second maximum does not change.
- [Codex](https://learn.chatgpt.com/docs/hooks), [GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/hooks-reference), [Antigravity](https://antigravity.google/docs/hooks), and [Grok Build desktop](https://docs.grok.com/build/agents-window/hooks) document per-hook timeouts but no separate user override for the default or maximum.

Packdeck reads the current user-level values for each preview and run. Project and managed settings are not part of this simulation, and a saved guardrail does not store a timeout.

It keeps up to 256 KiB each of stdout and stderr, reads the verdict the way that harness would, and shows which files changed in the scratch folder before cleaning it up. HTTP hooks stay a dry run unless you pass `--allow-http`. Prompt hooks, agent hooks and Pi or OpenCode extensions are previewed as not runnable and never executed. Test runs never write `approvals.json`.

A verdict says that a hook blocks something only where the agent documents that this answer blocks this event. Packdeck reads the whole answer: the exit code, the exact decision field and value, a reason if the agent requires one, and `continue: false`, which can end a turn that the hook also asked to keep going. A denial that has no effect reads `deny (does not block)`, with a sentence saying why. If no hook can block the event, such as `Interrupt` in Codex, the result says so even when the hook allows it. It does the same for a Claude Code command hook set to `async: true` or `asyncRewake: true` (adding that exit code 2 still wakes Claude with `asyncRewake`), and for a Codex command hook set to `async: true`, including on events that can normally be blocked and after `PostToolUse` or `PostCompact` in Codex. After a synchronous `PostToolUse` in Codex, it also says whether the answer withholds the tool's result from the model.

Packdeck goes by each agent's published hook page, and for Codex also by its published source code and output schemas where the page is silent: exit code 2 with a reason on stderr denies a permission request, Codex then ignores stdout, and for every Codex event that has a command output schema (all events except `SessionEnd`, `PreModelRequest` and `PostModelRequest`), exit-0 JSON answers are checked against that event's schema and rules (rejecting unknown fields, wrong field types, invalid Unicode strings, missing required nested fields such as `hookSpecificOutput.hookEventName`, and event-specific limits). When Codex refuses an answer, the result names the offending field. A hook that fails, for example by crashing, timing out or printing unusable JSON, blocks only when that agent's documented failure setting or default says so for that event. Claude Code and Codex read `onFailure: "block"` on synchronous hooks (Claude Code ignores it on background `async`/`asyncRewake` commands, and Codex skips `async` commands with `onFailure: "block"`), the Grok Build terminal reads `failClosed: true` or `onFailure: "block"`, and the Grok Build desktop app reads `failClosed: true` (where empty output on a gating event also fails closed); undocumented fields are ignored and flagged in preview. Even without a fail-closed setting, GitHub Copilot CLI fails closed on `preToolUse` command errors (while timeouts, HTTP failures and invalid JSON fail open), the Grok Build desktop app blocks permission hooks on invalid JSON or an answer without a valid `permission`, and Claude Code fails `WorktreeCreate` on hook failures or a missing worktree path, fails `WorktreeRemove` on non-zero exits if the directory still exists, and blocks `PreModelSwitch` on timeouts. On exit codes other than 0 or 2, Claude Code still applies valid JSON on stdout (including named `additionalContext` feedback on `Stop` and `SubagentStop`) unless the event is `WorktreeCreate` or `WorktreeRemove` or `onFailure` is `"block"` on an event where hook failures can block, and the Grok Build terminal still honors a `PreToolUse` deny, a `UserPromptSubmit` block or a `Stop` decision (including `additionalContext` feedback) on stdout. User and workspace Antigravity hooks always fail open, while enterprise-enforced `PreToolUse` hooks remain fail-closed. An answer the agent cannot use can count as such a failure, and the result then says that this is why it blocks. Packdeck does not run the agent, check Windows without Git Bash, or (besides Codex and Antigravity's key check) check the rest of the JSON against the other agents' schemas.

In a hook's panel in the desktop app, **Try it → Saved guardrails** saves the current example input as **Expect allow** or **Expect deny**. Preview the saved cases, then verify them as a separate step. On the command line:

```sh
packdeck hooks test <hook-id> --save-case 'Allow status' --expect allow --stdin-file status.json
packdeck hooks test <hook-id> --list-cases
packdeck hooks test <hook-id> --verify
packdeck hooks test <hook-id> --verify --run --preview-hash <guardrail-preview-hash>
packdeck hooks test <hook-id> --remove-case <case-id>
```

Saved guardrails work with local command hooks that have a hashable file. Each case gets a fresh scratch folder, with no environment overrides or HTTP opt-in. The cases stay in the local Packdeck home, so use example payloads, not credentials or private transcripts. A scratch folder does not sandbox a script.

If the hook's bytes or the fixtures change, you need a fresh preview. Verification reports the expected and observed verdict for each case and exits with status 1 on a mismatch. A hook error is not a denial. A passing **Expect deny** case shows that the hook denied. When a case's event cannot be blocked, a denial does not block it, or Codex refuses the answer, a sentence under the case says so. Saving and verifying cases never change hook approvals.

### Translate one MCP server for several agents

Save one JSON spec, for example `linear.json`:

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

### Test an agent from the terminal

`packdeck launch-cmd` builds a command that opens an agent with a test prompt for a skill or subagent. It works with the eight agent CLIs that Infinitary runs (`grok`, `claude`, `codex`, `agy`, `pi`, `copilot`, `kimi` and `opencode`), and it does not touch credentials or embed a PTY. On macOS and Linux, CLI detection checks `~/.local/bin` and Homebrew folders after `PATH`.

1. Run `packdeck launch-cmd --list-harnesses` to see which CLIs and native terminals are detected.
2. Preview a command with `packdeck launch-cmd --skill <name>` or `--agent <id-or-name>`.
3. Add `--launch --preview-hash <sha256>` to open it in your own terminal app, detached, in the workspace directory you chose.

The terminal app is Windows Terminal or PowerShell on Windows, iTerm2 or Terminal.app on macOS, and the default terminal on Linux. On Linux you can set `PACKDECK_TERMINAL` to use another one.

### Open an agent with one profile

A profile's menu has **Open in terminal**, for Claude Code and Codex. `packdeck launch-cmd --profile <name> --harness claude` (or `codex`) does the same from a terminal. The agent in that one window loads the profile's plugins, skills and commands, whether the profile is on or off. Other windows keep what is switched on now, and your agents' settings files stay as they are.

- **Claude Code** gets the set on its command line, with `--settings`. On Windows, Packdeck puts it in a file under `~/.packdeck/windows` and passes that file.
- **Codex** opens with `--profile pd-<name>`, which reads `~/.codex/pd-<name>.config.toml`. Codex loads only plugins it has installed, so turn the profile on once first; you can turn it off again. Codex reads a trusted folder's own plugin settings over that file, so where the workspace folder has some, the command also sets those plugins with `-c`. Packdeck never overwrites a file there that it did not write. Codex saves choices you make in that window, such as the model, into the same file, and Packdeck keeps those lines. If a line Packdeck wrote there is changed, it leaves the file as it is and says so.

Hooks and tool servers need the same yes as when you switch a profile on. Some things load from outside the profile all the same, such as the workspace folder's own skills and settings, instruction files such as `CLAUDE.md` or `AGENTS.md`, hooks, MCP servers and subagents you set up yourself, rules files, and what the agent ships with, such as its built-in skills. Claude Code also keeps its built-in plugins and saved memory. Packdeck lists what it finds before and after it opens the window. While an agent's own folder cannot be opened, or is empty though Packdeck wrote in it, no window opens for that agent. Grok Build is left out until Packdeck has tested it, and Antigravity cannot take a profile for one window.

### Checking your setup with doctor

`packdeck doctor` audits the agents on this computer in one pass. It only reads, and does not even create the Packdeck folder. It reports:

- **Plaintext credentials** anywhere in an MCP server's settings. That includes `env`, `headers`, OAuth settings, a password or key in an address, and a key in the arguments, such as after `--api-key` or in `--env=NAME=value`. Each is named by its field only, and no part of a value is ever printed. A reference such as `${NAME}`, `$NAME` or `{env:NAME}` is not flagged, and neither is a key file's path.
- **Broken links** at any depth in skill, agent, command, prompt and hook folders, or a whole folder that is a broken link. A link is broken if its target is gone or it loops.
- **Drift**, meaning an MCP server defined differently in several agents (command, arguments, address, variable or header names), or a skill whose copies in different folders have different `SKILL.md` text.
- **Overlapping skill descriptions**, where a pair shares most of its rarer words and an agent might pick the wrong skill. This is a note, not a warning. `--threshold` (default 0.6) sets how close a pair must be.
- **Front matter other agents may refuse** in `SKILL.md`, subagent and command files, because it is not valid YAML 1.2. Examples are an unquoted `: ` in a description, `argument-hint: [file] [mode]`, a key given twice, or `yes` for `true`. Some agents accept these and others skip the file. This is a note.
- **Another agent's tool names**, where a skill, subagent or command names tools of Claude Code, Codex or Antigravity and is read by another of those three that is on this computer and has no tool of that name. This is a note. Other agents' tools are not judged, and text inside code blocks is not read.

If doctor cannot read or parse a settings file, skill, subagent file, command file or folder, or a file is too large to read, it lists it as not checked. That counts as a warning. `--json` prints the report as JSON. With `--check`, the command exits with 2 when it finds an error or warning, for use in CI. Notes never fail it.

### Testing which skill an agent picks

`packdeck trigger test "<request>"` shows which skill each agent would probably pick for a request, and changes nothing. It compares the words of the request with the skill text each agent shows its model: names, descriptions and documented trigger phrases such as Claude Code's `when_to_use`, and for Codex, names and relative skill folder locations only unless `[features] omit_skill_descriptions = false` is set in Codex's `config.toml`. Codex shows a profile's skill as `pd-<profile>:<skill>`, such as `pd-release:changelog`, so the profile's name counts too. Rarer words count for more. No model is asked, so an agent's model may still choose differently.

Skills that are switched off or replaced by another folder's copy are never picked. A skill set to run only when you type its name is picked only when the request calls it the way that agent documents: `/release-notes` in Claude Code, Antigravity, both Grok Build apps and Copilot, `$release-notes` in Codex, or `$pd-work:release-notes` for a skill from the profile Work, and `/skill:release-notes` in Pi and Kimi Code. Equal matches are reported as a tie.

To check a description from a script or CI after you edit it, add `--expect <skill>`. The command then exits with 2 unless at least one agent loads that skill and every agent that loads it picks it alone. For a profile's skill in Codex, `<skill>` can be its own name or the full one, such as `pd-work:release-notes`. `--agent` limits the test to one agent, such as `claude`. If any skill folder of a tested agent cannot be read, the check fails and says so. It also fails if Codex is tested and Packdeck cannot read its `config.toml`.

The test does not include skills in a project folder, skills from plugins you installed in the agent itself, or agents added to Packdeck from a manifest. Packdeck does not read the switches in Kimi Code's `config.toml` or OpenCode's skill permissions, so it can still name a skill that is turned off there.

### Reload steps

Packdeck shows reload or new-session steps, only for the agents affected, when you:

- turn a profile on or off
- add a skill to a profile that is on
- remove a profile member
- switch a skill
- set `single-skill-switch`
- restore settings or undo a change in History

The desktop panel keeps one step per affected agent until you dismiss the notice, and later changes add any newly affected agents. Refresh, Scan and changes that need no reload leave the pending steps in place.

### Adding packs

`--skills` limits an add to named folders inside the pack. Repeat it for more than one folder. Packdeck refuses a symbolic link anywhere inside the pack on the way to a folder you name with `--skills` or a path you select in a GitHub URL. Use plain folders and files instead, even if the link points back inside the pack.

When you add or update a pack, Packdeck skips a `plugin.json` that is a link or sits in a linked folder. It still adds the skills and looks for the plugin name and author in other plain manifests.

| Link | What `add` reads |
| --- | --- |
| An existing folder, including `dir/my#folder` or `~/src/github.com/owner/repo` | That folder, not the GitHub repository |
| A skill file | The folder that holds it |
| A commit or a branch | That version |
| `owner/repo#version`, or a GitHub repository link ending in `#version` | That branch, tag or full commit. Any other part after `#`, such as `#readme`, is ignored, and Packdeck says so ([details](docs/importing-skills.md#a-version-at-the-end-of-a-link)) |

- You cannot add the same pack from a different branch.
- Adding the same pack again with `--skills` reads those folders from the copy already on this computer. It is refused if a profile still holds a skill those folders drop. It is also refused if they bring a second, different copy of a skill a profile holds by name, no longer have that skill at the path the profile recorded, or leave out the held skill's folder and bring a different skill of the same name from another folder.
- You cannot give a profile two skills with the same name, or with names that differ only in letter case. If one appears later in a folder the profile holds whole, each agent loads the first of the two (see [Home and your profiles](#home-and-your-profiles)). If two profiles that are on hold the same name, `status` names both profiles.

### Updating a pack

Updates are off by default. To update a pack, go to **Settings → Pack updates**, turn on **Allow pack updates**, choose a pack and press **Update**. From the terminal, run `packdeck setting pack-updates on` and then `packdeck update <pack-id>`. Turning updates on, adding a pack again and switching profiles never check for updates.

An update reads the original folder or link again, following the branch you selected or the source's default branch. An explicit commit stays pinned. Packdeck reports the old and new commits or content fingerprints, or says the copy is current. For a Git source it compares the Git trees of the chosen skills. Changes to unrelated folders do not count as updates, but changes to plugin files the pack uses do. A pack you added directly keeps its `--skills` folders and picks up new skills inside them. A staged import keeps the chosen skills and their retained files, and does not take every new skill in the source.

Before you update, turn off the profiles that use the pack and withdraw its hook and tool server approvals. An update changes the library, not agent settings. Review the new files before you approve parts and turn profiles back on. If a selected skill is missing, a file was edited locally or the fetch fails, the pack is left alone.

Older copies without a saved fingerprint need a matching source or a reproducible Git revision. If the older copy is a direct Git checkout, Packdeck keeps the original in backups the first time it updates it. If Packdeck cannot verify a copy, keep any local edits separately and import it again. Sources chosen by a code parser need a fresh review through Add a link or folder.

### Importing from a link or folder

`packdeck stage import` fetches a public source without an AI connection, inspects its pinned version, and shows its skills, license file and the plugin components it recognises. When you save, Packdeck keeps the commands, subagents, hooks and tool servers of each plugin that holds a chosen skill, as [Importing skills](docs/importing-skills.md) describes.

It takes GitHub links and `owner/repo` shorthand, other public https Git repositories, `.zip`, `.tar.gz` and `.tgz` links, `SKILL.md` links, skills.sh pages, sites with an agent skills index, and plugin `marketplace.json` links. For a local folder, use `stage folder`.

The main safeguards are:

- It refuses http, ssh, `file` and `git://` links, links with credentials and links that need a sign-in.
- It refuses an address on a loopback, private, link-local or other non-public network.
- Every source keeps the 10,000-file, 100 MB and two-minute limits.
- Packdeck never runs npm, npx or any other package manager, install script or command from a source.

[Importing skills](docs/importing-skills.md) lists every source form and every safeguard.

### Drafts

Every import or mix starts as a draft, so you can inspect it before you save. Drafts expire after 24 hours. A build is a draft too, but follows the steps in [Build with AI](#build-with-ai).

1. Stage it with `stage import`, `stage folder` or `stage mix`. A staged mix lists the whole packs and single skills available from the chosen profiles.
2. Inspect it with `packdeck inspect <draft-id>`, or in the desktop review, where **Capability reach** shows what the files could do (see below).
3. Ask your AI. `request` produces a prompt that works with any provider, for you to copy into your own AI app. Review the request before you share it. Packdeck sends it only when you run `send` (see [AI routes and Send](#ai-routes-and-send)). An import's own request has no prompt and is for copying.
4. Save the response as a JSON file with a `selection` array of the offered codes. For a mix, an optional `name` changes the new profile name.
5. Validate the response before you confirm. Validation rejects unknown choices, conflicts and changed previews. An import that holds no skill, such as a plugin with only hooks, has nothing to choose, so you can confirm it as soon as nothing blocks it.
6. Confirm it with `packdeck confirm <draft-id>`.

**Capability reach** explains clues about hook events, commands, files, private data, content controlled by others, network access and references that can change. Packdeck warns when private data, outside content and network access appear together. This static scan does not run code, predict every behavior or approve any part. In the desktop app, **Safety check** in the panel of a skill, hook or tool server shows the clues for that part. A skill's panel also shows a declared `context: fork` and `agent` binding.

A mix request names every pack, including local folders and private repositories, and each single-skill choice shows the skill name and its pack. Review these names before you share the request.

After you confirm:

- An import is saved but not activated.
- A mix creates one new profile, switched off, and does not change its sources.
- A plugin with no skills, commands, subagents, hooks or tool servers is kept in the library and cannot be added to a profile. One with parts can be added whole.

While an import is fetching, its draft ID appears on standard error. Run `packdeck cancel` with that ID from another command to stop the fetch and remove its scratch files. Cancel tells you if the fetch is still stopping. It also removes a completed draft.

## Build with AI

`packdeck stage build` starts a draft for a new skill or plugin written by your own AI app, such as one on your AI subscription.

| Option | Meaning |
| --- | --- |
| `--text` | What it should do |
| `--for` | The agents it is for: `claude`, `codex`, `antigravity`, `grok`; all of them when left out |
| `--kind` | `skill` (the default) or `plugin` |

Then:

1. Run `packdeck stage build --text <request>`.
2. Run `packdeck request <draft-id>`. It prints the whole built-in build prompt, with your words and the agents in it, for you to read and copy. On standard error it also prints the `packdeck send` command that would send the prompt through a connected AI instead. Packdeck sends it only when you run that command (see [AI routes and Send](#ai-routes-and-send)). The fix and review requests below work the same way.
3. Save the AI's reply, unchanged, as a JSON file and run `packdeck validate <draft-id> --draft <json-file>`. Packdeck runs the built-in checks on it.
4. If there are findings to fix, run `packdeck request <draft-id> --fix`. It prints the fix prompt with the current skill files and findings. Validate its reply, and repeat until the checks pass.
5. Save it. Saving writes the checked files, and only those, as new files in a library pack named `built:<name>`. A build draft made through the `packdeck` command counts as agent-made, so you save it as [Build with your own agent](#build-with-your-own-agent) describes. No profile holds the pack, so it is off until you add it to one.

The reply is one JSON object with a `name`, a `description` and `files`. It can hold at most 40 UTF-8 text files, 128 KB each and 512 KB in total. [Building with AI](docs/building-with-ai.md) gives every rule for replies, fix replies and saving.

### Review requests

`packdeck request <draft-id> --review security` or `--review compatibility` prints a review prompt for an import or a build. What it prints is exactly what you copy.

The prompt holds skill files only, in full, as text. It leaves out files that are not UTF-8 text, are too large, are credential stores or hold text that looks like a credential, and names each one with the reason. Your home folder, the Packdeck library folder, the temporary folder and an imported folder are written as `~`, and other local paths as `<local path>`.

[Review requests](docs/review-requests.md) gives every rule. Pass the review reply to `check --review`, as [Built-in checks](#built-in-checks) describes.

## Build with your own agent

Packdeck comes with a built-in pack, `builtin:packdeck-tools`. It has two skills for your own Claude Code or Codex, on your own AI subscription:

- `packdeck-build` builds a skill or plugin as a Packdeck build draft.
- `packdeck-change` turns what you ask for into a change set and stages it for you to apply in the desktop app, as [Change Packdeck from your agent](#change-packdeck-from-your-agent) describes.

The text of the pack is part of Packdeck's own code, so adding it uses no network and no package manager.

```text
packdeck add builtin:packdeck-tools
packdeck profile create "Agent tools"
packdeck profile add "Agent tools" --pack builtin:packdeck-tools
packdeck on "Agent tools"
```

The pack is then on like any other profile's, and Claude Code and Codex load both skills once they reload. The Grok Build terminal gets them through a switched-on profile that holds them, like Claude Code does. Packdeck does not deliver them to Antigravity.

Adding the pack again leaves an up-to-date copy alone and replaces one that an older Packdeck added. Turn its profile off and on to load the new text.

### What the agent does

Ask your agent for a skill or plugin and it follows `packdeck-build`:

1. It runs `packdeck stage build`.
2. It reads the built-in build prompt with `packdeck request`.
3. It writes the files into a folder.
4. It runs `packdeck validate <draft-id> --folder <folder>` and `packdeck check`.
5. It fixes the findings and tells you the draft is ready for you to review.

`packdeck-build` covers building only. The only Packdeck commands it runs are `stage build`, `request`, `validate`, `check` and `inspect`, and it tells the agent never to run any other. So it never adds, stages, confirms, sends or cancels anything else, switches profiles or packs, or reviews skills from a link or a download. It also tells the agent never to install software.

To review downloaded files, copy the review request into an AI chat yourself, or use a connection with tools off, as described above and in [AI routes and Send](#ai-routes-and-send).

### `validate --folder`

`validate --folder` reads every plain file under the folder as the reply's files. The limits and rules are the same as for a JSON reply: at most 40 UTF-8 text files, 128 KB each and 512 KB in total.

- A folder is refused if it is a link, or if it holds a link, a junction or any entry that is not a plain file or folder. No file is read through a link.
- A skill folder holds one folder, named for the skill, whose `SKILL.md` front matter gives the description.
- A plugin's name and description come from its `.claude-plugin/plugin.json`, or from `plugin.json` at its top. Without either, they come from its `.codex-plugin/plugin.json`, `.cursor-plugin/plugin.json` or `.grok-plugin/plugin.json`, in that order.
- A refusal names a file as `files[N]`. N is its place among the folder's files sorted by path as text, counting from zero.

### Saving an agent-made draft

Every build draft staged or validated through the `packdeck` command is marked agent-made, and the mark stays. That includes a build or fix reply taken by `packdeck send`. Packdeck cannot tell an agent from you there, because some agents run commands in a terminal, as your editor's agent may.

A person can save an agent-made draft in one of two ways:

| Way | When it works |
| --- | --- |
| Save in the desktop app | Always; it counts as the person's confirmation |
| `packdeck confirm <draft-id>` in an interactive terminal | Only when the desktop app's Settings switch `Save agent drafts from your terminal` is on (`agentDraftSave: "typed-name"` in `settings.json`) |

`packdeck confirm` shows the draft's name, description and number of findings and asks you to type its name. A wrong name, or input that ends, saves nothing. Your yes holds for the files you were shown, so if the agent validates other files in the meantime, nothing is saved.

The switch is off at first, and only the desktop app can change it. No `packdeck` command does, because your agent could run that command too. While it is off, `packdeck confirm` refuses an agent-made draft without asking and says to save it in the app. From a shell without a terminal it refuses either way. A refusal leaves the draft as it was.

A saved agent-made pack records `agentMade` under `builtWithAi`.

If you call the engine from code, pass `{ person: true }` to confirm an agent-made draft, and optionally the preview `hash` the person saw. A caller that asked for a typed name also passes `via: "typed-name"`, which counts only while the switch is on.

The mark keeps an agent from saving its own draft as one of its ordinary steps. It is not a sandbox. Any program that runs as you, including an agent, can change your files, Packdeck's `settings.json` among them. With the switch on, an agent that runs commands inside a terminal could type the name.

### Change Packdeck from your agent

Ask your agent to switch something on or off, or to put a skill in a profile or take it out, and it follows `packdeck-change`:

1. It reads the list with `packdeck plugins list --json` and the library with `packdeck list --json`.
2. It writes a [change set](docs/plugins.md#change-sets) file with only what you asked for.
3. It runs `packdeck plugins stage <file>`. If Packdeck refuses the set, it fixes the file and stages it again.
4. It tells you the set's steps and that nothing has changed yet.

Staging checks the set as Apply would, and keeps it on the change card in the desktop app's Plugins view, marked as made by your coding agent. While any such set waits, **Needs you** on Home shows one row for them, and its **Review** opens the change card. A set that touches the locked core is not kept, and neither is one the check refuses for any other reason. Nothing else changes until you press Apply on its card. Discard drops the set. Undo on its card takes back the applied set while it is the newest in History. A set nobody applies is dropped after a day.

Only the desktop app's Apply applies a staged set. No `packdeck` command does, because your agent could run that command too. Apply applies the set as its card shows it. If the check reads differently by then, or Apply stops and puts everything back, nothing changes and the card offers the set again with a new check.

`packdeck-change` runs only `plugins list`, `list`, `plugins check` and `plugins stage`. It tells the agent never to apply, switch, undo, restore, add or remove anything itself.

Like the agent-made mark on build drafts, this keeps your agent from applying its own change as one of its ordinary steps. It is not a sandbox. A program that runs as you can still run `packdeck plugins apply` or change Packdeck's files.

## Plugins

Packdeck keeps one list of what it is made of: views, agents, link sources, warnings, AI routes, prompts, packs and profiles, and a locked core that cannot be switched off. `packdeck plugins` prints the list, and the desktop app's Plugins view shows it with a change card and History. A change is a set of operations that Packdeck checks as a whole and applies in one step. You can undo it with `packdeck plugins undo`.

To add a harness Packdeck does not know, [review an Agent manifest](docs/plugins.md#adding-an-agent). The preview lists its folders and the skills found there. Choose a logo or keep the letter tile, then press Apply.

[Plugins](docs/plugins.md) covers the list, the operations, what each switch does, what Undo restores and when it cannot.

## Plugin parts

A profile that holds a whole pack also carries the pack's plugin parts. Packdeck delivers its generated plugin to Claude Code, Codex and the Grok Build terminal, but not to Antigravity.

- Claude Code and the Grok Build terminal get slash commands. Codex gets them as skills.
- Subagents go to Claude Code and the Grok Build terminal.
- Hooks and tool servers go to Claude Code, Codex and the Grok Build terminal, and only after each has its own yes.

To approve a library hook or MCP server, open its panel in the desktop app, read what it runs and its full SHA-256 hash, and press **Allow this file**, or run `packdeck parts allow <part-id>` in a terminal and type `yes`. The desktop app can also take one yes for a pack's whole list from **Needs you** on Home. The yes is tied to the hash of the part's entry, the pack files it runs and the program it starts. It also covers a hook's parsed arguments, if splitting them on blanks as POSIX does gives different arguments from the older whitespace splitting, if an unquoted `~` in them is written out as your home folder, or if a backslash is taken out of double quotes as a shell does. A change to any of these needs a new yes, and hooks that are not affected keep theirs.

Packdeck refuses a part that runs a program which is neither inside the pack nor installed on this computer. It also refuses a part that starts through a package runner, unless you turn on Allow package runners in Settings. That setting is off by default. With it on, you can approve only direct `npx`, `uvx`, `bunx`, `pnpm dlx` and `pipx run` invocations pinned to an exact version. The yes then covers the command and the pack files, not the downloaded package or its dependencies. On Windows, `npx` and `pnpm` stay refused because they are `.cmd` batch files. Downloaders and wrappers such as `env` and `cmd` are always refused.

A profile that holds single skills from a pack carries none of its parts. `packdeck parts` lists every part with its exact command, a remote server's host and its status, names each plugin manifest, hook file and tool server file it cannot read, or that is broken, linked or too large, and each `SKILL.md`, slash command and subagent file it cannot read, or that is linked or too large, with the parts it therefore cannot show, and `packdeck parts deny <part-id>` takes a yes back. `packdeck restore` takes back every yes and removes every hook and tool server from the generated plugins it can verify. Both also remove the generated plugin of each profile you deleted or renamed.

[Plugin parts](docs/plugin-parts.md) gives every rule, including what each agent is given, front matter declarations, what is refused, how the agents' copies are checked and what Restore does.

## Built-in checks

Packdeck scans drafts and stores the findings on the draft. Nothing in the source runs during a scan.

| Draft | Scanned when |
| --- | --- |
| Staged import or mix | It is staged, validated and confirmed |
| Build draft | Each time a reply is validated, and when it is confirmed |

`packdeck check` scans again and prints the findings. Each names its file, line and skill when it has one, and `blocking` says whether it stops you saving the current selection.

### Blockers

A blocker stops `confirm` while it belongs to a skill you chose, or to a file `confirm` always keeps, such as the license or the manifests of a source without skills. The blockers are:

- links
- Windows, Linux and macOS programs, including 32- and 64-bit universal macOS programs
- hidden bidirectional, zero-width or tag characters in Markdown and text files
- references from a skill's instructions to files outside the skill, or into a nested skill that is left out ([full rule](docs/built-in-checks.md#references-outside-the-skill))
- a Markdown or text file that is not UTF-8 text
- a file over 5 MB, a skill over 20 MB, or a `SKILL.md` over 256 KB
- two chosen skills with the same name
- a `SKILL.md` without valid front matter, `name` or `description` ([full rule](docs/built-in-checks.md#skillmd-front-matter))
- in a mix, a choice the new profile could not switch on

### Warnings

Warnings never block saving:

- scripts
- network commands
- long encoded strings
- text piped into a shell
- prerequisite steps that install or download software
- paths where secrets are kept, such as `~/.ssh`, `~/.aws`, `.env`, keychains and browser profiles
- wording that tells an agent to skip approval or hide what it does
- broad `allowed-tools`
- hidden HTML comments
- a skill name already in the library
- hooks and tool servers, each with the exact command it starts, including those a kept command's, subagent's or skill's front matter declares

By default, a tool server started through a package runner such as `npx` or `uvx` is listed under `switchOnBlocked`, and Packdeck will not switch it on. If you turn on Allow package runners in Settings (`packdeck setting package-runners on`), you can review direct `npx`, `uvx`, `bunx`, `pnpm dlx` and `pipx run` invocations pinned to an exact version for exact-byte approval. Wrappers, downloaders, unpinned versions and other runners stay blocked. A server started in a way Packdeck cannot follow is listed there too and marked `unverified`. [Tool servers](docs/built-in-checks.md#tool-servers) lists every case.

### More about checks

- Each draft also stores compatibility rules for Claude Code, Codex, Antigravity and the Grok Build terminal ([details](docs/built-in-checks.md#compatibility-rules)).
- `packdeck prompts` lists the built-in prompts with their versions, and `packdeck prompts <prompt-id>` prints one in full ([all built-in prompts](docs/prompts.md), [details](docs/built-in-checks.md#prompts)).
- [How a scan reads files](docs/built-in-checks.md#how-a-scan-reads-files) covers links, folder boundaries and skills already on this computer.

### AI review replies

`check --review security --reply <json-file>` or `--review compatibility` adds the findings from an AI reply beside Packdeck's own, as advice. They never remove, change or downgrade a built-in finding, and never change whether the draft is blocked.

A reply must be a single JSON object of at most 256 KB with only the keys its prompt names. Anything else is refused and changes nothing.

## AI routes and Send

With `packdeck send` you do not have to copy a request into your own AI app and paste the reply back. In the desktop app, Send beside Copy prompt does the same for the request on screen, using its sha256. Settings connects and disconnects the Codex and Grok Build accounts the way `packdeck account connect` does.

| Request | Can be sent |
| --- | --- |
| A mix's request | Yes |
| A build draft's build and fix requests | Yes; through Antigravity only when the draft is not a copy of a skill |
| A build draft's review requests | Yes, through Claude Code, Codex or Grok Build; never Antigravity |
| An import's review requests | Yes, through Claude Code, Codex or Grok Build; never Antigravity |
| An import's own request | No: it is a list of choices with no prompt to send |
| Create's revise requests | Yes, through Claude Code, Codex or Grok Build; never Antigravity, because a revised skill's files may be untrusted |
| Create's Library Organizer request | Yes, through Claude Code, Codex or Grok Build; never Antigravity |
| Create's Ask request | Yes, through Claude Code, Codex or Grok Build; never Antigravity |
| Ask Packdeck's request | Yes, through Claude Code, Codex or Grok Build; never Antigravity |

### Ask

Ask is a private conversation that remembers what was said. Each request shows the last 20 messages and a list of your skills, unless you untick the list. The list has each skill's name, tags and a short description, with paths and credentials screened out.

A Send or a pasted reply keeps the question and the answer on this computer until you press Delete conversation. They are stored in a folder only your account can open, beside the sign-ins in Packdeck's accounts folder and never in the library. If that folder is a link, or other accounts can open it, Ask reads, writes and deletes nothing and says why. Forget history keeps the thread but leaves what was said so far out of every later request.

**Attach a skill** includes readable text files from one skill, for the next question only. The preview lists what is included and what is left out, and shows the whole request. Packdeck leaves out links, non-text files and possible credentials, and reads at most 128 KiB of attachment content. To check which files belong to the skill, it separately reads up to 128 KiB of local declarations, including declarations inside that folder. If the text it would send changes, Packdeck asks for a fresh preview.

Ask can suggest switching off an installed skill when a Codex setting identifies that exact file. It does not offer switches that affect a name or folder shared by other skills or harnesses. The **Switch off** button names the copy whose Codex setting it changes, and **Keep as is** dismisses the suggestion. The press also updates every profile that is on in the same step, so if one of them holds the skill, Codex gets the profile's copy instead. If Packdeck cannot record the final result, it does not offer the same switch again. Check the Library for the current setting.

### Ask Packdeck

In Ask Packdeck you change the [plugin list](#plugins) by talking. Press Ctrl+J (Command+J on macOS) or choose **Ask Packdeck** from the search box to open or close it. It docks beside every view. In a window 1100 px wide or less it floats over the right of the view, and if **Talk panel** in Settings is set to **Thread in Create**, it opens as a thread there. Its conversations are kept in the same private folder as Ask's, and each lists only its own.

Each message is a request you can read in full before Copy prompt or Send. The request, prompt `change-plan` version 1, holds your message, the conversation so far, each plugin's id, kind, state and one-line description, and the change-set format. It holds no skill file. As in Ask, local paths are screened out and possible credentials are refused. The reply is an answer in plain text and at most one change set, within 64 KB. Any other reply is refused and nothing is kept.

The change set shows on a card under the answer. The card lists each step of the plugin list's check, with an Agent's folders and the skills found there, and has the raw reply folded away. **Apply** applies the set exactly as the card shows it, the way the Plugins view does, and **Discard** sets it aside. If the set is refused, the card gives the reason for each refused operation and offers no Apply, and nothing changes. If Apply stops and puts everything back, the card offers the set again with a new check. After Apply, **Undo** on the card takes the set back while it is still the newest in Plugins' History.

Packdeck makes one call with no tools, so the AI never changes anything itself. Only your press does. A set may also add or remove an [Agent](docs/plugins.md#adding-an-agent). If a reply has a logo link, Packdeck fetches it once, when the reply arrives, with the same checks as the Plugins view, and keeps the image with the answer. The card shows the image, or a letter tile if the link could not be fetched. Later checks and Apply use the kept image and never reach the link again.

### Improve, Fork and the Library Organizer

**Improve with AI** and **Fork** in a skill's panel copy an installed or library skill into a build draft named `<name>-improved` or `<name>-fork`. The original is never written. The thread shows a side-by-side diff against the original's files and names changed line endings. If a file is too long to line up, it shows both sides whole, 500 lines at a time.

Save adds the result as a new local `built:` pack, switched off, without changing any harness settings. Adding the copy to a profile keeps it off until you enable it. Enabling it for one harness makes it available only to that harness in the profile.

If the files still match the copy Packdeck prepared, the pack says **Local copy**. If a reply changed them, **Built with AI** credits the reply that produced the saved version, not reviews, earlier versions or byte-identical replies. For a pasted Revise, Packdeck records the verified request digest without attributing it to a provider.

**Tidy my skills** in Create (type "Tidy my skills" in Create or choose it from Search or ask) suggests tags and looks for duplicates. Each request covers one batch of at most 300 skills and 100 KB, with one line per skill. The line has an id local to the request, the name, agents, tags, a description of at most 160 characters with local paths removed, and a 16-hex fingerprint. No skill file leaves your computer. Previous batch and Next batch choose which batch is tagged. Batches can be smaller for skills with many files, so that Packdeck can recheck the selected files just before it saves a reply or applies tags.

Packdeck first shows an audit it makes offline, which scans the library whatever batch you are on. Skills with the same fingerprint are duplicates, and skills with the same name but different fingerprints have drifted. If Packdeck could not scan an installed root completely, it names the root and continues with the others. A skill with a link, or with an unreadable or oversized file, gets no fingerprint and is left out of the audit.

One scan of a skill's files gives both the fingerprint and a separate exact local revision, within limits of 8 MiB read, depth 8 and 2,000 entries. A skill left out of the audit can still be tagged if that revision fits. If the revision cannot be read in full, the skill is left out of tagging too, and the request shows how many were left out.

Packdeck accepts only keys from the request you reviewed. A checked reply stays with that exact batch when you change batches or restart, and an audit update outside the batch does not invalidate it. If Packdeck cannot verify a saved reply, it shows a warning and still shows the audit and the new request. Nothing is tagged until you press Apply for the tags you left ticked.

### Sending a request

1. Read the request. Run `packdeck request <draft-id>` with the options that request takes: `--text <request>` for a mix, none for a build, or `--fix` or `--review security|compatibility`.
   - A mix's request prints the full request text as `prompt` and its `sha256`.
   - A build, fix or review request prints the prompt itself, followed on standard error by the `packdeck send` command with its sha256.
   - `--json` prints both.
2. Send it. Run `packdeck send <draft-id> --agent codex --request <sha256>` with the same options. Packdeck renders the request again and refuses if its sha256 differs, so it sends only the text you read.
   - Once a draft has expired, its request is refused before anything is sent.
   - A mix, fix or review request is also refused once the preview it was made from has changed.
3. Packdeck sends it and applies the reply.
   - On Codex and Grok Build, Packdeck makes one streamed call with no tools, with the built-in Send prompt as its system prompt.
   - On Claude Code, it starts the program you installed once for one prompt, with its tools off.
   - On Antigravity, it starts your `agy` once as `agy acp` for one prompt, as its own agent with its own tools, and asks you about each permission it requests. From a command line, run this Send yourself in a terminal.
   - The reply goes through the same step as a pasted one: `validate` for a mix, build or fix reply and `check --review` for a review reply.
   - Packdeck first renders the request again, so a reply is applied only while the draft still shows the request it answers. A reply refused there changes nothing.

A Send is limited to ten minutes, and each reply to the size its paste step takes. Press Ctrl+C, or run `packdeck cancel <draft-id>` from another command, to stop a running Send. It then applies nothing. [AI routes and Send in detail](docs/ai-routes.md) gives the limits and what each applied Send records.

### Routes

`packdeck routes` lists each agent's route and whether it is ready:

| Agent | Route | Default model |
| --- | --- | --- |
| Codex | Your ChatGPT plan, through `chatgpt.com/backend-api/codex/responses` | `gpt-6.1-terra` |
| Grok Build | Your SuperGrok or X plan, through `api.x.ai/v1/responses` | `grok-4.7` |
| Claude Code | Your Claude plan, through the Claude Code program you installed and its own sign-in | `sonnet` |
| Antigravity | Your Google plan, through the `agy` you installed and its own sign-in | Your `agy` setting |

Use `--model` to ask for another model on the same route.

The Codex and Grok Build routes are off until you connect an account with Packdeck's own sign-in. The Claude Code route uses the sign-in of the program you installed. The Antigravity route is ready when `agy` is found. Sign in by running `agy` yourself, since Packdeck never reads that sign-in. [The Antigravity route](docs/ai-routes.md#the-antigravity-route) explains what a Send does and what Google's terms ask.

There is no paid fallback. Packdeck never reads the Codex or Grok programs' logins, `~/.pi`, or API-key variables such as `OPENAI_API_KEY` or `XAI_API_KEY`.

### Accounts

| Command | What it does |
| --- | --- |
| `packdeck account connect codex` | Signs in to ChatGPT the way the Codex program does, through the browser |
| `packdeck account connect grok` | Signs in to xAI with a device code |
| `packdeck account list` | Shows each connected account's email and expiry, never a token |
| `packdeck account disconnect <id>` | Removes a connected account |

A local code plugin can also [pick the backend and model](docs/ai-routes.md#code-routes) for a Send, and another can [read a link](docs/importing-skills.md#link-source-parsers) for an import. Each shows what it chose before anything is sent or fetched.

[AI routes and Send in detail](docs/ai-routes.md) covers each sign-in, where accounts are kept, and exactly how the Claude Code and Antigravity programs are run.

## Homes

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

### Command time limits

Packdeck stops a command after five minutes and reports it as a failure. This covers each `git` command it runs to add a GitHub pack, and each `claude` or `codex` plugin command it runs when it applies or restores settings.

Set `PACKDECK_COMMAND_TIMEOUT_MS` to a whole number of milliseconds above zero to change the limit. Any other value stops Packdeck with an error before it does anything. `packdeck stage import` keeps its own two-minute limit for its git commands.

[Agent commands and Codex plugins](docs/agent-commands.md) explains when Packdeck runs these commands, how it holds and stops them, and when a Codex plugin counts as Packdeck's.

### Installed plugins

You may already have a pack installed as a plugin in Claude Code, Codex or Antigravity. Packdeck switches that installed plugin when a profile holds the pack as a whole, even beside other members. The installed plugin is on only when a profile that holds only that pack is on, however many times the profile lists it whole.

`single-skill-switch` is off by default, so a profile that holds single skills from the pack does not switch the installed plugin. If you turn it on with `packdeck setting single-skill-switch on`, an installed plugin stays off once any profile holds a skill from that pack, unless a profile that holds only that pack is on. `status` shows the setting. If Packdeck cannot open an agent's folder or a folder of subagents, or finds an agent folder it wrote in empty, or a linked Grok folder it wrote in missing, `packdeck setting single-skill-switch` (and the toggle in Settings) saves the setting, updates the other agents, keeps its record of what it wrote in the unavailable folder and names it; once the folder is available again, your next profile switch brings it up to date (including releasing an installed plugin once the setting is off).

Turning the setting off restores the previous installed-plugin setting in Claude Code, Codex and Antigravity when no whole-pack profile still manages it. Removing a profile member also restores it when no profile still switches the pack. A setting that changed since Packdeck wrote it, or whose record from an earlier version does not name the value Packdeck last wrote (such as an older Codex takeover record), is left alone and named in the switch notice for both turning the setting off and removing a profile member.

Packdeck turns plugins on and off in Claude Code through its settings only. It asks Claude Code to install a profile's plugin only when that profile [needs it](docs/agent-commands.md#when-packdeck-runs-an-agent-command), so most switches run no command. It does not run Antigravity commands.

For Codex, Packdeck installs enabled profile plugins from its local marketplace, also only when they need it, and switches them in Codex settings. `packdeck restore` also uninstalls the Codex profile plugins this Packdeck library installed, and the Claude Code ones it recorded. Restoring Codex installs requires agent commands; for Claude Code, Restore without them names the commands to run instead.

For the Grok Build terminal, Packdeck publishes each switched-on profile plugin to `$GROK_HOME/plugins/` and enables it in `config.toml` itself (see [Agents and folders](#agents-and-folders)). It does not remove any Grok plugins installed by an earlier version.

## Windows isolation probe

The optional [Windows integrity probe](test/windows/integrity-probe.cs) checks whether a Low-integrity child can read a dummy Packdeck library or load an inert hook when both files have explicit Windows no-read-up labels. It does not need a provider, a registered profile, or an account.

Run these commands from the project root in non-elevated, 64-bit Windows PowerShell. Replace `<scratch-directory>` with an existing disposable directory:

```powershell
$scratch = '<scratch-directory>'
$build = Join-Path $scratch ('probe-build-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($build)
try {
    $exe = Join-Path $build 'integrity-probe.exe'
    & "$env:windir\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /noconfig /r:System.dll /target:exe "/out:$exe" .\test\windows\integrity-probe.cs
    if ($LASTEXITCODE -ne 0) { throw 'The probe did not compile.' }
    & $exe $scratch
    if ($LASTEXITCODE -ne 0) { throw 'The probe did not pass.' }
} finally {
    [IO.Directory]::Delete($build, $true)
}
```

The child lowers its own process integrity before reading either fixture. Windows does not deny reads by default, so this check says nothing about unlabeled files, provider startup, or provider hook discovery. A passing probe does not qualify a subscription connection.

## Files

- `src` holds the engine and the `packdeck` command (`cli.ts`).
- `desktop` holds the Electron app. Its panel code is in `desktop/src/panel`. `desktop/scripts/media` records the release media from a scratch home, and `desktop/scripts/measure` holds the speed check.
- `runner` holds the sandboxed worker that runs local WebAssembly views, in Rust, with its Linux, macOS and Windows launchers.
- `docs` holds the pages linked above and the media in `docs/media`.
- `scripts` holds the generator for `docs/prompts.md`.
- `test` holds the tests that `npm test` runs.

## License

[MIT](LICENSE)
