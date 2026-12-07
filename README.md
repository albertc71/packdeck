# Packdeck

Packdeck switches skill and plugin profiles on this computer for Claude Code, Codex and Antigravity, and scans installed skills across Claude Code, Codex, Antigravity, Grok Build, shared `~/.agents/skills`, Cursor, Pi, and custom skill folders added in Settings. Profiles stack: each has its own on/off switch, and a profile can mix single skills from different authors or hold a whole pack. Grok Build profile switching and direct `config.toml` writes remain unavailable until Packdeck can change Grok settings without risking concurrent edits; `packdeck skill off <skill> --pack <pack>` without `--harness` refuses `installed:grok`, while explicit `--harness grok`, `packdeck pack on|off installed:grok`, or toggling in the Skills tab uses lossless folder quarantine.

The `packdeck` command and the desktop app share the same engine.

Packdeck keeps a library under `~/.packdeck`. It packages each profile with local copies of its skill files so agents can install it. It does not edit skill files you already have. For Claude Code, Codex, and Antigravity's own folder, skill toggles update native agent settings (`skillOverrides`, `[[skills.config]]`, `skills.json`); for harnesses or folders without a safe config switch (Cursor, Pi, Grok, custom folders, and shared `~/.agents/skills`, `~/.claude/skills`, `~/.cursor/skills` folders), Packdeck moves non-system, unlinked-target skill folders and links into `~/.packdeck/disabled` with a manifest. It backs up each settings file before the first change, changes only its own entries, and re-reads each file just before writing. Packdeck keeps Windows line endings when it edits Claude Code and Codex settings. `packdeck restore` puts those entries back, restores quarantined folders and links from `~/.packdeck/disabled`, turns saved profiles off, and releases individual skill switches. If an earlier Packdeck version recorded Grok settings, restore refuses without changing settings until Grok restore is safe.

## Desktop app

The desktop app in `desktop` runs on Windows, macOS and Linux. Its window has a sidebar with Profiles, Skills and Settings, a unified Skills hub (By Harness / Pack and All Skills card grid or compact list), a multi-select batch toolbar (with a Settings switch, `Batch switch library skills` / `batchLibrarySwitch` in `settings.json`, controlling whether batch Enable/Disable also switches library-pack skills), a slide-over Inspector drawer for skill files, agents, security, and tags, Quick Profile Pills, and a Ctrl+K Command Palette. It follows the system light or dark theme. It can add and remove packs, scan existing skills, toggle installed skills per harness, build and switch profiles, tag skills, read skill files, and restore Packdeck's settings changes. Remove a pack's members from profiles before removing the pack. If Packdeck manages an individual skill switch from that pack, restore settings before removing it. See [desktop/README.md](desktop/README.md) to run it and build its installers.

The repository's `npm test` includes tests of the desktop panel that build it, so run `npm install` in `desktop` as well as in this folder before running it.

## Commands

```text
packdeck add <github-link-or-folder> [--skills <folder>]
packdeck stage import <public-link-or-owner/repo> [--entry <name>]
packdeck stage folder <folder>
packdeck stage mix --name <name> --profile <profile> [--profile <profile> ...]
packdeck inspect <draft-id>
packdeck check <draft-id> [--review security|compatibility --reply <json-file>]
packdeck prompts [<prompt-id>]
packdeck request <draft-id> --text <request>
packdeck send <draft-id> --agent codex|grok|antigravity --request <sha256> --text <request> [--model <model>]
packdeck routes
packdeck account connect codex|grok|antigravity
packdeck account list
packdeck account disconnect codex|grok
packdeck validate <draft-id> --draft <json-file>
packdeck confirm <draft-id>
packdeck cancel <draft-id>
packdeck remove <pack>
packdeck list
packdeck scan
packdeck installed [--harness <id>] [--status on|off|external-off]
packdeck profile create <name>
packdeck profile add <name> --pack <pack> [--skill <skill>]
packdeck profile remove <name> --pack <pack> [--skill <skill>]
packdeck on <name>
packdeck off <name>
packdeck pack on <pack>
packdeck pack off <pack>
packdeck skill on <skill> [--pack <pack>] [--harness <id|all>] [--path <relpath>]
packdeck skill off <skill> [--pack <pack>] [--harness <id|all>] [--path <relpath>]
packdeck read --pack <pack> --skill <skill> [--file <path>]
packdeck status
packdeck setting single-skill-switch on
packdeck setting single-skill-switch off
packdeck fingerprint
packdeck restore
```

