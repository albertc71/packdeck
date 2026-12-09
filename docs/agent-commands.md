# Agent commands and Codex plugins

The README's [Homes](../README.md#homes) section names the folders Packdeck uses and the time limit on the commands it runs. This page says how Packdeck holds and stops those commands, and when it counts a Codex plugin as its own.

## How agent commands are held

An agent command runs with everything it starts held together, in its own process group on macOS and Linux and in a job object on Windows.

- Packdeck treats the command as finished only once everything it started has stopped.
- At the time limit it stops all of it and waits for it before it reads or restores that agent's settings.
- If it cannot confirm they stopped, Packdeck stops with an error instead, and a restore leaves that agent's settings files as they are while it rolls back the others.
- Stopping the `packdeck` command, such as with Ctrl+C, also interrupts a running agent command and any program it left running, and kills what is still running five seconds later.

While an agent command an earlier Packdeck started may still be running, including one started in another Windows sign-in session, which Packdeck cannot check, Packdeck refuses to apply or restore settings. Its record is a folder under `commands` in the Packdeck home, which the error names.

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

To let Packdeck switch and install it again instead, you can remove the plugin with `codex plugin remove`, run with `CODEX_HOME` set to the Codex home the message names. A `codex` command run by hand uses your terminal's own `CODEX_HOME` or Codex's default, which may not be the home `PACKDECK_CODEX_HOME` points Packdeck at.

Packdeck likewise gives up a plugin before `packdeck restore` asks Codex to remove it. So a removal that fails or is interrupted may leave an intact copy that Packdeck no longer manages; you can remove it the same way.

A plugin from Packdeck's marketplace that `packdeck restore` leaves installed keeps its entry in Codex's settings and Packdeck's marketplace registration, so Codex still finds it and keeps it switched as it was. Restore puts back Packdeck's other Codex settings.
