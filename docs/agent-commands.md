# Agent commands and Codex plugins

[Homes](homes.md) names the folders Packdeck uses and the time limit on the commands it runs. This page says when Packdeck runs those commands, how it holds and stops them, and when it counts a Codex plugin as its own.

## When Packdeck runs an agent command

A switch turns plugins on and off through each agent's settings, never through a command. `packdeck restore` sends the commands that [uninstall Claude Code's](#when-restore-uninstalls-a-claude-code-plugin) and [Codex's](#when-a-codex-plugin-counts-as-packdecks) profile plugins. The only commands a switch sends are the ones that install a profile's plugin: `claude plugin marketplace add` and `claude plugin install` for Claude Code, on or off, and `codex plugin add` for Codex, when the profile is on.

After writing the settings, Packdeck reads each agent's own records from disk and skips a profile's install only when all of these hold:

- this switch changed neither the profile's on or off state nor its plugin's files;
- the agent reported success the last time Packdeck asked for that install, which Packdeck keeps in `agent-installs.json` in its home, for each home of an agent;
- the agent's settings and records name this library's marketplace;
- the installed copy is where it belongs: for Claude Code, its install record and that folder; for Codex, exactly one version folder, of the version Packdeck generates now and the very copy its install left.

Anything missing or different runs the install, and so does an unreadable `agent-installs.json`. So the next switch of any kind repeats an install that failed, and the first switch after an Undo that put settings back installs every profile's plugin again. Several changes applied as one set are decided once, after the last of them.

When the Packdeck home is a link or sits under one, Packdeck keeps and checks the publishing record in the folder the link points to. When checking the record and whether Packdeck published a plugin, it still refuses links below that folder. If the link changes destination while Packdeck is preparing a plugin, the switch stops before the installs. If the record is missing, a successful switch installs again and writes a fresh record. Later unchanged switches skip those installs. If Packdeck cannot keep a usable record, it retries the installs on each switch that reaches that step.

Two of Claude Code's own files need mending by hand when they are not valid JSON. With such an `installed_plugins.json` the switch stops with an error that names the file. With such a `known_marketplaces.json` Claude Code refuses the commands, so every switch sends them again and reports that they failed until the file is mended or removed.

Packdeck does not compare the files inside an installed copy. If one is damaged, turn its profile off and on again, which always installs it anew.

Claude Code turns a plugin on when it installs it, so Packdeck then sets it back to how the profile is switched. If it cannot, its notices name the plugin.

## When Restore uninstalls a Claude Code plugin

After it has put the settings back, `packdeck restore` runs `claude plugin uninstall <plugin> --scope user --keep-data` for a profile's plugin only when all of these hold:

- Packdeck's record of the settings it changed names the plugin for that Claude home;
- `plugins/known_marketplaces.json` still leads `packdeck` to this library's folder;
- the restored `settings.json` no longer names the plugin;
- Claude Code lists it as installed for the user, not only for a project;
- agent commands are on, and this is the Claude home Packdeck uses now, since a command reaches only that one.

Packdeck then reads Claude Code's list again rather than trust the command's answer. It names every plugin from its marketplace that is still listed, with the exact command that removes it, and for one installed for a project, the folder to run it in. That includes the plugins an earlier Restore left, because Packdeck's record of them is gone by then.

While Packdeck cannot open Claude Code's `plugins` folder, it can read neither that list nor the marketplace list. Restore then names the folder once and changes nothing in it; run it again once Packdeck can open the folder.

A failed uninstall never stops the Restore. Packdeck stops at the first one that fails, since each could take the whole time limit, and names the rest.

Restore deletes no copy in Claude Code's `plugins/cache/packdeck`. Claude Code marks a copy when its plugin is uninstalled and clears it about two weeks later, but only while some plugin is installed. When none is installed, Restore names the cache folder. You can delete it if it contains only old Packdeck plugin copies. If Packdeck cannot check the contents or finds unrelated files or folders, keep the cache. The Restore window marks the earlier deletion advice in Full details as no longer applicable.

## How agent commands are held

An agent command runs with everything it starts held together, in its own process group on macOS and Linux and in a job object on Windows.

- Packdeck treats the command as finished only once everything it started has stopped.
- At the time limit it stops all of it and waits for it before it reads or restores that agent's settings.
- If it cannot confirm they stopped, Packdeck stops with an error instead, and a restore leaves that agent's settings files as they are while it rolls back the others. The one exception is the [uninstall of a Claude Code plugin](#when-restore-uninstalls-a-claude-code-plugin), which comes after the settings are restored: Restore says the command may still be running, names the plugins left and goes on. The next switch or restore refuses until that command has stopped.
- Stopping the `packdeck` command, such as with Ctrl+C, also interrupts a running agent command and any program it left running, and kills what is still running five seconds later.

While an agent command an earlier Packdeck started may still be running, including one started in another Windows sign-in session, which Packdeck cannot check, Packdeck refuses to apply or restore settings. Its record is a folder under `commands` in the Packdeck home, which the error names.

### Windows PCs that limit PowerShell

On Windows a small launcher makes the job object and starts the agent command in it. Which program runs the launcher depends on the Node.js that Packdeck runs on:

| Packdeck | Launcher |
| --- | --- |
| The `packdeck` command on Node.js 26.1 or newer | That Node.js, through its own `node:ffi` module |
| The same on an older Node.js, or one without `node:ffi` | Windows PowerShell |
| The desktop app for Windows, and the `packdeck` command it installs | The `node.exe` that comes with the app |

`node:ffi` is still experimental in Node.js. Before the first command, Packdeck checks that it is there and can call Windows, and uses Windows PowerShell when it cannot.

Some organisations limit PowerShell to a mode (Constrained Language Mode) in which it cannot make a job object. Where PowerShell is limited, only the Node.js launchers work. On an older Node.js, Packdeck checks for the limit before it starts the agent command: the command does not run, the switch lists it as failed, or the Send or hook test fails, with an error that names the limit and the Node.js version to install, and no record stays behind to block the next switch. The same limit keeps an older Node.js from checking a record an earlier Packdeck left, so Packdeck then refuses to apply or restore settings until you run it on Node.js 26.1 or newer.

On an older Node.js with limited PowerShell, Packdeck can still write settings files that inherit all their access rules or give full access to you alone, but it refuses to change files with other custom rules.

Packdeck's private-file checks for saved accounts use only PowerShell commands that the limit allows, with every supported Node.js. So do the three steps that a switch leaves to PowerShell when it moves a folder or a single file to or from `~/.packdeck` on another disk: the first finds out whether Windows keeps something with a file that a copy would lose, or that someone added to an unfinished copy, the second looks up what kinds of disk a folder moves between, and the last gives the finished copy its place. The desktop app reads your user PATH through PowerShell or, where that is limited, through the `node.exe` that comes with the app, and never writes it to a file.

## When a Codex plugin counts as Packdeck's

A Codex plugin counts as Packdeck's, so that `packdeck restore` uninstalls it, only when both hold:

- Codex reports that Packdeck's own install of it succeeded;
- Codex still keeps the copy that install left.

A copy removed and installed again by hand is no longer Packdeck's.

Packdeck tells copies apart by the identity of each cached version folder, which needs a file system that reports a folder's creation time. It reads that folder only while the Codex home still leads to the place Packdeck recorded and nothing from it down to each version folder is a link; a copy reached otherwise, or whose plugin folder in the cache cannot be listed, is one Packdeck cannot verify. Where Codex's home has none, such as a Windows drive mounted in WSL:

- no Codex plugin counts as Packdeck's, and `packdeck restore` leaves each one installed;
- when Packdeck installs a Codex plugin there, it says so in its notices.

When Codex reports an install succeeded but leaves no copy in its cache, the notices say that instead, and Packdeck does not manage that plugin.

`packdeck restore` leaves a copy it cannot check installed, with its Codex settings and its record, and says so; a later restore removes it only once Packdeck can read it again and it is still the copy Packdeck's install left.

## Checks before Codex installs or removes a copy

Just before it asks Codex to install or remove a copy, Packdeck checks once more that Codex's settings file is still where it wrote it; it opens that settings file only once its place is confirmed and only as a plain file, and reads it only from the file it found at that place. It reads the settings, looks at the copy in Codex's cache, reads the settings again and looks at the copy once more, and last checks that the settings file's place still holds the same file, with the same size and modification times as at that last reading.

- Before an install, the settings it read must still name, in Packdeck's marketplace table, the marketplace it wrote, while other settings in that file may have changed before that reading.
- Before a removal, `packdeck restore` compares the settings with the reading that decided the removal.

These checks follow one another and hold nothing in place: the copy is last looked at before the settings file's version is checked, and the version before its place, so each can be out of date by the time Codex acts, and so can all of them while Codex itself carries out the command. When a check finds a change, a switch sends no install and says so, and a restore sends no removal, keeps the edit and the record, and stops with an error, so a later restore can finish.

With agent commands on, a switch writes no Codex settings while the Codex home they are about to be written in holds a copy of a profile's plugin this library cannot verify it installed, as described under [Plugins Packdeck cannot verify](#plugins-packdeck-cannot-verify), even if the home led elsewhere when the switch began.

## Plugins Packdeck cannot verify

An install that fails, times out, cannot be confirmed stopped, or is running when Packdeck itself is stopped may still leave the plugin installed. Packdeck cannot tell that copy from one installed by hand from its marketplace, so it leaves the plugin alone.

While such a plugin, or any other Packdeck profile plugin this library cannot verify it installed, stays in Codex's cache:

- Packdeck refuses to switch profiles, skills or settings while agent commands are on, saying it cannot verify it installed that copy.
- `packdeck restore` still works: it puts back Packdeck's other changes and leaves that copy installed.

When Packdeck cannot check Codex's cache only because a folder cannot be opened, it still refuses switches with agent commands on and names that closed folder without advising `codex plugin remove`. Once you can open it, try again so Packdeck can check it; if the copy was never recorded or is not the one Packdeck installed, the ownership refusal then applies.

For a copy Packdeck can inspect and cannot verify it installed (rather than a closed folder), to let Packdeck switch and install it again instead, you can remove the plugin with `codex plugin remove`, run with `CODEX_HOME` set to the Codex home the message names. A `codex` command run by hand uses your terminal's own `CODEX_HOME` or Codex's default, which may not be the home `PACKDECK_CODEX_HOME` points Packdeck at.

Packdeck likewise gives up a plugin before `packdeck restore` asks Codex to remove it. So a removal that fails or is interrupted may leave an intact copy that Packdeck no longer manages; you can remove it the same way.

A plugin from Packdeck's marketplace that `packdeck restore` leaves installed keeps its entry in Codex's settings and Packdeck's marketplace registration, so Codex still finds it and keeps it switched as it was. Restore puts back Packdeck's other Codex settings.