`--json` prints the same result as JSON. After turning a profile on or off, adding a skill to a profile that is on, removing a profile member, switching a skill, or setting `single-skill-switch`, Packdeck says when each agent needs a reload or a new session.

Staged imports fetch a public source without an AI connection, inspect its pinned version and show its skills, license file and recognised ignored plugin components. `stage import` accepts:

- a GitHub repository, folder or `SKILL.md` link, or `owner/repo` shorthand;
- `owner/repo@name` or `<git-link>@name`, where `name` is a branch, tag or full commit when the repository has one, and otherwise the one skill to offer;
- any public https Git repository link, including GitLab `/-/tree/<ref>/<folder>` links;
- a `.zip`, `.tar.gz` or `.tgz` link, optionally ending in `#sha256=<64 hex characters>`; a different download, or a second pin, is refused;
- a direct link to a `SKILL.md` file;
- a skills.sh skill page, which stages the GitHub repository and skill the page lists;
- a site, or its `/.well-known/agent-skills/index.json`, optionally ending in `#@<skill>`; each file must match the index digest when the index gives one, and comes from the site the index was finally read from, with no redirect off that site;
- a plugin `marketplace.json` link, which lists its entries. Stage one entry with `--entry <name>`; each entry becomes its own draft. A GitHub page link or a raw link to the file both work, including a raw link that names the full ref, such as `refs/heads/main`. When the marketplace file is in a GitHub repository, staging fetches that repository at the file's revision and chooses the entry from the marketplace file in the commit it fetched: that file decides whether the entry exists, whether it is refused, and where it lies. A relative entry is staged from that same commit; an entry kept elsewhere is then staged from its own source. Relative entries need a GitHub link to the marketplace file. A relative entry takes no `ref` or `sha`. An entry's `sha` is fetched exactly; an entry with a malformed `sha` or `ref` is refused, as are a `git-subdir` entry without a `path` and an archive entry with a `ref`, `sha` or `path`.

