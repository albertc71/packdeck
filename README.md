# Packdeck

Packdeck switches skill and plugin profiles on this computer for Claude Code, Codex and Antigravity. Profiles stack: each has its own on/off switch, and a profile can mix single skills from different authors or hold a whole pack. Grok Build profile and skill switching is unavailable until Packdeck can change its settings without risking concurrent edits. Packdeck refuses switches that include a skill from Grok Build's skills folder. If an identical skill also exists for a supported agent, use `--pack` to select that supported copy.

The `packdeck` command and the desktop app share the same engine.

Packdeck keeps a library under `~/.packdeck`. It packages each profile with local copies of its skill files so agents can install it. It does not edit skill files you already have. It backs up each settings file before the first change, changes only its own entries, and re-reads each file just before writing. Packdeck keeps Windows line endings when it edits Claude Code and Codex settings. `packdeck restore` puts those entries back, turns saved profiles off, and releases individual skill switches. If an earlier Packdeck version recorded Grok settings, restore refuses without changing settings until Grok restore is safe.

## Desktop app

The desktop app in `desktop` runs on Windows, macOS and Linux. Its window has three tabs: Profiles, Library and Settings, with a reader for skill files. It can add and remove packs, scan existing skills, build and switch profiles, read skill files, and restore Packdeck's settings changes. Remove a pack's members from profiles before removing the pack. If Packdeck manages an individual skill switch from that pack, restore settings before removing it. See [desktop/README.md](desktop/README.md) to run it and build its installers.

## Commands

