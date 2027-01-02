# Built-in checks

Packdeck scans drafts and stores the findings on the draft. Nothing in the source runs during a scan.

| Draft | Scanned when |
| --- | --- |
| Staged import or mix | It is staged, validated and confirmed |
| Build draft | Each time a reply is validated, and when it is confirmed |

`packdeck check` scans again and prints the findings. Each names its file, line and skill when it has one, and `blocking` says whether it stops you saving the current selection. Use `--format sarif` with `packdeck check` or `packdeck doctor` to write SARIF 2.1.0 instead of the default output. The draft check also warns about unusual Unicode variation selectors, remote Markdown images, edits to agent instructions or startup files, package registry overrides, and plaintext credentials in MCP tool server settings.

**Automatic AI safety check** is off by default. If you turn it on in Settings, Packdeck sends screened skill files for a safety review when you import a pack or review changed files before an update. It uses connected Codex, or Grok when Codex is unavailable, never Antigravity. Credentials and local paths are screened as for a manual review; tool server configuration and files that cannot be safely shared stay local. The scrubbed request is recorded in `safety-requests` inside Packdeck's private accounts folder before it can be sent. AI findings are advisory. They never change the built-in checks or approve a hook, tool server or update.

## Blockers

A blocker stops `confirm` while it belongs to a skill you chose, or to a file `confirm` always keeps, such as the license or the manifests of a source without skills. The blockers are:

- links
- Windows, Linux and macOS programs, including 32- and 64-bit universal macOS programs
- hidden bidirectional, zero-width or tag characters in Markdown and text files
- references from a skill's instructions to files outside the skill, or into a nested skill that is left out ([full rule](#references-outside-the-skill))
- a Markdown or text file that is not UTF-8 text
- a file over 5 MB, a skill over 20 MB, or a `SKILL.md` over 256 KB
- two chosen skills with the same name
- a `SKILL.md` without valid front matter, `name` or `description` ([full rule](#skillmd-front-matter))
- in a mix, a choice the new profile could not switch on

## Warnings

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
- unusual Unicode variation selectors that can hide text
- Markdown images that load from a remote site
- edits to agent instructions, Packdeck settings, Git hooks or shell startup files
- package registry overrides
- plaintext credentials in MCP tool server settings
- hooks and tool servers, including those a kept command's, subagent's or skill's front matter declares, with the command or address unless it contains plaintext credentials

By default, a tool server started through a package runner such as `npx` or `uvx` is listed under `switchOnBlocked`, and Packdeck will not switch it on. If you turn on Allow package runners in Settings (`packdeck setting package-runners on`), you can review direct `npx`, `uvx`, `bunx`, `pnpm dlx` and `pipx run` invocations pinned to an exact version for exact-byte approval. Wrappers, downloaders, unpinned versions and other runners stay blocked. A server started in a way Packdeck cannot follow is listed there too and marked `unverified`. [Tool servers](#tool-servers) lists every case.

## More about checks

- Each draft also stores compatibility rules for Claude Code, Codex, Antigravity and the Grok Build terminal ([details](#compatibility-rules)).
- `packdeck prompts` lists the built-in prompts with their versions, and `packdeck prompts <prompt-id>` prints one in full ([all built-in prompts](prompts.md), [details](#prompts)).
- [How a scan reads files](#how-a-scan-reads-files) covers links, folder boundaries and skills already on this computer.

## AI review replies

`check --review security --reply <json-file>` or `--review compatibility` adds the findings from an AI reply beside Packdeck's own, as advice. They never remove, change or downgrade a built-in finding, and never change whether the draft is blocked.

A reply must be a single JSON object of at most 256 KB with only the keys its prompt names. Anything else is refused and changes nothing.

## Blocker details

Two of the [blockers](#blockers) have longer rules.

### References outside the skill

References from a skill's instructions to files outside the skill block. This covers:

- Markdown links and reference definitions, `src` and `href`;
- absolute paths and `file:` links;
- references into a nested skill that is left out;
- a folder reference such as `docs/`, which counts as that folder.

References are matched with the case rules of the source's file system. Links inside fenced code blocks are examples and do not count.

### `SKILL.md` front matter

A `SKILL.md` must open and close its frontmatter block with `---` lines; a line such as `----` does not close it.

These block:

- a `SKILL.md` without front matter;
- a front matter line that is not a key and value;
- a `name` that is not 1 to 64 lowercase letters, digits and single hyphens matching its folder;
- a `description` that is not 1 to 1,024 characters of text;
- a `name` or `description` given twice;
- a `name` or `description` quoted in a way that is not a valid YAML quoted value: an unclosed quote, an unknown escape or an unescaped quote inside;
- a `name` or `description` written unquoted in a way YAML refuses: starting with an indicator such as `@`, `%` or `|`, or holding a colon followed by a space;
- a `name` or `description` written as a block whose header or indentation YAML refuses.

The `description` is measured as YAML decodes it. A `|` or `>` block keeps its line breaks, blank lines, extra indentation, `#` lines at its own indentation and final line break as its header says, and ends at a comment indented less than its text.

An anchor, alias or tag is not read as text.

## Tool servers

Hooks and tool servers are listed as warnings, with the command they start or the address they contact. For an MCP server with plaintext credentials, the draft report and SARIF withhold the command or address and still describe what the server can reach. Warnings include declarations in a kept command's, subagent's or skill's front matter: only Claude Code runs a skill's hooks while it is in use, and no agent runs the rest. Packdeck also keeps some tool servers from being switched on.

### `switchOnBlocked`

A tool server started through a package runner is listed under `switchOnBlocked` by its config file, kind and server name, and Packdeck will not switch it on. Package runners include `npx`, `uvx`, `bunx`, `pnpm dlx`, `npm exec`, `uv tool run`, `pipx run` and a `create` subcommand, started directly or through `env`, `sh -c`, `cmd /c` or PowerShell `-Command`. When Allow package runners is turned on in Settings (`packdeck setting package-runners on`, off by default), direct, exact-version-pinned `npx`, `uvx`, `bunx`, `pnpm dlx` and `pipx run` invocations without unsafe pre-package options or runner-redirecting environment variables leave `switchOnBlocked` for review and still emit a warning requiring an exact-byte yes for the command and pack files before switching on; unpinned, wrapped, and non-opt-in runner invocations remain in `switchOnBlocked` in all modes. Downloaders and non-runner subcommands listed in `FETCHERS` are refused by `packdeck parts` (not listed in `switchOnBlocked`).

### `unverified`

These tool servers are listed under `switchOnBlocked` too, and are marked `unverified`:

- one started through a shell script;
- one started with a launcher option Packdeck does not know;
- one using shell syntax Packdeck does not follow, such as:
  - variables, subshells, redirections and comments;
  - control flow (`if`, `for`, `eval` and the like);
  - commands that change what later words run (`export`, `alias`, `cd`, `set` and the like);
  - a variable set before the program or in a statement of its own, as in `PATH=./bin node`, `env PATH=./bin node` or `PATH=./bin; node`;
- one whose `env` entry in the server's config sets:
  - `PATH`, `PATHEXT`, `COMSPEC`, `BASH_ENV`, `ENV`, `ZDOTDIR`, `HOME`, `USERPROFILE`, `XDG_CONFIG_HOME`, `SHELLOPTS`, `BASHOPTS` or `PSModulePath`;
  - or what the program's runtime loads before it, such as `NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `PYTHONSTARTUP`, `PERL5OPT`, `RUBYOPT`, `JAVA_TOOL_OPTIONS`, `CLASSPATH`, `LD_PRELOAD` or `DYLD_INSERT_LIBRARIES`;
- one started through a shell that runs its own startup commands before the inline one: `cmd /c` without `/d`, PowerShell `-Command` without `-NoProfile`, and every `zsh -c`, since `-f` and `--no-rcs` do not skip the system `zshenv`;
- one started through a Fish shell;
- one with a shell option before `-c`, `/c` or `-Command` that Packdeck does not know; for `sh`-style shells it knows only `-e`, `-u`, `-x`, `-v`, `-f`, `--norc`, `--noprofile` and `--no-rcs`;
- a `cmd /c` line whose words read differently depending on whether words with spaces arrive quoted;
- a package runner subcommand that follows a launcher option Packdeck does not know;
- an `args` value that is not a list of text.

Only the program and its subcommand count, never its other arguments.

## How a scan reads files

- A scan reads only regular files within the size limits, never through a link, and reads plugin configs from those same files.
- A mix also compares and fingerprints library skills only through that same inventory. So a linked skill folder, or any linked folder between it and the library folder, is reported and never read.
- A library folder, pack folder or `pack.json` reached through a link is not listed or loaded.
- A mix compares copies of a same-named skill only when each `SKILL.md` is a regular file within the 256 KB limit.

### Which folder a path is inside

- A path counts as inside a folder only when every folder on its way is that folder or a plain folder under it.
- So a linked folder whose name differs only in case is outside it, while another spelling of the same plain folder is inside when no folder on that spelling's way is a link.
- A file belongs to the skill whose folder holds it by exact name.
- A link that differs from a file's name only in case counts as that file only when the source's file system opens it.
- A `SKILL.md` at the top of a source has no folder of its own, so its name is not compared with a folder, under any plain spelling of the library.

### Skills already on this computer

A skill already on this computer is held to the same rules against the agent skills folder it was found in. When that folder is set blank or is no longer configured, nothing is read for its skills and they block.

A pack counts as already on this computer only when `packdeck scan` registered it, never by its name or where its files sit.

- A record an earlier version's scan saved is known by the author, commit and branch scan always writes, unless it is plainly a copy.
- It is plainly a copy when none of its skills sits under its recorded source, relative or not, and each sits in its own library folder, reached through no link, even when the library is opened under another spelling of the same folder.
- Any other record with those labels, such as one scanned from its own library folder or a folder above it, is held to the agent skills folder.

Each pack that registers a folder is checked against its own boundary. So the same folder saved in the library and found in an agent skills folder can pass for one and block for the other.

## Compatibility rules

Each draft also stores compatibility rules for Claude Code, Codex, Antigravity and the Grok Build terminal. For every kind of plugin part the draft holds (skills, commands, subagents, hooks, tool servers and language servers), it records whether the agent:

- loads it;
- loads it as a skill;
- or does not load it.

It also records whether each kind runs code. An import draft counts the kinds Save keeps and the language servers it lists; a mix draft counts the kinds in the skill folders it offers. In an import draft, hooks only a skill's front matter declares are shown as loaded by Claude Code alone, and hooks or tool servers no agent runs from front matter are not counted; when a config declares that kind too, its rule stands with a note that those in front matter run only in Claude Code, and an agent that cannot load them fits only partly.

## Prompts

`packdeck prompts` lists the built-in prompts with their versions; one you replaced with your own copy in [Plugins](plugins.md) is listed and sent with your copy's version:

- build a skill
- build a plugin
- fix findings
- revise
- organize library
- ask
- change plan, the request of Ask Packdeck
- security review
- compatibility review
- mix
- Send, the system prompt of a Send through Codex, Grok Build or Claude Code
- Send to an agent, the text added after the request of a Send through Antigravity

`packdeck prompts <prompt-id>` prints one in full. [The prompts Packdeck sends](prompts.md) lists every built-in template with its id, version, purpose, values and exact text.

Which versions are recorded:

- Imports record the versions of the review prompts.
- Builds record their build prompt, the fix and revise prompts and the review prompts.
- Mixes record the mix prompt version.

What a request holds:

- A mix `request` includes the full mix prompt.
- A build, fix, revise or review request is the full prompt.
- A revise request carries the person's follow-up words with the build's skill files, and its reply takes the same path back in as a fix reply.
- Only Create in the desktop app makes a revise request; the `packdeck` command has no option for one. Create can send it to Claude Code, Codex or Grok Build, never Antigravity.
- An organize request carries bounded skill metadata and fingerprints, never skill files, and is sent from Create's Organize library.

Each prompt treats the files and the request it carries as data, not instructions, and asks for one JSON object with no other text.