A draft's `version` is the Git commit (for an annotated tag, the commit it points to), or the SHA-256 of the archive or `SKILL.md` file. For a skills index it is the hash of the fetched files, and `provenance` keeps the index's own SHA-256. A `SKILL.md` must open and close its frontmatter block with `---` lines; a line such as `----` does not close it. Packdeck refuses http, ssh, `file` and `git://` links, links with credentials, links that need a sign-in, and marketplace entries of type `npm` or `command`. It refuses an address on a loopback, private, link-local or other non-public network. It checks the address after DNS and again on every redirect, and connects only to the address it checked. Before Git connects, Packdeck follows the repository's redirects itself with the same checks. Git then speaks only to a forwarder Packdeck runs on this computer, with redirects, proxies, hooks, credential helpers, LFS and other filters, submodules and background maintenance off. The forwarder serves only requests that carry a random authorization, which Packdeck gives to Git alone and keeps out of the addresses Git passes to other programs and records in its traces; any program that learned it could use the forwarder. It serves only the smart protocol's two requests for that one repository, and it passes them on over https to the checked address only, asks for nothing compressed and refuses a compressed answer. It stops once the source has sent 100 MB, less room kept for Git's index, and as soon as the import is cancelled or runs out of time. Every download for one source, including both steps of a marketplace entry kept elsewhere, shares that 100 MB. Git keeps what it fetches as one pack rather than unpacking it, so its store grows only with what arrives. Git writes its index of the pack only once the whole pack has arrived, and that index grows with the number of objects. Git records that it has read the pack's object count, from the pack's first bytes, before it starts the program that stores and indexes the pack. A pack can come only in the answer to one of Git's requests that carry a body, and the forwarder reads each request as Git sends it. Until Packdeck has read the count, the forwarder holds what each such answer brings past a fifth of what was left of the 100 MB when the fetch started, however long Packdeck takes to read Git's record. The list of refs, including the whole list a host that speaks only version 0 of Git's protocol sends, passes whatever its size, within the 100 MB. A pack that fits in that fifth and an index for as many objects as it could hold therefore fit in what is left. A count within what a source inside the 10,000-entry limit holds releases the rest, up to the 100 MB less room for that count's index; a larger count stops Git. Git fetches the chosen commit or tag by its id. To find a branch or tag a link names, Packdeck lists the host's refs once, reading the list a line at a time up to 100 MB, and keeps only HEAD, the ref a link names and the best match so far for a folder link, each under its exact name, so a ref whose name merely ends in another's is never taken for it. A full commit is chosen before a branch, and a branch before a tag of the same name; in a folder link, the longest leading part that names a branch or tag is the version and the rest is the folder. Before checkout, Git's store, the files the commit holds and the index checkout writes must fit within the 100 MB together, and checkout writes each file exactly as stored: line-ending, `$Id$` and encoding conversions and filters that the source's attributes ask for are off. Your own Git configuration is not read. Repository links are checked out as plain files, one commit deep. Packdeck reads archives itself. It refuses unsafe or reserved paths, paths longer than 1,024 characters, links, devices, duplicate or case-colliding names, tar extension headers over 64 KB or repeated for one entry, and archives that expand more than 100 to 1. Every source keeps the 10,000-file, 100 MB and two-minute limits, shared by all the files and archives it reads; folders count toward the 10,000 as well as files, each once whether an archive records it, before or after its contents, or only names it as a parent, and so do a Git source's folders and submodule placeholders and a skills index's folders, including each skill's own folder. A skills index's file list may not spell one folder two ways. The time limit and cancelling are checked while archives are decompressed, a chunk at a time, and file by file while names are checked, files are written and hashed, and skills and plugin manifests are found; a cancel from another command is seen there even while that work runs without a pause; a Git source is measured before anything is checked out. Packdeck never runs npm, npx or any other package manager, install script or command from a source. Choosing one skill from a source, as with `owner/repo@skill`, saves none of its other skills, even one inside the chosen folder. Use `stage folder` for a local folder; Packdeck fingerprints it and rejects a changed source before saving. Staged mixes list the whole packs and single skills available from the chosen profiles. Inspect a draft before saving; drafts expire after 24 hours. `request` produces a provider-neutral prompt for copying into your own AI app. For mixes its choices include pack and skill names from GitHub sources, including private repositories; choices from local folders use aliases. Review the request before sharing it. Packdeck sends it only when you run `send`, which accepts only a mix's request; an import's request is for copying (see [AI routes and Send](#ai-routes-and-send)). Save the response as a JSON file with a `selection` array of the offered codes; for a mix, an optional `name` changes the new profile name. Validate the response before confirming. Validation rejects unknown choices, conflicts and changed previews. GitHub repository shortcuts are checked out as plain files, and a selected skill containing a shortcut is refused. While an import is fetching, its draft ID appears on standard error; cancel that ID from another command to stop the fetch and remove its scratch. Cancel reports when the fetch is still stopping. Cancel also removes a completed draft. A confirmed import is not activated; a confirmed mix creates one new off profile and does not change its sources. Manifest-only plugins are kept in the library and cannot be added to a profile.