```text
packdeck add <github-link-or-folder> [--skills <folder>]
packdeck stage import <public-github-link>
packdeck stage folder <folder>
packdeck stage mix --name <name> --profile <profile> [--profile <profile> ...]
packdeck inspect <draft-id>
packdeck check <draft-id> [--review security|compatibility --reply <json-file>]
packdeck prompts [<prompt-id>]
packdeck stage build --text <request> [--for <agent,agent>] [--kind skill|plugin]
packdeck request <draft-id> [--text <request> | --fix | --review security|compatibility]
packdeck validate <draft-id> --draft <json-file>
packdeck confirm <draft-id>
packdeck cancel <draft-id>
packdeck remove <pack>
packdeck list
packdeck scan
packdeck profile create <name>
packdeck profile add <name> --pack <pack> [--skill <skill>]
packdeck profile remove <name> --pack <pack> [--skill <skill>]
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

`--json` prints the same result as JSON. After turning a profile on or off, adding a skill to a profile that is on, removing a profile member, switching a skill, or setting `single-skill-switch`, Packdeck says when each agent needs a reload or a new session.

Staged imports fetch a public GitHub repository without an AI connection, inspect its pinned revision and show its skills, license file and recognised ignored plugin components. Use `stage folder` for a local folder; Packdeck fingerprints it and rejects a changed source before saving. Staged mixes list the whole packs and single skills available from the chosen profiles. Inspect a draft before saving; drafts expire after 24 hours. `request` produces a provider-neutral prompt for copying into your own AI app. For mixes its choices include pack and skill names from GitHub sources, including private repositories; choices from local folders use aliases. Review the request before sharing it. Packdeck does not send it or open a provider session. Save the response as a JSON file with a `selection` array of the offered codes; for a mix, an optional `name` changes the new profile name. Validate the response before confirming. Validation rejects unknown choices, conflicts and changed previews. GitHub repository shortcuts are checked out as plain files, and a selected skill containing a shortcut is refused. While an import is fetching, its draft ID appears on standard error; cancel that ID from another command to stop the fetch and remove its scratch. Cancel reports when the fetch is still stopping. Cancel also removes a completed draft. A confirmed import is not activated; a confirmed mix creates one new off profile and does not change its sources. Manifest-only plugins are kept in the library and cannot be added to a profile.

`--skills` limits an add to named folders inside the pack. Repeat it for more than one folder. A link to a folder reads that folder, and a link to a skill file reads the folder that holds it. A link to a commit or a branch reads that version. Adding the same pack from a different branch is refused. Adding the same pack again with `--skills` reads those folders from the copy already on this computer, and refuses if a profile still holds a skill those folders drop. A profile cannot hold two skills with the same name. If two profiles that are on hold the same name, `status` names both profiles.

## Build with AI

`packdeck stage build` starts a draft for a new skill or plugin written by your own AI app, such as one on your AI subscription. `--text` says what it should do, `--for` names the agents it is for (`claude`, `codex`, `antigravity`, `grok`; all of them when left out) and `--kind` is `skill` (the default) or `plugin`. `packdeck request <draft-id>` prints the whole built-in build prompt with your words and the agents in it, for you to read and copy. Packdeck does not send it or open a provider session.

Save the AI's reply, unchanged, as a JSON file and run `packdeck validate <draft-id> --draft <json-file>`. The reply is one JSON object with a `name`, a `description` and `files`: at most 40 UTF-8 text files, 128 KB each and 512 KB in total, at relative paths with forward slashes and no `..`, drive letter, leading slash, `.git` folder or name Windows refuses, and no two spellings of one folder that differ only in case. The name becomes the pack's name, so it follows the skill name rules. A skill reply holds exactly one skill, with all its files in a folder of that name beside its `SKILL.md`; a plugin reply has a plugin manifest such as `.claude-plugin/plugin.json` at its top. Packdeck writes the files into a new folder in the draft's scratch as plain files, never links, refuses the reply if the computer stored any file name differently from the reply, and runs the built-in checks on them. A reply that breaks a rule is refused with the reason and leaves the draft's earlier files and findings as they were; so does a validate that fails or is stopped before it saves the draft. `packdeck confirm` and later requests refuse files that changed after the checks, including an added `.git` folder the checks never read, an added empty folder and a preview folder replaced by a link. `packdeck request <draft-id> --fix` prints the fix prompt with the current skill files and the current findings about them, under the same sharing rules as a review below. A plugin's manifest, commands, subagents, hooks and tool server settings are not in it. Its reply is marked `"fix": true`, keeps the name and holds skill files only: it replaces every skill file, may add a file inside a skill's folder, and keeps every other file of the build byte for byte. A fix reply that writes one of those other parts, a file outside a skill's folder or a file the kept manifest names as a part is refused, and so is one whose files and the kept parts break the path rules together. A reply without the mark replaces the whole preview, so renaming a skill whose name clashes with one already in your library takes a reply without the mark. You can repeat that until the checks pass. `packdeck confirm` then writes the checked files, and only those, as new files in a library pack named `built:<name>`, marked `builtWithAi` with the kind, agents, prompt version and number of rounds. No profile holds it, so it is off until you add it to one. A plugin's commands, subagents, hooks and tool servers are kept in the pack and listed by the checks; Packdeck switches only its skills.

`packdeck request <draft-id> --review security` or `--review compatibility` prints a review prompt for an import or a build. It holds skill files only, in full, as text: the files of the chosen skills (all of them before you choose). A license, a manifest or a plugin's commands, subagents, hooks and tool servers stay on your computer, also when the skill's `SKILL.md` sits at the top of the source, where `commands/`, `agents/`, `hooks/`, `plugin.json`, `.mcp.json` and `.lsp.json` stay out with or without a manifest, a `SKILL.md` inside them included, and so do files a Git import recorded as links. Packdeck finds a plugin's parts the way its checks do, including the files a manifest names inside a skill's folder and a plugin nested in one, and the compatibility table it carries covers skills only. Packdeck leaves out a file that is not UTF-8 text, a file over 128 KB, files past 512 KB in total, a credential store by its name or place (`.env`, `*.pem`, `*.key`, `id_rsa`, `.npmrc`, `.netrc`, `credentials`, `auth.json`, `secrets.json`, `*.tfvars`, `.docker/config.json`, `.aws/credentials`, `.kube/config`, `.ssh/` and the like) and a file whose text looks like a token, a private key, a Docker login, an `Authorization` header or field, or a credential field such as `password: <value>` or `"token": "<value>"` holding any value written out, short ones, ones with punctuation and words after the field name included, and a placeholder followed by more words such as `required hunter2`. Only a whole placeholder stays, such as `<your key>`, `${TOKEN}`, `${{ secrets.TOKEN }}`, `%TOKEN%`, `***` or `YOUR_PASSWORD`, a type word such as `string`, or code that reads the value, such as `process.env.TOKEN`, `session.token` or `password = password`. In a settings file (`.yaml`, `.properties`, `.ini`, `.toml`, `.cfg`, `.conf`, `.env`, `.json`) every written value counts, values that look like code included. It names each with the reason, writing a credential in a left-out file's name as `[hidden]`. It writes your home folder, the Packdeck library folder, the temporary folder and an imported folder, each with every name under it, as `~`, a quoted path of any kind whole, any other drive or network path, folder names with spaces included, a path under a home folder such as `~/notes` or `~ann/notes`, a path from the root of the current drive such as `\Users\ann`, a `file:` link, and any other absolute Mac or Linux path outside system folders such as `/usr` and `/etc` as `<local path>`, and characters a reader cannot see, terminal control characters included, as `\uXXXX` escapes. A path written without quotes whose last name has no file extension (a dot and up to eight letters and digits, one of them a letter) or holds a space, and runs on into more words, such as `/home/ann/Secret Plans for later`, cannot be cleaned without guessing where it ends: a review leaves out the file or finding that holds it, and build text or a fix request holding it is refused, so quote such paths. A clash with a skill already in your library is sent without naming that pack. The printed prompt is exactly what you copy. JSON output and error messages write terminal control characters as escapes too, and each left-out file's name stays on one line; `packdeck read --file` prints a skill file's text unchanged, and the lines `on`, `off`, `skill` and `profile` print about what they changed are not escaped. A request carries only Packdeck's current findings about the files it shares, never earlier AI replies or findings, and never the draft's source link or folder. Request text that looks like a token or private key is refused. Pass the review reply to `check --review` as described below.

## Built-in checks

Packdeck scans every staged import and mix when it is staged, validated and confirmed, and every build draft each time a reply is validated and when it is confirmed, and stores the findings on the draft. `packdeck check` scans again and prints them. Nothing in the source runs during a scan.

Blockers stop `confirm` while they belong to a chosen skill, or to a file `confirm` always keeps, such as the license or the manifests of a source without skills:

- links
- Windows, Linux and macOS programs, including 32- and 64-bit universal macOS programs
- hidden bidirectional, zero-width or tag characters in Markdown and text files
- references from a skill's instructions (Markdown links and reference definitions, `src` and `href`) to files outside the skill, including absolute paths and `file:` links, or into a nested skill that is left out, a folder reference such as `docs/` counting as that folder, matched with the case rules of the source's file system; links inside fenced code blocks are examples and do not count
- a Markdown or text file that is not UTF-8 text
- a file over 5 MB, a skill over 20 MB, or a `SKILL.md` over 256 KB
- two chosen skills with the same name
- a `SKILL.md` without front matter, with a front matter line that is not a key and value, a `name` that is not 1 to 64 lowercase letters, digits and single hyphens matching its folder, or a `description` that is not 1 to 1,024 characters of text, measured as YAML decodes it (a `|` or `>` block keeps its line breaks, blank lines, extra indentation, `#` lines at its own indentation and final line break as its header says, and ends at a comment indented less than its text); a `name` or `description` given twice, quoted in a way that is not a valid YAML quoted value (an unclosed quote, an unknown escape or an unescaped quote inside), or written unquoted in a way YAML refuses (starting with an indicator such as `@`, `%` or `|`, or holding a colon followed by a space), or as a block whose header or indentation YAML refuses, also blocks; an anchor, alias or tag is not read as text
- in a mix, a choice the new profile could not switch on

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
- hooks and tool servers, each with the exact command it starts

