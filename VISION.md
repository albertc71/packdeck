# Vision

`Packdeck` exists so that a person can switch the skills and plugins of their AI coding agents on and off together, and put every change back exactly.
It serves someone who runs several coding agents on one computer, such as Claude Code, Codex, Pi or Grok Build.
It turns their skill folders and settings into profiles, and it keeps a record of every change it made.
It owns exactly one thing: switching agent skills and plugins on one computer, and taking those switches back.

## Packdeck changes only what it can match to its own record

Packdeck edits only the entries it added to an agent's settings, except that, through a switch plugin, it can change an existing entry after Apply and records what it wrote; Packdeck reads a settings file again just before it writes.
A file or folder that someone edited by hand is left as it is and named, never overwritten or removed.
Packdeck does not edit the text of a skill file a person already has; where an agent has no settings switch, it moves the whole folder to quarantine and records the move.
The Grok Build desktop app, formerly Cursor, has no settings switch for a single skill, so Packdeck moves the skill's folder, under the same ownership rule.
Packdeck removes a duplicate skill copy only after it shows that copy to the person, and never silently.
Restore puts back the exact bytes of a settings file that held nothing else, and it undoes only Packdeck's own items.

## Code runs only on a yes for its exact bytes

A hook or tool server runs only after a person gives a yes for its exact config and files, typed for each part or given by one press on a pack's full list shown on screen, and a changed file needs a new yes.
A pack part is refused when it starts through a program that downloads code, or through a wrapper such as env or cmd.
A pack part that starts through a package runner is refused unless the person has turned package runners on in settings; the yes still binds its exact bytes.
An interpreter runs only a script inside the pack, and a file outside the pack is refused.
A local code view runs only in the isolated Linux worker, and on macOS only once that worker is verified there, after a person reviews its full SHA-256 and types yes.
Hooks, yes prompts and restore paths stay visible to every person and are never hidden to simplify the app.

## Nothing leaves the computer unless the person chooses it

Packdeck sends a request to an agent only when a person sends a request they can read, by pressing Enter in the chat or Send anywhere else, or, for the safety check alone, when the person has turned that automatic check on in settings.
An agent that has tools is run as itself, on the person's own sign-in, and its permission questions go to the person.
A person may sync profiles to a second computer; approvals and history stay on each computer and are never synced.

## Failures are named, never guessed

When a file cannot be read or matched to Packdeck's record, Packdeck leaves it alone and says so.
A switch that fails part way is undone, or its error names each copy that still holds the change.
Live use of a provider is switched off when it is unsafe, and its local files and history stay.
A time limit in a test counts from the program's own start, so a busy machine cannot fail it before the program runs.

## One engine serves both front ends

The packdeck command and the desktop app share one engine and one library, so a profile made in one shows in the other.

## Scope

Packdeck is not a marketplace or an installer for agent plugins, and it bundles no curated packs.
It runs Claude Code's and Codex's own plugin commands only to install, and on Restore to uninstall, the plugins it makes from a person's profiles, and never another agent's install or enable command, such as `grok plugin install`.
It runs `agy` only when the person sends a request that way (as `agy acp`, unchanged) or launches a test in their native terminal (as `agy -i`, unchanged), and never to sign in or to switch or install anything.
It is not a sandbox: a program running as the same account can still edit what Packdeck wrote, and a yes does not stop that.
Each pack is added by a person, from a link or a folder, and Packdeck updates it from its source only when the person turns that setting on, showing each update it takes.

A change aligns when it makes a switch, a restore or an approval act only on entries that Packdeck can match to its own record.
A change should be resisted when it writes into an agent's settings or a skill folder without a record of what Packdeck put there, or lets any hook, tool server, view or pack part run without a yes for its exact bytes.