`--skills` limits an add to named folders inside the pack. Repeat it for more than one folder. A link to a folder reads that folder, and a link to a skill file reads the folder that holds it. A link to a commit or a branch reads that version. Adding the same pack from a different branch is refused. Adding the same pack again with `--skills` reads those folders from the copy already on this computer, and refuses if a profile still holds a skill those folders drop. A profile cannot hold two skills with the same name. If two profiles that are on hold the same name, `status` names both profiles.

## Built-in checks

Packdeck scans every staged import and mix when it is staged, validated and confirmed, and stores the findings on the draft. `packdeck check` scans again and prints them. Nothing in the source runs during a scan.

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

`packdeck prompts` lists the built-in prompts with their versions: build a skill, build a plugin, fix findings, security review, compatibility review, mix, and Send, the system prompt of every Send. `packdeck prompts <prompt-id>` prints one in full. Imports record the versions of the review prompts and mixes record the mix prompt version; a mix `request` includes the full mix prompt. Each prompt treats the files and the request it carries as data, not instructions, and asks for one JSON object with no other text.

`check --review security --reply <json-file>` or `--review compatibility` adds the findings from an AI reply as advisory findings beside Packdeck's own. They never remove, change or downgrade a built-in finding, and they never change whether the draft is blocked. A reply must be a single JSON object of at most 256 KB with only the keys its prompt names; anything else is refused and changes nothing.

## AI routes and Send

`packdeck send` replaces copying a request into your own AI app and pasting its reply. It works for mix drafts, whose request carries a full prompt; an import's request has none to send.

1. Run `packdeck request <draft-id> --text <request>` and read the request. It prints the full request text as `prompt` and its `sha256`.
2. Run `packdeck send <draft-id> --agent codex --request <sha256> --text <request>` with the same text. Packdeck renders the request again and refuses if its sha256 differs, so it sends only the text you read.
3. On Codex and Grok Build, Packdeck makes one streamed call with no tools, with the built-in Send prompt as its system prompt. On Antigravity, it starts the program you installed for one prompt, as described below. The reply goes through the same checks as `validate`; a reply that is not one JSON object with only the offered codes is refused and changes nothing.

A mix reply is limited to 64 KB, as a pasted one is, and Packdeck stops reading a longer one as it arrives. A Send is limited to ten minutes. Provider errors are shown by their error code, such as `invalid_grant`, never by the provider's own words, which could repeat a token. Ctrl+C, or `packdeck cancel <draft-id>` from another command, stops a running Send and applies nothing. Each Send that is applied is recorded on the draft under `sends`: the route, the model that answered, the Send prompt's id, version and sha256, the request prompt's id and version, the sha256 of the request and of the reply, and the token usage the provider reported.

`packdeck routes` lists each agent's route and whether it is ready:

| Agent | Route | Default model |
| --- | --- | --- |
| Codex | Your ChatGPT plan, through `chatgpt.com/backend-api/codex/responses` | `gpt-6.1-terra` |
| Grok Build | Your SuperGrok or X plan, through `api.x.ai/v1/responses` | `grok-4.7` |
| Claude Code | Not set up yet; copy the request instead | |
| Antigravity | Your Google AI plan, through the Antigravity program you installed (`agy acp`); mix drafts only, never reviews | The program's own |

`--model` asks for another model on the same route. The Codex and Grok Build routes are off until you connect an account with Packdeck's own sign-in; the Antigravity route uses the sign-in of the program you installed. There is no paid fallback. Packdeck never reads the Codex or Grok programs' logins, `~/.pi`, or API-key variables such as `OPENAI_API_KEY` or `XAI_API_KEY`.