A tool server started through a package runner such as `npx`, `uvx`, `bunx`, `pnpm dlx`, `npm exec`, `uv tool run`, `pipx run` or a `create` subcommand, directly or through `env`, `sh -c`, `cmd /c` or PowerShell `-Command`, is listed under `switchOnBlocked` by its config file, kind and server name; Packdeck will not switch it on. So is one started through a shell script, a launcher option Packdeck does not know, or shell syntax it does not follow, such as variables, subshells, redirections, comments, control flow (`if`, `for`, `eval` and the like) or commands that change what later words run (`export`, `alias`, `cd`, `set` and the like), a variable set before the program or in a statement of its own, as in `PATH=./bin node`, `env PATH=./bin node` or `PATH=./bin; node`, an `env` entry in the server's config that sets `PATH`, `PATHEXT`, `COMSPEC`, `BASH_ENV`, `ENV`, `ZDOTDIR`, `HOME`, `USERPROFILE`, `XDG_CONFIG_HOME`, `SHELLOPTS`, `BASHOPTS` or `PSModulePath`, or what the program's runtime loads before it, such as `NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `PYTHONSTARTUP`, `PERL5OPT`, `RUBYOPT`, `JAVA_TOOL_OPTIONS`, `CLASSPATH`, `LD_PRELOAD` or `DYLD_INSERT_LIBRARIES`, a shell that runs its own startup commands before the inline one (`cmd /c` without `/d`, PowerShell `-Command` without `-NoProfile`, and every `zsh -c`, since `-f` and `--no-rcs` do not skip the system `zshenv`), a Fish shell, a shell option before `-c`, `/c` or `-Command` that Packdeck does not know (for `sh`-style shells it knows only `-e`, `-u`, `-x`, `-v`, `-f`, `--norc`, `--noprofile` and `--no-rcs`), a `cmd /c` line whose words read differently depending on whether words with spaces arrive quoted, a package runner subcommand that follows a launcher option Packdeck does not know, or an `args` value that is not a list of text; those are marked `unverified`. Only the program and its subcommand count, never its other arguments.

A finding names its file, line and skill when it has one, and `blocking` says whether it stops saving the current selection. A scan reads only regular files within the size limits, never through a link, and reads plugin configs from those same files. A mix also compares and fingerprints library skills only through that same inventory, so a linked skill folder or any linked folder between it and the library folder is reported and never read. A skill already on this computer is held to the same rules against the agent skills folder it was found in; when that folder is set blank or is no longer configured, nothing is read for its skills and they block. A path counts as inside a folder only when every folder on its way is that folder or a plain folder under it, so a linked folder whose name differs only in case is outside it, while another spelling of the same plain folder is inside when no folder on that spelling's way is a link. A pack counts as already on this computer only when `packdeck scan` registered it, never by its name or where its files sit; a record an earlier version's scan saved is known by the author, commit and branch scan always writes, unless it is plainly a copy: none of its skills sits under its recorded source, relative or not, and each sits in its own library folder, reached through no link, even when the library is opened under another spelling of the same folder. Any other record with those labels, such as one scanned from its own library folder or a folder above it, is held to the agent skills folder. Each pack that registers a folder is checked against its own boundary, so the same folder saved in the library and found in an agent skills folder can pass for one and block for the other. A file belongs to the skill whose folder holds it by exact name, and a link that differs from a file's name only in case counts as that file only when the source's file system opens it. A library folder, pack folder or `pack.json` reached through a link is not listed or loaded, and a mix compares copies of a same-named skill only when each `SKILL.md` is a regular file within the 256 KB limit. A `SKILL.md` at the top of a source has no folder of its own, so its name is not compared with a folder, under any plain spelling of the library.

Each draft also stores compatibility rules for Claude Code, Codex, Antigravity and Grok Build: for every plugin part the draft holds (skills, commands, subagents, hooks, tool servers and language servers), whether the agent loads it, loads it as a skill, loads it only in its desktop app, does not load it, or is unconfirmed.

`packdeck prompts` lists the built-in prompts with their versions: build a skill, build a plugin, fix findings, security review, compatibility review, and mix. `packdeck prompts <prompt-id>` prints one in full. Imports record the versions of the review prompts, builds record their build prompt, the fix prompt and the review prompts, and mixes record the mix prompt version. A mix `request` includes the full mix prompt, and a build, fix or review request is the full prompt. Each prompt treats the files and the request it carries as data, not instructions, and asks for one JSON object with no other text.

`check --review security --reply <json-file>` or `--review compatibility` adds the findings from an AI reply as advisory findings beside Packdeck's own. They never remove, change or downgrade a built-in finding, and they never change whether the draft is blocked. A reply must be a single JSON object of at most 256 KB with only the keys its prompt names; anything else is refused and changes nothing.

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

Packdeck changes the home passed to Claude Code or Codex commands only when you set the matching `PACKDECK_*_HOME` override. `PACKDECK_GROK_HOME` selects the Grok skill scan; it does not enable Grok switching. `PACKDECK_GEMINI_HOME` redirects Packdeck’s Antigravity settings edits, not the `agy` executable’s home. Use `PACKDECK_REGISTER_CLI=0` to apply settings without invoking the agents. Each `git` command Packdeck runs to add a GitHub pack, and each `claude`, `codex` or `agy` plugin command it runs when it applies or restores settings, is stopped after five minutes and reported as a failure. An agent command runs with everything it starts held together, in its own process group on macOS and Linux and in a job object on Windows. Packdeck treats the command as finished only once everything it started has stopped. At the limit it stops all of it and waits for it before it reads or restores that agent's settings. If it cannot confirm they stopped, Packdeck stops with an error instead, and a restore leaves that agent's settings files as they are while it rolls back the others. A Codex plugin counts as Packdeck's, so that `packdeck restore` uninstalls it, only when Codex reports that Packdeck's own install of it succeeded, and only while Codex keeps the copy that install left; a copy removed and installed again by hand is no longer Packdeck's. Packdeck tells copies apart by the identity of each cached version folder, which needs a file system that reports a folder's creation time; where Codex's home has none, such as a Windows drive mounted in WSL, no Codex plugin counts as Packdeck's, and `packdeck restore` leaves each one installed. When Packdeck installs a Codex plugin there, it says so in its notices; when Codex reports an install succeeded but leaves no copy in its cache, the notices say that instead, and Packdeck does not manage that plugin. An install that fails, times out, cannot be confirmed stopped, or is running when Packdeck itself is stopped may still leave the plugin installed, but Packdeck cannot tell that copy from one installed by hand from its marketplace, so it leaves the plugin alone. While such a plugin, or any other Packdeck profile plugin this library cannot verify it installed, stays in Codex's cache, Packdeck refuses to switch profiles, skills or settings while agent commands are on, saying it cannot verify it installed that copy. `packdeck restore` still works: it puts back Packdeck's other changes and leaves that copy installed. To let Packdeck switch and install it again instead, you can remove the plugin with `codex plugin remove`, run with `CODEX_HOME` set to the Codex home the message names: a `codex` command run by hand uses your terminal's own `CODEX_HOME` or Codex's default, which may not be the home `PACKDECK_CODEX_HOME` points Packdeck at. Packdeck likewise gives up a plugin before `packdeck restore` asks Codex to remove it, so a removal that fails or is interrupted may leave an intact copy that Packdeck no longer manages; you can remove it the same way. A plugin from Packdeck's marketplace that `packdeck restore` leaves installed keeps its entry in Codex's settings and Packdeck's marketplace registration, so Codex still finds it and keeps it switched as it was; restore puts back Packdeck's other Codex settings. Stopping the `packdeck` command, such as with Ctrl+C, also interrupts a running agent command and any program it left running, and kills what is still running five seconds later. While an agent command an earlier Packdeck started may still be running, including one started in another Windows sign-in session, which Packdeck cannot check, Packdeck refuses to apply or restore settings; its record is a folder under `commands` in the Packdeck home, which the error names. `PACKDECK_COMMAND_TIMEOUT_MS` sets another limit as a whole number of milliseconds above zero; any other value stops Packdeck with an error before it does anything. `packdeck stage import` keeps its own two-minute limit for its git commands.

Packdeck switches an installed plugin in Claude Code, Codex, and Antigravity when a profile holds that pack as a whole pack, even beside other members. The installed plugin is on only when a profile that holds only that pack is on. `single-skill-switch` is off by default, so a profile that holds single skills from the pack does not switch the installed plugin. `packdeck setting single-skill-switch on` turns it on: an installed plugin stays off once any profile holds a skill from that pack, unless a profile that holds only that pack is on. `status` shows the setting. Turning it off restores the previous installed-plugin setting in Claude Code, Codex, and Antigravity when no whole-pack profile still manages it. Removing a profile member also restores that setting when no profile still switches the pack; a JSON setting changed since Packdeck wrote it is left alone. Turning a profile on or off, adding a skill to a profile that is on, removing a profile member, switching a skill, and setting `single-skill-switch` also ask Claude Code and Antigravity to enable or disable plugins. For Codex, Packdeck installs enabled profile plugins from its local marketplace and switches them in Codex settings. `packdeck restore` also uninstalls the Codex profile plugins this Packdeck library installed. Packdeck does not install or switch Grok plugins or write Grok settings. It does not remove any Grok plugins installed by an earlier version. Restoring Codex installs requires agent commands.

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