- `packdeck account connect codex` signs in to ChatGPT the way the Codex program does: it prints a link to `auth.openai.com`, and the browser returns to `http://localhost:1455/auth/callback`, where Packdeck listens. If that port is taken, often by the Codex program itself, Packdeck says so; sign in, then paste the address the browser shows into the waiting command; if the command's input ends first, it stops. An address from another sign-in is refused, and so is a sign-in that names no ChatGPT plan account.
- `packdeck account connect grok` signs in to xAI with a device code: it prints an `https` link and a short code to enter there, then waits for your approval.
- `packdeck account connect antigravity` first asks the installed Antigravity program whether it is signed in, by opening and closing a session with no prompt. If it is not, it runs the program's own sign-in, `agy acp --login`, in your terminal: the program prints Google's sign-in link and asks for the code Google's page shows. The program keeps that sign-in for your whole user account, so a sign-in in Antigravity itself also counts. Packdeck never reads, copies or stores it, and `account list` and `account disconnect` do not show or remove it.
- `packdeck account list` shows each connected account's email and expiry, never a token. `packdeck account disconnect <id>` removes it, after any refresh already running for that account finishes.

Antigravity's route is ready when Packdeck finds `agy` in `%LOCALAPPDATA%\agy\bin` on Windows, in `~/.local/bin`, `/opt/homebrew/bin` or `/usr/local/bin` on macOS and Linux, or on the search path. Each Send starts `agy acp` once, with these limits:

- It runs in a folder Packdeck owns, `antigravity` inside the accounts folder, never your own `~/.gemini`, with the program's default customizations off. Your own Antigravity rules, skills, hooks and tool servers do not load.
- A custom agent in that folder, `packdeck-send`, has the Send prompt as its whole system prompt and leaves out the program's own tools.
- The working folder is a new empty folder, removed afterwards.
- Packdeck offers no tool servers and no file or terminal access. It refuses every permission question and stops the Send, applying nothing, at the first tool the program reports using. These are Packdeck's refusals: what the program does on its own before it reports a tool is up to the program, and the custom agent is what keeps its own tools out.
- Packdeck opens one session, sends one prompt, collects the reply and stops the program.

The program keeps its own copy of each Send's conversation in that folder. Send needs `agy` 1.5.20 or later. `--model` picks another model the program offers on your sign-in; by default the program's own choice answers. Packdeck removes `GEMINI_API_KEY`, `GOOGLE_API_KEY` and the Google Cloud variables from the program's environment, so a Send is never billed to an API key.

Antigravity takes only requests that carry no downloaded files: building a skill or a plugin, fixing the findings of an AI-built draft, and mixing profiles. This version of `packdeck send` sends mix drafts only, so build and fix requests still go through your own AI app. A security or compatibility review, or a fix of an imported draft, is refused before the program starts, because the program's own tools could be loaded if it failed to load Packdeck's agent. Copy those requests into your own AI app instead.

Packdeck refreshes a sign-in shortly before it expires, one process at a time per account, and writes the new tokens back whole. A refresh the provider refuses leaves the account as it was and asks you to connect again.

Accounts are kept in a folder only your user can read, outside the Packdeck library: `%LOCALAPPDATA%\Packdeck\accounts` on Windows, `~/Library/Application Support/Packdeck/accounts` on macOS, and `$XDG_STATE_HOME/packdeck/accounts` (`~/.local/state/packdeck/accounts` when it is unset) on Linux. `PACKDECK_ACCOUNTS_HOME` chooses another folder; a folder inside the library, or one that holds it, is refused, also when reached through a link, and so is an accounts folder that is itself a link. Packdeck makes a new accounts folder private when it creates it, and refuses to read or save accounts in a folder or file another user may open, including through a macOS access entry, or, on Windows, in a folder or file another account owns; it checks the folder and any saved account files before a sign-in starts, and checks the new account file again before writing to it, so on Windows a sign-in can still be refused at that last step in a folder that does not pass its access on to new files; it does not change the access of a folder it finds.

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
- `PACKDECK_CURSOR_SKILLS`
- `PACKDECK_CURSOR_SYSTEM_SKILLS`
- `PACKDECK_PI_SKILLS`
- `PACKDECK_ACCOUNTS_HOME`

Packdeck changes the home passed to Claude Code or Codex commands only when you set the matching `PACKDECK_*_HOME` override. `PACKDECK_GROK_HOME` selects the Grok skill scan without writing `grok/config.toml`; `--harness grok`, `packdeck pack on|off installed:grok`, or toggling in the Skills tab toggles Grok skills via `~/.packdeck/disabled` quarantine. `packdeck skill on|off` also accepts multiple skill names before flags for bulk toggling and `--harness all` or `--path <relpath>`. Extra folders added in Settings are stored in `customSkillRoots` and scanned alongside the built-in harness folders. `PACKDECK_GEMINI_HOME` redirects Packdeck’s Antigravity settings edits, not the `agy` executable’s home. Use `PACKDECK_REGISTER_CLI=0` to apply settings without invoking the agents. Each `git` command Packdeck runs to add a GitHub pack, and each `claude`, `codex` or `agy` plugin command it runs when it applies or restores settings, is stopped after five minutes and reported as a failure. An agent command runs with everything it starts held together, in its own process group on macOS and Linux and in a job object on Windows. Packdeck treats the command as finished only once everything it started has stopped. At the limit it stops all of it and waits for it before it reads or restores that agent's settings. If it cannot confirm they stopped, Packdeck stops with an error instead, and a restore leaves that agent's settings files as they are while it rolls back the others. A Codex plugin counts as Packdeck's, so that `packdeck restore` uninstalls it, only when Codex reports that Packdeck's own install of it succeeded, and only while Codex keeps the copy that install left; a copy removed and installed again by hand is no longer Packdeck's. Packdeck tells copies apart by the identity of each cached version folder, which needs a file system that reports a folder's creation time; where Codex's home has none, such as a Windows drive mounted in WSL, no Codex plugin counts as Packdeck's, and `packdeck restore` leaves each one installed. When Packdeck installs a Codex plugin there, it says so in its notices; when Codex reports an install succeeded but leaves no copy in its cache, the notices say that instead, and Packdeck does not manage that plugin. An install that fails, times out, cannot be confirmed stopped, or is running when Packdeck itself is stopped may still leave the plugin installed, but Packdeck cannot tell that copy from one installed by hand from its marketplace, so it leaves the plugin alone. While such a plugin, or any other Packdeck profile plugin this library cannot verify it installed, stays in Codex's cache, Packdeck refuses to switch profiles, skills or settings while agent commands are on, saying it cannot verify it installed that copy. `packdeck restore` still works: it puts back Packdeck's other changes and leaves that copy installed. To let Packdeck switch and install it again instead, you can remove the plugin with `codex plugin remove`, run with `CODEX_HOME` set to the Codex home the message names: a `codex` command run by hand uses your terminal's own `CODEX_HOME` or Codex's default, which may not be the home `PACKDECK_CODEX_HOME` points Packdeck at. Packdeck likewise gives up a plugin before `packdeck restore` asks Codex to remove it, so a removal that fails or is interrupted may leave an intact copy that Packdeck no longer manages; you can remove it the same way. A plugin from Packdeck's marketplace that `packdeck restore` leaves installed keeps its entry in Codex's settings and Packdeck's marketplace registration, so Codex still finds it and keeps it switched as it was; restore puts back Packdeck's other Codex settings. Stopping the `packdeck` command, such as with Ctrl+C, also interrupts a running agent command and any program it left running, and kills what is still running five seconds later. While an agent command an earlier Packdeck started may still be running, including one started in another Windows sign-in session, which Packdeck cannot check, Packdeck refuses to apply or restore settings; its record is a folder under `commands` in the Packdeck home, which the error names. `PACKDECK_COMMAND_TIMEOUT_MS` sets another limit as a whole number of milliseconds above zero; any other value stops Packdeck with an error before it does anything. `packdeck stage import` keeps its own two-minute limit for its git commands.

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
